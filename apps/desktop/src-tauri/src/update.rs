//! Updates: every decision, kept apart from the plugin, the tray and the
//! windows so it can be tested without them (updater.rs does the wiring).
//!
//! How Job Hound updates itself. scripts/build.mjs puts one address and one
//! key into the build (Tauri's config, which is compiled into the program):
//! the latest.json on the newest Release of a public GitHub repository, and
//! the public half of the update key. Nothing at run time can change either:
//! no variable, no argument, no file beside the program. A build without an
//! address never checks and shows no update controls.
//!
//! - Checks: two minutes after start, then every four hours, while "Update
//!   automatically" is on (desktop.json "updates", default on); and whenever
//!   the user picks "Check for updates" in the tray menu.
//! - Only a newer version is taken. It is downloaded in the background and
//!   its signature checked against the key; the signature must also name the
//!   version latest.json announced (requireSignedVersion), so an old signed
//!   installer cannot be offered under a new number.
//! - When it is ready, the app's page shows a card for it (Restart now,
//!   Later), each time the page loads until the user picks Later. Without a
//!   window open it waits for one; a Windows notice and the tray menu say so
//!   meanwhile. A page that cannot show it (an older one, from a main computer
//!   not updated yet) gets the question "Job Hound <v> is ready. Restart to
//!   update now?" instead, once per version per run.
//! - A timed check that fails is one log line; a check the user asked for
//!   always ends with a notice saying what happened.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use semver::Version;
use serde_json::Value;

/// The identifier of an update test build (scripts/build.mjs --update-test).
/// A real build never has it, and with it a test build installs and keeps its
/// folders apart from a real Job Hound's. (This text is in every build, so
/// build.mjs recognises a test build by its product name instead.)
pub const TEST_IDENTIFIER: &str = "com.jobhound.desktop.updatetest";
/// The first timed check, after the shell starts.
pub const FIRST_CHECK: Duration = Duration::from_secs(2 * 60);
/// The first timed check of an update test build, so scripts/verify-update.mjs
/// need not wait two minutes for each run.
pub const TEST_FIRST_CHECK: Duration = Duration::from_secs(5);
/// Then every four hours.
pub const EVERY: Duration = Duration::from_secs(4 * 60 * 60);
/// The longest the updates thread sleeps before it looks at the clock again
/// (the computer may sleep, the clock may be changed).
pub const LONGEST_NAP: Duration = Duration::from_secs(60);

/// What a check was started by.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Trigger {
    /// Two minutes after start, then every four hours.
    Timed,
    /// "Check for updates" in the tray menu.
    Manual,
}

// ---------- whether this build updates itself ----------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Plan {
    /// The build has an address and a key this shell accepts.
    On { endpoint: String, test_build: bool },
    /// It never checks; the sentence says why (for the log, once).
    Off(String),
}

/// From the build's identifier and its `plugins.updater` config (what
/// scripts/build.mjs put in, or nothing).
pub fn plan(identifier: &str, updater: Option<&Value>) -> Plan {
    let test_build = identifier == TEST_IDENTIFIER;
    let Some(conf) = updater else {
        return Plan::Off(
            "this build has no update address (apps/desktop/update-source.json named no GitHub repository when it was built), so it never checks for updates"
                .into(),
        );
    };
    let refused = |why: &str| Plan::Off(format!("the update settings in this build were refused ({why}), so it never checks for updates"));
    let Some(obj) = conf.as_object() else { return refused("they are not an object") };
    // The plugin reads each switch under its kebab-case name too.
    let on = |camel: &str, kebab: &str| [camel, kebab].iter().any(|k| obj.get(*k).and_then(Value::as_bool) == Some(true));
    let endpoints = obj.get("endpoints").and_then(Value::as_array).cloned().unwrap_or_default();
    let [endpoint] = endpoints.as_slice() else { return refused("not exactly one address") };
    let Some(endpoint) = endpoint.as_str() else { return refused("the address is not text") };
    if obj.get("pubkey").and_then(Value::as_str).is_none_or(|k| k.trim().is_empty()) {
        return refused("no key");
    }
    if !on("requireSignedVersion", "require-signed-version") {
        return refused("an update's signature need not name its version");
    }
    if on("dangerousAcceptInvalidCerts", "dangerous-accept-invalid-certs") || on("dangerousAcceptInvalidHostnames", "dangerous-accept-invalid-hostnames") {
        return refused("bad certificates would be accepted");
    }
    if on("allowDowngrades", "allow-downgrades") {
        return refused("an older version could be installed");
    }
    if test_build {
        if !is_test_endpoint(endpoint) {
            return refused("an update test build checks only http://127.0.0.1:<port>/latest.json");
        }
    } else {
        if on("dangerousInsecureTransportProtocol", "dangerous-insecure-transport-protocol") {
            return refused("plain http is allowed only in an update test build");
        }
        if !is_release_endpoint(endpoint) {
            return refused("the address is not the latest.json of a GitHub repository's newest release");
        }
    }
    Plan::On { endpoint: endpoint.to_string(), test_build }
}

/// `https://github.com/<owner>/<name>/releases/latest/download/latest.json`
pub fn is_release_endpoint(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://github.com/") else { return false };
    let parts: Vec<&str> = rest.split('/').collect();
    let [owner, name, "releases", "latest", "download", "latest.json"] = parts.as_slice() else { return false };
    // GitHub's own rules: an owner is letters, digits and inner hyphens; a
    // repository's name may also hold dots and underscores, but is never "."
    // or "..".
    let owner_ok = (1..=39).contains(&owner.len())
        && owner.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        && !owner.starts_with('-')
        && !owner.ends_with('-');
    let name_ok = (1..=100).contains(&name.len())
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_'))
        && *name != "."
        && *name != "..";
    owner_ok && name_ok
}

/// `http://127.0.0.1:<port>/latest.json`, for update test builds only.
pub fn is_test_endpoint(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("http://127.0.0.1:") else { return false };
    let Some(port) = rest.strip_suffix("/latest.json") else { return false };
    !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) && port.parse::<u16>().is_ok_and(|p| p > 0)
}

/// An update test build runs only on folders and a port of its own, so that
/// it can never start on, or attach to, a real Job Hound's data (an
/// installer it runs passes its environment on to the program it starts
/// again; this holds even if one day it does not). → why not, or None.
pub fn test_build_refusal(test_build: bool, var: impl Fn(&str) -> Option<String>) -> Option<String> {
    if !test_build {
        return None;
    }
    let set = |name: &str| var(name).is_some_and(|v| !v.trim().is_empty());
    let mut missing: Vec<&str> = ["JOB_HOUND_DATA_DIR", "JOB_HOUND_DESKTOP_CONFIG_DIR", "JOB_HOUND_DESKTOP_LOG_DIR"].into_iter().filter(|n| !set(n)).collect();
    let port_ok = var("JOB_HOUND_PORT").and_then(|p| p.trim().parse::<u16>().ok()).is_some_and(|p| p != 0 && p != 8787);
    if !port_ok {
        missing.push("JOB_HOUND_PORT");
    }
    if missing.is_empty() {
        return None;
    }
    Some(format!(
        "This is an update test build of Job Hound. It runs only with data, settings and log folders of its own and a port other than 8787, so that it never touches a real Job Hound. Not set: {}.",
        missing.join(", ")
    ))
}

/// Whether the running program is the one its installer put in place: the
/// uninstall entry's InstallLocation (`"C:\...\Job Hound"`, quotes included)
/// names the program's folder. A program run from a build folder must not
/// update: the installer would update the installed copy instead.
pub fn installed_here(exe_dir: &Path, install_location: Option<&str>) -> Result<(), String> {
    let fold = |s: &str| {
        let s = s.trim().trim_matches('"').trim_end_matches(['\\', '/']).to_string();
        if cfg!(windows) {
            s.to_lowercase()
        } else {
            s
        }
    };
    let here = fold(&exe_dir.to_string_lossy());
    match install_location.map(fold) {
        Some(there) if !there.is_empty() && there == here => Ok(()),
        _ => Err("this copy of Job Hound was not installed by its installer (it runs from a folder the installer did not install to, such as a build folder), so it does not update itself".into()),
    }
}

// ---------- when to check ----------

/// When the next timed check is due: none while "Update automatically" is
/// off; the first a little after start; then EVERY after the last. A last
/// check "in the future" (the clock was put back) makes one due now.
pub fn next_check(auto: bool, now: SystemTime, started: SystemTime, last: Option<SystemTime>, first: Duration) -> Option<SystemTime> {
    if !auto {
        return None;
    }
    match last {
        None => Some(started + first),
        Some(t) if t > now => Some(now),
        Some(t) => Some(t + EVERY),
    }
}

/// How long to sleep before looking again.
pub fn nap(now: SystemTime, next: Option<SystemTime>) -> Duration {
    match next {
        None => LONGEST_NAP,
        Some(t) => t.duration_since(now).unwrap_or(Duration::ZERO).min(LONGEST_NAP),
    }
}

pub fn is_due(now: SystemTime, next: Option<SystemTime>) -> bool {
    next.is_some_and(|t| now >= t)
}

/// Only a newer version than the running one is ever taken (build metadata
/// does not make a version newer).
pub fn is_newer(running: &Version, offered: &Version) -> bool {
    offered.cmp_precedence(running) == std::cmp::Ordering::Greater
}

// ---------- what to do with each outcome ----------

#[derive(Debug, Clone, PartialEq)]
pub enum Checked {
    /// Nothing newer. What latest.json offered, when it said.
    UpToDate(Option<Version>),
    Found(Version),
    Failed(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Next {
    Nothing,
    Download(Version),
}

/// A line for desktop.log, and the notice on screen if there is one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Said {
    pub log: String,
    pub notice: Option<String>,
}

pub fn after_check(trigger: Trigger, checked: &Checked, running: &Version, auto: bool, ready: Option<&Version>) -> (Next, Said) {
    let manual = trigger == Trigger::Manual;
    let by = match trigger {
        Trigger::Timed => "update check",
        Trigger::Manual => "update check (asked for)",
    };
    match checked {
        Checked::UpToDate(offered) => (
            Next::Nothing,
            Said {
                log: format!(
                    "{by}: this is {running}, the newest{}",
                    offered.as_ref().map(|o| format!(" (latest.json offers {o})")).unwrap_or_default()
                ),
                notice: manual.then(|| format!("You have the newest version of Job Hound ({running}).")),
            },
        ),
        Checked::Failed(why) => (
            Next::Nothing,
            Said { log: format!("{by}: could not check: {why}"), notice: manual.then(|| format!("Couldn't check for updates: {why}.")) },
        ),
        Checked::Found(found) if ready == Some(found) => (
            Next::Nothing,
            Said {
                log: format!("{by}: {found} is already downloaded and ready"),
                notice: manual.then(|| format!("Job Hound {found} is ready: pick \u{201c}{}\u{201d} in the tray menu.", restart_item(found))),
            },
        ),
        Checked::Found(found) if !manual && !auto => (
            Next::Nothing,
            Said { log: format!("{by}: {found} is out, but Update automatically is off: not downloading it"), notice: None },
        ),
        Checked::Found(found) => (
            Next::Download(found.clone()),
            Said { log: format!("{by}: {found} is out (this is {running}); downloading it"), notice: None },
        ),
    }
}

/// Why a downloaded update is not taken.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    /// The file does not match its signature under this build's key.
    BadSignature(String),
    /// Signed for another version than latest.json announced.
    SignedForAnotherVersion { signed: String, announced: String },
    /// The signature names no version.
    NoSignedVersion,
    /// The file is not a Windows program.
    NotAnInstaller,
    /// latest.json points the download somewhere other than the release it
    /// came from (download_allowed says why).
    Elsewhere(String),
    /// Bigger than MAX_INSTALLER_BYTES.
    TooLarge,
}

impl Refusal {
    pub fn sentence(&self) -> String {
        match self {
            Refusal::BadSignature(why) => format!("its signature does not match this build's update key ({why})"),
            Refusal::SignedForAnotherVersion { signed, announced } => {
                format!("it was signed as version {signed}, but latest.json announced it as {announced}")
            }
            Refusal::NoSignedVersion => "its signature does not name the version it was signed for".into(),
            Refusal::NotAnInstaller => "the file is not a Windows installer".into(),
            Refusal::Elsewhere(why) => format!("it is not offered from this project's own release ({why})"),
            Refusal::TooLarge => format!("it is larger than {} MB, which no installer of Job Hound is", MAX_INSTALLER_BYTES / (1024 * 1024)),
        }
    }
}

/// The most an installer may be. It is about 30 MB; the download is held in
/// memory, and the program ends on a failed allocation (panic = "abort"), so
/// an endless answer must not be read to the end.
pub const MAX_INSTALLER_BYTES: u64 = 200 * 1024 * 1024;

/// Whether a download is over the limit: by its Content-Length, before
/// anything is read, or once `so_far` and the next `chunk` bytes pass it.
pub fn too_large(content_length: Option<u64>, so_far: usize, chunk: usize) -> bool {
    content_length.is_some_and(|n| n > MAX_INSTALLER_BYTES) || (so_far as u64).saturating_add(chunk as u64) > MAX_INSTALLER_BYTES
}

/// Whether latest.json's address for the installer is one this build takes:
/// for a release build, the download of the announced version's tag on the
/// same GitHub repository latest.json came from
/// (`https://github.com/<owner>/<name>/releases/download/v<version>/<file>`);
/// for an update test build, a file on its own local address. Anything else
/// (another host, plain http, another repository or tag) is refused before a
/// request is made: whoever could change latest.json could otherwise send
/// every installed copy to a host of their choosing.
pub fn download_allowed(endpoint: &str, url: &str, version: &Version, test_build: bool) -> Result<(), String> {
    let refused = |why: &str| Err(format!("{why}: {}", url.escape_debug()));
    if test_build {
        let Some(origin) = endpoint.strip_suffix("latest.json").filter(|_| is_test_endpoint(endpoint)) else {
            return refused("this test build has no local address");
        };
        let Some(rest) = url.strip_prefix(origin) else { return refused("not this test build's own local address") };
        let safe = !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'%' | b'/')) && !rest.split('/').any(|p| p == ".." || p == ".");
        return if safe { Ok(()) } else { refused("not a plain file on this test build's local address") };
    }
    if !is_release_endpoint(endpoint) {
        return refused("this build has no GitHub release address");
    }
    let parts: Vec<&str> = endpoint.trim_start_matches("https://github.com/").split('/').collect();
    let (owner, name) = (parts[0], parts[1]);
    let Some(rest) = url.strip_prefix("https://github.com/") else { return refused("not a download from github.com over https") };
    let got: Vec<&str> = rest.split('/').collect();
    let [o, n, "releases", "download", tag, file] = got.as_slice() else {
        return refused("not a file of a GitHub release");
    };
    if !o.eq_ignore_ascii_case(owner) || !n.eq_ignore_ascii_case(name) {
        return refused("another repository's release");
    }
    if *tag != format!("v{version}") {
        return refused(&format!("not the release of v{version}"));
    }
    let plain = !file.is_empty() && *file != "." && *file != ".." && file.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
    if plain {
        Ok(())
    } else {
        refused("not a plain file name")
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Fetched {
    Ready,
    Refused(Refusal),
    Failed(String),
}

pub fn after_download(trigger: Trigger, version: &Version, fetched: &Fetched) -> Said {
    let manual = trigger == Trigger::Manual;
    match fetched {
        Fetched::Ready => Said {
            log: format!("update {version}: downloaded, and its signature checked against this build's key; ready to install"),
            notice: Some(ready_notice(version)),
        },
        Fetched::Refused(r) => Said {
            log: format!("update {version}: refused: {}", r.sentence()),
            notice: manual.then(|| format!("Job Hound {version} was not installed: {}.", r.sentence())),
        },
        Fetched::Failed(why) => Said {
            log: format!("update {version}: the download failed: {why}"),
            notice: manual.then(|| format!("Couldn't download Job Hound {version}: {why}.")),
        },
    }
}

/// An error of the plugin's, as a refusal (the file was looked at and is not
/// taken) or a failure (the check or the download did not happen).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Trouble {
    Refused(Refusal),
    Failed(String),
}

pub fn classify(e: &tauri_plugin_updater::Error) -> Trouble {
    use tauri_plugin_updater::Error as E;
    match e {
        E::Minisign(_) | E::Base64(_) | E::SignatureUtf8(_) => Trouble::Refused(Refusal::BadSignature(e.to_string())),
        E::SignedVersionMismatch { signed, announced } => {
            Trouble::Refused(Refusal::SignedForAnotherVersion { signed: signed.clone(), announced: announced.clone() })
        }
        E::MissingSignedVersion => Trouble::Refused(Refusal::NoSignedVersion),
        E::InvalidUpdaterFormat => Trouble::Refused(Refusal::NotAnInstaller),
        E::ReleaseNotFound => Trouble::Failed("no readable latest.json was found at the update address".into()),
        E::TargetNotFound(t) => Trouble::Failed(format!("latest.json lists no installer for this computer ({t})")),
        E::TargetsNotFound(ts) => Trouble::Failed(format!("latest.json lists no installer for this computer ({})", ts.join(" or "))),
        E::Serialization(err) => Trouble::Failed(format!("latest.json could not be read ({err})")),
        E::Semver(err) => Trouble::Failed(format!("latest.json names a version that is not one ({err})")),
        E::Reqwest(err) => Trouble::Failed(format!("the update address could not be reached ({err})")),
        E::Network(why) => Trouble::Failed(why.clone()),
        other => Trouble::Failed(other.to_string()),
    }
}

/// A Windows program starts with "MZ"; anything else is not an installer.
pub fn looks_like_installer(bytes: &[u8]) -> bool {
    bytes.starts_with(b"MZ")
}

// ---------- the question ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ask {
    /// The app's page is open: its card.
    InThePage,
    /// Only a page of the shell's is up (the app could not start, or the main
    /// computer is away), or the app's page did not take it: a question.
    WithAQuestion,
    /// No window: the card comes with the next one. (A question out of
    /// nowhere, or right after signing in, would take the user's focus.)
    WhenAWindowOpens,
    /// Already asked about this version in this run.
    NotAgain,
}

/// How to offer `version` now. `app_page`: the main window is open and may
/// still take the card; `any_window`: some window of ours is.
pub fn ask_how(version: &Version, asked: &[Version], app_page: bool, any_window: bool) -> Ask {
    if app_page {
        Ask::InThePage
    } else if !any_window {
        Ask::WhenAWindowOpens
    } else if asked.contains(version) {
        Ask::NotAgain
    } else {
        Ask::WithAQuestion
    }
}

/// The call that hands the app's page what there is to say (web/js/
/// appupdate.js), as JavaScript whose value is true when the page shows it.
/// Everything in it goes through JSON, so no text can end up as code.
/// `here` is this program's own version and `elsewhere` whether the page is
/// another computer's: that page's version is then not this program's.
pub fn page_call(ready: Option<&Version>, notes: Option<&str>, said: Option<&str>, asked: bool, here: &Version, elsewhere: bool) -> String {
    let msg = serde_json::json!({
        "ready": ready.map(|v| v.to_string()).unwrap_or_default(),
        "notes": notes.unwrap_or_default(),
        "said": said, // null: not an answer, so what the page says stays
        "asked": asked,
        "here": here.to_string(),
        "elsewhere": elsewhere,
    });
    format!("typeof window.__JH_UPDATES__ === 'function' && window.__JH_UPDATES__({msg}) === true")
}

/// The page of `version`'s release, for "What's new"; none in a test build.
pub fn notes_page(endpoint: &str, version: &Version) -> Option<String> {
    let base = endpoint.strip_suffix("/latest/download/latest.json").filter(|_| is_release_endpoint(endpoint))?;
    Some(format!("{base}/tag/v{version}"))
}

pub fn question(version: &Version) -> String {
    format!("Job Hound {version} is ready. Restart to update now?")
}

pub fn ready_notice(version: &Version) -> String {
    format!("Job Hound {version} has been downloaded. Restart Job Hound to update (you can also pick {} in the tray menu).", restart_item(version))
}

pub fn restart_item(version: &Version) -> String {
    format!("Restart to update to {version}")
}

// ---------- installing ----------

/// What the update's installer is given: passive (a progress bar, no
/// questions), as an update, starting the program again when it is done
/// with the arguments after /ARGS (Tauri's NSIS installer).
pub const INSTALLER_ARGS: &[&str] = &["/P", "/UPDATE", "/R", "/ARGS"];

/// The program starts again with a window when one was open, else in the
/// tray only, as it was.
pub fn relaunch_args(window_open: bool) -> &'static [&'static str] {
    if window_open {
        &[]
    } else {
        &["--hidden"]
    }
}

/// The command line given to cmd.exe, which waits a second (for this program
/// to end), runs the installer and waits for it, and starts the old program
/// again if the installer failed or was cancelled. Refused when a path holds
/// what cmd.exe would read as something else (`"`, `%`, a control
/// character).
///
/// The whole line is one quoted string after /s /c: cmd.exe strips the outer
/// quotes and runs the rest as written. /d skips AutoRun commands, /v:off
/// keeps `!` as it is. Every program in it is named by its full path: cmd.exe
/// looks for a bare name in its working folder before PATH, so a `ping.bat`
/// left there would otherwise run at each restart to update. `system` is
/// Windows' system folder, as GetSystemDirectoryW gives it.
pub fn watcher_line(system: &Path, installer: &Path, exe: &Path, relaunch: &[&str]) -> Result<String, String> {
    let safe = |p: &Path| {
        let s = p.to_string_lossy().into_owned();
        let b = s.as_bytes();
        let full = b.len() > 3 && b[0].is_ascii_alphabetic() && &b[1..3] == b":\\";
        if !full || s.chars().any(|c| c == '"' || c == '%' || c.is_control()) {
            Err(format!("cannot hand this path to the installer safely: {}", s.escape_debug()))
        } else {
            Ok(s)
        }
    };
    let ping = safe(&system.join("PING.EXE"))?;
    let installer = safe(installer)?;
    let exe = safe(exe)?;
    let args: String = relaunch.iter().map(|a| format!(" {a}")).collect();
    Ok(format!(
        "/d /v:off /s /c \"\"{ping}\" -n 2 127.0.0.1 >nul & start \"\" /wait \"{installer}\" {}{args} & if errorlevel 1 start \"\" \"{exe}\"{args}\"",
        INSTALLER_ARGS.join(" ")
    ))
}

/// Where a downloaded installer waits for the restart: `updates` in the
/// app's own local folder (%LOCALAPPDATA%\<identifier>), which only this
/// user's Job Hound writes to and which Disk Cleanup leaves alone; in the
/// config folder a test gives instead, as the web view's profile is.
pub fn updates_dir(config_override: Option<&Path>, local_data: &Path) -> PathBuf {
    config_override.unwrap_or(local_data).join("updates")
}

pub fn installer_name(product: &str, version: &Version) -> String {
    format!("{product} {version} setup.exe")
}

/// The version that is ready to install, if its installer is still a file:
/// one that has gone (cleaned away while the user picked Later for days) is
/// not ready, so the next check downloads it again.
pub fn still_ready(ready: Option<(&Version, &Path)>) -> Option<Version> {
    ready.filter(|(_, file)| file.is_file()).map(|(v, _)| v.clone())
}

/// Write a downloaded installer as `dir/name`: first under a temporary name,
/// then renamed into place, and only then is everything else in `dir` (the
/// installer that was ready before, a half-written file) removed. A write
/// that fails leaves what was ready as it was.
pub fn save_installer(dir: &Path, name: &str, bytes: &[u8]) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let part = dir.join(format!("{name}.part"));
    let file = dir.join(name);
    let written = std::fs::write(&part, bytes).and_then(|_| std::fs::rename(&part, &file));
    if let Err(e) = written {
        if part.is_file() {
            let _ = std::fs::remove_file(&part);
        }
        return Err(e);
    }
    for entry in std::fs::read_dir(dir)?.flatten() {
        let path = entry.path();
        if path != file {
            let _ = if path.is_dir() { std::fs::remove_dir_all(&path) } else { std::fs::remove_file(&path) };
        }
    }
    Ok(file)
}

/// After a restart to update: what the program that starts next says,
/// from desktop.json's "updateStarted" (from, to) and its own version.
pub fn after_restart(started: Option<(&str, &str)>, running: &Version) -> Option<String> {
    let (from, to) = started?;
    let is = |s: &str| Version::parse(s).is_ok_and(|v| v == *running);
    Some(if is(to) {
        format!("updated from {from} to {to}")
    } else if is(from) {
        format!("the update from {from} to {to} did not install (its installer failed or was cancelled); this is still {from}")
    } else {
        format!("an update from {from} to {to} was started earlier; this is {running}")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn v(s: &str) -> Version {
        Version::parse(s).unwrap()
    }

    fn release_config() -> Value {
        json!({
            "pubkey": "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk=",
            "endpoints": ["https://github.com/someone/job-hound-releases/releases/latest/download/latest.json"],
            "requireSignedVersion": true,
            "windows": { "installMode": "passive" }
        })
    }

    fn test_config(port: u16) -> Value {
        json!({
            "pubkey": "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk=",
            "endpoints": [format!("http://127.0.0.1:{port}/latest.json")],
            "dangerousInsecureTransportProtocol": true,
            "requireSignedVersion": true,
            "windows": { "installMode": "passive" }
        })
    }

    // ---- the plan ----

    #[test]
    fn a_build_without_an_address_never_checks_and_says_why() {
        match plan("com.jobhound.desktop", None) {
            Plan::Off(why) => assert!(why.contains("no update address"), "{why}"),
            p => panic!("{p:?}"),
        }
    }

    #[test]
    fn a_release_build_with_a_github_address_checks_there() {
        assert_eq!(
            plan("com.jobhound.desktop", Some(&release_config())),
            Plan::On {
                endpoint: "https://github.com/someone/job-hound-releases/releases/latest/download/latest.json".into(),
                test_build: false
            }
        );
    }

    #[test]
    fn a_release_build_refuses_plain_http_another_host_or_loose_checks() {
        let refused = |c: Value| match plan("com.jobhound.desktop", Some(&c)) {
            Plan::Off(why) => why,
            p => panic!("{c} was accepted: {p:?}"),
        };
        // The test build's address and switch, in a real build.
        assert!(refused(test_config(18999)).contains("refused"));
        let mut c = release_config();
        c["dangerousInsecureTransportProtocol"] = json!(true);
        assert!(refused(c).contains("plain http"));
        let mut c = release_config();
        c["dangerous-insecure-transport-protocol"] = json!(true);
        assert!(refused(c).contains("plain http"));
        for key in ["dangerousAcceptInvalidCerts", "dangerousAcceptInvalidHostnames", "allowDowngrades"] {
            let mut c = release_config();
            c[key] = json!(true);
            refused(c);
        }
        let mut c = release_config();
        c["requireSignedVersion"] = json!(false);
        assert!(refused(c).contains("version"));
        let mut c = release_config();
        c.as_object_mut().unwrap().remove("requireSignedVersion");
        refused(c);
        let mut c = release_config();
        c["pubkey"] = json!("  ");
        assert!(refused(c).contains("key"));
        let mut c = release_config();
        c["endpoints"] = json!([]);
        refused(c);
        let mut c = release_config();
        c["endpoints"] = json!([
            "https://github.com/someone/job-hound-releases/releases/latest/download/latest.json",
            "https://example.com/latest.json"
        ]);
        assert!(refused(c).contains("one address"));
        let mut c = release_config();
        c["endpoints"] = json!(["https://example.com/someone/x/releases/latest/download/latest.json"]);
        refused(c);
        refused(json!("https://github.com/a/b/releases/latest/download/latest.json"));
    }

    #[test]
    fn a_test_build_checks_only_its_own_local_address() {
        assert_eq!(
            plan(TEST_IDENTIFIER, Some(&test_config(18999))),
            Plan::On { endpoint: "http://127.0.0.1:18999/latest.json".into(), test_build: true }
        );
        // Not GitHub, and not another host, even over https.
        assert!(matches!(plan(TEST_IDENTIFIER, Some(&release_config())), Plan::Off(_)));
        let mut c = test_config(18999);
        c["endpoints"] = json!(["http://192.168.1.2:18999/latest.json"]);
        assert!(matches!(plan(TEST_IDENTIFIER, Some(&c)), Plan::Off(_)));
        let mut c = test_config(18999);
        c["requireSignedVersion"] = json!(false);
        assert!(matches!(plan(TEST_IDENTIFIER, Some(&c)), Plan::Off(_)));
    }

    #[test]
    fn release_addresses() {
        for good in [
            "https://github.com/someone/job-hound/releases/latest/download/latest.json",
            "https://github.com/Some-One/job.hound_2/releases/latest/download/latest.json",
        ] {
            assert!(is_release_endpoint(good), "{good}");
        }
        for bad in [
            "http://github.com/someone/job-hound/releases/latest/download/latest.json",
            "https://github.com/someone/releases/latest/download/latest.json",
            "https://github.com/someone/job-hound/releases/download/v1/latest.json",
            "https://github.com/someone/job-hound/releases/latest/download/latest.json?x=1",
            "https://github.com/some/one/job-hound/releases/latest/download/latest.json",
            "https://github.com/-someone/job-hound/releases/latest/download/latest.json",
            "https://github.com/someone/../releases/latest/download/latest.json",
            "https://github.com.example.com/someone/job-hound/releases/latest/download/latest.json",
            "https://github.com@example.com/someone/job-hound/releases/latest/download/latest.json",
            "https://github.com/someone/job hound/releases/latest/download/latest.json",
            "",
        ] {
            assert!(!is_release_endpoint(bad), "{bad}");
        }
    }

    #[test]
    fn test_addresses() {
        assert!(is_test_endpoint("http://127.0.0.1:18999/latest.json"));
        assert!(is_test_endpoint("http://127.0.0.1:1/latest.json"));
        for bad in [
            "http://127.0.0.1/latest.json",
            "http://127.0.0.1:0/latest.json",
            "http://127.0.0.1:65536/latest.json",
            "http://localhost:18999/latest.json",
            "http://127.0.0.1:18999/other.json",
            "http://127.0.0.1:18999@example.com/latest.json",
            "https://github.com/a/b/releases/latest/download/latest.json",
        ] {
            assert!(!is_test_endpoint(bad), "{bad}");
        }
    }

    #[test]
    fn a_test_build_never_runs_on_the_real_folders_or_port() {
        let env = |pairs: &'static [(&'static str, &'static str)]| move |name: &str| pairs.iter().find(|(k, _)| *k == name).map(|(_, v)| v.to_string());
        const ALL: &[(&str, &str)] = &[
            ("JOB_HOUND_DATA_DIR", "C:\\t\\data"),
            ("JOB_HOUND_DESKTOP_CONFIG_DIR", "C:\\t\\config"),
            ("JOB_HOUND_DESKTOP_LOG_DIR", "C:\\t\\logs"),
            ("JOB_HOUND_PORT", "18790"),
        ];
        assert_eq!(test_build_refusal(true, env(ALL)), None);
        // A real build is never refused here.
        assert_eq!(test_build_refusal(false, env(&[])), None);
        let why = test_build_refusal(true, env(&[])).unwrap();
        for name in ["JOB_HOUND_DATA_DIR", "JOB_HOUND_DESKTOP_CONFIG_DIR", "JOB_HOUND_DESKTOP_LOG_DIR", "JOB_HOUND_PORT"] {
            assert!(why.contains(name), "{why}");
        }
        const DEFAULT_PORT: &[(&str, &str)] = &[
            ("JOB_HOUND_DATA_DIR", "C:\\t\\data"),
            ("JOB_HOUND_DESKTOP_CONFIG_DIR", "C:\\t\\config"),
            ("JOB_HOUND_DESKTOP_LOG_DIR", "C:\\t\\logs"),
            ("JOB_HOUND_PORT", "8787"),
        ];
        assert!(test_build_refusal(true, env(DEFAULT_PORT)).unwrap().contains("JOB_HOUND_PORT"));
        const BLANK_DATA: &[(&str, &str)] = &[
            ("JOB_HOUND_DATA_DIR", "  "),
            ("JOB_HOUND_DESKTOP_CONFIG_DIR", "C:\\t\\config"),
            ("JOB_HOUND_DESKTOP_LOG_DIR", "C:\\t\\logs"),
            ("JOB_HOUND_PORT", "18790"),
        ];
        let why = test_build_refusal(true, env(BLANK_DATA)).unwrap();
        assert!(why.contains("JOB_HOUND_DATA_DIR") && !why.contains("JOB_HOUND_DESKTOP_LOG_DIR"), "{why}");
        const BAD_PORT: &[(&str, &str)] = &[
            ("JOB_HOUND_DATA_DIR", "C:\\t\\data"),
            ("JOB_HOUND_DESKTOP_CONFIG_DIR", "C:\\t\\config"),
            ("JOB_HOUND_DESKTOP_LOG_DIR", "C:\\t\\logs"),
            ("JOB_HOUND_PORT", "eighty"),
        ];
        assert!(test_build_refusal(true, env(BAD_PORT)).is_some());
    }

    #[test]
    fn only_the_installed_copy_updates_itself() {
        let dir = Path::new(r"C:\Users\someone\AppData\Local\Job Hound");
        assert_eq!(installed_here(dir, Some(r#""C:\Users\someone\AppData\Local\Job Hound""#)), Ok(()));
        assert_eq!(installed_here(dir, Some(r"C:\Users\someone\AppData\Local\Job Hound\")), Ok(()));
        if cfg!(windows) {
            assert_eq!(installed_here(dir, Some(r#""c:\users\SOMEONE\appdata\local\job hound""#)), Ok(()));
        }
        let why = installed_here(Path::new(r"C:\code\job-hound\apps\desktop\src-tauri\target\release"), Some(r#""C:\Users\someone\AppData\Local\Job Hound""#)).unwrap_err();
        assert!(why.contains("not installed"), "{why}");
        assert!(installed_here(dir, None).unwrap_err().contains("not installed"));
        assert!(installed_here(dir, Some("")).is_err());
    }

    // ---- when to check ----

    #[test]
    fn the_first_check_is_two_minutes_after_start_then_once_a_day() {
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        let s = Duration::from_secs;
        assert_eq!(next_check(true, t0, t0, None, FIRST_CHECK), Some(t0 + s(120)));
        assert!(!is_due(t0 + s(119), next_check(true, t0 + s(119), t0, None, FIRST_CHECK)));
        assert!(is_due(t0 + s(120), next_check(true, t0 + s(120), t0, None, FIRST_CHECK)));
        let last = t0 + s(121);
        assert_eq!(next_check(true, last, t0, Some(last), FIRST_CHECK), Some(last + EVERY));
        assert!(!is_due(last + EVERY - s(1), next_check(true, last + EVERY - s(1), t0, Some(last), FIRST_CHECK)));
        assert!(is_due(last + EVERY, next_check(true, last + EVERY, t0, Some(last), FIRST_CHECK)));
        // A test build's first check comes sooner; the rest is the same.
        assert_eq!(next_check(true, t0, t0, None, TEST_FIRST_CHECK), Some(t0 + s(5)));
    }

    #[test]
    fn with_update_automatically_off_there_is_no_timed_check() {
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        assert_eq!(next_check(false, t0, t0, None, FIRST_CHECK), None);
        assert_eq!(next_check(false, t0 + EVERY * 3, t0, Some(t0), FIRST_CHECK), None);
        assert!(!is_due(t0 + EVERY * 3, None));
        assert_eq!(nap(t0, None), LONGEST_NAP);
    }

    #[test]
    fn the_clock_put_back_makes_a_check_due_rather_than_a_long_wait() {
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        let last = t0 + Duration::from_secs(3 * 24 * 3600);
        assert_eq!(next_check(true, t0, t0, Some(last), FIRST_CHECK), Some(t0));
    }

    #[test]
    fn the_thread_looks_at_the_clock_at_least_once_a_minute() {
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        assert_eq!(nap(t0, Some(t0 + Duration::from_secs(10))), Duration::from_secs(10));
        assert_eq!(nap(t0, Some(t0 + EVERY)), LONGEST_NAP);
        assert_eq!(nap(t0, Some(t0 - Duration::from_secs(10))), Duration::ZERO);
    }

    #[test]
    fn only_a_newer_version_is_taken() {
        assert!(is_newer(&v("0.1.0"), &v("0.1.1")));
        assert!(is_newer(&v("0.1.9"), &v("0.2.0")));
        assert!(is_newer(&v("0.2.0-beta.1"), &v("0.2.0")));
        assert!(!is_newer(&v("0.1.1"), &v("0.1.1")));
        assert!(!is_newer(&v("0.1.1"), &v("0.1.0")));
        assert!(!is_newer(&v("0.2.0"), &v("0.2.0-beta.1")));
        // Build metadata says nothing about which is newer.
        assert!(!is_newer(&v("0.1.1+a"), &v("0.1.1+b")));
    }

    // ---- outcomes ----

    #[test]
    fn a_timed_check_that_finds_nothing_or_fails_is_one_log_line() {
        let (next, said) = after_check(Trigger::Timed, &Checked::UpToDate(Some(v("0.1.0"))), &v("0.1.0"), true, None);
        assert_eq!(next, Next::Nothing);
        assert_eq!(said.notice, None);
        assert!(said.log.contains("0.1.0") && !said.log.contains('\n'), "{}", said.log);
        let (next, said) = after_check(Trigger::Timed, &Checked::Failed("GitHub could not be reached".into()), &v("0.1.0"), true, None);
        assert_eq!(next, Next::Nothing);
        assert_eq!(said.notice, None);
        assert!(said.log.contains("GitHub could not be reached"), "{}", said.log);
    }

    #[test]
    fn a_check_the_user_asked_for_always_ends_with_a_notice() {
        let (_, said) = after_check(Trigger::Manual, &Checked::UpToDate(Some(v("0.1.0"))), &v("0.1.0"), true, None);
        assert!(said.notice.as_deref().unwrap().starts_with("You have the newest version"), "{said:?}");
        let (_, said) = after_check(Trigger::Manual, &Checked::UpToDate(None), &v("0.1.0"), false, None);
        assert!(said.notice.as_deref().unwrap().starts_with("You have the newest version"), "{said:?}");
        let (_, said) = after_check(Trigger::Manual, &Checked::Failed("GitHub could not be reached".into()), &v("0.1.0"), true, None);
        assert_eq!(said.notice.as_deref(), Some("Couldn't check for updates: GitHub could not be reached."));
        // Found: the notice comes once the download has ended (after_download).
        let (next, said) = after_check(Trigger::Manual, &Checked::Found(v("0.2.0")), &v("0.1.0"), true, None);
        assert_eq!(next, Next::Download(v("0.2.0")));
        assert_eq!(said.notice, None);
        for fetched in [Fetched::Ready, Fetched::Refused(Refusal::NotAnInstaller), Fetched::Failed("timed out".into())] {
            assert!(after_download(Trigger::Manual, &v("0.2.0"), &fetched).notice.is_some(), "{fetched:?}");
        }
    }

    #[test]
    fn a_newer_version_is_downloaded_unless_timed_checks_are_off() {
        let (next, said) = after_check(Trigger::Timed, &Checked::Found(v("0.2.0")), &v("0.1.0"), true, None);
        assert_eq!(next, Next::Download(v("0.2.0")));
        assert!(said.log.contains("0.2.0") && said.log.contains("0.1.0"), "{}", said.log);
        // Switched off while a timed check ran: no background download.
        let (next, _) = after_check(Trigger::Timed, &Checked::Found(v("0.2.0")), &v("0.1.0"), false, None);
        assert_eq!(next, Next::Nothing);
        // By hand it is downloaded whatever the setting.
        let (next, _) = after_check(Trigger::Manual, &Checked::Found(v("0.2.0")), &v("0.1.0"), false, None);
        assert_eq!(next, Next::Download(v("0.2.0")));
    }

    #[test]
    fn a_version_already_downloaded_is_not_downloaded_again_but_a_newer_one_is() {
        let (next, said) = after_check(Trigger::Timed, &Checked::Found(v("0.2.0")), &v("0.1.0"), true, Some(&v("0.2.0")));
        assert_eq!(next, Next::Nothing);
        assert_eq!(said.notice, None);
        let (next, said) = after_check(Trigger::Manual, &Checked::Found(v("0.2.0")), &v("0.1.0"), true, Some(&v("0.2.0")));
        assert_eq!(next, Next::Nothing);
        assert!(said.notice.unwrap().contains("Restart to update to 0.2.0"));
        let (next, _) = after_check(Trigger::Timed, &Checked::Found(v("0.3.0")), &v("0.1.0"), true, Some(&v("0.2.0")));
        assert_eq!(next, Next::Download(v("0.3.0")));
    }

    #[test]
    fn a_ready_update_gets_one_notice_and_a_refused_one_says_why() {
        let said = after_download(Trigger::Timed, &v("0.2.0"), &Fetched::Ready);
        assert_eq!(said.notice.as_deref(), Some(ready_notice(&v("0.2.0")).as_str()));
        assert!(said.log.contains("signature"), "{}", said.log);
        let refused = Fetched::Refused(Refusal::BadSignature("the signature does not match".into()));
        let said = after_download(Trigger::Timed, &v("0.2.0"), &refused);
        assert_eq!(said.notice, None, "a timed refusal is a log line");
        assert!(said.log.contains("refused") && said.log.contains("0.2.0"), "{}", said.log);
        let said = after_download(Trigger::Manual, &v("0.2.0"), &refused);
        assert!(said.notice.unwrap().contains("signature"));
        let said = after_download(Trigger::Timed, &v("0.2.0"), &Fetched::Failed("timed out".into()));
        assert_eq!(said.notice, None);
        assert!(said.log.contains("timed out"));
    }

    #[test]
    fn each_refusal_has_a_reason() {
        let all = [
            Refusal::BadSignature("x".into()),
            Refusal::SignedForAnotherVersion { signed: "0.1.0".into(), announced: "0.2.0".into() },
            Refusal::NoSignedVersion,
            Refusal::NotAnInstaller,
            Refusal::Elsewhere("another host".into()),
            Refusal::TooLarge,
        ];
        let sentences: Vec<String> = all.iter().map(Refusal::sentence).collect();
        for s in &sentences {
            assert!(!s.is_empty());
        }
        assert!(sentences[0].contains("signature"));
        assert!(sentences[1].contains("0.1.0") && sentences[1].contains("0.2.0"));
        assert!(sentences[2].contains("version"));
        assert!(sentences[3].contains("installer"));
        assert!(sentences[4].contains("another host"));
        assert!(sentences[5].contains("larger"));
    }

    #[test]
    fn the_plugins_errors_are_refusals_or_failures() {
        use tauri_plugin_updater::Error as E;
        assert!(matches!(classify(&E::Minisign(minisign_verify::Error::InvalidSignature)), Trouble::Refused(Refusal::BadSignature(_))));
        assert_eq!(
            classify(&E::SignedVersionMismatch { signed: "0.1.0".into(), announced: "0.2.0".into() }),
            Trouble::Refused(Refusal::SignedForAnotherVersion { signed: "0.1.0".into(), announced: "0.2.0".into() })
        );
        assert_eq!(classify(&E::MissingSignedVersion), Trouble::Refused(Refusal::NoSignedVersion));
        assert_eq!(classify(&E::InvalidUpdaterFormat), Trouble::Refused(Refusal::NotAnInstaller));
        match classify(&E::ReleaseNotFound) {
            Trouble::Failed(why) => assert!(why.contains("latest.json"), "{why}"),
            t => panic!("{t:?}"),
        }
        match classify(&E::TargetsNotFound(vec!["windows-x86_64-nsis".into(), "windows-x86_64".into()])) {
            Trouble::Failed(why) => assert!(why.contains("windows-x86_64"), "{why}"),
            t => panic!("{t:?}"),
        }
        match classify(&E::Network("Download request failed with status: 404 Not Found".into())) {
            Trouble::Failed(why) => assert!(why.contains("404"), "{why}"),
            t => panic!("{t:?}"),
        }
        let bad_json = serde_json::from_str::<Value>("{").unwrap_err();
        assert!(matches!(classify(&E::Serialization(bad_json)), Trouble::Failed(_)));
    }

    #[test]
    fn an_installer_is_a_windows_program() {
        assert!(looks_like_installer(b"MZ\x90\x00rest"));
        assert!(!looks_like_installer(b"<html>"));
        assert!(!looks_like_installer(b""));
        assert!(!looks_like_installer(b"M"));
    }

    // ---- the question ----

    #[test]
    fn the_question_is_asked_once_per_version_per_run() {
        assert_eq!(ask_how(&v("0.2.0"), &[], false, true), Ask::WithAQuestion);
        assert_eq!(ask_how(&v("0.2.0"), &[v("0.2.0")], false, true), Ask::NotAgain);
        // A newer version than the one asked about is asked about.
        assert_eq!(ask_how(&v("0.3.0"), &[v("0.2.0")], false, true), Ask::WithAQuestion);
    }

    #[test]
    fn an_update_is_offered_in_the_page_and_waits_for_a_window() {
        assert_eq!(ask_how(&v("0.2.0"), &[], true, true), Ask::InThePage);
        // The page keeps "Later" itself: it is told each time it loads.
        assert_eq!(ask_how(&v("0.2.0"), &[v("0.2.0")], true, true), Ask::InThePage);
        assert_eq!(ask_how(&v("0.2.0"), &[], false, false), Ask::WhenAWindowOpens);
        assert_eq!(ask_how(&v("0.2.0"), &[v("0.2.0")], false, false), Ask::WhenAWindowOpens);
    }

    #[test]
    fn what_the_page_is_told_is_data_never_code() {
        let call = page_call(Some(&v("0.2.0")), None, Some("it's \"odd\"\n</script>`${1}`"), true, &v("0.1.0"), true);
        let json = call.split_once("__JH_UPDATES__(").unwrap().1.strip_suffix(") === true").unwrap();
        let msg: Value = serde_json::from_str(json).unwrap();
        assert_eq!(msg, json!({ "ready": "0.2.0", "notes": "", "said": "it's \"odd\"\n</script>`${1}`", "asked": true, "here": "0.1.0", "elsewhere": true }));
        assert!(page_call(None, None, None, false, &v("0.1.0"), false).contains("\"ready\":\"\""));
    }

    #[test]
    fn whats_new_is_the_releases_own_page() {
        let from = "https://github.com/someone/job-hound-releases/releases/latest/download/latest.json";
        assert_eq!(notes_page(from, &v("0.2.0")).as_deref(), Some("https://github.com/someone/job-hound-releases/releases/tag/v0.2.0"));
        assert_eq!(notes_page("http://127.0.0.1:18999/latest.json", &v("0.2.0")), None);
    }

    #[test]
    fn the_words() {
        assert_eq!(question(&v("0.2.0")), "Job Hound 0.2.0 is ready. Restart to update now?");
        assert_eq!(restart_item(&v("0.2.0")), "Restart to update to 0.2.0");
        assert!(ready_notice(&v("0.2.0")).contains("0.2.0"));
    }

    // ---- installing ----

    #[test]
    fn the_program_comes_back_as_it_was() {
        assert_eq!(relaunch_args(true), &[] as &[&str]);
        assert_eq!(relaunch_args(false), &["--hidden"]);
    }

    const SYSTEM: &str = r"C:\Windows\System32";
    const INSTALLER: &str = r"C:\Users\some one\AppData\Local\com.jobhound.desktop\updates\Job Hound 0.2.0 setup.exe";
    const EXE: &str = r"C:\Users\some one\AppData\Local\Job Hound\job-hound-desktop.exe";

    #[test]
    fn the_watcher_runs_the_installer_then_the_old_program_if_it_failed() {
        let (system, installer, exe) = (Path::new(SYSTEM), Path::new(INSTALLER), Path::new(EXE));
        let line = watcher_line(system, installer, exe, &[]).unwrap();
        assert!(line.starts_with("/d /v:off /s /c \""), "{line}");
        assert!(line.ends_with('"'), "{line}");
        let install = format!("start \"\" /wait \"{}\" /P /UPDATE /R /ARGS", installer.display());
        let again = format!("if errorlevel 1 start \"\" \"{}\"", exe.display());
        let (wait, rest) = line.split_once(" & ").unwrap();
        assert!(wait.contains("PING.EXE") && wait.contains("127.0.0.1"), "it waits a second first: {wait}");
        assert!(rest.starts_with(&install), "{line}");
        assert!(rest.contains(&again), "{line}");
        assert!(rest.find(&install) < rest.find(&again));
        let hidden = watcher_line(system, installer, exe, &["--hidden"]).unwrap();
        assert!(hidden.contains("/ARGS --hidden & "), "{hidden}");
        assert!(hidden.ends_with(&format!("\"{}\" --hidden\"", exe.display())), "{hidden}");
        for bad in [r#"C:\a"b\setup.exe"#, r"C:\100%\setup.exe", "C:\\a\nb\\setup.exe"] {
            assert!(watcher_line(system, Path::new(bad), exe, &[]).is_err(), "{bad}");
            assert!(watcher_line(system, installer, Path::new(bad), &[]).is_err(), "{bad}");
            assert!(watcher_line(Path::new(bad), installer, exe, &[]).is_err(), "{bad}");
        }
    }

    /// The program each command of the watcher's line runs: what follows
    /// cmd.exe's own `if errorlevel 1` and `start "" [/wait]`, as a quoted
    /// path or a bare name.
    fn programs(line: &str) -> Vec<String> {
        let inner = line.strip_prefix("/d /v:off /s /c \"").and_then(|s| s.strip_suffix('"')).expect(line);
        inner
            .split(" & ")
            .map(|command| {
                let c = command.strip_prefix("if errorlevel 1 ").unwrap_or(command);
                let c = c.strip_prefix("start \"\" /wait ").or_else(|| c.strip_prefix("start \"\" ")).unwrap_or(c);
                match c.strip_prefix('"') {
                    Some(quoted) => quoted.split('"').next().unwrap_or_default().to_string(),
                    None => c.split(' ').next().unwrap_or_default().to_string(),
                }
            })
            .collect()
    }

    #[test]
    fn every_program_the_watcher_runs_is_named_by_its_full_path() {
        // cmd.exe looks for a bare name in its working folder before PATH, so a
        // ping.bat left there would run at every restart to update.
        let line = watcher_line(Path::new(SYSTEM), Path::new(INSTALLER), Path::new(EXE), &["--hidden"]).unwrap();
        let ran = programs(&line);
        assert_eq!(ran, vec![format!(r"{SYSTEM}\PING.EXE"), INSTALLER.to_string(), EXE.to_string()], "{line}");
        for p in &ran {
            let b = p.as_bytes();
            assert!(b.len() > 3 && b[0].is_ascii_alphabetic() && &b[1..3] == b":\\", "not a full path: {p} in {line}");
        }
        // The system folder comes from Windows, not from a variable: a relative one is refused.
        assert!(watcher_line(Path::new("System32"), Path::new(INSTALLER), Path::new(EXE), &[]).is_err());
    }

    #[test]
    fn downloads_wait_in_the_apps_own_local_folder_never_the_temporary_one() {
        let local = Path::new(r"C:\Users\someone\AppData\Local\com.jobhound.desktop");
        assert_eq!(updates_dir(None, local), local.join("updates"));
        // A test that moves the config folder keeps its downloads there too (as the web view's profile).
        let config = Path::new(r"C:\t\config");
        assert_eq!(updates_dir(Some(config), local), config.join("updates"));
        assert!(!updates_dir(None, local).starts_with(std::env::temp_dir()));
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("jh-desktop-update-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_ready_update_whose_installer_is_gone_is_not_ready_and_is_downloaded_again() {
        let dir = scratch("gone");
        let file = dir.join(installer_name("Job Hound", &v("0.2.0")));
        std::fs::write(&file, b"MZ installer").unwrap();
        assert_eq!(still_ready(Some((&v("0.2.0"), file.as_path()))), Some(v("0.2.0")));
        // Disk Cleanup, Storage Sense or a person took it.
        std::fs::remove_file(&file).unwrap();
        assert_eq!(still_ready(Some((&v("0.2.0"), file.as_path()))), None);
        assert_eq!(still_ready(Some((&v("0.2.0"), dir.as_path()))), None, "a folder is not an installer");
        assert_eq!(still_ready(None), None);
        // With nothing ready, the next check downloads it again rather than
        // pointing at a tray item that can only fail.
        let (next, said) = after_check(Trigger::Manual, &Checked::Found(v("0.2.0")), &v("0.1.0"), true, None);
        assert_eq!(next, Next::Download(v("0.2.0")));
        assert_eq!(said.notice, None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_new_installer_replaces_the_old_one_only_once_it_is_written() {
        let dir = scratch("save");
        let old = dir.join(installer_name("Job Hound", &v("0.2.0")));
        std::fs::write(&old, b"MZ old").unwrap();
        std::fs::write(dir.join("left.part"), b"half").unwrap();
        let new_name = installer_name("Job Hound", &v("0.3.0"));
        let saved = save_installer(&dir, &new_name, b"MZ new").unwrap();
        assert_eq!(saved, dir.join(&new_name));
        assert_eq!(std::fs::read(&saved).unwrap(), b"MZ new");
        let mut left: Vec<String> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        left.sort();
        assert_eq!(left, vec![new_name.clone()], "only the newest download is kept");

        // A write that fails leaves the installer that was ready where it was.
        let newer = installer_name("Job Hound", &v("0.4.0"));
        std::fs::create_dir_all(dir.join(format!("{newer}.part")).join("in-the-way")).unwrap();
        assert!(save_installer(&dir, &newer, b"MZ newer").is_err());
        assert_eq!(std::fs::read(&saved).unwrap(), b"MZ new");
        assert!(!dir.join(&newer).exists());
        let _ = std::fs::remove_dir_all(&dir);

        // A folder that is not there yet is made.
        let fresh = scratch("save-fresh").join("updates");
        assert!(save_installer(&fresh, &new_name, b"MZ").is_ok());
        let _ = std::fs::remove_dir_all(fresh.parent().unwrap());
    }

    #[test]
    fn an_installer_is_taken_only_from_the_release_latest_json_came_from() {
        let endpoint = "https://github.com/someone/job-hound/releases/latest/download/latest.json";
        let ok = |url: &str| download_allowed(endpoint, url, &v("0.2.0"), false);
        assert_eq!(ok("https://github.com/someone/job-hound/releases/download/v0.2.0/Job-Hound_0.2.0_x64-setup.exe"), Ok(()));
        // GitHub's names ignore case.
        assert_eq!(ok("https://github.com/SomeOne/Job-Hound/releases/download/v0.2.0/Job-Hound_0.2.0_x64-setup.exe"), Ok(()));
        for bad in [
            "http://github.com/someone/job-hound/releases/download/v0.2.0/Job-Hound_0.2.0_x64-setup.exe",
            "https://example.com/someone/job-hound/releases/download/v0.2.0/Job-Hound_0.2.0_x64-setup.exe",
            "https://github.com.example.com/someone/job-hound/releases/download/v0.2.0/x.exe",
            "https://github.com@example.com/someone/job-hound/releases/download/v0.2.0/x.exe",
            "https://github.com/someone-else/job-hound/releases/download/v0.2.0/Job-Hound_0.2.0_x64-setup.exe",
            "https://github.com/someone/other/releases/download/v0.2.0/Job-Hound_0.2.0_x64-setup.exe",
            "https://github.com/someone/job-hound/releases/download/v0.1.0/Job-Hound_0.1.0_x64-setup.exe",
            "https://github.com/someone/job-hound/releases/download/v0.2.0/../../x.exe",
            "https://github.com/someone/job-hound/releases/download/v0.2.0/a/b.exe",
            "https://github.com/someone/job-hound/releases/download/v0.2.0/x.exe?y=1",
            "https://github.com/someone/job-hound/releases/download/v0.2.0/",
            "https://github.com/someone/job-hound/releases/download/v0.2.0/..",
            "",
        ] {
            assert!(ok(bad).is_err(), "{bad}");
        }
        // An update test build takes files from its own local address only.
        let local = "http://127.0.0.1:18999/latest.json";
        assert_eq!(download_allowed(local, "http://127.0.0.1:18999/files/Job%20Hound%20Update%20Test_0.9.2_x64-setup.exe", &v("0.9.2"), true), Ok(()));
        for bad in ["http://127.0.0.1:18998/files/x.exe", "http://localhost:18999/files/x.exe", "https://github.com/someone/job-hound/releases/download/v0.9.2/x.exe", "http://127.0.0.1:18999/../x.exe"] {
            assert!(download_allowed(local, bad, &v("0.9.2"), true).is_err(), "{bad}");
        }
        // A real build never takes the test build's rule.
        assert!(download_allowed(local, "http://127.0.0.1:18999/files/x.exe", &v("0.9.2"), false).is_err());
    }

    #[test]
    fn an_installer_has_a_size_limit() {
        assert!(MAX_INSTALLER_BYTES >= 100 * 1024 * 1024, "room for the installer (about 30 MB) to grow");
        assert!(MAX_INSTALLER_BYTES <= 500 * 1024 * 1024);
        assert_eq!(too_large(Some(MAX_INSTALLER_BYTES), 0, 0), false);
        assert_eq!(too_large(Some(MAX_INSTALLER_BYTES + 1), 0, 0), true, "a Content-Length over the limit is refused before anything is read");
        assert_eq!(too_large(None, MAX_INSTALLER_BYTES as usize - 10, 10), false);
        assert_eq!(too_large(None, MAX_INSTALLER_BYTES as usize - 10, 11), true);
        assert!(Refusal::TooLarge.sentence().contains("MB"));
        assert!(Refusal::Elsewhere("x".into()).sentence().contains("x"));
    }

    #[test]
    fn the_program_after_a_restart_to_update_says_what_happened() {
        assert_eq!(after_restart(None, &v("0.2.0")), None);
        let ok = after_restart(Some(("0.1.0", "0.2.0")), &v("0.2.0")).unwrap();
        assert!(ok.contains("updated from 0.1.0 to 0.2.0"), "{ok}");
        let failed = after_restart(Some(("0.1.0", "0.2.0")), &v("0.1.0")).unwrap();
        assert!(failed.contains("did not install") && failed.contains("still 0.1.0"), "{failed}");
        let other = after_restart(Some(("0.1.0", "0.2.0")), &v("0.3.0")).unwrap();
        assert!(other.contains("0.3.0"), "{other}");
    }

    #[test]
    fn an_installer_is_named_for_its_product_and_version() {
        assert_eq!(installer_name("Job Hound", &v("0.2.0")), "Job Hound 0.2.0 setup.exe");
    }
}
