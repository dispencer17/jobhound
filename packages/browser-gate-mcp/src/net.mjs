// Which web addresses the agent's browser may open.
//
// The automated browser runs on the user's own machine, next to the local Job
// Hound server (where the user approves an application), the home router and
// whatever else listens on the home network or the tailnet. None of that is a
// job site, so the gate refuses it by address: loopback, link-local, the
// private ranges, the Tailscale range (100.64.0.0/10), the addresses of this
// machine's own network cards (even public ones) and the names that always
// mean "this machine" or "this network".
//
// Known limit, on purpose: a PUBLIC name whose DNS answer is a private address
// (DNS rebinding, or a wildcard service such as 127.0.0.1.nip.io) is not
// caught here. The gate only sees the text of the URL; the browser does its
// own lookup later, and the answer can differ between the two lookups, so
// resolving the name here would give a false sense of safety. That is
// acceptable because the local server does not rely on this check alone: its
// internal routes also need the per-task bearer token and a loopback socket
// with a localhost Host header, and a page reached through a public name
// carries that public name as its Host.
import { hostname as osHostname, networkInterfaces } from "node:os";

/** Reason an IPv4 address is off limits, or null when it is a public address. */
function ipv4Reason(a, b) {
  if (a === 0) return "this-network address (0.0.0.0/8)";
  if (a === 10) return "private address (10.0.0.0/8)";
  if (a === 100 && b >= 64 && b <= 127) return "carrier-grade NAT / Tailscale address (100.64.0.0/10)";
  if (a === 127) return "loopback address (127.0.0.0/8)";
  if (a === 169 && b === 254) return "link-local address (169.254.0.0/16)";
  if (a === 172 && b >= 16 && b <= 31) return "private address (172.16.0.0/12)";
  if (a === 192 && b === 168) return "private address (192.168.0.0/16)";
  if (a === 198 && (b === 18 || b === 19)) return "benchmark address (198.18.0.0/15)";
  if (a >= 224) return "multicast or reserved address";
  return null;
}

/** Parse the text between the brackets of a URL's IPv6 host into 8 numbers, or null. */
function parseIpv6(text) {
  let s = text;
  // A dotted IPv4 tail ("::ffff:127.0.0.1"). URL() rewrites it to hex, but a
  // caller may hand us the raw form.
  const v4 = s.match(/(^|:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const n = v4.slice(2).map(Number);
    if (n.some(x => x > 255)) return null;
    s = s.slice(0, v4.index + v4[1].length) + ((n[0] << 8) | n[1]).toString(16) + ":" + ((n[2] << 8) | n[3]).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const toGroups = part => (part === "" ? [] : part.split(":"));
  const head = toGroups(halves[0]);
  const tail = halves.length === 2 ? toGroups(halves[1]) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const all = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (all.some(g => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
  return all.map(g => parseInt(g, 16));
}

function ipv6Reason(g) {
  const v4At = i => ipv4Reason(g[i] >> 8, g[i] & 0xff);
  const zeroTo = n => g.slice(0, n).every(x => x === 0);
  if (zeroTo(8)) return "unspecified address (::)";
  if (zeroTo(7) && g[7] === 1) return "loopback address (::1)";
  // ::ffff:a.b.c.d is the same host as a.b.c.d, so it gets the IPv4 verdict.
  if (zeroTo(5) && g[5] === 0xffff) return v4At(6) && `IPv4-mapped ${v4At(6)}`;
  // ::ffff:0:a.b.c.d, the "IPv4-translated" form some translators use.
  if (zeroTo(4) && g[4] === 0xffff && g[5] === 0) return v4At(6) && `IPv4-translated ${v4At(6)}`;
  if (zeroTo(6)) return "IPv4-compatible address (::/96)";
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return v4At(6) && `NAT64 ${v4At(6)}`;
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return "local-use NAT64 address (64:ff9b:1::/48)";
  if (g[0] === 0x2002) return v4At(1) && `6to4 ${v4At(1)}`;
  if (g[0] === 0x2001 && g[1] === 0) return "Teredo tunnel address (2001::/32)";
  if (g[0] === 0x2001 && g[1] === 0xdb8) return "documentation address (2001:db8::/32)";
  if ((g[0] & 0xffc0) === 0xfe80) return "link-local address (fe80::/10)";
  if ((g[0] & 0xffc0) === 0xfec0) return "site-local address (fec0::/10)";
  if ((g[0] & 0xfe00) === 0xfc00) return "private address (fc00::/7)";
  if ((g[0] & 0xff00) === 0xff00) return "multicast address (ff00::/8)";
  return null;
}

/** The addresses of this machine's own network cards, read fresh each time (a VPN may have come up). */
function machineAddresses() {
  try {
    return Object.values(networkInterfaces()).flat().filter(Boolean).map(i => i.address);
  } catch {
    return [];
  }
}

/** One spelling for an address, so "2A02::5" and "2a02:0:0:0:0:0:0:5" compare equal. Null when it is not an address. */
function addressKey(text) {
  const t = String(text || "").toLowerCase().split("%")[0]; // drop an IPv6 zone ("%eth0")
  const v4 = t.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) return v4.slice(1).map(Number).join(".");
  const groups = t.includes(":") ? parseIpv6(t) : null;
  if (!groups) return null;
  // An IPv4-mapped address is the IPv4 address.
  if (groups.slice(0, 5).every(x => x === 0) && groups[5] === 0xffff) return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join(".");
  return groups.map(x => x.toString(16)).join(":");
}

// Name endings that never belong to a public job site.
const PRIVATE_SUFFIXES = [
  ".localhost", ".local", ".localdomain", ".internal", ".intranet", ".lan", ".home", ".home.arpa",
  ".corp", ".private", ".ts.net"
];

/**
 * Reason the gate refuses a host, or null when it looks like a public host.
 * `host` is a URL's hostname: lower case, IPv6 in brackets.
 * `ownHostname` and `ownAddresses` default to this machine's; tests pass their own.
 */
export function blockedHostReason(host, { ownHostname = osHostname(), ownAddresses } = {}) {
  let h = String(host || "").toLowerCase().replace(/\.+$/, "");
  if (!h) return "no host";
  // An address of one of this machine's own network cards is this machine,
  // whatever range it is in (a public IPv6 address on the home connection).
  const isOwn = text => {
    const key = addressKey(text);
    return key !== null && (ownAddresses || machineAddresses()).some(a => addressKey(a) === key);
  };
  if (h.startsWith("[")) {
    const groups = h.endsWith("]") ? parseIpv6(h.slice(1, -1)) : null;
    if (!groups) return "unreadable IPv6 address";
    return ipv6Reason(groups) || (isOwn(h.slice(1, -1)) ? "one of this machine's own addresses" : null);
  }
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const n = v4.slice(1).map(Number);
    if (n.some(x => x > 255)) return "unreadable IPv4 address";
    return ipv4Reason(n[0], n[1]) || (isOwn(h) ? "one of this machine's own addresses" : null);
  }
  // URL() already turns every numeric spelling of an IPv4 host (decimal,
  // hex, octal, short forms) into dotted form for http(s). A host that is
  // still all digits and dots here did not come through URL(); refuse it.
  if (/^[\d.]+$/.test(h) || /^0x[0-9a-f]+$/.test(h)) return "numeric host";
  if (h === "localhost") return "this machine (localhost)";
  if (!h.includes(".")) return "single-word host name (a machine on the local network)";
  for (const suffix of PRIVATE_SUFFIXES) {
    if (h.endsWith(suffix)) return `local-network name (${suffix})`;
  }
  // Only the whole name: matching on the first label alone would block
  // jobs.lever.co on a machine that happens to be called "jobs".
  const own = String(ownHostname || "").toLowerCase().replace(/\.+$/, "");
  if (own && h === own) return "this machine's own name";
  return null;
}

/**
 * The one URL check every navigation path goes through.
 * Strict on purpose: the text must parse as an absolute URL on its own
 * (@playwright/mcp would otherwise prepend "https://" to anything that does
 * not parse), the scheme must be http or https, and the host must be public.
 * `href` is the parsed, re-serialised URL; the proxy forwards that instead of
 * the original text so the gate and the browser read the same address.
 * @returns {{ ok: true, url: URL, href: string } | { ok: false, reason: string }}
 */
export function checkBrowserUrl(raw, opts = {}) {
  if (typeof raw !== "string" || !raw.trim()) return { ok: false, reason: "not a valid URL" };
  let url;
  try { url = new URL(raw); } catch { return { ok: false, reason: "not a valid URL (give the full address, starting with https://)" }; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, reason: "only http(s) pages are allowed" };
  const why = blockedHostReason(url.hostname, opts);
  if (why) {
    return {
      ok: false,
      reason: `${url.hostname} is on this computer or its private network (${why}); the browser may only open public job sites`
    };
  }
  return { ok: true, url, href: url.href };
}

/**
 * Reason a page the browser has ALREADY landed on is off limits, or null.
 * Used on the "Page URL" lines of upstream answers, where a redirect or a
 * link on a public page may have taken the tab somewhere the gate would never
 * have opened. about:blank and data: pages are left alone: they are not a
 * place on the user's machine.
 *
 * A blob: or filesystem: page is different: it belongs to the page that made
 * it (URL standard, "blob URL" origin), and it runs with that page's rights.
 * "blob:http://127.0.0.1:8787/4f1c" is a page of the local server, so it is
 * judged by the address inside it. "blob:null/..." (made by an opaque origin
 * such as a data: page) has no address to judge and is left alone.
 */
export function landedUrlReason(raw, opts = {}, depth = 0) {
  let url;
  try { url = new URL(String(raw || "").trim()); } catch { return null; }
  if (url.protocol === "file:") return "a file on this computer";
  if (url.protocol === "blob:" || url.protocol === "filesystem:") {
    // One wrapper is the real shape; a deeper stack is not something a
    // browser makes, so it is refused rather than unwrapped forever.
    if (depth > 2) return "a nested blob: address";
    const inner = landedUrlReason(url.pathname, opts, depth + 1);
    return inner && `${inner} (inside a ${url.protocol} address)`;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return blockedHostReason(url.hostname, opts);
}
