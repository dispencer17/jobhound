//! The server's life, on one thread of its own: attach or start, wait for
//! its health check, watch it, start it again when it stops by itself, show
//! the problem page when it cannot be started, and stop it when the app
//! quits.
//!
//! "Its" server is one that proves it uses this app's data folder (port.rs,
//! runfile.rs): every look at a port asks for a proof with a fresh nonce and
//! checks it against the data folder's run.json, read at that moment, only on
//! the port run.json names (port::ours). That
//! holds for attaching, for a server this shell started (until it proves
//! itself it is not taken as up), and for an attached server it watches.
//!
//! All of that is only for a computer that uses its own list. While
//! desktop.json has a `connect`, the program opens another computer's Job
//! Hound and the thread does nothing but remote.rs. There is one way to the
//! server, Step::Boot, and it asks settings::Mode first: boot() and all it
//! calls to start or attach need the settings::Local that only Mode::Own
//! brings. The user's change from one to the other (switch.rs) arrives here
//! as Msg::Switch, so it never meets a server that is just being started.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

use crate::ask::{self, Before};
use crate::health::{self, Probe};
use crate::port::{self, Bind, Boot, Decision, Ours, Settled, Why};
use crate::restart::Restarts;
use crate::runfile::{self, RunFile, EXIT_ALREADY_RUNNING};
use crate::remote::{self, End, Go};
use crate::server::{describe, ServerProcess, STOP_GRACE};
use crate::settings::{Local, Mode};
use crate::shell::{notify, Msg, Phase, Problem, Remote, Shell, Switch, To};
use crate::{switch, tray, windows};

/// How long a starting server has to answer its health check.
pub const HEALTH_DEADLINE: Duration = Duration::from_secs(30);
/// How often a server the shell attached to (and did not start) is asked
/// whether it still answers; two misses in a row count as stopped.
const ATTACHED_CHECK: Duration = Duration::from_secs(5);
/// How long what the server left running may take to end once it is told to.
const LEFTOVERS: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy)]
struct Running {
    port: u16,
    owned: bool,
}

enum Step {
    Boot { restart: bool },
    Watch(Running),
    Restart,
    Problem(String),
    /// Another computer's Job Hound: nothing of this computer's server.
    Remote(Go),
}

/// Why watching a server, or waiting to start one again, ended.
enum Ended {
    Quit,
    /// The server stopped by itself: why.
    Stopped(String),
    /// The time to wait is over.
    Waited,
    Switch(Switch),
}

enum StartFail {
    Problem(String),
    /// The server ended because another program took the port meanwhile.
    LostPort,
    Quitting,
}

/// Whether the supervisor thread runs (a restart to update stops it, and
/// starts a new one if the installer could not be run).
static SUPERVISING: AtomicBool = AtomicBool::new(false);

pub fn spawn(app: AppHandle, rx: Receiver<Msg>) {
    SUPERVISING.store(true, Ordering::SeqCst);
    thread::Builder::new()
        .name("supervisor".into())
        .spawn(move || {
            run(app, rx);
            SUPERVISING.store(false, Ordering::SeqCst);
        })
        .expect("the supervisor thread starts");
}

fn run(app: AppHandle, rx: Receiver<Msg>) {
    let shell = app.state::<Shell>();
    let mut restarts = Restarts::new();
    let mut step = Step::Boot { restart: false };
    loop {
        if shell.quitting() {
            return;
        }
        step = match step {
            // The only way to this computer's server, and only its own.
            Step::Boot { restart } => match shell.mode() {
                Mode::Other => Step::Remote(Go::Look),
                Mode::Unknown(why) => Step::Problem(format!(
                    "Job Hound could not read its settings, so it does not know yet whether to open the list on this computer or your main computer's. Nothing was started. Try again, or use this computer on its own. The file: {} ({why}).",
                    shell.settings_path.display()
                )),
                Mode::Own(local) => match boot(&app, &local, restart) {
                    Ok(r) => {
                        on_running(&app, r, restart);
                        Step::Watch(r)
                    }
                    Err(None) => return,
                    Err(Some(why)) if restart => {
                        shell.log(&format!("starting the server again failed: {why}"));
                        Step::Restart
                    }
                    Err(Some(why)) => Step::Problem(why),
                },
            },
            Step::Remote(go) => match remote::run(&app, &rx, go) {
                End::Quit => return,
                End::Own => {
                    restarts.reset();
                    shell.set_phase(Phase::Starting);
                    Step::Boot { restart: false }
                }
            },
            Step::Watch(r) => match watch(&app, &rx, r) {
                Ended::Quit => return,
                Ended::Stopped(why) => {
                    shell.log(&why);
                    Step::Restart
                }
                Ended::Switch(s) => leave_own(&app, s, true).unwrap_or(Step::Watch(r)),
                Ended::Waited => Step::Watch(r),
            },
            Step::Restart => match restarts.next(Instant::now()) {
                Some(wait) => {
                    shell.set_phase(Phase::Restarting);
                    shell.log(&format!("starting the server again in {} s", wait.as_secs()));
                    match wait_for_switch(&shell, &rx, wait) {
                        Ended::Quit => return,
                        Ended::Switch(s) => leave_own(&app, s, true).unwrap_or(Step::Boot { restart: true }),
                        _ => Step::Boot { restart: true },
                    }
                }
                None => Step::Problem(
                    "Job Hound's server stopped 3 times within 5 minutes, so it was not started again. The lines below are the last it wrote."
                        .into(),
                ),
            },
            Step::Problem(message) => {
                let problem = Problem { message, lines: shell.tail_lines(), own: matches!(shell.mode(), Mode::Unknown(_)) };
                shell.log(&format!("problem: {}", problem.message));
                shell.set_phase(Phase::Problem(problem.clone()));
                windows::show_problem(&app, &problem, true);
                // A press from before the page was up does not count; the
                // user's choice of another computer does.
                let mut next = None;
                while let Ok(m) = rx.try_recv() {
                    if let Msg::Switch(s) = m {
                        next = next.or(choose(&app, s, &mut restarts));
                    }
                }
                while next.is_none() {
                    match rx.recv_timeout(Duration::from_millis(500)) {
                        Ok(Msg::Retry) => {
                            shell.log("trying again (from the problem page)");
                            restarts.reset();
                            shell.want_window.store(true, Ordering::SeqCst);
                            shell.set_phase(Phase::Starting);
                            if matches!(shell.mode(), Mode::Unknown(_)) {
                                shell.read_settings_again();
                                tray::follow(&app);
                            }
                            next = Some(Step::Boot { restart: false });
                        }
                        Ok(Msg::Switch(s)) => next = choose(&app, s, &mut restarts),
                        Ok(Msg::Show) => {}
                        Err(RecvTimeoutError::Timeout) if !shell.quitting() => {}
                        Err(_) => return,
                    }
                }
                match next {
                    Some(step) => step,
                    None => return,
                }
            }
        };
    }
}

fn sleep_unless_quitting(shell: &Shell, wait: Duration) -> bool {
    let until = Instant::now() + wait;
    while Instant::now() < until {
        if shell.quitting() {
            return false;
        }
        thread::sleep(Duration::from_millis(100));
    }
    !shell.quitting()
}

/// Wait before starting the server again, unless the app quits or the user
/// chooses another computer meanwhile.
fn wait_for_switch(shell: &Shell, rx: &Receiver<Msg>, wait: Duration) -> Ended {
    let until = Instant::now() + wait;
    loop {
        if shell.quitting() {
            return Ended::Quit;
        }
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Ended::Waited;
        }
        match rx.recv_timeout(left.min(Duration::from_millis(100))) {
            Ok(Msg::Switch(s)) => return Ended::Switch(s),
            Ok(Msg::Retry | Msg::Show) | Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return Ended::Quit,
        }
    }
}

/// The user's choice while the problem page is up and nothing runs. This
/// computer's own list is a choice only while desktop.json cannot be read:
/// the file is written anew then, and the server started. → the next step, or
/// None when nothing has changed.
fn choose(app: &AppHandle, s: Switch, restarts: &mut Restarts) -> Option<Step> {
    let shell = app.state::<Shell>();
    if !matches!((&s.to, shell.mode()), (To::ThisOne, Mode::Unknown(_))) {
        return leave_own(app, s, false);
    }
    if let Err(e) = shell.save_connect(None) {
        shell.log(&format!("desktop.json could not be read, and not be written either, so nothing was changed: {e}"));
        let _ = s.reply.send(Err(switch::NOT_SAVED_EITHER.into()));
        return None;
    }
    shell.log("desktop.json could not be read and was written anew: this program uses this computer's own list");
    restarts.reset();
    shell.want_window.store(true, Ordering::SeqCst);
    shell.set_phase(Phase::Starting);
    tray::follow(app);
    let _ = s.reply.send(Ok(()));
    Some(Step::Boot { restart: false })
}

/// The user chose another computer, which has just answered: save that
/// first (from then on nothing can start a server here, whatever happens
/// next), then stop this computer's own server and all it started. → the
/// next step, or None when nothing has changed. When something of the server
/// would not stop, the choice is taken back and the server started again.
/// `watching`: the server ran, or was about to be started again. Nothing
/// changes either when the user cancelled meanwhile (switch::Press).
fn leave_own(app: &AppHandle, s: Switch, watching: bool) -> Option<Step> {
    let shell = app.state::<Shell>();
    let (address, code, press) = match s.to {
        To::Computer { address, code, press } => (address, code, press),
        To::ThisOne => {
            let _ = s.reply.send(Ok(())); // it does already
            return None;
        }
    };
    // Looked at again here: this thread is the one that attaches.
    if other_server(&shell) {
        let _ = s.reply.send(Err(switch::NOT_ITS_OWN.into()));
        return None;
    }
    if !press.make() {
        let _ = s.reply.send(Err(switch::STOPPED.into()));
        return None;
    }
    if let Err(e) = shell.save_connect(Some(address.to_setting())) {
        shell.log(&format!("desktop.json could not be saved, so nothing was changed: {e}"));
        let _ = s.reply.send(Err(switch::NOT_SAVED.into()));
        return None;
    }
    shell.set_phase(Phase::Remote(Remote::Looking));
    let computer = address.with_port();
    shell.log(&format!("this program now opens the Job Hound at {computer}; no server is started on this computer"));
    if !stop_own(&shell, "to open another computer's Job Hound") {
        shell.log("no server of this app's was running");
    }
    match crate::server::end_leftovers(LEFTOVERS, false) {
        Ok(done) => {
            shell.log(&done);
            tray::follow(app);
            let _ = s.reply.send(Ok(()));
            Some(Step::Remote(Go::Open(code)))
        }
        Err(e) => {
            shell.log(&format!("this computer's own server did not stop completely ({e}); going back to it"));
            if let Err(e) = shell.save_connect(None) {
                shell.log(&format!("desktop.json could not be saved: {e}"));
            }
            shell.set_phase(Phase::Starting);
            let _ = s.reply.send(Err(switch::NOT_STOPPED.into()));
            Some(Step::Boot { restart: watching })
        }
    }
}

/// Whether a Job Hound server this app did not start runs on this computer
/// with this app's data folder: attached to, or (when none could be started
/// or attached to) still there by its run.json or its hold on the folder.
/// This app cannot stop it, and it would go on searching. Asked before
/// another computer is opened, also while desktop.json cannot be read: so
/// the data folder is looked at here itself, not through Shell::data.
pub fn other_server(shell: &Shell) -> bool {
    if matches!(shell.phase(), Phase::Running { owned: false, .. }) {
        return true;
    }
    if matches!(shell.mode(), Mode::Other) || shell.server.lock().is_ok_and(|g| g.is_some()) {
        return false;
    }
    let data = shell.dirs.data.as_deref();
    let named = data.and_then(RunFile::read);
    if let Some(run) = &named {
        let (probe, ours) = ask_named(shell, Some(run), run.port, health::CONNECT, Duration::from_secs(3));
        if is_running_there(&probe, ours) {
            return true;
        }
    }
    // Without a run.json that proves anything: the server the shell started
    // last may have said so itself.
    still_held(data.and_then(runfile::held), shell.another_runs.load(Ordering::SeqCst))
}

/// `held`: whether a server holds the data folder now (runfile::held);
/// `another_ran`: the last one this shell started ended because another did.
/// The hold is today's answer, and counts where the system can tell.
fn still_held(held: Option<bool>, another_ran: bool) -> bool {
    held.unwrap_or(another_ran)
}

/// What answers on the port run.json names is this data folder's own server:
/// it proves it, or it is silent or closing and run.json's process lives.
fn is_running_there(probe: &Probe, ours: Ours) -> bool {
    match probe {
        Probe::JobHound(_) => ours.proven,
        Probe::Silent | Probe::Busy => ours.here,
        Probe::Nothing | Probe::Other => false,
    }
}

/// Attach to this app's own Job Hound server already answering, or start
/// one. Err(None) when the app is quitting meanwhile; Err(Some(sentence))
/// when it could not start.
fn boot(app: &AppHandle, local: &Local, restart: bool) -> Result<Running, Option<String>> {
    let shell = app.state::<Shell>();
    if let Some(why) = crate::updater::test_build_refusal(app) {
        return Err(Some(why));
    }
    let env = port::env_port(std::env::var("JOB_HOUND_PORT").ok().as_deref());
    let remembered = shell.settings.lock().ok().and_then(|s| s.port);
    let preferred = port::preferred(env, remembered);
    let source = match (env, remembered) {
        (Some(_), _) => "JOB_HOUND_PORT",
        (None, Some(_)) => "remembered",
        _ => "the default",
    };
    if shell.data().is_none() {
        shell.log("this app's data folder could not be worked out, so no Job Hound server can prove it is this app's: none will be attached to");
    }
    let named = shell.run_file().map(|f| f.port);
    let plan = port::plan_boot(preferred, named, |p| {
        if p == preferred {
            let (settled, probe, ours) = settle_port(app, p, source);
            if let Settled::Go(d) = &settled {
                shell.log(&format!("port {p} ({source}): {}", said(d, &probe, ours)));
            }
            return settled;
        }
        // This app's own server, wherever run.json says it runs.
        let (settled, ..) = settle_port(app, p, NAMED);
        match &settled {
            Settled::Go(Decision::Attach) => shell.log(&format!("port {p} ({NAMED}): {ATTACHING}")),
            Settled::Go(_) => shell.log(&format!("port {p} ({NAMED}): this app's server is not there any more; looking at port {preferred}")),
            Settled::Stuck => shell.log(&format!(
                "port {p} ({NAMED}): whatever is there never answered, and run.json may be out of date; looking at port {preferred} \
                 (a server started there stops at once if this app's own server still holds the data folder)"
            )),
            Settled::Quit => {}
        }
        settled
    });
    match plan {
        // Attached where run.json says: that port is not remembered.
        Boot::Attach(port) => Ok(Running { port, owned: false }),
        Boot::Start(port) => match start_and_wait(app, local, port, restart) {
            Ok(r) => Ok(r),
            Err(StartFail::LostPort) => {
                shell.log(&format!("port {port} was taken while the server started; looking again"));
                match look(app, port, "after the server could not use it")? {
                    Decision::Attach => Ok(Running { port, owned: false }),
                    Decision::Fallback(why) => fallback(app, local, port, why, restart),
                    _ => Err(Some(format!(
                        "Job Hound's server stopped while it was starting, because port {port} was taken meanwhile. The lines below are the last it wrote."
                    ))),
                }
            }
            Err(StartFail::Problem(why)) => Err(Some(why)),
            Err(StartFail::Quitting) => Err(None),
        },
        Boot::Fallback(from, why) => fallback(app, local, from, why, restart),
        Boot::Stuck(port) => Err(Some(port::stuck_problem(port))),
        Boot::Quit => Err(None),
    }
}

/// How the log names the port this app's run.json names.
const NAMED: &str = "named in this app's run.json";
const ATTACHING: &str = "this app's own Job Hound server answers there and proves it uses this app's data folder; attaching, starting none";

/// Ask who is on `port` for a proof with a fresh nonce, and check the answer
/// against this app's run.json as it is now. → what answered, and what
/// run.json says about it.
fn ask(shell: &Shell, port: u16, connect: Duration, timeout: Duration) -> (Probe, Ours) {
    ask_named(shell, shell.run_file().as_ref(), port, connect, timeout)
}

fn ask_named(shell: &Shell, run: Option<&RunFile>, port: u16, connect: Duration, timeout: Duration) -> (Probe, Ours) {
    static NO_RANDOM_SAID: AtomicBool = AtomicBool::new(false);
    let nonce = runfile::nonce();
    if nonce.is_none() && !NO_RANDOM_SAID.swap(true, Ordering::SeqCst) {
        shell.log("the system gave no random bytes for a nonce, so no Job Hound server can prove it is this app's");
    }
    let probe = health::probe_with(port, connect, timeout, nonce.as_deref());
    let ours = port::ours(&probe, run, nonce.as_deref(), port, runfile::pid_alive);
    (probe, ours)
}

/// Who is on `port`, asked again while the answer may change by itself (a
/// busy, paused or closing Job Hound of this app's; a port being let go
/// of). → the settled answer (never Wait) and the last look.
fn settle_port(app: &AppHandle, port: u16, source: &str) -> (Settled, Probe, Ours) {
    let shell = app.state::<Shell>();
    let started = Instant::now();
    let mut said_wait = false;
    let mut last = (Probe::Nothing, Ours::default());
    let settled = port::settle(
        || {
            // A port that can be bound has no server on it: no need to ask
            // (asking a port nobody listens on costs half a second on
            // Windows). Otherwise ask who is there; a busy server may take a
            // while to answer.
            let bind = port::try_bind(port);
            let (probe, ours) = if bind == Bind::Free { (Probe::Nothing, Ours::default()) } else { ask(&shell, port, health::CONNECT, Duration::from_secs(5)) };
            if port::decide(&probe, bind, ours) == Decision::Wait && !said_wait {
                said_wait = true;
                shell.log(&format!("port {port} ({source}): {}; asking again", match (&probe, bind) {
                    (Probe::Silent, _) => "something accepts connections there but does not answer, and this app's run.json says its own server is there (busy or paused?)",
                    (Probe::Busy, _) => "this app's own server there says it is busy or closing",
                    (_, Bind::Refused) => "nothing answers, and the system does not let a program listen there",
                    _ => "nothing answers, but the port cannot be used yet",
                }));
            }
            last = (probe.clone(), ours);
            (probe, bind, ours)
        },
        |wait| sleep_unless_quitting(&shell, wait),
        || started.elapsed(),
    );
    if settled == Settled::Stuck {
        shell.log(&format!("port {port} ({source}): still no answer after {} s", started.elapsed().as_secs()));
    }
    (settled, last.0, last.1)
}

/// The log's words for a decision about the preferred port.
fn said(decision: &Decision, probe: &Probe, ours: Ours) -> String {
    match decision {
        Decision::Attach => ATTACHING.to_string(),
        Decision::Start => "free; starting the server there".to_string(),
        Decision::Fallback(Why::NotOurs) => "a Job Hound server answers there, but it is not this app's: it did not prove that it uses this app's data folder \
             (it may be another Windows account's Job Hound, or one started with another JOB_HOUND_DATA_DIR). Not attaching to it; this app starts its own server on another port"
            .to_string(),
        Decision::Fallback(Why::Taken) if matches!(probe, Probe::Silent | Probe::Busy) && ours.here => {
            format!("this app's own server there has said it is busy for {} s: taken", port::SILENT_BUDGET.as_secs())
        }
        Decision::Fallback(Why::Taken) if matches!(probe, Probe::Silent | Probe::Busy) => {
            "something accepts connections there but does not answer (or says it is busy), and this app's run.json does not say its own server is there: taken".to_string()
        }
        Decision::Fallback(Why::Taken) => "taken by something that is not Job Hound".to_string(),
        Decision::Fallback(Why::Reserved) => "the system does not let a program use it (a reserved port)".to_string(),
        Decision::Fallback(Why::OtherVersion(api)) => format!("a Job Hound server of another version answers there (api {api:?})"),
        Decision::Wait => String::new(),
    }
}

/// What is on `port` once it has settled, logged. Never Wait.
fn look(app: &AppHandle, port: u16, source: &str) -> Result<Decision, Option<String>> {
    let shell = app.state::<Shell>();
    let (settled, probe, ours) = settle_port(app, port, source);
    match settled {
        Settled::Go(d) => {
            shell.log(&format!("port {port} ({source}): {}", said(&d, &probe, ours)));
            Ok(d)
        }
        Settled::Quit => Err(None),
        Settled::Stuck => Err(Some(port::stuck_problem(port))),
    }
}

/// The server this shell started stopped at once because another server
/// already runs on this app's data folder (EXIT_ALREADY_RUNNING): attach to
/// that one, once it proves it, instead of counting a crash.
fn attach_running(app: &AppHandle, _: &Local) -> Result<Running, String> {
    let shell = app.state::<Shell>();
    let named = shell.run_file().map(|f| f.port);
    shell.log(&format!(
        "the server did not start: another Job Hound server already uses this app's data folder{}; attaching to that one",
        named.map(|p| format!(" (run.json names port {p})")).unwrap_or_default()
    ));
    let port = port::after_refusal(named, |p| settle_port(app, p, NAMED).0)?;
    shell.log(&format!("port {port} ({NAMED}): {ATTACHING}"));
    Ok(Running { port, owned: false })
}

/// Pick a port once and start there; once this app's own server runs there,
/// remember the port and say so (port::keep_fallback).
fn fallback(app: &AppHandle, local: &Local, from: u16, why: Why, restart: bool) -> Result<Running, Option<String>> {
    let shell = app.state::<Shell>();
    let picked = port::fallback_port(from, |p| port::try_bind(p) == Bind::Free).or_else(|| {
        shell.log("none of Job Hound's fallback ports is free; letting the system choose one");
        port::system_port()
    });
    let Some(to) = picked else {
        return Err(Some(format!("Port {from} cannot be used, and Job Hound could not find a free port to use instead.")));
    };
    shell.log(&format!("moving from port {from} to port {to}"));
    match start_and_wait(app, local, to, restart) {
        Ok(r) if port::keep_fallback(to, r.port, r.owned) => {
            shell.update_settings(|s| s.port = Some(to));
            shell.log(&format!("using port {to} from now on (saved in {})", shell.settings_path.display()));
            notify(app, &port::fallback_notice(from, to, &why));
            Ok(r)
        }
        Ok(r) => {
            shell.log(&format!("port {to} was not needed after all: this app's own server runs on port {}; nothing saved", r.port));
            Ok(r)
        }
        Err(StartFail::LostPort) => Err(Some(format!("Job Hound's server could not use port {to}: another program took it."))),
        Err(StartFail::Problem(why)) => Err(Some(why)),
        Err(StartFail::Quitting) => Err(None),
    }
}

fn start_and_wait(app: &AppHandle, local: &Local, port: u16, restart: bool) -> Result<Running, StartFail> {
    let shell = app.state::<Shell>();
    let dir = shell.dirs.server.clone().map_err(StartFail::Problem)?;
    if !restart && shell.want_window.load(Ordering::SeqCst) && !windows::has_main(app) {
        windows::show_starting(app);
    }
    if let Ok(mut t) = shell.tail.lock() {
        t.clear();
    }
    let started = Instant::now();
    let proc = ServerProcess::start(local, &dir, port, shell.server_log.clone(), shell.tail.clone()).map_err(StartFail::Problem)?;
    shell.log(&format!("started the server: pid {}, port {port}, from {}", proc.pid, dir.display()));
    if let Ok(mut g) = shell.server.lock() {
        *g = Some(proc);
    }
    let deadline = started + HEALTH_DEADLINE;
    loop {
        if shell.quitting() {
            return Err(StartFail::Quitting);
        }
        let (probe, ours) = ask(&shell, port, health::CONNECT_QUICK, Duration::from_secs(1));
        if probe.is_usable() && ours.proven {
            shell.another_runs.store(false, Ordering::SeqCst);
            shell.log(&format!("the server answered after {} ms", started.elapsed().as_millis()));
            return Ok(Running { port, owned: true });
        }
        if let Probe::JobHound(j) = &probe {
            if !j.supported() {
                stop_owned(&shell);
                return Err(StartFail::Problem(format!(
                    "Job Hound's server answered, but it speaks a version this desktop app does not know (api {}). Installing Job Hound again should fix this.",
                    j.api.map(|n| n.to_string()).unwrap_or_else(|| "missing".into())
                )));
            }
        }
        // A Job Hound answers there without proving it uses this app's data
        // folder (yet: the server writes run.json just after it starts listening).
        let unproven = probe.is_usable();
        let ended = {
            let Ok(mut g) = shell.server.lock() else { return Err(StartFail::Quitting) };
            let ended = match g.as_mut() {
                None => return Err(StartFail::Quitting), // stopped by the quit
                Some(p) => p.exited(),
            };
            if ended.is_some() {
                *g = None;
            }
            ended
        };
        if let Some(status) = ended {
            // Let the output threads write the last lines first.
            thread::sleep(Duration::from_millis(300));
            shell.log(&format!("the server ended while starting ({})", describe(status)));
            if status.code() == Some(EXIT_ALREADY_RUNNING) {
                shell.another_runs.store(true, Ordering::SeqCst);
                return attach_running(app, local).map_err(StartFail::Problem);
            }
            if matches!(probe, Probe::Other | Probe::Silent | Probe::Busy | Probe::JobHound(_)) || port::try_bind(port) != Bind::Free {
                return Err(StartFail::LostPort);
            }
            return Err(StartFail::Problem(format!(
                "Job Hound's server stopped while it was starting ({}). The lines below are the last it wrote.",
                describe(status)
            )));
        }
        if Instant::now() >= deadline {
            let p = shell.server.lock().ok().and_then(|mut g| g.take());
            if let Some(p) = p {
                p.kill();
            }
            return Err(StartFail::Problem(if unproven {
                format!(
                    "A Job Hound server answered on port {port}, but it did not prove within {} seconds that it uses this app's data folder, so this app did not use it. The lines below are the last the server it started wrote.",
                    HEALTH_DEADLINE.as_secs()
                )
            } else {
                format!("Job Hound's server did not answer within {} seconds. The lines below are the last it wrote.", HEALTH_DEADLINE.as_secs())
            }));
        }
        thread::sleep(Duration::from_millis(100));
    }
}

fn stop_owned(shell: &Shell) {
    let p = shell.server.lock().ok().and_then(|mut g| g.take());
    if let Some(p) = p {
        let outcome = p.stop(STOP_GRACE);
        shell.log(&outcome);
    }
}

fn on_running(app: &AppHandle, r: Running, restart: bool) {
    let shell = app.state::<Shell>();
    shell.set_phase(Phase::Running { port: r.port, owned: r.owned });
    let opened = if windows::has_main(app) {
        if restart {
            windows::reload_main(app, r.port);
            Ok(())
        } else {
            windows::open_main(app, r.port)
        }
    } else if windows::starting_shown(app) || (!restart && shell.want_window.load(Ordering::SeqCst)) {
        windows::open_main(app, r.port)
    } else {
        Ok(())
    };
    if let Err(e) = opened {
        shell.log(&format!("could not open the window: {e}"));
    }
}

/// Until the server stops by itself, the app quits, or the user chooses
/// another computer.
fn watch(app: &AppHandle, rx: &Receiver<Msg>, r: Running) -> Ended {
    let shell = app.state::<Shell>();
    let mut last_check = Instant::now();
    let mut misses = 0;
    let mut silent_since: Option<Instant> = None;
    let mut said_unproven = false;
    loop {
        match rx.recv_timeout(Duration::from_millis(250)) {
            Ok(Msg::Switch(s)) => return Ended::Switch(s),
            Ok(Msg::Retry | Msg::Show) | Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return Ended::Quit,
        }
        if shell.quitting() {
            return Ended::Quit;
        }
        if r.owned {
            let ended = {
                let Ok(mut g) = shell.server.lock() else { return Ended::Quit };
                let ended = match g.as_mut() {
                    None => return if shell.quitting() { Ended::Quit } else { Ended::Stopped("the server is gone".into()) },
                    Some(p) => p.exited(),
                };
                if ended.is_some() {
                    *g = None;
                }
                ended
            };
            if let Some(status) = ended {
                if shell.quitting() {
                    return Ended::Quit;
                }
                thread::sleep(Duration::from_millis(300));
                return Ended::Stopped(format!("the server stopped by itself ({})", describe(status)));
            }
        } else if last_check.elapsed() >= ATTACHED_CHECK {
            last_check = Instant::now();
            let (probe, ours) = ask(&shell, r.port, health::CONNECT, Duration::from_secs(3));
            match probe {
                p if p.is_usable() && ours.proven => {
                    if silent_since.take().is_some() || std::mem::take(&mut said_unproven) {
                        shell.log(&format!("the Job Hound server on port {} answers again", r.port));
                    }
                    misses = 0;
                }
                // Still listening but not answering (paused, busy) or busy
                // closing: it has not stopped, and nothing the shell could
                // start would get its port. Not a miss.
                Probe::Silent | Probe::Busy => {
                    if silent_since.is_none() {
                        silent_since = Some(Instant::now());
                        shell.log(&format!("the Job Hound server on port {} is not answering (busy or paused?); waiting for it", r.port));
                    }
                }
                // Gone, or replaced by a Job Hound that does not prove it is
                // this app's (another account's took the port): a miss.
                p => {
                    misses += 1;
                    if p.is_usable() && !said_unproven {
                        said_unproven = true;
                        shell.log(&format!("the Job Hound server on port {} answers, but no longer proves it uses this app's data folder", r.port));
                    }
                    if misses >= 2 {
                        return Ended::Stopped(format!("the Job Hound server on port {} that this app attached to stopped answering as this app's own", r.port));
                    }
                }
            }
        }
    }
}

/// What the server this app started (on `port`) says about its tasks. Asked
/// with the X-Job-Hound-Local header made now from the data folder's key and
/// run.json: without it the server's answer has no task counts. Only this
/// server is sent the header; nothing the shell sends while it looks for its
/// server carries one.
pub fn ask_tasks(shell: &Shell, port: u16) -> Probe {
    let header = match shell.local_header(port) {
        Ok(h) => Some(h),
        Err(why) => {
            shell.log(&format!("asking the server for its task counts without the header: {}", why.why()));
            None
        }
    };
    health::probe_counting(port, health::CONNECT, Duration::from_secs(3), header.as_deref())
}

/// Quit from the tray, a second copy's --quit, or the problem page. If this
/// app started the server and a task is running or waiting, or the server
/// did not say, ask first. Safe to call on the main thread (the work moves
/// off it).
pub fn request_quit(app: &AppHandle, why: &'static str) {
    let app = app.clone();
    let _ = thread::Builder::new().name("quit".into()).spawn(move || {
        let shell = app.state::<Shell>();
        if shell.quitting() || shell.asking_to_quit.swap(true, Ordering::SeqCst) {
            return;
        }
        let owned_port = shell.server.lock().ok().and_then(|g| g.as_ref().map(|p| p.port));
        if let Some(port) = owned_port {
            let asked = match ask::before_quit(&ask_tasks(&shell, port)) {
                Before::Go => None,
                Before::Busy { running, waiting } => {
                    shell.log(&format!("asked to quit ({why}) with {running} task(s) running and {waiting} waiting"));
                    Some(ask::quit_anyway(&app))
                }
                Before::Unknown => {
                    shell.log(&format!("asked to quit ({why}); the server did not say how many tasks are running, so the task counts are unknown"));
                    Some(ask::quit_unknown(&app))
                }
            };
            if let Some((quit, answer)) = asked {
                shell.log(&format!("the quit question was answered: {answer}"));
                if !quit {
                    shell.log("quit cancelled");
                    shell.asking_to_quit.store(false, Ordering::SeqCst);
                    return;
                }
            }
        }
        shell.log(&format!("quitting ({why})"));
        shell.quitting.store(true, Ordering::SeqCst);
        app.exit(0);
    });
}

/// A restart to update: the supervisor stops (the app counts as quitting,
/// so nothing starts the server again), the server this shell started is
/// stopped cleanly (the kill after STOP_GRACE is the backstop) and whatever
/// it left running from its own folder is ended, so that none of the
/// server's files is in use when the installer replaces them. A server the shell attached to is left
/// alone. → Ok(what happened) once nothing of the shell's server runs,
/// Err(why) if something still does (the caller then calls resume).
pub fn stop_for_update(app: &AppHandle) -> Result<String, String> {
    let shell = app.state::<Shell>();
    shell.quitting.store(true, Ordering::SeqCst);
    // The supervisor notices within a quarter of a second, and must be gone
    // before the server is taken from under it.
    let t = Instant::now();
    while SUPERVISING.load(Ordering::SeqCst) && t.elapsed() < Duration::from_secs(5) {
        thread::sleep(Duration::from_millis(20));
    }
    if !stop_own(&shell, "for the update") {
        shell.log(&match shell.phase() {
            Phase::Running { port, owned: false } => format!("leaving the Job Hound server on port {port} running: this app did not start it"),
            _ => "no server of this app's was running".to_string(),
        });
    }
    crate::server::end_leftovers(LEFTOVERS, false)
}

/// Stop the server this shell started, cleanly (the kill after STOP_GRACE is
/// the backstop). → whether there was one.
fn stop_own(shell: &Shell, why: &str) -> bool {
    let taken = shell.server.lock().ok().and_then(|mut g| g.take());
    let Some(p) = taken else { return false };
    shell.log(&format!("stopping the server (pid {}) {why}", p.pid));
    let outcome = p.stop(STOP_GRACE);
    shell.log(&outcome);
    true
}

/// After stop_for_update, when the update could not go ahead: the app is
/// not quitting after all; a new supervisor attaches or starts as at start,
/// or goes on with the other computer's Job Hound.
pub fn resume(app: &AppHandle) {
    let shell = app.state::<Shell>();
    let (tx, rx) = std::sync::mpsc::channel();
    if let Ok(mut s) = shell.to_supervisor.lock() {
        *s = tx;
    }
    shell.set_phase(Phase::Starting);
    shell.quitting.store(false, Ordering::SeqCst);
    shell.log(if shell.connected() {
        "going on with the other computer's Job Hound: the update did not go ahead"
    } else {
        "starting the server again: the update did not go ahead"
    });
    spawn(app.clone(), rx);
}

/// The app is ending (quit, or the system shutting down): stop the server
/// this shell started, and end what of Job Hound's it left running; leave
/// one it attached to alone, and the browser it may have opened for a sign-in.
pub fn on_exit(app: &AppHandle) {
    let Some(shell) = app.try_state::<Shell>() else { return };
    shell.quitting.store(true, Ordering::SeqCst);
    let taken = shell.server.lock().ok().and_then(|mut g| g.take());
    match taken {
        Some(p) => {
            shell.log(&format!("stopping the server (pid {})", p.pid));
            let outcome = p.stop(STOP_GRACE);
            shell.log(&outcome);
        }
        None => {
            if let Phase::Running { port, owned: false } = shell.phase() {
                shell.log(&format!("leaving the Job Hound server on port {port} running: this app did not start it"));
            }
        }
    }
    shell.log(&match crate::server::end_leftovers(LEFTOVERS, true) {
        Ok(done) => done,
        Err(e) => format!("not everything the server started has ended: {e}"),
    });
    shell.log("the shell exits");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_server_this_app_did_not_start_is_known_by_its_run_file() {
        let jh = |counted| Probe::JobHound(health::JobHound { api: Some(2), running: 0, waiting: 0, counted, proof: None });
        let (proven, here, neither) = (Ours { proven: true, here: true }, Ours { proven: false, here: true }, Ours::default());
        assert!(is_running_there(&jh(false), proven));
        // Another account's Job Hound on that port is not this data folder's.
        assert!(!is_running_there(&jh(false), neither));
        assert!(!is_running_there(&jh(false), here));
        // Paused or closing, with run.json's process alive: still there.
        assert!(is_running_there(&Probe::Silent, here));
        assert!(is_running_there(&Probe::Busy, here));
        assert!(!is_running_there(&Probe::Silent, neither));
        // Stopped, or another program on the port (a run.json left behind).
        assert!(!is_running_there(&Probe::Nothing, here));
        assert!(!is_running_there(&Probe::Other, here));
    }

    #[test]
    fn a_server_that_proves_nothing_is_known_by_its_hold_or_by_what_the_last_one_said() {
        // Its run.json is gone or broken, but the data folder is held.
        assert!(still_held(Some(true), false));
        assert!(still_held(Some(true), true));
        // It has stopped since: connecting works without starting the app again.
        assert!(!still_held(Some(false), true));
        assert!(!still_held(Some(false), false));
        // Where the system cannot tell, the last server's own word counts.
        assert!(still_held(None, true));
        assert!(!still_held(None, false));
    }
}
