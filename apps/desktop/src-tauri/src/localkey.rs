//! The data folder's key, `<data folder>/local-key.json` (the server's side is
//! apps/server/src/core/local-key.mjs), and the header the shell makes with it.
//!
//!   { "v": 1, "key": "<64 lowercase hex: 32 random bytes>", "note": "..." }
//!
//! Every account on the computer can reach 127.0.0.1, so the server answers
//! a program on this computer fully only when it proves it can read this file
//! (the data folder is private to its account). A program proves it with the
//! `X-Job-Hound-Local` header: `1.<seconds>.<mac>`, the MAC of the port, the
//! time and the server's run id (made from run.json's secret, runfile.rs). The
//! server takes it for two minutes, on that port, from that run only, so
//! whatever catches one (a server that died and a port taken meanwhile) can
//! use it only briefly, only on a port it holds itself, and never against the
//! next start of Job Hound.
//!
//! The shell sends it to one place: the server it started, when it asks how
//! many tasks are running before it quits or restarts to update (without it
//! the answer has no task counts). It is never sent while the shell looks for
//! its server: that proof needs no key.
//!
//! The file is read on every use, because the server makes it on its first
//! start: a fresh data folder has none until then. The key is never sent,
//! never logged, and not printed by Debug; only MACs made with it travel.

use std::fmt;
use std::io::Read;
use std::path::Path;

use serde_json::Value;

use crate::runfile::{from_hex, hmac_sha256, lower_hex, to_hex, NotMade, RunFile};

pub const FILE_NAME: &str = "local-key.json";

/// A key file is a few hundred bytes; anything over this counts as damaged,
/// so a huge file is never read into memory.
const MAX_BYTES: u64 = 64 * 1024;

#[derive(Clone, PartialEq, Eq)]
pub struct LocalKey {
    key: [u8; 32],
}

impl fmt::Debug for LocalKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LocalKey").field("key", &"(not shown)").finish()
    }
}

impl LocalKey {
    /// The file's text → the key, or None when it is not a key file. The
    /// same rules as the server's: one leading byte order mark is ignored,
    /// unknown fields are ignored, `v` is 1 and `key` is 64 lowercase hex
    /// digits.
    pub fn parse(text: &str) -> Option<LocalKey> {
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        let Ok(Value::Object(map)) = serde_json::from_str::<Value>(text) else {
            return None;
        };
        // As a number, the way JavaScript compares it: 1 and 1.0 are the same.
        if map.get("v").and_then(Value::as_f64) != Some(1.0) {
            return None;
        }
        let hex = map.get("key")?.as_str()?;
        if !lower_hex(hex, 64) {
            return None;
        }
        let mut key = [0u8; 32];
        key.copy_from_slice(&from_hex(hex)?);
        Some(LocalKey { key })
    }

    /// `<data_dir>/local-key.json`, read now; None when it is missing,
    /// unreadable, too big or not a key file.
    pub fn read(data_dir: &Path) -> Option<LocalKey> {
        let file = std::fs::File::open(data_dir.join(FILE_NAME)).ok()?;
        let mut bytes = Vec::new();
        file.take(MAX_BYTES + 1).read_to_end(&mut bytes).ok()?;
        if bytes.len() as u64 > MAX_BYTES {
            return None;
        }
        LocalKey::parse(std::str::from_utf8(&bytes).ok()?)
    }

    /// The `X-Job-Hound-Local` value for the server on `port` whose run id is
    /// `run`, made at `seconds` (since 1970).
    pub fn header(&self, port: u16, seconds: u64, run: &str) -> String {
        let mac = hmac_sha256(&self.key, format!("job-hound call 1|{port}|{seconds}|{run}").as_bytes());
        format!("1.{seconds}.{}", to_hex(&mac))
    }
}

/// Whether `text` has the shape of a header value; nothing else is put in a
/// request.
pub fn is_header(text: &str) -> bool {
    let mut parts = text.split('.');
    let (Some(one), Some(seconds), Some(mac), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    one == "1" && whole_number(seconds, 12) && lower_hex(mac, 64)
}

/// `0`, or up to `max` digits without a leading zero.
fn whole_number(text: &str, max: usize) -> bool {
    text == "0" || (!text.is_empty() && text.len() <= max && !text.starts_with('0') && text.bytes().all(|b| b.is_ascii_digit()))
}


/// The header for this app's own server on `port`, made at `seconds` from
/// the data folder's key and run.json as they were just read.
pub fn header_for(key: Option<&LocalKey>, run: Option<&RunFile>, port: u16, seconds: Option<u64>) -> Result<String, NotMade> {
    let run = run.ok_or(NotMade::NoRunFile)?;
    if run.port != port {
        return Err(NotMade::OtherPort(run.port));
    }
    let key = key.ok_or(NotMade::NoKey)?;
    let seconds = seconds.ok_or(NotMade::NoClock)?;
    Ok(key.header(port, seconds, &run.run_id()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE: &str = include_str!("../../test/fixtures/server-identity.json");
    const K: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
    const S: &str = "deb75be9d2be4f36a922d7b3d88225993961cb2fb89e5e506c7714228c4cf64f";

    fn fixture() -> Value {
        serde_json::from_str(FIXTURE).unwrap()
    }

    fn key(hex: &str) -> LocalKey {
        LocalKey::parse(&format!(r#"{{"v":1,"key":"{hex}"}}"#)).unwrap()
    }

    fn run(port: u16, secret: &str) -> RunFile {
        RunFile::parse(&format!(r#"{{"port":{port},"pid":1,"secret":"{secret}","startedAt":"2026-12-17T12:00:00.000Z"}}"#)).unwrap()
    }

    fn mac(k: &LocalKey, text: &str) -> String {
        to_hex(&hmac_sha256(&k.key, text.as_bytes()))
    }

    // The shell itself makes only the header; the id, the cookie and the page
    // token are worked out here to show that both sides make the same MACs
    // from the same key file.
    fn id(k: &LocalKey) -> String {
        mac(k, "job-hound id 1")[..8].to_string()
    }

    fn cookie(k: &LocalKey, port: u16, born: u64) -> (String, String) {
        (format!("jh_local_{port}_{}", id(k)), format!("1.{born}.{}", mac(k, &format!("job-hound cookie 1|{port}|{born}"))))
    }

    fn page_token(k: &LocalKey, port: u16, born: u64) -> String {
        format!("1.{}.{born}.{}", id(k), mac(k, &format!("job-hound page 1|{port}|{born}")))
    }

    #[test]
    fn the_worked_example() {
        // K, S, port 8787, 2026-12-17 12:00 UTC.
        let k = key(K);
        let r = run(8787, S);
        assert_eq!(id(&k), "2f438455");
        assert_eq!(r.run_id(), "7f662c706fbb69bae69fb2857121b7fa41a973ad61bae01604a0fbdc885711b4");
        assert_eq!(
            cookie(&k, 8787, 1797508800),
            ("jh_local_8787_2f438455".into(), "1.1797508800.450fc837a32fa79ed556b6d1aacde699aeb78832044d9d90a169367c2d386765".into())
        );
        assert_eq!(page_token(&k, 8787, 1797508800), "1.2f438455.1797508800.64068512fea5909a6ddb6b63d17e230c344cc33952bd43cf5fca9bafb81b4e25");
        assert_eq!(k.header(8787, 1797508800, &r.run_id()), "1.1797508800.00febc20f5bc38103dd0c04e7b731ebafe246fb37cda913ee93680e3cc4d0122");
    }

    #[test]
    fn the_same_ids_cookies_page_tokens_and_headers_as_the_server() {
        let f = fixture();
        let lk = &f["localKey"];
        let keys = lk["keys"].as_array().unwrap();
        assert!(keys.len() >= 2);
        for c in keys {
            assert_eq!(id(&key(c["key"].as_str().unwrap())), c["id"].as_str().unwrap());
        }
        let port = |c: &Value| u16::try_from(c["port"].as_u64().unwrap()).unwrap();
        for c in lk["cookies"].as_array().unwrap() {
            let (name, value) = cookie(&key(c["key"].as_str().unwrap()), port(c), c["born"].as_u64().unwrap());
            assert_eq!((name.as_str(), value.as_str()), (c["name"].as_str().unwrap(), c["value"].as_str().unwrap()));
        }
        for c in lk["pageTokens"].as_array().unwrap() {
            assert_eq!(page_token(&key(c["key"].as_str().unwrap()), port(c), c["born"].as_u64().unwrap()), c["token"].as_str().unwrap());
        }
        let headers = lk["headers"].as_array().unwrap();
        assert!(headers.len() >= 3);
        for c in headers {
            let r = run(port(c), c["secret"].as_str().unwrap());
            assert_eq!(r.run_id(), c["run"].as_str().unwrap());
            let value = key(c["key"].as_str().unwrap()).header(port(c), c["seconds"].as_u64().unwrap(), &r.run_id());
            assert_eq!(value, c["value"].as_str().unwrap());
            assert!(is_header(&value), "{value}");
        }
    }

    #[test]
    fn reading_the_key_file_by_the_servers_rules() {
        let f = fixture();
        let valid = f["localKey"]["validFiles"].as_array().unwrap();
        assert!(valid.len() >= 3);
        for c in valid {
            let k = LocalKey::parse(c["text"].as_str().unwrap()).unwrap_or_else(|| panic!("{}", c["name"]));
            assert_eq!(k, key(c["key"].as_str().unwrap()), "{}", c["name"]);
        }
        let damaged = f["localKey"]["damagedFiles"].as_array().unwrap();
        assert!(damaged.len() >= 10);
        for c in damaged {
            assert_eq!(LocalKey::parse(c["text"].as_str().unwrap()), None, "{}", c["name"]);
        }
        // JSON's 1.0 is the number 1, as it is to the server.
        assert!(LocalKey::parse(&format!(r#"{{"v":1.0,"key":"{K}"}}"#)).is_some());
        for v in ["true", "1.5", "[1]", "-1"] {
            assert_eq!(LocalKey::parse(&format!(r#"{{"v":{v},"key":"{K}"}}"#)), None, "{v}");
        }
    }

    #[test]
    fn the_file_is_read_on_each_use_and_a_big_one_is_damaged() {
        let dir = std::env::temp_dir().join(format!("jh-desktop-localkey-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(LocalKey::read(&dir), None, "a fresh data folder has no key yet");
        let text = format!(r#"{{"v":1,"key":"{K}"}}"#);
        std::fs::write(dir.join(FILE_NAME), &text).unwrap();
        assert_eq!(LocalKey::read(&dir), Some(key(K)));
        // Exactly the limit is still read; one byte more is damaged.
        let at_limit = format!("{text}{}", " ".repeat(MAX_BYTES as usize - text.len()));
        std::fs::write(dir.join(FILE_NAME), &at_limit).unwrap();
        assert_eq!(LocalKey::read(&dir), Some(key(K)));
        std::fs::write(dir.join(FILE_NAME), format!("{at_limit} ")).unwrap();
        assert_eq!(LocalKey::read(&dir), None);
        // Not text, or a folder by that name: no key.
        std::fs::write(dir.join(FILE_NAME), [0xff, 0xfe, b'{']).unwrap();
        assert_eq!(LocalKey::read(&dir), None);
        std::fs::remove_file(dir.join(FILE_NAME)).unwrap();
        std::fs::create_dir(dir.join(FILE_NAME)).unwrap();
        assert_eq!(LocalKey::read(&dir), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_key_is_not_in_debug_output() {
        let k = key(K);
        let shown = format!("{k:?}");
        assert!(shown.contains("not shown") && !shown.contains(K) && !shown.contains("[0, 1, 2"), "{shown}");
    }

    #[test]
    fn a_header_has_one_shape() {
        let good = "1.1797508800.00febc20f5bc38103dd0c04e7b731ebafe246fb37cda913ee93680e3cc4d0122";
        assert!(is_header(good));
        assert!(is_header(&format!("1.0.{}", "a".repeat(64))));
        assert!(is_header(&format!("1.999999999999.{}", "0".repeat(64))));
        for bad in [
            String::new(),
            "1".into(),
            format!("2.1797508800.{}", "a".repeat(64)),
            format!("1.01797508800.{}", "a".repeat(64)),
            format!("1.1000000000000.{}", "a".repeat(64)),
            format!("1.-1.{}", "a".repeat(64)),
            format!("1..{}", "a".repeat(64)),
            format!("1.1797508800.{}", "a".repeat(63)),
            format!("1.1797508800.{}", "a".repeat(65)),
            format!("1.1797508800.{}", "A".repeat(64)),
            format!("1.1797508800.{}g", "a".repeat(63)),
            format!("{good}\r\nX-Other: 1"),
            format!(" {good}"),
            format!("{good} "),
        ] {
            assert!(!is_header(&bad), "{bad:?}");
        }
    }

    #[test]
    fn a_header_needs_the_key_and_run_json_naming_this_port() {
        let k = key(K);
        let r = run(8787, S);
        let made = header_for(Some(&k), Some(&r), 8787, Some(1797508800)).unwrap();
        assert_eq!(made, "1.1797508800.00febc20f5bc38103dd0c04e7b731ebafe246fb37cda913ee93680e3cc4d0122");
        assert_eq!(header_for(Some(&k), None, 8787, Some(1797508800)), Err(NotMade::NoRunFile));
        assert_eq!(header_for(Some(&k), Some(&run(8790, S)), 8787, Some(1797508800)), Err(NotMade::OtherPort(8790)));
        assert_eq!(header_for(None, Some(&r), 8787, Some(1797508800)), Err(NotMade::NoKey));
        assert_eq!(header_for(Some(&k), Some(&r), 8787, None), Err(NotMade::NoClock));
        assert!(NotMade::NoKey.why().contains(FILE_NAME));
    }
}
