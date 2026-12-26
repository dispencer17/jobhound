//! The user's choice of whose Job Hound this program opens: another
//! computer's (the connect page), or this one's own ("Use this computer on
//! its own"). Everything that may ask the user or wait for another computer
//! happens here, off the main thread; the change itself (desktop.json, the
//! server, the windows) is made by the supervisor's thread, which is the one
//! that starts and stops the server (supervisor.rs, remote.rs).
//!
//! Cancel on the connect page, or closing it, stops a press of Connect at
//! any moment until that thread begins to make the change (Press).

use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::ask::{self, Before};
use crate::connect::{self, Address, Code, Net, Refused};
use crate::settings::Mode;
use crate::shell::{notify, Msg, Shell, Switch, To};
use crate::supervisor;

pub const CLOSING: &str = "Job Hound is closing.";
pub const ONE_AT_A_TIME: &str = "Job Hound is still busy with the last change. Try again in a moment.";
pub const NOT_ITS_OWN: &str =
    "Another Job Hound is running on this computer, and it would go on searching by itself. Close that one first, then connect.";
pub const NOT_SAVED: &str = "Job Hound couldn't save this in its settings, so nothing was changed.";
/// The same, when that file could not be read either.
pub const NOT_SAVED_EITHER: &str = "Job Hound couldn't write its settings either, so nothing was changed. \
    Restarting the computer may help; if not, move the file named above to another folder, then try again.";
pub const NOT_STOPPED: &str =
    "Part of Job Hound on this computer didn't stop, so nothing was changed. Try again, or restart the computer first.";
pub const KEPT: &str = "Not connected. The task on this computer keeps running.";
/// The user cancelled, or closed the connect page.
pub const STOPPED: &str = "Not connected.";
pub const TOO_LATE: &str = "Job Hound is already changing over to your main computer.";
/// Before connecting over a home network, as the app says it for a phone.
pub const NOT_ENCRYPTED: &str = "Not encrypted: anyone else on the same network could read what passes between the two computers, \
    your resume included. Go on only on a network you trust, such as your home Wi-Fi.";

/// Taken for as long as a change is under way.
struct Turn<'a>(&'a AtomicBool);

impl<'a> Turn<'a> {
    fn take(busy: &'a AtomicBool) -> Option<Turn<'a>> {
        (!busy.swap(true, Ordering::SeqCst)).then_some(Turn(busy))
    }
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// One press of Connect. It is stopped or made, never both: the supervisor
/// makes it as the first step of the change, before anything is saved.
#[derive(Default)]
pub struct Press(AtomicU8);

const ASKING: u8 = 0;
const MADE: u8 = 1;
const CANCELLED: u8 = 2;

impl Press {
    /// The user does not want it any more. → false when it is too late.
    pub fn stop(&self) -> bool {
        self.0.compare_exchange(ASKING, CANCELLED, Ordering::SeqCst, Ordering::SeqCst) != Err(MADE)
    }

    pub fn stopped(&self) -> bool {
        self.0.load(Ordering::SeqCst) == CANCELLED
    }

    /// Now the change is made. → false when the user stopped it.
    pub fn make(&self) -> bool {
        self.0.compare_exchange(ASKING, MADE, Ordering::SeqCst, Ordering::SeqCst).is_ok()
    }

    fn go_on(&self) -> Result<(), String> {
        if self.stopped() {
            Err(STOPPED.into())
        } else {
            Ok(())
        }
    }
}

/// What `work` answers, or Err(STOPPED) as soon as the user stops `press`:
/// asking another computer may take many seconds. What is still under way
/// then ends by itself, and its answer counts for nothing.
fn unless_stopped<T: Send + 'static>(press: &Press, work: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    let (tx, rx) = mpsc::channel();
    let started = thread::Builder::new().name("ask-computer".into()).spawn(move || {
        let _ = tx.send(work());
    });
    started.map_err(|e| format!("Something went wrong in Job Hound ({e}). Try again."))?;
    loop {
        press.go_on()?;
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(answer) => return press.go_on().map(|()| answer),
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return Err("Something went wrong in Job Hound. Try again.".into()),
        }
    }
}

/// Stop the press of Connect under way, if there is one. → false when it is
/// too late for that.
pub fn stop_connecting(shell: &Shell) -> bool {
    shell.press.lock().ok().and_then(|p| p.clone()).is_none_or(|p| p.stop())
}

/// The connect page's Connect. Checked in this order: the address; whether a
/// server this app cannot stop runs here; whether the other computer
/// answers; whether the user goes on over a network that is not encrypted;
/// whether a task runs here. Then the supervisor makes the change. The user
/// may stop it at every one of these steps (Press). → what
/// the page shows ({ state: "connected" }, or "warn" with the words, to press
/// again with `anyway`), or Err with a sentence, and nothing has changed.
/// Takes a while: off the main thread. The code is not in any log line.
pub fn connect(app: &AppHandle, typed: &str, code: &str, anyway: bool) -> Result<Value, String> {
    let shell = app.state::<Shell>();
    if shell.quitting() {
        return Err(CLOSING.into());
    }
    let _turn = Turn::take(&shell.switching).ok_or(ONE_AT_A_TIME)?;
    let press = Arc::new(Press::default());
    if let Ok(mut p) = shell.press.lock() {
        *p = Some(press.clone());
    }
    let sentence = |r: Refused| r.sentence().to_string();
    let address = Address::parse(typed).map_err(sentence)?;
    let code = Code::parse(code).map_err(sentence)?;
    let computer = address.with_port();
    let own_port = shell.own_port();
    let there = address.clone();
    let found = unless_stopped(&press, move || connect::find(&there, own_port))?.map_err(|t| {
        shell.log(&format!("not connecting to {computer}: {}", t.said()));
        t.sentence(&address)
    })?;
    let asker = app.clone();
    if unless_stopped(&press, move || supervisor::other_server(&asker.state::<Shell>()))? {
        shell.log(&format!("not connecting to {computer}: a Job Hound server this app did not start runs on this computer"));
        return Err(NOT_ITS_OWN.into());
    }
    let (there, asked) = (address.clone(), found.clone());
    unless_stopped(&press, move || connect::ask_found(&there, &asked))?.map_err(|t| {
        shell.log(&format!("not connecting to {computer}: {}", t.said()));
        t.sentence(&address)
    })?;
    // Accepted for this address, and saved with it: a name that stands for a
    // home address only later was never accepted (connect.rs).
    let address = match found.net {
        Net::Home if !anyway => return Ok(json!({ "state": "warn", "text": NOT_ENCRYPTED })),
        Net::Home => address.accepted_at_home(),
        Net::Tailscale => address,
    };
    press.go_on()?;
    let owned_port = shell.server.lock().ok().and_then(|g| g.as_ref().map(|p| p.port));
    if let Some(port) = owned_port {
        let asked = match ask::before_quit(&supervisor::ask_tasks(&shell, port)) {
            Before::Go => None,
            Before::Busy { running, waiting } => {
                shell.log(&format!("asked to connect to {computer} with {running} task(s) running and {waiting} waiting"));
                Some(ask::connect_anyway(app, false))
            }
            Before::Unknown => {
                shell.log(&format!("asked to connect to {computer}; the server did not say how many tasks are running, so the task counts are unknown"));
                Some(ask::connect_anyway(app, true))
            }
        };
        if let Some((go, answer)) = asked {
            shell.log(&format!("the connect question was answered: {answer}"));
            if !go {
                return Err(KEPT.into());
            }
        }
    }
    let outcome = hand_over(&shell, To::Computer { address, code, press: press.clone() }, &press);
    if outcome.is_err() && press.stopped() {
        shell.log(&format!("not connecting to {computer}: the user cancelled"));
    }
    outcome?;
    Ok(json!({ "state": "connected" }))
}

/// "Use this computer on its own", from one of the shell's pages: asked
/// once, then done. Also offered when desktop.json cannot be read, where it
/// is not known what this computer opened before. → Err with a sentence when
/// nothing was changed although the user said yes. Off the main thread.
pub fn use_this_computer(app: &AppHandle, why: &'static str) -> Result<(), String> {
    let shell = app.state::<Shell>();
    let unread = matches!(shell.mode(), Mode::Unknown(_));
    if shell.quitting() || !(shell.connected() || unread) {
        return Ok(());
    }
    let Some(_turn) = Turn::take(&shell.switching) else { return Ok(()) };
    let (go, answer) = ask::use_on_its_own(app, unread);
    shell.log(&format!("asked to use this computer on its own ({why}): {answer}"));
    if !go {
        return Ok(());
    }
    match hand_over(&shell, To::ThisOne, &Press::default()) {
        Err(_) if shell.quitting() => Ok(()),
        done => done,
    }
}

/// The same from the tray, which has no page to say what went wrong on. Safe
/// to call on the main thread (the work moves off it).
pub fn use_this_computer_from_the_tray(app: &AppHandle) {
    let app = app.clone();
    let _ = thread::Builder::new().name("own-list".into()).spawn(move || {
        if let Err(e) = use_this_computer(&app, "the tray menu") {
            notify(&app, &e);
        }
    });
}

/// Give the change to the supervisor's thread and wait until it is made, or
/// `press` is stopped. That thread may first have to finish starting the
/// server.
fn hand_over(shell: &Shell, to: To, press: &Press) -> Result<(), String> {
    press.go_on()?;
    let (reply, answer) = mpsc::channel();
    let sent = shell.to_supervisor.lock().map(|tx| tx.send(Msg::Switch(Switch { to, reply })).is_ok()).unwrap_or(false);
    if !sent {
        return Err(CLOSING.into());
    }
    loop {
        match answer.recv_timeout(Duration::from_millis(100)) {
            Ok(done) => return done,
            Err(RecvTimeoutError::Timeout) => press.go_on()?,
            // The other end is gone only when the thread has ended: the app
            // quits, or restarts to update.
            Err(RecvTimeoutError::Disconnected) => return Err(CLOSING.into()),
        }
    }
}

/// What the connect page is told when it is made: the address there is now,
/// what is wrong with it, and `stuck` when there is no app to go back to
/// (this computer is connected, but to no usable address).
pub fn connect_page(saved: Option<&Value>) -> Value {
    let Some(saved) = saved else {
        return json!({ "address": "", "message": "", "stuck": false });
    };
    match Address::from_setting(saved) {
        Ok(a) => json!({ "address": a.with_port(), "message": "", "stuck": false }),
        Err(why) => {
            let text: String = saved.get("url").and_then(Value::as_str).unwrap_or("").chars().take(300).collect();
            let message = match why {
                Refused::Empty => "The address of your main computer is missing from this computer's settings. Type it again.".to_string(),
                _ => format!("The address saved for your main computer can't be used. {}", why.sentence()),
            };
            json!({ "address": text, "message": message, "stuck": true })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_change_at_a_time() {
        let busy = AtomicBool::new(false);
        let first = Turn::take(&busy);
        assert!(first.is_some());
        assert!(Turn::take(&busy).is_none());
        drop(first);
        assert!(Turn::take(&busy).is_some());
        assert!(!busy.load(Ordering::SeqCst), "given back");
    }

    #[test]
    fn a_press_is_stopped_or_made_and_never_both() {
        let press = Press::default();
        assert!(!press.stopped());
        assert!(press.stop() && press.stopped());
        assert!(!press.make(), "the supervisor does not go on with it");
        assert!(press.stop(), "stopped twice is stopped");
        let press = Press::default();
        assert!(press.make());
        assert!(!press.stop(), "too late");
        assert!(!press.stopped());
        assert!(!press.make(), "made once");
    }

    #[test]
    fn a_stopped_press_does_not_wait_for_the_other_computer() {
        let press = Arc::new(Press::default());
        assert_eq!(unless_stopped(&press, || 7), Ok(7));
        let user = press.clone();
        let cancel = thread::spawn(move || {
            thread::sleep(Duration::from_millis(200));
            assert!(user.stop());
        });
        let from = std::time::Instant::now();
        let answer = unless_stopped(&press, || {
            thread::sleep(Duration::from_secs(4));
            7
        });
        assert_eq!(answer, Err(STOPPED.to_string()));
        assert!(from.elapsed() < Duration::from_secs(2), "{:?}", from.elapsed());
        cancel.join().unwrap();
        // Nothing further is begun, and an answer that came all the same is dropped.
        assert_eq!(unless_stopped(&press, || 7), Err(STOPPED.to_string()));
        assert_eq!(press.go_on(), Err(STOPPED.to_string()));
    }

    #[test]
    fn what_the_connect_page_starts_with() {
        assert_eq!(connect_page(None), json!({ "address": "", "message": "", "stuck": false }));
        assert_eq!(
            connect_page(Some(&json!({ "url": "http://100.64.0.10:8787" }))),
            json!({ "address": "100.64.0.10:8787", "message": "", "stuck": false })
        );
        for missing in [json!(null), json!(5), json!({}), json!({ "url": 1 })] {
            let page = connect_page(Some(&missing));
            assert_eq!((page["address"].as_str(), page["stuck"].as_bool()), (Some(""), Some(true)), "{missing}");
            assert!(page["message"].as_str().unwrap().contains("missing"), "{missing}");
        }
        let page = connect_page(Some(&json!({ "url": "https://example.com/x" })));
        assert_eq!((page["address"].as_str(), page["stuck"].as_bool()), (Some("https://example.com/x"), Some(true)));
        assert_eq!(page["message"], format!("The address saved for your main computer can't be used. {}", Refused::Https.sentence()));
        let long = connect_page(Some(&json!({ "url": "x/".repeat(5000) })));
        assert_eq!(long["address"].as_str().unwrap().len(), 300);
    }

    #[test]
    fn a_connected_page_goes_back_to_the_app_and_a_stuck_one_cannot() {
        // An address that is only wrong just now (a name nobody knows) is not
        // stuck: the page that looks again is there to go back to.
        assert_eq!(connect_page(Some(&json!({ "url": "no-such-computer.invalid" })))["stuck"], false);
    }
}
