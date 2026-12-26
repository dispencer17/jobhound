//! The shell's state, shared by the supervisor thread, the windows, the tray
//! and the commands, and the folders it uses.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use tauri::{AppHandle, Manager, Runtime, Url};
use tauri_plugin_notification::NotificationExt;

use crate::connect::{Address, Code, Refused, Trouble};
use crate::localkey::{self, LocalKey};
use crate::logfile::RollingLog;
use crate::nav::{self, Limit};
use crate::port;
use crate::runfile::{self, NotMade, RunFile};
use crate::server::{ServerProcess, Tail};
use crate::settings::{Local, Mode, Settings};
use crate::switch::Press;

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
    /// desktop.json names another computer: no server here (remote.rs).
    Remote(Remote),
}

/// How it stands with the other computer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Remote {
    /// Not known yet: being asked, or not asked because no window is wanted.
    Looking,
    /// It cannot be opened; asked again every few seconds.
    Away(Trouble),
    /// The main window is on it.
    Open,
    /// `connect` holds no address that can be used: the connect page.
    NoAddress,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Problem {
    pub message: String,
    pub lines: Vec<String>,
    /// It is not known whose Job Hound this program opens (desktop.json
    /// cannot be read): the page offers this computer's own list.
    pub own: bool,
}

pub enum Msg {
    /// "Try again" on the problem page or the unreachable page.
    Retry,
    /// The user asked for the window while it shows another computer.
    Show,
    /// The user chose which Job Hound this program opens (switch.rs).
    Switch(Switch),
}

pub struct Switch {
    pub to: To,
    /// Ok once it is done, or a sentence for the user when nothing changed.
    pub reply: Sender<Result<(), String>>,
}

pub enum To {
    /// Another computer that has just answered, and the code for its
    /// pairing page. Made only when `press` was not stopped meanwhile.
    Computer { address: Address, code: Option<Code>, press: Arc<Press> },
    /// This computer's own server and list.
    ThisOne,
}

/// The page from another computer in the main window: whether it came.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Load {
    Loading(Instant),
    Loaded,
    /// The web view shows an error page of its own instead.
    Failed,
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
    /// The main window made last for another computer's page (numbered by
    /// `remote_windows`), and how its page is doing; None when the main
    /// window is this computer's own.
    pub remote_main: Mutex<Option<(u32, Load)>>,
    pub remote_windows: AtomicU32,
    /// How many times the other computer has been asked, for the page that
    /// says it cannot be reached.
    pub looks: AtomicU64,
    /// Which page each shell window was made with, by its label.
    pub shell_pages: Mutex<HashMap<String, &'static str>>,
    /// Whether the user is just changing which Job Hound is opened.
    pub switching: AtomicBool,
    /// The last press of Connect, so that Cancel can stop it.
    pub press: Mutex<Option<Arc<Press>>>,
    /// The server this shell started last ended at once because another one
    /// already runs on this app's data folder (runfile::EXIT_ALREADY_RUNNING).
    pub another_runs: AtomicBool,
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

    /// Which computer's Job Hound this program opens: None for this one's
    /// own, else the address desktop.json has (or why it is none).
    pub fn other_computer(&self) -> Option<Result<Address, Refused>> {
        let s = self.settings.lock().ok()?;
        s.connect().map(Address::from_setting)
    }

    pub fn connected(&self) -> bool {
        self.settings.lock().map(|s| s.connect().is_some()).unwrap_or(true)
    }

    pub fn mode(&self) -> Mode {
        self.settings.lock().map(|s| s.mode()).unwrap_or(Mode::Other)
    }

    /// Given only when this computer uses its own server: see settings::Local.
    pub fn local(&self) -> Option<Local> {
        self.settings.lock().ok()?.local()
    }

    /// Read desktop.json again.
    pub fn read_settings_again(&self) {
        let fresh = Settings::load(&self.settings_path);
        if let Ok(mut s) = self.settings.lock() {
            *s = fresh;
        }
    }

    /// Set (or, with None, remove) `connect`, on disk first of all: Err when
    /// it could not be saved, and then nothing has changed.
    pub fn save_connect(&self, connect: Option<serde_json::Value>) -> Result<(), String> {
        let Ok(mut s) = self.settings.lock() else { return Err("the settings are not readable".into()) };
        *s = s.choosing(&self.settings_path, connect).map_err(|e| e.to_string())?;
        Ok(())
    }

    /// The port this computer's own server has, or would have.
    pub fn own_port(&self) -> u16 {
        match self.phase() {
            Phase::Running { port, .. } => port,
            _ => port::preferred(port::env_port(std::env::var("JOB_HOUND_PORT").ok().as_deref()), self.settings.lock().ok().and_then(|s| s.port)),
        }
    }

    pub fn remote_main(&self) -> Option<(u32, Load)> {
        self.remote_main.lock().ok().and_then(|m| *m)
    }

    pub fn set_remote_main(&self, main: Option<(u32, Load)>) {
        if let Ok(mut m) = self.remote_main.lock() {
            *m = main;
        }
    }

    /// The page in remote window `n` came, or did not. A word from an older
    /// window counts for nothing.
    pub fn note_load(&self, n: u32, load: Load) {
        if let Ok(mut m) = self.remote_main.lock() {
            if m.is_some_and(|(now, _)| now == n) {
                *m = Some((n, load));
            }
        }
    }

    /// The last lines the server printed (for the problem page).
    pub fn tail_lines(&self) -> Vec<String> {
        self.tail.lock().map(|t| t.iter().cloned().collect()).unwrap_or_default()
    }

    /// This app's data folder; None when it is not known, and while this
    /// program opens another computer's Job Hound: nothing reads it then.
    pub fn data(&self) -> Option<&Path> {
        self.local()?;
        self.dirs.data.as_deref()
    }

    /// This app's data folder's run.json, read now.
    pub fn run_file(&self) -> Option<RunFile> {
        self.data().and_then(RunFile::read)
    }

    /// A one-time address that lets a window or a browser in to this app's
    /// own server on `port` and opens `to` there, made now from run.json as
    /// it is now. Never logged.
    pub fn open_address(&self, port: u16, to: Option<&str>) -> Result<Url, NotMade> {
        if self.data().is_none() {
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
        let data = self.data().ok_or(NotMade::NoDataFolder)?;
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
