//! The program while it opens another computer's Job Hound (desktop.json's
//! `connect`): asks whether that one answers (connect.rs), shows its page in
//! the main window, or says that it cannot be reached and asks again every
//! few seconds.
//!
//! This is the supervisor thread's whole work in this mode. Nothing in this
//! file, or that it calls, starts, attaches to or looks for a server on this
//! computer or reads its data folder: the only way out besides quitting is
//! the user's own "Use this computer on its own" (End::Own). And the
//! supervisor's own steps cannot be taken without a settings::Local, which
//! does not exist while desktop.json has a `connect`.
//!
//! Once the page is in the window, a lost connection is the page's to deal
//! with. It is asked for again only when it never came (the main computer
//! went to sleep first), or when the user opens the window from the tray and
//! there is none. No window comes by itself while the user wants none:
//! started with --hidden, or the window or the page closed. One that does
//! come by itself takes the focus only from a window of this program's.
//!
//! Each time before the window is sent there, connect::may_open says whether
//! it still may: the way to that computer may have changed since it answered
//! (open(), and windows.rs for what the page itself loads again).

use std::sync::atomic::Ordering;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, TryRecvError};
use std::thread;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

use crate::connect::{self, Address, Code, Trouble};
use crate::shell::{Load, Msg, Phase, Remote, Shell, To};
use crate::{switch, tray, windows};

/// How often a main computer that cannot be reached is asked again.
pub const LOOK_EVERY: Duration = Duration::from_secs(5);
/// The most that grows to, when it answers but its page never comes.
const LOOK_AT_MOST_EVERY: Duration = Duration::from_secs(60);
/// A first look that takes longer than this gets a page that says so.
const SLOW_LOOK: Duration = Duration::from_millis(700);
/// How long the page may take to come before the main computer is asked
/// whether it is still there. When it is, the page is asked for once more,
/// and after that the page that says it cannot be reached takes its place.
const LOAD_LIMIT: Duration = Duration::from_secs(10);

/// How to begin.
pub enum Go {
    /// At start: ask first.
    Look,
    /// It has just answered (switch.rs): open it, with the code if there is one.
    Open(Option<Code>),
}

pub enum End {
    Quit,
    /// The user chose this computer's own list, and desktop.json says so.
    Own,
}

/// What there is to decide from, at one moment.
#[derive(Debug, Clone, Copy)]
pub struct Now {
    /// The main window's page; None without a window.
    pub main: Option<Load>,
    /// Whether the user wants to see a window.
    pub wanted: bool,
    /// The connect page is up: nothing takes its place.
    pub connecting: bool,
    /// The page that says the main computer cannot be reached is up.
    pub page: bool,
    /// How long the look under way has taken; None when there is none.
    pub looking: Option<Duration>,
    /// How long ago the last look ended; None before the first one, and
    /// when the user asked for one.
    pub looked: Option<Duration>,
    /// How long to leave between two looks.
    pub every: Duration,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Do {
    Wait,
    /// Ask the main computer.
    Look,
    /// Show the page that says how it stands.
    Page,
    /// The page did not come: close the window, and go on as when the main
    /// computer cannot be reached.
    GiveUp,
}

pub fn next(n: &Now) -> Do {
    match n.main {
        Some(Load::Loaded) => Do::Wait,
        Some(Load::Failed) => Do::GiveUp,
        Some(Load::Loading(since)) => {
            let slow = since.elapsed() >= LOAD_LIMIT && n.looked.is_none_or(|ago| ago >= LOAD_LIMIT);
            if slow && n.looking.is_none() {
                Do::Look
            } else {
                Do::Wait
            }
        }
        None if !n.wanted || n.connecting => Do::Wait,
        None => match (n.looking, n.looked) {
            (Some(taking), _) if taking >= SLOW_LOOK && !n.page => Do::Page,
            (Some(_), _) => Do::Wait,
            (None, Some(ago)) if ago < n.every => {
                if n.page {
                    Do::Wait
                } else {
                    Do::Page
                }
            }
            (None, _) => Do::Look,
        },
    }
}

/// What an answer changes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Then {
    Nothing,
    Open,
    /// The window's page is slow to come: ask for it once more.
    Again,
    /// It cannot be opened just now.
    Away(Trouble),
    /// The same, and a window waits for a page that will not come.
    GiveUp(Trouble),
}

/// `again`: the page was asked for a second time already. (A look ends while
/// the page loads only when that has taken longer than LOAD_LIMIT.)
pub fn after_look(answer: Result<(), Trouble>, main: Option<Load>, wanted: bool, connecting: bool, again: bool) -> Then {
    match (answer, main) {
        (Ok(()), None) if wanted && !connecting => Then::Open,
        (Ok(()), Some(Load::Loading(_))) if again => Then::GiveUp(Trouble::NoPage),
        (Ok(()), Some(Load::Loading(_))) => Then::Again,
        (Ok(()), _) => Then::Nothing,
        (Err(t), None) => Then::Away(t),
        (Err(t), Some(Load::Loading(_))) => Then::GiveUp(t),
        (Err(_), Some(_)) => Then::Nothing,
    }
}

/// The pause between two looks after `failures` windows in a row whose page
/// never came although the main computer had answered (a proxy in the web
/// view's way, say): longer each time, so that no window keeps flashing up.
pub fn pause(failures: u32) -> Duration {
    (LOOK_EVERY * 2u32.saturating_pow(failures.saturating_sub(1).min(8))).min(LOOK_AT_MOST_EVERY)
}

#[derive(Default)]
struct Turn {
    look: Option<(Instant, Receiver<Result<(), Trouble>>)>,
    looked: Option<Instant>,
    failures: u32,
    /// The page could not be shown; not tried again until the user asks.
    no_page: bool,
    /// The last thing the log said about the main computer.
    said: Option<Trouble>,
    /// The code for its pairing page, until a page of its came.
    code: Option<Code>,
    /// Its page was slow, and was asked for a second time.
    again: bool,
    /// The user works in another program: what comes next by itself must
    /// not take the focus.
    quiet: bool,
}

impl Turn {
    /// The user asks: now, not at the next look.
    fn ask_now(&mut self) {
        self.looked = None;
        self.failures = 0;
        self.no_page = false;
        self.again = false;
        self.quiet = false;
    }

    /// Before a window takes another one's place by itself: whether it may
    /// take the focus. When none is up now, as the last one was.
    fn mind_the_focus(&mut self, app: &AppHandle) {
        if let Some(ours) = windows::in_front(app) {
            self.quiet = !ours;
        }
    }
}

pub fn run(app: &AppHandle, rx: &Receiver<Msg>, go: Go) -> End {
    let shell = app.state::<Shell>();
    let mut turn = Turn::default();
    let mut arrived = match go {
        Go::Look => {
            shell.set_phase(Phase::Remote(Remote::Looking));
            shell.log(&match shell.other_computer() {
                Some(Ok(there)) => format!("this program opens the Job Hound of another computer, at {}; no server is started on this one", there.with_port()),
                _ => "desktop.json has a connect without an address that can be used; no server is started on this computer".to_string(),
            });
            None
        }
        Go::Open(code) => Some(code),
    };
    loop {
        if shell.quitting() {
            return End::Quit;
        }
        let quick = match shell.other_computer() {
            None => return End::Own,
            Some(Err(_)) => {
                no_address(app, &shell, &mut turn);
                false
            }
            Some(Ok(there)) => {
                if let Some(code) = arrived.take() {
                    shell.want_window.store(true, Ordering::SeqCst);
                    turn.code = code;
                    open(app, &shell, &mut turn, &there);
                    windows::close_connect(app);
                }
                step(app, &shell, &mut turn, &there)
            }
        };
        match rx.recv_timeout(Duration::from_millis(if quick { 50 } else { 250 })) {
            Ok(Msg::Retry | Msg::Show) => turn.ask_now(),
            Ok(Msg::Switch(s)) => {
                // Cancelled meanwhile: nothing changes.
                if matches!(&s.to, To::Computer { press, .. } if !press.make()) {
                    let _ = s.reply.send(Err(switch::STOPPED.into()));
                    continue;
                }
                let saved = shell.save_connect(match &s.to {
                    To::Computer { address, .. } => Some(address.to_setting()),
                    To::ThisOne => None,
                });
                if let Err(e) = saved {
                    shell.log(&format!("desktop.json could not be saved, so nothing was changed: {e}"));
                    let _ = s.reply.send(Err(switch::NOT_SAVED.into()));
                    continue;
                }
                match s.to {
                    To::Computer { address, code, .. } => {
                        let computer = address.with_port();
                        shell.log(&format!("this program now opens the Job Hound at {computer}"));
                        turn = Turn::default();
                        arrived = Some(code);
                        tray::follow(app);
                        let _ = s.reply.send(Ok(()));
                    }
                    To::ThisOne => {
                        shell.log("this program now uses this computer's own list");
                        shell.want_window.store(true, Ordering::SeqCst);
                        shell.set_phase(Phase::Starting);
                        let _ = s.reply.send(Ok(()));
                        windows::close_all(app);
                        tray::follow(app);
                        return End::Own;
                    }
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return End::Quit,
        }
    }
}

/// `connect` is there, but holds no address: the connect page, which says
/// so, whenever the user wants a window.
fn no_address(app: &AppHandle, shell: &Shell, turn: &mut Turn) {
    shell.set_phase(Phase::Remote(Remote::NoAddress));
    if shell.want_window.load(Ordering::SeqCst) && !turn.no_page && !windows::connect_shown(app) {
        if let Err(e) = windows::show_connect(app) {
            turn.no_page = true;
            shell.log(&format!("could not show the connect page: {e}"));
        }
    }
}

/// One moment of it. → whether something is under way (look again soon).
fn step(app: &AppHandle, shell: &Shell, turn: &mut Turn, there: &Address) -> bool {
    let wanted = shell.want_window.load(Ordering::SeqCst);
    let main = windows::remote_load(app);
    let waiting = main.is_none() && wanted;
    let connecting = waiting && windows::connect_shown(app);
    let answer = match &turn.look {
        None => None,
        Some((_, rx)) => match rx.try_recv() {
            Ok(answer) => Some(answer),
            Err(TryRecvError::Empty) => None,
            Err(TryRecvError::Disconnected) => Some(Err(Trouble::Nothing)),
        },
    };
    if let Some(answer) = answer {
        turn.look = None;
        turn.looked = Some(Instant::now());
        match after_look(answer, main, wanted, connecting, turn.again) {
            Then::Nothing => {}
            Then::Open => {
                turn.mind_the_focus(app);
                open(app, shell, turn, there);
            }
            Then::Again => {
                shell.log("the main computer answers, but its page has not come; asking for it once more");
                turn.again = true;
                turn.mind_the_focus(app);
                open(app, shell, turn, there);
            }
            Then::Away(t) => away(shell, turn, there, t),
            Then::GiveUp(t) => {
                give_up(app, shell, turn);
                away(shell, turn, there, t);
            }
        }
        shell.looks.fetch_add(1, Ordering::SeqCst);
        return true;
    }
    match main {
        Some(Load::Loaded) => {
            turn.failures = 0;
            turn.said = None;
            turn.code = None;
            turn.again = false;
            turn.quiet = false;
            shell.set_phase(Phase::Remote(Remote::Open));
        }
        // Closed by the user: how it stands is not known until it is asked.
        None if !wanted => {
            turn.code = None;
            shell.set_phase(Phase::Remote(Remote::Looking));
        }
        _ => {}
    }
    let now = Now {
        main,
        wanted,
        connecting,
        page: turn.no_page || (waiting && windows::unreachable_shown(app)),
        looking: turn.look.as_ref().map(|(since, _)| since.elapsed()),
        looked: turn.looked.map(|at| at.elapsed()),
        every: pause(turn.failures),
    };
    match next(&now) {
        Do::Wait => {}
        Do::Look => {
            let (tx, rx) = mpsc::channel();
            let (address, own_port) = (there.clone(), shell.own_port());
            // A thread of its own: a look may take many seconds, and quitting
            // or another choice does not wait for it.
            let _ = thread::Builder::new().name("look".into()).spawn(move || {
                let _ = tx.send(connect::look(&address, own_port));
            });
            turn.look = Some((Instant::now(), rx));
        }
        Do::Page => {
            if let Err(e) = windows::show_unreachable(app, !turn.quiet) {
                turn.no_page = true;
                shell.log(&format!("could not show the page that says the main computer cannot be reached: {e}"));
            }
        }
        Do::GiveUp => {
            give_up(app, shell, turn);
            // Also when windows.rs did not let the page load again there.
            let why = connect::may_open(there, shell.own_port(), connect::FIND_QUICK).err();
            away(shell, turn, there, why.unwrap_or(Trouble::NoPage));
        }
    }
    turn.look.is_some() || matches!(main, Some(Load::Loading(_)))
}

/// Open the window on it, unless the way there has changed since it answered.
fn open(app: &AppHandle, shell: &Shell, turn: &mut Turn, there: &Address) {
    if let Err(trouble) = connect::may_open(there, shell.own_port(), connect::FIND) {
        turn.looked = Some(Instant::now());
        // A window that waits for its page, or this computer's own list,
        // whose server was just stopped: neither may stay.
        if let Err(e) = windows::close_main(app) {
            shell.log(&e);
        }
        away(shell, turn, there, trouble);
        return;
    }
    let computer = there.with_port();
    match windows::open_remote(app, there, turn.code.as_ref(), !turn.quiet) {
        Ok(()) => {
            turn.said = None;
            shell.set_phase(Phase::Remote(Remote::Open));
            shell.log(&format!("the Job Hound at {computer} answers; the window opens it"));
        }
        Err(e) => {
            turn.failures += 1;
            turn.looked = Some(Instant::now());
            shell.set_phase(Phase::Remote(Remote::Away(Trouble::NoPage)));
            shell.log(&format!("could not open the window: {e}"));
        }
    }
}

fn give_up(app: &AppHandle, shell: &Shell, turn: &mut Turn) {
    turn.failures += 1;
    turn.looked = Some(Instant::now());
    turn.mind_the_focus(app);
    shell.log("the main computer's page did not come; closing its window");
    if let Err(e) = windows::close_main(app) {
        shell.log(&e);
    }
}

/// It cannot be opened: said in the log once for each reason in a row.
fn away(shell: &Shell, turn: &mut Turn, there: &Address, trouble: Trouble) {
    shell.set_phase(Phase::Remote(Remote::Away(trouble)));
    if turn.said.replace(trouble) != Some(trouble) {
        shell.log(&format!(
            "the Job Hound at {} cannot be opened: {}; asking again every few seconds while a window is wanted",
            there.with_port(),
            trouble.said()
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const S: fn(u64) -> Duration = Duration::from_secs;

    fn now() -> Now {
        Now { main: None, wanted: true, connecting: false, page: false, looking: None, looked: None, every: LOOK_EVERY }
    }

    fn loading_for(s: u64) -> Option<Load> {
        Some(Load::Loading(Instant::now() - S(s)))
    }

    #[test]
    fn at_start_it_asks_and_a_slow_answer_gets_a_page() {
        assert_eq!(next(&now()), Do::Look);
        assert_eq!(next(&Now { looking: Some(Duration::from_millis(100)), ..now() }), Do::Wait);
        assert_eq!(next(&Now { looking: Some(S(1)), ..now() }), Do::Page);
        assert_eq!(next(&Now { looking: Some(S(1)), page: true, ..now() }), Do::Wait);
    }

    #[test]
    fn away_shows_the_page_and_asks_every_five_seconds() {
        assert_eq!(next(&Now { looked: Some(S(0)), ..now() }), Do::Page);
        assert_eq!(next(&Now { looked: Some(S(4)), page: true, ..now() }), Do::Wait);
        assert_eq!(next(&Now { looked: Some(S(5)), page: true, ..now() }), Do::Look);
        // While asked again the page stays.
        assert_eq!(next(&Now { looked: Some(S(5)), looking: Some(S(3)), page: true, ..now() }), Do::Wait);
    }

    #[test]
    fn nothing_comes_by_itself_while_no_window_is_wanted_or_an_address_is_being_typed() {
        for quiet in [Now { wanted: false, ..now() }, Now { connecting: true, ..now() }] {
            for looked in [None, Some(S(0)), Some(S(3600))] {
                assert_eq!(next(&Now { looked, ..quiet }), Do::Wait, "{quiet:?}");
            }
        }
        assert_eq!(after_look(Ok(()), None, false, false, false), Then::Nothing);
        assert_eq!(after_look(Ok(()), None, true, true, false), Then::Nothing);
    }

    #[test]
    fn an_answer_opens_the_app_by_itself() {
        assert_eq!(after_look(Ok(()), None, true, false, false), Then::Open);
        assert_eq!(after_look(Ok(()), None, true, false, true), Then::Open);
        for t in [Trouble::Nothing, Trouble::NotFound, Trouble::Elsewhere, Trouble::Own, Trouble::TailscaleOff, Trouble::NotAccepted, Trouble::SomethingElse] {
            assert_eq!(after_look(Err(t), None, true, false, false), Then::Away(t));
        }
    }

    #[test]
    fn an_open_window_is_left_alone_and_a_page_that_never_came_is_not() {
        assert_eq!(next(&Now { main: Some(Load::Loaded), looked: Some(S(3600)), ..now() }), Do::Wait);
        for again in [false, true] {
            assert_eq!(after_look(Err(Trouble::Nothing), Some(Load::Loaded), true, false, again), Then::Nothing);
            assert_eq!(after_look(Ok(()), Some(Load::Loaded), true, false, again), Then::Nothing);
        }
        assert_eq!(next(&Now { main: Some(Load::Failed), ..now() }), Do::GiveUp);
        // Slow to come: the main computer is asked whether it is still there.
        assert_eq!(next(&Now { main: loading_for(3), looked: Some(S(3)), ..now() }), Do::Wait);
        assert_eq!(next(&Now { main: loading_for(11), looked: Some(S(11)), ..now() }), Do::Look);
        assert_eq!(next(&Now { main: loading_for(11), looked: None, ..now() }), Do::Look);
        assert_eq!(next(&Now { main: loading_for(15), looked: Some(S(4)), ..now() }), Do::Wait);
        assert_eq!(next(&Now { main: loading_for(15), looked: Some(S(15)), looking: Some(S(2)), ..now() }), Do::Wait);
        assert_eq!(after_look(Err(Trouble::Nothing), loading_for(12), true, false, false), Then::GiveUp(Trouble::Nothing));
    }

    #[test]
    fn a_blank_window_does_not_stay_although_the_main_computer_answers() {
        // Its page is asked for once more; when that does not come either,
        // the page that says so takes the window's place.
        assert_eq!(after_look(Ok(()), loading_for(12), true, false, false), Then::Again);
        assert_eq!(after_look(Ok(()), loading_for(12), true, false, true), Then::GiveUp(Trouble::NoPage));
        // Whether the user wants a window does not matter: this one is open.
        assert_eq!(after_look(Ok(()), loading_for(12), false, true, false), Then::Again);
    }

    #[test]
    fn a_page_that_keeps_failing_is_tried_less_and_less_often() {
        let waits: Vec<u64> = (0..8).map(|f| pause(f).as_secs()).collect();
        assert_eq!(waits, [5, 5, 10, 20, 40, 60, 60, 60]);
        assert_eq!(pause(u32::MAX).as_secs(), 60);
    }
}
