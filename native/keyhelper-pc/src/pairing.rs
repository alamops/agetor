//! The pairing window's rules, the same on Windows and Linux and as native/keyhelper/PairingWindow.swift: the only place a phone can ever
//! be added. The platform draws (`View`) and calls back; nothing here draws, so the rules are tested with a window that is not there.
//!
//! The window shows no text from an agent: only the phone's cleaned name and this computer's, as plain text.

use std::sync::Arc;
use std::sync::mpsc::{Receiver, channel};
use std::time::{SystemTime, UNIX_EPOCH};

use qrcodegen::{QrCode, QrCodeEcc};
use serde_json::{Map, Value, json};
use zeroize::Zeroizing;

use crate::codec::{base64url, canonical, clean_name, hex, mailbox_id, pairing_mailbox_key, sas, unhex};
use crate::error::{HelperError, Result, bad_args};
use crate::keys::{Keys, Presence, Registry, random};

/// The longest a window may stay open, whatever the core asks for.
const MAX_WINDOW_MS: i64 = 10 * 60 * 1000;
const CODE_TRIES: u32 = 3;
const PASSWORD_TRIES: u32 = 5;
pub const PASSWORD_MIN: usize = 8;

pub struct Level {
    pub id: &'static str,
    pub title: &'static str,
    pub detail: &'static str,
}

pub const LEVELS: [Level; 3] = [
    Level { id: "respond", title: "Respond", detail: "Read tasks, answer questions, approve plans and stop runs." },
    Level {
        id: "operate",
        title: "Operate",
        detail: "Everything in Respond, plus making, running, moving to the archive and deleting tasks, switching accounts and previewing any file on this computer.",
    },
    Level {
        id: "configure",
        title: "Configure",
        detail: "Everything in Operate, plus using a terminal of this computer, making and changing projects, pipelines and Agents, and turning coding agents on and off.",
    },
];

const CONFIGURE_WARNING: &str = "This phone can then run any command in a terminal of this computer, add folders of it to projects, change what agents are told, and decide what they do without asking you. Choose this for your own phone only, and press Allow to go on.";

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// How the owner proves presence on this platform, which decides what the window asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PresenceKind {
    /// Windows Hello draws its own prompt.
    Hello,
    /// The first phone: the owner picks the pairing password.
    NewPassword,
    /// Every later phone: the owner types it.
    Password,
}

pub struct PairRequest {
    handshake_hash: Vec<u8>,
    device_id: String,
    name: String,
    platform: &'static str,
    session_pub: Vec<u8>,
    approve_pub: Vec<u8>,
    push_pub: Vec<u8>,
    enrolled_at: i64,
}

/// Longest string argument the helper accepts, in bytes. The core never sends more.
const MAX_STRING: usize = 2048;

pub fn arg_string<'a>(args: &'a Map<String, Value>, key: &str, max: usize) -> Result<&'a str> {
    args.get(key)
        .and_then(Value::as_str)
        .filter(|s| s.len() <= max.min(MAX_STRING))
        .ok_or_else(|| bad_args(format!("{key} missing or too long")))
}

pub fn arg_hex(args: &Map<String, Value>, key: &str, bytes: usize) -> Result<Vec<u8>> {
    unhex(arg_string(args, key, bytes * 2)?)
        .filter(|d| d.len() == bytes)
        .ok_or_else(|| bad_args(format!("{key} must be {bytes} bytes of lowercase hex")))
}

pub fn arg_int(args: &Map<String, Value>, key: &str) -> Result<i64> {
    args.get(key)
        .and_then(Value::as_i64)
        .filter(|n| (0..=(1 << 53)).contains(n))
        .ok_or_else(|| bad_args(format!("{key} must be a non-negative integer")))
}

impl PairRequest {
    pub fn parse(args: &Map<String, Value>) -> Result<Self> {
        let name = clean_name(arg_string(args, "name", 400)?);
        if name.is_empty() {
            return Err(bad_args("name is empty after cleaning"));
        }
        let platform = match arg_string(args, "platform", 16)? {
            "ios" => "ios",
            "android" => "android",
            _ => return Err(bad_args("platform must be ios or android")),
        };
        arg_string(args, "appVersion", 64)?;
        let session_pub = arg_hex(args, "sessionPub", 65)?;
        let approve_pub = arg_hex(args, "approvePub", 65)?;
        if session_pub[0] != 4 || approve_pub[0] != 4 {
            return Err(bad_args("P-256 keys must be uncompressed"));
        }
        Ok(Self {
            handshake_hash: arg_hex(args, "handshakeHash", 32)?,
            device_id: hex(&arg_hex(args, "deviceId", 16)?),
            name,
            platform,
            session_pub,
            approve_pub,
            push_pub: arg_hex(args, "pushPub", 32)?,
            enrolled_at: arg_int(args, "enrolledAt")?,
        })
    }

    /// Canonical JSON of exactly what the core re-derives and verifies (`registryEntryJson`, src/bun/remote/registry.ts).
    fn entry(&self, level: &str) -> String {
        canonical(&json!({
            "id": self.device_id,
            "name": self.name,
            "platform": self.platform,
            "session_pub": hex(&self.session_pub),
            "approve_pub": hex(&self.approve_pub),
            "push_pub": hex(&self.push_pub),
            "level": level,
            "enrolled_at": self.enrolled_at,
        }))
    }
}

pub struct PairResult {
    pub level: &'static str,
    pub entry: String,
    pub sig: Vec<u8>,
}

pub type Reply<T> = Box<dyn FnOnce(Result<T>) + Send>;

/// What the core asks of the window, handed to the thread that draws.
pub enum Command {
    Begin { relay_url: String, name: String, expires_at: i64, core_pub: [u8; 32], reply: Reply<Begun> },
    Complete { request: PairRequest, reply: Reply<PairResult> },
    Cancel { reply: Reply<()> },
    /// The core is gone: the window goes too.
    Quit,
}

pub struct Begun {
    pub secret: Zeroizing<[u8; 32]>,
    pub qr: String,
}

/// What the owner filled in.
pub struct Form {
    pub code: String,
    pub level: usize,
    pub password: Zeroizing<String>,
    pub password_again: Zeroizing<String>,
}

/// The platform's window. Every call comes on the thread that draws.
pub trait View {
    /// The phone connected: the QR code goes and the form comes.
    fn show_form(&mut self, phone: &str, presence: PresenceKind);
    fn set_status(&mut self, text: &str);
    fn set_button(&mut self, text: &str, enabled: bool);
    fn clear_code(&mut self);
    fn clear_passwords(&mut self);
    /// The system draws its own prompt next: nothing of ours may cover it.
    fn before_prompt(&mut self) {}
}

/// Whether the window stays.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum After {
    Stay,
    Close,
}

pub struct Session {
    expires_at: i64,
    pending: Option<(Arc<PairRequest>, Reply<PairResult>)>,
    presence: PresenceKind,
    wrong_codes: u32,
    wrong_passwords: u32,
    /// The owner was warned about Configure and has not pressed yet.
    warned: bool,
    signing: Option<Receiver<Result<PairResult>>>,
    keys: Arc<Keys>,
    registry: Arc<dyn Registry>,
    /// `window-closed` or `pairing-cancelled`, told to the core once.
    event: Box<dyn Fn(&'static str) + Send>,
}

/// Everything the window needs to be drawn.
pub struct Opening {
    pub session: Session,
    pub begun: Begun,
    pub code: QrCode,
    pub computer: String,
}

pub fn open(
    relay_url: &str, name: &str, expires_at: i64, core_pub: &[u8; 32], keys: Arc<Keys>, registry: Arc<dyn Registry>,
    event: Box<dyn Fn(&'static str) + Send>,
) -> Result<Opening> {
    let left = expires_at - now_ms();
    if left <= 0 || left > MAX_WINDOW_MS {
        return Err(bad_args("expiresAt must be within 10 minutes"));
    }
    let secret = random::<32>()?;
    let mut computer = clean_name(name);
    if computer.is_empty() {
        computer = "Computer".into();
    }
    let qr = base64url(
        canonical(&json!({
            "fmt": 2,
            "corePub": hex(core_pub),
            "relayUrl": relay_url,
            "mailbox": hex(&mailbox_id(&pairing_mailbox_key(secret.as_slice()))),
            "pairingSecret": hex(secret.as_slice()),
            "expiresAt": expires_at,
            "macName": computer,
        }))
        .as_bytes(),
    );
    let code = QrCode::encode_text(&qr, QrCodeEcc::Medium).map_err(|_| bad_args("the relay address is too long for a QR code"))?;
    let session = Session {
        expires_at,
        pending: None,
        presence: PresenceKind::Hello,
        wrong_codes: 0,
        wrong_passwords: 0,
        warned: false,
        signing: None,
        keys,
        registry,
        event,
    };
    Ok(Opening { session, begun: Begun { secret, qr }, code, computer })
}

impl Session {
    pub fn complete(&mut self, request: PairRequest, reply: Reply<PairResult>, view: &mut dyn View) {
        if self.pending.is_some() {
            return reply(Err(HelperError::new("busy", "a pairing is already in progress")));
        }
        if now_ms() >= self.expires_at {
            return reply(Err(HelperError::new("expired", "the pairing window expired")));
        }
        self.presence = match presence_kind(self.registry.as_ref()) {
            Ok(p) => p,
            Err(e) => return reply(Err(e)),
        };
        let phone = format!("{} ({})", request.name, if request.platform == "ios" { "iPhone or iPad" } else { "Android" });
        self.pending = Some((Arc::new(request), reply));
        view.show_form(&phone, self.presence);
        view.set_status("A phone connected.");
    }

    /// The Add button, or Enter.
    pub fn submit(&mut self, form: Form, view: &mut dyn View) -> After {
        let Some((request, _)) = &self.pending else { return After::Stay };
        if self.signing.is_some() {
            return After::Stay;
        }
        if now_ms() >= self.expires_at {
            return self.cancel("expired");
        }
        if form.code.trim() != sas(&request.handshake_hash) {
            self.wrong_codes += 1;
            if self.wrong_codes >= CODE_TRIES {
                return self.cancel("wrong-code");
            }
            let left = CODE_TRIES - self.wrong_codes;
            view.set_status(&format!("That code does not match. {left} {} left.", if left == 1 { "try" } else { "tries" }));
            view.clear_code();
            return After::Stay;
        }
        let problem = match self.presence {
            PresenceKind::NewPassword if form.password.chars().count() < PASSWORD_MIN => {
                Some(format!("Choose a pairing password of at least {PASSWORD_MIN} characters."))
            }
            PresenceKind::NewPassword if *form.password != *form.password_again => Some("The two passwords are not the same.".into()),
            PresenceKind::Password if form.password.is_empty() => Some("Type your pairing password.".into()),
            _ => None,
        };
        if let Some(text) = problem {
            view.set_status(&text);
            return After::Stay;
        }
        let level = LEVELS.get(form.level).unwrap_or(&LEVELS[0]).id;
        if level == "configure" && !self.warned {
            self.warned = true;
            view.set_status(CONFIGURE_WARNING);
            view.set_button("Allow", true);
            return After::Stay;
        }
        view.set_button("Add phone", false);
        view.set_status(if self.presence == PresenceKind::Hello { "Waiting for Windows Hello…" } else { "Checking the password…" });
        view.before_prompt();
        let presence = Presence { password: (self.presence != PresenceKind::Hello).then_some(form.password) };
        let (request, keys, registry) = (request.clone(), self.keys.clone(), self.registry.clone());
        let (tx, rx) = channel();
        // Off this thread: Windows Hello waits for the owner, and a password takes a moment to check.
        std::thread::spawn(move || {
            let _ = tx.send(sign_entry(&request, level, &keys, registry.as_ref(), &presence));
        });
        self.signing = Some(rx);
        After::Stay
    }

    /// The owner picked another level: the warning about Configure is asked again.
    pub fn level_changed(&mut self, view: &mut dyn View) {
        if self.warned && self.signing.is_none() {
            self.warned = false;
            view.set_button("Add phone", true);
            view.set_status("A phone connected.");
        }
    }

    /// Several times a second while the window is open: the answer of the signature, and the time.
    pub fn tick(&mut self, view: &mut dyn View) -> After {
        if let Some(rx) = &self.signing {
            use std::sync::mpsc::TryRecvError;
            let result = match rx.try_recv() {
                Ok(r) => r,
                Err(TryRecvError::Empty) => return self.expire(),
                Err(TryRecvError::Disconnected) => Err(HelperError::new("internal", "signing failed")),
            };
            self.signing = None;
            if let Err(e) = &result
                && e.code == "wrong-password"
            {
                self.wrong_passwords += 1;
                if self.wrong_passwords < PASSWORD_TRIES {
                    view.set_status("That is not the pairing password. Try again.");
                    view.set_button("Add phone", true);
                    view.clear_passwords();
                    self.warned = false;
                    return After::Stay;
                }
            }
            let result = result.map_err(|e| if e.code == "wrong-password" { HelperError::new("auth-failed", e.message) } else { e });
            if let Some((_, reply)) = self.pending.take() {
                reply(result);
            }
            return After::Close;
        }
        self.expire()
    }

    fn expire(&mut self) -> After {
        if now_ms() >= self.expires_at { self.cancel("expired") } else { After::Stay }
    }

    /// Cancel, three wrong codes, or no time left.
    pub fn cancel(&mut self, reason: &'static str) -> After {
        if let Some((_, reply)) = self.pending.take() {
            let message = match reason {
                "expired" => "the pairing window expired",
                "wrong-code" => "the code was wrong three times",
                _ => "pairing was cancelled",
            };
            reply(Err(HelperError::new(reason, message)));
        }
        (self.event)("pairing-cancelled");
        After::Close
    }

    /// The owner closed the window with its close button.
    pub fn closed(&mut self) {
        if let Some((_, reply)) = self.pending.take() {
            reply(Err(HelperError::new("cancelled", "the pairing window was closed")));
        }
        (self.event)("window-closed");
    }
}

fn presence_kind(registry: &dyn Registry) -> Result<PresenceKind> {
    Ok(if cfg!(windows) {
        PresenceKind::Hello
    } else if registry.public_key()?.is_some() {
        PresenceKind::Password
    } else {
        PresenceKind::NewPassword
    })
}

/// The id is recorded as signed BEFORE the signature leaves the helper.
fn sign_entry(request: &PairRequest, level: &'static str, keys: &Keys, registry: &dyn Registry, presence: &Presence) -> Result<PairResult> {
    let entry = request.entry(level);
    keys.record_signed(&request.device_id)?;
    let sig = registry.sign(entry.as_bytes(), presence)?;
    Ok(PairResult { level, entry, sig })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::testing::FakeRegistry;
    use crate::store::testing::memory_store;
    use std::sync::Mutex;

    #[derive(Default)]
    struct FakeView {
        status: String,
        button: (String, bool),
        presence: Option<PresenceKind>,
        cleared: u32,
    }
    impl View for FakeView {
        fn show_form(&mut self, _phone: &str, presence: PresenceKind) {
            self.presence = Some(presence);
            self.button = ("Add phone".into(), true);
        }
        fn set_status(&mut self, text: &str) {
            self.status = text.into();
        }
        fn set_button(&mut self, text: &str, enabled: bool) {
            self.button = (text.into(), enabled);
        }
        fn clear_code(&mut self) {
            self.cleared += 1;
        }
        fn clear_passwords(&mut self) {
            self.cleared += 1;
        }
    }

    type Answer = Arc<Mutex<Option<Result<PairResult>>>>;
    struct World {
        session: Session,
        view: FakeView,
        registry: Arc<FakeRegistry>,
        keys: Arc<Keys>,
        events: Arc<Mutex<Vec<&'static str>>>,
        answer: Answer,
    }

    fn args() -> Map<String, Value> {
        let point = format!("04{}", "11".repeat(64));
        json!({
            "handshakeHash": "22".repeat(32), "deviceId": "ab".repeat(16), "name": " Ana's\u{202e} iPhone", "platform": "ios", "appVersion": "1.0",
            "sessionPub": point, "approvePub": point, "pushPub": "33".repeat(32), "enrolledAt": 1_800_000_000_000i64,
        })
        .as_object()
        .unwrap()
        .clone()
    }

    fn world(ms: i64) -> World {
        let keys = Arc::new(Keys::new(Arc::new(memory_store().0)));
        let registry = Arc::new(FakeRegistry::default());
        let events = Arc::new(Mutex::new(Vec::new()));
        let seen = events.clone();
        let opening = open(
            "wss://relay.example.test/v1", "Ana's PC", now_ms() + ms, &[1; 32], keys.clone(), registry.clone(),
            Box::new(move |e| seen.lock().unwrap().push(e)),
        )
        .unwrap();
        World { session: opening.session, view: FakeView::default(), registry, keys, events, answer: Arc::default() }
    }

    impl World {
        fn connect(&mut self) {
            let answer = self.answer.clone();
            self.session.complete(PairRequest::parse(&args()).unwrap(), Box::new(move |r| *answer.lock().unwrap() = Some(r)), &mut self.view);
        }
        fn submit(&mut self, code: &str, level: usize, password: &str) -> After {
            let form = Form { code: code.into(), level, password: Zeroizing::new(password.into()), password_again: Zeroizing::new(password.into()) };
            self.session.submit(form, &mut self.view)
        }
        fn settle(&mut self) -> After {
            for _ in 0..200 {
                if self.session.signing.is_none() {
                    return After::Stay;
                }
                if self.session.tick(&mut self.view) == After::Close {
                    return After::Close;
                }
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            panic!("the signature never came");
        }
        fn error(&self) -> &'static str {
            self.answer.lock().unwrap().as_ref().expect("an answer").as_ref().err().expect("an error").code
        }
    }

    fn code() -> String {
        sas(&[0x22; 32])
    }

    #[test]
    fn the_right_code_signs_the_canonical_entry_at_the_chosen_level() {
        let mut w = world(60_000);
        w.connect();
        assert_eq!(w.submit(&format!(" {} ", code()), 1, "correct horse"), After::Stay);
        assert_eq!(w.settle(), After::Close);
        let answer = w.answer.lock().unwrap().take().unwrap().unwrap();
        assert_eq!(answer.level, "operate");
        assert!(answer.entry.starts_with("{\"approve_pub\":\"04"));
        assert!(answer.entry.contains("\"level\":\"operate\",\"name\":\"Ana's iPhone\",\"platform\":\"ios\""));
        assert_eq!(w.registry.signed.lock().unwrap()[0], answer.entry.as_bytes());
        // Recorded, so Revoke all covers it.
        assert_eq!(w.keys.revoke_all(w.registry.as_ref()).unwrap().0, ["ab".repeat(16)]);
        assert!(w.events.lock().unwrap().is_empty());
    }

    #[test]
    fn three_wrong_codes_end_the_pairing_and_sign_nothing() {
        let mut w = world(60_000);
        w.connect();
        let wrong = if code() == "000000" { "000001" } else { "000000" };
        assert_eq!(w.submit(wrong, 0, "correct horse"), After::Stay);
        assert_eq!(w.view.status, "That code does not match. 2 tries left.");
        assert_eq!(w.submit(wrong, 0, "correct horse"), After::Stay);
        assert_eq!(w.submit(wrong, 0, "correct horse"), After::Close);
        assert_eq!(w.error(), "wrong-code");
        assert!(w.registry.signed.lock().unwrap().is_empty());
        assert_eq!(*w.events.lock().unwrap(), ["pairing-cancelled"]);
    }

    #[test]
    fn configure_takes_a_second_yes() {
        let mut w = world(60_000);
        w.connect();
        w.submit(&code(), 2, "correct horse");
        assert_eq!(w.view.button, ("Allow".into(), true));
        assert!(w.session.signing.is_none());
        w.session.level_changed(&mut w.view);
        w.submit(&code(), 2, "correct horse");
        assert!(w.session.signing.is_none());
        w.submit(&code(), 2, "correct horse");
        assert_eq!(w.settle(), After::Close);
        assert_eq!(w.answer.lock().unwrap().take().unwrap().unwrap().level, "configure");
    }

    #[test]
    fn a_refused_signature_ends_the_pairing() {
        let mut w = world(60_000);
        w.connect();
        *w.registry.fail.lock().unwrap() = Some(HelperError::new("auth-failed", "no"));
        w.submit(&code(), 0, "correct horse");
        assert_eq!(w.settle(), After::Close);
        assert_eq!(w.error(), "auth-failed");
    }

    #[cfg(not(windows))]
    #[test]
    fn the_first_phone_picks_a_password_and_a_wrong_one_can_be_typed_again() {
        let mut w = world(60_000);
        w.connect();
        assert_eq!(w.view.presence, Some(PresenceKind::NewPassword));
        w.submit(&code(), 0, "short");
        assert!(w.view.status.contains("at least 8"));
        assert!(w.session.signing.is_none());

        let mut w = world(60_000);
        *w.registry.exists.lock().unwrap() = true;
        w.connect();
        assert_eq!(w.view.presence, Some(PresenceKind::Password));
        for _ in 1..PASSWORD_TRIES {
            *w.registry.fail.lock().unwrap() = Some(HelperError::new("wrong-password", "no"));
            w.submit(&code(), 0, "x");
            assert_eq!(w.settle(), After::Stay);
            assert_eq!(w.view.button, ("Add phone".into(), true));
        }
        *w.registry.fail.lock().unwrap() = Some(HelperError::new("wrong-password", "no"));
        w.submit(&code(), 0, "x");
        assert_eq!(w.settle(), After::Close);
        assert_eq!(w.error(), "auth-failed");
    }

    #[test]
    fn time_and_closing_end_it() {
        let mut w = world(30);
        w.connect();
        std::thread::sleep(std::time::Duration::from_millis(40));
        assert_eq!(w.session.tick(&mut w.view), After::Close);
        assert_eq!(w.error(), "expired");

        let mut w = world(60_000);
        w.connect();
        w.session.closed();
        assert_eq!(w.error(), "cancelled");
        assert_eq!(*w.events.lock().unwrap(), ["window-closed"]);
    }

    #[test]
    fn a_window_needs_a_time_within_ten_minutes_and_a_request_strict_arguments() {
        let keys = Arc::new(Keys::new(Arc::new(memory_store().0)));
        let try_open = |at: i64| {
            open("wss://r.test", "", at, &[1; 32], keys.clone(), Arc::new(FakeRegistry::default()), Box::new(|_| ())).map(|o| o.computer)
        };
        assert_eq!(try_open(now_ms() - 1).unwrap_err().code, "bad-args");
        assert_eq!(try_open(now_ms() + 11 * 60_000).unwrap_err().code, "bad-args");
        assert_eq!(try_open(now_ms() + 60_000).unwrap(), "Computer");
        for (key, value) in [
            ("name", json!("\u{200b}")), ("platform", json!("web")), ("sessionPub", json!(format!("02{}", "11".repeat(64)))),
            ("deviceId", json!("AB".repeat(16))), ("enrolledAt", json!(-1)), ("enrolledAt", json!(true)), ("enrolledAt", json!(1.5)),
        ] {
            let mut a = args();
            a.insert(key.into(), value);
            assert_eq!(PairRequest::parse(&a).err().expect(key).code, "bad-args");
        }
    }
}
