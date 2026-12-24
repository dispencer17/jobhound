//! The only three commands the shell offers a page, all for the problem
//! page: Try again, Open the log folder, Quit. capabilities/shell-pages.json
//! grants them to the shell's own windows (labelled shell-<n>) and to no
//! other window or origin; each command also checks for itself that it was
//! called from one of those windows showing the shell's own page.

use tauri::{AppHandle, Manager, Webview};
use tauri_plugin_opener::OpenerExt;

use crate::nav;
use crate::shell::{Msg, Shell};
use crate::{supervisor, windows};

fn from_a_shell_page(webview: &Webview) -> Result<(), String> {
    let local = windows::local_origin();
    if windows::is_shell_label(webview.label()) && webview.url().is_ok_and(|u| nav::same_origin(&u, &local)) {
        Ok(())
    } else {
        Err("Not allowed here.".into())
    }
}

#[tauri::command]
pub fn retry(app: AppHandle, webview: Webview) -> Result<(), String> {
    from_a_shell_page(&webview)?;
    let shell = app.state::<Shell>();
    let sent = shell.to_supervisor.lock().map(|tx| tx.send(Msg::Retry).is_ok()).unwrap_or(false);
    if sent {
        Ok(())
    } else {
        Err("Job Hound is closing.".into())
    }
}

#[tauri::command]
pub fn open_log_folder(app: AppHandle, webview: Webview) -> Result<(), String> {
    from_a_shell_page(&webview)?;
    let shell = app.state::<Shell>();
    let log = shell.server_log_path().to_path_buf();
    let result = if log.is_file() {
        app.opener().reveal_item_in_dir(&log)
    } else {
        app.opener().open_path(shell.dirs.logs.to_string_lossy(), None::<&str>)
    };
    result.map_err(|e| format!("The log folder could not be opened: {e}"))
}

#[tauri::command]
pub fn quit(app: AppHandle, webview: Webview) -> Result<(), String> {
    from_a_shell_page(&webview)?;
    supervisor::request_quit(&app, "the problem page");
    Ok(())
}
