//! Which Job Hound server is this user's: `<data folder>/run.json`, and the
//! proof a server gives with it (the server's side is
//! apps/server/src/core/runfile.mjs).
//!
//!   { "port": 8787, "pid": 1234, "secret": "<64 hex characters>", "startedAt": "<ISO time>" }
//!
//! A port on 127.0.0.1 is shared by every account on the computer, and by a
//! Job Hound started with another data folder, so "a Job Hound answers there"
//! does not say whose it is. A server writes this file into its data folder
//! once it listens (only the folder's owner can read it) with a secret that is
//! new on every start, and answers `GET /api/health?proof=<nonce>` with
//! hex(HMAC-SHA256(key = the secret's 32 bytes, message = the nonce's text)).
//! The shell sends a fresh random nonce, works the proof out from the file in
//! its own data folder (datadir.rs) and compares the two in constant time: a
//! server whose proof matches uses this app's data folder. The secret is
//! never sent, never logged, and not printed by Debug.
//!
//! The same secret makes the one-time links that let a window or a browser
//! in (`/open/<ticket>`): `1.<expires>.<nonce>.<mac>`, good until `expires`
//! (milliseconds since 1970) and only once. Only a program that can read
//! run.json can make one, and a restart makes a new secret, so a link made
//! before it stops working. The shell makes one each time it sends its
//! window, or the default browser, to the server. And the run id, the MAC of
//! a fixed text, ties the program header (localkey.rs) to this run.
//!
//! Every text made with the secret holds a character that is not a hex
//! digit, so no proof (the MAC of a nonce of hex digits, which anyone on this
//! computer may ask for) is ever a ticket's MAC or the run id.

use std::fmt;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::Value;
use sha2::{Digest, Sha256};

pub const FILE_NAME: &str = "run.json";

/// How long a link the shell makes is good for. It is used at once (the
/// window or the browser opens it), and a minute leaves room for a slow start.
pub const TICKET_LIFE_MS: u64 = 60_000;

/// The server's exit code when it did not start because another server
/// already runs on its data folder (apps/server/src/index.mjs
/// EXIT_ALREADY_RUNNING). The shell then attaches to that one.
pub const EXIT_ALREADY_RUNNING: i32 = 20;

#[derive(Clone, PartialEq, Eq)]
pub struct RunFile {
    pub port: u16,
    pub pid: u32,
    secret: [u8; 32],
}

impl fmt::Debug for RunFile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RunFile").field("port", &self.port).field("pid", &self.pid).field("secret", &"(not shown)").finish()
    }
}

impl RunFile {
    /// The file's text → a run file, or None when it is not one (the same
    /// checks as the server's readRunFile).
    pub fn parse(text: &str) -> Option<RunFile> {
        let Ok(Value::Object(map)) = serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) else {
            return None;
        };
        let port = map.get("port")?.as_u64().filter(|p| (1..=65535).contains(p))? as u16;
        let pid = map.get("pid")?.as_u64().filter(|p| (1..=u64::from(u32::MAX)).contains(p))? as u32;
        let text = map.get("secret")?.as_str()?;
        if text.len() != 64 || !text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            return None;
        }
        let bytes = from_hex(text)?;
        let mut secret = [0u8; 32];
        secret.copy_from_slice(&bytes);
        Some(RunFile { port, pid, secret })
    }

    /// `<data_dir>/run.json`, or None when it is missing or not a run file.
    pub fn read(data_dir: &Path) -> Option<RunFile> {
        RunFile::parse(&std::fs::read_to_string(data_dir.join(FILE_NAME)).ok()?)
    }

    /// Whether `proof`, as a server sent it, is the proof of `nonce` made with
    /// this file's secret. Compared in constant time.
    pub fn proves(&self, nonce: &str, proof: Option<&str>) -> bool {
        let Some(given) = proof.filter(|p| p.len() == 64).and_then(from_hex) else {
            return false;
        };
        same(&given, &hmac_sha256(&self.secret, nonce.as_bytes()))
    }

    /// This run's id, as hex: what the program header is bound to.
    pub fn run_id(&self) -> String {
        to_hex(&hmac_sha256(&self.secret, b"job-hound run 1"))
    }

    /// The ticket good until `expires` (milliseconds since 1970) with this
    /// `nonce` (32 lowercase hex digits); None when either is not one.
    pub fn ticket_with(&self, expires: u64, nonce: &str) -> Option<String> {
        if !(TICKET_EARLIEST..=TICKET_LATEST).contains(&expires) || !lower_hex(nonce, 32) {
            return None;
        }
        let mac = hmac_sha256(&self.secret, format!("job-hound open 1|{expires}|{nonce}").as_bytes());
        Some(format!("1.{expires}.{nonce}.{}", to_hex(&mac)))
    }

    /// A fresh ticket (16 random bytes for its nonce), good for `life_ms`
    /// from `now_ms`. None when the system gives no random bytes, or when
    /// that end is not a time a ticket can name.
    pub fn open_ticket(&self, now_ms: u64, life_ms: u64) -> Option<String> {
        let mut bytes = [0u8; 16];
        getrandom::fill(&mut bytes).ok()?;
        self.ticket_with(now_ms.checked_add(life_ms)?, &to_hex(&bytes))
    }
}

/// The times a ticket may name: 13 to 16 digits of milliseconds, the
/// server's pattern (from 2001 until long after anyone reads this).
const TICKET_EARLIEST: u64 = 1_000_000_000_000;
const TICKET_LATEST: u64 = 9_999_999_999_999_999;

/// Whether `text` has the shape of a ticket; nothing else goes in an address.
pub fn is_ticket(text: &str) -> bool {
    let mut parts = text.split('.');
    let (Some(one), Some(expires), Some(nonce), Some(mac), None) = (parts.next(), parts.next(), parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    one == "1"
        && (13..=16).contains(&expires.len())
        && !expires.starts_with('0')
        && expires.bytes().all(|b| b.is_ascii_digit())
        && lower_hex(nonce, 32)
        && lower_hex(mac, 64)
}

/// `http://127.0.0.1:<port>/open/<ticket>`, with `?to=<path>` when the page
/// to open is a path other than `/`. None when `ticket` is not one.
/// Always 127.0.0.1, never localhost: the server lets a browser in only
/// there, since localhost may mean [::1], where another program can listen.
pub fn open_address(port: u16, ticket: &str, to: Option<&str>) -> Option<String> {
    if !is_ticket(ticket) {
        return None;
    }
    let mut address = format!("http://127.0.0.1:{port}/open/{ticket}");
    if let Some(to) = to.filter(|t| t.starts_with('/') && *t != "/") {
        address.push_str("?to=");
        address.push_str(&component(to));
    }
    Some(address)
}

/// `text` as JavaScript's encodeURIComponent writes it, which the server's
/// own reading of the address undoes exactly.
fn component(text: &str) -> String {
    const KEEP: &[u8] = b"-_.!~*'()";
    let mut out = String::with_capacity(text.len());
    for &b in text.as_bytes() {
        if b.is_ascii_alphanumeric() || KEEP.contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Exactly `len` digits of 0-9 and a-f.
pub fn lower_hex(text: &str, len: usize) -> bool {
    text.len() == len && text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The time since 1970 by the computer's own clock, which is the clock the
/// server checks tickets and headers against. None before 1970.
pub fn now() -> Option<Duration> {
    SystemTime::now().duration_since(UNIX_EPOCH).ok()
}

/// Why no ticket or header was made. Said in the log; the ticket and the
/// header never are.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotMade {
    /// This app's data folder could not be worked out.
    NoDataFolder,
    /// run.json is missing or not a run file.
    NoRunFile,
    /// run.json names another port than the server's.
    OtherPort(u16),
    /// local-key.json is missing or damaged.
    NoKey,
    /// The system clock is not set to a time a ticket or header can name.
    NoClock,
    /// The system gave no random bytes.
    NoRandom,
    /// The address made did not come out as one (never expected).
    NoAddress,
}

impl NotMade {
    pub fn why(&self) -> String {
        match self {
            NotMade::NoDataFolder => "this app's data folder could not be worked out".into(),
            NotMade::NoRunFile => format!("{FILE_NAME} is missing or damaged"),
            NotMade::OtherPort(p) => format!("{FILE_NAME} names port {p}, not the server's"),
            NotMade::NoKey => format!("{} is missing or damaged", crate::localkey::FILE_NAME),
            NotMade::NoClock => "the system clock is not set to a usable time".into(),
            NotMade::NoRandom => "the system gave no random bytes".into(),
            NotMade::NoAddress => "the one-time address did not come out as an address".into(),
        }
    }
}

/// The one-time address into this app's own server on `port`, opening `to`,
/// made at `now_ms` from run.json as it was just read.
pub fn ticket_address(run: Option<&RunFile>, port: u16, now_ms: Option<u64>, to: Option<&str>) -> Result<String, NotMade> {
    let run = run.ok_or(NotMade::NoRunFile)?;
    if run.port != port {
        return Err(NotMade::OtherPort(run.port));
    }
    // A clock so far off that the ticket's time would not be one.
    let now_ms = now_ms.filter(|n| n.checked_add(TICKET_LIFE_MS).is_some_and(|e| (TICKET_EARLIEST..=TICKET_LATEST).contains(&e))).ok_or(NotMade::NoClock)?;
    let ticket = run.open_ticket(now_ms, TICKET_LIFE_MS).ok_or(NotMade::NoRandom)?;
    open_address(port, &ticket, to).ok_or(NotMade::NoAddress)
}

/// A fresh nonce: 32 random bytes from the system, as 64 hex characters.
/// None only when the system cannot give random bytes (then nothing can be
/// proved, and the shell attaches to nothing).
pub fn nonce() -> Option<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).ok()?;
    Some(to_hex(&bytes))
}

/// HMAC-SHA256 (RFC 2104) over sha2.
pub fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    const BLOCK: usize = 64;
    let mut k = [0u8; BLOCK];
    if key.len() > BLOCK {
        k[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    inner.update(k.map(|b| b ^ 0x36));
    inner.update(message);
    let inner = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(k.map(|b| b ^ 0x5c));
    outer.update(inner);
    let mut out = [0u8; 32];
    out.copy_from_slice(&outer.finalize());
    out
}

pub fn to_hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push(DIGITS[(b >> 4) as usize] as char);
        s.push(DIGITS[(b & 15) as usize] as char);
    }
    s
}

/// Hex (either case) → bytes, or None.
pub fn from_hex(text: &str) -> Option<Vec<u8>> {
    if text.len() % 2 != 0 {
        return None;
    }
    let digit = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
    text.as_bytes().chunks(2).map(|pair| Some(digit(pair[0])? << 4 | digit(pair[1])?)).collect()
}

/// Equal, in a time that does not depend on where they differ.
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// The file a server holds in its data folder as long as it runs
/// (apps/server/src/core/runfile.mjs LOCK_FILE).
#[cfg(windows)]
const LOCK_NAME: &str = "run.lock";

/// Whether a server holds this data folder now; None when the system does
/// not say. On Windows the server keeps the file open for itself alone, so
/// that opening it is refused; it is only opened to read, and let go of at
/// once. Elsewhere the file names a process, which may be long gone: None.
pub fn held(data_dir: &Path) -> Option<bool> {
    #[cfg(windows)]
    {
        const ERROR_SHARING_VIOLATION: i32 = 32;
        match std::fs::File::open(data_dir.join(LOCK_NAME)) {
            Ok(_) => Some(false),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(false),
            Err(e) if e.raw_os_error() == Some(ERROR_SHARING_VIOLATION) => Some(true),
            Err(_) => None,
        }
    }
    #[cfg(not(windows))]
    {
        let _ = data_dir;
        None
    }
}

/// Whether a process with this id is running. A process this user may not
/// look at counts as running: the system does not say it has ended.
#[cfg(windows)]
pub fn pid_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ACCESS_DENIED, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    if pid == 0 {
        return false;
    }
    // SAFETY: plain Win32 calls; the handle is closed before returning.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return GetLastError() == ERROR_ACCESS_DENIED;
        }
        let mut code = 0u32;
        let asked = GetExitCodeProcess(handle, &mut code) != 0;
        CloseHandle(handle);
        !asked || code == STILL_ACTIVE as u32
    }
}

#[cfg(unix)]
pub fn pid_alive(pid: u32) -> bool {
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    // SAFETY: signal 0 only asks whether the process exists.
    let r = unsafe { libc::kill(pid as libc::pid_t, 0) };
    r == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE: &str = include_str!("../../test/fixtures/server-identity.json");
    const SECRET: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";

    fn file(port: u16, pid: u32, secret: &str) -> String {
        format!(r#"{{"port":{port},"pid":{pid},"secret":"{secret}","startedAt":"2026-12-17T09:30:00.000Z"}}"#)
    }

    #[test]
    fn hmac_sha256_matches_rfc_4231() {
        // Test case 2: a short key.
        assert_eq!(to_hex(&hmac_sha256(b"Jefe", b"what do ya want for nothing?")), "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
        // Test case 6: a key longer than the block, hashed first.
        assert_eq!(
            to_hex(&hmac_sha256(&[0xaa; 131], b"Test Using Larger Than Block-Size Key - Hash Key First")),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
    }

    #[test]
    fn the_same_proofs_as_the_server() {
        let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
        let proofs = fixture["proofs"].as_array().unwrap();
        assert!(proofs.len() >= 3);
        for p in proofs {
            let (secret, nonce, proof) = (p["secret"].as_str().unwrap(), p["nonce"].as_str().unwrap(), p["proof"].as_str().unwrap());
            let run = RunFile::parse(&file(8787, 1, secret)).unwrap();
            assert!(run.proves(nonce, Some(proof)), "{nonce}");
            // Upper-case hex is the same proof.
            assert!(run.proves(nonce, Some(&proof.to_uppercase())), "{nonce}");
            // Another nonce, another proof.
            assert!(!run.proves(&format!("{nonce}0"), Some(proof)), "{nonce}");
        }
    }

    #[test]
    fn a_wrong_missing_or_malformed_proof_proves_nothing() {
        let run = RunFile::parse(&file(8787, 1, SECRET)).unwrap();
        let nonce = "0123456789abcdef0123456789abcdef";
        let right = "66fc66f2575a06af5f464345a49885beccb7cf1f922c7d126d3fe36c31683e0c";
        assert!(run.proves(nonce, Some(right)));
        let off_by_one = format!("{}d", &right[..63]);
        for bad in [None, Some(""), Some("00"), Some(&right[..62]), Some(&off_by_one[..]), Some("zz6fc66f2575a06af5f464345a49885beccb7cf1f922c7d126d3fe36c31683e0c")] {
            assert!(!run.proves(nonce, bad), "{bad:?}");
        }
        let other = RunFile::parse(&file(8787, 1, &"ab".repeat(32))).unwrap();
        assert!(!other.proves(nonce, Some(right)), "another secret");
    }

    #[test]
    fn reading_the_file() {
        let good = RunFile::parse(&file(18787, 4242, SECRET)).unwrap();
        assert_eq!((good.port, good.pid), (18787, 4242));
        assert_eq!(RunFile::parse(&format!("\u{feff}{}", file(18787, 4242, SECRET))), Some(good.clone()), "a byte order mark is tolerated");
        let upper = SECRET.to_uppercase();
        for bad in [
            "".to_string(),
            "{".into(),
            "[]".into(),
            "null".into(),
            file(0, 1, SECRET),
            file(65535, 1, SECRET).replace("65535", "65536"),
            file(8787, 0, SECRET),
            file(8787, 1, &SECRET[2..]),
            file(8787, 1, &upper),
            file(8787, 1, &format!("{}zz", &SECRET[2..])),
            r#"{"port":"8787","pid":1,"secret":"000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"}"#.into(),
            r#"{"port":8787,"pid":-1,"secret":"000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"}"#.into(),
            r#"{"port":8787.5,"pid":1,"secret":"000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"}"#.into(),
            r#"{"port":8787,"pid":1}"#.into(),
        ] {
            assert_eq!(RunFile::parse(&bad), None, "{bad}");
        }
        let dir = std::env::temp_dir().join(format!("jh-desktop-runfile-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(RunFile::read(&dir), None);
        std::fs::write(dir.join(FILE_NAME), file(8790, 7, SECRET)).unwrap();
        assert_eq!(RunFile::read(&dir).map(|r| r.port), Some(8790));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_secret_is_not_in_debug_output() {
        let run = RunFile::parse(&file(8787, 1, SECRET)).unwrap();
        let shown = format!("{run:?}");
        assert!(shown.contains("8787") && !shown.contains(SECRET) && !shown.contains("[0, 1, 2"), "{shown}");
    }

    #[test]
    fn nonces_are_fresh_hex_the_server_accepts() {
        let a = nonce().unwrap();
        let b = nonce().unwrap();
        assert_eq!(a.len(), 64);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    #[test]
    fn this_process_is_alive_and_an_ended_one_is_not() {
        assert!(pid_alive(std::process::id()));
        assert!(!pid_alive(0));
        let mut child = std::process::Command::new(if cfg!(windows) { "cmd" } else { "true" })
            .args(if cfg!(windows) { &["/c", "exit", "0"][..] } else { &[][..] })
            .spawn()
            .unwrap();
        let pid = child.id();
        child.wait().unwrap();
        // Waited for and reaped: the id names no process now (it could be
        // given to a new one, but not this quickly in practice).
        assert!(!pid_alive(pid), "{pid}");
    }

    const S: &str = "deb75be9d2be4f36a922d7b3d88225993961cb2fb89e5e506c7714228c4cf64f";

    #[test]
    fn the_worked_example_ticket_and_run_id() {
        let run = RunFile::parse(&file(8787, 1, S)).unwrap();
        assert_eq!(run.run_id(), "7f662c706fbb69bae69fb2857121b7fa41a973ad61bae01604a0fbdc885711b4");
        assert_eq!(
            run.ticket_with(1797508860000, "0123456789abcdef0123456789abcdef").as_deref(),
            Some("1.1797508860000.0123456789abcdef0123456789abcdef.a51c2959d8634446166c376f66d2628026ece20f58ac9a5bca04c60a9bdc5126")
        );
    }

    #[test]
    fn the_same_run_ids_and_tickets_as_the_server() {
        let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
        let lk = &fixture["localKey"];
        for c in lk["runIds"].as_array().unwrap() {
            let run = RunFile::parse(&file(8787, 1, c["secret"].as_str().unwrap())).unwrap();
            assert_eq!(run.run_id(), c["run"].as_str().unwrap());
        }
        let tickets = lk["tickets"].as_array().unwrap();
        assert!(tickets.len() >= 3);
        for c in tickets {
            let run = RunFile::parse(&file(8787, 1, c["secret"].as_str().unwrap())).unwrap();
            let made = run.ticket_with(c["expires"].as_u64().unwrap(), c["nonce"].as_str().unwrap()).unwrap();
            assert_eq!(made, c["ticket"].as_str().unwrap());
            assert!(is_ticket(&made), "{made}");
        }
        let bad = lk["badTickets"].as_array().unwrap();
        assert!(bad.len() >= 10);
        for b in bad {
            assert!(!is_ticket(b.as_str().unwrap()), "{b}");
        }
    }

    #[test]
    fn a_ticket_is_made_only_from_a_time_and_a_nonce_of_the_right_shape() {
        let run = RunFile::parse(&file(8787, 1, S)).unwrap();
        let nonce = "0123456789abcdef0123456789abcdef";
        assert!(run.ticket_with(1_000_000_000_000, nonce).is_some(), "the earliest time a ticket may name");
        assert!(run.ticket_with(9_999_999_999_999_999, nonce).is_some(), "the latest");
        assert_eq!(run.ticket_with(999_999_999_999, nonce), None);
        assert_eq!(run.ticket_with(10_000_000_000_000_000, nonce), None);
        for bad in ["", "0123456789ABCDEF0123456789ABCDEF", &nonce[1..], &format!("{nonce}0"), "0123456789abcdef0123456789abcdeg", "0123456789abcdef 123456789abcdef"] {
            assert_eq!(run.ticket_with(1797508860000, bad), None, "{bad}");
        }
    }

    #[test]
    fn a_fresh_ticket_is_good_for_its_life_and_never_the_same() {
        let run = RunFile::parse(&file(8787, 1, S)).unwrap();
        let now = 1797508800000;
        let a = run.open_ticket(now, TICKET_LIFE_MS).unwrap();
        let b = run.open_ticket(now, TICKET_LIFE_MS).unwrap();
        assert_ne!(a, b);
        for t in [&a, &b] {
            assert!(is_ticket(t), "{t}");
            let parts: Vec<&str> = t.split('.').collect();
            assert_eq!(parts[1], "1797508860000");
            // The server works the MAC out the same way.
            assert_eq!(run.ticket_with(1797508860000, parts[2]).as_deref(), Some(t.as_str()));
        }
        assert_eq!(TICKET_LIFE_MS, 60_000);
    }

    #[test]
    fn the_open_address() {
        let t = "1.1797508860000.0123456789abcdef0123456789abcdef.a51c2959d8634446166c376f66d2628026ece20f58ac9a5bca04c60a9bdc5126";
        let plain = format!("http://127.0.0.1:8787/open/{t}");
        assert_eq!(open_address(8787, t, None), Some(plain.clone()));
        assert_eq!(open_address(8787, t, Some("/")), Some(plain.clone()));
        assert_eq!(open_address(49213, t, None), Some(format!("http://127.0.0.1:49213/open/{t}")));
        // The page to open, encoded as JavaScript's encodeURIComponent does,
        // so the server reads back exactly the path and query it was given.
        assert_eq!(open_address(8787, t, Some("/roles?id=a b&x=1+2")), Some(format!("{plain}?to=%2Froles%3Fid%3Da%20b%26x%3D1%2B2")));
        assert_eq!(open_address(8787, t, Some("/a%20b/c#d")), Some(format!("{plain}?to=%2Fa%2520b%2Fc%23d")));
        assert_eq!(open_address(8787, t, Some("/-_.!~*'()")), Some(format!("{plain}?to=%2F-_.!~*'()")));
        assert_eq!(open_address(8787, t, Some("/caf\u{e9}")), Some(format!("{plain}?to=%2Fcaf%C3%A9")));
        // Only a path goes in: anything else opens the app's first page.
        assert_eq!(open_address(8787, t, Some("roles")), Some(plain.clone()));
        assert_eq!(open_address(8787, t, Some("")), Some(plain.clone()));
        // Only a ticket goes in the address.
        assert_eq!(open_address(8787, "x/../../api", None), None);
        assert_eq!(open_address(8787, &format!("{t}?a=1"), None), None);
    }

    #[test]
    fn a_ticket_address_needs_run_json_naming_this_port() {
        let run = RunFile::parse(&file(8787, 1, S)).unwrap();
        let made = ticket_address(Some(&run), 8787, Some(1797508800000), Some("/x")).unwrap();
        let rest = made.strip_prefix("http://127.0.0.1:8787/open/1.1797508860000.").unwrap();
        let (nonce, rest) = rest.split_once('.').unwrap();
        assert_eq!(nonce.len(), 32);
        assert!(rest.ends_with("?to=%2Fx"), "{made}");
        assert_eq!(ticket_address(None, 8787, Some(1797508800000), None), Err(NotMade::NoRunFile));
        assert_eq!(ticket_address(Some(&run), 8790, Some(1797508800000), None), Err(NotMade::OtherPort(8787)));
        assert_eq!(ticket_address(Some(&run), 8787, None, None), Err(NotMade::NoClock));
        assert_eq!(ticket_address(Some(&run), 8787, Some(5_000), None), Err(NotMade::NoClock), "a clock in 1970");
        for why in [NotMade::NoDataFolder, NotMade::NoRunFile, NotMade::OtherPort(8787), NotMade::NoKey, NotMade::NoClock, NotMade::NoRandom, NotMade::NoAddress] {
            let said = why.why();
            assert!(!said.is_empty() && !said.contains(S) && !said.contains("/open/"), "{said}");
        }
        assert!(now().is_some_and(|d| d.as_secs() > 1_700_000_000));
    }

    #[cfg(windows)]
    #[test]
    fn a_data_folder_is_held_while_a_server_has_its_lock_file_open_for_itself() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = std::env::temp_dir().join(format!("jh-desktop-held-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(held(&dir), Some(false), "no such folder");
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(held(&dir), Some(false), "no server ever ran");
        let lock = dir.join(LOCK_NAME);
        let hold = std::fs::OpenOptions::new().write(true).create_new(true).share_mode(0).open(&lock).unwrap();
        assert_eq!(held(&dir), Some(true));
        drop(hold);
        assert_eq!(held(&dir), Some(false), "left behind by a server that was ended");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_exit_code_and_file_name_are_the_servers() {
        // Pinned on the server's side too (apps/desktop/test/server-identity.test.mjs).
        assert_eq!(EXIT_ALREADY_RUNNING, 20);
        assert_eq!(FILE_NAME, "run.json");
    }
}
