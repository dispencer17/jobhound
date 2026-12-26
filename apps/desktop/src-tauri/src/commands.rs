//! The commands the shell offers a page, all for its own pages:
//!
//! - the problem page: Try again, Open the log folder, Quit, and Use this
//!   computer on its own when desktop.json cannot be read;
//! - the connect page: Connect, Cancel (also while Connect is under way),
//!   and Use this computer on its own when the address saved is no good
//!   (there is no app to go back to);
//! - the page that says the main computer cannot be reached: how it stands,
//!   Try again, Change address, Use this computer on its own.
//!
//! capabilities/shell-pages.json grants them to the shell's own windows
//! (labelled shell-<n>) and to no other window or origin; each command also
//! checks for itself that it was called from one of those windows, showing
//! the shell's own page that has a use for it.

use std::sync::atomic::Ordering;

use serde_json::{json, Value};
use tauri::{AppHandle, Manager, Webview};
use tauri_plugin_opener::OpenerExt;

use crate::connect::{Net, Trouble};
use crate::nav;
use crate::shell::{Msg, Phase, Remote, Shell};
use crate::windows::{CONNECT_PAGE, PROBLEM_PAGE, UNREACHABLE_PAGE};
use crate::{supervisor, switch, windows};

fn from_a_shell_page(webview: &Webview, pages: &[&str]) -> Result<(), String> {
    let local = windows::local_origin();
    if windows::is_shell_label(webview.label()) && webview.url().is_ok_and(|u| nav::is_page(&u, &local, pages)) {
        Ok(())
    } else {
        Err("Not allowed here.".into())
    }
}

#[tauri::command]
pub fn retry(app: AppHandle, webview: Webview) -> Result<(), String> {
    from_a_shell_page(&webview, &[PROBLEM_PAGE, UNREACHABLE_PAGE])?;
    let shell = app.state::<Shell>();
    let sent = shell.to_supervisor.lock().map(|tx| tx.send(Msg::Retry).is_ok()).unwrap_or(false);
    if sent {
        Ok(())
    } else {
        Err(switch::CLOSING.into())
    }
}

#[tauri::command]
pub fn open_log_folder(app: AppHandle, webview: Webview) -> Result<(), String> {
    from_a_shell_page(&webview, &[PROBLEM_PAGE])?;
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
    from_a_shell_page(&webview, &[PROBLEM_PAGE])?;
    supervisor::request_quit(&app, "the problem page");
    Ok(())
}

/// The connect page's Connect (switch::connect). It asks another computer
/// and maybe the user, so it runs on a thread of its own.
#[tauri::command]
pub async fn connect(app: AppHandle, webview: Webview, address: String, code: String, anyway: bool) -> Result<Value, String> {
    from_a_shell_page(&webview, &[CONNECT_PAGE])?;
    tauri::async_runtime::spawn_blocking(move || switch::connect(&app, &address, &code, anyway))
        .await
        .unwrap_or_else(|_| Err("Something went wrong in Job Hound. Try again.".into()))
}

#[tauri::command]
pub fn cancel_connect(app: AppHandle, webview: Webview) -> Result<(), String> {
    from_a_shell_page(&webview, &[CONNECT_PAGE])?;
    if !switch::stop_connecting(&app.state::<Shell>()) {
        return Err(switch::TOO_LATE.into());
    }
    windows::connect_cancelled(&app);
    Ok(())
}

#[tauri::command]
pub fn change_address(app: AppHandle, webview: Webview) -> Result<(), String> {
    from_a_shell_page(&webview, &[UNREACHABLE_PAGE])?;
    windows::connect_requested(&app);
    Ok(())
}

/// It asks the user first, so it runs on a thread of its own.
#[tauri::command]
pub async fn use_this_computer(app: AppHandle, webview: Webview) -> Result<(), String> {
    from_a_shell_page(&webview, &[UNREACHABLE_PAGE, CONNECT_PAGE, PROBLEM_PAGE])?;
    tauri::async_runtime::spawn_blocking(move || switch::use_this_computer(&app, "a page of the program"))
        .await
        .unwrap_or_else(|_| Err("Something went wrong in Job Hound. Try again.".into()))
}

/// How it stands with the main computer, for the page that says it cannot be
/// reached: { state: "looking" | "away" | "off" | "home" | "else", address,
/// network: "tailscale" | "home" | "either", looks }.
#[tauri::command]
pub fn main_computer(app: AppHandle, webview: Webview) -> Result<Value, String> {
    from_a_shell_page(&webview, &[UNREACHABLE_PAGE])?;
    let shell = app.state::<Shell>();
    let there = shell.other_computer().and_then(Result::ok);
    Ok(json!({
        "state": state_word(&shell.phase()),
        "address": there.as_ref().map(|a| a.with_port()).unwrap_or_default(),
        "network": network_word(there.and_then(|a| a.net())),
        "looks": shell.looks.load(Ordering::SeqCst),
    }))
}

fn state_word(phase: &Phase) -> &'static str {
    match phase {
        Phase::Remote(Remote::Away(Trouble::SomethingElse)) => "else",
        // This computer's side, so nothing to check on the main one.
        Phase::Remote(Remote::Away(Trouble::TailscaleOff)) => "off",
        Phase::Remote(Remote::Away(Trouble::NotAccepted)) => "home",
        Phase::Remote(Remote::Away(_)) => "away",
        _ => "looking",
    }
}

/// The network an address belongs to; a name may stand for either.
fn network_word(net: Option<Net>) -> &'static str {
    match net {
        Some(Net::Tailscale) => "tailscale",
        Some(Net::Home) => "home",
        None => "either",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_page_says_what_stands_in_the_way() {
        assert_eq!(state_word(&Phase::Remote(Remote::Looking)), "looking");
        assert_eq!(state_word(&Phase::Remote(Remote::Open)), "looking");
        assert_eq!(state_word(&Phase::Remote(Remote::Away(Trouble::SomethingElse))), "else");
        assert_eq!(state_word(&Phase::Remote(Remote::Away(Trouble::TailscaleOff))), "off");
        assert_eq!(state_word(&Phase::Remote(Remote::Away(Trouble::NotAccepted))), "home");
        for t in [Trouble::Nothing, Trouble::NoPage, Trouble::NotFound, Trouble::Elsewhere, Trouble::Own, Trouble::Astray] {
            assert_eq!(state_word(&Phase::Remote(Remote::Away(t))), "away", "{t:?}");
        }
    }

    #[test]
    fn a_name_may_stand_for_either_network() {
        let network = |text: &str| network_word(crate::connect::Address::parse(text).unwrap().net());
        assert_eq!(network("100.64.0.10"), "tailscale");
        assert_eq!(network("192.168.1.20"), "home");
        assert_eq!(network("main-pc"), "either");
    }
}
