//! Agetor's key helper for Windows and Linux: what native/keyhelper/ (Swift) is on the Mac. The core starts it and speaks JSON lines with it
//! (src/bun/remote/key-helper.ts). It holds the core session key and the registry key, and draws the pairing window, the only place a phone
//! can be added. What each system protects, and what not, is in docs/architecture/security.md. Modes:
//!
//!   (no arguments)              the command loop on stdin and stdout
//!   selftest                    make, read back and delete test items in this computer's key store
//!   selftest-vectors <dir>      check the derivations, canonical JSON and QR vectors of packages/remote-protocol
//!   preview <code|new|password> draw the window with made-up values, to look at it: no key is read, nothing is signed
#![cfg_attr(windows, windows_subsystem = "windows")]

mod codec;
mod error;
mod keys;
mod pairing;
#[cfg_attr(windows, path = "windows/mod.rs")]
#[cfg_attr(target_os = "linux", path = "linux/mod.rs")]
mod platform;
mod protocol;
mod selftest;
mod store;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let code = match args.as_slice() {
        [] => protocol::serve(),
        ["selftest"] => selftest::key_store(),
        ["selftest-vectors", dir] => selftest::vectors(dir),
        ["preview", state] => selftest::preview(state),
        _ => {
            eprintln!("unknown mode");
            64
        }
    };
    std::process::exit(code);
}
