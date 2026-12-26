//! The shell's own settings file, `desktop.json` in its config folder.
//!
//!   { "port": 59439, "closeNoticeShown": true, "updates": false,
//!     "updateStarted": { "from": "0.1.0", "to": "0.2.0" },
//!     "connect": { "url": "http://100.64.0.10:8787" } }
//!
//! `port` is there only when 8787 (or JOB_HOUND_PORT) was held by another
//! program and the shell picked a free port once; it is then used from then
//! on, because the app's local copy and its service worker belong to the
//! origin, port included. `closeNoticeShown`: the one-time "still running"
//! notification has been shown. `updates`: "Update automatically" in the
//! tray, on unless the file says false (update.rs). `updateStarted`: written
//! just before the shell hands over to an update's installer, read and
//! removed by the next start, which logs whether the update went in.
//! `connect`: the program opens the Job Hound of another computer, at that
//! address (connect.rs), and this computer's own server is not started. The
//! key alone decides that: with any value, a broken one too, the server
//! stays off, and only the user's own choice changes or removes it
//! (set_connect); every other save writes it back as it was. Beside the
//! address, `"homeNetworkAccepted": true` says that the user went on with it
//! on a home network, told that nothing is encrypted there; without it such
//! an address is not opened.
//!
//! The file is read as data. A missing or broken file means defaults, a port
//! that is not a whole number from 1 to 65535 is ignored, and keys this
//! version does not know are kept when the file is written again. Writes go
//! to a temporary file that then replaces the old one, so a crash mid-write
//! never leaves half a file.
//!
//! Two files are not taken for "nothing is set", because they may be a
//! connected computer's (Hold): one that is not JSON but still shows the
//! word connect counts as connected with its address lost, and one that is
//! there but cannot be read starts nothing until it can be. Neither is
//! written over before the user has chosen.

use std::fs;
use std::io::{self, Write};
use std::path::Path;
use std::thread;
use std::time::Duration;

use serde_json::{Map, Value};

pub const FILE_NAME: &str = "desktop.json";

#[derive(Debug, Clone, PartialEq)]
pub struct Settings {
    pub port: Option<u16>,
    pub close_notice_shown: bool,
    /// Timed update checks and background downloads (on by default).
    pub updates: bool,
    /// The versions of a restart to update, (from, to), until the next start.
    pub update_started: Option<(String, String)>,
    /// `connect` as the file has it, whatever it is; None when there is no
    /// such key. Changed only by set_connect.
    connect: Option<Value>,
    /// The file on disk is not to be written over yet.
    hold: Option<Hold>,
    /// Everything else that was in the file, written back untouched.
    other: Map<String, Value>,
}

/// Why the file is left as it is until the user chooses.
#[derive(Debug, Clone, PartialEq)]
pub enum Hold {
    /// Not JSON any more, but it still shows the word connect.
    Damaged,
    /// It is there and could not be read: why.
    Unread(String),
}

/// What only a computer that uses its own list has: made by Settings::mode
/// alone, and needed to start the server (server.rs), so nothing can start
/// it while desktop.json has a `connect`.
pub struct Local(());

pub enum Mode {
    /// This computer's own: its server is started or attached to.
    Own(Local),
    /// Another computer's: no server here.
    Other,
    /// The file could not be read (why): nothing is started on a guess.
    Unknown(String),
}

impl Default for Settings {
    fn default() -> Settings {
        Settings { port: None, close_notice_shown: false, updates: true, update_started: None, connect: None, hold: None, other: Map::new() }
    }
}

/// A port as found in the file: a whole number from 1 to 65535, else nothing.
pub fn port_value(v: &Value) -> Option<u16> {
    let n = v.as_u64()?;
    if (1..=65535).contains(&n) {
        Some(n as u16)
    } else {
        None
    }
}

impl Settings {
    pub fn from_json(text: &str) -> Settings {
        let Ok(Value::Object(mut map)) = serde_json::from_str::<Value>(text) else {
            // (Saved as UTF-16 by hand, the letters have zeros between them.)
            if text.replace('\0', "").contains("connect") {
                return Settings { connect: Some(Value::Null), hold: Some(Hold::Damaged), ..Settings::default() };
            }
            return Settings::default();
        };
        let port = map.remove("port").as_ref().and_then(port_value);
        let close_notice_shown = map.remove("closeNoticeShown").and_then(|v| v.as_bool()).unwrap_or(false);
        // Only false turns updates off: a value that is not a yes or a no
        // leaves them as they come.
        let updates = map.remove("updates").and_then(|v| v.as_bool()).unwrap_or(true);
        let update_started = map.remove("updateStarted").and_then(|v| {
            let text = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
            Some((text("from")?, text("to")?))
        });
        let connect = map.remove("connect");
        Settings { port, close_notice_shown, updates, update_started, connect, hold: None, other: map }
    }

    /// What `connect` holds; None on a computer that uses its own list.
    pub fn connect(&self) -> Option<&Value> {
        self.connect.as_ref()
    }

    pub fn hold(&self) -> Option<&Hold> {
        self.hold.as_ref()
    }

    /// Which Job Hound this program opens.
    pub fn mode(&self) -> Mode {
        match (&self.connect, &self.hold) {
            (Some(_), _) => Mode::Other,
            (None, Some(Hold::Unread(why))) => Mode::Unknown(why.clone()),
            (None, Some(Hold::Damaged)) => Mode::Other,
            (None, None) => Mode::Own(Local(())),
        }
    }

    /// Given only when desktop.json is known to have no `connect`.
    pub fn local(&self) -> Option<Local> {
        match self.mode() {
            Mode::Own(local) => Some(local),
            _ => None,
        }
    }

    /// The user's own choice: another computer (`Some`), or this one on its
    /// own (`None`). It also ends a Hold: the next save writes the file.
    pub fn set_connect(&mut self, connect: Option<Value>) {
        self.connect = connect;
        self.hold = None;
    }

    /// These settings with that choice, written to `path`. A file that could
    /// not be read is tried once more first: when it can be read by now, what
    /// else it holds is kept. When it still cannot, it is written over.
    pub fn choosing(&self, path: &Path, connect: Option<Value>) -> io::Result<Settings> {
        let mut next = match &self.hold {
            Some(Hold::Unread(_)) => Settings::load_trying(path, 1, Duration::ZERO),
            _ => self.clone(),
        };
        next.set_connect(connect);
        next.save(path)?;
        Ok(next)
    }

    pub fn to_json(&self) -> String {
        let mut map = self.other.clone();
        if let Some(port) = self.port {
            map.insert("port".into(), Value::from(port));
        }
        if self.close_notice_shown {
            map.insert("closeNoticeShown".into(), Value::Bool(true));
        }
        if !self.updates {
            map.insert("updates".into(), Value::Bool(false));
        }
        if let Some((from, to)) = &self.update_started {
            map.insert("updateStarted".into(), serde_json::json!({ "from": from, "to": to }));
        }
        if let Some(connect) = &self.connect {
            map.insert("connect".into(), connect.clone());
        }
        let mut text = serde_json::to_string_pretty(&Value::Object(map)).unwrap_or_else(|_| "{}".into());
        text.push('\n');
        text
    }

    /// Never fails: no file, or one that is not JSON, is the defaults (but
    /// see Hold). A file another program has open for a moment is tried
    /// again.
    pub fn load(path: &Path) -> Settings {
        Settings::load_trying(path, 5, Duration::from_millis(200))
    }

    fn load_trying(path: &Path, tries: u32, pause: Duration) -> Settings {
        let mut left = tries;
        loop {
            left = left.saturating_sub(1);
            match fs::read(path) {
                Ok(bytes) => return Settings::from_json(String::from_utf8_lossy(&bytes).trim_start_matches('\u{feff}')),
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Settings::default(),
                Err(e) if left == 0 => return Settings { hold: Some(Hold::Unread(e.to_string())), ..Settings::default() },
                Err(_) => thread::sleep(pause),
            }
        }
    }

    pub fn save(&self, path: &Path) -> io::Result<()> {
        match &self.hold {
            None => {}
            Some(Hold::Damaged) => return Err(io::Error::other("the file is damaged and still names a main computer, so it is left as it is until you choose again")),
            Some(Hold::Unread(_)) => return Err(io::Error::other("the file could not be read, so it is not written over")),
        }
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("json.tmp");
        {
            let mut f = fs::File::create(&tmp)?;
            f.write_all(self.to_json().as_bytes())?;
            f.sync_all()?;
        }
        // Replaces the old file in one step (MoveFileEx with REPLACE_EXISTING
        // on Windows, rename(2) elsewhere).
        fs::rename(&tmp, path).inspect_err(|_| {
            let _ = fs::remove_file(&tmp);
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("jh-desktop-settings-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn missing_or_broken_files_are_defaults() {
        let dir = temp_dir("missing");
        assert_eq!(Settings::load(&dir.join("nope.json")), Settings::default());
        for broken in ["", "{", "null", "[]", "42", "\"port\"", "{\"port\":"] {
            assert_eq!(Settings::from_json(broken), Settings::default(), "{broken:?}");
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn reads_port_and_notice() {
        let s = Settings::from_json(r#"{"port": 59439, "closeNoticeShown": true}"#);
        assert_eq!(s.port, Some(59439));
        assert!(s.close_notice_shown);
    }

    #[test]
    fn a_port_out_of_range_or_not_a_number_is_ignored() {
        for bad in [
            "0", "-1", "65536", "70000", "8787.5", "1e3", "\"8787\"", "true", "null", "[8787]", "{\"n\":1}",
            "18446744073709551616",
        ] {
            let s = Settings::from_json(&format!(r#"{{"port": {bad}, "closeNoticeShown": true}}"#));
            assert_eq!(s.port, None, "{bad}");
            assert!(s.close_notice_shown, "the rest of the file still counts ({bad})");
        }
        assert_eq!(Settings::from_json(r#"{"port": 1}"#).port, Some(1));
        assert_eq!(Settings::from_json(r#"{"port": 65535}"#).port, Some(65535));
    }

    #[test]
    fn a_notice_flag_that_is_not_true_is_false() {
        for v in ["false", "1", "\"true\"", "null"] {
            assert!(!Settings::from_json(&format!(r#"{{"closeNoticeShown": {v}}}"#)).close_notice_shown, "{v}");
        }
    }

    #[test]
    fn round_trip_keeps_unknown_keys() {
        let s = Settings::from_json(r#"{"port": 50001, "future": {"a": [1, 2]}, "closeNoticeShown": false}"#);
        let again = Settings::from_json(&s.to_json());
        assert_eq!(again, s);
        let v: Value = serde_json::from_str(&s.to_json()).unwrap();
        assert_eq!(v["future"]["a"][1], 2);
        assert_eq!(v["port"], 50001);
        // Defaults are not written out.
        assert!(v.get("closeNoticeShown").is_none());
        assert_eq!(Settings::default().to_json().trim(), "{}");
    }

    #[test]
    fn save_replaces_the_file_and_leaves_no_temporary() {
        let dir = temp_dir("save");
        let path = dir.join("sub").join(FILE_NAME);
        let mut s = Settings::default();
        s.port = Some(50002);
        s.save(&path).unwrap();
        assert_eq!(Settings::load(&path).port, Some(50002));
        s.close_notice_shown = true;
        s.port = None;
        s.save(&path).unwrap();
        let back = Settings::load(&path);
        assert_eq!(back.port, None);
        assert!(back.close_notice_shown);
        let names: Vec<_> = fs::read_dir(path.parent().unwrap()).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(names, vec![std::ffi::OsString::from(FILE_NAME)]);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn updates_are_on_unless_the_file_says_false() {
        assert!(Settings::default().updates);
        assert!(Settings::from_json("{}").updates);
        assert!(!Settings::from_json(r#"{"updates": false}"#).updates);
        for v in ["true", "0", "\"false\"", "null", "[]"] {
            assert!(Settings::from_json(&format!(r#"{{"updates": {v}}}"#)).updates, "{v}");
        }
        let mut s = Settings::default();
        assert!(!s.to_json().contains("updates"), "the default is not written");
        s.updates = false;
        let v: Value = serde_json::from_str(&s.to_json()).unwrap();
        assert_eq!(v["updates"], false);
        assert!(!Settings::from_json(&s.to_json()).updates);
    }

    #[test]
    fn a_restart_to_update_is_remembered_until_the_next_start_reads_it() {
        let s = Settings::from_json(r#"{"updateStarted": {"from": "0.1.0", "to": "0.2.0"}}"#);
        assert_eq!(s.update_started, Some(("0.1.0".to_string(), "0.2.0".to_string())));
        assert_eq!(Settings::from_json(&s.to_json()), s);
        for bad in [r#""0.2.0""#, r#"{"from": "0.1.0"}"#, r#"{"from": 1, "to": 2}"#, "null"] {
            let s = Settings::from_json(&format!(r#"{{"updateStarted": {bad}, "port": 50004}}"#));
            assert_eq!(s.update_started, None, "{bad}");
            assert_eq!(s.port, Some(50004));
            assert!(!s.to_json().contains("updateStarted"), "a broken marker is dropped: {bad}");
        }
    }

    #[test]
    fn without_connect_the_computer_uses_its_own_list() {
        for text in ["", "{}", r#"{"port": 50001, "closeNoticeShown": true, "updates": false}"#, r#"{"future": {"connect": 1}}"#, r#"{"Connect": 1}"#] {
            let s = Settings::from_json(text);
            assert!(s.local().is_some(), "{text}");
            assert_eq!(s.connect(), None, "{text}");
            assert!(!s.to_json().contains("\"connect\": {\"url"), "{text}");
        }
        assert_eq!(Settings::default().to_json().trim(), "{}");
    }

    #[test]
    fn connect_with_any_value_keeps_the_own_server_off_and_is_written_back_as_it_was() {
        for value in [
            r#"{"url":"http://100.64.0.10:8787"}"#,
            r#"{"url":"http://100.64.0.10:8787","later":[1,2]}"#,
            r#"{"url":"not an address at all"}"#,
            "{}",
            "[]",
            "null",
            "false",
            "0",
            "7",
            "\"\"",
            "\"http://100.64.0.10:8787\"",
        ] {
            let mut s = Settings::from_json(&format!(r#"{{"port": 50001, "connect": {value}}}"#));
            assert!(s.local().is_none(), "{value}");
            let want: Value = serde_json::from_str(value).unwrap();
            assert_eq!(s.connect(), Some(&want), "{value}");
            // Another setting is saved: connect stays, broken or not.
            s.close_notice_shown = true;
            s.updates = false;
            let back = Settings::from_json(&s.to_json());
            assert_eq!(back.connect(), Some(&want), "{value}");
            assert!(back.local().is_none(), "{value}");
            assert_eq!((back.port, back.close_notice_shown, back.updates), (Some(50001), true, false));
        }
    }

    #[test]
    fn only_the_users_choice_sets_and_removes_connect() {
        let mut s = Settings::from_json(r#"{"port": 50001, "future": 1}"#);
        s.set_connect(Some(serde_json::json!({ "url": "http://main-pc:8787" })));
        assert!(s.local().is_none());
        let v: Value = serde_json::from_str(&s.to_json()).unwrap();
        assert_eq!(v["connect"]["url"], "http://main-pc:8787");
        s.set_connect(None);
        assert!(s.local().is_some());
        let v: Value = serde_json::from_str(&s.to_json()).unwrap();
        assert!(v.get("connect").is_none(), "removed, not null");
        assert_eq!((v["port"].as_u64(), v["future"].as_u64()), (Some(50001), Some(1)));
    }

    #[test]
    fn a_damaged_file_that_still_shows_connect_never_means_the_own_list() {
        let dir = temp_dir("damaged");
        let path = dir.join(FILE_NAME);
        let whole = r#"{"port": 50001, "connect": {"url": "http://100.64.0.10:8787"}, "updates": false}"#;
        let utf16: Vec<u8> = [0xff, 0xfe].into_iter().chain(whole.encode_utf16().flat_map(u16::to_le_bytes)).collect();
        let damaged: Vec<Vec<u8>> = vec![
            whole.as_bytes()[..40].to_vec(),
            whole.as_bytes()[..whole.len() - 1].to_vec(),
            format!("{whole}{whole}").into_bytes(),
            format!("[{whole}]").into_bytes(),
            whole.replace("8787\"", "8787").into_bytes(),
            [whole.as_bytes(), &[0xff, 0xfe]].concat(),
            utf16,
        ];
        for bytes in damaged {
            fs::write(&path, &bytes).unwrap();
            let mut s = Settings::load(&path);
            let shown = String::from_utf8_lossy(&bytes);
            assert!(s.local().is_none(), "{shown}");
            assert_eq!(s.hold(), Some(&Hold::Damaged), "{shown}");
            // Nothing else writes over it...
            s.close_notice_shown = true;
            assert!(s.save(&path).is_err(), "{shown}");
            assert_eq!(fs::read(&path).unwrap(), bytes, "{shown}");
            // ...until the user has chosen.
            s.set_connect(None);
            s.save(&path).unwrap();
            assert!(Settings::load(&path).local().is_some(), "{shown}");
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_file_that_is_there_but_cannot_be_read_is_not_taken_for_none() {
        let dir = temp_dir("unread");
        // A folder in its place: there, and not readable as a file.
        let path = dir.join(FILE_NAME);
        fs::create_dir(&path).unwrap();
        let s = Settings::load_trying(&path, 2, Duration::from_millis(1));
        assert!(matches!(s.hold(), Some(Hold::Unread(_))), "{s:?}");
        assert!(s.local().is_none(), "the own server is not started on a guess");
        assert!(matches!(s.mode(), Mode::Unknown(_)));
        assert_eq!(s.connect(), None);
        assert!(s.save(&path).is_err());
        // Readable again: as at any start.
        fs::remove_dir(&path).unwrap();
        fs::write(&path, "{}").unwrap();
        assert!(Settings::load(&path).local().is_some());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_choice_is_made_although_the_file_cannot_be_read_unless_it_cannot_be_written_either() {
        let dir = temp_dir("choosing");
        let path = dir.join(FILE_NAME);
        fs::create_dir(&path).unwrap();
        let unread = Settings::load_trying(&path, 1, Duration::ZERO);
        // Still a folder: nothing can take its place, and nothing has changed.
        assert!(unread.choosing(&path, None).is_err());
        assert!(path.is_dir());
        assert!(!path.with_extension("json.tmp").exists());
        // It can be read by now: what else it holds is kept.
        fs::remove_dir(&path).unwrap();
        fs::write(&path, r#"{"port": 50004, "connect": {"url": "http://100.64.0.10:8787"}, "later": 1}"#).unwrap();
        let own = unread.choosing(&path, None).unwrap();
        assert!(own.local().is_some());
        assert_eq!(Settings::load(&path), own);
        assert_eq!((own.port, own.connect()), (Some(50004), None));
        assert!(fs::read_to_string(&path).unwrap().contains("later"));
        // Gone meanwhile.
        fs::remove_file(&path).unwrap();
        assert!(unread.choosing(&path, None).unwrap().local().is_some());
        assert!(Settings::load(&path).local().is_some());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_byte_order_mark_is_tolerated() {
        let dir = temp_dir("bom");
        let path = dir.join(FILE_NAME);
        fs::write(&path, "\u{feff}{\"port\": 50003}").unwrap();
        assert_eq!(Settings::load(&path).port, Some(50003));
        fs::remove_dir_all(&dir).unwrap();
    }
}
