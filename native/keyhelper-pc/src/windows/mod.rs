//! Windows: the items are encrypted with data protection (`vault`), the registry key is in Windows Hello (`hello`), and the window is plain
//! Win32 (`window`).

mod hello;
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

pub const KEY_STORE: &str = "windows-hello";
pub static PREVIEW: AtomicBool = AtomicBool::new(false);

/// Nothing to do: the owner of a process can always open it on Windows (docs/architecture/security.md).
pub fn harden() {}

fn state_dir() -> Result<PathBuf> {
    let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).filter(|p| p.is_absolute());
    Ok(base.ok_or_else(|| store_error("LOCALAPPDATA is not set"))?.join("AgetorKeyHelper"))
}

type KeyStore = (Arc<Keys>, Arc<dyn Registry>, Box<dyn Fn() -> Result<()> + Send + Sync>);

pub fn key_store() -> Result<KeyStore> {
    let dir = state_dir()?;
    let store = Arc::new(Store::new(Box::new(vault::Protected::new(dir.clone())), dir));
    Ok((Arc::new(Keys::new(store)), Arc::new(hello::HelloRegistry::default()), Box::new(|| Ok(()))))
}

pub fn selftest_store() -> Result<()> {
    crate::store::selftest(&vault::Protected::new(state_dir()?.join("selftest")))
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
