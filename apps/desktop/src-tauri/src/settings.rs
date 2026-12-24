//! The shell's own settings file, `desktop.json` in its config folder.
//!
//!   { "port": 59439, "closeNoticeShown": true, "updates": false,
//!     "updateStarted": { "from": "0.1.0", "to": "0.2.0" } }
//!
//! `port` is there only when 8787 (or JOB_HOUND_PORT) was held by another
//! program and the shell picked a free port once; it is then used from then
//! on, because the app's local copy and its service worker belong to the
//! origin, port included. `closeNoticeShown`: the one-time "still running"
//! notification has been shown. `updates`: "Update automatically" in the
//! tray, on unless the file says false (update.rs). `updateStarted`: written
//! just before the shell hands over to an update's installer, read and
//! removed by the next start, which logs whether the update went in.
//!
//! The file is read as data. A missing or broken file means defaults, a port
//! that is not a whole number from 1 to 65535 is ignored, and keys this
//! version does not know are kept when the file is written again. Writes go
//! to a temporary file that then replaces the old one, so a crash mid-write
//! never leaves half a file.

use std::fs;
use std::io::{self, Write};
use std::path::Path;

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
    /// Everything else that was in the file, written back untouched.
    other: Map<String, Value>,
}

impl Default for Settings {
    fn default() -> Settings {
        Settings { port: None, close_notice_shown: false, updates: true, update_started: None, other: Map::new() }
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
        Settings { port, close_notice_shown, updates, update_started, other: map }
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
        let mut text = serde_json::to_string_pretty(&Value::Object(map)).unwrap_or_else(|_| "{}".into());
        text.push('\n');
        text
    }

    /// Never fails: anything unreadable is the defaults.
    pub fn load(path: &Path) -> Settings {
        match fs::read_to_string(path) {
            Ok(text) => Settings::from_json(text.trim_start_matches('\u{feff}')),
            Err(_) => Settings::default(),
        }
    }

    pub fn save(&self, path: &Path) -> io::Result<()> {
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
    fn a_byte_order_mark_is_tolerated() {
        let dir = temp_dir("bom");
        let path = dir.join(FILE_NAME);
        fs::write(&path, "\u{feff}{\"port\": 50003}").unwrap();
        assert_eq!(Settings::load(&path).port, Some(50003));
        fs::remove_dir_all(&dir).unwrap();
    }
}
