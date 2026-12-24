//! The tray icon. Left click: open the window. Menu: Open Job Hound, Open in
//! browser (Windows), Start when I sign in (a check mark), Quit Job Hound.
//! When this build updates itself (updater.rs), also Update automatically (a
//! check mark) and Check for updates, and, once an update is downloaded,
//! "Restart to update to <version>" under the two Open items.
//!
//! Open in browser opens Job Hound in the default browser through a fresh
//! one-time link (windows.rs): the server lets in only a browser Job Hound
//! opened itself, so its plain address would show a locked page there. It is
//! the one way the desktop app lets a browser in; nothing is put on the
//! clipboard. Only on Windows, the one system the desktop app is built for.

use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{App, AppHandle, Manager, Wry};

use crate::shell::Shell;
use crate::{supervisor, updater, windows};

pub fn build(app: &App) -> tauri::Result<()> {
    let handle = app.handle();
    let signed_in = sign_in::is_enabled(handle).unwrap_or(false);
    let open = MenuItem::with_id(app, "open", "Open Job Hound", true, None::<&str>)?;
    #[cfg(windows)]
    let browser = MenuItem::with_id(app, "open-browser", "Open in browser", true, None::<&str>)?;
    let autostart = CheckMenuItem::with_id(app, "autostart", "Start when I sign in", true, signed_in, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Job Hound", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let updates = updater::available(handle);
    let auto = CheckMenuItem::with_id(app, "update-auto", "Update automatically", true, updater::auto_on(handle), None::<&str>)?;
    let check_now = MenuItem::with_id(app, "update-check", "Check for updates", true, None::<&str>)?;
    let mut items: Vec<&dyn IsMenuItem<Wry>> = vec![&open];
    #[cfg(windows)]
    items.push(&browser);
    // The restart item, when an update is ready, goes under the Open items.
    let restart_at = items.len();
    items.push(&autostart);
    if updates {
        items.extend([&auto as &dyn IsMenuItem<Wry>, &check_now]);
    }
    items.extend([&separator as &dyn IsMenuItem<Wry>, &quit]);
    let menu = Menu::with_items(app, &items)?;
    if updates {
        // Made now, put in the menu when an update is ready.
        let restart = MenuItem::with_id(app, "update-restart", "Restart to update", true, None::<&str>)?;
        updater::set_menu(handle, updater::UpdateMenu { menu: menu.clone(), restart, restart_at });
    }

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
