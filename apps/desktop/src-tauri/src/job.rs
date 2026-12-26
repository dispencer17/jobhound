//! What this computer's own server started, kept together on Windows.
//!
//! The server is put in a Job Object, and everything it starts lands in the
//! same one. While the shell runs the job is kill-on-close: however the
//! shell ends, even killed, Node and all it started end with it.
//!
//! That must not be the last word. Signing in to an AI program opens the
//! user's own browser, and when none was running, the whole browser is a
//! descendant of the server's and in the job. So once the server has ended
//! (on quit, before another computer is opened, before an update),
//! end_leftovers():
//!
//! 1. ends what runs from Job Hound's own server folder: a helper that
//!    outlived the server, whose files an installer must be able to replace;
//! 2. when the server did not end cleanly, ends the rest too (the AI
//!    programs of a task nobody waits for any more), but never a browser:
//!    a program in the folder of one registered with Windows, or a program
//!    with a window on the screen. After a clean end the server has stopped
//!    its tasks itself, and what is still there is the user's;
//! 3. lifts kill-on-close and lets go of the job. What is left belongs to
//!    the user from then on, and the next server gets a job of its own.
//!
//! The shell's own process is in no job of its making.

use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{HWND, LPARAM};
use windows_sys::Win32::System::JobObjects::IsProcessInJob;
use windows_sys::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, TerminateProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{EnumWindows, GetWindowThreadProcessId, IsWindowVisible};

/// The job there is now; None before the first server and after
/// end_leftovers has let go of it.
static NOW: Mutex<Option<Kept>> = Mutex::new(None);

struct Kept {
    job: win32job::Job,
    /// Job Hound's own server folder.
    folder: PathBuf,
    /// A server in it was ended, or stopped by itself with an error.
    badly: bool,
}

/// Put a server just started from `folder` in the job, made when there is none.
pub fn adopt(child: &Child, folder: &Path) -> Result<(), String> {
    adopt_into(&mut *NOW.lock().map_err(|_| "its lock is poisoned")?, child, folder)
}

/// The server did not end cleanly.
pub fn ended_badly() {
    if let Ok(mut now) = NOW.lock() {
        if let Some(kept) = now.as_mut() {
            kept.badly = true;
        }
    }
}

/// See above. → Ok(a sentence for the log), or Err(why) when something that
/// is to end still runs after `wait`: the job is then kept as it was, for
/// the next try. `for_good`: there is no next one, the shell is ending, so
/// kill-on-close is lifted even then.
pub fn end_leftovers(wait: Duration, for_good: bool) -> Result<String, String> {
    let mut now = NOW.lock().map_err(|_| "its lock is poisoned")?;
    let done = let_go(&mut now, wait, &registered_browsers());
    if done.is_err() && for_good {
        if let Some(kept) = now.take() {
            lift(&kept.job)?;
        }
    }
    done
}

fn adopt_into(now: &mut Option<Kept>, child: &Child, folder: &Path) -> Result<(), String> {
    if now.is_none() {
        let mut limits = win32job::ExtendedLimitInfo::new();
        limits.limit_kill_on_job_close();
        let job = win32job::Job::create_with_limit_info(&limits).map_err(|e| e.to_string())?;
        *now = Some(Kept { job, folder: real(folder), badly: false });
    }
    let kept = now.as_ref().ok_or("there is no job")?;
    kept.job.assign_process(child.as_raw_handle() as isize).map_err(|e| e.to_string())
}

fn let_go(now: &mut Option<Kept>, wait: Duration, browsers: &[PathBuf]) -> Result<String, String> {
    let Some(kept) = now.as_ref() else { return Ok("no server was started here, so nothing of it is running".into()) };
    let from = Instant::now();
    let mut ended: Vec<u32> = Vec::new();
    let left = loop {
        let running = running(&kept.job)?;
        let doomed: Vec<&Running> = running.iter().filter(|p| to_end(p, &running, &kept.folder, kept.badly, browsers)).collect();
        if doomed.is_empty() {
            break running.len();
        }
        if from.elapsed() >= wait {
            return Err(format!("{} of the server's processes still run after {} s", doomed.len(), wait.as_secs()));
        }
        for p in doomed {
            if let Some(handle) = &p.handle {
                // SAFETY: a handle this file opened, still open.
                unsafe { TerminateProcess(handle.as_raw_handle(), 1) };
            }
            if !ended.contains(&p.pid) {
                ended.push(p.pid);
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    lift(&kept.job)?;
    *now = None;
    let mut said = match ended.len() {
        0 => "nothing of the server is left running".to_string(),
        n => format!("ended {n} process(es) the server had left running, in {} ms", from.elapsed().as_millis()),
    };
    if left > 0 {
        said.push_str(&format!("; {left} that belong to the user (a browser opened to sign in, say) go on"));
    }
    Ok(said)
}

/// From now on closing the job ends nothing.
fn lift(job: &win32job::Job) -> Result<(), String> {
    job.set_extended_limit_info(&win32job::ExtendedLimitInfo::new())
        .map_err(|e| format!("what the server started could not be let go of ({e})"))
}

/// One process of the job, as far as the system tells.
struct Running {
    pid: u32,
    /// Open to look at and to end; None when the system refuses that.
    handle: Option<OwnedHandle>,
    program: Option<PathBuf>,
    /// It shows a window.
    window: bool,
}

/// Whether `p`, one of `all`, is to end (see the top of this file). One
/// whose program is not known is left: nothing says that it is Job Hound's.
fn to_end(p: &Running, all: &[Running], folder: &Path, badly: bool, browsers: &[PathBuf]) -> bool {
    let Some(program) = &p.program else { return false };
    if within(program, folder) {
        return true;
    }
    badly && !browsers.iter().any(|b| within(program, b)) && !all.iter().any(|o| o.window && o.program.as_ref() == Some(program))
}

/// Whether `program` is in `folder` or in one under it.
fn within(program: &Path, folder: &Path) -> bool {
    let parts = |p: &Path| p.components().map(|c| c.as_os_str().to_string_lossy().to_lowercase()).collect::<Vec<_>>();
    let (program, folder) = (parts(program), parts(folder));
    !folder.is_empty() && program.len() > folder.len() && program.starts_with(&folder)
}

/// The path without links and short names, as the system names a program.
fn real(path: &Path) -> PathBuf {
    crate::server::plain(std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf()))
}

/// The processes still in the job.
fn running(job: &win32job::Job) -> Result<Vec<Running>, String> {
    let pids = job.query_process_id_list().map_err(|e| format!("could not ask which of the server's processes still run ({e})"))?;
    let windows = if pids.is_empty() { Vec::new() } else { with_a_window() };
    let mut found = Vec::new();
    for pid in pids {
        let pid = pid as u32;
        let handle = open(pid);
        if let Some(h) = &handle {
            let mut inside = 0;
            // SAFETY: both handles are open. An id may be another process's by now.
            if unsafe { IsProcessInJob(h.as_raw_handle(), job.handle() as _, &mut inside) } != 0 && inside == 0 {
                continue;
            }
        }
        let program = handle.as_ref().and_then(program_of).map(|p| real(&p));
        found.push(Running { pid, handle, program, window: windows.contains(&pid) });
    }
    Ok(found)
}

fn open(pid: u32) -> Option<OwnedHandle> {
    [PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, PROCESS_QUERY_LIMITED_INFORMATION].into_iter().find_map(|access| {
        // SAFETY: a plain Win32 call; a handle that is not null is ours to close.
        unsafe {
            let handle = OpenProcess(access, 0, pid);
            (!handle.is_null()).then(|| OwnedHandle::from_raw_handle(handle))
        }
    })
}

fn program_of(process: &OwnedHandle) -> Option<PathBuf> {
    let mut name = vec![0u16; 32768];
    let mut len = name.len() as u32;
    // SAFETY: the handle is open and the buffer is `len` long; the call writes how much of it was used.
    let ok = unsafe { QueryFullProcessImageNameW(process.as_raw_handle(), PROCESS_NAME_WIN32, name.as_mut_ptr(), &mut len) } != 0;
    ok.then(|| PathBuf::from(String::from_utf16_lossy(&name[..(len as usize).min(name.len())])))
}

/// The ids of all processes with a window on the screen.
fn with_a_window() -> Vec<u32> {
    unsafe extern "system" fn each(window: HWND, found: LPARAM) -> i32 {
        // SAFETY: `found` is the list below, for as long as EnumWindows runs.
        unsafe {
            if IsWindowVisible(window) != 0 {
                let mut pid = 0;
                GetWindowThreadProcessId(window, &mut pid);
                (*(found as *mut Vec<u32>)).push(pid);
            }
        }
        1
    }
    let mut found: Vec<u32> = Vec::new();
    // SAFETY: `each` is called only while this call runs, on this thread.
    unsafe { EnumWindows(Some(each), &mut found as *mut Vec<u32> as LPARAM) };
    found
}

/// The folders of the browsers registered with Windows, for this user or for
/// all: a browser's helpers are in them too.
fn registered_browsers() -> Vec<PathBuf> {
    const CLIENTS: &str = r"Software\Clients\StartMenuInternet";
    let mut folders: Vec<PathBuf> = Vec::new();
    for root in [windows_registry::CURRENT_USER, windows_registry::LOCAL_MACHINE] {
        let Ok(clients) = root.open(CLIENTS) else { continue };
        for name in clients.keys().into_iter().flatten() {
            let command = clients.open(format!(r"{name}\shell\open\command")).and_then(|k| k.get_string("")).unwrap_or_default();
            if let Some(folder) = program_in(&command).and_then(|p| p.parent().map(real)) {
                if !folders.contains(&folder) {
                    folders.push(folder);
                }
            }
        }
    }
    folders
}

/// The program a registered command line starts: `"C:\a b\x.exe" --flag`, or
/// the same without the quotes.
fn program_in(command: &str) -> Option<PathBuf> {
    let command = command.trim();
    let program = match command.strip_prefix('"') {
        Some(rest) => rest.split('"').next()?,
        None => &command[..command.to_ascii_lowercase().find(".exe")? + 4],
    };
    let program = PathBuf::from(program);
    program.is_absolute().then_some(program)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};

    /// Folders with stand-in programs in them: Windows' own ping under other
    /// names, which asks this computer once a second for a minute.
    struct Stage(PathBuf);

    impl Stage {
        fn new(name: &str) -> Stage {
            let dir = std::env::temp_dir().join(format!("jh-desktop-job-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Stage(dir)
        }

        fn folder(&self, name: &str) -> PathBuf {
            self.0.join(name)
        }

        fn start(&self, folder: &str, program: &str) -> Child {
            let ping = PathBuf::from(std::env::var("SystemRoot").unwrap()).join("System32").join("PING.EXE");
            let at = self.folder(folder).join(program);
            std::fs::create_dir_all(at.parent().unwrap()).unwrap();
            if !at.exists() {
                std::fs::copy(ping, &at).unwrap();
            }
            Command::new(at).args(["-n", "60", "127.0.0.1"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap()
        }
    }

    impl Drop for Stage {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn runs(child: &mut Child) -> bool {
        child.try_wait().unwrap().is_none()
    }

    /// Whether it ends by itself within a few seconds.
    fn ends(child: &mut Child) -> bool {
        let from = Instant::now();
        while from.elapsed() < Duration::from_secs(5) {
            if !runs(child) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        false
    }

    fn end(mut child: Child) {
        let _ = child.kill();
        let _ = child.wait();
    }

    const WAIT: Duration = Duration::from_secs(5);

    #[test]
    fn after_a_clean_end_only_job_hounds_own_processes_end_and_the_users_browser_outlives_the_shell() {
        let stage = Stage::new("clean");
        let server = stage.folder("server");
        let mut now = None;
        let mut helper = stage.start("server", "node.exe");
        adopt_into(&mut now, &helper, &server).unwrap();
        let mut browser = stage.start("browser", "browser.exe");
        adopt_into(&mut now, &browser, &server).unwrap();
        assert!(now.as_ref().unwrap().job.query_extended_limit_info().is_ok());
        // Not registered and without a window: after a clean end that is no matter.
        let said = let_go(&mut now, WAIT, &[]).unwrap();
        assert!(said.starts_with("ended 1 process(es)") && said.contains("; 1 that belong to the user"), "{said}");
        assert!(ends(&mut helper));
        assert!(now.is_none(), "the job's last handle is closed, as when the shell ends");
        std::thread::sleep(Duration::from_millis(300));
        assert!(runs(&mut browser), "the browser stays");

        // The next server gets a job of its own, which ends it with the shell.
        let mut next = stage.start("server", "node.exe");
        adopt_into(&mut now, &next, &server).unwrap();
        assert_eq!(running(&now.as_ref().unwrap().job).unwrap().len(), 1, "the browser is not in it");
        drop(now.take());
        assert!(ends(&mut next), "kill-on-close");
        assert!(runs(&mut browser));
        end(browser);
    }

    #[test]
    fn after_a_bad_end_the_rest_ends_too_but_never_a_browser() {
        let stage = Stage::new("badly");
        let server = stage.folder("server");
        let mut now = None;
        let mut helper = stage.start(r"server\apps\bin", "helper.exe");
        let mut program = stage.start("ai", "program.exe");
        let mut browser = stage.start(r"browser\1.2.3", "browser-helper.exe");
        for child in [&helper, &program, &browser] {
            adopt_into(&mut now, child, &server).unwrap();
        }
        now.as_mut().unwrap().badly = true;
        let said = let_go(&mut now, WAIT, &[real(&stage.folder("browser"))]).unwrap();
        assert!(said.starts_with("ended 2 process(es)"), "{said}");
        assert!(ends(&mut helper) && ends(&mut program));
        std::thread::sleep(Duration::from_millis(300));
        assert!(runs(&mut browser));
        end(browser);
        // Nothing is left of it: the next one starts clean.
        assert!(now.is_none());
    }

    #[test]
    fn without_a_server_or_with_none_of_its_processes_left_there_is_nothing_to_end() {
        assert_eq!(let_go(&mut None, WAIT, &[]).unwrap(), "no server was started here, so nothing of it is running");
        let stage = Stage::new("gone");
        let mut now = None;
        let mut server = stage.start("server", "node.exe");
        adopt_into(&mut now, &server, &stage.folder("server")).unwrap();
        server.kill().unwrap();
        server.wait().unwrap();
        assert_eq!(let_go(&mut now, WAIT, &[]).unwrap(), "nothing of the server is left running");
        assert!(now.is_none());
    }

    #[test]
    fn a_program_with_a_window_and_its_other_processes_are_taken_for_a_browser() {
        let seen = |program: Option<&str>, window| Running { pid: 1, handle: None, program: program.map(PathBuf::from), window };
        let folder = Path::new(r"C:\Apps\Job Hound\server");
        let all = [
            seen(Some(r"C:\Apps\Job Hound\server\node.exe"), false),
            seen(Some(r"c:\apps\JOB HOUND\Server\apps\x\y.exe"), true),
            seen(Some(r"C:\Apps\Job Hound\server-tools\z.exe"), false),
            seen(Some(r"D:\web\browser.exe"), true),
            seen(Some(r"D:\web\browser.exe"), false),
            seen(Some(r"D:\web\other.exe"), false),
            seen(Some(r"E:\Registered\1.0\crash.exe"), false),
            seen(None, false),
        ];
        let browsers = [PathBuf::from(r"E:\Registered")];
        let doomed = |badly| all.iter().map(|p| to_end(p, &all, folder, badly, &browsers)).collect::<Vec<_>>();
        assert_eq!(doomed(false), [true, true, false, false, false, false, false, false]);
        assert_eq!(doomed(true), [true, true, true, false, false, true, false, false]);
    }

    #[test]
    fn registered_command_lines_name_their_program() {
        assert_eq!(program_in(r#""C:\Program Files\Web\web.exe""#), Some(PathBuf::from(r"C:\Program Files\Web\web.exe")));
        assert_eq!(program_in(r#" "C:\Program Files\Web\web.exe" -- "%1""#), Some(PathBuf::from(r"C:\Program Files\Web\web.exe")));
        assert_eq!(program_in(r"C:\Program Files\Web\web.EXE -new"), Some(PathBuf::from(r"C:\Program Files\Web\web.EXE")));
        for none in ["", "\"", "web.exe", r#""web.exe""#, "C:\\web", "\u{fffd}"] {
            assert_eq!(program_in(none), None, "{none:?}");
        }
        // Whatever is registered here, no folder is a whole drive.
        for folder in registered_browsers() {
            assert!(folder.is_absolute() && folder.parent().is_some(), "{folder:?}");
        }
    }
}
