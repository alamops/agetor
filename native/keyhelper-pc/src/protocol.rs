//! JSON lines on stdin and stdout, the same protocol as native/keyhelper/Protocol.swift. Requests run on their own threads; the window runs
//! on the main one. Nothing here is ever logged.

use std::io::{BufRead, Read, Write};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use crate::codec::hex;
use crate::error::{HelperError, Result};
use crate::keys::{Keys, Registry};
use crate::pairing::{After, Begun, Command, Opening, PairRequest, Reply, Session, View, arg_hex, arg_int, arg_string, open};
use crate::platform;

const MAX_LINE: usize = 16 * 1024;

fn write_line(value: &Value) {
    static OUT: Mutex<()> = Mutex::new(());
    let _one = OUT.lock().unwrap_or_else(|e| e.into_inner());
    let mut line = value.to_string();
    line.push('\n');
    let mut out = std::io::stdout();
    let _ = out.write_all(line.as_bytes()).and_then(|()| out.flush());
}

fn answer(id: &Value, result: Result<Value>) {
    write_line(&match result {
        Ok(v) => json!({ "id": id, "ok": true, "result": v }),
        Err(e) => json!({ "id": id, "ok": false, "error": { "code": e.code, "message": e.message } }),
    });
}

struct Dispatcher {
    keys: Arc<Keys>,
    registry: Arc<dyn Registry>,
    unlock: Box<dyn Fn() -> Result<()> + Send + Sync>,
    window: Sender<Command>,
}

impl Dispatcher {
    /// The answer, or `None` when the window gives it later.
    fn handle(&self, id: &Value, cmd: &str, args: &Map<String, Value>) -> Result<Option<Value>> {
        Ok(Some(match cmd {
            "status" => {
                let registry = self.registry.public_key()?;
                json!({
                    "version": env!("CARGO_PKG_VERSION"),
                    "keyStore": platform::KEY_STORE,
                    "corePub": hex(&self.keys.core_public()?),
                    "registryAlg": registry.as_ref().map(|r| r.alg),
                    "registryPub": registry.as_ref().map(|r| hex(&r.key)),
                })
            }
            "dh" => {
                let peer = arg_hex(args, "peerPub", 32)?.try_into().expect("32 bytes were asked for");
                json!({ "shared": hex(self.keys.dh(peer)?.as_slice()) })
            }
            "revoked" => json!({ "ids": self.keys.revoked()? }),
            "revoke" => json!({ "ids": self.keys.revoke(&hex(&arg_hex(args, "id", 16)?))? }),
            "revoke-all" => {
                let (ids, core) = self.keys.revoke_all(self.registry.as_ref())?;
                json!({ "ids": ids, "corePub": hex(&core) })
            }
            "pair-begin" => {
                let relay_url = arg_string(args, "relayUrl", 512)?.to_string();
                let name = arg_string(args, "macName", 160)?.to_string();
                let expires_at = arg_int(args, "expiresAt")?;
                self.registry.check()?;
                (self.unlock)()?;
                let core_pub = self.keys.core_public()?;
                let id = id.clone();
                let reply: Reply<Begun> =
                    Box::new(move |r| answer(&id, r.map(|b| json!({ "pairingSecret": hex(b.secret.as_slice()), "qr": b.qr }))));
                self.tell(Command::Begin { relay_url, name, expires_at, core_pub, reply });
                return Ok(None);
            }
            "pair-complete" => {
                let request = PairRequest::parse(args)?;
                let id = id.clone();
                self.tell(Command::Complete {
                    request,
                    reply: Box::new(move |r| answer(&id, r.map(|p| json!({ "level": p.level, "entry": p.entry, "sig": hex(&p.sig) })))),
                });
                return Ok(None);
            }
            "pair-cancel" => {
                let id = id.clone();
                self.tell(Command::Cancel { reply: Box::new(move |r| answer(&id, r.map(|()| json!({})))) });
                return Ok(None);
            }
            _ => return Err(HelperError::new("unknown-command", "unknown command")),
        }))
    }

    fn tell(&self, command: Command) {
        let _ = self.window.send(command);
    }

    fn line(&self, line: &[u8]) {
        let Ok(Value::Object(request)) = serde_json::from_slice::<Value>(line) else {
            return answer(&Value::Null, Err(HelperError::new("bad-json", "request is not a JSON object")));
        };
        let id = request.get("id").cloned().unwrap_or(Value::Null);
        let Some(cmd) = request.get("cmd").and_then(Value::as_str).filter(|c| c.len() <= 32) else {
            return answer(&id, Err(HelperError::new("bad-args", "cmd missing")));
        };
        let none = Map::new();
        let args = request.get("args").and_then(Value::as_object).unwrap_or(&none);
        match self.handle(&id, cmd, args) {
            Ok(Some(v)) => answer(&id, Ok(v)),
            Ok(None) => {}
            Err(e) => answer(&id, Err(e)),
        }
    }
}

/// One line without its newline; `None` at the end. A line over the limit is read to its end and comes back as `Err`.
fn read_line(input: &mut impl BufRead) -> Option<std::result::Result<Vec<u8>, ()>> {
    let mut line = Vec::new();
    let read = input.by_ref().take(MAX_LINE as u64 + 1).read_until(b'\n', &mut line).ok()?;
    if read == 0 {
        return None;
    }
    if line.last() == Some(&b'\n') {
        line.pop();
        return Some(Ok(line));
    }
    if line.len() <= MAX_LINE {
        return Some(Ok(line)); // the last line, without a newline
    }
    loop {
        let chunk = input.fill_buf().ok()?;
        if chunk.is_empty() {
            return Some(Err(()));
        }
        let end = chunk.iter().position(|b| *b == b'\n');
        let used = end.map_or(chunk.len(), |i| i + 1);
        input.consume(used);
        if end.is_some() {
            return Some(Err(()));
        }
    }
}

/// Read requests until stdin closes: the core is gone, and so are the helper and its window.
fn read_requests(dispatcher: Arc<Dispatcher>) {
    let running = Arc::new(());
    let mut input = std::io::stdin().lock();
    while let Some(line) = read_line(&mut input) {
        let Ok(line) = line else {
            answer(&Value::Null, Err(HelperError::new("line-too-long", format!("request line over {MAX_LINE} bytes"))));
            continue;
        };
        if line.trim_ascii().is_empty() {
            continue;
        }
        let (dispatcher, guard) = (dispatcher.clone(), running.clone());
        std::thread::spawn(move || {
            dispatcher.line(&line);
            drop(guard);
        });
    }
    // Let the answers to requests already read go out, then leave.
    let end = Instant::now() + Duration::from_secs(2);
    while Arc::strong_count(&running) > 1 && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(10));
    }
    dispatcher.tell(Command::Quit);
    // A window that is stuck in a prompt of the system must not keep the helper alive.
    std::thread::sleep(Duration::from_secs(1));
    std::process::exit(0);
}

pub fn serve() -> i32 {
    platform::harden();
    let (keys, registry, unlock) = match platform::key_store() {
        Ok(k) => k,
        Err(e) => {
            eprintln!("{}: {}", e.code, e.message);
            return 1;
        }
    };
    let (window, commands) = channel();
    let dispatcher = Arc::new(Dispatcher { keys: keys.clone(), registry: registry.clone(), unlock, window });
    std::thread::spawn(move || read_requests(dispatcher));
    while let Ok(command) = commands.recv() {
        match command {
            Command::Begin { relay_url, name, expires_at, core_pub, reply } => {
                let event = Box::new(|name: &'static str| write_line(&json!({ "event": name })));
                match open(&relay_url, &name, expires_at, &core_pub, keys.clone(), registry.clone(), event) {
                    Err(e) => reply(Err(e)),
                    Ok(opening) => {
                        if show(opening, reply, &commands) == Ended::Quit {
                            return 0;
                        }
                    }
                }
            }
            Command::Complete { reply, .. } => reply(Err(HelperError::new("cancelled", "no pairing window is open"))),
            Command::Cancel { reply } => reply(Ok(())),
            Command::Quit => return 0,
        }
    }
    0
}

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Ended {
    Closed,
    Quit,
}

fn show(opening: Opening, reply: Reply<Begun>, commands: &Receiver<Command>) -> Ended {
    let Opening { session, begun, code, computer } = opening;
    platform::show_window(session, &code, &computer, commands, Box::new(move |up| reply(up.map(|()| begun))))
}

/// The commands that came in while the window is open, then the clock. The platform calls it several times a second.
pub fn pump(session: &mut Session, view: &mut dyn View, commands: &Receiver<Command>) -> Option<Ended> {
    while let Ok(command) = commands.try_recv() {
        match command {
            Command::Begin { reply, .. } => reply(Err(HelperError::new("busy", "a pairing window is already open"))),
            Command::Complete { request, reply } => session.complete(request, reply, view),
            Command::Cancel { reply } => {
                session.cancel("cancelled");
                reply(Ok(()));
                return Some(Ended::Closed);
            }
            Command::Quit => return Some(Ended::Quit),
        }
    }
    (session.tick(view) == After::Close).then_some(Ended::Closed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::testing::FakeRegistry;
    use crate::store::testing::memory_store;

    fn dispatcher() -> (Dispatcher, Receiver<Command>) {
        let (window, commands) = channel();
        let keys = Arc::new(Keys::new(Arc::new(memory_store().0)));
        (Dispatcher { keys, registry: Arc::new(FakeRegistry::default()), unlock: Box::new(|| Ok(())), window }, commands)
    }

    #[test]
    fn status_has_no_registry_key_before_the_first_phone() {
        let (d, _c) = dispatcher();
        let none = Map::new();
        let s = d.handle(&json!(1), "status", &none).unwrap().unwrap();
        assert_eq!(s["registryPub"], Value::Null);
        assert_eq!(s["corePub"].as_str().unwrap().len(), 64);
        d.registry.sign(b"x", &Default::default()).unwrap();
        let s = d.handle(&json!(1), "status", &none).unwrap().unwrap();
        assert_eq!(s["registryAlg"], "ES256");
        assert_eq!(s["registryPub"].as_str().unwrap().len(), 130);
    }

    #[test]
    fn commands_are_checked() {
        let (d, commands) = dispatcher();
        let code = |cmd: &str, args: Value| d.handle(&json!(1), cmd, args.as_object().unwrap()).err().map(|e| e.code);
        assert_eq!(code("dh", json!({ "peerPub": "00" })), Some("bad-args"));
        assert_eq!(code("dh", json!({ "peerPub": "00".repeat(32) })), Some("bad-args"));
        assert_eq!(code("revoke", json!({ "id": "zz" })), Some("bad-args"));
        assert_eq!(code("nope", json!({})), Some("unknown-command"));
        assert_eq!(code("revoke", json!({ "id": "ab".repeat(16) })), None);
        assert_eq!(code("pair-begin", json!({ "relayUrl": "wss://r.test", "macName": "PC" })), Some("bad-args"));
        assert!(commands.try_recv().is_err());
        assert_eq!(code("pair-begin", json!({ "relayUrl": "wss://r.test", "macName": "PC", "expiresAt": 5 })), None);
        assert!(matches!(commands.try_recv(), Ok(Command::Begin { .. })));
    }

    #[test]
    fn a_line_that_is_too_long_does_not_swallow_the_next() {
        let mut input = std::io::Cursor::new([vec![b'x'; MAX_LINE * 3], b"\n{}\nlast".to_vec()].concat());
        assert_eq!(read_line(&mut input), Some(Err(())));
        assert_eq!(read_line(&mut input), Some(Ok(b"{}".to_vec())));
        assert_eq!(read_line(&mut input), Some(Ok(b"last".to_vec())));
        assert_eq!(read_line(&mut input), None);
    }
}
