//! The wiring of updates; every decision is in update.rs.
//!
//! - main.rs registers tauri-plugin-updater only when update.rs's plan says
//!   this build updates itself (an address and a key scripts/build.mjs put
//!   in). No page may call the plugin: no capability names it, and the app's
//!   window has no capability at all.
//! - One thread, "updates", runs the timed checks and the downloads, and the
//!   checks the tray's "Check for updates" asks for.
//! - The installer is downloaded here, not by the plugin, from the release
//!   latest.json came from only (update::download_allowed) and up to
//!   update::MAX_INSTALLER_BYTES; the plugin's verify() then checks its
//!   signature. It waits in the app's own local folder
//!   (%LOCALAPPDATA%\<identifier>\updates, update::updates_dir) until the
//!   restart. If it is gone by then, the update is no longer ready and is
//!   downloaded again.
//! - Restart to update (Windows): the quit question first if a task runs in
//!   the server this app started (asked with the header that lets the shell
//!   see the counts; a question of its own when the counts are unknown);
//!   then the server is stopped and everything it left running is ended
//!   (supervisor::stop_for_update); then cmd.exe
//!   (from Windows' system folder, working in it, every program named by its
//!   full path) waits a second for this program to end, runs the installer
//!   (passive: a progress bar, no questions) and waits for it. The installer
//!   starts the new version when it is done; if it fails or is cancelled,
//!   cmd.exe starts this version again, and that start logs what happened
//!   (update::after_restart, from desktop.json's "updateStarted").
//!   The installer removes the old server folder before it copies the new
//!   one (src-tauri/nsis/installer-hooks.nsh).
//!
//! The plugin's own install() is not used on Windows: it starts the
//! installer and ends the program at once, with no way to start the old
//! version again if the installer fails, and without the app's own exit
//! (the server stop, the window's size and place).

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime};

use semver::Version;
use tauri::menu::{Menu, MenuItem};
use tauri::{AppHandle, Manager, Wry};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::ask::{self, Before};
use crate::shell::{notify, Shell};
use crate::supervisor;
use crate::update::{self, Ask, Checked, Fetched, Next, Plan, Trigger, Trouble};
use crate::windows;

/// How long latest.json may take to come.
const CHECK_TIMEOUT: Duration = Duration::from_secs(30);
/// How long the installer (about 30 MB) may take to come.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);
/// The installer download's user agent (GitHub wants one). No version: the
/// request says nothing about the running copy.
const DOWNLOAD_AGENT: &str = "job-hound-updater";

/// The plan from the build's config, before the app is built (main.rs
/// registers the plugin only when it is on).
pub fn plan_of(config: &tauri::Config) -> Plan {
    update::plan(&config.identifier, config.plugins.0.get("updater"))
}

/// For the supervisor: an update test build refuses to start a server
/// without its own folders and port (update::test_build_refusal).
pub fn test_build_refusal(app: &AppHandle) -> Option<String> {
    update::test_build_refusal(app.config().identifier == update::TEST_IDENTIFIER, |name| std::env::var(name).ok())
}

enum Msg {
    Check(Trigger),
    /// A setting changed: work out the next timed check again.
    Wake,
}

struct Ready {
    version: Version,
    update: Update,
    file: PathBuf,
}

#[derive(Default)]
struct State {
    ready: Option<Ready>,
    asked: Vec<Version>,
    last_check: Option<SystemTime>,
    said_waiting: bool,
}

/// The tray's update items (tray.rs makes them; this module changes them).
pub struct UpdateMenu {
    pub menu: Menu<Wry>,
    pub restart: MenuItem<Wry>,
    /// Where the restart item goes when an update is ready.
    pub restart_at: usize,
}

pub struct Updates {
    endpoint: String,
    test_build: bool,
    started_hidden: bool,
    window_shown: AtomicBool,
    restarting: AtomicBool,
    restart_shown: AtomicBool,
    tx: Mutex<Sender<Msg>>,
    state: Mutex<State>,
    menu: Mutex<Option<UpdateMenu>>,
}

/// At start, before the tray is made. Logs what the last restart to update
/// did (if one was started), then, when this build updates itself and this
/// copy is the installed one, starts the updates thread. Otherwise says once
/// in the log why it never checks.
pub fn setup(app: &AppHandle, plan: Plan, started_hidden: bool) {
    let shell = app.state::<Shell>();
    let running = app.package_info().version.clone();
    let started = shell.settings.lock().ok().and_then(|s| s.update_started.clone());
    if let Some(line) = update::after_restart(started.as_ref().map(|(f, t)| (f.as_str(), t.as_str())), &running) {
        shell.log(&line);
        shell.update_settings(|s| s.update_started = None);
    }
    let (endpoint, test_build) = match plan {
        Plan::On { endpoint, test_build } => (endpoint, test_build),
        Plan::Off(why) => {
            shell.log(&format!("updates: {why}"));
            return;
        }
    };
    if let Err(why) = installed(app) {
        shell.log(&format!("updates: {why}"));
        return;
    }
    let (tx, rx) = mpsc::channel();
    app.manage(Updates {
        endpoint,
        test_build,
        started_hidden,
        window_shown: AtomicBool::new(false),
        restarting: AtomicBool::new(false),
        restart_shown: AtomicBool::new(false),
        tx: Mutex::new(tx),
        state: Mutex::new(State::default()),
        menu: Mutex::new(None),
    });
    let app = app.clone();
    let _ = thread::Builder::new().name("updates".into()).spawn(move || run(app, rx));
}

/// Whether the tray gets update items.
pub fn available(app: &AppHandle) -> bool {
    app.try_state::<Updates>().is_some()
}

pub fn auto_on(app: &AppHandle) -> bool {
    app.state::<Shell>().settings.lock().map(|s| s.updates).unwrap_or(true)
}

pub fn set_menu(app: &AppHandle, menu: UpdateMenu) {
    if let Some(u) = app.try_state::<Updates>() {
        if let Ok(mut m) = u.menu.lock() {
            *m = Some(menu);
        }
    }
}

/// The tray's "Check for updates".
pub fn check_now(app: &AppHandle) {
    if let Some(u) = app.try_state::<Updates>() {
        let _ = u.tx.lock().map(|tx| tx.send(Msg::Check(Trigger::Manual)));
    }
}

/// The tray's "Update automatically" (the menu has already flipped it).
pub fn set_auto(app: &AppHandle, on: bool) {
    let shell = app.state::<Shell>();
    shell.update_settings(|s| s.updates = on);
    shell.log(if on {
        "Update automatically: on (a check two minutes after start, then daily)"
    } else {
        "Update automatically: off (no timed checks or background downloads; Check for updates still works)"
    });
    if let Some(u) = app.try_state::<Updates>() {
        let _ = u.tx.lock().map(|tx| tx.send(Msg::Wake));
    }
}

/// The main window was shown: after a --hidden start the question may now
/// be asked.
pub fn window_shown(app: &AppHandle) {
    let Some(u) = app.try_state::<Updates>() else { return };
    if !u.window_shown.swap(true, Ordering::SeqCst) {
        maybe_ask(app);
    }
}

#[cfg(windows)]
fn installed(app: &AppHandle) -> Result<(), String> {
    let exe = std::env::current_exe().map(crate::server::plain).map_err(|e| format!("this program's own path is unknown ({e})"))?;
    let dir = exe.parent().map(PathBuf::from).unwrap_or_default();
    let key = format!(r"Software\Microsoft\Windows\CurrentVersion\Uninstall\{}", app.package_info().name);
    let location = windows_registry::CURRENT_USER.open(&key).and_then(|k| k.get_string("InstallLocation")).ok();
    update::installed_here(&dir, location.as_deref())
}

#[cfg(not(windows))]
fn installed(_app: &AppHandle) -> Result<(), String> {
    // macOS and Linux are not built yet: there the plugin replaces the app
    // bundle or AppImage it runs from, so a build folder needs no check.
    Ok(())
}

fn run(app: AppHandle, rx: Receiver<Msg>) {
    let shell = app.state::<Shell>();
    let u = app.state::<Updates>();
    let started = SystemTime::now();
    let first = if u.test_build { update::TEST_FIRST_CHECK } else { update::FIRST_CHECK };
    let auto = auto_on(&app);
    shell.log(&format!(
        "updates: from {}{}; {}",
        u.endpoint,
        if u.test_build { " (an update test build)" } else { "" },
        if auto {
            format!("the first check in {} s, then daily", first.as_secs())
        } else {
            "Update automatically is off: no timed checks (Check for updates still works)".to_string()
        }
    ));
    loop {
        let next = {
            let last = u.state.lock().ok().and_then(|s| s.last_check);
            update::next_check(auto_on(&app), SystemTime::now(), started, last, first)
        };
        match rx.recv_timeout(update::nap(SystemTime::now(), next)) {
            Ok(Msg::Check(trigger)) => check(&app, trigger),
            Ok(Msg::Wake) => {}
            Err(RecvTimeoutError::Timeout) => {
                if update::is_due(SystemTime::now(), next) && auto_on(&app) {
                    check(&app, Trigger::Timed);
                }
            }
            Err(RecvTimeoutError::Disconnected) => return,
        }
        if shell.quitting() {
            return;
        }
    }
}

fn check(app: &AppHandle, trigger: Trigger) {
    let shell = app.state::<Shell>();
    let u = app.state::<Updates>();
    let running = app.package_info().version.clone();
    // A ready update whose installer has gone is ready no more: it is
    // downloaded again below, rather than the tray offering a restart that
    // can only fail.
    let (ready, gone) = match u.state.lock() {
        Ok(mut s) => {
            let now = update::still_ready(s.ready.as_ref().map(|r| (&r.version, r.file.as_path())));
            let gone = if now.is_none() { s.ready.take().map(|r| r.version) } else { None };
            (now, gone)
        }
        Err(_) => (None, None),
    };
    if let Some(v) = gone {
        shell.log(&format!("update {v}: its downloaded installer is gone; it is no longer ready"));
        hide_restart_item(app);
    }
    if ready.is_none() {
        // Left by an earlier update (its installer has long finished).
        remove_downloads(app);
    }
    shell.log(&format!("update check{}: asking {}", if trigger == Trigger::Manual { " (asked for)" } else { "" }, u.endpoint));
    let offered: Arc<Mutex<Option<Version>>> = Arc::default();
    let seen = offered.clone();
    let found: Result<Option<Update>, String> = app
        .updater_builder()
        .timeout(CHECK_TIMEOUT)
        .version_comparator(move |current, release| {
            if let Ok(mut o) = seen.lock() {
                *o = Some(release.version.clone());
            }
            update::is_newer(&current, &release.version)
        })
        .build()
        .map_err(|e| trouble(&e))
        .and_then(|updater| tauri::async_runtime::block_on(updater.check()).map_err(|e| trouble(&e)));
    if let Ok(mut s) = u.state.lock() {
        s.last_check = Some(SystemTime::now());
    }
    let (checked, update) = match found {
        Ok(None) => (Checked::UpToDate(offered.lock().ok().and_then(|o| o.clone())), None),
        Ok(Some(up)) => match Version::parse(&up.version) {
            Ok(v) => (Checked::Found(v), Some(up)),
            Err(e) => (Checked::Failed(format!("latest.json names a version that is not one ({e})")), None),
        },
        Err(why) => (Checked::Failed(why), None),
    };
    let (next, said) = update::after_check(trigger, &checked, &running, auto_on(app), ready.as_ref());
    say(app, &said);
    if let (Next::Download(version), Some(up)) = (next, update) {
        download(app, trigger, up, version);
    }
}

/// A failure's words; a refusal at check time is a failure to check.
fn trouble(e: &tauri_plugin_updater::Error) -> String {
    match update::classify(e) {
        Trouble::Failed(why) => why,
        Trouble::Refused(r) => r.sentence(),
    }
}

fn say(app: &AppHandle, said: &update::Said) {
    app.state::<Shell>().log(&said.log);
    if let Some(n) = &said.notice {
        notify(app, n);
    }
}

fn download(app: &AppHandle, trigger: Trigger, up: Update, version: Version) {
    let u = app.state::<Updates>();
    let fetched = match update::download_allowed(&u.endpoint, up.download_url.as_str(), &version, u.test_build) {
        Err(why) => Fetched::Refused(update::Refusal::Elsewhere(why)),
        // fetch() checks the signature against the build's key, and that the
        // signature names the version latest.json announced.
        Ok(()) => match tauri::async_runtime::block_on(fetch(&up)) {
            Ok(bytes) if !update::looks_like_installer(&bytes) => Fetched::Refused(update::Refusal::NotAnInstaller),
            Ok(bytes) => match save(app, &version, &bytes) {
                Ok(file) => {
                    if let Ok(mut s) = u.state.lock() {
                        s.ready = Some(Ready { version: version.clone(), update: up, file });
                    }
                    Fetched::Ready
                }
                Err(e) => Fetched::Failed(format!("it could not be saved in {} ({e})", updates_dir(app).display())),
            },
            Err(Trouble::Refused(r)) => Fetched::Refused(r),
            Err(Trouble::Failed(why)) => Fetched::Failed(why),
        },
    };
    say(app, &update::after_download(trigger, &version, &fetched));
    if fetched == Fetched::Ready {
        show_restart_item(app, &version);
        maybe_ask(app);
    }
}

/// The installer, read in full only while it stays under
/// update::MAX_INSTALLER_BYTES, then checked with the plugin's own verify().
/// (The plugin's download() reads any length into memory.)
async fn fetch(up: &Update) -> Result<Vec<u8>, Trouble> {
    let failed = |what: &str, e: &dyn std::fmt::Display| Trouble::Failed(format!("{what} ({e})"));
    // The plugin's check, which always runs first, sets this up too; a
    // client made without it would end the program. The same provider the
    // plugin installs (ring; rustls marks it deprecated for want of
    // post-quantum key exchange, and the plugin offers nothing else).
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    let client = reqwest::Client::builder()
        .user_agent(DOWNLOAD_AGENT)
        .timeout(DOWNLOAD_TIMEOUT)
        .build()
        .map_err(|e| failed("the download could not start", &e))?;
    let mut res = client
        .get(up.download_url.as_str())
        .header(reqwest::header::ACCEPT, "application/octet-stream")
        .send()
        .await
        .map_err(|e| failed("the installer could not be downloaded", &e))?;
    if !res.status().is_success() {
        return Err(Trouble::Failed(format!("Download request failed with status: {}", res.status())));
    }
    if update::too_large(res.content_length(), 0, 0) {
        return Err(Trouble::Refused(update::Refusal::TooLarge));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|e| failed("the installer's download broke off", &e))? {
        if update::too_large(None, bytes.len(), chunk.len()) {
            return Err(Trouble::Refused(update::Refusal::TooLarge));
        }
        bytes.extend_from_slice(&chunk);
    }
    up.verify(&bytes).map_err(|e| update::classify(&e))?;
    Ok(bytes)
}

fn updates_dir(app: &AppHandle) -> PathBuf {
    app.state::<Shell>().dirs.updates.clone()
}

fn save(app: &AppHandle, version: &Version, bytes: &[u8]) -> std::io::Result<PathBuf> {
    // Only the newest download is kept, and the one before it only until the new one is written.
    update::save_installer(&updates_dir(app), &update::installer_name(&app.package_info().name, version), bytes)
}

fn remove_downloads(app: &AppHandle) {
    let dir = updates_dir(app);
    if dir.exists() && std::fs::remove_dir_all(&dir).is_ok() {
        app.state::<Shell>().log("removed the installer an earlier update left in the updates folder");
    }
}

/// The ready update is dropped: no tray item, no file.
fn forget_ready(app: &AppHandle) {
    if let Ok(mut s) = app.state::<Updates>().state.lock() {
        s.ready = None;
    }
    hide_restart_item(app);
    remove_downloads(app);
}

fn show_restart_item(app: &AppHandle, version: &Version) {
    let u = app.state::<Updates>();
    let Ok(m) = u.menu.lock() else { return };
    let Some(m) = m.as_ref() else { return };
    let _ = m.restart.set_text(update::restart_item(version));
    if !u.restart_shown.swap(true, Ordering::SeqCst) {
        if let Err(e) = m.menu.insert(&m.restart, m.restart_at) {
            app.state::<Shell>().log(&format!("the tray item to restart to update could not be added: {e}"));
        }
    }
}

fn hide_restart_item(app: &AppHandle) {
    let u = app.state::<Updates>();
    if u.restart_shown.swap(false, Ordering::SeqCst) {
        if let Ok(m) = u.menu.lock() {
            if let Some(m) = m.as_ref() {
                let _ = m.menu.remove(&m.restart);
            }
        }
    }
}

/// Ask "Restart to update now?" if update::ask_when says so.
fn maybe_ask(app: &AppHandle) {
    let shell = app.state::<Shell>();
    let u = app.state::<Updates>();
    let version = {
        let Ok(mut s) = u.state.lock() else { return };
        let Some(version) = s.ready.as_ref().map(|r| r.version.clone()) else { return };
        match update::ask_when(&version, &s.asked, u.started_hidden, u.window_shown.load(Ordering::SeqCst)) {
            Ask::NotAgain => return,
            Ask::WhenTheWindowShows => {
                if !std::mem::replace(&mut s.said_waiting, true) {
                    shell.log(&format!("update {version}: the question waits until the window is first shown (started in the tray only)"));
                }
                return;
            }
            Ask::Now => {
                s.asked.push(version.clone());
                version
            }
        }
    };
    let app = app.clone();
    let _ = thread::Builder::new().name("update-question".into()).spawn(move || {
        let shell = app.state::<Shell>();
        if shell.quitting() {
            return;
        }
        let (restart, answer) = ask::restart_to_update(&app, &update::question(&version));
        shell.log(&format!("the update question was answered: {answer}"));
        if restart {
            restart_to_update(&app, "the update question");
        } else {
            shell.log(&format!("update {version} waits: the tray menu has \u{201c}{}\u{201d}", update::restart_item(&version)));
        }
    });
}

/// "Restart now", or the tray's "Restart to update to <v>". Safe to call on
/// the main thread (the work moves off it).
pub fn restart_to_update(app: &AppHandle, why: &'static str) {
    let app = app.clone();
    let _ = thread::Builder::new().name("update-restart".into()).spawn(move || {
        let Some(u) = app.try_state::<Updates>() else { return };
        let shell = app.state::<Shell>();
        if shell.quitting() || shell.asking_to_quit.load(Ordering::SeqCst) || u.restarting.swap(true, Ordering::SeqCst) {
            return;
        }
        match restart(&app, why) {
            Ok(Some(())) => {} // the app is ending
            Ok(None) => {
                u.restarting.store(false, Ordering::SeqCst);
            }
            Err(e) => {
                shell.log(&format!("restart to update: {e}"));
                notify(&app, &format!("Couldn't update Job Hound: {e}."));
                u.restarting.store(false, Ordering::SeqCst);
            }
        }
    });
}

/// Ok(Some) when the installer runs and the app is ending, Ok(None) when
/// the user kept a task running, Err(why) when the update could not go
/// ahead (the app then keeps running as it was).
fn restart(app: &AppHandle, why: &str) -> Result<Option<()>, String> {
    let shell = app.state::<Shell>();
    let u = app.state::<Updates>();
    let (version, up, file) = {
        let s = u.state.lock().map_err(|_| "the update's state is not readable".to_string())?;
        let r = s.ready.as_ref().ok_or("no update is ready")?;
        (r.version.clone(), r.update.clone(), r.file.clone())
    };
    // A task running in this app's own server, or counts it did not give:
    // a question first.
    let owned_port = shell.server.lock().ok().and_then(|g| g.as_ref().map(|p| p.port));
    if let Some(port) = owned_port {
        let asked = match ask::before_quit(&supervisor::ask_tasks(&shell, port)) {
            Before::Go => None,
            Before::Busy { running, waiting } => {
                shell.log(&format!("asked to restart to update ({why}) with {running} task(s) running and {waiting} waiting"));
                let (go, answer) = ask::quit_anyway(app);
                shell.log(&format!("the quit question was answered: {answer}"));
                Some(go)
            }
            Before::Unknown => {
                shell.log(&format!("asked to restart to update ({why}); the server did not say how many tasks are running, so the task counts are unknown"));
                let (go, answer) = ask::restart_unknown(app);
                shell.log(&format!("the restart question was answered: {answer}"));
                Some(go)
            }
        };
        if asked == Some(false) {
            shell.log(&format!("restart to update cancelled for now; the tray menu keeps \u{201c}{}\u{201d}", update::restart_item(&version)));
            return Ok(None);
        }
    }
    // The file again, as it is on disk now. Gone or unreadable: the update is
    // not ready any more, and a check (as if asked for, so it downloads
    // whatever the setting) fetches it again.
    let bytes = match std::fs::read(&file) {
        Ok(bytes) => bytes,
        Err(e) => {
            forget_ready(app);
            let _ = u.tx.lock().map(|tx| tx.send(Msg::Check(Trigger::Manual)));
            return Err(format!("the downloaded installer of {version} could not be read ({e}); it is being downloaded again"));
        }
    };
    let refused = match up.verify(&bytes).map_err(|e| update::classify(&e)) {
        Err(Trouble::Refused(r)) => Some(r.sentence()),
        Err(Trouble::Failed(f)) => Some(f),
        Ok(()) if !update::looks_like_installer(&bytes) => Some(update::Refusal::NotAnInstaller.sentence()),
        Ok(()) => None,
    };
    if let Some(r) = refused {
        forget_ready(app);
        return Err(format!("the downloaded installer of {version} was refused: {r}"));
    }
    drop(bytes);
    let running = app.package_info().version.clone();
    shell.log(&format!("restarting to update from {running} to {version} ({why})"));
    hand_over(app, &running, &version, &file, &up)
}

#[cfg(windows)]
fn hand_over(app: &AppHandle, running: &Version, version: &Version, file: &std::path::Path, _up: &Update) -> Result<Option<()>, String> {
    let shell = app.state::<Shell>();
    let exe = std::env::current_exe().map(crate::server::plain).map_err(|e| format!("this program's own path is unknown ({e})"))?;
    let system = system_dir().map_err(|e| format!("Windows' system folder is unknown ({e})"))?;
    let line = update::watcher_line(&system, file, &exe, update::relaunch_args(windows::has_main(app)))?;
    match supervisor::stop_for_update(app) {
        Ok(done) => shell.log(&done),
        Err(e) => {
            supervisor::resume(app);
            return Err(format!("the server's processes did not stop ({e})"));
        }
    }
    shell.update_settings(|s| s.update_started = Some((running.to_string(), version.to_string())));
    windows::save_state_now(app);
    match launch(&system, &line) {
        Ok(pid) => {
            shell.log(&format!(
                "the installer of {version} is starting (cmd.exe, pid {pid}); the new version starts by itself when it is done, and this one starts again if it fails"
            ));
            app.exit(0);
            Ok(Some(()))
        }
        Err(e) => {
            shell.update_settings(|s| s.update_started = None);
            supervisor::resume(app);
            Err(format!("the installer could not be started ({e})"))
        }
    }
}

/// Windows' system folder, from Windows itself (GetSystemDirectoryW), not
/// from a variable such as SystemRoot that anything this program was started
/// by could have set.
#[cfg(windows)]
fn system_dir() -> std::io::Result<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
    let mut buf = vec![0u16; 260];
    loop {
        // SAFETY: the buffer is as long as the length passed with it.
        let n = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
        if n == 0 {
            return Err(std::io::Error::last_os_error());
        }
        if n < buf.len() {
            buf.truncate(n);
            return Ok(PathBuf::from(std::ffi::OsString::from_wide(&buf)));
        }
        // Too small: n is the length needed, its ending zero included.
        buf.resize(n, 0);
    }
}

/// cmd.exe from the system folder (never one found first beside this
/// program), with no window, outside the app's job if the system allows it,
/// working in the system folder (no folder anyone else writes to, and none
/// of the install's), with this program's environment and
/// NoDefaultCurrentDirectoryInExePath, so cmd.exe never looks in its working
/// folder for a program (every program in the line is a full path anyway).
#[cfg(windows)]
fn launch(system: &std::path::Path, line: &str) -> std::io::Result<u32> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
    let command = |flags: u32| {
        let mut c = Command::new(system.join("cmd.exe"));
        c.raw_arg(line)
            .current_dir(system)
            .env("NoDefaultCurrentDirectoryInExePath", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(flags);
        c
    };
    // A job the shell was started in may not allow leaving it.
    match command(CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB).spawn() {
        Ok(child) => Ok(child.id()),
        Err(_) => command(CREATE_NO_WINDOW).spawn().map(|child| child.id()),
    }
}

/// macOS and Linux (not built yet): the plugin replaces the app in place,
/// then the app starts again.
#[cfg(not(windows))]
fn hand_over(app: &AppHandle, running: &Version, version: &Version, file: &std::path::Path, up: &Update) -> Result<Option<()>, String> {
    let shell = app.state::<Shell>();
    let bytes = std::fs::read(file).map_err(|e| format!("the downloaded update could not be read ({e})"))?;
    match supervisor::stop_for_update(app) {
        Ok(done) => shell.log(&done),
        Err(e) => {
            supervisor::resume(app);
            return Err(format!("the server's processes did not stop ({e})"));
        }
    }
    shell.update_settings(|s| s.update_started = Some((running.to_string(), version.to_string())));
    if let Err(e) = up.install(&bytes) {
        shell.update_settings(|s| s.update_started = None);
        supervisor::resume(app);
        return Err(format!("the update could not be installed ({e})"));
    }
    windows::save_state_now(app);
    app.restart();
}
