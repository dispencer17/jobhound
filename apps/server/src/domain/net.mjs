// Which web addresses this server may fetch on someone else's say-so.
//
// The server fetches links it did not choose: a role's posting link (typed or
// pasted by the user, or read off a job board), a link a web search returned,
// a board a settings row names, and wherever any of those redirects. Fetched
// from here, "http://127.0.0.1:8787/api/settings" is this very server
// answering a trusted local caller — the user's own data, handed back as
// "posting text" and sent on to a model — and "http://192.168.1.1/" is the
// home router. None of that is a job site.
//
// So every outbound page fetch in the domain goes through guardFetch(): the
// address is checked BEFORE anything is sent, redirects are followed by hand
// (a few hops at most), and every place a redirect points is checked the same
// way. A refused address is a plain-sentence failure the caller reports like
// any other unreadable page, never a crash.
//
// The rules are the browser gate's (packages/browser-gate-mcp/src/net.mjs),
// mirrored rather than imported: the server does not reach into another
// package for this, and the two must refuse the same things. Loopback,
// link-local, the private ranges, the Tailscale range (100.64.0.0/10), this
// machine's own addresses, and the names that always mean "this machine" or
// "this network".
//
// Known limit, the same as the gate's: a PUBLIC name whose DNS answer is a
// private address (DNS rebinding, or a wildcard service such as
// 127.0.0.1.nip.io) is not caught here. Node's built-in fetch does its own
// lookup and offers no way to pin the address it connects to, so resolving
// the name here first would only give a false sense of safety. The local
// server does not rely on this check alone: its internal routes also need a
// per-task bearer token, and trusted requests need a loopback Host header,
// which a request made to a public name does not carry.
import { readFileSync } from "node:fs";
import { hostname as osHostname, networkInterfaces } from "node:os";

function serverVersion() {
  try { return String(JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version || "0"); } catch { return "0"; }
}

/**
 * What Job Hound calls itself to the job boards and pages it reads: the
 * product and its version, and nothing about who runs it. Every copy sends
 * the same text, so a contact here would speak for every user.
 */
export const USER_AGENT = `JobHound/${serverVersion()}`;

// How each time limit was made, so that one can be started afresh.
const limits = new WeakMap();
/**
 * The signal a request runs under: our own time limit, and the caller's
 * "stop" when there is one. The time runs from now.
 * @param {number} ms
 * @param {AbortSignal|null} [stop]
 */
export function timeLimit(ms, stop = null) {
  const signal = stop ? AbortSignal.any([stop, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
  limits.set(signal, { ms, stop });
  return signal;
}
/**
 * The same request with its time limit started now: for a fetch that made it
 * wait its turn first, so the wait is not taken out of the time it has to be
 * answered. A signal that is not one of ours is left as it is.
 */
export function limitFromNow(init) {
  const made = init?.signal ? limits.get(init.signal) : null;
  return made ? { ...init, signal: timeLimit(made.ms, made.stop) } : init;
}

/** Redirect hops followed before a fetch gives up. Real job sites use one or two. */
export const MAX_REDIRECTS = 5;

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
 * Reason a host is refused, or null when it looks like a public host.
 * `host` is a URL's hostname: lower case, IPv6 in brackets.
 * `ownHostname` and `ownAddresses` default to this machine's; tests pass their own.
 * @returns {string|null}
 */
export function blockedHostReason(host, { ownHostname = osHostname(), ownAddresses } = {}) {
  const h = String(host || "").toLowerCase().replace(/\.+$/, "");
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
 * Reason a link may not be fetched, or null when it is an http(s) address on
 * a public host. The reason is a short phrase; refusal() makes it a sentence.
 * @param {string|URL} raw
 * @param {{ownHostname?: string, ownAddresses?: string[]}} [opts]
 * @returns {string|null}
 */
export function blockedUrlReason(raw, opts = {}) {
  let url;
  try { url = raw instanceof URL ? raw : new URL(String(raw ?? "")); } catch { return "not a web address"; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "not an http(s) address";
  return blockedHostReason(url.hostname, opts);
}

/** Is this a link the server may fetch: http(s), on a public host? */
export const isPublicWebUrl = (raw, opts) => blockedUrlReason(raw, opts) === null;

const hostIn = raw => { try { return new URL(String(raw)).hostname || String(raw); } catch { return String(raw ?? ""); } };

/**
 * The plain sentence a refused link is reported with.
 * @param {string} raw    the link
 * @param {string} why    blockedUrlReason's phrase
 * @param {{redirect?: boolean}} [how]  the link is where a page redirected to
 */
export function refusal(raw, why, { redirect = false } = {}) {
  const where = hostIn(raw) || "That address";
  return redirect
    ? `The page redirected to ${where}, which is on this computer or a private network (${why}), so Job Hound did not follow it.`
    : `${where} is on this computer or a private network (${why}), so Job Hound did not open it.`;
}

/** The error a refused link is thrown as. Its message is a sentence a person can read. */
export class AddressRefused extends Error {
  constructor(message) {
    super(message);
    this.name = "AddressRefused";
    this.code = "ADDRESS_REFUSED";
  }
}

// An unread body keeps its connection open until the garbage collector
// notices it (posting.mjs discardBody explains why that matters here).
const letGo = r => { try { r?.body?.cancel?.()?.catch?.(() => {}); } catch { /* nothing to let go of */ } };

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const headerOf = (r, name) => {
  try { return r?.headers?.get?.(name) || ""; } catch { return ""; }
};

// A request whose method becomes GET on a redirect leaves its body behind,
// and with it the headers that describe that body.
function withoutBodyHeaders(headers) {
  if (!headers || typeof headers !== "object") return headers;
  const drop = k => /^content-(type|length|encoding|language|location)$/i.test(k);
  if (headers instanceof Headers) {
    const copy = new Headers(headers);
    for (const k of [...copy.keys()]) if (drop(k)) copy.delete(k);
    return copy;
  }
  return Object.fromEntries(Object.entries(headers).filter(([k]) => !drop(k)));
}

/**
 * A fetch that refuses private addresses and follows redirects by hand.
 *
 * The address is checked before the first request. Redirects are never left
 * to the fetch itself (it would follow one to 127.0.0.1 without asking): each
 * is read from its Location, checked the same way, and followed — at most
 * `maxRedirects` times. A response that says it landed somewhere other than
 * where it was sent (a fetch that followed a redirect on its own) is checked
 * too. A refusal is thrown as AddressRefused, before that address is asked
 * anything; every caller already turns a thrown error into "couldn't read".
 *
 * The method changes on a redirect as the fetch standard says: a 303 becomes a
 * GET, and so does a POST answered with 301 or 302. Everything else of the
 * request (headers, the caller's signal) goes along unchanged.
 *
 * @param {typeof fetch} fetchFn  the network (the global fetch, or a test's stand-in)
 * @param {{maxRedirects?: number, ownHostname?: string, ownAddresses?: string[]}} [opts]
 * @returns {(url: string, init?: object) => Promise<Response>}
 */
export function guardFetch(fetchFn, opts = {}) {
  const max = Number.isInteger(opts.maxRedirects) && opts.maxRedirects >= 0 ? opts.maxRedirects : MAX_REDIRECTS;
  return async function guardedFetch(url, init = {}) {
    let current = String(url);
    const first = blockedUrlReason(current, opts);
    if (first) throw new AddressRefused(refusal(current, first));
    let req = { ...init, redirect: "manual" };
    for (let hop = 0; ; hop++) {
      const r = await fetchFn(current, req);
      const location = REDIRECT_STATUS.has(r?.status) ? headerOf(r, "location") : "";
      if (location) {
        letGo(r);
        if (hop >= max) throw new Error(`The page redirected more than ${max} times, so Job Hound stopped following it.`);
        let next;
        try { next = new URL(location, current).href; }
        catch { throw new Error("The page redirected to an address that could not be read, so Job Hound did not follow it."); }
        const why = blockedUrlReason(next, opts);
        if (why) throw new AddressRefused(refusal(next, why, { redirect: true }));
        const method = String(req.method || "GET").toUpperCase();
        if (r.status === 303 ? method !== "HEAD" : (r.status === 301 || r.status === 302) && method === "POST") {
          const { body: _dropped, ...rest } = req;
          req = { ...rest, method: "GET", headers: withoutBodyHeaders(req.headers) };
        }
        current = next;
        continue;
      }
      // A stand-in (or a fetch that ignored "manual") may report having landed
      // somewhere else. Where it landed gets the same check.
      const landed = typeof r?.url === "string" ? r.url : "";
      if (landed && landed !== current) {
        const why = blockedUrlReason(landed, opts);
        if (why) { letGo(r); throw new AddressRefused(refusal(landed, why, { redirect: true })); }
      }
      return r;
    }
  };
}
