// Who is asking? Trust rules, pairing codes and session cookies.
//
// THE CALLERS
//   * LOCAL: the connection comes from this machine, the address asked for
//     (the Host header) is this machine, and no proxy passed it on. Every
//     account on a shared computer passes these tests, so on its own a local
//     caller is LOCKED: it gets the public requests and the app's files, and
//     a page saying this Job Hound is not open in this browser.
//   * TRUSTED ("the computer"): a local caller that also proves it holds the
//     data folder's key (core/local-key.mjs), which only the account that runs
//     Job Hound can read. A program sends a short-lived X-Job-Hound-Local
//     header; a browser sends its pass, an HttpOnly cookie plus a page token
//     the app sends as X-Job-Hound-Page (on the live feed, which cannot send
//     headers, as the `page` value of GET /api/events). Only the computer can
//     switch phone access on, hand out a pairing code, or change where an AI
//     program lives.
//   * PAIRED: a phone that once typed a pairing code shown on the computer and
//     now carries the jh_session cookie, over one of the listeners phone
//     access opens on the network (http/remote.mjs). A connection from this
//     computer is never a phone, whatever it says (fromThisComputer).
// Everyone else can load the pairing page and nothing more.
//
// WHY THE HOST HEADER COUNTS
// Any web page the user visits can make their browser send requests to
// 127.0.0.1. A hostile page can even point its OWN domain name at 127.0.0.1
// (DNS rebinding), and then the browser treats this server as part of that
// site. Such a request arrives from this machine, but its Host header still
// names the attacker's domain, so it is not local. A caller may lower itself
// that way, by Host or a forwarded header, but never raise itself: the
// address its connection came from, which it cannot write, keeps it from
// being taken for a phone. So a proxy on this computer, `tailscale serve`
// included, cannot carry a phone in: its requests come from 127.0.0.1 too,
// and nothing tells them from another account's that sends the same headers.
//
// WHY THE ORIGIN CHECK
// The app is served by this server, so a browser request that names where its
// page came from (Origin) must name this server. Anything else is another web
// site trying to act with the user's access, and http/server.mjs answers 403
// with no CORS headers, so the page cannot even read the refusal.
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";

import { isLocalKey, LOCAL_HEADER, PAGE_HEADER, MAX_PAGE_TOKENS } from "../core/local-key.mjs";
import { isLoopbackAddress, isLoopbackHost, parseCookies, parseHost, safeEqual } from "./util.mjs";

export const SESSION_COOKIE = "jh_session";
export const PAIRING_TTL_MS = 10 * 60 * 1000;
export const MAX_WRONG_GUESSES = 5;

const COOKIE_MAX_AGE_S = 365 * 24 * 60 * 60;      // one year
// A paired device not seen for this long counts as removed. The cookie's
// Max-Age only tells the browser when to forget it; a copied cookie would
// work for ever without this. A phone in use is seen at least daily, so only
// a lost, replaced or forgotten one runs out — and pairing again takes a minute.
export const DEVICE_IDLE_MS = 365 * 24 * 60 * 60 * 1000;
const TOUCH_EVERY_MS = 60 * 1000;
const NAME_MAX = 60;

// Headers a reverse proxy adds when it passes a request on. See localCaller().
const FORWARDED_HEADERS = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"];

// The exact requests that work with no pairing at all. The pairing page is one
// self-contained file, so it needs no other asset. Kept as literal strings so
// nothing can be let in by a pattern that matches more than was meant.
const PUBLIC = new Set(["GET /pair", "GET /pair.html", "POST /api/pair/claim", "GET /api/health"]);

const NEW_CODE = "Make a new code on the computer and try again.";

const headerText = (req, name) => {
  const value = req?.headers?.[name];
  return Array.isArray(value) ? value.join(", ") : value;
};

/** True when a proxy in front of this server says the browser reached it over HTTPS. */
export function viaHttps(req) {
  // With a chain of proxies the first entry is the one the browser talked to.
  const first = String(headerText(req, "x-forwarded-proto") || "").split(",")[0].trim().toLowerCase();
  return first === "https";
}

/** The session token is a secret; only this one-way hash of it is ever stored. */
export const hashToken = token => createHash("sha256").update(String(token), "utf8").digest("hex");

function cookieText(token, req, maxAge) {
  // HttpOnly: page scripts cannot read it. SameSite=Lax: other sites' form
  // posts and background requests do not carry it. Secure only when the
  // browser really used HTTPS, or a plain-HTTP tailnet address would refuse it.
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${viaHttps(req) ? "; Secure" : ""}`;
}

/** The Set-Cookie value that makes a browser forget its session (used when a phone unpairs itself). */
export const clearSessionCookie = req => cookieText("", req, 0);

/**
 * True when the connection itself comes from this computer (a loopback
 * address). Decided by the socket alone: the caller writes Host and the
 * forwarded headers, and could otherwise send one of them to pass for a phone,
 * with a phone's cookie it copied or with a pairing code it is guessing.
 */
export function fromThisComputer(req) {
  return isLoopbackAddress(req?.socket?.remoteAddress);
}

function localCaller(req) {
  if (!isLoopbackAddress(req?.socket?.remoteAddress)) return false;
  if (!isLoopbackHost(headerText(req, "host"))) return false;
  // A reverse proxy on this computer makes every outside request arrive from
  // this machine, and some proxies rewrite Host to the address they forward to
  // ("127.0.0.1:8787"). Such a request would pass both checks above while
  // really coming from anywhere. A browser never sends these headers itself,
  // so their presence means "passed on by a proxy": not local, and a pass or
  // a header it passes on counts for nothing.
  return !FORWARDED_HEADERS.some(name => req.headers?.[name] !== undefined);
}

// Every value sent for one header, as a list. Node keeps them apart in
// headersDistinct; a request object without it (a test's) has only `headers`.
function valuesOf(req, name) {
  const distinct = req?.headersDistinct?.[name];
  if (Array.isArray(distinct)) return distinct;
  const value = req?.headers?.[name];
  return value === undefined ? [] : [].concat(value).map(String);
}

const PROGRAM = LOCAL_HEADER.toLowerCase();
const PAGE = PAGE_HEADER.toLowerCase();

// The page tokens a request carries: from exactly one X-Job-Hound-Page header,
// or, only for GET /api/events (an EventSource cannot send headers) and only
// when there is no such header, from exactly one `page` value. At most four;
// split on single spaces, as the app stores them.
function pageTokensOf(req) {
  const sent = valuesOf(req, PAGE);
  let text = null;
  if (sent.length === 1) text = sent[0];
  else if (sent.length === 0 && String(req?.method || "").toUpperCase() === "GET") {
    let url = null;
    // Joined, not resolved, as http/server.mjs reads it.
    try { url = new URL(`http://localhost${String(req?.url ?? "")}`); } catch { url = null; }
    if (url?.pathname === "/api/events") {
      const values = url.searchParams.getAll("page");
      if (values.length === 1) text = values[0];
    }
  }
  return typeof text === "string" ? text.split(" ").slice(0, MAX_PAGE_TOKENS) : [];
}

function sameOrigin(req) {
  const origin = headerText(req, "origin");
  if (origin === undefined) return true;      // curl, scripts, plain page loads: no page is acting for anyone
  // Exactly scheme://host[:port]. This also refuses "null" (a local file or a
  // sandboxed frame), other schemes, and several Origin headers joined together.
  const m = /^(https?):\/\/([^/?#@\s,]+)$/i.exec(String(origin).trim());
  if (!m) return false;
  // This server only speaks plain HTTP. An https page is ours only when a
  // proxy that ends TLS in front of us says the request came in over HTTPS.
  const scheme = m[1].toLowerCase();
  if (scheme !== (viaHttps(req) ? "https" : "http")) return false;
  const page = parseHost(m[2]);
  const host = parseHost(headerText(req, "host"));
  if (!page.hostname || !host.hostname) return false;
  const usual = scheme === "https" ? "443" : "80";
  return page.hostname === host.hostname && (page.port || usual) === (host.port || usual);
}

// Characters that print as nothing or change the direction of the text around
// them: control characters, zero-width marks, line separators, the byte-order
// mark and bidirectional overrides. A name holding them would not read the way
// it is stored, so a device could pass for another one in the device list.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]+/g;

function cleanName(name) {
  const text = typeof name === "string" ? name.replace(INVISIBLE, " ").replace(/\s+/g, " ").trim() : "";
  // Cut by whole characters so an emoji at the limit is not split in half.
  return Array.from(text).slice(0, NAME_MAX).join("").trim() || "Device";
}

const publicDevice = d => ({ id: d.id, name: d.name, created_at: d.created_at, last_seen_at: d.last_seen_at ?? null });

/**
 * @param {object} deps
 * @param {object} deps.store
 * @param {object} deps.localKey  core/local-key.mjs createLocalKey(): nothing else is accepted
 * @param {string | null} [deps.runId]  the running server's run id (core/runfile.mjs); without it no program header is accepted
 * @param {() => Date} [deps.now]  the app's clock, for paired devices only: the key's checks read the computer's own clock
 * @param {(line: string) => void} [deps.log]
 */
export function createAuth({ store, now = () => new Date(), log = () => {}, localKey, runId = null } = {}) {
  if (!store) throw new TypeError("createAuth needs the store.");
  // Secure by default: without the key a caller on this computer cannot be
  // told from another account's, so there is no way to build auth without it.
  if (!isLocalKey(localKey)) {
    throw new TypeError("createAuth needs the key local-key.mjs made: without it a caller on this computer cannot be told from another account's.");
  }
  const run = typeof runId === "string" && /^[0-9a-f]{64}$/.test(runId) ? runId : null;
  const nowMs = () => new Date(now()).getTime();

  // ── Paired devices ───────────────────────────────────────────────────────
  // When each device was last marked as seen. A phone with the app open makes
  // many requests a minute and every mark is a database write, so one a
  // minute per device is enough for "last seen" to be useful.
  const touched = new Map();

  function touch(id) {
    const t = nowMs();
    const last = touched.get(id);
    if (last !== undefined && t >= last && t - last < TOUCH_EVERY_MS) return;
    touched.set(id, t);
    try { store.touchDevice(id); }
    catch (err) { log(`auth: couldn't record that device ${id} was seen: ${err?.message || err}`); }
  }

  function deviceOf(req) {
    const token = parseCookies(headerText(req, "cookie"))[SESSION_COOKIE];
    if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return null;
    let found = null;
    try { found = store.findDeviceByHash(hashToken(token)); }
    catch (err) {
      // If the database cannot answer, nobody is recognised: fail closed.
      log(`auth: couldn't look up a session cookie: ${err?.message || err}`);
      return null;
    }
    if (!found || found.revoked || idleTooLong(found)) return null;
    touch(found.id);
    return { id: found.id, name: found.name };
  }

  // Judged against the clock each time rather than written down as revoked:
  // a computer whose clock jumped a year ahead by mistake must not unpair
  // every phone for good. A stamp that cannot be read counts as not seen.
  function idleTooLong(d) {
    const seen = Date.parse(d?.last_seen_at || d?.created_at || "");
    return !Number.isFinite(seen) || nowMs() - seen > DEVICE_IDLE_MS;
  }

  /**
   * → { local, trusted, pageOk, device, originOk, proof }
   *   local    on this computer (see localCaller)
   *   trusted  local, with a valid program header or a whole pass: the computer
   *   pageOk   local, with a valid program header or the pass's cookie: may load
   *            the app's pages (a page load cannot carry the page token; what
   *            it reaches is the published app, which holds nothing private)
   *   device   a paired phone, only for a connection that does not come from
   *            this computer (fromThisComputer), whatever its headers say
   *   proof    what made it trusted: "header" (a program's) or "pass" (a
   *            browser's, which runs out while Job Hound runs); else null
   */
  function classify(req) {
    const local = localCaller(req);
    let headerOk = false, cookieOk = false, tokenOk = false;
    if (local) {
      // The port the request really arrived on, never what Host says.
      const port = req.socket?.localPort;
      const program = valuesOf(req, PROGRAM);
      try {
        headerOk = program.length === 1 && localKey.headerOk(program[0], port, run);
        if (!headerOk) {
          cookieOk = localKey.cookieOk(headerText(req, "cookie"), port);
          if (cookieOk) tokenOk = localKey.tokenOk(pageTokensOf(req), port);
        }
      } catch (err) {
        // A check that cannot be made trusts nobody.
        log(`auth: couldn't check a caller on this computer: ${err?.message || err}`);
        headerOk = cookieOk = tokenOk = false;
      }
    }
    const trusted = local && (headerOk || (cookieOk && tokenOk));
    return {
      local,
      trusted,
      pageOk: local && (headerOk || cookieOk),
      device: fromThisComputer(req) ? null : deviceOf(req),
      originOk: sameOrigin(req),
      proof: !trusted ? null : headerOk ? "header" : "pass"
    };
  }

  const isPublic = (method, pathname) => PUBLIC.has(`${String(method || "").toUpperCase()} ${pathname}`);

  // ── Pairing ──────────────────────────────────────────────────────────────
  // At most one code is alive, held in memory only: a restart cancels it.
  let pairing = null;       // { code, expiresMs, wrong }

  function startPairing() {
    // randomInt draws from the system's secure generator (Math.random is guessable).
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    pairing = { code, expiresMs: nowMs() + PAIRING_TTL_MS, wrong: 0 };
    return { code, expiresAt: new Date(pairing.expiresMs).toISOString() };
  }

  const refuse = (status, error) => ({ ok: false, error, status });

  function claimPairing(code, name, req) {
    const guess = typeof code === "string" || typeof code === "number" ? String(code).replace(/[\s-]/g, "") : "";
    // Something that is not six digits can never be right, so it is not a
    // guess: a slip of the thumb should not use up one of the five tries.
    if (!/^\d{6}$/.test(guess)) return refuse(400, "Enter the 6-digit code shown on the computer.");
    if (!pairing) return refuse(410, `There is no pairing code waiting to be used. ${NEW_CODE}`);
    // Six digits is only safe with a hard cap: 5 tries in a million. The count
    // belongs to the code, not to the caller, so trying from many devices or
    // addresses does not buy more guesses.
    if (pairing.wrong >= MAX_WRONG_GUESSES) return refuse(429, `Too many wrong codes were entered, so that code no longer works. ${NEW_CODE}`);
    if (nowMs() >= pairing.expiresMs) return refuse(410, `That code has expired. ${NEW_CODE}`);
    if (!safeEqual(guess, pairing.code)) {
      pairing.wrong += 1;
      if (pairing.wrong >= MAX_WRONG_GUESSES) return refuse(429, `Too many wrong codes were entered, so that code no longer works. ${NEW_CODE}`);
      return refuse(403, "That code isn't right. Check the code on the computer and try again.");
    }
    const token = randomBytes(32).toString("hex");
    const device = store.addDevice({ id: randomUUID(), name: cleanName(name), token_hash: hashToken(token) });
    pairing = null;       // one use: the same code cannot pair a second device
    return { ok: true, device: publicDevice(device), setCookie: cookieText(token, req, COOKIE_MAX_AGE_S) };
  }

  const listDevices = () => store.listDevices().filter(d => !d.revoked && !idleTooLong(d)).map(publicDevice);

  /** → true when this call revoked a device. Its cookie stops working on the very next request. */
  function revokeDevice(id) {
    if (typeof id !== "string" || !id) return false;
    touched.delete(id);
    return Boolean(store.revokeDevice(id));
  }

  return { classify, isPublic, startPairing, claimPairing, listDevices, revokeDevice };
}
