//! The registry key on Linux: P-256, encrypted under the pairing password the owner picks with the first phone. The desktop has no way to tie
//! a key to a person that other programs of the same user can't go around, and this does it with arithmetic: a program that reads the item
//! can't sign with it, and has to guess the password at 64 MB and three passes a try.

use std::sync::Arc;

use argon2::{Algorithm, Argon2, Params, Version};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use p256::ecdsa::{Signature, SigningKey, signature::Signer};
use serde_json::{Value, json};
use zeroize::Zeroizing;

use crate::codec::{hex, unhex};
use crate::error::{HelperError, Result, store_error};
use crate::keys::{Presence, Registry, RegistryPub, random};
use crate::store::Store;

const ITEM: &str = "registry-key";
const MEMORY_KIB: u32 = 64 * 1024;
const PASSES: u32 = 3;

pub struct PasswordRegistry {
    store: Arc<Store>,
}

struct Sealed {
    public: Vec<u8>,
    salt: Vec<u8>,
    nonce: Vec<u8>,
    data: Vec<u8>,
}

impl Sealed {
    fn parse(raw: &[u8]) -> Option<Self> {
        let v: Value = serde_json::from_slice(raw).ok()?;
        let field = |name: &str, len: usize| v[name].as_str().and_then(unhex).filter(|b| b.len() == len);
        if v["v"] != 1 {
            return None;
        }
        Some(Self { public: field("pub", 65)?, salt: field("salt", 16)?, nonce: field("nonce", 24)?, data: field("key", 48)? })
    }

    fn encode(&self) -> Zeroizing<Vec<u8>> {
        Zeroizing::new(
            json!({ "v": 1, "pub": hex(&self.public), "salt": hex(&self.salt), "nonce": hex(&self.nonce), "key": hex(&self.data) })
                .to_string()
                .into_bytes(),
        )
    }
}

fn cipher(password: &str, salt: &[u8]) -> Result<XChaCha20Poly1305> {
    let internal = |_| HelperError::new("internal", "the password could not be checked");
    let params = Params::new(MEMORY_KIB, PASSES, 1, Some(32)).map_err(internal)?;
    let mut key = Zeroizing::new([0u8; 32]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(password.as_bytes(), salt, key.as_mut_slice())
        .map_err(internal)?;
    Ok(XChaCha20Poly1305::new(key.as_slice().into()))
}

fn seal(key: &SigningKey, password: &str) -> Result<Sealed> {
    let (salt, nonce) = (random::<16>()?, random::<24>()?);
    let public = key.verifying_key().to_encoded_point(false).as_bytes().to_vec();
    let raw = Zeroizing::new(key.to_bytes());
    let data = cipher(password, salt.as_slice())?
        .encrypt(XNonce::from_slice(nonce.as_slice()), Payload { msg: raw.as_slice(), aad: &public })
        .map_err(|_| HelperError::new("internal", "the key could not be encrypted"))?;
    Ok(Sealed { public, salt: salt.to_vec(), nonce: nonce.to_vec(), data })
}

fn unseal(sealed: &Sealed, password: &str) -> Result<SigningKey> {
    let raw = cipher(password, &sealed.salt)?
        .decrypt(XNonce::from_slice(&sealed.nonce), Payload { msg: &sealed.data, aad: &sealed.public })
        .map(Zeroizing::new)
        .map_err(|_| HelperError::new("wrong-password", "the pairing password is wrong"))?;
    SigningKey::from_slice(&raw).map_err(|_| store_error("the registry key item is unreadable"))
}

impl PasswordRegistry {
    pub fn new(store: Arc<Store>) -> Self {
        Self { store }
    }

    fn sealed(&self) -> Result<Option<Sealed>> {
        match self.store.hold()?.get(ITEM)? {
            None => Ok(None),
            Some(raw) => Sealed::parse(&raw).map(Some).ok_or_else(|| store_error("the registry key item is unreadable")),
        }
    }
}

impl Registry for PasswordRegistry {
    fn check(&self) -> Result<()> {
        Ok(())
    }

    fn public_key(&self) -> Result<Option<RegistryPub>> {
        Ok(self.sealed()?.map(|s| RegistryPub { alg: "ES256", key: s.public }))
    }

    fn sign(&self, message: &[u8], presence: &Presence) -> Result<Vec<u8>> {
        let password = presence.password.as_ref().ok_or_else(|| HelperError::new("auth-failed", "no pairing password was given"))?;
        let key = match self.sealed()? {
            Some(sealed) => unseal(&sealed, password)?,
            None => {
                let raw = random::<32>()?;
                let key = SigningKey::from_slice(raw.as_slice()).map_err(|_| HelperError::new("internal", "no key could be made"))?;
                self.store.hold()?.put(ITEM, &seal(&key, password)?.encode())?;
                key
            }
        };
        let signature: Signature = key.sign(message);
        Ok(signature.to_bytes().to_vec())
    }

    fn forget(&self) -> Result<()> {
        self.store.hold()?.remove(ITEM)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::testing::memory_store;
    use p256::ecdsa::{VerifyingKey, signature::Verifier};

    fn with(password: &str) -> Presence {
        Presence { password: Some(Zeroizing::new(password.into())) }
    }

    #[test]
    fn only_the_password_signs_and_forgetting_starts_over() {
        let (store, vault) = memory_store();
        let registry = PasswordRegistry::new(Arc::new(store));
        assert!(registry.public_key().unwrap().is_none());
        assert_eq!(registry.sign(b"m", &Presence::default()).unwrap_err().code, "auth-failed");
        registry.sign(b"m", &with("correct horse")).unwrap();
        let public = registry.public_key().unwrap().unwrap();
        let sig = registry.sign(b"entry", &with("correct horse")).unwrap();
        VerifyingKey::from_sec1_bytes(&public.key).unwrap().verify(b"entry", &Signature::from_slice(&sig).unwrap()).unwrap();
        assert_eq!(registry.sign(b"entry", &with("wrong horse")).unwrap_err().code, "wrong-password");

        // A public key that was swapped in the item no longer opens it.
        let item = vault.0.lock().unwrap()[ITEM].clone();
        let mut v: Value = serde_json::from_slice(&item).unwrap();
        v["pub"] = json!(format!("04{}", "11".repeat(64)));
        vault.0.lock().unwrap().insert(ITEM.into(), v.to_string().into_bytes());
        assert_eq!(registry.sign(b"entry", &with("correct horse")).unwrap_err().code, "wrong-password");

        registry.forget().unwrap();
        registry.sign(b"m", &with("another password")).unwrap();
        assert_ne!(registry.public_key().unwrap().unwrap(), public);
    }
}
