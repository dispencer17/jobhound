//! Whether what this computer sends to a Tailscale address (100.64.0.0/10)
//! leaves through Tailscale.
//!
//! The number alone says nothing. While Tailscale is off, or when it does not
//! know the address, Windows sends what is meant for it out over the ordinary
//! network, and whoever runs that network (a hotel's Wi-Fi, a stranger's
//! router) can answer as if they were the user's main computer. So such an
//! address counts only while the way to it starts at Tailscale's own adapter:
//! the address this computer would send from is itself in that range, and
//! belongs to an adapter that is clearly Tailscale's. An address in the range
//! alone is not enough: a network can hand one out to the Wi-Fi adapter.
//!
//! Which adapter is Tailscale's is told by the server's rule
//! (apps/server/src/http/remote.mjs): its name says so, or it also has an
//! address in fd7a:115c:a1e0::/48. One thing is stricter here: that address
//! must have been set by a program on this computer, as Tailscale does,
//! because a network can announce any IPv6 range to the adapters on it.

use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, UdpSocket};

/// A network adapter that is up, and its addresses.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Adapter {
    pub name: String,
    pub v4: Vec<Ipv4Addr>,
    /// Only those a program or the user set, none the network handed out.
    pub v6: Vec<Ipv6Addr>,
}

/// How a packet for a Tailscale address would leave this computer now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Way {
    Tailscale,
    /// Tailscale is not connected on this computer.
    Off,
    /// Over another network: this computer's Tailscale does not know it.
    Elsewhere,
}

/// 100.64.0.0/10.
pub fn in_range(ip: Ipv4Addr) -> bool {
    matches!(ip.octets(), [100, b, ..] if (64..=127).contains(&b))
}

fn is_tailscales(a: &Adapter) -> bool {
    a.name.to_ascii_lowercase().contains("tailscale") || a.v6.iter().any(|ip| ip.segments()[..3] == [0xfd7a, 0x115c, 0xa1e0])
}

/// The way of a packet that leaves from `from` (None: there is no way at all).
fn way_from(from: Option<Ipv4Addr>, adapters: &[Adapter]) -> Way {
    let own: Vec<Ipv4Addr> = adapters.iter().filter(|a| is_tailscales(a)).flat_map(|a| &a.v4).copied().filter(|ip| in_range(*ip)).collect();
    match from {
        Some(ip) if own.contains(&ip) => Way::Tailscale,
        _ if own.is_empty() => Way::Off,
        _ => Way::Elsewhere,
    }
}

/// The way a packet to `to` would take now. Nothing is sent: the system is
/// only asked which of this computer's addresses it would send from.
pub fn way_to(to: Ipv4Addr) -> Way {
    let from = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).and_then(|s| {
        // The port does not matter for the way; 9 is "discard".
        s.connect((to, 9))?;
        s.local_addr()
    });
    now(from.ok())
}

/// Whether a connection that has this address on this computer's side runs
/// through Tailscale.
pub fn carries(local: Option<SocketAddr>) -> bool {
    now(local) == Way::Tailscale
}

#[cfg(windows)]
fn now(from: Option<SocketAddr>) -> Way {
    way_from(v4(from), &adapters())
}

/// Off Windows (not built yet) only the first half of the rule: the address
/// this computer sends from is in the range. That tells Tailscale off from
/// Tailscale on, but not a network that hands out such addresses itself.
/// Before a build for macOS or Linux ships, this needs the adapters too
/// (getifaddrs, in libc, and way_from as it is).
#[cfg(not(windows))]
fn now(from: Option<SocketAddr>) -> Way {
    match v4(from) {
        Some(ip) if in_range(ip) => Way::Tailscale,
        _ => Way::Elsewhere,
    }
}

fn v4(at: Option<SocketAddr>) -> Option<Ipv4Addr> {
    match at {
        Some(SocketAddr::V4(a)) => Some(*a.ip()),
        _ => None,
    }
}

/// This computer's adapters that are up. Empty when the system does not say:
/// then nothing counts as Tailscale's.
#[cfg(windows)]
fn adapters() -> Vec<Adapter> {
    use windows_sys::Win32::Foundation::{ERROR_BUFFER_OVERFLOW, ERROR_SUCCESS};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetAdaptersAddresses, GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER, GAA_FLAG_SKIP_MULTICAST, IP_ADAPTER_ADDRESSES_LH,
    };
    use windows_sys::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use windows_sys::Win32::Networking::WinSock::{IpPrefixOriginManual, AF_INET, AF_INET6, AF_UNSPEC, SOCKADDR_IN, SOCKADDR_IN6};

    let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
    let mut found = Vec::new();
    let mut size: u32 = 16 * 1024;
    // The list may grow between two calls; the call says how much it needs.
    for _ in 0..4 {
        // u64s, so that the structures in it are aligned.
        let mut buf = vec![0u64; (size as usize).div_ceil(8)];
        let first = buf.as_mut_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>();
        // SAFETY: `buf` is at least `size` bytes long, and the call is told so.
        let answer = unsafe { GetAdaptersAddresses(u32::from(AF_UNSPEC), flags, std::ptr::null(), first, &mut size) };
        if answer == ERROR_BUFFER_OVERFLOW {
            continue;
        }
        if answer != ERROR_SUCCESS {
            return found;
        }
        // SAFETY: after success `first` is the head of a list of structures
        // whose pointers are null or point into `buf`, which outlives this
        // walk; an address is read as the family it names, when it is long
        // enough to be one.
        unsafe {
            let mut at = first.cast_const();
            while let Some(a) = at.as_ref() {
                let mut one = Adapter { name: wide(a.FriendlyName), ..Adapter::default() };
                let mut unicast = a.FirstUnicastAddress.cast_const();
                while let Some(u) = unicast.as_ref() {
                    let (sockaddr, len) = (u.Address.lpSockaddr, u.Address.iSockaddrLength as usize);
                    match sockaddr.as_ref().map(|s| s.sa_family) {
                        Some(AF_INET) if len >= size_of::<SOCKADDR_IN>() => {
                            let v4 = sockaddr.cast::<SOCKADDR_IN>().read_unaligned();
                            one.v4.push(Ipv4Addr::from(u32::from_be(v4.sin_addr.S_un.S_addr)));
                        }
                        Some(AF_INET6) if len >= size_of::<SOCKADDR_IN6>() && u.PrefixOrigin == IpPrefixOriginManual => {
                            let v6 = sockaddr.cast::<SOCKADDR_IN6>().read_unaligned();
                            one.v6.push(Ipv6Addr::from(v6.sin6_addr.u.Byte));
                        }
                        _ => {}
                    }
                    unicast = u.Next.cast_const();
                }
                if a.OperStatus == IfOperStatusUp {
                    found.push(one);
                }
                at = a.Next.cast_const();
            }
        }
        return found;
    }
    found
}

/// A text of the system's, up to its ending zero.
///
/// # Safety
/// `text` is null or points to a zero-ended UTF-16 text.
#[cfg(windows)]
unsafe fn wide(text: *const u16) -> String {
    if text.is_null() {
        return String::new();
    }
    let len = (0..).take_while(|i| *text.add(*i) != 0).count();
    String::from_utf16_lossy(std::slice::from_raw_parts(text, len))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn adapter(name: &str, v4: &[&str], v6: &[&str]) -> Adapter {
        Adapter {
            name: name.into(),
            v4: v4.iter().map(|s| s.parse().unwrap()).collect(),
            v6: v6.iter().map(|s| s.parse().unwrap()).collect(),
        }
    }

    fn way(from: &str, adapters: &[Adapter]) -> Way {
        way_from(from.parse().ok(), adapters)
    }

    #[test]
    fn only_tailscales_own_adapter_is_the_way() {
        let wifi = adapter("Wi-Fi", &["192.168.1.7"], &[]);
        let on = [wifi.clone(), adapter("Tailscale", &["100.64.0.7"], &["fd7a:115c:a1e0::7"])];
        assert_eq!(way("100.64.0.7", &on), Way::Tailscale);
        // Known by either sign: the name, or Tailscale's own IPv6 range.
        assert_eq!(way("100.64.0.7", &[adapter("tailscale0", &["100.64.0.7"], &[])]), Way::Tailscale);
        assert_eq!(way("100.64.0.7", &[adapter("utun4", &["100.64.0.7"], &["fd7a:115c:a1e0::7"])]), Way::Tailscale);
        // Tailscale is on, but does not know the address: it would leave
        // over the Wi-Fi, where anyone may answer.
        assert_eq!(way("192.168.1.7", &on), Way::Elsewhere);
        assert_eq!(way("", &on), Way::Elsewhere);
    }

    #[test]
    fn without_tailscale_there_is_no_way_whatever_the_network_hands_out() {
        assert_eq!(way("192.168.1.7", &[adapter("Wi-Fi", &["192.168.1.7"], &[])]), Way::Off);
        assert_eq!(way("", &[]), Way::Off);
        // A network that gives this computer an address of the same range.
        assert_eq!(way("100.64.0.7", &[adapter("Wi-Fi", &["100.64.0.7"], &[])]), Way::Off);
        assert_eq!(way("100.64.0.7", &[adapter("Wi-Fi", &["100.64.0.7"], &["fd7a:115c:a1e1::7", "fe80::1"])]), Way::Off);
        // Tailscale's adapter is there without an address: signed out or paused.
        assert_eq!(way("192.168.1.7", &[adapter("Tailscale", &["169.254.3.4"], &[])]), Way::Off);
        assert_eq!(way("169.254.3.4", &[adapter("Tailscale", &["169.254.3.4"], &[])]), Way::Off);
        // Tailscale's own address is no sign that another adapter is its.
        let both = [adapter("Tailscale", &["100.64.0.7"], &[]), adapter("Wi-Fi", &["100.64.0.9"], &[])];
        assert_eq!(way("100.64.0.9", &both), Way::Elsewhere);
    }

    #[test]
    fn the_range() {
        for (ip, inside) in [("100.64.0.0", true), ("100.127.255.255", true), ("100.63.255.255", false), ("100.128.0.0", false), ("10.0.0.1", false)] {
            assert_eq!(in_range(ip.parse().unwrap()), inside, "{ip}");
        }
    }

    #[test]
    fn this_computers_adapters_are_read_and_another_programs_connection_is_not_tailscales() {
        #[cfg(windows)]
        {
            let all = adapters();
            assert!(all.iter().any(|a| a.v4.contains(&Ipv4Addr::LOCALHOST) && !a.name.is_empty()), "{all:?}");
            // An IPv6 address that the network handed out is not in the list.
            assert!(all.iter().flat_map(|a| &a.v6).all(|ip| !ip.is_loopback() && ip.segments()[0] != 0xfe80), "{all:?}");
        }
        assert_ne!(way_to(Ipv4Addr::LOCALHOST), Way::Tailscale);
        assert!(!carries(Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 1)))));
        assert!(!carries(Some(SocketAddr::from((Ipv6Addr::LOCALHOST, 1)))));
        assert!(!carries(None));
    }

    /// With Tailscale connected here, its own address is reached through it,
    /// and nothing else is. (Without it there is nothing to see.)
    #[cfg(windows)]
    #[test]
    fn the_way_to_this_computers_own_tailscale_address_is_tailscale() {
        for ip in adapters().iter().filter(|a| is_tailscales(a)).flat_map(|a| &a.v4).filter(|ip| in_range(**ip)) {
            assert_eq!(way_to(*ip), Way::Tailscale);
        }
    }
}
