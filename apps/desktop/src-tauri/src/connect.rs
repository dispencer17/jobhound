//! Another computer's Job Hound: the address the user gives for it, the code
//! that pairs with it, and the question whether it answers there.
//!
//! An address is `host`, `host:port` or `http://host:port` (a "/" at the end
//! is fine); the port is 8787 when it is left out. The host is a number of
//! Tailscale's (100.64.0.0/10) or of a private home network (10/8,
//! 172.16/12, 192.168/16), or a name. What the text alone can say is said by
//! Address::parse; what a name stands for, and whether an address is this
//! computer's own, may change, so find() asks that again at every look.
//!
//! The window goes to the address as it was given, never to the number a
//! name stands for: what the web view keeps for a page (its pass too)
//! belongs to the address.
//!
//! Two more things must hold each time before anything is asked or opened
//! there (may_open()), because what answers gets that pass:
//! - a Tailscale number is reached through this computer's own Tailscale
//!   (tailscale.rs). While that is off, the ordinary network carries it, and
//!   a stranger there can answer;
//! - an address on a home network, where nothing is encrypted, is one the
//!   user went on with after being told so. That is kept with the address
//!   (desktop.json's `connect.homeNetworkAccepted`), so a name that stood for
//!   a Tailscale number and stands for a home one today opens nothing.
//!
//! look() asks `GET /api/health` there. That request says nothing about this
//! computer: no key, no nonce, no header or cookie of Job Hound's. It is the
//! only thing the shell itself ever sends to another computer.

use std::fmt;
use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream, ToSocketAddrs, UdpSocket};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::Url;

use crate::datadir::js_trim;
use crate::health::{self, Probe};
use crate::port::DEFAULT_PORT;
use crate::tailscale::{self, Way};

/// The lowest health `api` the window can be opened on. A higher one is
/// fine: the page comes from that server, and the shell asks it nothing else.
pub const LOWEST_API: u64 = 2;

/// How long finding a name, connecting, and the whole answer may take.
pub const FIND: Duration = Duration::from_secs(5);
/// The same, where the main thread (which runs the windows) waits for it.
pub const FIND_QUICK: Duration = Duration::from_secs(1);
pub const CONNECT: Duration = Duration::from_secs(3);
pub const ANSWER: Duration = Duration::from_secs(5);
/// How many of a name's addresses are asked.
const MOST_ADDRESSES: usize = 3;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Host {
    Number(Ipv4Addr),
    Name(String),
}

/// An address whose text is in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Address {
    host: Host,
    port: u16,
    /// The user went on with it on a home network, told that nothing is
    /// encrypted there.
    home_accepted: bool,
}

/// The key of `connect` that keeps home_accepted.
const HOME_ACCEPTED: &str = "homeNetworkAccepted";

/// Which network an address belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Net {
    /// Encrypted, and no other device can take the address, as long as this
    /// computer's Tailscale carries it (tailscale.rs).
    Tailscale,
    /// Neither: the user is told before connecting.
    Home,
}

/// Why what was typed (or saved) is not taken.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refused {
    Empty,
    NotAnAddress,
    Https,
    More,
    User,
    Port,
    ThisComputer,
    Ipv6,
    Elsewhere,
    Code,
}

impl Refused {
    pub fn sentence(self) -> &'static str {
        match self {
            Refused::Empty => "Type the address your main computer shows.",
            Refused::NotAnAddress => "That isn't an address Job Hound can use. It looks like 100.64.0.10:8787.",
            Refused::Https => "Job Hound's own address doesn't use https. Type it without https:// in front.",
            Refused::More => "Type only the address, with nothing after the port number.",
            Refused::User => "Type the address without a user name. It has no @ in it.",
            Refused::Port => "The port, after the colon, must be a number from 1 to 65535. Job Hound normally uses 8787.",
            Refused::ThisComputer => "That address always means this computer. Type the one your main computer shows.",
            Refused::Ipv6 => "Job Hound can't use an IPv6 address. Type the one made of four numbers, like 100.64.0.10.",
            Refused::Elsewhere => "Job Hound only opens a computer on your Tailscale or home network, and that address is on neither.",
            Refused::Code => "The code is only digits, like 123 456. Copy it as your main computer shows it.",
        }
    }
}

impl Address {
    /// What the user typed, or what desktop.json holds.
    pub fn parse(text: &str) -> Result<Address, Refused> {
        let text = js_trim(text);
        if text.is_empty() {
            return Err(Refused::Empty);
        }
        if text.chars().any(|c| c.is_whitespace() || c.is_control() || c == '\\') {
            return Err(Refused::NotAnAddress);
        }
        let lower = text.to_ascii_lowercase();
        if lower.starts_with("https:") {
            return Err(Refused::Https);
        }
        let rest = lower.strip_prefix("http://").unwrap_or(&lower);
        if rest.contains("://") {
            return Err(Refused::NotAnAddress);
        }
        let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        let (place, after) = rest.split_at(end);
        if place.contains('@') {
            return Err(Refused::User);
        }
        if !matches!(after, "" | "/") {
            return Err(Refused::More);
        }
        if place.starts_with('[') || (place.matches(':').count() > 1 && place.chars().all(|c| c.is_ascii_hexdigit() || ":.%".contains(c))) {
            return Err(Refused::Ipv6);
        }
        let (host, port) = match place.split_once(':') {
            Some((host, port)) => (host, port_of(port)?),
            None => (place, DEFAULT_PORT),
        };
        Ok(Address { host: host_of(host)?, port, home_accepted: false })
    }

    /// desktop.json's `connect`: `{ "url": "http://100.64.0.10:8787" }`, and
    /// `"homeNetworkAccepted": true` with it once the user accepted that.
    /// Only `true` counts: without it a home address waits for the user.
    pub fn from_setting(value: &Value) -> Result<Address, Refused> {
        let address = Address::parse(value.get("url").and_then(Value::as_str).unwrap_or(""))?;
        Ok(Address { home_accepted: value.get(HOME_ACCEPTED) == Some(&Value::Bool(true)), ..address })
    }

    pub fn to_setting(&self) -> Value {
        let mut saved = json!({ "url": format!("http://{}", self.with_port()) });
        if self.home_accepted {
            saved[HOME_ACCEPTED] = Value::Bool(true);
        }
        saved
    }

    /// The same address, now that the user went on with it on a home network.
    pub fn accepted_at_home(self) -> Address {
        Address { home_accepted: true, ..self }
    }

    pub fn host(&self) -> String {
        match &self.host {
            Host::Number(ip) => ip.to_string(),
            Host::Name(name) => name.clone(),
        }
    }

    /// `host:port`, as people are shown it and as it can be typed again.
    pub fn with_port(&self) -> String {
        format!("{}:{}", self.host(), self.port)
    }

    /// The host alone while the port is the usual one (the tray).
    pub fn short(&self) -> String {
        if self.port == DEFAULT_PORT {
            self.host()
        } else {
            self.with_port()
        }
    }

    /// The one origin the window may show.
    pub fn base(&self) -> Url {
        Url::parse(&format!("http://{}/", self.with_port())).expect("an address in order makes a URL")
    }

    /// Where the window goes first: the app, or the pairing page with the
    /// code filled in. Never logged: it may hold the code.
    pub fn first_page(&self, code: Option<&Code>) -> Url {
        let mut url = self.base();
        if let Some(code) = code {
            url.set_path("/pair");
            url.set_query(Some(&format!("code={}", code.0)));
        }
        url
    }

    /// The network of an address given as a number; None for a name.
    pub fn net(&self) -> Option<Net> {
        match &self.host {
            Host::Number(ip) => net_of(*ip),
            Host::Name(_) => None,
        }
    }
}

fn port_of(text: &str) -> Result<u16, Refused> {
    if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
        return Err(Refused::Port);
    }
    text.parse::<u16>().ok().filter(|p| *p > 0).ok_or(Refused::Port)
}

fn host_of(text: &str) -> Result<Host, Refused> {
    // "main-pc." is the same computer as "main-pc".
    let host = text.strip_suffix('.').unwrap_or(text);
    let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.');
    if host.is_empty() || host.len() > 253 || !host.chars().all(plain) || host.starts_with(['-', '.']) || host.contains("..") {
        return Err(Refused::NotAnAddress);
    }
    if host == "localhost" || host.ends_with(".localhost") {
        return Err(Refused::ThisComputer);
    }
    // The web view reads the host by the URL rules, where "127.1" and
    // "0x7f000001" are numbers too: only what it would read the same way,
    // letter for letter, is taken.
    let url = Url::parse(&format!("http://{host}/")).map_err(|_| Refused::NotAnAddress)?;
    if url.host_str() != Some(host) {
        return Err(Refused::NotAnAddress);
    }
    match host.parse::<Ipv4Addr>() {
        Ok(ip) if ip.is_loopback() => Err(Refused::ThisComputer),
        Ok(ip) if net_of(ip).is_none() => Err(Refused::Elsewhere),
        Ok(ip) => Ok(Host::Number(ip)),
        Err(_) => Ok(Host::Name(host.to_string())),
    }
}

/// The network `ip` is on, when it is one Job Hound opens.
pub fn net_of(ip: Ipv4Addr) -> Option<Net> {
    match ip.octets() {
        _ if tailscale::in_range(ip) => Some(Net::Tailscale),
        [10, ..] | [192, 168, ..] => Some(Net::Home),
        [172, b, ..] if (16..=31).contains(&b) => Some(Net::Home),
        _ => None,
    }
}

/// The pairing code. It is handed to the main computer's pairing page and
/// to nothing else: never saved, never logged, not even by Debug.
#[derive(Clone, PartialEq, Eq)]
pub struct Code(String);

impl fmt::Debug for Code {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Code(\u{2026})")
    }
}

impl Code {
    /// Digits, with spaces anywhere; nothing at all is no code.
    pub fn parse(text: &str) -> Result<Option<Code>, Refused> {
        let digits: String = text.chars().filter(|c| !c.is_whitespace()).collect();
        if digits.is_empty() {
            return Ok(None);
        }
        if digits.len() > 12 || !digits.bytes().all(|b| b.is_ascii_digit()) {
            return Err(Refused::Code);
        }
        Ok(Some(Code(digits)))
    }
}

/// Why the main computer cannot be opened just now. All of it may pass.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Trouble {
    /// No computer of that name is known here.
    NotFound,
    /// The name stands for an address Job Hound does not open.
    Elsewhere,
    /// It is this computer's own Job Hound.
    Own,
    /// A Tailscale address, and Tailscale is not connected on this computer.
    TailscaleOff,
    /// A Tailscale address that this computer's Tailscale does not know: it
    /// would be looked for on the ordinary network.
    Astray,
    /// It is on a home network now, and the user has not accepted that.
    NotAccepted,
    Nothing,
    /// It answers, but the window's page never came.
    NoPage,
    /// Something answered, and it is not a Job Hound this one can open.
    SomethingElse,
}

impl Trouble {
    /// For the connect page.
    pub fn sentence(self, address: &Address) -> String {
        match self {
            Trouble::NotFound => format!("This computer can't find one called {}. Check the name, or type the address made of numbers.", address.host()),
            Trouble::Elsewhere => Refused::Elsewhere.sentence().into(),
            Trouble::Own => "That is this computer's own Job Hound. Type the address your main computer shows.".into(),
            Trouble::TailscaleOff => "Tailscale isn't connected on this computer, and that is a Tailscale address. Connect Tailscale (look by the clock), then try again.".into(),
            Trouble::Astray => format!(
                "Tailscale on this computer doesn't know {}. Check the address, and that Tailscale on both computers is signed in to the same network.",
                address.host()
            ),
            Trouble::NotAccepted => format!("{} is on a home network now, where nothing is encrypted. Press Connect to go on with it there.", address.host()),
            Trouble::Nothing => format!(
                "Nothing answered at {}. Check that your main computer is on and awake, has Job Hound running, and {}.",
                address.with_port(),
                match address.net() {
                    Some(Net::Tailscale) => "has Tailscale connected, as this one does",
                    Some(Net::Home) => "is on the same network as this one",
                    // A name may stand for either.
                    None => "has Tailscale connected, as this one does, or is on the same home network as this one",
                }
            ),
            Trouble::NoPage => format!("The computer at {} answers, but its page didn't come. Try again in a moment.", address.with_port()),
            Trouble::SomethingElse => {
                "Something else answered at this address. Check the address, and that Job Hound on your main computer is up to date.".into()
            }
        }
    }

    /// For desktop.log.
    pub fn said(self) -> &'static str {
        match self {
            Trouble::NotFound => "its name is not known here",
            Trouble::Elsewhere => "its name stands for an address that is on neither a Tailscale nor a home network",
            Trouble::Own => "that is this computer's own address and port",
            Trouble::TailscaleOff => "Tailscale is not connected on this computer, and over another network anyone could answer there",
            Trouble::Astray => "this computer's Tailscale does not know it, and over another network anyone could answer there",
            Trouble::NotAccepted => "it is on a home network, which is not encrypted, and the user has not accepted that for this computer",
            Trouble::Nothing => "nothing answered",
            Trouble::NoPage => "it answers, but its page did not come",
            Trouble::SomethingElse => "something else answered there",
        }
    }
}

/// Where a look may ask: the numbers behind an address, all of them allowed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    pub numbers: Vec<Ipv4Addr>,
    /// Home as soon as one of them is on a home network.
    pub net: Net,
}

/// The numbers behind `address` now, held to the same rules as a typed one.
/// `own_port` is the port of this computer's own server.
pub fn find(address: &Address, own_port: u16) -> Result<Found, Trouble> {
    find_within(address, own_port, FIND)
}

fn find_within(address: &Address, own_port: u16, limit: Duration) -> Result<Found, Trouble> {
    find_with(address, own_port, |name| numbers_of(name, limit), is_this_computers, tailscale::way_to)
}

fn find_with(
    address: &Address,
    own_port: u16,
    lookup: impl Fn(&str) -> Vec<Ipv4Addr>,
    own: impl Fn(Ipv4Addr) -> bool,
    way: impl Fn(Ipv4Addr) -> Way,
) -> Result<Found, Trouble> {
    let numbers = match &address.host {
        Host::Number(ip) => vec![*ip],
        Host::Name(name) => lookup(name),
    };
    if numbers.is_empty() {
        return Err(Trouble::NotFound);
    }
    let nets: Option<Vec<Net>> = numbers.iter().map(|ip| net_of(*ip)).collect();
    let Some(nets) = nets else { return Err(Trouble::Elsewhere) };
    if address.port == own_port && numbers.iter().any(|ip| own(*ip)) {
        return Err(Trouble::Own);
    }
    // Every one of them: the web view chooses for itself which it goes to.
    for (ip, _) in numbers.iter().zip(&nets).filter(|(_, net)| **net == Net::Tailscale) {
        match way(*ip) {
            Way::Tailscale => {}
            Way::Off => return Err(Trouble::TailscaleOff),
            Way::Elsewhere => return Err(Trouble::Astray),
        }
    }
    let net = if nets.contains(&Net::Home) { Net::Home } else { Net::Tailscale };
    Ok(Found { numbers, net })
}

/// The IPv4 addresses a name stands for, within `limit`. (A Job Hound
/// listens on IPv4 only, so a name's IPv6 addresses do not matter.) The
/// system's own lookup cannot be stopped: one that takes longer is left to
/// end by itself, and only a few may be under way.
fn numbers_of(name: &str, limit: Duration) -> Vec<Ipv4Addr> {
    static UNDER_WAY: AtomicUsize = AtomicUsize::new(0);
    const MOST: usize = 4;
    if UNDER_WAY.fetch_add(1, Ordering::SeqCst) >= MOST {
        UNDER_WAY.fetch_sub(1, Ordering::SeqCst);
        return Vec::new();
    }
    let (tx, rx) = mpsc::channel();
    let name = name.to_string();
    let started = thread::Builder::new().name("find-name".into()).spawn(move || {
        let mut numbers: Vec<Ipv4Addr> = Vec::new();
        for found in (name.as_str(), 0).to_socket_addrs().into_iter().flatten() {
            if let SocketAddr::V4(v4) = found {
                if !numbers.contains(v4.ip()) {
                    numbers.push(*v4.ip());
                }
            }
        }
        UNDER_WAY.fetch_sub(1, Ordering::SeqCst);
        let _ = tx.send(numbers);
    });
    if started.is_err() {
        UNDER_WAY.fetch_sub(1, Ordering::SeqCst);
        return Vec::new();
    }
    rx.recv_timeout(limit).unwrap_or_default()
}

/// Whether `ip` is an address of this computer: only then does the system
/// let a socket have it. Nothing is sent.
fn is_this_computers(ip: Ipv4Addr) -> bool {
    UdpSocket::bind((ip, 0)).is_ok()
}

/// Whether the window may be sent to `address` now, as far as this computer
/// can tell without asking it: asked right before every time. `limit` is for
/// finding a name.
pub fn may_open(address: &Address, own_port: u16, limit: Duration) -> Result<(), Trouble> {
    accepted(address, find_within(address, own_port, limit)?).map(|_| ())
}

fn accepted(address: &Address, found: Found) -> Result<Found, Trouble> {
    if found.net == Net::Home && !address.home_accepted {
        return Err(Trouble::NotAccepted);
    }
    Ok(found)
}

/// Whether a Job Hound the window can be opened on answers at `address`
/// now. Takes up to FIND, then up to CONNECT and ANSWER: off the main thread.
pub fn look(address: &Address, own_port: u16) -> Result<(), Trouble> {
    ask_found(address, &accepted(address, find(address, own_port)?)?)
}

/// The question itself, to an address find() has allowed.
pub fn ask_found(address: &Address, found: &Found) -> Result<(), Trouble> {
    let mut trouble = Trouble::Nothing;
    for ip in found.numbers.iter().take(MOST_ADDRESSES) {
        // The connection itself is looked at too: the way may have changed.
        let ours = |local: Option<SocketAddr>| net_of(*ip) != Some(Net::Tailscale) || tailscale::carries(local);
        match read(&ask(SocketAddr::from((*ip, address.port)), &address.with_port(), CONNECT, ANSWER, ours)) {
            Ok(()) => return Ok(()),
            Err(Trouble::SomethingElse) => trouble = Trouble::SomethingElse,
            Err(_) => {}
        }
    }
    Err(trouble)
}

/// What an answer means for the window.
fn read(probe: &Probe) -> Result<(), Trouble> {
    match probe {
        Probe::JobHound(j) if j.api.is_some_and(|n| n >= LOWEST_API) => Ok(()),
        Probe::Nothing | Probe::Silent => Err(Trouble::Nothing),
        Probe::JobHound(_) | Probe::Busy | Probe::Other => Err(Trouble::SomethingElse),
    }
}

fn request_text(host: &str) -> String {
    format!("GET /api/health HTTP/1.1\r\nHost: {host}\r\nAccept: application/json\r\nUser-Agent: job-hound-desktop\r\nConnection: close\r\n\r\n")
}

/// One plain request, one answer: `connect` bounds the connection, `whole`
/// everything after it, however slowly it comes. No redirect is followed. A
/// connection that `ours` does not take, by its address on this computer's
/// side, is no answer, and nothing is sent on it.
fn ask(at: SocketAddr, host: &str, connect: Duration, whole: Duration, ours: impl Fn(Option<SocketAddr>) -> bool) -> Probe {
    let Ok(mut s) = TcpStream::connect_timeout(&at, connect) else {
        return Probe::Nothing;
    };
    if !ours(s.local_addr().ok()) {
        return Probe::Nothing;
    }
    let until = Instant::now() + whole;
    let _ = s.set_write_timeout(Some(whole));
    if s.write_all(request_text(host).as_bytes()).is_err() {
        return Probe::Nothing;
    }
    let mut raw = Vec::new();
    let mut buf = [0u8; 4096];
    let mut timed_out = false;
    while (raw.len() as u64) < health::MAX_ANSWER {
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() || s.set_read_timeout(Some(left)).is_err() {
            timed_out = true;
            break;
        }
        match s.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => raw.extend_from_slice(&buf[..n]),
            Err(e) if e.kind() == ErrorKind::Interrupted => {}
            Err(e) => {
                timed_out = matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut);
                break;
            }
        }
    }
    if raw.is_empty() || (timed_out && health::is_silence(&raw)) {
        return Probe::Silent;
    }
    health::read_answer(&raw)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    fn ok(text: &str) -> Address {
        Address::parse(text).unwrap_or_else(|e| panic!("{text:?}: {e:?}"))
    }

    #[test]
    fn the_three_ways_to_write_an_address() {
        for text in [
            "100.64.0.10",
            "100.64.0.10:8787",
            "http://100.64.0.10:8787",
            "http://100.64.0.10:8787/",
            "http://100.64.0.10",
            "HTTP://100.64.0.10:8787",
            "100.64.0.10:8787/",
            "  100.64.0.10:8787 \r\n",
            "\u{feff}100.64.0.10:8787\u{a0}",
        ] {
            let a = ok(text);
            assert_eq!(a.with_port(), "100.64.0.10:8787", "{text:?}");
            assert_eq!(a.base().as_str(), "http://100.64.0.10:8787/", "{text:?}");
        }
        assert_eq!(ok("192.168.1.20:9000").with_port(), "192.168.1.20:9000");
        assert_eq!(ok("10.0.0.5:1").with_port(), "10.0.0.5:1");
        assert_eq!(ok("172.16.0.1:65535").with_port(), "172.16.0.1:65535");
    }

    #[test]
    fn a_name_is_kept_as_a_name() {
        let a = ok("Main-PC");
        assert_eq!(a.with_port(), "main-pc:8787");
        assert_eq!(a.base().as_str(), "http://main-pc:8787/");
        assert_eq!(a.net(), None);
        for name in ["main-pc.example-net.ts.net", "main_pc", "main-pc.local", "pc2", "main-pc."] {
            assert_eq!(ok(name).host(), name.trim_end_matches('.'), "{name}");
        }
    }

    #[test]
    fn each_refusal() {
        use Refused::*;
        for (text, why) in [
            ("", Empty),
            ("   ", Empty),
            ("https://100.64.0.10:8787", Https),
            ("HTTPS://main-pc", Https),
            ("http://100.64.0.10:8787/pair", More),
            ("100.64.0.10:8787/?code=123456", More),
            ("100.64.0.10?x", More),
            ("100.64.0.10#x", More),
            ("100.64.0.10:8787//", More),
            ("someone@100.64.0.10", User),
            ("http://someone:secret@100.64.0.10:8787/", User),
            ("localhost", ThisComputer),
            ("localhost:8787", ThisComputer),
            ("LOCALHOST.", ThisComputer),
            ("http://app.localhost:8787", ThisComputer),
            ("127.0.0.1:8787", ThisComputer),
            ("127.8.9.1", ThisComputer),
            ("[::1]:8787", Ipv6),
            ("http://[fd7a:115c:a1e0::1]:8787", Ipv6),
            ("fd7a:115c:a1e0::1", Ipv6),
            ("fe80::1%12", Ipv6),
            ("::1", Ipv6),
            ("8.8.8.8", Elsewhere),
            ("http://93.184.216.34:8787", Elsewhere),
            ("100.63.255.255", Elsewhere),
            ("100.128.0.1", Elsewhere),
            ("172.15.0.1", Elsewhere),
            ("172.32.0.1", Elsewhere),
            ("192.169.0.1", Elsewhere),
            ("169.254.1.1", Elsewhere),
            ("0.0.0.0", Elsewhere),
            ("255.255.255.255", Elsewhere),
            ("100.64.0.10:0", Port),
            ("100.64.0.10:", Port),
            ("100.64.0.10:65536", Port),
            ("100.64.0.10:port", Port),
            ("100.64.0.10:+80", Port),
            ("100.64.0.10:-1", Port),
            ("ftp://100.64.0.10", NotAnAddress),
            ("http://http://100.64.0.10", NotAnAddress),
            ("100.64.0.10 8787", NotAnAddress),
            ("\\\\main-pc", NotAnAddress),
            ("http://", NotAnAddress),
            (":8787", NotAnAddress),
            ("main pc", NotAnAddress),
            ("main..pc", NotAnAddress),
            ("-pc", NotAnAddress),
            ("m\u{e4}in-pc", NotAnAddress),
            ("main-pc%2e", NotAnAddress),
            // Two colons that are no IPv6 address: the port is what is wrong.
            ("main:pc:1", Port),
        ] {
            assert_eq!(Address::parse(text), Err(why), "{text:?}");
        }
    }

    #[test]
    fn a_number_written_another_way_is_not_an_address() {
        // Each of these is a number to the web view: 127.0.0.1, or
        // 100.64.0.8 for what looks like 100.64.0.10.
        for text in ["127.1", "2130706433", "0x7f000001", "0177.0.0.1", "100.64.0.010", "0x64.0x40.0.1", "256.1.1.1", "1.2.3.4.5", "10.1"] {
            assert_eq!(Address::parse(text), Err(Refused::NotAnAddress), "{text}");
        }
    }

    #[test]
    fn the_two_networks() {
        let net = |s: &str| net_of(s.parse().unwrap());
        for ip in ["100.64.0.0", "100.100.100.100", "100.127.255.255"] {
            assert_eq!(net(ip), Some(Net::Tailscale), "{ip}");
        }
        for ip in ["10.0.0.0", "10.255.255.255", "172.16.0.0", "172.31.255.255", "192.168.0.0", "192.168.255.255"] {
            assert_eq!(net(ip), Some(Net::Home), "{ip}");
        }
        for ip in ["9.255.255.255", "11.0.0.0", "100.63.255.255", "100.128.0.0", "172.15.255.255", "172.32.0.0", "192.167.0.1", "127.0.0.1", "0.0.0.0", "224.0.0.1"] {
            assert_eq!(net(ip), None, "{ip}");
        }
    }

    #[test]
    fn what_is_saved_reads_back_as_the_same_address() {
        for text in ["100.64.0.10", "192.168.1.20:80", "main-pc:443", "main-pc.example-net.ts.net:18787"] {
            let a = ok(text);
            let saved = a.to_setting();
            assert_eq!(Address::from_setting(&saved), Ok(a.clone()), "{text}");
            assert_eq!(saved["url"], format!("http://{}", a.with_port()));
        }
        // Port 80 is kept in the text, or it would come back as 8787.
        assert_eq!(ok("192.168.1.20:80").to_setting()["url"], "http://192.168.1.20:80");
        assert_eq!(ok("192.168.1.20:80").base().as_str(), "http://192.168.1.20/");
    }

    #[test]
    fn a_saved_value_that_is_not_an_address() {
        for value in [json!(null), json!(5), json!(true), json!([]), json!({}), json!("http://100.64.0.10:8787"), json!({ "url": 7 }), json!({ "url": null }), json!({ "url": "" })] {
            assert_eq!(Address::from_setting(&value), Err(Refused::Empty), "{value}");
        }
        assert_eq!(Address::from_setting(&json!({ "url": "https://example.com/" })), Err(Refused::Https));
        assert_eq!(Address::from_setting(&json!({ "url": "http://8.8.8.8:8787", "more": 1 })), Err(Refused::Elsewhere));
    }

    #[test]
    fn the_first_page_with_and_without_a_code() {
        let a = ok("100.64.0.10");
        assert_eq!(a.first_page(None).as_str(), "http://100.64.0.10:8787/");
        let code = Code::parse(" 123 456 ").unwrap().unwrap();
        assert_eq!(a.first_page(Some(&code)).as_str(), "http://100.64.0.10:8787/pair?code=123456");
    }

    #[test]
    fn a_code_is_digits_and_spaces_and_never_printed() {
        assert_eq!(Code::parse(""), Ok(None));
        assert_eq!(Code::parse(" \u{a0}\t"), Ok(None));
        let code = Code::parse("123\u{a0}456").unwrap().unwrap();
        assert_eq!(code, Code("123456".into()));
        assert_eq!(format!("{code:?}"), "Code(\u{2026})");
        for bad in ["12a456", "123-456", "1234567890123", "123456&x=1", "\u{661}\u{662}\u{663}"] {
            assert_eq!(Code::parse(bad), Err(Refused::Code), "{bad}");
        }
    }

    #[test]
    fn the_tray_leaves_out_the_usual_port() {
        assert_eq!(ok("100.64.0.10").short(), "100.64.0.10");
        assert_eq!(ok("100.64.0.10:9000").short(), "100.64.0.10:9000");
    }

    fn ips(list: &[&str]) -> Vec<Ipv4Addr> {
        list.iter().map(|s| s.parse().unwrap()).collect()
    }

    #[test]
    fn every_address_behind_a_name_must_be_allowed() {
        let a = ok("main-pc");
        let find = |list: &[&str]| find_with(&a, 8787, |_| ips(list), |_| false, |_| Way::Tailscale);
        assert_eq!(find(&["100.64.0.10"]).unwrap().net, Net::Tailscale);
        assert_eq!(find(&["192.168.1.20"]).unwrap().net, Net::Home);
        // One home address is enough for the warning.
        assert_eq!(find(&["100.64.0.10", "192.168.1.20"]).unwrap().net, Net::Home);
        assert_eq!(find(&["100.64.0.10", "192.168.1.20"]).unwrap().numbers.len(), 2);
        assert_eq!(find(&["100.64.0.10", "93.184.216.34"]), Err(Trouble::Elsewhere));
        assert_eq!(find(&["127.0.0.1"]), Err(Trouble::Elsewhere));
        assert_eq!(find(&[]), Err(Trouble::NotFound));
    }

    #[test]
    fn this_computers_own_server_is_not_another_computer() {
        let mine = |ip: Ipv4Addr| ip == Ipv4Addr::new(100, 64, 0, 7);
        let find = |text: &str| find_with(&ok(text), 8787, |_| ips(&["100.64.0.7"]), mine, |_| Way::Tailscale);
        assert_eq!(find("100.64.0.7"), Err(Trouble::Own));
        assert_eq!(find("this-pc:8787"), Err(Trouble::Own));
        // Another program's port on this computer is not its own server.
        assert!(find("100.64.0.7:9000").is_ok());
        assert!(find_with(&ok("100.64.0.10"), 8787, |_| Vec::new(), mine, |_| Way::Tailscale).is_ok());
    }

    #[test]
    fn a_tailscale_address_counts_only_while_tailscale_carries_it() {
        for (way, want) in [(Way::Off, Trouble::TailscaleOff), (Way::Elsewhere, Trouble::Astray)] {
            for text in ["100.64.0.10", "main-pc"] {
                assert_eq!(find_with(&ok(text), 8787, |_| ips(&["100.64.0.10"]), |_| false, |_| way), Err(want), "{text}");
            }
            // One of a name's numbers is enough: the web view may take that one.
            assert_eq!(find_with(&ok("main-pc"), 8787, |_| ips(&["192.168.1.20", "100.64.0.10"]), |_| false, |_| way), Err(want));
            // A home address has no such way to go.
            assert_eq!(find_with(&ok("192.168.1.20"), 8787, |_| Vec::new(), |_| false, |_| way).unwrap().net, Net::Home);
        }
        let only_first = |ip: Ipv4Addr| if ip == Ipv4Addr::new(100, 64, 0, 10) { Way::Tailscale } else { Way::Elsewhere };
        assert_eq!(find_with(&ok("main-pc"), 8787, |_| ips(&["100.64.0.10", "100.64.0.11"]), |_| false, only_first), Err(Trouble::Astray));
    }

    #[test]
    fn a_home_address_opens_only_once_the_user_accepted_it() {
        let at = |net| Found { numbers: ips(&["192.168.1.20"]), net };
        for text in ["192.168.1.20", "main-pc"] {
            // As an older version saved it, or a name that was Tailscale's.
            let saved = Address::from_setting(&json!({ "url": format!("http://{text}:8787") })).unwrap();
            assert_eq!(accepted(&saved, at(Net::Home)), Err(Trouble::NotAccepted), "{text}");
            assert!(accepted(&saved, at(Net::Tailscale)).is_ok(), "{text}");
            let again = Address::from_setting(&saved.accepted_at_home().to_setting()).unwrap();
            assert!(accepted(&again, at(Net::Home)).is_ok(), "{text}");
        }
        // The rule holds where a look begins, before anybody is asked.
        assert_eq!(look(&ok("192.168.1.20"), 8787), Err(Trouble::NotAccepted));
        assert_eq!(may_open(&ok("192.168.1.20"), 8787, FIND), Err(Trouble::NotAccepted));
        assert_eq!(may_open(&ok("192.168.1.20").accepted_at_home(), 8787, FIND), Ok(()));
    }

    #[test]
    fn the_acceptance_is_saved_only_when_given_and_read_only_when_it_is_true() {
        let a = ok("192.168.1.20");
        assert_eq!(a.to_setting(), json!({ "url": "http://192.168.1.20:8787" }));
        assert_eq!(a.accepted_at_home().to_setting(), json!({ "url": "http://192.168.1.20:8787", "homeNetworkAccepted": true }));
        for not_yes in [json!(false), json!(null), json!(1), json!("true"), json!([true])] {
            let read = Address::from_setting(&json!({ "url": "http://192.168.1.20:8787", "homeNetworkAccepted": not_yes })).unwrap();
            assert_eq!(read, ok("192.168.1.20"), "{not_yes}");
        }
    }

    #[test]
    fn a_connection_that_does_not_run_through_tailscale_is_no_answer_and_is_told_nothing() {
        let (at, t) = server(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"app\":\"job-hound\",\"api\":2}", Duration::ZERO);
        let seen = std::cell::Cell::new(None);
        let ours = |local: Option<SocketAddr>| {
            seen.set(local);
            tailscale::carries(local)
        };
        assert_eq!(ask(at, "100.64.0.10:8787", CONNECT, ANSWER, ours), Probe::Nothing);
        assert!(seen.get().is_some_and(|l| l.ip().is_loopback()), "judged by this computer's side of the connection");
        assert_eq!(t.join().unwrap(), "", "nothing was sent");
    }

    #[test]
    fn only_an_address_of_this_computer_can_be_had() {
        assert!(is_this_computers(Ipv4Addr::LOCALHOST));
        // TEST-NET-1: no computer has it.
        assert!(!is_this_computers(Ipv4Addr::new(192, 0, 2, 1)));
    }

    #[test]
    fn a_name_is_looked_up_and_only_its_ipv4_addresses_count() {
        let found = numbers_of("localhost", Duration::from_secs(10));
        assert!(found.iter().all(|ip| ip.is_loopback()), "{found:?}");
        // ".invalid" never stands for anything.
        assert_eq!(numbers_of("no-such-computer.invalid", Duration::from_secs(20)), Vec::<Ipv4Addr>::new());
    }

    #[test]
    fn the_request_says_nothing_about_this_computer() {
        let text = request_text("100.64.0.10:8787");
        assert!(text.starts_with("GET /api/health HTTP/1.1\r\nHost: 100.64.0.10:8787\r\n"), "{text}");
        assert!(text.ends_with("\r\n\r\n"));
        for never in ["proof", "X-Job-Hound", "Cookie", "Authorization", "Origin", "code"] {
            assert!(!text.contains(never), "{never}");
        }
    }

    /// A listener that answers one request with `answer`, then waits `hold`
    /// before it closes. → its address, and what it was sent.
    fn server(answer: &'static [u8], hold: Duration) -> (SocketAddr, thread::JoinHandle<String>) {
        let l = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let at = l.local_addr().unwrap();
        let t = thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut buf = [0u8; 2048];
            let n = s.read(&mut buf).unwrap_or(0);
            let _ = s.write_all(answer);
            thread::sleep(hold);
            String::from_utf8_lossy(&buf[..n]).into_owned()
        });
        (at, t)
    }

    fn asked(answer: &'static [u8]) -> Result<(), Trouble> {
        let (at, t) = server(answer, Duration::ZERO);
        let got = read(&ask(at, "100.64.0.10:8787", CONNECT, ANSWER, |_| true));
        let sent = t.join().unwrap();
        assert!(sent.starts_with("GET /api/health HTTP/1.1\r\nHost: 100.64.0.10:8787\r\n"), "{sent}");
        got
    }

    #[test]
    fn a_job_hound_of_api_2_or_higher_can_be_opened() {
        for answer in [
            &b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"ok\":true,\"app\":\"job-hound\",\"api\":2,\"needsPairing\":true}"[..],
            b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"app\":\"job-hound\",\"api\":3}",
            b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"app\":\"job-hound\",\"api\":17}",
        ] {
            assert_eq!(asked(answer), Ok(()));
        }
    }

    #[test]
    fn anything_else_that_answers_is_something_else() {
        for answer in [
            &b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"app\":\"job-hound\",\"api\":1}"[..],
            b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"app\":\"job-hound\"}",
            b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n<html>job-hound</html>",
            b"HTTP/1.1 302 Found\r\nLocation: http://192.168.1.1/api/health\r\nContent-Length: 0\r\n\r\n",
            b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n",
            b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n",
            b"SSH-2.0-OpenSSH_9.0\r\n",
        ] {
            assert_eq!(asked(answer), Err(Trouble::SomethingElse), "{}", String::from_utf8_lossy(answer));
        }
        // Closed without a word: nobody answered.
        assert_eq!(asked(b""), Err(Trouble::Nothing));
    }

    #[test]
    fn a_silent_or_endless_answer_ends_in_time() {
        let (at, t) = server(b"", Duration::from_millis(900));
        let from = Instant::now();
        assert_eq!(ask(at, "x", CONNECT, Duration::from_millis(300), |_| true), Probe::Silent);
        assert!(from.elapsed() < Duration::from_millis(850), "{:?}", from.elapsed());
        t.join().unwrap();
        // A byte now and then keeps no look waiting: the limit is for the whole answer.
        let l = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let at = l.local_addr().unwrap();
        let t = thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5000\r\n\r\n");
            for _ in 0..20 {
                if s.write_all(b" ").is_err() {
                    break;
                }
                thread::sleep(Duration::from_millis(100));
            }
        });
        let from = Instant::now();
        assert_eq!(ask(at, "x", CONNECT, Duration::from_millis(400), |_| true), Probe::Silent);
        assert!(from.elapsed() < Duration::from_millis(1500), "{:?}", from.elapsed());
        t.join().unwrap();
    }

    #[test]
    fn a_fast_endless_answer_is_cut_off() {
        for start in [&b"HTTP/1.1 200 OK\r\n\r\n"[..], b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n", b"HTTP/1.1 200 OK\r\nX: ", b""] {
            let l = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
            let at = l.local_addr().unwrap();
            let t = thread::spawn(move || {
                let (mut s, _) = l.accept().unwrap();
                let _ = s.write_all(start);
                let mut sent = 0u64;
                // Until the other end has had enough.
                while s.write_all(&[b'1'; 16 * 1024]).is_ok() {
                    sent += 16 * 1024;
                    assert!(sent < 1 << 30, "never cut off");
                }
            });
            let from = Instant::now();
            assert_eq!(read(&ask(at, "x", CONNECT, ANSWER, |_| true)), Err(Trouble::SomethingElse), "{}", String::from_utf8_lossy(start));
            assert!(from.elapsed() < ANSWER, "{:?}", from.elapsed());
            t.join().unwrap();
        }
    }

    #[test]
    fn nothing_answered_names_the_network_it_should_be_on() {
        let said = |text: &str| Trouble::Nothing.sentence(&ok(text));
        assert_eq!(
            said("100.64.0.10"),
            "Nothing answered at 100.64.0.10:8787. Check that your main computer is on and awake, has Job Hound running, and has Tailscale connected, as this one does."
        );
        assert_eq!(
            said("192.168.1.20"),
            "Nothing answered at 192.168.1.20:8787. Check that your main computer is on and awake, has Job Hound running, and is on the same network as this one."
        );
        // A name may stand for an address of either network.
        assert!(said("main-pc").ends_with("has Tailscale connected, as this one does, or is on the same home network as this one."));
        assert!(Trouble::TailscaleOff.sentence(&ok("100.64.0.10")).starts_with("Tailscale isn't connected on this computer"));
    }

    #[test]
    fn nobody_there_is_nothing() {
        let at = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap().local_addr().unwrap();
        assert_eq!(ask(at, "x", Duration::from_millis(500), ANSWER, |_| true), Probe::Nothing);
        assert_eq!(read(&Probe::Nothing), Err(Trouble::Nothing));
    }

    #[test]
    fn a_look_at_a_name_that_is_not_known_asks_nobody() {
        assert_eq!(look(&ok("no-such-computer.invalid"), 8787), Err(Trouble::NotFound));
    }
}
