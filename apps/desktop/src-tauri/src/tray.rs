//! The tray icon. Left click: open the window. The menu, top to bottom
//! (order()):
//!
//! - Open Job Hound, and under it Open in browser (Windows);
//! - "Restart to update to <version>", once an update is downloaded;
//! - while this program opens another computer's Job Hound: "Connected to
//!   <address>" (only to read), Change address… and Use this computer on
//!   its own…; Open in browser is not there then, since another browser would need a pairing
//!   of its own;
//! - Start when I sign in (a check mark), and when this build updates itself
//!   (updater.rs) Update automatically (a check mark) and Check for updates;
//! - Connect to another computer…, while it uses its own list;
//! - Quit Job Hound.
//!
//! The menu follows a change while the program runs (follow()): the items
//! that no longer belong go and the others come, one menu all along.
//!
//! Open in browser opens Job Hound in the default browser through a fresh
//! one-time link (windows.rs): the server lets in only a browser Job Hound
//! opened itself, so its plain address would show a locked page there. It is
//! the one way the desktop app lets a browser in; nothing is put on the
//! clipboard. Only on Windows, the one system the desktop app is built for.

use std::sync::Mutex;

use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{App, AppHandle, Manager, Wry};

use crate::shell::Shell;
use crate::{supervisor, switch, updater, windows};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Entry {
    Open,
    Browser,
    Restart,
    ConnectedTo,
    /// The connect page, with the address there is filled in.
    Address,
    Own,
    SignIn,
    UpdateAuto,
    UpdateCheck,
    Connect,
    Line,
    Quit,
}

/// What decides which items the menu has.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Shows {
    /// Whether this system has Open in browser at all.
    pub browser: bool,
    /// This program opens another computer's Job Hound.
    pub connected: bool,
    /// This build updates itself.
    pub updates: bool,
    /// An update is ready.
    pub restart: bool,
}

/// The menu's items, top to bottom.
pub fn order(s: Shows) -> Vec<Entry> {
    use Entry::*;
    let all = [
        (Open, true),
        (Browser, s.browser && !s.connected),
        (Restart, s.updates && s.restart),
        (ConnectedTo, s.connected),
        (Address, s.connected),
        (Own, s.connected),
        (SignIn, true),
        (UpdateAuto, s.updates),
        (UpdateCheck, s.updates),
        (Connect, !s.connected),
        (Line, true),
        (Quit, true),
    ];
    all.into_iter().filter(|(_, shown)| *shown).map(|(entry, _)| entry).collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Change {
    Remove(Entry),
    Insert(Entry, usize),
}

/// How a menu that has `now` comes to have `want`. (Both in order()'s order,
/// so what stays never moves.)
pub fn changes(now: &[Entry], want: &[Entry]) -> Vec<Change> {
    let gone = now.iter().filter(|e| !want.contains(e)).map(|e| Change::Remove(*e));
    let come = want.iter().enumerate().filter(|(_, e)| !now.contains(e)).map(|(i, e)| Change::Insert(*e, i));
    gone.chain(come).collect()
}

/// The menu and its items, those not in it just now too.
pub struct Tray {
    menu: Menu<Wry>,
    items: Vec<(Entry, Box<dyn IsMenuItem<Wry> + Send + Sync>)>,
    connected_to: MenuItem<Wry>,
    restart: MenuItem<Wry>,
    has: Mutex<Has>,
}

struct Has {
    entries: Vec<Entry>,
    /// An update is ready (updater.rs).
    restart: bool,
}

pub fn build(app: &App) -> tauri::Result<()> {
    let handle = app.handle();
    let signed_in = sign_in::is_enabled(handle).unwrap_or(false);
    let open = MenuItem::with_id(app, "open", "Open Job Hound", true, None::<&str>)?;
    let browser = MenuItem::with_id(app, "open-browser", "Open in browser", true, None::<&str>)?;
    let restart = MenuItem::with_id(app, "update-restart", "Restart to update", true, None::<&str>)?;
    let connected_to = MenuItem::with_id(app, "connected-to", connected_text(&app.state::<Shell>()), false, None::<&str>)?;
    let address = MenuItem::with_id(app, "change-address", "Change address\u{2026}", true, None::<&str>)?;
    let own = MenuItem::with_id(app, "use-own", "Use this computer on its own\u{2026}", true, None::<&str>)?;
    let autostart = CheckMenuItem::with_id(app, "autostart", "Start when I sign in", true, signed_in, None::<&str>)?;
    let auto = CheckMenuItem::with_id(app, "update-auto", "Update automatically", true, updater::auto_on(handle), None::<&str>)?;
    let check_now = MenuItem::with_id(app, "update-check", "Check for updates", true, None::<&str>)?;
    let connect = MenuItem::with_id(app, "connect", "Connect to another computer\u{2026}", true, None::<&str>)?;
    let line = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Job Hound", true, None::<&str>)?;
    let items: Vec<(Entry, Box<dyn IsMenuItem<Wry> + Send + Sync>)> = vec![
        (Entry::Open, Box::new(open)),
        (Entry::Browser, Box::new(browser)),
        (Entry::Restart, Box::new(restart.clone())),
        (Entry::ConnectedTo, Box::new(connected_to.clone())),
        (Entry::Address, Box::new(address)),
        (Entry::Own, Box::new(own)),
        (Entry::SignIn, Box::new(autostart.clone())),
        (Entry::UpdateAuto, Box::new(auto.clone())),
        (Entry::UpdateCheck, Box::new(check_now)),
        (Entry::Connect, Box::new(connect)),
        (Entry::Line, Box::new(line)),
        (Entry::Quit, Box::new(quit)),
    ];
    let menu = Menu::new(app)?;
    let tray_menu = Tray { menu: menu.clone(), items, connected_to, restart, has: Mutex::new(Has { entries: vec![], restart: false }) };
    let entries = order(shows(handle, false));
    for entry in &entries {
        if let Some(item) = tray_menu.item(*entry) {
            menu.append(item)?;
        }
    }
    if let Ok(mut has) = tray_menu.has.lock() {
        has.entries = entries;
    }
    app.manage(tray_menu);

    let check = autostart.clone();
    let auto_check = auto.clone();
    let mut tray = TrayIconBuilder::with_id("job-hound")
        .tooltip("Job Hound")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "open" => windows::show_requested(app),
            #[cfg(windows)]
            "open-browser" => windows::browser_requested(app),
            "connect" | "change-address" => windows::connect_requested(app),
            "use-own" => switch::use_this_computer_from_the_tray(app),
            "quit" => supervisor::request_quit(app, "the tray menu"),
            "autostart" => {
                let shell = app.state::<Shell>();
                // The menu has already flipped the check mark: make it so.
                let want = check.is_checked().unwrap_or(false);
                let result = sign_in::set(app, want);
                let now = sign_in::is_enabled(app).unwrap_or(false);
                match result {
                    Ok(()) => shell.log(&format!("start when I sign in: {}", if now { "on" } else { "off" })),
                    Err(e) => shell.log(&format!("could not change \"start when I sign in\": {e}")),
                }
                let _ = check.set_checked(now);
            }
            "update-auto" => updater::set_auto(app, auto_check.is_checked().unwrap_or(true)),
            "update-check" => updater::check_now(app),
            "update-restart" => updater::restart_to_update(app, "the tray menu"),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                windows::show_requested(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

impl Tray {
    fn item(&self, entry: Entry) -> Option<&dyn IsMenuItem<Wry>> {
        self.items.iter().find(|(e, _)| *e == entry).map(|(_, item)| &**item as &dyn IsMenuItem<Wry>)
    }
}

fn shows(app: &AppHandle, restart: bool) -> Shows {
    Shows { browser: cfg!(windows), connected: app.state::<Shell>().connected(), updates: updater::available(app), restart }
}

/// Which computer this is connected to, as the menu says it.
fn connected_text(shell: &Shell) -> String {
    match shell.other_computer() {
        Some(Ok(there)) => format!("Connected to {}", there.short()),
        _ => "No main computer set".to_string(),
    }
}

/// Make the menu fit how things are now: after a change of whose Job Hound
/// this program opens. Off the main thread (menu changes wait for it).
pub fn follow(app: &AppHandle) {
    let Some(tray) = app.try_state::<Tray>() else { return };
    let Ok(mut has) = tray.has.lock() else { return };
    let _ = tray.connected_to.set_text(connected_text(&app.state::<Shell>()));
    let want = order(shows(app, has.restart));
    for change in changes(&has.entries, &want) {
        let result = match change {
            Change::Remove(e) => tray.item(e).map(|i| tray.menu.remove(i)),
            Change::Insert(e, at) => tray.item(e).map(|i| tray.menu.insert(i, at)),
        };
        if let Some(Err(e)) = result {
            app.state::<Shell>().log(&format!("the tray menu could not be changed ({change:?}): {e}"));
        }
    }
    has.entries = want;
}

/// "Restart to update to <version>" in the menu, with that text, or no such
/// item (updater.rs). Off the main thread.
pub fn offer_restart(app: &AppHandle, text: Option<&str>) {
    let Some(tray) = app.try_state::<Tray>() else { return };
    if let Some(text) = text {
        let _ = tray.restart.set_text(text);
    }
    if let Ok(mut has) = tray.has.lock() {
        has.restart = text.is_some();
    }
    follow(app);
}

/// "Start when I sign in", per platform (see autostart.rs).
mod sign_in {
    use super::AppHandle;

    #[cfg(windows)]
    pub fn is_enabled(app: &AppHandle) -> Result<bool, String> {
        crate::autostart::SignIn::for_this_user(&app.package_info().name).is_enabled().map_err(|e| e.to_string())
    }

    #[cfg(windows)]
    pub fn set(app: &AppHandle, on: bool) -> Result<(), String> {
        let entry = crate::autostart::SignIn::for_this_user(&app.package_info().name);
        let result = if on {
            std::env::current_exe().and_then(|exe| entry.enable(&crate::server::plain(exe)))
        } else {
            entry.disable()
        };
        result.map_err(|e| e.to_string())
    }

    #[cfg(not(windows))]
    pub fn is_enabled(app: &AppHandle) -> Result<bool, String> {
        use tauri_plugin_autostart::ManagerExt;
        app.autolaunch().is_enabled().map_err(|e| e.to_string())
    }

    #[cfg(not(windows))]
    pub fn set(app: &AppHandle, on: bool) -> Result<(), String> {
        use tauri_plugin_autostart::ManagerExt;
        let result = if on { app.autolaunch().enable() } else { app.autolaunch().disable() };
        result.map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::Entry::*;
    use super::*;

    const OWN: Shows = Shows { browser: true, connected: false, updates: true, restart: false };

    #[test]
    fn the_menu_of_a_computer_with_its_own_list() {
        assert_eq!(order(OWN), [Open, Browser, SignIn, UpdateAuto, UpdateCheck, Connect, Line, Quit]);
        assert_eq!(order(Shows { restart: true, ..OWN }), [Open, Browser, Restart, SignIn, UpdateAuto, UpdateCheck, Connect, Line, Quit]);
        assert_eq!(order(Shows { updates: false, restart: true, ..OWN }), [Open, Browser, SignIn, Connect, Line, Quit]);
        assert_eq!(order(Shows { browser: false, updates: false, ..OWN }), [Open, SignIn, Connect, Line, Quit]);
    }

    #[test]
    fn the_menu_of_a_connected_computer() {
        let there = Shows { connected: true, ..OWN };
        assert_eq!(order(there), [Open, ConnectedTo, Address, Own, SignIn, UpdateAuto, UpdateCheck, Line, Quit]);
        assert_eq!(order(Shows { restart: true, ..there }), [Open, Restart, ConnectedTo, Address, Own, SignIn, UpdateAuto, UpdateCheck, Line, Quit]);
        assert_eq!(order(Shows { updates: false, ..there }), [Open, ConnectedTo, Address, Own, SignIn, Line, Quit]);
    }

    #[test]
    fn any_menu_becomes_any_other() {
        let all: Vec<Shows> = (0..16)
            .map(|n| Shows { browser: n & 1 > 0, connected: n & 2 > 0, updates: n & 4 > 0, restart: n & 8 > 0 })
            .collect();
        for from in &all {
            for to in &all {
                let mut menu = order(*from);
                for change in changes(&order(*from), &order(*to)) {
                    match change {
                        Change::Remove(e) => menu.retain(|x| *x != e),
                        Change::Insert(e, at) => menu.insert(at, e),
                    }
                }
                assert_eq!(menu, order(*to), "{from:?} to {to:?}");
            }
        }
        assert_eq!(changes(&order(OWN), &order(OWN)), []);
    }
}
