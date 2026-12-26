//! "Who answers on this port?": `GET /api/health` on 127.0.0.1, read as data.
//!
//! A Job Hound server says so itself: `"app": "job-hound"` and `"api": <n>`,
//! the version of what the shell relies on (this module, the port, the
//! one-time links and the task counts). The shell attaches only to a server
//! whose `api` it supports.
//!
//! Every account on the computer can ask 127.0.0.1, so a request from this
//! computer that proves nothing gets the short answer, without the task
//! counts. The quit and update questions need them, so the shell asks the
//! server it started with the `X-Job-Hound-Local` header (localkey.rs), and
//! no one else: the looks for its server send nothing but the nonce. An
//! answer without counts (`counted` false) says nothing about tasks, and the
//! shell asks before quitting then too (ask.rs).
//!
//! "A Job Hound" is not "this user's Job Hound": every account on the
//! computer shares 127.0.0.1. So the shell may send `?proof=<nonce>`, and the
//! answer's `"proof"` is checked against the run file of the shell's own data
//! folder (runfile.rs) before the shell attaches.

use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::time::Duration;

use serde_json::Value;

/// The health `api` numbers this shell can work with. 2 is the version with
/// `/open/<ticket>`, which the window goes through, and the program header
/// the task counts need; a version 1 server has neither.
pub const SUPPORTED_API: &[u64] = &[2];

/// The most of an answer the shell reads; a health answer is a few hundred bytes.
pub const MAX_ANSWER: u64 = 256 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Probe {
    /// Nothing accepted a connection.
    Nothing,
    /// Something accepted the connection and said nothing before the time
    /// ran out (or stopped in the middle of an HTTP answer). A Job Hound
    /// server whose event loop is stalled looks exactly like this, so it is
    /// never taken for another program.
    Silent,
    /// An HTTP answer saying "busy" (503): what a Job Hound server answers
    /// while it is closing.
    Busy,
    /// Something answered, and it is not Job Hound (or not with a health
    /// answer, or it closed the connection without a word).
    Other,
    /// A Job Hound server.
    JobHound(JobHound),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JobHound {
    /// `api` as the server gave it, when it is a whole number.
    pub api: Option<u64>,
    pub running: u64,
    pub waiting: u64,
    /// Whether the answer said how many tasks are running and waiting.
    pub counted: bool,
    /// `proof` as the server gave it (asked for with a nonce), when it is a
    /// short string. Checked by runfile.rs, not here.
    pub proof: Option<String>,
}

impl JobHound {
    pub fn supported(&self) -> bool {
        self.api.is_some_and(|n| SUPPORTED_API.contains(&n))
    }
}

impl Probe {
    /// A Job Hound server this shell can attach to.
    pub fn is_usable(&self) -> bool {
        matches!(self, Probe::JobHound(j) if j.supported())
    }
}

/// How long a connection on 127.0.0.1 may take. Windows retries a refused
/// loopback connection for about two seconds before it gives up, so this
/// also bounds how long "nothing listens" takes to find out; a listening
/// server accepts in well under a millisecond.
pub const CONNECT: Duration = Duration::from_millis(500);
/// The same while a server the shell started is expected to begin listening
/// any moment: short, so the wait notices it quickly.
pub const CONNECT_QUICK: Duration = Duration::from_millis(150);

/// Ask the server on `port`, for a proof of `nonce` (hex from
/// runfile::nonce()) when one is given. `connect` bounds the connection,
/// `timeout` the reading of the answer. Nothing else is sent: this is how
/// the shell looks for its server, before it knows whose server is there.
pub fn probe_with(port: u16, connect: Duration, timeout: Duration, nonce: Option<&str>) -> Probe {
    ask(port, connect, timeout, &request_text(port, nonce, None))
}

/// Ask the server this shell started for its task counts, with the
/// `X-Job-Hound-Local` header (localkey.rs) when one could be made.
pub fn probe_counting(port: u16, connect: Duration, timeout: Duration, header: Option<&str>) -> Probe {
    ask(port, connect, timeout, &request_text(port, None, header))
}

fn ask(port: u16, connect: Duration, timeout: Duration, request: &str) -> Probe {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let Ok(mut s) = TcpStream::connect_timeout(&addr, connect) else {
        return Probe::Nothing;
    };
    let _ = s.set_read_timeout(Some(timeout));
    let _ = s.set_write_timeout(Some(Duration::from_secs(2)));
    if s.write_all(request.as_bytes()).is_err() {
        return Probe::Other;
    }
    let mut raw = Vec::new();
    let mut timed_out = false;
    let mut buf = [0u8; 4096];
    let mut limited = (&mut s).take(MAX_ANSWER);
    loop {
        match limited.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => raw.extend_from_slice(&buf[..n]),
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            // A read error after some bytes (a reset after the answer) still
            // leaves a complete answer to look at.
            Err(e) => {
                timed_out = matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut);
                break;
            }
        }
    }
    if timed_out && is_silence(&raw) {
        return Probe::Silent;
    }
    read_answer(&raw)
}

/// The request, with `?proof=<nonce>` when a proof is wanted and the header
/// when one is given. Only a nonce of hex digits is put in the address, and
/// only a value of the header's own shape is sent.
fn request_text(port: u16, nonce: Option<&str>, header: Option<&str>) -> String {
    let query = match nonce {
        Some(n) if !n.is_empty() && n.bytes().all(|b| b.is_ascii_hexdigit()) => format!("?proof={n}"),
        _ => String::new(),
    };
    let local = match header {
        Some(h) if crate::localkey::is_header(h) => format!("X-Job-Hound-Local: {h}\r\n"),
        _ => String::new(),
    };
    format!(
        "GET /api/health{query} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: application/json\r\n{local}User-Agent: job-hound-desktop\r\nConnection: close\r\n\r\n"
    )
}

/// What arrived before the time ran out says nothing about who is there:
/// nothing at all, or the start of an HTTP answer that stopped part way.
/// Anything else (a banner of another protocol) is an answer from another
/// program.
pub fn is_silence(raw: &[u8]) -> bool {
    raw.is_empty() || (raw.starts_with(b"HTTP/1.") && http_body(raw).is_none())
}

/// A raw HTTP/1.x answer → what it says about the server.
pub fn read_answer(raw: &[u8]) -> Probe {
    match http_body(raw) {
        Some((200, body)) => read_health(&body),
        Some((503, _)) => Probe::Busy,
        _ => Probe::Other,
    }
}

/// The JSON body of a health answer → what it says about the server.
pub fn read_health(body: &[u8]) -> Probe {
    let Ok(Value::Object(map)) = serde_json::from_slice::<Value>(body) else {
        return Probe::Other;
    };
    if map.get("app").and_then(Value::as_str) != Some("job-hound") {
        return Probe::Other;
    }
    let count = |key: &str| map.get("tasks").and_then(|t| t.get(key)).and_then(Value::as_u64);
    let (running, waiting) = (count("running"), count("waiting"));
    let proof = map.get("proof").and_then(Value::as_str).filter(|p| p.len() <= 128).map(String::from);
    Probe::JobHound(JobHound {
        api: map.get("api").and_then(Value::as_u64),
        running: running.unwrap_or(0),
        waiting: waiting.unwrap_or(0),
        counted: running.is_some() && waiting.is_some(),
        proof,
    })
}

/// Status code and body of an HTTP/1.x answer (chunked or not), or None when
/// it is not one.
pub fn http_body(raw: &[u8]) -> Option<(u16, Vec<u8>)> {
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = std::str::from_utf8(&raw[..split]).ok()?;
    let rest = &raw[split + 4..];
    let mut lines = head.split("\r\n");
    let status_line = lines.next()?;
    let mut parts = status_line.splitn(3, ' ');
    let version = parts.next()?;
    if !version.starts_with("HTTP/1.") {
        return None;
    }
    let status: u16 = parts.next()?.parse().ok()?;
    let mut chunked = false;
    let mut length: Option<usize> = None;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else { continue };
        let (name, value) = (name.trim().to_ascii_lowercase(), value.trim());
        if name == "transfer-encoding" && value.to_ascii_lowercase().split(',').any(|v| v.trim() == "chunked") {
            chunked = true;
        } else if name == "content-length" {
            length = value.parse().ok();
        }
    }
    let body = if chunked {
        dechunk(rest)?
    } else if let Some(n) = length {
        if rest.len() < n {
            return None;
        }
        rest[..n].to_vec()
    } else {
        rest.to_vec()
    };
    Some((status, body))
}

fn dechunk(mut rest: &[u8]) -> Option<Vec<u8>> {
    let mut body = Vec::new();
    loop {
        let eol = rest.windows(2).position(|w| w == b"\r\n")?;
        let size_text = std::str::from_utf8(&rest[..eol]).ok()?;
        let size = usize::from_str_radix(size_text.split(';').next()?.trim(), 16).ok()?;
        rest = &rest[eol + 2..];
        if size == 0 {
            return Some(body);
        }
        // The size is whatever the other side wrote, up to the largest
        // number there is: it is added to nothing.
        body.extend_from_slice(rest.get(..size)?);
        rest = rest[size..].get(2..)?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn answer(status: &str, body: &str) -> Vec<u8> {
        format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len()).into_bytes()
    }

    #[test]
    fn a_job_hound_server_with_a_supported_api() {
        let p = read_answer(&answer("200 OK", r#"{"ok":true,"app":"job-hound","api":2,"tasks":{"running":2,"waiting":1}}"#));
        assert_eq!(p, Probe::JobHound(JobHound { api: Some(2), running: 2, waiting: 1, counted: true, proof: None }));
        assert!(p.is_usable());
    }

    #[test]
    fn the_short_answer_an_unpaired_device_gets_still_names_the_app() {
        let p = read_answer(&answer("200 OK", r#"{"ok":true,"needsPairing":true,"app":"job-hound","api":2}"#));
        assert_eq!(p, Probe::JobHound(JobHound { api: Some(2), running: 0, waiting: 0, counted: false, proof: None }));
        assert!(p.is_usable());
    }

    #[test]
    fn the_answer_a_caller_without_the_header_gets_names_the_app_but_counts_nothing() {
        // What a caller on this computer that proves nothing gets: no task
        // counts, so "no task is running" cannot be read from it.
        let p = read_answer(&answer("200 OK", r#"{"ok":true,"app":"job-hound","api":2,"locked":true}"#));
        assert_eq!(p, Probe::JobHound(JobHound { api: Some(2), running: 0, waiting: 0, counted: false, proof: None }));
        assert!(p.is_usable());
        let p = read_answer(&answer("200 OK", r#"{"ok":true,"app":"job-hound","api":2,"locked":true,"proof":"ab"}"#));
        assert!(matches!(p, Probe::JobHound(JobHound { counted: false, proof: Some(_), .. })), "{p:?}");
    }

    #[test]
    fn counts_are_counted_only_when_both_are_whole_numbers() {
        let p = read_answer(&answer("200 OK", r#"{"app":"job-hound","api":2,"tasks":{"running":0,"waiting":0}}"#));
        assert_eq!(p, Probe::JobHound(JobHound { api: Some(2), running: 0, waiting: 0, counted: true, proof: None }));
        for tasks in [r#"{}"#, r#"{"running":1}"#, r#"{"waiting":1}"#, r#"null"#, r#"[0,0]"#, r#"{"running":1.5,"waiting":0}"#] {
            let p = read_answer(&answer("200 OK", &format!(r#"{{"app":"job-hound","api":2,"tasks":{tasks}}}"#)));
            assert!(matches!(p, Probe::JobHound(JobHound { counted: false, .. })), "{tasks}");
        }
    }

    #[test]
    fn this_shell_speaks_api_2_only() {
        // The server it needs answers /open; one that speaks an earlier
        // version would only ever show the window a locked page.
        assert_eq!(SUPPORTED_API, &[2]);
    }

    #[test]
    fn another_api_version_is_job_hound_but_not_usable() {
        for api in ["1", "3", "0", "\"2\"", "2.5", "null", "-1"] {
            let p = read_answer(&answer("200 OK", &format!(r#"{{"ok":true,"app":"job-hound","api":{api}}}"#)));
            assert!(matches!(p, Probe::JobHound(_)), "{api}");
            assert!(!p.is_usable(), "{api}");
        }
        let p = read_answer(&answer("200 OK", r#"{"ok":true,"app":"job-hound"}"#));
        assert!(!p.is_usable(), "no api at all");
    }

    #[test]
    fn anything_else_is_other() {
        // The spike-era server: right shape, but it does not say who it is.
        assert_eq!(read_answer(&answer("200 OK", r#"{"ok":true,"capabilities":["data"],"tasks":{"running":0,"waiting":0}}"#)), Probe::Other);
        assert_eq!(read_answer(&answer("200 OK", r#"{"ok":true,"app":"Job-Hound","api":2}"#)), Probe::Other);
        assert_eq!(read_answer(&answer("200 OK", r#"{"ok":true,"app":["job-hound"],"api":2}"#)), Probe::Other);
        assert_eq!(read_answer(&answer("404 Not Found", r#"{"ok":true,"app":"job-hound","api":2}"#)), Probe::Other);
        assert_eq!(read_answer(&answer("200 OK", "<html>job-hound</html>")), Probe::Other);
        assert_eq!(read_answer(&answer("200 OK", "[]")), Probe::Other);
        assert_eq!(read_answer(b""), Probe::Other);
        assert_eq!(read_answer(b"SSH-2.0-OpenSSH_9.0\r\n"), Probe::Other);
        assert_eq!(read_answer(b"HTTP/2 200\r\n\r\n{}"), Probe::Other);
    }

    #[test]
    fn task_counts_that_are_not_counts_are_zero() {
        let p = read_answer(&answer("200 OK", r#"{"app":"job-hound","api":2,"tasks":{"running":"3","waiting":-1}}"#));
        assert_eq!(p, Probe::JobHound(JobHound { api: Some(2), running: 0, waiting: 0, counted: false, proof: None }));
    }

    #[test]
    fn chunked_answers_are_read() {
        let body = r#"{"app":"job-hound","api":2,"tasks":{"running":0,"waiting":3}}"#;
        let (a, b) = body.split_at(10);
        let raw = format!(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{a}\r\n{:x};ext=1\r\n{b}\r\n0\r\n\r\n",
            a.len(),
            b.len()
        );
        assert_eq!(read_answer(raw.as_bytes()), Probe::JobHound(JobHound { api: Some(2), running: 0, waiting: 3, counted: true, proof: None }));
        // Cut off mid-chunk: not an answer.
        assert_eq!(read_answer(&raw.as_bytes()[..raw.len() - 12]), Probe::Other);
    }

    #[test]
    fn a_hostile_answer_is_other_and_never_ends_the_program() {
        // Anyone on the network can answer (connect.rs), and the release
        // build ends at the first panic.
        let head = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n";
        for chunk in [
            // size + 2 is past the largest number there is.
            "ffffffffffffffff\r\nabc\r\n",
            "fffffffffffffffe\r\nabc\r\n",
            "fffffffffffffffd\r\nabc\r\n",
            "7fffffffffffffff\r\nabc\r\n",
            "ffffffff\r\nabc\r\n",
            "fffffffe\r\nabc\r\n",
            // More than a number can hold, and what is no size at all.
            "fffffffffffffffff\r\nabc\r\n",
            "-1\r\nabc\r\n",
            "+-2\r\nabc\r\n",
            "\r\nabc\r\n",
            ";ext\r\nabc\r\n",
            "zz\r\nabc\r\n",
            "\u{661}\r\nabc\r\n",
            // Cut off at every place of a chunk.
            "3",
            "3\r",
            "3\r\n",
            "3\r\nabc",
            "3\r\nabc\r",
            "3\r\nabc\r\n",
        ] {
            assert_eq!(read_answer(format!("{head}{chunk}").as_bytes()), Probe::Other, "{chunk:?}");
        }
        for (what, raw) in [
            ("a length past the largest number", &b"HTTP/1.1 200 OK\r\nContent-Length: 18446744073709551615\r\n\r\n{}"[..]),
            ("a length that is no number", b"HTTP/1.1 200 OK\r\nContent-Length: 99999999999999999999999\r\n\r\n{}"),
            ("a negative length", b"HTTP/1.1 200 OK\r\nContent-Length: -1\r\n\r\n{}"),
            ("no status", b"HTTP/1.1\r\n\r\n"),
            ("a status past u16", b"HTTP/1.1 70000 OK\r\n\r\n{}"),
            ("a head that is not UTF-8", b"HTTP/1.1 200 OK\r\nX: \xff\xfe\r\n\r\n{}"),
            ("only the end of a head", b"\r\n\r\n"),
            ("a name without a value", b"HTTP/1.1 200 OK\r\nTransfer-Encoding\r\n:\r\n\r\n[]"),
            ("a body that is not UTF-8", b"HTTP/1.1 200 OK\r\n\r\n\xff\xfe{\x00"),
        ] {
            assert_eq!(read_answer(raw), Probe::Other, "{what}");
            let _ = is_silence(raw);
        }
        // JSON nested deeper than a stack: refused, not followed.
        let deep = format!("HTTP/1.1 200 OK\r\n\r\n{}", "[".repeat(200_000));
        assert_eq!(read_answer(deep.as_bytes()), Probe::Other);
        // Every start of a good answer, as when the connection breaks off.
        let body = r#"{"app":"job-hound","api":2,"proof":"ab"}"#;
        let good = format!("{head}{:x};a=b\r\n{body}\r\n0\r\n\r\n", body.len());
        for n in 0..good.len() {
            let _ = read_answer(&good.as_bytes()[..n]);
            let _ = is_silence(&good.as_bytes()[..n]);
        }
        assert!(read_answer(good.as_bytes()).is_usable());
    }

    #[test]
    fn content_length_bounds_the_body_and_a_short_body_is_not_an_answer() {
        let mut raw = answer("200 OK", r#"{"app":"job-hound","api":2}"#);
        raw.extend_from_slice(b"garbage after the body");
        assert!(read_answer(&raw).is_usable());
        let cut = answer("200 OK", r#"{"app":"job-hound","api":2}"#);
        assert_eq!(read_answer(&cut[..cut.len() - 3]), Probe::Other);
    }

    #[test]
    fn without_a_length_the_body_runs_to_the_end() {
        let raw = b"HTTP/1.0 200 OK\r\nConnection: close\r\n\r\n{\"app\":\"job-hound\",\"api\":2}";
        assert!(read_answer(raw).is_usable());
    }

    #[test]
    fn a_closed_port_is_nothing() {
        // Bind and drop: the port is very likely free for the moment after.
        let port = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap().local_addr().unwrap().port();
        assert_eq!(probe_with(port, CONNECT_QUICK, Duration::from_millis(500), None), Probe::Nothing);
    }

    #[test]
    fn a_listener_that_never_answers_is_silent_not_another_program() {
        // A Job Hound whose event loop is stalled (a text selection in its
        // terminal, a debugger, a long database step) is accepted by the
        // system's backlog and says nothing. That is not "another program".
        let l = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = l.local_addr().unwrap().port();
        assert_eq!(probe_with(port, CONNECT, Duration::from_millis(300), None), Probe::Silent);
        drop(l);
    }

    #[test]
    fn a_stall_in_the_middle_of_an_answer_is_silent() {
        let l = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = l.local_addr().unwrap().port();
        let t = std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{\"app\":");
            std::thread::sleep(Duration::from_millis(800));
        });
        assert_eq!(probe_with(port, CONNECT, Duration::from_millis(300), None), Probe::Silent);
        t.join().unwrap();
    }

    #[test]
    fn a_program_that_closes_at_once_or_talks_another_language_is_other() {
        let l = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = l.local_addr().unwrap().port();
        let t = std::thread::spawn(move || {
            // The first connection is closed without a word; the second gets a
            // banner that is not HTTP, then nothing.
            drop(l.accept().unwrap());
            let (mut s, _) = l.accept().unwrap();
            let _ = s.write_all(b"SSH-2.0-OpenSSH_9.0\r\n");
            std::thread::sleep(Duration::from_millis(800));
        });
        assert_eq!(probe_with(port, CONNECT, Duration::from_millis(300), None), Probe::Other);
        assert_eq!(probe_with(port, CONNECT, Duration::from_millis(300), None), Probe::Other);
        t.join().unwrap();
    }

    #[test]
    fn a_503_is_busy() {
        // What a Job Hound server answers while it is closing.
        assert_eq!(read_answer(&answer("503 Service Unavailable", r#"{"error":"Job Hound is closing."}"#)), Probe::Busy);
        assert_eq!(read_answer(&answer("503 Service Unavailable", "")), Probe::Busy);
        assert!(!Probe::Busy.is_usable() && !Probe::Silent.is_usable());
    }

    #[test]
    fn the_proof_is_read_as_given_and_only_when_it_is_a_short_string() {
        let proof = "66fc66f2575a06af5f464345a49885beccb7cf1f922c7d126d3fe36c31683e0c";
        let p = read_answer(&answer("200 OK", &format!(r#"{{"app":"job-hound","api":2,"proof":"{proof}"}}"#)));
        assert_eq!(p, Probe::JobHound(JobHound { api: Some(2), running: 0, waiting: 0, counted: false, proof: Some(proof.into()) }));
        for odd in ["7", "null", "[\"ab\"]", &format!("\"{}\"", "a".repeat(129))] {
            let p = read_answer(&answer("200 OK", &format!(r#"{{"app":"job-hound","api":2,"proof":{odd}}}"#)));
            assert!(matches!(p, Probe::JobHound(JobHound { proof: None, .. })), "{odd}");
        }
    }

    #[test]
    fn a_nonce_is_sent_in_the_address_and_nothing_else_is() {
        let nonce = "0123456789abcdef0123456789abcdef";
        assert!(request_text(8787, Some(nonce), None).starts_with(&format!("GET /api/health?proof={nonce} HTTP/1.1\r\nHost: 127.0.0.1:8787\r\n")));
        for not_a_nonce in [None, Some(""), Some("ab cd"), Some("ab&x=1"), Some("ab\r\nX: y")] {
            assert!(request_text(8787, not_a_nonce, None).starts_with("GET /api/health HTTP/1.1\r\n"), "{not_a_nonce:?}");
        }
    }

    const HEADER: &str = "1.1797508800.00febc20f5bc38103dd0c04e7b731ebafe246fb37cda913ee93680e3cc4d0122";

    #[test]
    fn the_header_is_sent_only_when_given_and_of_its_shape() {
        let with = request_text(8787, None, Some(HEADER));
        assert!(with.starts_with("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:8787\r\n"), "{with}");
        assert_eq!(with.matches("X-Job-Hound-Local").count(), 1, "{with}");
        assert!(with.contains(&format!("\r\nX-Job-Hound-Local: {HEADER}\r\n")), "{with}");
        assert!(with.ends_with("\r\n\r\n"));
        // Without one, nothing: the proof probe and every look for the
        // server send no header at all.
        assert!(!request_text(8787, None, None).contains("X-Job-Hound"));
        assert!(!request_text(8787, Some("00ff"), None).contains("X-Job-Hound"));
        for bad in ["", "1", &format!("{HEADER}\r\nX-Other: 1"), &format!("{HEADER} "), &HEADER.to_uppercase(), &HEADER[..HEADER.len() - 1]] {
            let text = request_text(8787, None, Some(bad));
            assert!(!text.contains("X-Job-Hound") && !text.contains("X-Other"), "{bad:?}");
            assert_eq!(text.matches("\r\n\r\n").count(), 1, "{bad:?}");
        }
    }

    #[test]
    fn probe_with_asks_for_the_proof_on_the_wire() {
        let l = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = l.local_addr().unwrap().port();
        let t = std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut buf = [0u8; 1024];
            let n = s.read(&mut buf).unwrap();
            let line = String::from_utf8_lossy(&buf[..n]).lines().next().unwrap_or("").to_string();
            let body = r#"{"app":"job-hound","api":2,"proof":"ab"}"#;
            let _ = s.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len()).as_bytes());
            line
        });
        let p = probe_with(port, CONNECT, Duration::from_secs(2), Some("00ff"));
        assert_eq!(t.join().unwrap(), "GET /api/health?proof=00ff HTTP/1.1");
        assert!(matches!(p, Probe::JobHound(JobHound { proof: Some(ref x), .. }) if x == "ab"), "{p:?}");
    }

    /// One request read by a listener on a free port, answered with `body`.
    fn one_request(body: &'static str) -> (u16, std::thread::JoinHandle<String>) {
        let l = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = l.local_addr().unwrap().port();
        let t = std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut buf = [0u8; 2048];
            let n = s.read(&mut buf).unwrap();
            let _ = s.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len()).as_bytes());
            String::from_utf8_lossy(&buf[..n]).into_owned()
        });
        (port, t)
    }

    #[test]
    fn probe_counting_sends_the_header_and_reads_the_counts() {
        let (port, t) = one_request(r#"{"app":"job-hound","api":2,"tasks":{"running":1,"waiting":2}}"#);
        let p = probe_counting(port, CONNECT, Duration::from_secs(2), Some(HEADER));
        let sent = t.join().unwrap();
        assert!(sent.starts_with("GET /api/health HTTP/1.1\r\n"), "{sent}");
        assert!(sent.contains(&format!("\r\nX-Job-Hound-Local: {HEADER}\r\n")), "{sent}");
        assert_eq!(p, Probe::JobHound(JobHound { api: Some(2), running: 1, waiting: 2, counted: true, proof: None }));
        // Without a header: the short answer, counts unknown.
        let (port, t) = one_request(r#"{"ok":true,"app":"job-hound","api":2,"locked":true}"#);
        let p = probe_counting(port, CONNECT, Duration::from_secs(2), None);
        assert!(!t.join().unwrap().contains("X-Job-Hound"));
        assert!(matches!(p, Probe::JobHound(JobHound { counted: false, .. })), "{p:?}");
    }

    #[test]
    fn the_proof_probe_sends_no_header() {
        let (port, t) = one_request(r#"{"app":"job-hound","api":2,"proof":"ab"}"#);
        let _ = probe_with(port, CONNECT, Duration::from_secs(2), Some("00ff"));
        let sent = t.join().unwrap();
        assert!(!sent.contains("X-Job-Hound") && !sent.contains("Cookie"), "{sent}");
    }
}
