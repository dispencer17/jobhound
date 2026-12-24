//! Which port the shell uses, and what it does there.
//!
//! The port: JOB_HOUND_PORT if set, else the one remembered in desktop.json,
//! else 8787. A port on 127.0.0.1 is shared by every account on the computer
//! and by every Job Hound started with another data folder, so "ours" means a
//! server that proves it uses this app's data folder: its health answer
//! carries a valid proof for the secret in that folder's run.json
//! (runfile.rs), and only from the port run.json names (ours()). First, when
//! run.json names another port, the shell looks there (the user's own
//! server, wherever it runs; a listener there that stays silent for 30 s
//! leaves the decision to the preferred port, see plan_boot); then, by what
//! answers on the preferred port:
//!
//! - a Job Hound server the shell supports that proves it is ours → attach
//!   to it, start nothing (and remember no port);
//! - a Job Hound server that does not prove it (no run.json, no proof or a
//!   wrong one: another account's, or another data folder's) → asked once
//!   more half a second later (this app's own server writes run.json just
//!   after it starts listening), then like another program: move;
//! - nothing, and the port can be bound → start the server there;
//! - something that accepts but does not answer yet, or answers 503, while
//!   run.json says our own server is there (that port, a live process) → a
//!   Job Hound that is busy, paused or closing: ask again, for up to 30 s.
//!   Never a reason to move: a stalled Job Hound would otherwise get a second
//!   server on the same data folder. Still silent after that → the problem
//!   page. Without that, it is just a taken port: move;
//! - nothing answers but the port cannot be bound → ask again a few times
//!   (a port being let go of), then move;
//! - anything else (another program, a Job Hound of another version, a port
//!   Windows has reserved) → pick a port once, start there, and remember it
//!   (and say so) once this app's own server runs there (keep_fallback).
//!
//! The port picked is the first that can be bound of 8788-8799, then
//! 18787-18799: below Windows' dynamic range (49152-65535), where Hyper-V,
//! WSL and WinNAT reserve blocks that can cover a remembered port after a
//! restart. Only when all of those are taken does the system choose one.

use std::io::ErrorKind;
use std::net::{Ipv4Addr, TcpListener};
use std::ops::RangeInclusive;
use std::time::Duration;

use crate::health::Probe;
use crate::runfile::RunFile;

pub const DEFAULT_PORT: u16 = 8787;

/// Where a fallback port is looked for, in order.
pub const FALLBACK_PORTS: [RangeInclusive<u16>; 2] = [8788..=8799, 18787..=18799];

/// How long a port whose listener does not answer (or answers "busy") is
/// asked again before the shell gives up on it.
pub const SILENT_BUDGET: Duration = Duration::from_secs(30);
/// How many times a port nobody answers on but that cannot be bound is
/// tried before the shell moves.
pub const UNBINDABLE_TRIES: u32 = 4;
/// The pause between two looks.
pub const LOOK_AGAIN: Duration = Duration::from_secs(1);
/// A Job Hound that answers without proving it is ours is asked once more
/// after this pause before the shell moves away from it: this app's own
/// server writes run.json a moment after it starts listening.
pub const PROVE_AGAIN: Duration = Duration::from_millis(500);

/// JOB_HOUND_PORT as given: a whole number from 1 to 65535, else nothing.
pub fn env_port(value: Option<&str>) -> Option<u16> {
    let v = value?.trim();
    if v.is_empty() || !v.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    v.parse::<u16>().ok().filter(|p| *p > 0)
}

pub fn preferred(env: Option<u16>, remembered: Option<u16>) -> u16 {
    env.or(remembered).unwrap_or(DEFAULT_PORT)
}

/// Whether the server could listen on 127.0.0.1:port right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Bind {
    Free,
    /// Something else holds it.
    InUse,
    /// The system does not let a program listen there (Windows: an excluded
    /// port range, WSAEACCES).
    Refused,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    Attach,
    Start,
    /// Ask again in a moment: the answer may change by itself.
    Wait,
    Fallback(Why),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Why {
    /// Another program answers or holds the port.
    Taken,
    /// The system will not let a program use the port (a reserved range).
    Reserved,
    /// A Job Hound server answers, but speaks a health `api` this shell does not support.
    OtherVersion(Option<u64>),
    /// A Job Hound server answers, but does not prove it uses this app's data
    /// folder: another account's, or one started with another data folder.
    NotOurs,
}

/// What this app's own run.json says about a listener.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Ours {
    /// Its health answer carried a valid proof for this app's data folder.
    pub proven: bool,
    /// run.json names this port and its process is alive: a listener there
    /// that does not answer may be our own server, busy, paused or closing.
    pub here: bool,
}

/// What this app's run.json (read just before the look) says about the
/// listener on `port`, which answered `probe` to a request carrying `nonce`.
/// Only the port run.json names counts. The server writes the port it really
/// listens on, so its own proofs always come from there; a valid proof from
/// any other port comes from a program that passes this app's server's
/// answers on (and so sits between the app and its server), not from the
/// server. `alive` asks whether run.json's process is running.
pub fn ours(probe: &Probe, run: Option<&RunFile>, nonce: Option<&str>, port: u16, alive: impl FnOnce(u32) -> bool) -> Ours {
    let Some(run) = run.filter(|r| r.port == port) else {
        return Ours::default();
    };
    let proven = match (probe, nonce) {
        (Probe::JobHound(j), Some(n)) => run.proves(n, j.proof.as_deref()),
        _ => false,
    };
    Ours { proven, here: proven || alive(run.pid) }
}

pub fn decide(probe: &Probe, bind: Bind, ours: Ours) -> Decision {
    match probe {
        Probe::JobHound(j) if !j.supported() => Decision::Fallback(Why::OtherVersion(j.api)),
        Probe::JobHound(_) if ours.proven => Decision::Attach,
        Probe::JobHound(_) => Decision::Fallback(Why::NotOurs),
        Probe::Other => Decision::Fallback(Why::Taken),
        Probe::Silent | Probe::Busy if ours.here => Decision::Wait,
        Probe::Silent | Probe::Busy => Decision::Fallback(Why::Taken),
        Probe::Nothing if bind == Bind::Free => Decision::Start,
        Probe::Nothing => Decision::Wait,
    }
}

/// What the shell does about its port once the answer has settled.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Settled {
    /// Attach, Start or Fallback (never Wait).
    Go(Decision),
    /// Something accepted connections there for the whole budget without
    /// answering: neither attach, start nor move.
    Stuck,
    /// The app is quitting.
    Quit,
}

/// Look at the port, and look again while the answer may change by itself.
///
/// `look` gives what answers there, whether it can be bound and what run.json
/// says about it; `pause` waits (false when the app is quitting meanwhile);
/// `elapsed` is the time since the first look.
pub fn settle(
    mut look: impl FnMut() -> (Probe, Bind, Ours),
    mut pause: impl FnMut(Duration) -> bool,
    elapsed: impl Fn() -> Duration,
) -> Settled {
    let mut unbindable = 0;
    let mut asked_again = false;
    loop {
        let (probe, bind, ours) = look();
        match decide(&probe, bind, ours) {
            // Possibly this app's own server between listening and writing
            // run.json: one more look before moving away from it.
            Decision::Fallback(Why::NotOurs) if !asked_again => {
                asked_again = true;
                if !pause(PROVE_AGAIN) {
                    return Settled::Quit;
                }
            }
            Decision::Wait => {
                let give_up = match probe {
                    Probe::Nothing => {
                        unbindable += 1;
                        unbindable >= UNBINDABLE_TRIES
                    }
                    _ => elapsed() >= SILENT_BUDGET,
                };
                if give_up {
                    return match (probe, bind) {
                        (Probe::Silent, _) => Settled::Stuck,
                        (Probe::Nothing, Bind::Refused) => Settled::Go(Decision::Fallback(Why::Reserved)),
                        // Busy for the whole budget, or held by something that does
                        // not accept connections: another program.
                        _ => Settled::Go(Decision::Fallback(Why::Taken)),
                    };
                }
                if !pause(LOOK_AGAIN) {
                    return Settled::Quit;
                }
            }
            d => return Settled::Go(d),
        }
    }
}

/// What the shell does at start, once each port it looked at has settled.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Boot {
    /// Attach to the server on this port (this app's own, proven). Remember nothing.
    Attach(u16),
    /// Start the server on this port.
    Start(u16),
    /// Move away from this port, for this reason.
    Fallback(u16, Why),
    /// Something on this port neither answers nor lets go: the problem page.
    Stuck(u16),
    Quit,
}

/// The start-up decision. `named` is the port this app's run.json names, if
/// any; `look` settles one port (settle() with real probes, in supervisor.rs).
///
/// The named port comes first when it is not the preferred one: a server
/// that proves it is ours is attached to wherever it runs, and one that is
/// ours but busy is waited for there, as on the preferred port. Anything else
/// there (nothing, or someone else) means run.json is out of date, and the
/// preferred port decides.
///
/// A listener there that stays silent for the whole wait also leaves the
/// decision to the preferred port, instead of the problem page: "its process
/// is alive" cannot tell this app's paused server from a stale run.json whose
/// process id Windows has given to another program, and a stale file must
/// not keep Job Hound from starting for good. Starting there is safe: a
/// server that finds this app's own server still holding the data folder
/// stops at once (exit code 20) and the shell turns to that server.
pub fn plan_boot(preferred: u16, named: Option<u16>, mut look: impl FnMut(u16) -> Settled) -> Boot {
    if let Some(port) = named.filter(|p| *p != preferred) {
        match look(port) {
            Settled::Go(Decision::Attach) => return Boot::Attach(port),
            Settled::Quit => return Boot::Quit,
            Settled::Go(_) | Settled::Stuck => {}
        }
    }
    match look(preferred) {
        Settled::Go(Decision::Attach) => Boot::Attach(preferred),
        Settled::Go(Decision::Start) => Boot::Start(preferred),
        Settled::Go(Decision::Fallback(why)) => Boot::Fallback(preferred, why),
        // settle() never answers Wait; were it to, starting is not safe.
        Settled::Go(Decision::Wait) | Settled::Stuck => Boot::Stuck(preferred),
        Settled::Quit => Boot::Quit,
    }
}

/// The server the shell started exited with runfile::EXIT_ALREADY_RUNNING:
/// another server already runs on this app's data folder. → the port to
/// attach to (named by run.json, and proved there), or a sentence for the
/// problem page. `look` settles one port.
pub fn after_refusal(named: Option<u16>, look: impl FnOnce(u16) -> Settled) -> Result<u16, String> {
    let Some(port) = named else {
        return Err("Job Hound's server did not start because another Job Hound server uses the same data folder, but that server's run.json could not be read. Press Try again; if this keeps happening, stop the other Job Hound first.".into());
    };
    match look(port) {
        Settled::Go(Decision::Attach) => Ok(port),
        Settled::Stuck => Err(stuck_problem(port)),
        _ => Err(format!(
            "Job Hound's server did not start because another Job Hound server uses the same data folder (on port {port}), but that server does not answer as this app's own. Press Try again; if this keeps happening, stop the other Job Hound first."
        )),
    }
}

pub fn try_bind(port: u16) -> Bind {
    match TcpListener::bind((Ipv4Addr::LOCALHOST, port)) {
        Ok(_) => Bind::Free,
        Err(e) if e.kind() == ErrorKind::PermissionDenied => Bind::Refused,
        Err(_) => Bind::InUse,
    }
}

/// After a move to the fallback port `to`, the start there ended with a
/// server on `running_on`, started by this shell or not. Whether `to` is
/// saved in desktop.json and the move announced: only once this app's own
/// server runs on `to`. When the server started there stopped because this
/// app's server already runs on the data folder (exit code 20) and the shell
/// attached to that one, nothing moved, and nothing is saved or said.
pub fn keep_fallback(to: u16, running_on: u16, started_here: bool) -> bool {
    started_here && running_on == to
}

/// The first port of FALLBACK_PORTS, other than `from`, that `can_use` accepts.
pub fn fallback_port(from: u16, mut can_use: impl FnMut(u16) -> bool) -> Option<u16> {
    FALLBACK_PORTS.iter().flat_map(|r| r.clone()).filter(|p| *p != from).find(|p| can_use(*p))
}

/// A port the system says is free now (from its dynamic range): the last resort.
pub fn system_port() -> Option<u16> {
    TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).ok()?.local_addr().ok().map(|a| a.port())
}

/// The sentence the one-time notification uses.
pub fn fallback_notice(from: u16, to: u16, why: &Why) -> String {
    match why {
        Why::Taken => format!(
            "Port {from} is in use by another program, so Job Hound now uses port {to}. It will keep using {to} from now on."
        ),
        Why::Reserved => format!(
            "Windows does not let programs use port {from} at the moment (it is reserved), so Job Hound now uses port {to}. It will keep using {to} from now on."
        ),
        Why::OtherVersion(_) => format!(
            "A different version of Job Hound is already running on port {from}, so this one uses port {to}. It will keep using {to} from now on."
        ),
        Why::NotOurs => format!(
            "Another Job Hound is running on port {from} (another Windows account's, or one using another data folder), so this one uses port {to}. It will keep using {to} from now on."
        ),
    }
}

/// The problem page's sentence for a port that accepts but never answers.
pub fn stuck_problem(port: u16) -> String {
    format!(
        "Something on port {port} accepts connections but has not answered for {} seconds, so Job Hound neither started nor moved to another port. \
         If it is Job Hound running in a terminal (npm start), it may be paused: a text selection in that window pauses it, so press Esc there. \
         Then press Try again.",
        SILENT_BUDGET.as_secs()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::health::JobHound;
    use crate::runfile::{hmac_sha256, to_hex, RunFile};
    use std::cell::Cell;

    fn jh(api: Option<u64>) -> Probe {
        Probe::JobHound(JobHound { api, running: 0, waiting: 0, counted: false, proof: None })
    }

    const SECRET: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
    const NONCE: &str = "0123456789abcdef0123456789abcdef";
    /// The process run.json names in these tests.
    const PID: u32 = 4242;

    /// This app's run.json, naming `port`.
    fn run_file(port: u16) -> RunFile {
        RunFile::parse(&format!(r#"{{"port":{port},"pid":{PID},"secret":"{SECRET}","startedAt":"2026-12-17T09:30:00.000Z"}}"#)).unwrap()
    }

    /// A supported Job Hound's answer carrying the valid proof of `nonce` for SECRET.
    fn proving(nonce: &str) -> Probe {
        let secret: Vec<u8> = (0u8..32).collect();
        Probe::JobHound(JobHound { api: Some(2), running: 0, waiting: 0, counted: false, proof: Some(to_hex(&hmac_sha256(&secret, nonce.as_bytes()))) })
    }

    #[test]
    fn a_proof_counts_only_from_the_port_run_json_names() {
        let run = run_file(8790);
        let asked = Cell::new(None);
        let alive = |pid| {
            asked.set(Some(pid));
            true
        };
        // This app's own server, on the port run.json names: proven.
        assert_eq!(ours(&proving(NONCE), Some(&run), Some(NONCE), 8790, alive), Ours { proven: true, here: true });
        // The same valid proof from another port comes from a program that
        // passes this app's server's answers on (and sits between the app and
        // its server): not ours, and not where run.json says our server is.
        assert_eq!(ours(&proving(NONCE), Some(&run), Some(NONCE), 8787, |_| true), Ours::default());
        // No proof, a proof of another nonce, or no nonce at all: not proven.
        // Where run.json names the port, a live process there is still `here`.
        assert_eq!(ours(&jh(Some(2)), Some(&run), Some(NONCE), 8790, alive), Ours { proven: false, here: true });
        assert_eq!(asked.get(), Some(PID), "run.json's process is the one asked about");
        let other = "fedcba9876543210fedcba9876543210";
        assert_eq!(ours(&proving(other), Some(&run), Some(NONCE), 8790, |_| false), Ours::default());
        assert_eq!(ours(&proving(NONCE), Some(&run), None, 8790, |_| false), Ours::default());
        // A listener that does not answer, where run.json says: here while its process lives.
        assert_eq!(ours(&Probe::Silent, Some(&run), Some(NONCE), 8790, |_| true), Ours { proven: false, here: true });
        assert_eq!(ours(&Probe::Busy, Some(&run), Some(NONCE), 8790, |_| false), Ours::default());
        // No run.json: nothing is ours.
        assert_eq!(ours(&proving(NONCE), None, Some(NONCE), 8790, |_| true), Ours::default());
    }

    /// run.json says nothing about this listener.
    const STRANGER: Ours = Ours { proven: false, here: false };
    /// It proved that it uses this app's data folder.
    const PROVEN: Ours = Ours { proven: true, here: true };
    /// run.json names this port and a live process, but no valid proof came.
    const OURS_HERE: Ours = Ours { proven: false, here: true };

    #[test]
    fn env_port_accepts_only_plain_port_numbers() {
        assert_eq!(env_port(Some("18787")), Some(18787));
        assert_eq!(env_port(Some(" 8787 ")), Some(8787));
        assert_eq!(env_port(Some("1")), Some(1));
        assert_eq!(env_port(Some("65535")), Some(65535));
        for bad in ["", " ", "0", "65536", "-1", "+80", "80a", "0x50", "8787.0", "99999999999999999999"] {
            assert_eq!(env_port(Some(bad)), None, "{bad:?}");
        }
        assert_eq!(env_port(None), None);
    }

    #[test]
    fn preference_order() {
        assert_eq!(preferred(Some(18787), Some(59000)), 18787);
        assert_eq!(preferred(None, Some(59000)), 59000);
        assert_eq!(preferred(None, None), DEFAULT_PORT);
    }

    #[test]
    fn decisions() {
        // This app's own server, proven: attach, whether or not the port could be bound.
        assert_eq!(decide(&jh(Some(2)), Bind::InUse, PROVEN), Decision::Attach);
        assert_eq!(decide(&jh(Some(2)), Bind::Free, PROVEN), Decision::Attach);
        // A Job Hound that does not prove it is ours (another account's, or
        // another data folder's): moved away from like any other program,
        // even where run.json names this port.
        assert_eq!(decide(&jh(Some(2)), Bind::InUse, STRANGER), Decision::Fallback(Why::NotOurs));
        assert_eq!(decide(&jh(Some(2)), Bind::InUse, OURS_HERE), Decision::Fallback(Why::NotOurs));
        // Another version (one from before /open, say): moved away from,
        // proven or not.
        assert_eq!(decide(&jh(Some(1)), Bind::Free, STRANGER), Decision::Fallback(Why::OtherVersion(Some(1))));
        assert_eq!(decide(&jh(Some(1)), Bind::Free, PROVEN), Decision::Fallback(Why::OtherVersion(Some(1))));
        assert_eq!(decide(&jh(None), Bind::InUse, STRANGER), Decision::Fallback(Why::OtherVersion(None)));
        assert_eq!(decide(&Probe::Other, Bind::InUse, STRANGER), Decision::Fallback(Why::Taken));
        assert_eq!(decide(&Probe::Other, Bind::InUse, OURS_HERE), Decision::Fallback(Why::Taken));
        assert_eq!(decide(&Probe::Nothing, Bind::Free, STRANGER), Decision::Start);
        assert_eq!(decide(&Probe::Nothing, Bind::Free, OURS_HERE), Decision::Start);
        // A listener that has not answered yet, where run.json says our own
        // server is: a busy, paused or closing Job Hound. Not moved away from yet.
        assert_eq!(decide(&Probe::Silent, Bind::InUse, OURS_HERE), Decision::Wait);
        assert_eq!(decide(&Probe::Busy, Bind::InUse, OURS_HERE), Decision::Wait);
        // Anywhere else it is just a taken port.
        assert_eq!(decide(&Probe::Silent, Bind::InUse, STRANGER), Decision::Fallback(Why::Taken));
        assert_eq!(decide(&Probe::Busy, Bind::InUse, STRANGER), Decision::Fallback(Why::Taken));
        // A port being let go of: asked again, whoever it was.
        assert_eq!(decide(&Probe::Nothing, Bind::InUse, STRANGER), Decision::Wait);
        assert_eq!(decide(&Probe::Nothing, Bind::Refused, STRANGER), Decision::Wait);
    }

    /// settle() against a script of answers, on a made-up clock: each look
    /// takes `look_cost`, each pause what it was asked for.
    fn settle_script(script: &[(Probe, Bind, Ours)], look_cost: Duration) -> (Settled, usize, Duration) {
        let clock = Cell::new(Duration::ZERO);
        let i = Cell::new(0usize);
        let out = settle(
            || {
                clock.set(clock.get() + look_cost);
                let n = i.get();
                i.set(n + 1);
                script[n.min(script.len() - 1)].clone()
            },
            |d| {
                clock.set(clock.get() + d);
                true
            },
            || clock.get(),
        );
        (out, i.get(), clock.get())
    }

    #[test]
    fn a_silent_job_hound_that_wakes_up_is_attached_to_and_nothing_moves() {
        let mut script = vec![(Probe::Silent, Bind::InUse, OURS_HERE); 3];
        script.push((jh(Some(2)), Bind::InUse, PROVEN));
        let (out, looks, _) = settle_script(&script, Duration::from_secs(5));
        assert_eq!(out, Settled::Go(Decision::Attach));
        assert_eq!(looks, 4);
    }

    #[test]
    fn silent_for_the_whole_budget_is_stuck_never_a_fallback() {
        let (out, looks, spent) = settle_script(&[(Probe::Silent, Bind::InUse, OURS_HERE)], Duration::from_secs(5));
        assert_eq!(out, Settled::Stuck);
        assert!(spent >= SILENT_BUDGET && spent < SILENT_BUDGET + Duration::from_secs(7), "{spent:?}");
        assert!(looks >= 5, "{looks}");
    }

    #[test]
    fn a_closing_job_hound_lets_go_and_the_server_starts_there() {
        let script = [(Probe::Busy, Bind::InUse, OURS_HERE), (Probe::Busy, Bind::InUse, OURS_HERE), (Probe::Nothing, Bind::Free, STRANGER)];
        assert_eq!(settle_script(&script, Duration::from_millis(5)).0, Settled::Go(Decision::Start));
    }

    #[test]
    fn busy_for_the_whole_budget_is_another_program() {
        assert_eq!(settle_script(&[(Probe::Busy, Bind::InUse, OURS_HERE)], Duration::from_millis(5)).0, Settled::Go(Decision::Fallback(Why::Taken)));
    }

    #[test]
    fn a_port_being_let_go_of_is_tried_again_before_moving() {
        let script = [(Probe::Nothing, Bind::InUse, STRANGER), (Probe::Nothing, Bind::InUse, STRANGER), (Probe::Nothing, Bind::Free, STRANGER)];
        assert_eq!(settle_script(&script, Duration::from_millis(500)).0, Settled::Go(Decision::Start));
        let (out, looks, _) = settle_script(&[(Probe::Nothing, Bind::InUse, STRANGER)], Duration::from_millis(500));
        assert_eq!(out, Settled::Go(Decision::Fallback(Why::Taken)));
        assert_eq!(looks, UNBINDABLE_TRIES as usize);
    }

    #[test]
    fn a_reserved_port_moves_with_its_own_reason() {
        let (out, looks, _) = settle_script(&[(Probe::Nothing, Bind::Refused, STRANGER)], Duration::from_millis(500));
        assert_eq!(out, Settled::Go(Decision::Fallback(Why::Reserved)));
        assert_eq!(looks, UNBINDABLE_TRIES as usize);
    }

    #[test]
    fn clear_answers_are_not_asked_again() {
        let once = |script: &[(Probe, Bind, Ours)]| settle_script(script, Duration::ZERO);
        assert_eq!(once(&[(Probe::Other, Bind::InUse, STRANGER)]), (Settled::Go(Decision::Fallback(Why::Taken)), 1, Duration::ZERO));
        assert_eq!(once(&[(Probe::Nothing, Bind::Free, STRANGER)]).0, Settled::Go(Decision::Start));
        assert_eq!(once(&[(jh(Some(2)), Bind::InUse, PROVEN)]).0, Settled::Go(Decision::Attach));
        // A silent listener that is not ours: no waiting.
        assert_eq!(once(&[(Probe::Silent, Bind::InUse, STRANGER)]), (Settled::Go(Decision::Fallback(Why::Taken)), 1, Duration::ZERO));
    }

    #[test]
    fn a_job_hound_that_does_not_prove_itself_is_asked_once_more_before_the_shell_moves() {
        // This app's own server that has just started listening writes
        // run.json a moment later: proven on the second look, attached to.
        let script = [(jh(Some(2)), Bind::InUse, STRANGER), (jh(Some(2)), Bind::InUse, PROVEN)];
        assert_eq!(settle_script(&script, Duration::ZERO), (Settled::Go(Decision::Attach), 2, PROVE_AGAIN));
        // Someone else's Job Hound: still unproven after the pause, so moved
        // away from; asked twice, not more.
        assert_eq!(
            settle_script(&[(jh(Some(2)), Bind::InUse, STRANGER)], Duration::ZERO),
            (Settled::Go(Decision::Fallback(Why::NotOurs)), 2, PROVE_AGAIN)
        );
        assert!(PROVE_AGAIN >= Duration::from_millis(300) && PROVE_AGAIN <= Duration::from_secs(1), "{PROVE_AGAIN:?}");
    }

    #[test]
    fn a_fallback_port_is_saved_only_once_this_apps_own_server_runs_there() {
        // Started there and proved itself: saved, and the notice is sent.
        assert!(keep_fallback(8788, 8788, true));
        // The server started there stopped because this app's own server
        // already runs elsewhere (exit code 20), and the shell attached to
        // that one: nothing moved, so nothing is saved or announced.
        assert!(!keep_fallback(8788, 8787, false));
        assert!(!keep_fallback(8788, 8788, false));
    }

    #[test]
    fn quitting_while_waiting_stops_at_once() {
        let out = settle(|| (Probe::Silent, Bind::InUse, OURS_HERE), |_| false, || Duration::ZERO);
        assert_eq!(out, Settled::Quit);
    }

    /// A made-up computer: what answers on each port (a port not listed has
    /// nothing on it and can be bound), and this app's run.json: the port it
    /// names, whether its process is alive, and whether the server on that
    /// port holds its secret (so proves it). `relays` are ports where a
    /// program passes the answers of the server that holds the secret on,
    /// valid proofs included. What is ours is worked out by ours() itself.
    struct World {
        at: Vec<(u16, Probe, Bind)>,
        run: Option<(u16, bool, bool)>,
        relays: Vec<u16>,
    }

    fn world(at: Vec<(u16, Probe, Bind)>, run: Option<(u16, bool, bool)>) -> World {
        World { at, run, relays: Vec::new() }
    }

    impl World {
        fn look(&self, port: u16) -> (Probe, Bind, Ours) {
            let (probe, bind) = self.at.iter().find(|(p, ..)| *p == port).map(|(_, pr, b)| (pr.clone(), *b)).unwrap_or((Probe::Nothing, Bind::Free));
            let holds = self.run.is_some_and(|(p, _, proves)| p == port && proves) || self.relays.contains(&port);
            let probe = match probe {
                Probe::JobHound(j) if holds && j.supported() => proving(NONCE),
                p => p,
            };
            let file = self.run.map(|(p, ..)| run_file(p));
            let alive = self.run.is_some_and(|(_, alive, _)| alive);
            let ours = ours(&probe, file.as_ref(), Some(NONCE), port, |pid| pid == PID && alive);
            (probe, bind, ours)
        }

        fn settle(&self, port: u16) -> Settled {
            let clock = Cell::new(Duration::ZERO);
            settle(
                || {
                    clock.set(clock.get() + Duration::from_millis(5));
                    self.look(port)
                },
                |d| {
                    clock.set(clock.get() + d);
                    true
                },
                || clock.get(),
            )
        }

        /// plan_boot() here, and the ports it looked at, in order.
        fn boot(&self, preferred: u16) -> (Boot, Vec<u16>) {
            let mut looked = Vec::new();
            let plan = plan_boot(preferred, self.run.map(|(p, ..)| p), |port| {
                looked.push(port);
                self.settle(port)
            });
            (plan, looked)
        }
    }

    #[allow(non_snake_case)]
    fn JH() -> Probe {
        jh(Some(2))
    }

    #[test]
    fn another_accounts_job_hound_on_the_preferred_port_is_not_attached_to() {
        // No run.json at all: this app's server is not running anywhere.
        let w = world(vec![(8787, JH(), Bind::InUse)], None);
        assert_eq!(w.boot(8787), (Boot::Fallback(8787, Why::NotOurs), vec![8787]));
        // run.json names that port and a live process, but whatever answers
        // there does not prove it (an old file, its process id given to
        // another program): still not ours.
        let w = world(vec![(8787, JH(), Bind::InUse)], Some((8787, true, false)));
        assert_eq!(w.boot(8787).0, Boot::Fallback(8787, Why::NotOurs));
    }

    #[test]
    fn a_job_hound_with_another_data_folder_is_not_attached_to_and_ours_is() {
        // A development server with another JOB_HOUND_DATA_DIR on 8787; this
        // app's own server runs on 8790: attached to there, 8787 not looked at.
        let w = world(vec![(8787, JH(), Bind::InUse), (8790, JH(), Bind::InUse)], Some((8790, true, true)));
        assert_eq!(w.boot(8787), (Boot::Attach(8790), vec![8790]));
    }

    #[test]
    fn a_program_passing_on_our_servers_proofs_from_another_port_is_not_attached_to() {
        // run.json names 8790, where nothing runs now; on 8787 a program
        // passes on the answers of a server that holds this app's secret,
        // valid proofs included. It is not the server run.json names.
        let mut w = world(vec![(8787, JH(), Bind::InUse)], Some((8790, true, true)));
        w.relays = vec![8787];
        assert_eq!(w.boot(8787), (Boot::Fallback(8787, Why::NotOurs), vec![8790, 8787]));
        // The same program on the port run.json names is that server, as far
        // as anyone on this computer can tell (a port has one listener).
        let mut w = world(vec![(8787, JH(), Bind::InUse)], Some((8787, true, false)));
        w.relays = vec![8787];
        assert_eq!(w.boot(8787).0, Boot::Attach(8787));
    }

    #[test]
    fn this_apps_own_server_is_attached_to_wherever_run_json_says_it_runs() {
        let w = world(vec![(8787, JH(), Bind::InUse)], Some((8787, true, true)));
        assert_eq!(w.boot(8787), (Boot::Attach(8787), vec![8787]), "the preferred port is looked at once");
        let w = world(vec![(8787, Probe::Other, Bind::InUse), (18790, JH(), Bind::InUse)], Some((18790, true, true)));
        assert_eq!(w.boot(8787), (Boot::Attach(18790), vec![18790]));
    }

    #[test]
    fn a_run_json_whose_server_is_gone_leaves_the_decision_to_the_preferred_port() {
        // Its server ended without removing it (killed, a crash): nothing there now.
        let w = world(vec![], Some((8790, false, false)));
        assert_eq!(w.boot(8787), (Boot::Start(8787), vec![8790, 8787]));
        // Its port has been taken by something else since.
        let w = world(vec![(8790, Probe::Other, Bind::InUse)], Some((8790, false, false)));
        assert_eq!(w.boot(8787).0, Boot::Start(8787));
        let w = world(vec![(8790, JH(), Bind::InUse), (8787, JH(), Bind::InUse)], Some((8790, true, false)));
        assert_eq!(w.boot(8787), (Boot::Fallback(8787, Why::NotOurs), vec![8790, 8787]));
    }

    #[test]
    fn a_silent_listener_is_waited_for_only_where_run_json_says_our_server_is() {
        // Ours (run.json names the port, its process is alive): today's rule,
        // wait, then the problem page.
        let w = world(vec![(8787, Probe::Silent, Bind::InUse)], Some((8787, true, false)));
        assert_eq!(w.boot(8787).0, Boot::Stuck(8787));
        // Not ours: no run.json, a process that has ended, or run.json naming
        // another port: a taken port, moved away from at once.
        for run in [None, Some((8787, false, false)), Some((8790, true, false))] {
            let w = world(vec![(8787, Probe::Silent, Bind::InUse)], run);
            assert_eq!(w.boot(8787).0, Boot::Fallback(8787, Why::Taken), "{run:?}");
        }
    }

    #[test]
    fn a_stalled_listener_on_the_port_run_json_names_never_blocks_the_start_for_good() {
        // run.json names 8790 and a live process, and something there accepts
        // connections without answering. It may be this app's own server,
        // paused; or the file is stale, its process id given to another
        // program since, and the listener someone else's. After the 30 s wait
        // the preferred port decides. A server started there while this app's
        // own server still holds the data folder stops at once (exit code 20),
        // and the shell then waits for that server; a stale file no longer
        // keeps Job Hound from starting.
        let w = world(vec![(8790, Probe::Silent, Bind::InUse)], Some((8790, true, false)));
        assert_eq!(w.boot(8787), (Boot::Start(8787), vec![8790, 8787]));
        let w = world(vec![(8790, Probe::Silent, Bind::InUse), (8787, Probe::Other, Bind::InUse)], Some((8790, true, false)));
        assert_eq!(w.boot(8787), (Boot::Fallback(8787, Why::Taken), vec![8790, 8787]));
    }

    #[test]
    fn a_busy_listener_is_waited_for_only_where_run_json_says_our_server_is() {
        // Ours: asked again for the whole budget, and busy all that time even
        // so: taken (as before).
        let ours = world(vec![(8787, Probe::Busy, Bind::InUse)], Some((8787, true, false)));
        assert_eq!(ours.settle(8787), Settled::Go(Decision::Fallback(Why::Taken)));
        let theirs = world(vec![(8787, Probe::Busy, Bind::InUse)], None);
        assert_eq!(theirs.boot(8787).0, Boot::Fallback(8787, Why::Taken));
    }

    #[test]
    fn a_server_that_refused_to_start_hands_over_to_the_one_run_json_names() {
        let proven = |_| Settled::Go(Decision::Attach);
        assert_eq!(after_refusal(Some(8790), proven), Ok(8790));
        let e = after_refusal(None, proven).unwrap_err();
        assert!(e.contains("run.json") && e.contains("same data folder"), "{e}");
        let e = after_refusal(Some(8790), |_| Settled::Go(Decision::Fallback(Why::NotOurs))).unwrap_err();
        assert!(e.contains("8790") && e.contains("same data folder"), "{e}");
        assert_eq!(after_refusal(Some(8790), |_| Settled::Stuck), Err(stuck_problem(8790)));
    }

    #[test]
    fn quitting_while_looking_at_the_named_port_quits() {
        assert_eq!(plan_boot(8787, Some(8790), |_| Settled::Quit), Boot::Quit);
    }

    #[test]
    fn fallback_ports_are_below_the_dynamic_range_in_a_fixed_order() {
        assert_eq!(fallback_port(8787, |_| true), Some(8788));
        assert_eq!(fallback_port(8788, |_| true), Some(8789), "never the port it moves from");
        assert_eq!(fallback_port(8787, |p| p > 8790), Some(8791));
        assert_eq!(fallback_port(8787, |p| p >= 18787), Some(18787));
        assert_eq!(fallback_port(8787, |_| false), None);
        let mut tried = Vec::new();
        let _ = fallback_port(8787, |p| {
            tried.push(p);
            false
        });
        assert!(tried.iter().all(|p| *p < 49152), "{tried:?}");
        assert_eq!(tried.len(), 12 + 13);
    }

    #[test]
    fn binding() {
        let held = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = held.local_addr().unwrap().port();
        assert_eq!(try_bind(port), Bind::InUse);
        drop(held);
        assert!(system_port().is_some_and(|p| p > 0));
    }

    #[test]
    fn notices_name_both_ports_and_the_reason() {
        let t = fallback_notice(8787, 8788, &Why::Taken);
        assert!(t.contains("8787") && t.contains("8788") && t.contains("another program"));
        let r = fallback_notice(63477, 8788, &Why::Reserved);
        assert!(r.contains("63477") && r.contains("reserved") && !r.contains("another program"), "{r}");
        let v = fallback_notice(8787, 8788, &Why::OtherVersion(Some(1)));
        assert!(v.contains("different version"));
        let n = fallback_notice(8787, 8788, &Why::NotOurs);
        assert!(n.contains("8787") && n.contains("8788") && n.contains("another Windows account") && n.contains("another data folder"), "{n}");
        assert!(stuck_problem(8787).contains("8787"));
    }
}
