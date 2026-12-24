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
//! - `shell-<n>`: the shell's own pages from its bundled files, "Starting
//!   Job Hound…" and the problem page. Only these windows may call the three
//!   problem-page commands (capabilities/shell-pages.json). A new one is
//!   made for each page, so the problem's details can be handed over before
//!   the page's own script runs, and labels are never reused.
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
//! No log line holds a one-time address: errors from sending the window or
//! the browser somewhere are logged in fixed words.

use std::sync::atomic::Ordering;
use std::thread;
use std::time::Instant;

use tauri::webview::{DownloadEvent, NewWindowResponse, PermissionKind, PermissionResponse};
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_window_state::{AppHandleExt, StateFlags, WindowExt};

use crate::nav::{self, Nav, NewWindow};
use crate::shell::{notify, notify_as, Phase, Problem, Shell};

pub const MAIN: &str = "main";
const SHELL_PREFIX: &str = "shell-";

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

fn showing(w: &WebviewWindow, page: &str) -> bool {
    w.url().is_ok_and(|u| u.path().ends_with(page))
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
        Phase::Problem(p) => show_problem(app, &p),
    }
}

/// Show the app: the main window on http://127.0.0.1:<port>/, made if
/// needed; the shell's own windows go.
pub fn open_main(app: &AppHandle, port: u16) -> Result<(), String> {
    let shell = app.state::<Shell>();
    let _ui = shell.ui.lock().map_err(|_| "window lock poisoned".to_string())?;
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
        None => build_main(app, port).map(|w| {
            // Size, position and maximised as last time (if that place is
            // still on a screen), then shown: no jump from a default place.
            // On the main thread: the plugin holds its own lock while it asks
            // the window things, and the main thread takes that lock too.
            let _ = app.run_on_main_thread(move || {
                let _ = w.restore_state(state_flags());
                bring_forward(&w);
            });
        }),
    };
    for w in shell_windows(app) {
        let _ = w.destroy();
    }
    if result.is_ok() {
        // After a start in the tray only, an update's question waits for this.
        crate::updater::window_shown(app);
    }
    result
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
    shell_windows(app).iter().any(|w| showing(w, "starting.html"))
}

pub fn show_starting(app: &AppHandle) {
    let shell = app.state::<Shell>();
    let Ok(_ui) = shell.ui.lock() else { return };
    let existing = shell_windows(app);
    if let Some(w) = existing.iter().find(|w| showing(w, "starting.html")) {
        bring_forward(w);
        return;
    }
    if let Err(e) = build_shell(app, "starting.html", None, 460.0, 300.0) {
        shell.log(&format!("could not show the starting page: {e}"));
    }
    for w in existing {
        let _ = w.destroy();
    }
}

/// The problem page, in place of every other window. Shown even after
/// --hidden: Job Hound never fails to start silently.
pub fn show_problem(app: &AppHandle, problem: &Problem) {
    let shell = app.state::<Shell>();
    let Ok(_ui) = shell.ui.lock() else { return };
    shell.want_window.store(true, Ordering::SeqCst);
    let existing = shell_windows(app);
    if existing.len() == 1 && showing(&existing[0], "problem.html") {
        bring_forward(&existing[0]);
        return;
    }
    let data = serde_json::json!({ "message": problem.message, "lines": problem.lines });
    // serde_json's output is a valid JavaScript literal; the page shows it as text.
    let script = format!("Object.defineProperty(window, '__JH_PROBLEM__', {{ value: Object.freeze({data}) }});");
    if let Err(e) = build_shell(app, "problem.html", Some(script), 680.0, 520.0) {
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

fn build_shell(app: &AppHandle, page: &str, script: Option<String>, width: f64, height: f64) -> Result<WebviewWindow, String> {
    let shell = app.state::<Shell>();
    let n = shell.shell_windows.fetch_add(1, Ordering::SeqCst) + 1;
    let label = format!("{SHELL_PREFIX}{n}");
    let local = local_origin();
    let nav_app = app.clone();
    let mut b = WebviewWindowBuilder::new(app, &label, WebviewUrl::App(page.into()))
        .title("Job Hound")
        .inner_size(width, height)
        .min_inner_size(360.0, 240.0)
        .center()
        .on_navigation(move |url| match nav::shell_navigation(url, &local) {
            Nav::Allow => true,
            Nav::Browser => {
                open_in_browser(&nav_app, url);
                false
            }
            // The shell's pages never go to the server, so never through a ticket.
            Nav::Refuse | Nav::Ticket => {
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
            // Closed by the user while starting: no window when it is ready.
            let shell = close_app.state::<Shell>();
            if matches!(shell.phase(), Phase::Starting | Phase::Restarting) {
                shell.want_window.store(false, Ordering::SeqCst);
            }
        }
    });
    bring_forward(&w);
    Ok(w)
}

fn build_main(app: &AppHandle, port: u16) -> Result<WebviewWindow, String> {
    let shell = app.state::<Shell>();
    let server = nav::server_url(port);
    shell.set_main_server(&server);
    let first_url = entry(&shell, port, None);
    // The rules read the server's address when they run, not when the window
    // was made: after a restart on another port the window follows it.
    let current = |app: &AppHandle, made: &Url| app.state::<Shell>().main_server().unwrap_or_else(|| made.clone());
    let nav_app = app.clone();
    let nav_made = server.clone();
    let new_app = app.clone();
    let new_made = server.clone();
    let dl_app = app.clone();
    let mut b = WebviewWindowBuilder::new(app, MAIN, WebviewUrl::External(first_url))
        .title("Job Hound")
        .inner_size(1280.0, 860.0)
        .min_inner_size(420.0, 480.0)
        .center()
        .visible(false)
        .on_navigation(move |url| match nav::main_navigation(url, &current(&nav_app, &nav_made)) {
            Nav::Allow => true,
            Nav::Browser => {
                open_in_browser(&nav_app, url);
                false
            }
            Nav::Refuse => {
                nav_app.state::<Shell>().log(&format!("refused a navigation in the window to a {}: address", url.scheme()));
                false
            }
            Nav::Ticket => {
                let_in_again(&nav_app, &current(&nav_app, &nav_made));
                false
            }
        })
        .on_new_window(move |url, _features| {
            let server = current(&new_app, &new_made);
            match nav::main_new_window(&url, &server) {
                NewWindow::Download => download_in_page(&new_app, &url),
                NewWindow::Browser => open_in_browser(&new_app, &url),
                NewWindow::Ticket => {
                    if let Some(port) = server.port_or_known_default() {
                        browser_let_in(&new_app, port, nav::place_of(&url, &server), url.clone());
                    }
                }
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
    if let Some(dir) = &shell.dirs.webview {
        b = b.data_directory(dir.clone());
    }
    // Fixed words: the builder's error may hold the window's address.
    let w = b.build().map_err(|_| "the window could not be made".to_string())?;
    let ev_app = app.clone();
    w.on_window_event(move |e| {
        if let WindowEvent::CloseRequested { .. } = e {
            // The plugin writes its file only when the app exits; a shell
            // that is later killed would forget the window otherwise. Saved
            // while the window still exists, so its size can be read.
            let _ = ev_app.save_window_state(state_flags());
            first_close_notice(&ev_app);
        }
    });
    Ok(w)
}

/// The first time the user closes the window: say where Job Hound went.
fn first_close_notice(app: &AppHandle) {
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
    notify(
        app,
        &format!("Job Hound is still running so your scheduled searches can run. Find it {place} to open it again or to quit."),
    );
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
    fn the_local_origin_is_the_platforms_tauri_origin() {
        let o = local_origin();
        if cfg!(windows) {
            assert_eq!(o.as_str(), "http://tauri.localhost/");
        } else {
            assert_eq!(o.as_str(), "tauri://localhost/");
        }
    }
}
