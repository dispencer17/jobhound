//! The questions the shell asks: "A task is still running. Quit anyway?"
//! (also before a restart to update); "Job Hound couldn't check whether a
//! task is running. Quit anyway?" (or "Restart to update anyway?") when the
//! server it started did not say how many tasks run; and "Job Hound <v> is
//! ready. Restart to update now?" (update.rs).
//!
//! Asked with rfd directly, not through tauri-plugin-dialog. That plugin puts
//! a script into every web view, the app's window included, that replaces
//! the page's own `alert` and `confirm` with ones that call the plugin. The
//! app's page may call no plugin (no capability names its window; see
//! capabilities/shell-pages.json), so in the
//! window `alert` showed nothing and `confirm` returned a promise, which an
//! `if (confirm(...))` takes as yes. Without the plugin the page keeps the
//! web view's own.

use std::sync::mpsc;

use tauri::AppHandle;

use crate::health::Probe;

pub const QUESTION: &str = "A task is still running. Quit anyway?";
pub const UNKNOWN_QUIT: &str = "Job Hound couldn't check whether a task is running. Quit anyway?";
pub const UNKNOWN_RESTART: &str = "Job Hound couldn't check whether a task is running. Restart to update anyway?";
pub const QUIT: &str = "Quit";
pub const KEEP_RUNNING: &str = "Keep running";
pub const RESTART_NOW: &str = "Restart now";
pub const LATER: &str = "Later";

/// What comes before quitting, or restarting to update, the server this app
/// started, from what it answered when asked for its task counts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Before {
    /// No task runs or waits, or no Job Hound answered: go ahead.
    Go,
    /// Tasks run or wait: ask QUESTION.
    Busy { running: u64, waiting: u64 },
    /// A Job Hound answered without its counts (the header that lets the
    /// shell see them could not be made, or was refused): a task may be
    /// running, so ask the question for unknown counts.
    Unknown,
}

pub fn before_quit(probe: &Probe) -> Before {
    match probe {
        Probe::JobHound(j) if !j.counted => Before::Unknown,
        Probe::JobHound(j) if j.running > 0 || j.waiting > 0 => Before::Busy { running: j.running, waiting: j.waiting },
        _ => Before::Go,
    }
}

/// Ask, and wait for the answer: (true to quit, the answer's name for the
/// log). Call it off the main thread (the question is made there, as the
/// dialog plugin did, which macOS needs). If it cannot be asked, the answer
/// is keep running.
pub fn quit_anyway(app: &AppHandle) -> (bool, &'static str) {
    match ask(app, QUESTION, rfd::MessageLevel::Warning, QUIT, KEEP_RUNNING) {
        Ok(answer) => (is_quit(&answer), answer_name(&answer)),
        Err(why) => (false, why),
    }
}

/// UNKNOWN_QUIT, with the same buttons and answers as quit_anyway.
pub fn quit_unknown(app: &AppHandle) -> (bool, &'static str) {
    match ask(app, UNKNOWN_QUIT, rfd::MessageLevel::Warning, QUIT, KEEP_RUNNING) {
        Ok(answer) => (is_quit(&answer), answer_name(&answer)),
        Err(why) => (false, why),
    }
}

/// UNKNOWN_RESTART: (true to restart, the answer's name for the log). If it
/// cannot be asked, the answer is later.
pub fn restart_unknown(app: &AppHandle) -> (bool, &'static str) {
    match ask(app, UNKNOWN_RESTART, rfd::MessageLevel::Warning, RESTART_NOW, LATER) {
        Ok(answer) => (is_restart(&answer), restart_answer_name(&answer)),
        Err(why) => (false, why),
    }
}

/// "Job Hound <v> is ready. Restart to update now?": (true to restart, the
/// answer's name for the log). Off the main thread, like quit_anyway. If it
/// cannot be asked, the answer is later.
pub fn restart_to_update(app: &AppHandle, question: &str) -> (bool, &'static str) {
    match ask(app, question, rfd::MessageLevel::Info, RESTART_NOW, LATER) {
        Ok(answer) => (is_restart(&answer), restart_answer_name(&answer)),
        Err(why) => (false, why),
    }
}

/// One question with two buttons, made on the main thread, answered here.
fn ask(app: &AppHandle, text: &str, level: rfd::MessageLevel, yes: &str, no: &str) -> Result<rfd::MessageDialogResult, &'static str> {
    let (tx, rx) = mpsc::channel();
    let (text, yes, no) = (text.to_string(), yes.to_string(), no.to_string());
    let asked = app.run_on_main_thread(move || {
        let answer = rfd::AsyncMessageDialog::new()
            .set_title("Job Hound")
            .set_description(text)
            .set_level(level)
            .set_buttons(rfd::MessageButtons::OkCancelCustom(yes, no))
            .show();
        let _ = std::thread::Builder::new().name("question".into()).spawn(move || {
            let _ = tx.send(tauri::async_runtime::block_on(answer));
        });
    });
    if asked.is_err() {
        return Err("the question could not be shown");
    }
    rx.recv().map_err(|_| "no answer came back")
}

/// Which answers mean restart now: its button (Linux reports Ok).
pub fn is_restart(answer: &rfd::MessageDialogResult) -> bool {
    match answer {
        rfd::MessageDialogResult::Ok | rfd::MessageDialogResult::Yes => true,
        rfd::MessageDialogResult::Custom(label) => label == RESTART_NOW,
        _ => false,
    }
}

pub fn restart_answer_name(answer: &rfd::MessageDialogResult) -> &'static str {
    match answer {
        a if is_restart(a) => "Restart now",
        rfd::MessageDialogResult::Custom(label) if label == LATER => "Later",
        _ => "closed without an answer",
    }
}

/// What the user did, in the words the log uses.
pub fn answer_name(answer: &rfd::MessageDialogResult) -> &'static str {
    match answer {
        a if is_quit(a) => "Quit",
        rfd::MessageDialogResult::Custom(label) if label == KEEP_RUNNING => "Keep running",
        _ => "closed without an answer",
    }
}

/// Which answers mean quit: the Quit button. Windows and macOS report the
/// button's label, Linux reports Ok. Closing the question (its X, Esc)
/// means keep running.
pub fn is_quit(answer: &rfd::MessageDialogResult) -> bool {
    match answer {
        rfd::MessageDialogResult::Ok | rfd::MessageDialogResult::Yes => true,
        rfd::MessageDialogResult::Custom(label) => label == QUIT,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rfd::MessageDialogResult as R;

    #[test]
    fn the_quit_button_quits() {
        assert!(is_quit(&R::Custom(QUIT.into())));
        assert!(is_quit(&R::Ok)); // Linux: the first button
    }

    #[test]
    fn each_answer_has_a_name_for_the_log() {
        assert_eq!(answer_name(&R::Custom(QUIT.into())), "Quit");
        assert_eq!(answer_name(&R::Ok), "Quit");
        assert_eq!(answer_name(&R::Custom(KEEP_RUNNING.into())), "Keep running");
        assert_eq!(answer_name(&R::Cancel), "closed without an answer");
        assert_eq!(answer_name(&R::No), "closed without an answer");
    }

    #[test]
    fn restart_now_restarts_and_anything_else_is_later() {
        assert!(is_restart(&R::Custom(RESTART_NOW.into())));
        assert!(is_restart(&R::Ok)); // Linux: the first button
        assert!(!is_restart(&R::Custom(LATER.into())));
        assert!(!is_restart(&R::Cancel));
        assert!(!is_restart(&R::Custom(QUIT.into())));
        assert_eq!(restart_answer_name(&R::Custom(RESTART_NOW.into())), "Restart now");
        assert_eq!(restart_answer_name(&R::Ok), "Restart now");
        assert_eq!(restart_answer_name(&R::Custom(LATER.into())), "Later");
        assert_eq!(restart_answer_name(&R::Cancel), "closed without an answer");
    }

    fn jh(running: u64, waiting: u64, counted: bool) -> Probe {
        Probe::JobHound(crate::health::JobHound { api: Some(2), running, waiting, counted, proof: None })
    }

    #[test]
    fn before_quitting_the_counts_decide_and_unknown_counts_ask() {
        assert_eq!(before_quit(&jh(0, 0, true)), Before::Go);
        assert_eq!(before_quit(&jh(1, 0, true)), Before::Busy { running: 1, waiting: 0 });
        assert_eq!(before_quit(&jh(0, 2, true)), Before::Busy { running: 0, waiting: 2 });
        assert_eq!(before_quit(&jh(u64::MAX, u64::MAX, true)), Before::Busy { running: u64::MAX, waiting: u64::MAX });
        // A Job Hound that gave no counts (it did not take the header): its
        // zeros mean nothing, so the shell asks.
        assert_eq!(before_quit(&jh(0, 0, false)), Before::Unknown);
        // No Job Hound answer at all: as before, nothing to ask about.
        for p in [Probe::Nothing, Probe::Silent, Probe::Busy, Probe::Other] {
            assert_eq!(before_quit(&p), Before::Go, "{p:?}");
        }
    }

    #[test]
    fn the_unknown_counts_questions_say_so() {
        assert!(UNKNOWN_QUIT.starts_with("Job Hound couldn't check whether a task is running.") && UNKNOWN_QUIT.ends_with("Quit anyway?"));
        assert!(UNKNOWN_RESTART.starts_with("Job Hound couldn't check whether a task is running.") && UNKNOWN_RESTART.ends_with("Restart to update anyway?"));
        assert_ne!(UNKNOWN_QUIT, QUESTION);
    }

    #[test]
    fn keep_running_and_closing_the_question_keep_running() {
        assert!(!is_quit(&R::Custom(KEEP_RUNNING.into())));
        assert!(!is_quit(&R::Cancel));
        assert!(!is_quit(&R::No));
        assert!(!is_quit(&R::Custom(String::new())));
    }
}
