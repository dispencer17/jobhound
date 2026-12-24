//! The one program the shell starts: the staged Node running the staged
//! server, with a fixed argument list.
//!
//!   <server dir>/node(.exe) <server dir>/apps/server/src/index.mjs
//!
//! Environment: the user's, without NODE_OPTIONS, NODE_PATH and
//! JOB_HOUND_WEB_ROOT (so the server runs exactly the shipped code; see
//! REMOVED_ENV), plus JOB_HOUND_PORT (the port the shell chose) and
//! JOB_HOUND_EXIT_WITH_PARENT=1. JOB_HOUND_DATA_DIR passes through on
//! purpose (it says where the data lives). Working folder: the server folder. Its
//! stdin is a pipe the shell keeps open and never writes to; when the shell
//! closes it (or dies), the server runs its own clean shutdown. Its output
//! goes, line by line, to server.log and to a short in-memory tail the
//! problem page shows. No console window. On Windows it is put in a Job
//! Object that ends it, and everything it started, when the shell ends in
//! any way, including being killed.

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::logfile::RollingLog;

/// How long a clean stop may take before the server is ended.
pub const STOP_GRACE: Duration = Duration::from_secs(8);
/// How many of the server's last lines the problem page shows.
pub const TAIL_LINES: usize = 40;

pub type Tail = Arc<Mutex<VecDeque<String>>>;

pub fn node_path(dir: &Path) -> PathBuf {
    dir.join(if cfg!(windows) { "node.exe" } else { "node" })
}

pub fn entry_path(dir: &Path) -> PathBuf {
    dir.join("apps").join("server").join("src").join("index.mjs")
}

/// `\\?\C:\...` (what Windows path APIs may hand back) → `C:\...`, which Node
/// and its module resolver treat like any other path.
pub fn plain(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy();
    match s.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC\\") => PathBuf::from(rest),
        _ => p,
    }
}

/// A sentence for the problem page when the server folder is incomplete.
pub fn check_folder(dir: &Path) -> Result<(), String> {
    let node = node_path(dir);
    if !node.is_file() {
        return Err(format!(
            "Job Hound's own copy of Node is missing ({}). Installing Job Hound again should put it back.",
            node.display()
        ));
    }
    let entry = entry_path(dir);
    if !entry.is_file() {
        return Err(format!(
            "Job Hound's server files are missing ({}). Installing Job Hound again should put them back.",
            entry.display()
        ));
    }
    Ok(())
}

pub struct ServerProcess {
    child: Child,
    stdin: Option<ChildStdin>,
    pub port: u16,
    pub pid: u32,
}

/// Variables of the user's environment that would change what the server
/// runs, so they never reach it: NODE_OPTIONS (Node flags, `--require` and
/// `--import` preloads, `--inspect`), NODE_PATH (extra module folders) and
/// JOB_HOUND_WEB_ROOT (another folder served as the app). A developer of
/// Job Hound may well have them set for `npm start`.
pub const REMOVED_ENV: &[&str] = &["NODE_OPTIONS", "NODE_PATH", "JOB_HOUND_WEB_ROOT"];

/// The command line and environment, without the pipes and window flags.
pub fn command(dir: &Path, port: u16) -> Command {
    let mut cmd = Command::new(node_path(dir));
    cmd.arg(entry_path(dir)).current_dir(dir);
    for name in REMOVED_ENV {
        cmd.env_remove(name);
    }
    cmd.env("JOB_HOUND_PORT", port.to_string()).env("JOB_HOUND_EXIT_WITH_PARENT", "1");
    cmd
}

impl ServerProcess {
    pub fn start(dir: &Path, port: u16, log: Arc<RollingLog>, tail: Tail) -> Result<ServerProcess, String> {
        check_folder(dir)?;
        let node = node_path(dir);
        let mut cmd = command(dir, port);
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = cmd.spawn().map_err(|e| format!("Job Hound could not start its server ({}): {e}.", node.display()))?;
        let pid = child.id();
        #[cfg(windows)]
        if let Err(e) = job::adopt(&child) {
            log.line(&format!("[shell] the server could not be tied to the shell (job object): {e}"));
        }
        log.line(&format!("[shell] ---- server started: pid {pid}, port {port} ----"));
        if let Some(out) = child.stdout.take() {
            pipe_lines(out, "", log.clone(), tail.clone());
        }
        if let Some(err) = child.stderr.take() {
            pipe_lines(err, "[stderr] ", log, tail);
        }
        let stdin = child.stdin.take();
        Ok(ServerProcess { child, stdin, port, pid })
    }

    /// The exit status once it has ended by itself.
    pub fn exited(&mut self) -> Option<ExitStatus> {
        self.child.try_wait().ok().flatten()
    }

    /// Close its stdin (it shuts itself down cleanly), wait up to `grace`,
    /// then end it. → a sentence for the log.
    pub fn stop(mut self, grace: Duration) -> String {
        let t = Instant::now();
        drop(self.stdin.take());
        loop {
            match self.child.try_wait() {
                Ok(Some(status)) => {
                    return format!("the server stopped by itself in {} ms ({})", t.elapsed().as_millis(), describe(status));
                }
                Ok(None) if t.elapsed() < grace => thread::sleep(Duration::from_millis(25)),
                _ => {
                    let _ = self.child.kill();
                    let _ = self.child.wait();
                    return format!("the server did not stop within {} s and was ended", grace.as_secs());
                }
            }
        }
    }

    /// End it now (it did not answer in time).
    pub fn kill(mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Before an update's installer replaces the server's files: end whatever
/// the server started that outlived it (a helper still running), and wait
/// until nothing of it runs. → Ok(a sentence for the log) when nothing of it
/// runs any more, Err(why) when something still does. The shell's own
/// process is not in the job, so it is not touched.
pub fn end_leftovers(wait: Duration) -> Result<String, String> {
    #[cfg(windows)]
    {
        job::end_leftovers(wait)
    }
    #[cfg(not(windows))]
    {
        // Off Windows the helpers end with the server (exit-with-parent).
        let _ = wait;
        Ok("nothing of the server is left running".to_string())
    }
}

pub fn describe(status: ExitStatus) -> String {
    match status.code() {
        Some(code) => format!("exit code {code}"),
        None => status.to_string(),
    }
}

/// Each line of `from` → server.log (with `prefix`) and the tail.
fn pipe_lines(from: impl Read + Send + 'static, prefix: &'static str, log: Arc<RollingLog>, tail: Tail) {
    let _ = thread::Builder::new().name("server-output".into()).spawn(move || {
        let mut reader = BufReader::new(from);
        let mut buf = Vec::new();
        loop {
            buf.clear();
            match reader.read_until(b'\n', &mut buf) {
                Ok(0) | Err(_) => return,
                Ok(_) => {
                    let line = String::from_utf8_lossy(&buf);
                    let line = line.trim_end_matches(['\r', '\n']);
                    log.line(&format!("{prefix}{line}"));
                    if let Ok(mut t) = tail.lock() {
                        if t.len() == TAIL_LINES {
                            t.pop_front();
                        }
                        t.push_back(format!("{prefix}{line}"));
                    }
                }
            }
        }
    });
}

#[cfg(windows)]
mod job {
    use std::os::windows::io::AsRawHandle;
    use std::sync::OnceLock;

    // One job for the shell's whole life. Its handle is closed only when the
    // shell process ends (however it ends); kill-on-close then ends every
    // process in it: Node, and everything Node started (they inherit it).
    static JOB: OnceLock<Result<win32job::Job, String>> = OnceLock::new();

    pub fn adopt(child: &std::process::Child) -> Result<(), String> {
        let job = JOB.get_or_init(|| {
            let mut info = win32job::ExtendedLimitInfo::new();
            info.limit_kill_on_job_close();
            win32job::Job::create_with_limit_info(&mut info).map_err(|e| e.to_string())
        });
        match job {
            Ok(job) => job.assign_process(child.as_raw_handle() as isize).map_err(|e| e.to_string()),
            Err(e) => Err(e.clone()),
        }
    }

    /// The processes still in the job: none once the server and everything
    /// it started have ended.
    fn left(job: &win32job::Job) -> Result<Vec<usize>, String> {
        job.query_process_id_list().map_err(|e| e.to_string())
    }

    pub fn end_leftovers(wait: std::time::Duration) -> Result<String, String> {
        let Some(Ok(job)) = JOB.get() else { return Ok("no server was started here, so nothing of it is running".into()) };
        let t = std::time::Instant::now();
        let found = match left(job) {
            Ok(pids) => pids.len(),
            Err(e) => return Err(format!("could not ask which of the server's processes still run ({e})")),
        };
        if found > 0 {
            // Ends every process in the job; the job stays usable.
            unsafe { windows_sys::Win32::System::JobObjects::TerminateJobObject(job.handle() as _, 1) };
        }
        loop {
            match left(job) {
                Ok(pids) if pids.is_empty() => {
                    return Ok(if found == 0 {
                        "nothing of the server is left running".into()
                    } else {
                        format!("ended {found} process(es) the server had left running, in {} ms", t.elapsed().as_millis())
                    });
                }
                Ok(pids) if t.elapsed() >= wait => {
                    return Err(format!("{} of the server's processes still run after {} s", pids.len(), wait.as_secs()));
                }
                Ok(_) => std::thread::sleep(std::time::Duration::from_millis(50)),
                Err(e) => return Err(format!("could not ask which of the server's processes still run ({e})")),
            }
        }
    }
}

// Off Windows there is no Job Object. The server's exit-with-parent (its
// stdin ends when the shell dies, even when killed) is what stops it there;
// on Linux PR_SET_PDEATHSIG could back it up later, but it fires when the
// spawning *thread* ends, so it needs a dedicated thread first.

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_paths() {
        assert_eq!(plain(PathBuf::from(r"\\?\C:\Program Files\Job Hound")), PathBuf::from(r"C:\Program Files\Job Hound"));
        assert_eq!(plain(PathBuf::from(r"\\?\UNC\server\share")), PathBuf::from(r"\\?\UNC\server\share"));
        assert_eq!(plain(PathBuf::from("/opt/job-hound")), PathBuf::from("/opt/job-hound"));
    }

    #[test]
    fn the_server_runs_exactly_the_shipped_code_whatever_the_users_environment_says() {
        let dir = Path::new("C:/Job Hound/server");
        let cmd = command(dir, 18787);
        assert_eq!(cmd.get_program(), node_path(dir).as_os_str());
        assert_eq!(cmd.get_args().collect::<Vec<_>>(), [entry_path(dir).as_os_str()]);
        let envs: Vec<(String, Option<String>)> = cmd
            .get_envs()
            .map(|(k, v)| (k.to_string_lossy().into_owned(), v.map(|v| v.to_string_lossy().into_owned())))
            .collect();
        let set = |name: &str| envs.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.clone());
        assert_eq!(set("JOB_HOUND_PORT"), Some(Some("18787".into())));
        assert_eq!(set("JOB_HOUND_EXIT_WITH_PARENT"), Some(Some("1".into())));
        // Removed: Node flags and preloads, module folders, another web app.
        for gone in ["NODE_OPTIONS", "NODE_PATH", "JOB_HOUND_WEB_ROOT"] {
            assert_eq!(set(gone), Some(None), "{gone} is not removed");
        }
        // Passed through untouched, by design: where the data lives. The
        // shell works the same folder out from these (datadir.rs), so none
        // of them may differ between the two.
        for kept in ["JOB_HOUND_DATA_DIR", "APPDATA", "USERPROFILE", "HOME", "XDG_DATA_HOME"] {
            assert_eq!(set(kept), None, "{kept} is changed for the server");
        }
        assert!(!REMOVED_ENV.iter().any(|r| ["JOB_HOUND_DATA_DIR", "APPDATA", "USERPROFILE", "HOME", "XDG_DATA_HOME"].contains(r)));
        // It runs in its own folder: a relative JOB_HOUND_DATA_DIR is relative to that.
        assert_eq!(cmd.get_current_dir(), Some(dir));
    }

    #[test]
    fn a_missing_node_or_server_is_a_sentence() {
        let dir = std::env::temp_dir().join(format!("jh-desktop-folder-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let e = check_folder(&dir).unwrap_err();
        assert!(e.contains("copy of Node is missing"), "{e}");
        std::fs::write(node_path(&dir), b"").unwrap();
        let e = check_folder(&dir).unwrap_err();
        assert!(e.contains("server files are missing"), "{e}");
        std::fs::create_dir_all(entry_path(&dir).parent().unwrap()).unwrap();
        std::fs::write(entry_path(&dir), b"").unwrap();
        assert_eq!(check_folder(&dir), Ok(()));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
