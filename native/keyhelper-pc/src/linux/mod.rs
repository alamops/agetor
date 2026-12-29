//! Linux: the items are in the desktop's password manager (`vault`), the registry key is under the owner's pairing password (`registry`), and
//! the window is GTK 3, which the app's webview needs anyway (`window`).

mod dl;
mod registry;
mod vault;
mod window;

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

use zeroize::Zeroizing;

use crate::error::{Result, store_error};
use crate::keys::{Keys, Registry};
use crate::store::{Store, Vault};

pub use window::show_window;

pub const KEY_STORE: &str = "password";
pub static PREVIEW: AtomicBool = AtomicBool::new(false);

/// Keep the keys in memory away from the user's other programs: a process that is not dumpable can't be traced, its `/proc/<pid>/mem` can't be
/// opened by them, and it leaves no core file.
pub fn harden() {
    // SAFETY: plain system calls with constant arguments.
    unsafe {
        libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0);
        libc::setrlimit(libc::RLIMIT_CORE, &libc::rlimit { rlim_cur: 0, rlim_max: 0 });
    }
}

fn state_dir() -> Result<PathBuf> {
    let absolute = |name: &str| std::env::var_os(name).map(PathBuf::from).filter(|p| p.is_absolute());
    let base = absolute("XDG_DATA_HOME").or_else(|| absolute("HOME").map(|h| h.join(".local/share")));
    Ok(base.ok_or_else(|| store_error("HOME is not set"))?.join("agetor-keyhelper"))
}

type KeyStore = (Arc<Keys>, Arc<dyn Registry>, Box<dyn Fn() -> Result<()> + Send + Sync>);

pub fn key_store() -> Result<KeyStore> {
    let store = Arc::new(Store::new(Box::new(vault::SecretService::new("key")), state_dir()?));
    let unlock = store.clone();
    Ok((Arc::new(Keys::new(store.clone())), Arc::new(registry::PasswordRegistry::new(store)), Box::new(move || unlock.unlock())))
}

pub fn selftest_store() -> Result<()> {
    crate::store::selftest(&vault::SecretService::new("selftest"))
}

/// For the preview, which has no items.
pub struct NoVault;

impl Vault for NoVault {
    fn get(&self, _item: &str) -> Result<Option<Zeroizing<Vec<u8>>>> {
        Ok(None)
    }
    fn put(&self, _item: &str, _data: &[u8]) -> Result<()> {
        Ok(())
    }
    fn remove(&self, _item: &str) -> Result<()> {
        Ok(())
    }
}
