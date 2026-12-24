//! Where the server keeps its data, worked out exactly as the server does
//! (apps/server/src/core/paths.mjs resolvePaths), so the shell reads the
//! run.json (runfile.rs) of the folder its own server would use:
//!
//!   JOB_HOUND_DATA_DIR, trimmed, when it is not blank; else
//!   Windows: %APPDATA%\JobHound, or <home>\AppData\Roaming\JobHound without APPDATA
//!   macOS:   <home>/Library/Application Support/JobHound
//!   others:  $XDG_DATA_HOME/job-hound when XDG_DATA_HOME is absolute, else <home>/.local/share/job-hound
//!
//! then made absolute against the server's working folder (the shell starts
//! it in its server folder, server.rs) and folded the way Node's
//! path.resolve folds it: "." and ".." parts, doubled and trailing
//! separators, "/" as "\" on Windows. Values are trimmed the way JavaScript
//! trims. Both sides are tested against the same cases:
//! apps/desktop/test/fixtures/server-identity.json (here in `cargo test`, for
//! the platform being built; the server's side in
//! apps/desktop/test/server-identity.test.mjs).

use std::path::{Component, Path, PathBuf};

/// This platform as Node names it (process.platform), as the fixture does.
pub const PLATFORM: &str = if cfg!(windows) {
    "win32"
} else if cfg!(target_os = "macos") {
    "darwin"
} else {
    "linux"
};

/// String.prototype.trim(): JavaScript's white space and line terminators,
/// the byte order mark included (Rust's trim() differs at the edges).
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| {
        matches!(
            c,
            '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
        )
    })
}

/// The data folder on `platform`, from the variables `var` gives, the home
/// folder (asked only when it is needed) and the server's working folder.
/// None only when the home folder is needed and unknown.
pub fn data_dir(platform: &str, var: impl Fn(&str) -> Option<String>, home: impl FnOnce() -> Option<PathBuf>, cwd: &Path) -> Option<PathBuf> {
    let text = |name: &str| var(name).map(|v| js_trim(&v).to_string()).filter(|v| !v.is_empty());
    let root = match text("JOB_HOUND_DATA_DIR") {
        Some(dir) => PathBuf::from(dir),
        None => match platform {
            "win32" => match text("APPDATA") {
                Some(appdata) => PathBuf::from(appdata),
                None => home()?.join("AppData").join("Roaming"),
            }
            .join("JobHound"),
            "darwin" => home()?.join("Library").join("Application Support").join("JobHound"),
            // The XDG spec says a relative XDG_DATA_HOME is to be ignored.
            _ => match text("XDG_DATA_HOME").map(PathBuf::from).filter(|p| p.is_absolute()) {
                Some(xdg) => xdg,
                None => home()?.join(".local").join("share"),
            }
            .join("job-hound"),
        },
    };
    Some(resolve(cwd, &root))
}

/// The data folder of the server the shell starts in `server_dir`, from this
/// process's environment (which the server gets too: server.rs removes none
/// of these variables).
pub fn for_server(server_dir: &Path) -> Option<PathBuf> {
    data_dir(PLATFORM, |name| std::env::var_os(name).map(|v| v.to_string_lossy().into_owned()), std::env::home_dir, server_dir)
}

/// Node's path.resolve(p) run in `cwd`: absolute, then folded.
fn resolve(cwd: &Path, p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in cwd.join(p).components() {
        match part {
            Component::Prefix(_) | Component::RootDir => out.push(part.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(name) => out.push(name),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const FIXTURE: &str = include_str!("../../test/fixtures/server-identity.json");
    const CWD: &str = if cfg!(windows) { r"C:\Program Files\Job Hound\server" } else { "/opt/job-hound/server" };

    #[test]
    fn the_same_data_folder_as_the_server_for_every_case_of_this_platform() {
        let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
        let mut ran = 0;
        for case in fixture["dataFolder"].as_array().unwrap() {
            if case["platform"].as_str() != Some(PLATFORM) {
                continue;
            }
            let name = case["name"].as_str().unwrap();
            let env = case["env"].as_object().unwrap().clone();
            let home = case["home"].as_str().map(PathBuf::from);
            let got = data_dir(PLATFORM, |k| env.get(k).and_then(Value::as_str).map(String::from), || home, Path::new(CWD))
                .unwrap_or_else(|| panic!("{name}: no folder"));
            let expected = case["expected"].as_str().unwrap().replace("<cwd>", CWD);
            assert_eq!(got.to_string_lossy(), expected, "{name}");
            ran += 1;
        }
        assert!(ran >= 2, "only {ran} cases for {PLATFORM}");
    }

    #[test]
    fn the_home_folder_is_asked_only_when_it_is_needed() {
        let given = |k: &str| (k == "JOB_HOUND_DATA_DIR").then(|| "/srv/jh".to_string());
        let got = data_dir(PLATFORM, given, || panic!("the home folder was asked for"), Path::new(CWD));
        assert!(got.is_some());
        assert_eq!(data_dir("darwin", |_| None, || None, Path::new(CWD)), None);
    }

    #[test]
    fn trimming_is_javascripts() {
        assert_eq!(js_trim("\u{feff}\t x \r\n\u{3000}"), "x");
        // NEL (U+0085) is white space to Rust's trim(), not to JavaScript's.
        assert_eq!(js_trim("\u{85}x\u{85}"), "\u{85}x\u{85}");
    }

    #[test]
    fn the_server_is_started_in_the_folder_the_data_folder_is_resolved_against() {
        let dir = Path::new(CWD);
        assert_eq!(crate::server::command(dir, 18787).get_current_dir(), Some(dir));
    }
}
