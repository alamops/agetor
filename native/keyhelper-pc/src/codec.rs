//! Hex, base64url, canonical JSON and the derivations shared with packages/remote-protocol/src. The vectors in
//! packages/remote-protocol/vectors prove that both sides agree (`agetor-keyhelper selftest-vectors <dir>`).

use hkdf::Hkdf;
use serde_json::Value;
use sha2::{Digest, Sha256};

pub fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(DIGITS[(b >> 4) as usize] as char);
        out.push(DIGITS[(b & 15) as usize] as char);
    }
    out
}

/// Strict lowercase hex.
pub fn unhex(s: &str) -> Option<Vec<u8>> {
    fn nibble(c: u8) -> Option<u8> {
        match c {
            b'0'..=b'9' => Some(c - b'0'),
            b'a'..=b'f' => Some(c - b'a' + 10),
            _ => None,
        }
    }
    let b = s.as_bytes();
    if !b.len().is_multiple_of(2) {
        return None;
    }
    b.as_chunks::<2>().0.iter().map(|[h, l]| Some(nibble(*h)? << 4 | nibble(*l)?)).collect()
}

/// base64url without padding.
pub fn base64url(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (chunk[0] as u32) << 16 | (*chunk.get(1).unwrap_or(&0) as u32) << 8 | *chunk.get(2).unwrap_or(&0) as u32;
        for i in 0..=chunk.len() {
            out.push(DIGITS[(n >> (18 - 6 * i) & 63) as usize] as char);
        }
    }
    out
}

/// RFC 8785 canonical JSON: the same bytes as packages/remote-protocol/src/canonical-json.ts.
pub fn canonical(value: &Value) -> String {
    let mut out = String::new();
    write_canonical(value, &mut out);
    out
}

fn write_canonical(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        // A JSON number is a double here, as it is in JavaScript. serde_json holds no NaN or infinity.
        Value::Number(n) => out.push_str(ryu_js::Buffer::new().format_finite(n.as_f64().unwrap_or(0.0))),
        Value::String(s) => write_string(s, out),
        Value::Array(items) => {
            out.push('[');
            for (i, v) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical(v, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            out.push('{');
            for (i, k) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_string(k, out);
                out.push(':');
                write_canonical(&map[k], out);
            }
            out.push('}');
        }
    }
}

fn write_string(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\t' => out.push_str("\\t"),
            '\n' => out.push_str("\\n"),
            '\u{0c}' => out.push_str("\\f"),
            '\r' => out.push_str("\\r"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

fn hkdf32(ikm: &[u8], info: &str) -> [u8; 32] {
    let mut out = [0u8; 32];
    Hkdf::<Sha256>::new(None, ikm).expand(info.as_bytes(), &mut out).expect("32 bytes is a valid HKDF length");
    out
}

/// Six digits: u32be(HKDF(handshake hash, "agetor-sas/1")[0..4]) mod 1,000,000.
pub fn sas(handshake_hash: &[u8]) -> String {
    let okm = hkdf32(handshake_hash, "agetor-sas/1");
    format!("{:06}", u32::from_be_bytes([okm[0], okm[1], okm[2], okm[3]]) % 1_000_000)
}

pub fn pairing_mailbox_key(secret: &[u8]) -> [u8; 32] {
    hkdf32(secret, "agetor-pairing/1")
}

pub fn mailbox_id(key: &[u8]) -> Vec<u8> {
    Sha256::digest(key)[..16].to_vec()
}

/// The longest name, in UTF-16 units, as the phone and the core count.
const NAME_MAX: usize = 40;

/// The same rule as `cleanDeviceName` in packages/remote-protocol/src/messages.ts: no control, bidi or invisible characters, single
/// spaces, at most 40 UTF-16 units. The core cleans too; both do, because the name comes from the phone and is drawn here.
pub fn clean_name(raw: &str) -> String {
    let kept: String = raw
        .chars()
        .filter(|c| {
            !matches!(*c as u32,
                0..=0x1f | 0x7f..=0x9f | 0xad | 0x61c | 0x180e | 0x200b..=0x200f | 0x202a..=0x202e | 0x2060..=0x2064 | 0x2066..=0x2069
                | 0xfe00..=0xfe0f | 0xfeff | 0xfff0..=0xfffb | 0xe0000..=0xe007f)
        })
        .collect();
    let mut out = kept.split_whitespace().collect::<Vec<_>>().join(" ");
    while out.encode_utf16().count() > NAME_MAX {
        out.pop();
    }
    out.trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_is_strict_and_lowercase() {
        assert_eq!(unhex("00ff10"), Some(vec![0, 255, 16]));
        assert_eq!(unhex("00FF"), None);
        assert_eq!(unhex("0"), None);
        assert_eq!(hex(&[0, 255, 16]), "00ff10");
    }

    #[test]
    fn base64url_has_no_padding() {
        assert_eq!(base64url(b""), "");
        assert_eq!(base64url(b"f"), "Zg");
        assert_eq!(base64url(b"fo"), "Zm8");
        assert_eq!(base64url(b"foo"), "Zm9v");
        assert_eq!(base64url(&[0xfb, 0xff]), "-_8");
    }

    #[test]
    fn a_name_loses_what_cannot_be_seen_and_is_capped() {
        assert_eq!(clean_name("  Ana\u{202e}\u{200b}'s \n  iPhone "), "Ana's iPhone");
        assert_eq!(clean_name(&"x".repeat(60)).len(), 40);
        assert_eq!(clean_name(&"💻".repeat(30)).encode_utf16().count(), 40);
        assert_eq!(clean_name("\u{200b}"), "");
    }
}
