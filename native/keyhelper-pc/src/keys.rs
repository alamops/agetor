//! The core session key (X25519) and the helper's two append-only lists of device ids. The registry key, which signs a phone's entry, is
//! the platform's (`Registry`): Windows Hello on Windows, a key under the owner's pairing password on Linux.

use std::sync::Arc;

use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

use crate::error::{HelperError, Result, bad_args, store_error};
use crate::store::{Held, Store};

const CORE_KEY: &str = "core-key";
const REVOKED: &str = "revoked";
const SIGNED: &str = "signed";

/// The registry key's public half, with the algorithm the core verifies with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegistryPub {
    pub alg: &'static str,
    pub key: Vec<u8>,
}

/// What proves that the owner is there.
#[derive(Default)]
pub struct Presence {
    /// Linux: the pairing password as typed.
    #[cfg_attr(windows, allow(dead_code))]
    pub password: Option<Zeroizing<String>>,
}

pub trait Registry: Send + Sync {
    /// Fails when this computer has no way to ask for the owner (no Windows Hello). Never asks anything itself.
    fn check(&self) -> Result<()>;
    /// `None` until the first phone is paired.
    fn public_key(&self) -> Result<Option<RegistryPub>>;
    /// Sign with the registry key after the owner proved presence. Makes the key when there is none.
    fn sign(&self, message: &[u8], presence: &Presence) -> Result<Vec<u8>>;
    /// Delete the key. Every entry it signed stops counting.
    fn forget(&self) -> Result<()>;
}

pub struct Keys {
    store: Arc<Store>,
}

pub fn random<const N: usize>() -> Result<Zeroizing<[u8; N]>> {
    let mut out = Zeroizing::new([0u8; N]);
    getrandom::fill(out.as_mut_slice()).map_err(|_| HelperError::new("internal", "no randomness"))?;
    Ok(out)
}

fn load_ids(held: &Held, item: &str) -> Result<Vec<String>> {
    match held.get(item)? {
        None => Ok(Vec::new()),
        Some(data) => serde_json::from_slice(&data).map_err(|_| store_error(format!("the {item} list is unreadable"))),
    }
}

fn store_ids(held: &Held, item: &str, ids: &[String]) -> Result<()> {
    held.put(item, &serde_json::to_vec(ids).map_err(|_| store_error(format!("the {item} list could not be written")))?)
}

fn add_id(held: &Held, item: &str, id: &str) -> Result<Vec<String>> {
    let mut ids = load_ids(held, item)?;
    if !ids.iter().any(|x| x == id) {
        ids.push(id.to_string());
        store_ids(held, item, &ids)?;
    }
    Ok(ids)
}

fn new_core_key(held: &Held) -> Result<StaticSecret> {
    let raw = random::<32>()?;
    held.put(CORE_KEY, raw.as_slice())?;
    Ok(StaticSecret::from(*raw))
}

impl Keys {
    pub fn new(store: Arc<Store>) -> Self {
        Self { store }
    }

    fn core_key(&self) -> Result<StaticSecret> {
        let held = self.store.hold()?;
        match held.get(CORE_KEY)? {
            Some(raw) => {
                let raw: Zeroizing<[u8; 32]> =
                    Zeroizing::new(raw.as_slice().try_into().map_err(|_| store_error("the core key item is unreadable"))?);
                Ok(StaticSecret::from(*raw))
            }
            None => new_core_key(&held),
        }
    }

    pub fn core_public(&self) -> Result<[u8; 32]> {
        Ok(PublicKey::from(&self.core_key()?).to_bytes())
    }

    /// One X25519 Diffie-Hellman with the core static key. The private key never leaves this process.
    pub fn dh(&self, peer: [u8; 32]) -> Result<Zeroizing<[u8; 32]>> {
        let shared = self.core_key()?.diffie_hellman(&PublicKey::from(peer));
        // A low-order peer point yields an all-zero secret: refuse it (RFC 7748 section 6.1).
        if !shared.was_contributory() {
            return Err(bad_args("peerPub is a low-order point"));
        }
        Ok(Zeroizing::new(shared.to_bytes()))
    }

    pub fn revoked(&self) -> Result<Vec<String>> {
        load_ids(&self.store.hold()?, REVOKED)
    }

    pub fn revoke(&self, id: &str) -> Result<Vec<String>> {
        add_id(&self.store.hold()?, REVOKED, id)
    }

    /// Record an id the helper is about to sign, BEFORE the signature leaves the helper, so Revoke all can always cover it.
    pub fn record_signed(&self, id: &str) -> Result<()> {
        add_id(&self.store.hold()?, SIGNED, id).map(|_| ())
    }

    /// Revoke every id the helper ever signed, delete the registry key and replace the core key. It also works when the items can't be read
    /// any more (a reset password manager, a password reset by an administrator): without the registry key nothing that was signed counts.
    /// It fails only when neither holds: the key could not be deleted and the lists could not be read.
    pub fn revoke_all(&self, registry: &dyn Registry) -> Result<(Vec<String>, [u8; 32])> {
        let forgotten = registry.forget();
        let held = self.store.hold()?;
        let readable = |list: Result<Vec<String>>| if forgotten.is_ok() { Ok(list.unwrap_or_default()) } else { list };
        let mut ids = readable(load_ids(&held, REVOKED))?;
        for id in readable(load_ids(&held, SIGNED))? {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        held.forget_known()?;
        store_ids(&held, REVOKED, &ids)?;
        store_ids(&held, SIGNED, &ids)?;
        Ok((ids, PublicKey::from(&new_core_key(&held)?).to_bytes()))
    }
}

#[cfg(test)]
pub mod testing {
    use super::*;
    use std::sync::Mutex;

    /// A registry key that signs without asking, unless a test says what goes wrong.
    #[derive(Default)]
    pub struct FakeRegistry {
        pub exists: Mutex<bool>,
        pub fail: Mutex<Option<HelperError>>,
        pub signed: Mutex<Vec<Vec<u8>>>,
    }

    impl Registry for FakeRegistry {
        fn check(&self) -> Result<()> {
            Ok(())
        }
        fn public_key(&self) -> Result<Option<RegistryPub>> {
            Ok(self.exists.lock().unwrap().then(|| RegistryPub { alg: "ES256", key: vec![4; 65] }))
        }
        fn sign(&self, message: &[u8], _presence: &Presence) -> Result<Vec<u8>> {
            if let Some(e) = self.fail.lock().unwrap().take() {
                return Err(e);
            }
            *self.exists.lock().unwrap() = true;
            self.signed.lock().unwrap().push(message.to_vec());
            Ok(vec![7; 64])
        }
        fn forget(&self) -> Result<()> {
            *self.exists.lock().unwrap() = false;
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testing::FakeRegistry;
    use super::*;
    use crate::store::testing::memory_store;

    #[test]
    fn the_core_key_stays_the_same_and_agrees_with_a_peer() {
        let keys = Keys::new(Arc::new(memory_store().0));
        let public = keys.core_public().unwrap();
        assert_eq!(public, keys.core_public().unwrap());
        let peer = StaticSecret::from([9; 32]);
        let ours = keys.dh(PublicKey::from(&peer).to_bytes()).unwrap();
        assert_eq!(*ours, peer.diffie_hellman(&PublicKey::from(public)).to_bytes());
        assert_eq!(keys.dh([0; 32]).unwrap_err().code, "bad-args");
    }

    #[test]
    fn revoke_all_covers_every_signed_id_and_replaces_both_keys() {
        let keys = Keys::new(Arc::new(memory_store().0));
        let registry = FakeRegistry::default();
        let before = keys.core_public().unwrap();
        registry.sign(b"x", &Presence::default()).unwrap();
        keys.record_signed("aa").unwrap();
        keys.record_signed("bb").unwrap();
        assert_eq!(keys.revoke("bb").unwrap(), ["bb"]);
        assert_eq!(keys.revoke("bb").unwrap(), ["bb"]);
        let (ids, after) = keys.revoke_all(&registry).unwrap();
        assert_eq!(ids, ["bb", "aa"]);
        assert_ne!(before, after);
        assert_eq!(after, keys.core_public().unwrap());
        assert_eq!(keys.revoked().unwrap(), ["bb", "aa"]);
        assert!(registry.public_key().unwrap().is_none());
    }

    #[test]
    fn a_lost_revoked_list_is_an_error_until_revoke_all() {
        let (store, vault) = memory_store();
        let keys = Keys::new(Arc::new(store));
        keys.core_public().unwrap();
        keys.revoke("aa").unwrap();
        vault.0.lock().unwrap().clear();
        assert_eq!(keys.revoked().unwrap_err().code, "keychain-unavailable");
        assert_eq!(keys.core_public().unwrap_err().code, "keychain-unavailable");
        keys.revoke_all(&FakeRegistry::default()).unwrap();
        assert!(keys.revoked().unwrap().is_empty());
        keys.core_public().unwrap();
    }
}
