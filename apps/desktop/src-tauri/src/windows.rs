//! The windows.
//!
//! - `main`: the server's own page, http://127.0.0.1:<port>/. The server
//!   lets in only a window or browser Job Hound opened itself, so each time
//!   the shell sends the window to the server (made, moved to another port,
//!   after the server started again, after "Try again" on a locked page) it
//!   goes through a fresh one-time link, `/open/<ticket>`, made from
//!   run.json (runfile.rs); that leaves the window's web view holding the
//!   server's pass. It is given no capability (no capability file names
//!   it), stays on the server's origin (nav.rs), sends other links to the
//!   default browser (a page of the server's through a one-time link too),
//!   and saves downloads. Closing it destroys it (the web view's memory
//!   comes back) and the app stays in the tray. Its size and position are
//!   remembered.
//! - `main` on a computer that opens another one's Job Hound (remote.rs):
//!   that computer's page, http://<address>/. It has no capability either,
//!   stays on that one origin, and gets no one-time link and no word of the
//!   shell's (the script build_main puts in the server's own page). Which
//!   of the two a window is for is fixed when it is made (Site): to change
//!   it, the window is closed and a new one made.
//! - `shell-<n>`: the shell's own pages from its bundled files: "Starting
//!   Job Hound…", the problem page, the connect page and the page that says
//!   the main computer cannot be reached. Only these windows may call the
//!   shell's commands (capabilities/shell-pages.json), each page its own
//!   (commands.rs). A new one is made for each page, so the problem's
//!   details can be handed over before the page's own script runs, and
//!   labels are never reused.
//!
//! Functions here change windows from a worker thread: Tauri carries the
//! change over to the main thread and waits for it, so they must never run
//! on the main thread while it waits for the `ui` lock (see Shell::ui).
//! The window-state plugin's restore_state and save_window_state are the
//! exception: they hold the plugin's own lock while they wait for the main
//! thread, and the main thread takes that lock when a window is made, so
//! they are always run on the main thread (run_on_main_thread or a window
//! event handler), never from a worker.
//!
//! No log line holds a one-time address or a pairing code: errors from
//! sending the window or the browser somewhere are logged in fixed words.

use std::sync::atomic::Ordering;
use std::thread;
use std::time::{Duration, Instant};

use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, PermissionKind, PermissionResponse};
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_window_state::{AppHandleExt, StateFlags, WindowExt};

use crate::connect::{self, Address, Code};
use crate::nav::{self, Nav, NewWindow};
use crate::shell::{notify, notify_as, Load, Msg, Phase, Problem, Shell};
use crate::{switch, updater};

pub const MAIN: &str = "main";
const SHELL_PREFIX: &str = "shell-";

pub const STARTING_PAGE: &str = "starting.html";
pub const PROBLEM_PAGE: &str = "problem.html";
pub const CONNECT_PAGE: &str = "connect.html";
pub const UNREACHABLE_PAGE: &str = "unreachable.html";

/// Tells the app's page that this program can open another computer's Job
/// Hound, so that it shows the link to `/desktop/connect` (nav.rs). Put into
/// a window for this computer's own server only, and it speaks only in the
/// window's own page on that server's address: the window goes to no other
/// port of 127.0.0.1.
const DESKTOP_WORD: &str = "if (window.top === window && location.protocol === 'http:' && location.hostname === '127.0.0.1') { \
    Object.defineProperty(window, '__JH_DESKTOP__', { value: Object.freeze({ connect: true }) }); }";

/// What the window-state plugin remembers for the main window.
pub fn state_flags() -> StateFlags {
    StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED
}

pub fn is_shell_label(label: &str) -> bool {
    label.strip_prefix(SHELL_PREFIX).is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// The origin the shell's own pages are served from.
pub fn local_origin() -> Url {
    let base = if cfg!(any(windows, target_os = "android")) { "http://tauri.localhost/" } else { "tauri://localhost/" };
    Url::parse(base).expect("a fixed URL parses")
}

pub fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(MAIN)
}

fn shell_windows(app: &AppHandle) -> Vec<WebviewWindow> {
    app.webview_windows().into_iter().filter(|(label, _)| is_shell_label(label)).map(|(_, w)| w).collect()
}

fn bring_forward(w: &WebviewWindow) {
    let _ = w.unminimize();
    let _ = w.show();
    let _ = w.set_focus();
}

/// Show a window that comes by itself while the user works in another
/// program: it must not take the keys they are typing. Windows keeps their
/// window in front as long as nothing forces it away, which set_focus does.
/// It does let another through once nothing was typed for a while: then the
/// place is given back at once.
fn show_quietly(w: &WebviewWindow) {
    #[cfg(windows)]
    let before = front();
    let _ = w.show();
    #[cfg(windows)]
    if !before.is_null() && w.hwnd().is_ok_and(|h| h.0 == front() && h.0 != before) {
        // SAFETY: a plain Win32 call; a window that is gone meanwhile is refused.
        unsafe { windows_sys::Win32::UI::WindowsAndMessaging::SetForegroundWindow(before) };
    }
}

/// The window the user works in, any program's.
#[cfg(windows)]
fn front() -> windows_sys::Win32::Foundation::HWND {
    // SAFETY: a plain Win32 call without arguments.
    unsafe { windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow() }
}

/// Whether the user works in a window of this program's; None when none is
/// up. A window that comes by itself takes the focus only from another of
/// ours.
pub fn in_front(app: &AppHandle) -> Option<bool> {
    let ours: Vec<WebviewWindow> = app.webview_windows().into_values().collect();
    if ours.is_empty() {
        return None;
    }
    // The system's word: the one the window library keeps is about its own
    // events, which come later.
    #[cfg(windows)]
    let one = ours.iter().any(|w| w.hwnd().is_ok_and(|h| h.0 == front()));
    #[cfg(not(windows))]
    let one = ours.iter().any(|w| w.is_focused().unwrap_or(false));
    Some(one)
}

fn showing(w: &WebviewWindow, page: &str) -> bool {
    w.state::<Shell>().shell_pages.lock().is_ok_and(|p| p.get(w.label()) == Some(&page))
}

fn shown(app: &AppHandle, page: &str) -> Option<WebviewWindow> {
    shell_windows(app).into_iter().find(|w| showing(w, page))
}

/// The shell's windows that give way to another page. The connect page does
/// not: the user is typing in it, and closes it or finishes there.
fn passing_windows(app: &AppHandle) -> Vec<WebviewWindow> {
    shell_windows(app).into_iter().filter(|w| !showing(w, CONNECT_PAGE)).collect()
}

/// The tray's "Open", a click on the tray icon, a second start: show what
/// fits the moment. Safe to call on the main thread (the work moves off it).
pub fn show_requested(app: &AppHandle) {
    let app = app.clone();
    let _ = thread::Builder::new().name("show-window".into()).spawn(move || show(&app));
}

fn show(app: &AppHandle) {
    let shell = app.state::<Shell>();
    shell.want_window.store(true, Ordering::SeqCst);
    match shell.phase() {
        Phase::Running { port, .. } => {
            if let Err(e) = open_main(app, port) {
                shell.log(&format!("could not open the window: {e}"));
            }
        }
        Phase::Starting | Phase::Restarting => match main_window(app) {
            Some(w) => bring_forward(&w),
            None => show_starting(app),
        },
        Phase::Problem(p) => show_problem(app, &p, false),
        // The window as it is, or whatever is up instead of it. Without
        // either, remote.rs asks the other computer now and shows the app or
        // why it cannot.
        Phase::Remote(_) => {
            if let Some(w) = main_window(app).or_else(|| shown(app, CONNECT_PAGE)).or_else(|| shown(app, UNREACHABLE_PAGE)) {
                bring_forward(&w);
            }
            let _ = shell.to_supervisor.lock().map(|tx| tx.send(Msg::Show));
        }
    }
}

/// Show the app: the main window on http://127.0.0.1:<port>/, made if
/// needed; the shell's own windows go.
pub fn open_main(app: &AppHandle, port: u16) -> Result<(), String> {
    let shell = app.state::<Shell>();
    let _ui = shell.ui.lock().map_err(|_| "window lock poisoned".to_string())?;
    if shell.remote_main().is_some() {
        // Made for another computer's page: its rules would not let it go here.
        close_main(app)?;
    }
    let server = nav::server_url(port);
    // Before navigating: the window's rule must already allow the new address.
    shell.set_main_server(&server);
    let result = match main_window(app) {
        Some(w) => {
            // A window already on the server is only brought forward: loading
            // it again would lose what is open in the page. Unless its pass is
            // nearly used up: then it goes through a fresh link back to the
            // page it shows, now that the user asked for the window, rather
            // than be shut out in the middle of use a few days later.
            if !w.url().is_ok_and(|u| nav::same_origin(&u, &server)) {
                send(&shell, &w, entry(&shell, port, None));
            } else if shell.let_in_due() {
                let place = w.url().ok().and_then(|u| nav::place_of(&u, &server));
                shell.log("the window's pass is nearly 30 days old; sending it through a fresh one-time link");
                send(&shell, &w, entry(&shell, port, place.as_deref()));
            }
            bring_forward(&w);
            Ok(())
        }
        None => build_main(app, port).map(|w| place_and_show(app, w, true)),
    };
    for w in passing_windows(app) {
        let _ = w.destroy();
    }
    result
}

/// A new main window: size, position and maximised as last time (if that
/// place is still on a screen), then shown: no jump from a default place. On
/// the main thread: the plugin holds its own lock while it asks the window
/// things, and the main thread takes that lock too. `focus`: the user is
/// waiting for it (see show_quietly).
fn place_and_show(app: &AppHandle, w: WebviewWindow, focus: bool) {
    let _ = app.run_on_main_thread(move || {
        let _ = w.restore_state(state_flags());
        if focus {
            bring_forward(&w);
        } else {
            show_quietly(&w);
        }
    });
}

/// Show another computer's Job Hound: a new main window on `address`, on its
/// pairing page when there is a code. The pages it takes the place of go.
/// Only right after connect::may_open. `focus`: see place_and_show.
pub fn open_remote(app: &AppHandle, address: &Address, code: Option<&Code>, focus: bool) -> Result<(), String> {
    let shell = app.state::<Shell>();
    let _ui = shell.ui.lock().map_err(|_| "window lock poisoned".to_string())?;
    close_main(app)?;
    let n = shell.remote_windows.fetch_add(1, Ordering::SeqCst) + 1;
    shell.set_remote_main(Some((n, Load::Loading(Instant::now()))));
    match build_window(app, address.first_page(code), Site::Other { there: address.clone(), n }, focus) {
        Ok(w) => place_and_show(app, w, focus),
        Err(e) => {
            shell.set_remote_main(None);
            return Err(e);
        }
    }
    for w in passing_windows(app) {
        let _ = w.destroy();
    }
    Ok(())
}

/// How the main window's page from another computer is doing; None without
/// such a window.
pub fn remote_load(app: &AppHandle) -> Option<Load> {
    main_window(app)?;
    app.state::<Shell>().remote_main().map(|(_, load)| load)
}

/// Close the main window, its size and place saved first (while it can still
/// be asked), and wait until it is gone: a window of the same name can be
/// made only then. Off the main thread only.
pub fn close_main(app: &AppHandle) -> Result<(), String> {
    let a = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(w) = main_window(&a) {
            let _ = a.save_window_state(state_flags());
            let _ = w.destroy();
        }
    });
    let from = Instant::now();
    while main_window(app).is_some() {
        if from.elapsed() > Duration::from_secs(5) {
            return Err("the window that was open did not close".into());
        }
        thread::sleep(Duration::from_millis(20));
    }
    app.state::<Shell>().set_remote_main(None);
    Ok(())
}

/// Every window of the app's, before it opens this computer's own list.
pub fn close_all(app: &AppHandle) {
    let shell = app.state::<Shell>();
    let Ok(_ui) = shell.ui.lock() else { return };
    if let Err(e) = close_main(app) {
        shell.log(&e);
    }
    for w in shell_windows(app) {
        let _ = w.destroy();
    }
}

/// Whether a window is open that the user would miss after a restart to
/// update. (Starting and problem pages of this computer's own server show
/// themselves again.)
pub fn any_open(app: &AppHandle) -> bool {
    has_main(app) || (app.state::<Shell>().connected() && !shell_windows(app).is_empty())
}

pub fn connect_shown(app: &AppHandle) -> bool {
    shown(app, CONNECT_PAGE).is_some()
}

pub fn unreachable_shown(app: &AppHandle) -> bool {
    shown(app, UNREACHABLE_PAGE).is_some()
}

/// The page that says the main computer cannot be reached, unless it is up
/// already or the user is just typing another address. `focus`: see
/// place_and_show.
pub fn show_unreachable(app: &AppHandle, focus: bool) -> Result<(), String> {
    let shell = app.state::<Shell>();
    let _ui = shell.ui.lock().map_err(|_| "window lock poisoned".to_string())?;
    if connect_shown(app) || unreachable_shown(app) {
        return Ok(());
    }
    let existing = passing_windows(app);
    build_shell(app, UNREACHABLE_PAGE, None, (620.0, 460.0), focus)?;
    for w in existing {
        let _ = w.destroy();
    }
    Ok(())
}

/// The connect page, in front of whatever else is up; the page that says the
/// main computer cannot be reached gives way to it.
pub fn show_connect(app: &AppHandle) -> Result<(), String> {
    let shell = app.state::<Shell>();
    let _ui = shell.ui.lock().map_err(|_| "window lock poisoned".to_string())?;
    if let Some(w) = shown(app, CONNECT_PAGE) {
        bring_forward(&w);
        return Ok(());
    }
    let page = shell.settings.lock().map(|s| switch::connect_page(s.connect())).map_err(|_| "the settings are not readable".to_string())?;
    // serde_json's output is a valid JavaScript literal; the page shows it as text.
    let script = format!("Object.defineProperty(window, '__JH_CONNECT__', {{ value: Object.freeze({page}) }});");
    build_shell(app, CONNECT_PAGE, Some(script), (620.0, 500.0), true)?;
    if let Some(w) = shown(app, UNREACHABLE_PAGE) {
        let _ = w.destroy();
    }
    Ok(())
}

/// The tray's "Connect to another computer…", the walk-through's link, and
/// "Change address". Safe to call on the main thread (the work moves off it).
pub fn connect_requested(app: &AppHandle) {
    let app = app.clone();
    let _ = thread::Builder::new().name("show-connect".into()).spawn(move || {
        if let Err(e) = show_connect(&app) {
            app.state::<Shell>().log(&format!("could not show the connect page: {e}"));
        }
    });
}

pub fn close_connect(app: &AppHandle) {
    for w in shell_windows(app).iter().filter(|w| showing(w, CONNECT_PAGE)) {
        let _ = w.destroy();
    }
}

/// Cancel on the connect page: it goes, and what Open shows comes. Safe to
/// call on the main thread.
pub fn connect_cancelled(app: &AppHandle) {
    let app = app.clone();
    let _ = thread::Builder::new().name("close-connect".into()).spawn(move || {
        close_connect(&app);
        show(&app);
    });
}

/// The app's page asked for the connect page (`/desktop/connect`): as often
/// as ticket_limit allows, so a page cannot keep pulling a window forward.
fn connect_asked(app: &AppHandle) {
    let shell = app.state::<Shell>();
    if shell.ticket_limit.lock().is_ok_and(|mut l| l.allow(Instant::now()).is_ok()) {
        shell.log("the app's page asked for the connect page");
        connect_requested(app);
    }
}

/// The app's page asked to restart to update, or to check for one: as often
/// as ticket_limit allows.
fn update_asked(app: &AppHandle, restart: bool) {
    let shell = app.state::<Shell>();
    if !shell.ticket_limit.lock().is_ok_and(|mut l| l.allow(Instant::now()).is_ok()) {
        return;
    }
    if restart {
        updater::restart_to_update(app, "the app's page");
    } else {
        updater::check_now(app);
    }
}

/// The main window's size and place, saved now and waited for (before a
/// restart to update, which ends the app without closing the window). Off
/// the main thread only.
pub fn save_state_now(app: &AppHandle) {
    let (tx, rx) = std::sync::mpsc::channel();
    let a = app.clone();
    if app
        .run_on_main_thread(move || {
            if main_window(&a).is_some() {
                let _ = a.save_window_state(state_flags());
            }
            let _ = tx.send(());
        })
        .is_ok()
    {
        let _ = rx.recv_timeout(std::time::Duration::from_secs(3));
    }
}

/// After the server was started again: the open window loads the app again
/// through a fresh one-time link (a plain reload would not do: a server
/// that came back with a new key no longer takes the window's pass), back
/// to the page it showed, or from the server's new address if it moved.
pub fn reload_main(app: &AppHandle, port: u16) {
    let Some(w) = main_window(app) else { return };
    let shell = app.state::<Shell>();
    let server = nav::server_url(port);
    shell.set_main_server(&server);
    let place = w.url().ok().and_then(|u| nav::place_of(&u, &server));
    send(&shell, &w, entry(&shell, port, place.as_deref()));
}

/// Where the window goes to be let in to this app's server on `port`: a
/// fresh one-time address, made now, that opens `to`. Without a usable
/// run.json, the server's plain address: its page then says the window is
/// not let in, and the log says why.
fn entry(shell: &Shell, port: u16, to: Option<&str>) -> Url {
    match shell.open_address(port, to) {
        Ok(url) => {
            shell.note_let_in();
            url
        }
        Err(why) => {
            shell.log(&format!("the window goes to the server's address without a one-time link: {}", why.why()));
            nav::server_url(port)
        }
    }
}

/// Send the window to `url`. The address holds a ticket, so a failure is
/// logged in fixed words.
fn send(shell: &Shell, w: &WebviewWindow, url: Url) {
    if w.navigate(url).is_err() {
        shell.log("the window could not be sent to Job Hound's page");
    }
}

/// The window's "Try again" (the server's bare /open): the window goes
/// through a fresh one-time link to the app's first page instead. At most
/// as often as ticket_limit allows; a refused one is dropped.
fn let_in_again(app: &AppHandle, server: &Url) {
    let shell = app.state::<Shell>();
    let allowed = shell.ticket_limit.lock().map(|mut l| l.allow(Instant::now())).unwrap_or(Err(0));
    if let Err(n) = allowed {
        if nav::worth_a_line(n) {
            shell.log(&format!(
                "refused to send the window through another one-time link: more than {} in {} s or {} a minute ({n} refused so far)",
                nav::LIMIT_BURST,
                nav::LIMIT_BURST_WINDOW.as_secs(),
                nav::LIMIT_PER_MINUTE
            ));
        }
        return;
    }
    let Some(port) = server.port_or_known_default() else { return };
    let app = app.clone();
    let _ = thread::Builder::new().name("let-in".into()).spawn(move || {
        let shell = app.state::<Shell>();
        let Ok(_ui) = shell.ui.lock() else { return };
        match shell.open_address(port, None) {
            Ok(url) => {
                shell.note_let_in();
                shell.log("the window asked to be let in again; sending it through a fresh one-time link");
                if let Some(w) = main_window(&app) {
                    send(&shell, &w, url);
                }
            }
            Err(why) => shell.log(&format!("the window asked to be let in again, but no one-time link could be made: {}", why.why())),
        }
    });
}

pub fn has_main(app: &AppHandle) -> bool {
    main_window(app).is_some()
}

/// Whether a shell window is up showing "Starting Job Hound…".
pub fn starting_shown(app: &AppHandle) -> bool {
    shown(app, STARTING_PAGE).is_some()
}

pub fn show_starting(app: &AppHandle) {
    let shell = app.state::<Shell>();
    let Ok(_ui) = shell.ui.lock() else { return };
    let existing = passing_windows(app);
    if let Some(w) = existing.iter().find(|w| showing(w, STARTING_PAGE)) {
        bring_forward(w);
        return;
    }
    if let Err(e) = build_shell(app, STARTING_PAGE, None, (460.0, 300.0), true) {
        shell.log(&format!("could not show the starting page: {e}"));
    }
    for w in existing {
        let _ = w.destroy();
    }
}

/// The problem page, in place of every other window but the connect page.
/// Shown even after --hidden: Job Hound never fails to start silently.
/// `anew`: this problem has just been met, so a page that still shows one (it
/// may say "Trying again…") is replaced; otherwise that page comes forward.
pub fn show_problem(app: &AppHandle, problem: &Problem, anew: bool) {
    let shell = app.state::<Shell>();
    let Ok(_ui) = shell.ui.lock() else { return };
    shell.want_window.store(true, Ordering::SeqCst);
    let existing = passing_windows(app);
    if !anew && existing.len() == 1 && showing(&existing[0], PROBLEM_PAGE) {
        bring_forward(&existing[0]);
        return;
    }
    let data = serde_json::json!({ "message": problem.message, "lines": problem.lines, "own": problem.own });
    // serde_json's output is a valid JavaScript literal; the page shows it as text.
    let script = format!("Object.defineProperty(window, '__JH_PROBLEM__', {{ value: Object.freeze({data}) }});");
    if let Err(e) = build_shell(app, PROBLEM_PAGE, Some(script), (680.0, 520.0), true) {
        shell.log(&format!("could not show the problem page: {e}"));
    }
    for w in existing {
        let _ = w.destroy();
    }
    if let Some(w) = main_window(app) {
        // Saved first (on the main thread, see open_main), while the window
        // can still be asked its size.
        let a = app.clone();
        let _ = app.run_on_main_thread(move || {
            let _ = a.save_window_state(state_flags());
            let _ = w.destroy();
        });
    }
}

/// One of the shell's own pages, shown. `focus`: see place_and_show.
fn build_shell(app: &AppHandle, page: &'static str, script: Option<String>, (width, height): (f64, f64), focus: bool) -> Result<WebviewWindow, String> {
    let shell = app.state::<Shell>();
    let n = shell.shell_windows.fetch_add(1, Ordering::SeqCst) + 1;
    let label = format!("{SHELL_PREFIX}{n}");
    // Before the window: whoever sees it must be able to tell its page.
    if let Ok(mut pages) = shell.shell_pages.lock() {
        pages.retain(|l, _| app.get_webview_window(l).is_some());
        pages.insert(label.clone(), page);
    }
    let local = local_origin();
    let nav_app = app.clone();
    let mut b = WebviewWindowBuilder::new(app, &label, WebviewUrl::App(page.into()))
        .title("Job Hound")
        .inner_size(width, height)
        .min_inner_size(360.0, 240.0)
        .center()
        .focused(focus)
        .on_navigation(move |url| match nav::shell_navigation(url, &local) {
            Nav::Allow => true,
            Nav::Browser => {
                open_in_browser(&nav_app, url);
                false
            }
            // The shell's pages never go to the server, so never through a ticket.
            Nav::Refuse | Nav::Ticket | Nav::Connect | Nav::UpdateRestart | Nav::UpdateCheck => {
                nav_app.state::<Shell>().log(&format!("refused a navigation in a shell window to {}", url.scheme()));
                false
            }
        })
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(|_, _| false)
        .on_permission_request(|_, _| PermissionResponse::Deny);
    if let Some(script) = script {
        b = b.initialization_script(script);
    }
    if let Some(dir) = &shell.dirs.webview {
        b = b.data_directory(dir.clone());
    }
    let w = b.build().map_err(|e| e.to_string())?;
    let close_app = app.clone();
    w.on_window_event(move |e| {
        if let WindowEvent::CloseRequested { .. } = e {
            let shell = close_app.state::<Shell>();
            if page == CONNECT_PAGE {
                switch::stop_connecting(&shell);
            }
            if closed_for_good(page, &shell.phase(), has_main(&close_app)) {
                shell.want_window.store(false, Ordering::SeqCst);
            }
        }
    });
    if focus {
        bring_forward(&w);
    }
    Ok(w)
}

/// Whether closing a shell window with its X means that the user wants no
/// window for now: closed while starting, no window comes when it is ready;
/// closed while the main computer is away, none comes when it is back.
fn closed_for_good(page: &str, phase: &Phase, main_open: bool) -> bool {
    match phase {
        Phase::Starting | Phase::Restarting => page != CONNECT_PAGE,
        Phase::Remote(_) => !main_open,
        Phase::Running { .. } | Phase::Problem(_) => false,
    }
}

/// Whose Job Hound a main window shows, fixed when it is made.
#[derive(Clone)]
enum Site {
    /// This computer's own server's, at this address when it was made.
    Own(Url),
    /// Another computer's, at `there`; `n` numbers the window.
    Other { there: Address, n: u32 },
}

impl Site {
    /// The address the window may show. For the own server it is read when
    /// the rules run, not when the window was made: after a restart on
    /// another port the window follows it.
    fn server(&self, app: &AppHandle) -> Url {
        match self {
            Site::Own(made) => app.state::<Shell>().main_server().unwrap_or_else(|| made.clone()),
            Site::Other { there, .. } => there.base(),
        }
    }

    fn navigation(&self, app: &AppHandle, url: &Url) -> Nav {
        match self {
            Site::Own(_) => nav::main_navigation(url, &self.server(app)),
            Site::Other { there, .. } => nav::remote_navigation(url, &there.base()),
        }
    }

    /// Whether the window may be sent to its own computer now: always on
    /// this one. The way to another may have changed since its page came (the
    /// page loads itself again after an update, or the user does): asked
    /// again each time, and when it may not, remote.rs closes the window, as
    /// for a page that did not come, and says why.
    fn may_go(&self, app: &AppHandle) -> bool {
        let Site::Other { there, n } = self else { return true };
        let shell = app.state::<Shell>();
        let Err(trouble) = connect::may_open(there, shell.own_port(), connect::FIND_QUICK) else { return true };
        shell.log(&format!("the window was not sent to the main computer again: {}", trouble.said()));
        shell.note_load(*n, Load::Failed);
        false
    }

    fn new_window(&self, app: &AppHandle, url: &Url) -> NewWindow {
        match self {
            Site::Own(_) => nav::main_new_window(url, &self.server(app)),
            Site::Other { there, .. } => nav::remote_new_window(url, &there.base()),
        }
    }
}

fn build_main(app: &AppHandle, port: u16) -> Result<WebviewWindow, String> {
    let shell = app.state::<Shell>();
    let server = nav::server_url(port);
    shell.set_main_server(&server);
    let first_url = entry(&shell, port, None);
    build_window(app, first_url, Site::Own(server), true)
}

fn build_window(app: &AppHandle, first_url: Url, site: Site, focus: bool) -> Result<WebviewWindow, String> {
    let shell = app.state::<Shell>();
    let nav_app = app.clone();
    let nav_site = site.clone();
    let new_app = app.clone();
    let new_site = site.clone();
    let dl_app = app.clone();
    let mut b = WebviewWindowBuilder::new(app, MAIN, WebviewUrl::External(first_url))
        .title("Job Hound")
        .inner_size(1280.0, 860.0)
        .min_inner_size(420.0, 480.0)
        .center()
        .visible(false)
        .focused(focus)
        .on_navigation(move |url| match nav_site.navigation(&nav_app, url) {
            Nav::Allow => nav_site.may_go(&nav_app),
            Nav::Browser => {
                open_in_browser(&nav_app, url);
                false
            }
            Nav::Refuse => {
                nav_app.state::<Shell>().log(&format!("refused a navigation in the window to a {}: address", url.scheme()));
                false
            }
            Nav::Ticket => {
                let_in_again(&nav_app, &nav_site.server(&nav_app));
                false
            }
            Nav::Connect => {
                connect_asked(&nav_app);
                false
            }
            Nav::UpdateRestart | Nav::UpdateCheck => {
                update_asked(&nav_app, nav_site.navigation(&nav_app, url) == Nav::UpdateRestart);
                false
            }
        })
        .on_new_window(move |url, _features| {
            let server = new_site.server(&new_app);
            match new_site.new_window(&new_app, &url) {
                NewWindow::Download => download_in_page(&new_app, &url),
                NewWindow::Browser => open_in_browser(&new_app, &url),
                NewWindow::Ticket => {
                    if let Some(port) = server.port_or_known_default() {
                        browser_let_in(&new_app, port, nav::place_of(&url, &server), url.clone());
                    }
                }
                NewWindow::Connect => connect_asked(&new_app),
                NewWindow::Refuse => {
                    new_app.state::<Shell>().log(&format!("refused a new window for a {}: address", url.scheme()));
                }
            }
            NewWindowResponse::Deny
        })
        .on_download(move |_webview, event| on_download(&dl_app, event))
        // A download the shell starts for the page (download_in_page) has
        // no click behind it, and a second one would otherwise wait on the
        // web view's "download multiple files?" question. Everything else
        // gets the web view's usual answer (it asks the user).
        .on_permission_request(|_, kind| match kind {
            PermissionKind::AutomaticDownloads => PermissionResponse::Allow,
            _ => PermissionResponse::Default,
        });
    b = match &site {
        Site::Own(_) => {
            let load_app = app.clone();
            b.initialization_script(DESKTOP_WORD).on_page_load(move |_, load| {
                if load.event() == PageLoadEvent::Finished {
                    updater::page_loaded(&load_app);
                }
            })
        }
        Site::Other { there, n } => {
            let (origin, n) = (there.base().origin().ascii_serialization(), *n);
            let load_app = app.clone();
            // The web view says "finished" for a page that did not come too,
            // with the address it was to have; what it shows then is an
            // error page of its own, on no origin of the computer's. It says
            // "started" when a page begins to come: from then on it is there,
            // however long a slow network takes for the rest of it.
            b.on_page_load(move |w, load| {
                let finished = load.event() == PageLoadEvent::Finished;
                if finished {
                    updater::page_loaded(&load_app);
                }
                let (app, origin) = (load_app.clone(), origin.clone());
                let _ = w.eval_with_callback("location.origin", move |shows| {
                    let came = serde_json::from_str::<String>(&shows).is_ok_and(|o| o == origin);
                    if came || finished {
                        app.state::<Shell>().note_load(n, if came { Load::Loaded } else { Load::Failed });
                    }
                });
            })
        }
    };
    if let Some(dir) = &shell.dirs.webview {
        b = b.data_directory(dir.clone());
    }
    // Fixed words: the builder's error may hold the window's address.
    let w = b.build().map_err(|_| "the window could not be made".to_string())?;
    let ev_app = app.clone();
    let remote = matches!(site, Site::Other { .. });
    w.on_window_event(move |e| {
        if let WindowEvent::CloseRequested { .. } = e {
            // The plugin writes its file only when the app exits; a shell
            // that is later killed would forget the window otherwise. Saved
            // while the window still exists, so its size can be read.
            let _ = ev_app.save_window_state(state_flags());
            if remote {
                // Until the user asks for it again, no window comes by itself.
                ev_app.state::<Shell>().want_window.store(false, Ordering::SeqCst);
            }
            first_close_notice(&ev_app, remote);
        }
    });
    Ok(w)
}

/// The first time the user closes the window: say where Job Hound went. A
/// computer that opens another one's Job Hound runs no searches.
fn first_close_notice(app: &AppHandle, remote: bool) {
    let shell = app.state::<Shell>();
    if shell.quitting() {
        return;
    }
    let shown = shell.settings.lock().map(|s| s.close_notice_shown).unwrap_or(true);
    shell.log("the window was closed; Job Hound keeps running in the tray");
    if shown {
        return;
    }
    shell.update_settings(|s| s.close_notice_shown = true);
    let place = if cfg!(target_os = "macos") { "in the menu bar" } else { "in the tray by the clock (it may be under the ^ arrow)" };
    let why = if remote { "" } else { " so your scheduled searches can run" };
    notify(app, &format!("Job Hound is still running{why}. Find it {place} to open it again or to quit."));
}

/// Only http and https addresses get here (nav.rs); anything else could
/// start a program.
fn open_in_browser(app: &AppHandle, url: &Url) {
    if !matches!(url.scheme(), "http" | "https") || !browser_allowed(app) {
        return;
    }
    let app = app.clone();
    let url = url.to_string();
    let _ = thread::Builder::new().name("open-browser".into()).spawn(move || {
        app.state::<Shell>().log("opening a link in the default browser");
        launch(&app, &url);
    });
}

/// The tray's "Open in browser": while the server runs, Job Hound in the
/// default browser, let in through a fresh one-time link (it stays let in
/// for 30 days); otherwise what Open does. Safe to call on the main thread
/// (the work moves off it).
#[cfg(windows)]
pub fn browser_requested(app: &AppHandle) {
    match app.state::<Shell>().phase() {
        Phase::Running { port, .. } => browser_let_in(app, port, None, nav::server_url(port)),
        _ => show_requested(app),
    }
}

/// Job Hound's page `to` in the default browser, let in to this app's
/// server on `port` through a fresh one-time link: the tray's Open in
/// browser, and a new window the page opens on its own server. Counted
/// against the same limit as every link the shell hands the browser.
/// Without a usable run.json, `plain_url` instead: a browser let in before
/// still gets in there, and another gets the page that says how.
fn browser_let_in(app: &AppHandle, port: u16, to: Option<String>, plain_url: Url) {
    if !browser_allowed(app) {
        return;
    }
    let app = app.clone();
    let _ = thread::Builder::new().name("open-browser".into()).spawn(move || {
        let shell = app.state::<Shell>();
        let url = match shell.open_address(port, to.as_deref()) {
            Ok(url) => {
                shell.log("opening Job Hound in the default browser through a one-time link");
                url
            }
            Err(why) => {
                shell.log(&format!("opening Job Hound in the default browser without a one-time link: {}", why.why()));
                plain_url
            }
        };
        launch(&app, url.as_str());
    });
}

/// Whether the default browser may be given one more address now: at most
/// a few in a row and ten a minute (nav::Limit). The web view leaves popup
/// blocking to the host, and a script must not be able to fill the user's
/// own browser with tabs.
fn browser_allowed(app: &AppHandle) -> bool {
    let shell = app.state::<Shell>();
    let allowed = shell.browser_limit.lock().map(|mut l| l.allow(Instant::now())).unwrap_or(Err(0));
    if let Err(n) = allowed {
        if nav::worth_a_line(n) {
            shell.log(&format!(
                "refused to open a link in the default browser: more than {} in {} s or {} a minute ({n} refused so far)",
                nav::LIMIT_BURST,
                nav::LIMIT_BURST_WINDOW.as_secs(),
                nav::LIMIT_PER_MINUTE
            ));
        }
        return false;
    }
    true
}

/// Hand `url` to the default browser. A failure is logged in fixed words:
/// off Windows the opener's error holds its command line, the address too.
fn launch(app: &AppHandle, url: &str) {
    if app.opener().open_url(url, None::<&str>).is_err() {
        app.state::<Shell>().log("the default browser could not be opened");
    }
}

/// A download the page asked for in a new window (`?download=...`): the page
/// itself follows it as a download link, so it is saved like any other and
/// the page stays where it is.
fn download_in_page(app: &AppHandle, url: &Url) {
    let Some(w) = main_window(app) else { return };
    let href = serde_json::to_string(url.as_str()).unwrap_or_else(|_| "\"\"".into());
    let js = format!(
        "(() => {{ const a = document.createElement('a'); a.href = {href}; a.download = ''; a.rel = 'noopener'; a.style.display = 'none'; document.body.appendChild(a); a.click(); a.remove(); }})();"
    );
    if let Err(e) = w.eval(js) {
        app.state::<Shell>().log(&format!("could not start the download: {e}"));
    }
}

fn on_download(app: &AppHandle, event: DownloadEvent<'_>) -> bool {
    let shell = app.state::<Shell>();
    match event {
        DownloadEvent::Requested { destination, .. } => {
            let allowed = shell.download_limit.lock().map(|mut l| l.allow(Instant::now())).unwrap_or(Err(0));
            if let Err(n) = allowed {
                if nav::worth_a_line(n) {
                    shell.log(&format!(
                        "refused a download: more than {} in {} s or {} a minute ({n} refused so far)",
                        nav::LIMIT_BURST,
                        nav::LIMIT_BURST_WINDOW.as_secs(),
                        nav::LIMIT_PER_MINUTE
                    ));
                }
                return false;
            }
            let target = nav::download_target(destination, shell.dirs.downloads.as_deref(), |p| p.exists());
            if let Some(dir) = target.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            // No file names in the log: they may name a role or a person.
            shell.log("download started");
            *destination = target;
            true
        }
        DownloadEvent::Finished { path, success, .. } => {
            match (success, path) {
                (true, Some(path)) => {
                    shell.log("download saved");
                    notify_as(app, &format!("Saved {}", path.display()), "Saved a download");
                }
                _ => {
                    shell.log("a download did not finish");
                    notify(app, "A download did not finish.");
                }
            }
            true
        }
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_labels() {
        assert!(is_shell_label("shell-1"));
        assert!(is_shell_label("shell-42"));
        assert!(!is_shell_label("shell-"));
        assert!(!is_shell_label("shell-x"));
        assert!(!is_shell_label("main"));
        assert!(!is_shell_label("main-shell-1"));
    }

    #[test]
    fn closing_a_page_keeps_windows_away_only_while_one_would_come_by_itself() {
        use crate::connect::Trouble;
        use crate::shell::Remote;
        // While this computer's server starts.
        assert!(closed_for_good(STARTING_PAGE, &Phase::Starting, false));
        assert!(closed_for_good(STARTING_PAGE, &Phase::Restarting, false));
        assert!(!closed_for_good(CONNECT_PAGE, &Phase::Starting, false), "the app still comes");
        // While the main computer is away, or its address is missing.
        for r in [Remote::Looking, Remote::Away(Trouble::Nothing), Remote::NoAddress] {
            assert!(closed_for_good(UNREACHABLE_PAGE, &Phase::Remote(r), false));
            assert!(closed_for_good(CONNECT_PAGE, &Phase::Remote(r), false));
        }
        // The app is open behind the connect page.
        assert!(!closed_for_good(CONNECT_PAGE, &Phase::Remote(Remote::Open), true));
        assert!(!closed_for_good(CONNECT_PAGE, &Phase::Running { port: 8787, owned: true }, true));
        assert!(!closed_for_good(PROBLEM_PAGE, &Phase::Problem(Problem { message: String::new(), lines: vec![], own: false }), false));
    }

    #[test]
    fn the_local_origin_is_the_platforms_tauri_origin() {
        let o = local_origin();
        if cfg!(windows) {
            assert_eq!(o.as_str(), "http://tauri.localhost/");
        } else {
            assert_eq!(o.as_str(), "tauri://localhost/");
        }
    }
}
