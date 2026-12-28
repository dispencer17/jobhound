//! Where each window may go, and what happens to everything else.
//!
//! The main window shows the server's own page and stays on the server's
//! origin (http://127.0.0.1:<port>). A link to any other http or https
//! address, whether followed in place, with target=_blank or with
//! window.open, opens in the user's default browser and the window stays
//! put. A new-window request for the server's own address goes to the
//! default browser through a fresh one-time link (`/open/<ticket>?to=`),
//! since the server lets in only a browser Job Hound opened itself, except
//! a download (`?download=...`, or a blob from the page), which is saved in
//! place. The server's bare `/open` ("Try again" on its locked and link
//! pages, the app's locked chip) is not loaded in the window: the window is
//! sent through a fresh one-time link instead. Every other scheme (file:,
//! data:, javascript:, mailto:, the shell's own tauri pages, ...) is
//! refused.
//!
//! One address of the server's own origin is the shell's: `/desktop/connect`,
//! where the walk-through's link for a second computer goes. The server has
//! no such page. It is not loaded; the shell opens its connect page.
//!
//! Two more are the shell's, on whichever server the main window shows:
//! `/desktop/update-restart` and `/desktop/update-check`, where the page's
//! update card and its Check for updates go (updater.rs). They carry nothing:
//! the most a page can do with them is what the tray menu offers, install the
//! update that was already downloaded and checked, or look for one.
//!
//! A main window made for another computer's Job Hound (connect.rs) stays on
//! that one address (remote_navigation). Other sites open in the default
//! browser and downloads are saved as above, but nothing of this computer's
//! server is there for it: no one-time link is ever made for it, `/open` is
//! refused, `/desktop/connect` means nothing, and a new window on its own
//! address is refused unless it is a download.
//!
//! The shell's own windows show only the shell's pages.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use tauri::Url;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Nav {
    /// Let the window go there.
    Allow,
    /// Refuse it in the window and open it in the default browser.
    Browser,
    /// Refuse it.
    Refuse,
    /// The bare `/open` of the server's: refuse it, and send the window
    /// through a fresh one-time link instead.
    Ticket,
    /// `/desktop/connect` of the server's: refuse it, and open the shell's
    /// connect page.
    Connect,
    /// The page's "Restart now": refuse it, and restart to update.
    UpdateRestart,
    /// The page's "Check for updates": refuse it, and check.
    UpdateCheck,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NewWindow {
    /// Save it as a download from the main window.
    Download,
    /// Open it in the default browser.
    Browser,
    /// A page of the server's: open it in the default browser through a
    /// fresh one-time link.
    Ticket,
    /// `/desktop/connect` of the server's: open the shell's connect page.
    Connect,
    /// Refuse it.
    Refuse,
}

/// The path on the server's origin that means the shell's connect page.
pub const CONNECT_PATH: &str = "/desktop/connect";
/// The paths on the shown server's origin that mean the shell's updates.
pub const UPDATE_RESTART_PATH: &str = "/desktop/update-restart";
pub const UPDATE_CHECK_PATH: &str = "/desktop/update-check";

/// http://127.0.0.1:<port>/
pub fn server_url(port: u16) -> Url {
    Url::parse(&format!("http://127.0.0.1:{port}/")).expect("a loopback URL parses")
}

/// Same scheme, host and port. A blob: URL counts as the origin it was made on.
pub fn same_origin(url: &Url, base: &Url) -> bool {
    if url.scheme() == "blob" {
        let (a, b) = (url.origin(), base.origin());
        return a.is_tuple() && a == b;
    }
    url.scheme() == base.scheme()
        && url.host_str().is_some()
        && url.host_str() == base.host_str()
        && url.port_or_known_default() == base.port_or_known_default()
}

/// An address the default browser may be given: http or https only, and not
/// one of the web view's internal hosts (`tauri.localhost`, `ipc.localhost`).
fn for_the_browser(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some_and(|h| !h.to_ascii_lowercase().ends_with(".localhost"))
}

pub fn main_navigation(url: &Url, server: &Url) -> Nav {
    if same_origin(url, server) {
        if is_bare_open(url) {
            Nav::Ticket
        } else if is_connect(url) {
            Nav::Connect
        } else {
            for_updates(url).unwrap_or(Nav::Allow)
        }
    } else if for_the_browser(url) {
        Nav::Browser
    } else {
        Nav::Refuse
    }
}

pub fn main_new_window(url: &Url, server: &Url) -> NewWindow {
    if same_origin(url, server) {
        if is_download(url) {
            NewWindow::Download
        } else if is_connect(url) {
            NewWindow::Connect
        } else if for_updates(url).is_some() {
            NewWindow::Refuse
        } else {
            NewWindow::Ticket
        }
    } else if for_the_browser(url) {
        NewWindow::Browser
    } else {
        NewWindow::Refuse
    }
}

/// The main window's rule while it shows another computer's Job Hound, at
/// `there`.
pub fn remote_navigation(url: &Url, there: &Url) -> Nav {
    if same_origin(url, there) {
        if is_open(url) {
            Nav::Refuse
        } else {
            for_updates(url).unwrap_or(Nav::Allow)
        }
    } else if for_the_browser(url) {
        Nav::Browser
    } else {
        Nav::Refuse
    }
}

pub fn remote_new_window(url: &Url, there: &Url) -> NewWindow {
    if same_origin(url, there) {
        if !is_open(url) && is_download(url) {
            NewWindow::Download
        } else {
            NewWindow::Refuse
        }
    } else if for_the_browser(url) {
        NewWindow::Browser
    } else {
        NewWindow::Refuse
    }
}

/// Where a window (or a browser) that is let in again goes back to: the
/// path and query of `url` when it is a page of the server's other than its
/// first page, the open page or a ticket address. The fragment is not kept:
/// the server takes a path and a query only.
pub fn place_of(url: &Url, server: &Url) -> Option<String> {
    if url.scheme() == "blob" || !same_origin(url, server) {
        return None;
    }
    let path = url.path();
    if path == "/open" || path.starts_with("/open/") {
        return None;
    }
    let place = match url.query() {
        Some(q) => format!("{path}?{q}"),
        None => path.to_string(),
    };
    (place != "/").then_some(place)
}

/// The server's bare `/open` (a query or fragment does not matter): what
/// "Try again" on its locked and link pages, and the app's locked chip, go
/// to. A browser is sent on from there to the app; the window gets a fresh
/// one-time link instead, which lets it in.
fn is_bare_open(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https") && url.path() == "/open"
}

fn is_download(url: &Url) -> bool {
    url.scheme() == "blob" || url.query_pairs().any(|(k, _)| k == "download")
}

/// `/open` and everything under it: how a server lets in the browsers of
/// its own computer. Another computer's window has no business there.
fn is_open(url: &Url) -> bool {
    url.scheme() != "blob" && (url.path() == "/open" || url.path().starts_with("/open/"))
}

fn is_connect(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https") && url.path() == CONNECT_PATH
}

/// What an address of the page's update card means, or None for any other.
fn for_updates(url: &Url) -> Option<Nav> {
    match (url.scheme(), url.path()) {
        ("http" | "https", UPDATE_RESTART_PATH) => Some(Nav::UpdateRestart),
        ("http" | "https", UPDATE_CHECK_PATH) => Some(Nav::UpdateCheck),
        _ => None,
    }
}

/// Whether `url` is one of the shell's own `pages` ("problem.html"), served
/// from `local`: which page is calling a command (commands.rs).
pub fn is_page(url: &Url, local: &Url, pages: &[&str]) -> bool {
    url.scheme() == local.scheme() && same_origin(url, local) && url.path().strip_prefix('/').is_some_and(|p| pages.contains(&p))
}

/// The shell's own windows: only the shell's pages (`local` is their origin).
pub fn shell_navigation(url: &Url, local: &Url) -> Nav {
    if same_origin(url, local) {
        Nav::Allow
    } else if for_the_browser(url) {
        Nav::Browser
    } else {
        Nav::Refuse
    }
}

/// How many browser launches (or downloads) may follow one another quickly,
/// and how many a minute. The web view turns its popup blocker off and
/// leaves the "did a person ask for this?" check to the host; the shell has
/// no such signal, so a script in the page could otherwise open hundreds of
/// tabs in the user's own browser, or save file after file to Downloads.
pub const LIMIT_BURST: usize = 3;
pub const LIMIT_BURST_WINDOW: Duration = Duration::from_secs(5);
pub const LIMIT_PER_MINUTE: usize = 10;
const MINUTE: Duration = Duration::from_secs(60);

/// At most LIMIT_BURST in any 5 s and LIMIT_PER_MINUTE in any minute.
#[derive(Debug, Default)]
pub struct Limit {
    times: VecDeque<Instant>,
    refused: u64,
}

impl Limit {
    pub fn new() -> Self {
        Limit::default()
    }

    /// Ok when one more may go now; Err(how many were refused so far).
    pub fn allow(&mut self, now: Instant) -> Result<(), u64> {
        while self.times.front().is_some_and(|t| now.saturating_duration_since(*t) >= MINUTE) {
            self.times.pop_front();
        }
        let recent = self.times.iter().filter(|t| now.saturating_duration_since(**t) < LIMIT_BURST_WINDOW).count();
        if recent >= LIMIT_BURST || self.times.len() >= LIMIT_PER_MINUTE {
            self.refused += 1;
            return Err(self.refused);
        }
        self.times.push_back(now);
        Ok(())
    }
}

/// A window's pass, from the one-time link it last went through, is good for
/// 30 days. From this age on, opening Job Hound from the tray sends the
/// window through a fresh link instead of only bringing it forward, so a
/// window left open for weeks is not shut out in the middle of use.
pub const PASS_RENEW_AFTER_S: u64 = 25 * 24 * 60 * 60;

/// Whether a window let in at `let_in_at_s` (seconds since 1970) is due a
/// fresh link at `now_s`. Not when either time is unknown, or the clock now
/// reads earlier than then.
pub fn pass_due_for_renewal(let_in_at_s: Option<u64>, now_s: Option<u64>) -> bool {
    match (let_in_at_s, now_s) {
        (Some(at), Some(now)) => now >= at && now - at >= PASS_RENEW_AFTER_S,
        _ => false,
    }
}

/// Whether the n-th refusal gets a line in the log: the 1st, 10th, 100th, ...
pub fn worth_a_line(n: u64) -> bool {
    let mut p = 1;
    while p < n {
        p *= 10;
    }
    p == n
}

/// Where a download goes: the web view's suggested file name, in `dir` (the
/// Downloads folder unless a test chose another), with " (1)", " (2)", ...
/// added when a file of that name is already there.
pub fn download_target(suggested: &Path, dir: Option<&Path>, exists: impl Fn(&Path) -> bool) -> PathBuf {
    let name = suggested
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|n| !n.trim().is_empty())
        .unwrap_or_else(|| "download".to_string());
    let dir = dir.map(Path::to_path_buf).or_else(|| suggested.parent().map(Path::to_path_buf)).unwrap_or_default();
    let first = dir.join(&name);
    if !exists(&first) {
        return first;
    }
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name.as_str(), ""),
    };
    (1..10_000)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|p| !exists(p))
        .unwrap_or(first)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_pass_is_renewed_once_it_is_nearly_thirty_days_old() {
        let day = 24 * 60 * 60;
        let at = 1_797_508_800;
        assert!(!pass_due_for_renewal(Some(at), Some(at)));
        assert!(!pass_due_for_renewal(Some(at), Some(at + 25 * day - 1)));
        assert!(pass_due_for_renewal(Some(at), Some(at + 25 * day)));
        assert!(pass_due_for_renewal(Some(at), Some(at + 40 * day)));
        // A clock set back, or a time not known: nothing to renew.
        assert!(!pass_due_for_renewal(Some(at), Some(at - 10 * day)));
        assert!(!pass_due_for_renewal(None, Some(at)));
        assert!(!pass_due_for_renewal(Some(at), None));
    }

    fn u(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn the_main_window_stays_on_the_server() {
        let server = server_url(8787);
        assert_eq!(main_navigation(&u("http://127.0.0.1:8787/"), &server), Nav::Allow);
        assert_eq!(main_navigation(&u("http://127.0.0.1:8787/pair?x=1#top"), &server), Nav::Allow);
        assert_eq!(main_navigation(&u("blob:http://127.0.0.1:8787/0b9c-11"), &server), Nav::Allow);
    }

    #[test]
    fn other_web_addresses_go_to_the_browser() {
        let server = server_url(8787);
        for other in [
            "https://example.com/jobs/1",
            "http://example.com/",
            "http://127.0.0.1:8788/",
            "https://127.0.0.1:8787/",
            "http://localhost:8787/",
            "http://[::1]:8787/",
            "http://user:pw@example.com/",
        ] {
            assert_eq!(main_navigation(&u(other), &server), Nav::Browser, "{other}");
        }
    }

    #[test]
    fn every_other_scheme_is_refused() {
        let server = server_url(8787);
        for other in [
            "file:///C:/Windows/System32/calc.exe",
            "data:text/html,<b>x</b>",
            "javascript:alert(1)",
            "mailto:someone@example.com",
            "ftp://example.com/",
            "about:blank",
            "tauri://localhost/problem.html",
            "http://tauri.localhost/problem.html",
            "http://ipc.localhost/retry",
            "blob:https://example.com/abc",
            "ms-settings:privacy",
        ] {
            assert_eq!(main_navigation(&u(other), &server), Nav::Refuse, "{other}");
        }
    }

    #[test]
    fn new_windows() {
        let server = server_url(8787);
        assert_eq!(
            main_new_window(&u("http://127.0.0.1:8787/api/documents/resume.docx?download=Resume.docx"), &server),
            NewWindow::Download
        );
        assert_eq!(main_new_window(&u("blob:http://127.0.0.1:8787/abc"), &server), NewWindow::Download);
        // Any other page of the server's goes to the default browser through
        // a one-time link: the browser is not let in by the address alone.
        assert_eq!(main_new_window(&u("http://127.0.0.1:8787/api/documents/shot.png"), &server), NewWindow::Ticket);
        assert_eq!(main_new_window(&u("http://127.0.0.1:8787/"), &server), NewWindow::Ticket);
        assert_eq!(main_new_window(&u("http://127.0.0.1:8787/open"), &server), NewWindow::Ticket);
        // The same address on another port, or as localhost, is another site.
        assert_eq!(main_new_window(&u("http://127.0.0.1:8788/"), &server), NewWindow::Browser);
        assert_eq!(main_new_window(&u("http://localhost:8787/"), &server), NewWindow::Browser);
        assert_eq!(main_new_window(&u("https://example.com/posting"), &server), NewWindow::Browser);
        // ?download on another site is just a link.
        assert_eq!(main_new_window(&u("https://example.com/x?download=1"), &server), NewWindow::Browser);
        assert_eq!(main_new_window(&u("file:///C:/x"), &server), NewWindow::Refuse);
        assert_eq!(main_new_window(&u("javascript:void(0)"), &server), NewWindow::Refuse);
        assert_eq!(main_new_window(&u("about:blank"), &server), NewWindow::Refuse);
        assert_eq!(main_new_window(&u("http://tauri.localhost/problem.html"), &server), NewWindow::Refuse);
    }

    #[test]
    fn the_bare_open_in_the_window_is_a_fresh_ticket() {
        // "Try again" on the server's locked and link pages, and the app's
        // locked chip, go to /open; in the window the shell sends a ticket.
        let server = server_url(8787);
        for open in ["http://127.0.0.1:8787/open", "http://127.0.0.1:8787/open?x=1", "http://127.0.0.1:8787/open#top"] {
            assert_eq!(main_navigation(&u(open), &server), Nav::Ticket, "{open}");
        }
        // A ticket address itself, and anything else, is a page of the server.
        for page in [
            "http://127.0.0.1:8787/open/1.1797508860000.0123456789abcdef0123456789abcdef.a51c",
            "http://127.0.0.1:8787/open/x",
            "http://127.0.0.1:8787/open/",
            "http://127.0.0.1:8787/openx",
            "http://127.0.0.1:8787/OPEN",
            "http://127.0.0.1:8787/x/open",
            "http://127.0.0.1:8787/?open",
            "blob:http://127.0.0.1:8787/open",
        ] {
            assert_eq!(main_navigation(&u(page), &server), Nav::Allow, "{page}");
        }
        // /open of another origin is just another site.
        for other in ["http://127.0.0.1:8788/open", "http://localhost:8787/open", "https://example.com/open"] {
            assert_eq!(main_navigation(&u(other), &server), Nav::Browser, "{other}");
        }
    }

    #[test]
    fn the_walk_throughs_link_opens_the_connect_page_and_is_not_loaded() {
        let server = server_url(8787);
        for link in ["http://127.0.0.1:8787/desktop/connect", "http://127.0.0.1:8787/desktop/connect?x=1", "http://127.0.0.1:8787/desktop/connect#top"] {
            assert_eq!(main_navigation(&u(link), &server), Nav::Connect, "{link}");
            assert_eq!(main_new_window(&u(link), &server), NewWindow::Connect, "{link}");
        }
        for page in [
            "http://127.0.0.1:8787/desktop/connect/",
            "http://127.0.0.1:8787/desktop",
            "http://127.0.0.1:8787/desktop/connected",
            "http://127.0.0.1:8787/x/desktop/connect",
            "http://127.0.0.1:8787/?/desktop/connect",
            "blob:http://127.0.0.1:8787/desktop/connect",
        ] {
            assert_eq!(main_navigation(&u(page), &server), Nav::Allow, "{page}");
        }
        // On any other origin it is just another address.
        for other in ["http://127.0.0.1:8788/desktop/connect", "http://localhost:8787/desktop/connect", "https://example.com/desktop/connect"] {
            assert_eq!(main_navigation(&u(other), &server), Nav::Browser, "{other}");
        }
    }

    const THERE: &str = "http://100.64.0.10:8787/";

    #[test]
    fn the_update_card_reaches_the_shell_from_the_shown_server_only() {
        for (base, go) in [(server_url(8787), main_navigation as fn(&Url, &Url) -> Nav), (u(THERE), remote_navigation)] {
            let at = |path: &str| base.join(path).unwrap();
            assert_eq!(go(&at("/desktop/update-restart"), &base), Nav::UpdateRestart);
            assert_eq!(go(&at("/desktop/update-check"), &base), Nav::UpdateCheck);
            for other in ["/desktop/update-restart/", "/desktop/update", "/x/desktop/update-check", "/?/desktop/update-check"] {
                assert_eq!(go(&at(other), &base), Nav::Allow, "{other}");
            }
            assert_eq!(go(&u("https://example.com/desktop/update-restart"), &base), Nav::Browser);
        }
        assert_eq!(main_new_window(&u("http://127.0.0.1:8787/desktop/update-restart"), &server_url(8787)), NewWindow::Refuse);
        assert_eq!(remote_new_window(&u("http://100.64.0.10:8787/desktop/update-restart"), &u(THERE)), NewWindow::Refuse);
    }

    #[test]
    fn a_connected_window_stays_on_the_other_computers_address() {
        let there = u(THERE);
        for page in [
            "http://100.64.0.10:8787/",
            "http://100.64.0.10:8787/pair?code=123456",
            "http://100.64.0.10:8787/pair",
            "http://100.64.0.10:8787/#roles",
            "http://100.64.0.10:8787/openx",
            "blob:http://100.64.0.10:8787/0b9c-11",
            // Nothing special there: a page that server does not have.
            "http://100.64.0.10:8787/desktop/connect",
        ] {
            assert_eq!(remote_navigation(&u(page), &there), Nav::Allow, "{page}");
        }
        // Its port, its scheme, another name for it: other addresses. This
        // computer's own server too.
        for other in [
            "http://100.64.0.10:8788/",
            "http://100.64.0.10/",
            "https://100.64.0.10:8787/",
            "http://100.64.0.11:8787/",
            "http://main-pc:8787/",
            "http://100.64.0.10:8787@example.com/",
            "http://127.0.0.1:8787/",
            "http://localhost:8787/",
            "https://example.com/jobs/1",
        ] {
            assert_eq!(remote_navigation(&u(other), &there), Nav::Browser, "{other}");
        }
        for never in [
            "http://100.64.0.10:8787/open",
            "http://100.64.0.10:8787/open?x=1",
            "http://100.64.0.10:8787/open/",
            "http://100.64.0.10:8787/open/1.2.3.4",
            "file:///C:/Windows/System32/calc.exe",
            "data:text/html,<b>x</b>",
            "javascript:alert(1)",
            "mailto:someone@example.com",
            "about:blank",
            "tauri://localhost/connect.html",
            "http://tauri.localhost/connect.html",
            "http://ipc.localhost/connect",
            "blob:http://127.0.0.1:8787/abc",
            "ms-settings:privacy",
        ] {
            assert_eq!(remote_navigation(&u(never), &there), Nav::Refuse, "{never}");
        }
        // The name is the address, not the number behind it.
        let named = u("http://main-pc:8787/");
        assert_eq!(remote_navigation(&u("http://main-pc:8787/x"), &named), Nav::Allow);
        assert_eq!(remote_navigation(&u("http://MAIN-PC:8787/x"), &named), Nav::Allow);
        assert_eq!(remote_navigation(&u(THERE), &named), Nav::Browser);
    }

    #[test]
    fn a_connected_windows_new_windows() {
        let there = u(THERE);
        let at = |s: &str| remote_new_window(&u(s), &there);
        assert_eq!(at("http://100.64.0.10:8787/api/documents/resume.docx?download=Resume.docx"), NewWindow::Download);
        assert_eq!(at("blob:http://100.64.0.10:8787/abc"), NewWindow::Download);
        // Anything else there is refused: the default browser has no pairing.
        for refused in [
            "http://100.64.0.10:8787/",
            "http://100.64.0.10:8787/api/documents/shot.png",
            "http://100.64.0.10:8787/open",
            "http://100.64.0.10:8787/open?download=1",
            "http://100.64.0.10:8787/open/1.2.3.4?download",
            "http://100.64.0.10:8787/desktop/connect",
            "file:///C:/x",
            "javascript:void(0)",
            "about:blank",
            "http://tauri.localhost/connect.html",
        ] {
            assert_eq!(at(refused), NewWindow::Refuse, "{refused}");
        }
        assert_eq!(at("https://example.com/posting"), NewWindow::Browser);
        assert_eq!(at("https://example.com/x?download=1"), NewWindow::Browser);
        assert_eq!(at("http://127.0.0.1:8787/"), NewWindow::Browser);
    }

    #[test]
    fn a_page_is_known_by_its_whole_address() {
        for local in ["http://tauri.localhost/", "tauri://localhost/"] {
            let local = u(local);
            let page = |p: &str| local.join(p).unwrap();
            assert!(is_page(&page("connect.html"), &local, &["connect.html"]));
            assert!(is_page(&page("connect.html?x#y"), &local, &["unreachable.html", "connect.html"]));
            assert!(!is_page(&page("problem.html"), &local, &["connect.html"]));
            assert!(!is_page(&page("x/connect.html"), &local, &["connect.html"]));
            assert!(!is_page(&page("connect.html/"), &local, &["connect.html"]));
            assert!(!is_page(&page("connect.html"), &local, &[]));
            assert!(!is_page(&u("http://100.64.0.10:8787/connect.html"), &local, &["connect.html"]));
            assert!(!is_page(&u("http://127.0.0.1:8787/connect.html"), &local, &["connect.html"]));
        }
        assert!(!is_page(&u("blob:http://tauri.localhost/connect.html"), &u("http://tauri.localhost/"), &["connect.html"]));
    }

    #[test]
    fn the_place_kept_when_the_window_or_a_browser_is_let_in() {
        let server = server_url(8787);
        let at = |s: &str| place_of(&u(s), &server);
        assert_eq!(at("http://127.0.0.1:8787/"), None);
        assert_eq!(at("http://127.0.0.1:8787/#roles"), None);
        assert_eq!(at("http://127.0.0.1:8787/pair"), Some("/pair".into()));
        assert_eq!(at("http://127.0.0.1:8787/a/b?x=1&y=%20#z"), Some("/a/b?x=1&y=%20".into()));
        assert_eq!(at("http://127.0.0.1:8787/?tab=2"), Some("/?tab=2".into()));
        // Not the open page or a ticket address (a used ticket shows the link
        // page), and nowhere off the server.
        for none in [
            "http://127.0.0.1:8787/open",
            "http://127.0.0.1:8787/open/1.2.3.4",
            "http://127.0.0.1:8787/open/",
            "http://127.0.0.1:8788/pair",
            "https://example.com/pair",
            "blob:http://127.0.0.1:8787/abc",
            "http://tauri.localhost/problem.html",
        ] {
            assert_eq!(at(none), None, "{none}");
        }
    }

    #[test]
    fn the_shell_windows_stay_on_the_shell_pages() {
        for local in ["http://tauri.localhost/", "tauri://localhost/"] {
            let local = u(local);
            let page = local.join("problem.html").unwrap();
            assert_eq!(shell_navigation(&page, &local), Nav::Allow, "{page}");
            assert_eq!(shell_navigation(&u("http://127.0.0.1:8787/"), &local), Nav::Browser);
            assert_eq!(shell_navigation(&u("file:///C:/x"), &local), Nav::Refuse);
        }
        assert_eq!(shell_navigation(&u("https://tauri.localhost/problem.html"), &u("http://tauri.localhost/")), Nav::Refuse);
        assert_eq!(shell_navigation(&u("tauri://evil/problem.html"), &u("tauri://localhost/")), Nav::Refuse);
    }

    #[test]
    fn launches_are_limited_in_a_burst_and_per_minute() {
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        let mut l = Limit::new();
        // A script looping window.open: the first three go, the rest do not,
        // and the refusals are counted.
        assert_eq!(l.allow(at(0)), Ok(()));
        assert_eq!(l.allow(at(10)), Ok(()));
        assert_eq!(l.allow(at(20)), Ok(()));
        assert_eq!(l.allow(at(30)), Err(1));
        assert_eq!(l.allow(at(40)), Err(2));
        for i in 0..300 {
            assert!(l.allow(at(50 + i)).is_err());
        }
        // Once the burst window has passed, a click works again.
        assert_eq!(l.allow(at(5_100)), Ok(()));
        // Two links a few seconds apart always work...
        let mut l = Limit::new();
        for i in 0..LIMIT_PER_MINUTE as u64 {
            assert_eq!(l.allow(at(i * 2_000)), Ok(()), "launch {i}");
        }
        // ...but not more than ten a minute.
        assert!(l.allow(at(LIMIT_PER_MINUTE as u64 * 2_000)).is_err());
        assert_eq!(l.allow(at(61_000)), Ok(()), "the oldest has left the minute");
    }

    #[test]
    fn refusals_are_logged_sparingly() {
        let said: Vec<u64> = (1..=1200).filter(|n| worth_a_line(*n)).collect();
        assert_eq!(said, [1, 10, 100, 1000]);
    }

    #[test]
    fn download_names_never_overwrite() {
        let dir = Path::new("D");
        let taken = [dir.join("export.json"), dir.join("export (1).json"), dir.join("README")];
        let exists = |p: &Path| taken.iter().any(|t| t == p);
        let suggested = Path::new("C:/Users/x/Downloads/export.json");
        assert_eq!(download_target(suggested, Some(dir), exists), dir.join("export (2).json"));
        assert_eq!(download_target(Path::new("C:/d/README"), Some(dir), exists), dir.join("README (1)"));
        assert_eq!(download_target(Path::new("C:/d/new.pdf"), Some(dir), exists), dir.join("new.pdf"));
        assert_eq!(download_target(Path::new("C:/d/.hidden"), Some(dir), |_| false), dir.join(".hidden"));
        assert_eq!(
            download_target(Path::new("C:/d/.hidden"), Some(dir), |p| p == dir.join(".hidden")),
            dir.join(".hidden (1)")
        );
        // No folder chosen: the web view's own suggestion.
        assert_eq!(download_target(suggested, None, |_| false), Path::new("C:/Users/x/Downloads/export.json"));
        assert_eq!(download_target(Path::new(""), Some(dir), |_| false), dir.join("download"));
    }
}
