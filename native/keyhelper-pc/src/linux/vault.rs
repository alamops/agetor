//! The desktop's password manager (GNOME Keyring, KWallet, KeePassXC) through libsecret, which the app's webview brings along. There is no
//! fallback to a plain file, as there is none on the Mac: without a password manager pairing is refused.

use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::ptr::{null, null_mut};
use std::sync::OnceLock;

use zeroize::{Zeroize, Zeroizing};

use super::dl::{GError, Library};
use crate::codec::{hex, unhex};
use crate::error::{Result, store_error};
use crate::store::Vault;

/// `SecretSchema`: its attributes are fixed at 32 names, and the rest is reserved.
#[repr(C)]
struct Schema {
    name: *const c_char,
    flags: c_int,
    attributes: [Attribute; 32],
    reserved: c_int,
    reserved_pointers: [*const c_void; 7],
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Attribute {
    name: *const c_char,
    kind: c_int,
}

// SAFETY: it points at constants only.
unsafe impl Send for Schema {}
unsafe impl Sync for Schema {}

const SEARCH_UNLOCK: c_int = 1 << 2;
const SEARCH_LOAD_SECRETS: c_int = 1 << 3;

#[repr(C)]
struct GList {
    data: *mut c_void,
    next: *mut GList,
    prev: *mut GList,
}

type Table = *mut c_void;

struct Api {
    schema: Schema,
    hash_new: unsafe extern "C" fn(*const c_void, *const c_void) -> Table,
    str_hash: *const c_void,
    str_equal: *const c_void,
    hash_insert: unsafe extern "C" fn(Table, *mut c_void, *mut c_void) -> c_int,
    hash_unref: unsafe extern "C" fn(Table),
    error_free: unsafe extern "C" fn(*mut GError),
    object_unref: unsafe extern "C" fn(*mut c_void),
    list_free: unsafe extern "C" fn(*mut GList),
    search: unsafe extern "C" fn(*const Schema, Table, c_int, *mut c_void, *mut *mut GError) -> *mut GList,
    retrieve: unsafe extern "C" fn(*mut c_void, *mut c_void, *mut *mut GError) -> *mut c_void,
    value_text: unsafe extern "C" fn(*mut c_void) -> *const c_char,
    value_unref: unsafe extern "C" fn(*mut c_void),
    store: unsafe extern "C" fn(*const Schema, Table, *const c_char, *const c_char, *const c_char, *mut c_void, *mut *mut GError) -> c_int,
    clear: unsafe extern "C" fn(*const Schema, Table, *mut c_void, *mut *mut GError) -> c_int,
}

// SAFETY: function addresses and constants.
unsafe impl Send for Api {}
unsafe impl Sync for Api {}

fn load() -> Result<Api> {
    let secret = Library::open(c"libsecret-1.so.0", "keychain-unavailable")?;
    let glib = Library::open(c"libglib-2.0.so.0", "keychain-unavailable")?;
    let gobject = Library::open(c"libgobject-2.0.so.0", "keychain-unavailable")?;
    let mut attributes = [Attribute { name: null(), kind: 0 }; 32];
    attributes[0].name = c"use".as_ptr();
    attributes[1].name = c"item".as_ptr();
    // SAFETY: the types are those of the headers of glib and libsecret 0.19 and later.
    unsafe {
        Ok(Api {
            schema: Schema { name: c"dev.agetor.keyhelper".as_ptr(), flags: 0, attributes, reserved: 0, reserved_pointers: [null(); 7] },
            hash_new: glib.get(c"g_hash_table_new"),
            str_hash: glib.get(c"g_str_hash"),
            str_equal: glib.get(c"g_str_equal"),
            hash_insert: glib.get(c"g_hash_table_insert"),
            hash_unref: glib.get(c"g_hash_table_unref"),
            error_free: glib.get(c"g_error_free"),
            object_unref: gobject.get(c"g_object_unref"),
            list_free: glib.get(c"g_list_free"),
            search: secret.get(c"secret_password_searchv_sync"),
            retrieve: secret.get(c"secret_retrievable_retrieve_secret_sync"),
            value_text: secret.get(c"secret_value_get_text"),
            value_unref: secret.get(c"secret_value_unref"),
            store: secret.get(c"secret_password_storev_sync"),
            clear: secret.get(c"secret_password_clearv_sync"),
        })
    }
}

fn api() -> Result<&'static Api> {
    static API: OnceLock<Result<Api>> = OnceLock::new();
    API.get_or_init(load).as_ref().map_err(Clone::clone)
}

pub struct SecretService {
    /// Keeps the items of the self test apart from the real ones.
    purpose: CString,
}

impl SecretService {
    pub fn new(purpose: &str) -> Self {
        Self { purpose: CString::new(purpose).expect("a constant without NUL") }
    }

    /// Runs `f` with the attributes that name an item, and turns a `GError` into ours. The message of a password manager is not passed on.
    fn call<T>(&self, item: &str, f: impl FnOnce(&Api, Table, *mut *mut GError) -> T) -> Result<T> {
        let api = api()?;
        let item = CString::new(item).expect("a constant without NUL");
        let mut error: *mut GError = null_mut();
        // SAFETY: the table borrows constants and strings that outlive it; the error is freed once.
        unsafe {
            let table = (api.hash_new)(api.str_hash, api.str_equal);
            (api.hash_insert)(table, c"use".as_ptr() as *mut _, self.purpose.as_ptr() as *mut _);
            (api.hash_insert)(table, c"item".as_ptr() as *mut _, item.as_ptr() as *mut _);
            let out = f(api, table, &mut error);
            (api.hash_unref)(table);
            if error.is_null() {
                return Ok(out);
            }
            let message = format!("the password manager answered with error {}", (*error).code);
            (api.error_free)(error);
            Err(store_error(message))
        }
    }

    /// `Ok(None)`: no such item. An item that is there but locked is an error, unless `flags` unlocks it.
    fn find(&self, item: &str, flags: c_int) -> Result<Option<Zeroizing<Vec<u8>>>> {
        let list = self.call(item, |api, table, error| {
            // SAFETY: a call as the header declares it.
            unsafe { (api.search)(&api.schema, table, flags | SEARCH_LOAD_SECRETS, null_mut(), error) }
        })?;
        if list.is_null() {
            return Ok(None);
        }
        let api = api()?;
        // SAFETY: the list holds its items until they are unreferenced below; the value's text is NUL-terminated or null.
        unsafe {
            let mut error: *mut GError = null_mut();
            let value = (api.retrieve)((*list).data, null_mut(), &mut error);
            let data = if value.is_null() {
                Err(store_error("the password manager is locked"))
            } else {
                let text = (api.value_text)(value);
                let hexed = if text.is_null() { None } else { CStr::from_ptr(text).to_str().ok() };
                hexed.and_then(unhex).map(Zeroizing::new).ok_or_else(|| store_error(format!("the {item} item is unreadable")))
            };
            if !value.is_null() {
                (api.value_unref)(value);
            }
            if !error.is_null() {
                (api.error_free)(error);
            }
            let mut node = list;
            while !node.is_null() {
                (api.object_unref)((*node).data);
                node = (*node).next;
            }
            (api.list_free)(list);
            data.map(Some)
        }
    }
}

impl Vault for SecretService {
    fn get(&self, item: &str) -> Result<Option<Zeroizing<Vec<u8>>>> {
        self.find(item, 0)
    }

    fn put(&self, item: &str, data: &[u8]) -> Result<()> {
        // Hex, because not every password manager keeps bytes that are not text.
        let mut secret = CString::new(hex(data)).expect("hex has no NUL").into_bytes_with_nul();
        let label = CString::new(format!("Agetor phone pairing ({item})")).expect("a constant without NUL");
        let stored = self.call(item, |api, table, error| {
            // SAFETY: a call as the header declares it; null means the default collection.
            unsafe { (api.store)(&api.schema, table, null(), label.as_ptr(), secret.as_ptr().cast(), null_mut(), error) }
        });
        secret.zeroize();
        if stored? == 0 { Err(store_error("the password manager did not keep the item")) } else { Ok(()) }
    }

    fn remove(&self, item: &str) -> Result<()> {
        // It answers false when there was nothing to delete, which is as good.
        self.call(item, |api, table, error| {
            // SAFETY: a call as the header declares it.
            unsafe { (api.clear)(&api.schema, table, null_mut(), error) }
        })
        .map(|_| ())
    }

    /// The password manager shows its own prompt when it is locked.
    fn unlock(&self) -> Result<()> {
        self.find("core-key", SEARCH_UNLOCK).map(|_| ())
    }
}
