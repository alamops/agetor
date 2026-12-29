//! The modes that are for people and CI, not for the core.

use std::path::Path;
use std::sync::Arc;
use std::sync::mpsc::channel;

use serde_json::{Value, json};
use x25519_dalek::{PublicKey, StaticSecret};

use crate::codec::{base64url, canonical, hex, mailbox_id, pairing_mailbox_key, sas, unhex};
use crate::keys::{Keys, Presence, Registry, RegistryPub, random};
use crate::pairing::{Command, PairRequest, now_ms, open};
use crate::{error, platform};

/// Checks the vectors the TypeScript package owns. A file that is absent is a failure: nothing is skipped in silence.
pub fn vectors(dir: &str) -> i32 {
    let mut failures = 0;
    let mut check = |file: &str, what: &str, ok: bool| {
        if !ok {
            failures += 1;
            eprintln!("FAIL {file}: {what}");
        }
    };
    let load = |file: &str| -> Value {
        std::fs::read(Path::new(dir).join(file)).ok().and_then(|d| serde_json::from_slice(&d).ok()).unwrap_or(Value::Null)
    };
    let cases = |v: &Value, key: &str| v[key].as_array().cloned().unwrap_or_default();
    let bytes = |v: &Value| v.as_str().and_then(unhex).unwrap_or_default();

    let file = "agetor-derive.json";
    let v = load(file);
    check(file, "sas", v["sas"] == sas(&bytes(&v["handshakeHash"])));
    let sas_cases = cases(&v, "sasCases");
    check(file, "has sas cases", !sas_cases.is_empty());
    for c in sas_cases {
        check(file, &format!("sas case {}", c["code"]), c["code"] == sas(&bytes(&c["handshakeHash"])));
    }
    let key = pairing_mailbox_key(&bytes(&v["pairingSecret"]));
    check(file, "pairing mailbox key", v["pairingMailbox"]["key"] == hex(&key));
    check(file, "pairing mailbox id", v["pairingMailbox"]["id"] == hex(&mailbox_id(&key)));

    let file = "agetor-canonical-json.json";
    let canonical_cases = cases(&load(file), "cases");
    check(file, "has cases", !canonical_cases.is_empty());
    for c in canonical_cases {
        check(file, &c["name"].to_string(), c["canonical"] == canonical(&c["input"]));
    }

    let file = "agetor-qr.json";
    let qr_cases = cases(&load(file), "cases");
    check(file, "has cases", !qr_cases.is_empty());
    for c in qr_cases {
        check(file, &c["payload"]["macName"].to_string(), c["qr"] == base64url(canonical(&c["payload"]).as_bytes()));
    }

    if failures > 0 {
        eprintln!("{failures} vector failure(s)");
        return 1;
    }
    println!("vectors ok");
    0
}

/// Uses the real key store under test names, and leaves nothing behind.
pub fn key_store() -> i32 {
    let run = || -> error::Result<()> {
        platform::selftest_store()?;
        println!("key store ok ({})", platform::KEY_STORE);
        let (_, registry, _) = platform::key_store()?;
        match registry.check() {
            Ok(()) => println!("owner check available"),
            Err(e) => println!("owner check not available: {}: {}", e.code, e.message),
        }
        Ok(())
    };
    match run() {
        Ok(()) => {
            println!("selftest ok");
            0
        }
        Err(e) => {
            eprintln!("selftest failed: {}: {}", e.code, e.message);
            2
        }
    }
}

struct PreviewRegistry {
    exists: bool,
}

impl Registry for PreviewRegistry {
    fn check(&self) -> error::Result<()> {
        Ok(())
    }
    fn public_key(&self) -> error::Result<Option<RegistryPub>> {
        Ok(self.exists.then(|| RegistryPub { alg: "ES256", key: vec![4; 65] }))
    }
    fn sign(&self, _message: &[u8], _presence: &Presence) -> error::Result<Vec<u8>> {
        Err(error::HelperError::new("cancelled", "this is a preview"))
    }
    fn forget(&self) -> error::Result<()> {
        Ok(())
    }
}

/// Draws the window with made-up values. It reads no key and its code belongs to a relay that does not exist.
pub fn preview(state: &str) -> i32 {
    let store = crate::store::Store::new(Box::new(platform::NoVault), std::env::temp_dir().join("agetor-keyhelper-preview"));
    let made_up = PublicKey::from(&StaticSecret::from([7; 32])).to_bytes();
    let opening = random::<1>().and_then(|_| {
        open(
            "wss://relay.example.test", "Ana's computer", now_ms() + 110_000, &made_up, Arc::new(Keys::new(Arc::new(store))),
            Arc::new(PreviewRegistry { exists: state == "password" }), Box::new(|_| ()),
        )
    });
    let opening = match opening {
        Ok(o) => o,
        Err(e) => {
            eprintln!("{}", e.message);
            return 1;
        }
    };
    let (tell, commands) = channel();
    if state != "code" {
        let point = format!("04{}", "11".repeat(64));
        let request = json!({
            "handshakeHash": "22".repeat(32), "deviceId": "ab".repeat(16), "name": "Ana's iPhone", "platform": "ios", "appVersion": "1.0",
            "sessionPub": point, "approvePub": point, "pushPub": "33".repeat(32), "enrolledAt": 1,
        });
        if let Some(Ok(request)) = request.as_object().map(PairRequest::parse) {
            let _ = tell.send(Command::Complete { request, reply: Box::new(|_| ()) });
        }
    }
    let up = Box::new(|r: error::Result<()>| {
        if let Err(e) = r {
            eprintln!("{}: {}", e.code, e.message);
        }
    });
    platform::PREVIEW.store(true, std::sync::atomic::Ordering::Relaxed);
    platform::show_window(opening.session, &opening.code, &opening.computer, &commands, up);
    0
}
