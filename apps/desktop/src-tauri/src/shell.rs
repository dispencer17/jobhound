//! The shell's state, shared by the supervisor thread, the windows, the tray
//! and the commands, and the folders it uses.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Manager, Runtime, Url};
use tauri_plugin_notification::NotificationExt;

use crate::localkey::{self, LocalKey};
use crate::logfile::RollingLog;
use crate::nav::{self, Limit};
use crate::runfile::{self, NotMade, RunFile};
use crate::server::{ServerProcess, Tail};
use crate::settings::Settings;

/// Where things are. Each folder can be moved by a variable (see main.rs) so
/// tests never touch the real settings, logs, web view profile or Downloads.
#[derive(Debug, Clone)]
pub struct Dirs {
    pub config: PathBuf,
    pub logs: PathBuf,
    /// The staged server folder, or why there is none.
    pub server: Result<PathBuf, String>,
    /// The web view's profile; None is Tauri's default (local app data).
    pub webview: Option<PathBuf>,
    /// Where downloads go; None is the web view's default (Downloads).
    pub downloads: Option<PathBuf>,
    /// Where a downloaded update waits for the restart (update::updates_dir).
    pub updates: PathBuf,
    /// The data folder the server this shell starts uses (datadir.rs), where
    /// its run.json and local-key.json are; None when it cannot be worked
    /// out (then no server can prove it is this app's, and the shell
    /// attaches to none).
    pub data: Option<PathBuf>,
}

/// A variable naming a folder: its trimmed value, when not empty.
pub fn env_dir(name: &str) -> Option<PathBuf> {
    std::env::var_os(name).map(PathBuf::from).filter(|p| !p.as_os_str().to_string_lossy().trim().is_empty())
}

impl Dirs {
    pub fn resolve<R: Runtime>(app: &AppHandle<R>) -> Result<Dirs, String> {
        let config_override = env_dir("JOB_HOUND_DESKTOP_CONFIG_DIR");
        let config = match &config_override {
            Some(dir) => dir.clone(),
            None => app.path().app_config_dir().map_err(|e| format!("no config folder: {e}"))?,
        };
        let logs = match env_dir("JOB_HOUND_DESKTOP_LOG_DIR") {
            Some(dir) => dir,
            None => app.path().app_log_dir().map_err(|e| format!("no log folder: {e}"))?,
        };
        let server = match env_dir("JOB_HOUND_DESKTOP_SERVER_DIR") {
            Some(dir) => Ok(dir),
            None => app
                .path()
                .resource_dir()
                .map(|res| crate::server::plain(res).join("server"))
                .map_err(|e| format!("Job Hound could not find its own files ({e}). Installing it again should fix this.")),
        };
        // The server runs in its server folder (server.rs): a relative
        // JOB_HOUND_DATA_DIR is relative to that.
        let data = server
            .as_ref()
            .ok()
            .cloned()
            .or_else(|| std::env::current_dir().ok())
            .and_then(|cwd| crate::datadir::for_server(&cwd));
        let local = app.path().app_local_data_dir().map_err(|e| format!("no local data folder: {e}"))?;
        Ok(Dirs {
            data,
            updates: crate::update::updates_dir(config_override.as_deref(), &local),
            // A test that moves the config folder also gets its own web view
            // profile, so it never shares the real one's storage.
            webview: config_override.map(|c| c.join("webview")),
            config,
            logs,
            server,
            downloads: env_dir("JOB_HOUND_DESKTOP_DOWNLOAD_DIR"),
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Phase {
    Starting,
    Running { port: u16, owned: bool },
    Restarting,
    Problem(Problem),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Problem {
    pub message: String,
    pub lines: Vec<String>,
}

pub enum Msg {
    Retry,
}

pub struct Shell {
    pub dirs: Dirs,
    pub desktop_log: RollingLog,
    pub server_log: Arc<RollingLog>,
    pub tail: Tail,
    pub settings_path: PathBuf,
    pub settings: Mutex<Settings>,
    /// The server this shell started, while it runs.
    pub server: Mutex<Option<ServerProcess>>,
    pub phase: Mutex<Phase>,
    /// Whether the user wants to see a window (false after --hidden, or after
    /// closing the starting window, until they open it from the tray).
    pub want_window: AtomicBool,
    pub quitting: AtomicBool,
    pub asking_to_quit: AtomicBool,
    pub to_supervisor: Mutex<Sender<Msg>>,
    /// Serialises window changes. Never taken on the main thread (window
    /// changes made off the main thread wait for it).
    pub ui: Mutex<()>,
    pub shell_windows: AtomicU32,
    /// The server address the main window may show. Set before the window
    /// is sent to a server, so a server started again on another port is
    /// followed rather than taken for another site.
    pub main_server: Mutex<Option<Url>>,
    /// How often the page may open the default browser, and save downloads.
    pub browser_limit: Mutex<Limit>,
    pub download_limit: Mutex<Limit>,
    /// How often the window's "Try again" (the bare /open) gets a fresh
    /// one-time link: a page must not be able to make the shell mint them
    /// in a loop.
    pub ticket_limit: Mutex<Limit>,
    /// When the main window was last sent through a one-time link (seconds
    /// since 1970): the pass that link gave it lasts 30 days.
    pub let_in_at: Mutex<Option<u64>>,
}

impl Shell {
    pub fn log(&self, line: &str) {
        self.desktop_log.line(line);
    }

    pub fn phase(&self) -> Phase {
        self.phase.lock().map(|p| p.clone()).unwrap_or(Phase::Starting)
    }

    pub fn set_phase(&self, phase: Phase) {
        if let Ok(mut p) = self.phase.lock() {
            *p = phase;
        }
    }

    pub fn quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }

    /// Change the settings and write them; a failed write is logged.
    pub fn update_settings(&self, change: impl FnOnce(&mut Settings)) {
        let Ok(mut s) = self.settings.lock() else { return };
        change(&mut s);
        if let Err(e) = s.save(&self.settings_path) {
            self.log(&format!("could not save {}: {e}", self.settings_path.display()));
        }
    }

    pub fn server_log_path(&self) -> &Path {
        self.server_log.path()
    }

    /// The last lines the server printed (for the problem page).
    pub fn tail_lines(&self) -> Vec<String> {
        self.tail.lock().map(|t| t.iter().cloned().collect()).unwrap_or_default()
    }

    /// This app's data folder's run.json, read now.
    pub fn run_file(&self) -> Option<RunFile> {
        self.dirs.data.as_deref().and_then(RunFile::read)
    }

    /// A one-time address that lets a window or a browser in to this app's
    /// own server on `port` and opens `to` there, made now from run.json as
    /// it is now. Never logged.
    pub fn open_address(&self, port: u16, to: Option<&str>) -> Result<Url, NotMade> {
        if self.dirs.data.is_none() {
            return Err(NotMade::NoDataFolder);
        }
        let now_ms = runfile::now().and_then(|d| u64::try_from(d.as_millis()).ok());
        let address = runfile::ticket_address(self.run_file().as_ref(), port, now_ms, to)?;
        Url::parse(&address).map_err(|_| NotMade::NoAddress)
    }

    /// The `X-Job-Hound-Local` value for this app's own server on `port`,
    /// made now from local-key.json and run.json as they are now. Never
    /// logged.
    pub fn local_header(&self, port: u16) -> Result<String, NotMade> {
        let data = self.dirs.data.as_deref().ok_or(NotMade::NoDataFolder)?;
        localkey::header_for(LocalKey::read(data).as_ref(), RunFile::read(data).as_ref(), port, runfile::now().map(|d| d.as_secs()))
    }

    pub fn main_server(&self) -> Option<Url> {
        self.main_server.lock().ok().and_then(|u| u.clone())
    }

    pub fn set_main_server(&self, url: &Url) {
        if let Ok(mut u) = self.main_server.lock() {
            *u = Some(url.clone());
        }
    }

    /// The main window is being sent through a one-time link made now.
    pub fn note_let_in(&self) {
        if let Ok(mut at) = self.let_in_at.lock() {
            *at = runfile::now().map(|d| d.as_secs());
        }
    }

    /// Whether the main window's pass is old enough to renew.
    pub fn let_in_due(&self) -> bool {
        let at = self.let_in_at.lock().ok().and_then(|a| *a);
        nav::pass_due_for_renewal(at, runfile::now().map(|d| d.as_secs()))
    }
}

/// A notice on screen, and the same words in desktop.log.
pub fn notify<R: Runtime>(app: &AppHandle<R>, body: &str) {
    notify_as(app, body, body);
}

/// A notice whose words hold something the log should not keep (a file's
/// name and folder): `logged` is what desktop.log gets instead.
pub fn notify_as<R: Runtime>(app: &AppHandle<R>, body: &str, logged: &str) {
    let shell = app.state::<Shell>();
    shell.log(&format!("notification: {logged}"));
    if let Err(e) = app.notification().builder().title("Job Hound").body(body).show() {
        shell.log(&format!("the notification could not be shown: {e}"));
    }
}
