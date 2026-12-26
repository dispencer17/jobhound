//! The questions the shell asks: "A task is still running. Quit anyway?"
//! (also before a restart to update); "Job Hound couldn't check whether a
//! task is running. Quit anyway?" (or "Restart to update anyway?") when the
//! server it started did not say how many tasks run; and "Job Hound <v> is
//! ready. Restart to update now?" (update.rs). Two more come before this
//! computer opens another one's Job Hound, or stops doing so (switch.rs): a
//! task running in the server that would be stopped, and what "Use this
//! computer on its own" means.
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
pub const BUSY_CONNECT: &str = "A task is still running on this computer. Connecting stops it. Connect anyway?";
pub const UNKNOWN_CONNECT: &str =
    "Job Hound couldn't check whether a task is running on this computer. Connecting would stop it. Connect anyway?";
pub const CONNECT: &str = "Connect";
pub const ON_ITS_OWN: &str = "Use this computer on its own?\n\n\
    Job Hound here opens the list kept on this computer again, not your main computer's. \
    If scheduled searches are on in that list, they run on this computer again.\n\n\
    Changes made here that your main computer hasn't received yet are kept, and are sent if you connect to the same address again. \
    Your main computer goes on listing this one until you remove it there.";
/// The same while desktop.json cannot be read.
pub const ON_ITS_OWN_UNREAD: &str = "Use this computer on its own?\n\n\
    Job Hound couldn't read its settings on this computer, so it can't tell which list it opened before. \
    If you go on, it opens the list kept on this computer, with new settings in place of the ones it couldn't read. \
    If scheduled searches are on in that list, they run on this computer.\n\n\
    If this computer opened your main computer's list, you can connect to it again afterwards.";
pub const USE_ON_ITS_OWN: &str = "Use on its own";
pub const STAY_CONNECTED: &str = "Stay connected";
pub const NOT_NOW: &str = "Not now";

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

/// Before the server this app started is stopped to open another
/// computer's Job Hound, when tasks run in it (or it did not say): (true to
/// connect, the answer's name for the log). If it cannot be asked, the
/// answer is keep running.
pub fn connect_anyway(app: &AppHandle, unknown: bool) -> (bool, &'static str) {
    match ask(app, if unknown { UNKNOWN_CONNECT } else { BUSY_CONNECT }, rfd::MessageLevel::Warning, CONNECT, KEEP_RUNNING) {
        Ok(answer) => two_ways(&answer, CONNECT, KEEP_RUNNING),
        Err(why) => (false, why),
    }
}

/// ON_ITS_OWN, or ON_ITS_OWN_UNREAD: (true to use this computer's own list,
/// the answer's name for the log). If it cannot be asked, the answer is no.
pub fn use_on_its_own(app: &AppHandle, unread: bool) -> (bool, &'static str) {
    let (text, no) = if unread { (ON_ITS_OWN_UNREAD, NOT_NOW) } else { (ON_ITS_OWN, STAY_CONNECTED) };
    match ask(app, text, rfd::MessageLevel::Info, USE_ON_ITS_OWN, no) {
        Ok(answer) => two_ways(&answer, USE_ON_ITS_OWN, no),
        Err(why) => (false, why),
    }
}

/// Which of two buttons was pressed: (whether it was `yes`, its name for the
/// log). Linux reports Ok for the first one; closing the question is no.
pub fn two_ways(answer: &rfd::MessageDialogResult, yes: &'static str, no: &'static str) -> (bool, &'static str) {
    match answer {
        rfd::MessageDialogResult::Ok | rfd::MessageDialogResult::Yes => (true, yes),
        rfd::MessageDialogResult::Custom(label) if label == yes => (true, yes),
        rfd::MessageDialogResult::Custom(label) if label == no => (false, no),
        _ => (false, "closed without an answer"),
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

    #[test]
    fn only_the_first_button_connects_or_goes_back() {
        for (yes, no) in [(CONNECT, KEEP_RUNNING), (USE_ON_ITS_OWN, STAY_CONNECTED), (USE_ON_ITS_OWN, NOT_NOW)] {
            assert_eq!(two_ways(&R::Custom(yes.into()), yes, no), (true, yes));
            assert_eq!(two_ways(&R::Ok, yes, no), (true, yes)); // Linux: the first button
            assert_eq!(two_ways(&R::Custom(no.into()), yes, no), (false, no));
            for closed in [R::Cancel, R::No, R::Custom(String::new()), R::Custom(QUIT.into())] {
                assert_eq!(two_ways(&closed, yes, no), (false, "closed without an answer"), "{closed:?}");
            }
        }
        for text in [BUSY_CONNECT, UNKNOWN_CONNECT] {
            assert!(text.contains("on this computer") && text.ends_with("Connect anyway?"), "{text}");
        }
        for text in [ON_ITS_OWN, ON_ITS_OWN_UNREAD] {
            assert!(!text.contains("  "), "{text}");
        }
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
