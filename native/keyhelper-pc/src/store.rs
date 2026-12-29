//! The helper's items on this computer, on top of what the system offers (`platform::Vault`): Windows data protection, or the desktop's
//! password manager on Linux.
//!
//! Unlike the Mac's keychain, neither shuts out the other programs of the same user (docs/architecture/security.md). What this layer adds
//! is that nothing is replaced by accident: a small list of the items that exist lies next to them, so an item that has gone missing, or a
//! password manager that is still locked, is an error and never a reason to make a new key or to start with an empty revoked list.

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

use zeroize::Zeroizing;

use crate::error::{HelperError, Result, store_error};

/// Where the items themselves are kept.
pub trait Vault: Send + Sync {
    fn get(&self, item: &str) -> Result<Option<Zeroizing<Vec<u8>>>>;
    fn put(&self, item: &str, data: &[u8]) -> Result<()>;
    fn remove(&self, item: &str) -> Result<()>;
    /// May ask the user to unlock it. Only called when the user started a pairing.
    fn unlock(&self) -> Result<()> {
        Ok(())
    }
}

pub struct Store {
    vault: Box<dyn Vault>,
    dir: PathBuf,
    /// One change at a time in this process; the lock file does the same between processes (the app and the background core).
    lock: Mutex<()>,
}

fn io(what: &str, e: std::io::Error) -> HelperError {
    store_error(format!("{what}: {}", e.kind()))
}

/// Held while items are read and changed together.
pub struct Held<'a> {
    store: &'a Store,
    _process: std::sync::MutexGuard<'a, ()>,
    _file: File,
}

impl Store {
    pub fn new(vault: Box<dyn Vault>, dir: PathBuf) -> Self {
        Self { vault, dir, lock: Mutex::new(()) }
    }

    #[cfg_attr(windows, allow(dead_code))]
    pub fn unlock(&self) -> Result<()> {
        self.vault.unlock()
    }

    pub fn hold(&self) -> Result<Held<'_>> {
        let process = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        create_private_dir(&self.dir).map_err(|e| io("the key folder could not be made", e))?;
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(self.dir.join("lock"))
            .map_err(|e| io("the key folder is not writable", e))?;
        file.lock().map_err(|e| io("the key folder could not be locked", e))?;
        Ok(Held { store: self, _process: process, _file: file })
    }
}

impl Held<'_> {
    fn known_path(&self) -> PathBuf {
        self.store.dir.join("items.json")
    }

    fn known(&self) -> Result<Vec<String>> {
        match fs::read(self.known_path()) {
            Ok(data) => serde_json::from_slice(&data).map_err(|_| store_error("the list of key items is unreadable")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(e) => Err(io("the list of key items is unreadable", e)),
        }
    }

    fn set_known(&self, items: &[String]) -> Result<()> {
        let data = serde_json::to_vec(items).map_err(|_| store_error("the list of key items could not be written"))?;
        write_private(&self.known_path(), &data).map_err(|e| io("the list of key items could not be written", e))
    }

    /// An item, or `None` when it was never made. One that was made and is not there now is an error.
    pub fn get(&self, item: &str) -> Result<Option<Zeroizing<Vec<u8>>>> {
        let found = self.store.vault.get(item)?;
        if found.is_none() && self.known()?.iter().any(|k| k == item) {
            return Err(store_error(format!("the {item} item is missing")));
        }
        Ok(found)
    }

    pub fn put(&self, item: &str, data: &[u8]) -> Result<()> {
        self.store.vault.put(item, data)?;
        let mut known = self.known()?;
        if !known.iter().any(|k| k == item) {
            known.push(item.to_string());
            self.set_known(&known)?;
        }
        Ok(())
    }

    #[cfg_attr(windows, allow(dead_code))]
    pub fn remove(&self, item: &str) -> Result<()> {
        self.store.vault.remove(item)?;
        let mut known = self.known()?;
        known.retain(|k| k != item);
        self.set_known(&known)
    }

    /// Forget which items exist, so that Revoke all can start over after the password manager lost them.
    pub fn forget_known(&self) -> Result<()> {
        self.set_known(&[])
    }
}

/// Write, read back, change and delete one item in the real vault.
pub fn selftest(vault: &dyn Vault) -> Result<()> {
    vault.unlock()?;
    for data in [&b"first"[..], &[0, 255, 10, 0]] {
        vault.put("probe", data)?;
        if vault.get("probe")?.as_ref().map(|d| d.as_slice()) != Some(data) {
            return Err(store_error("an item did not come back as it was written"));
        }
    }
    vault.remove("probe")?;
    vault.remove("probe")?;
    if vault.get("probe")?.is_some() { Err(store_error("an item was still there after it was deleted")) } else { Ok(()) }
}

pub fn create_private_dir(dir: &std::path::Path) -> std::io::Result<()> {
    let mut b = fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut b, 0o700);
    b.create(dir)
}

/// Write through a temporary file, so that a crash leaves the old content or the new one.
pub fn write_private(path: &std::path::Path, data: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension(format!("tmp{}", std::process::id()));
    let mut o = OpenOptions::new();
    o.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    let mut f = o.open(&tmp)?;
    f.write_all(data)?;
    f.sync_all()?;
    drop(f);
    fs::rename(&tmp, path).inspect_err(|_| {
        let _ = fs::remove_file(&tmp);
    })
}

#[cfg(test)]
pub mod testing {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Arc;

    /// A vault in memory that a test can lock or empty behind the store's back.
    #[derive(Clone, Default)]
    pub struct MemoryVault(pub Arc<Mutex<HashMap<String, Vec<u8>>>>);

    impl Vault for MemoryVault {
        fn get(&self, item: &str) -> Result<Option<Zeroizing<Vec<u8>>>> {
            Ok(self.0.lock().unwrap().get(item).map(|d| Zeroizing::new(d.clone())))
        }
        fn put(&self, item: &str, data: &[u8]) -> Result<()> {
            self.0.lock().unwrap().insert(item.into(), data.into());
            Ok(())
        }
        fn remove(&self, item: &str) -> Result<()> {
            self.0.lock().unwrap().remove(item);
            Ok(())
        }
    }

    pub fn temp_dir() -> PathBuf {
        let mut r = [0u8; 8];
        getrandom::fill(&mut r).unwrap();
        std::env::temp_dir().join(format!("agetor-keyhelper-test-{}", crate::codec::hex(&r)))
    }

    pub fn memory_store() -> (Store, MemoryVault) {
        let vault = MemoryVault::default();
        (Store::new(Box::new(vault.clone()), temp_dir()), vault)
    }
}

#[cfg(test)]
mod tests {
    use super::testing::*;

    #[test]
    fn an_item_that_went_missing_is_an_error_not_a_new_start() {
        let (store, vault) = memory_store();
        let held = store.hold().unwrap();
        assert!(held.get("core-key").unwrap().is_none());
        held.put("core-key", b"k").unwrap();
        assert_eq!(held.get("core-key").unwrap().unwrap().as_slice(), b"k");
        vault.0.lock().unwrap().clear();
        assert_eq!(held.get("core-key").unwrap_err().code, "keychain-unavailable");
        held.forget_known().unwrap();
        assert!(held.get("core-key").unwrap().is_none());
    }
}
