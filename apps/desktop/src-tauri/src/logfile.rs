//! The shell's two logs, `desktop.log` (the shell) and `server.log` (what
//! the server prints), each a line per entry with a UTC time stamp. When a
//! log would pass 5 MB it is renamed to `<name>.1` (replacing the previous
//! `.1`) and a new one is started, so the logs never take more than about
//! 20 MB together. When another program holds the log open so that it
//! cannot be renamed, it is emptied instead, and says so in its first line.
//!
//! No line keeps a one-time link into Job Hound: whatever follows `/open/`
//! is written as `/open/…`. The shell never puts one in a line; this is the
//! backstop, since such a link lets a browser in.

use std::borrow::Cow;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

pub const MAX_BYTES: u64 = 5 * 1024 * 1024;

pub struct RollingLog {
    path: PathBuf,
    max: u64,
    open: Mutex<Option<(File, u64)>>,
}

impl RollingLog {
    pub fn new(path: PathBuf, max: u64) -> Self {
        RollingLog { path, max, open: Mutex::new(None) }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// `<name>.1`, where a full log goes.
    pub fn rolled_path(&self) -> PathBuf {
        let mut name = self.path.file_name().unwrap_or_default().to_os_string();
        name.push(".1");
        self.path.with_file_name(name)
    }

    /// One line, stamped now. Failing to log never stops the shell.
    pub fn line(&self, text: &str) {
        self.line_at(SystemTime::now(), text);
    }

    pub fn line_at(&self, when: SystemTime, text: &str) {
        let entry = format!("{} {}\n", iso_utc(when), without_links(text.trim_end_matches(['\r', '\n'])));
        let Ok(mut guard) = self.open.lock() else { return };
        let full = |size: u64| size > 0 && size + entry.len() as u64 > self.max;
        if guard.as_ref().is_some_and(|(_, size)| full(*size)) {
            *guard = self.roll(when);
        }
        if guard.is_none() {
            if let Some(dir) = self.path.parent() {
                let _ = fs::create_dir_all(dir);
            }
            let Ok(file) = OpenOptions::new().create(true).append(true).open(&self.path) else { return };
            let size = file.metadata().map(|m| m.len()).unwrap_or(0);
            // A log already past the limit from an earlier run rolls first.
            *guard = if full(size) {
                drop(file);
                self.roll(when)
            } else {
                Some((file, size))
            };
        }
        if let Some((file, size)) = guard.as_mut() {
            if file.write_all(entry.as_bytes()).is_ok() {
                *size += entry.len() as u64;
            }
        }
    }

    /// Start the log again: the full one becomes `.1`. When it cannot be
    /// renamed (another program holds it open without letting it be
    /// renamed, as some log viewers do), it is emptied instead, so it never
    /// grows past its limit, and the new log starts by saying so. Call it
    /// with the log closed. → the new log, open, and its size.
    fn roll(&self, when: SystemTime) -> Option<(File, u64)> {
        let note = match fs::rename(&self.path, self.rolled_path()) {
            Ok(()) => None,
            Err(e) => {
                // Emptied through a handle of its own: truncating needs write
                // access, which an append handle does not have.
                OpenOptions::new().write(true).truncate(true).open(&self.path).ok()?;
                let name = self.path.file_name().unwrap_or_default().to_string_lossy().into_owned();
                Some(format!(
                    "{} [log] {name} could not be renamed to {name}.1 ({e}); it was emptied instead, so it stays under {} bytes\n",
                    iso_utc(when),
                    self.max
                ))
            }
        };
        let mut file = OpenOptions::new().create(true).append(true).open(&self.path).ok()?;
        let mut size = file.metadata().map(|m| m.len()).unwrap_or(0);
        if let Some(note) = note {
            if file.write_all(note.as_bytes()).is_ok() {
                size += note.len() as u64;
            }
        }
        Some((file, size))
    }
}

/// `2026-12-11T13:05:01.234Z`, without a date library.
/// `text` with whatever follows each `/open/` (up to a space, a quote or a
/// closing bracket) written as `…`.
pub fn without_links(text: &str) -> Cow<'_, str> {
    const MARK: &str = "/open/";
    let ends = |c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '`' | '<' | '>' | ')' | ']' | '}');
    let mut out = String::new();
    let mut rest = text;
    let mut changed = false;
    while let Some(i) = rest.find(MARK) {
        let (before, after) = rest.split_at(i + MARK.len());
        let hidden = after.find(ends).unwrap_or(after.len());
        out.push_str(before);
        if hidden > 0 {
            out.push('\u{2026}');
            changed = true;
        }
        rest = &after[hidden..];
    }
    if !changed {
        return Cow::Borrowed(text);
    }
    out.push_str(rest);
    Cow::Owned(out)
}

pub fn iso_utc(when: SystemTime) -> String {
    let since = when.duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = since.as_secs();
    let (days, rem) = ((secs / 86_400) as i64, secs % 86_400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60,
        since.subsec_millis()
    )
}

/// Days since 1970-01-01 → (year, month, day), proleptic Gregorian
/// (Howard Hinnant's civil_from_days).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("jh-desktop-log-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn one_time_links_are_never_written() {
        let t = "1.1797508860000.0123456789abcdef0123456789abcdef.a51c2959d8634446166c376f66d2628026ece20f58ac9a5bca04c60a9bdc5126";
        assert_eq!(without_links(&format!("at http://127.0.0.1:8787/open/{t}?to=%2Fx now")), "at http://127.0.0.1:8787/open/\u{2026} now");
        assert_eq!(without_links(&format!("\"/open/{t}\" and '/open/{t}' and (/open/{t})")), "\"/open/\u{2026}\" and '/open/\u{2026}' and (/open/\u{2026})");
        assert_eq!(without_links(&format!("/open/{t}")), "/open/\u{2026}");
        // Nothing to hide: the line as it is, not copied.
        for plain in ["port 8787: attaching", "the window asked to be let in again (/open)", "/opened/x", "/open/"] {
            assert!(matches!(without_links(plain), Cow::Borrowed(p) if p == plain), "{plain}");
        }
        let dir = temp_dir("links");
        let log = RollingLog::new(dir.join("desktop.log"), MAX_BYTES);
        log.line_at(UNIX_EPOCH, &format!("could not open http://127.0.0.1:8787/open/{t}"));
        drop(log);
        let text = fs::read_to_string(dir.join("desktop.log")).unwrap();
        assert!(!text.contains(t) && text.contains("/open/\u{2026}"), "{text}");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn time_stamps() {
        assert_eq!(iso_utc(UNIX_EPOCH), "1970-01-01T00:00:00.000Z");
        // 2026-12-11T13:05:01.234Z
        let t = UNIX_EPOCH + Duration::from_millis(1_796_994_301_234);
        assert_eq!(iso_utc(t), "2026-12-11T13:05:01.234Z");
        // A leap day and the last second of a year.
        assert_eq!(iso_utc(UNIX_EPOCH + Duration::from_secs(951_782_400)), "2000-02-29T00:00:00.000Z");
        assert_eq!(iso_utc(UNIX_EPOCH + Duration::from_secs(1_798_761_599)), "2026-12-31T23:59:59.000Z");
    }

    #[test]
    fn lines_are_appended_with_a_stamp() {
        let dir = temp_dir("append");
        let log = RollingLog::new(dir.join("desktop.log"), MAX_BYTES);
        log.line_at(UNIX_EPOCH, "first\r\n");
        log.line_at(UNIX_EPOCH, "second");
        drop(log);
        // A new run appends.
        let log = RollingLog::new(dir.join("desktop.log"), MAX_BYTES);
        log.line_at(UNIX_EPOCH, "third");
        drop(log);
        let text = fs::read_to_string(dir.join("desktop.log")).unwrap();
        assert_eq!(text, "1970-01-01T00:00:00.000Z first\n1970-01-01T00:00:00.000Z second\n1970-01-01T00:00:00.000Z third\n");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn rolls_to_dot_one_before_passing_the_limit() {
        let dir = temp_dir("roll");
        let path = dir.join("server.log");
        // Each entry is 24 (stamp) + 1 + 9 + 1 = 35 bytes; the limit fits two.
        let log = RollingLog::new(path.clone(), 80);
        for i in 0..5 {
            log.line_at(UNIX_EPOCH, &format!("line {i:04}"));
        }
        drop(log);
        let current = fs::read_to_string(&path).unwrap();
        let rolled = fs::read_to_string(dir.join("server.log.1")).unwrap();
        assert_eq!(current.lines().count(), 1, "{current}");
        assert!(current.contains("line 0004"));
        assert_eq!(rolled.lines().count(), 2, "{rolled}");
        assert!(rolled.contains("line 0002") && rolled.contains("line 0003"));
        assert!(fs::metadata(&path).unwrap().len() <= 80);
        // Only one old log is kept.
        let mut names: Vec<_> = fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        assert_eq!(names, ["server.log", "server.log.1"]);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_log_already_too_big_from_an_earlier_run_rolls_first() {
        let dir = temp_dir("big");
        let path = dir.join("desktop.log");
        fs::write(&path, "x".repeat(200)).unwrap();
        let log = RollingLog::new(path.clone(), 100);
        log.line_at(UNIX_EPOCH, "new");
        drop(log);
        assert_eq!(fs::read_to_string(dir.join("desktop.log.1")).unwrap().len(), 200);
        assert_eq!(fs::read_to_string(&path).unwrap(), "1970-01-01T00:00:00.000Z new\n");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A viewer that keeps the log open without letting it be renamed (no
    /// FILE_SHARE_DELETE) makes every roll fail. The log must still stay
    /// near its limit, and say once that it could not roll.
    #[cfg(windows)]
    #[test]
    fn a_log_held_open_by_a_viewer_stays_near_its_limit() {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ: u32 = 1;
        const FILE_SHARE_WRITE: u32 = 2;
        let dir = temp_dir("held");
        let path = dir.join("server.log");
        let log = RollingLog::new(path.clone(), 200);
        log.line_at(UNIX_EPOCH, "before the viewer");
        let viewer = OpenOptions::new().read(true).share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE).open(&path).unwrap();
        for i in 0..200 {
            log.line_at(UNIX_EPOCH, &format!("line {i:04} while the viewer holds the file"));
        }
        let size = fs::metadata(&path).unwrap().len();
        assert!(size <= 200 + 120, "the log grew to {size} bytes while it could not roll");
        assert!(!dir.join("server.log.1").exists(), "the rename cannot have worked");
        let text = fs::read_to_string(&path).unwrap();
        assert!(text.contains("line 0199"), "the newest lines are kept");
        drop(viewer);
        drop(log);
        let all = fs::read_dir(&dir).unwrap().count();
        assert_eq!(all, 1);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn a_failed_roll_is_said_in_the_log_once_in_a_while() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = temp_dir("held-said");
        let path = dir.join("desktop.log");
        let log = RollingLog::new(path.clone(), 300);
        log.line_at(UNIX_EPOCH, "first");
        let viewer = OpenOptions::new().read(true).share_mode(3).open(&path).unwrap();
        for i in 0..50 {
            log.line_at(UNIX_EPOCH, &format!("line {i:04}"));
        }
        let text = fs::read_to_string(&path).unwrap();
        assert_eq!(text.matches("could not be renamed").count(), 1, "{text}");
        drop(viewer);
        drop(log);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn one_entry_bigger_than_the_limit_is_still_written() {
        let dir = temp_dir("huge");
        let path = dir.join("server.log");
        let log = RollingLog::new(path.clone(), 50);
        log.line_at(UNIX_EPOCH, &"y".repeat(100));
        log.line_at(UNIX_EPOCH, "after");
        drop(log);
        assert!(fs::read_to_string(dir.join("server.log.1")).unwrap().contains(&"y".repeat(100)));
        assert!(fs::read_to_string(&path).unwrap().contains("after"));
        fs::remove_dir_all(&dir).unwrap();
    }
}
