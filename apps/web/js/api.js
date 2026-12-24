// The one place the app talks to Job Hound's local server (apps/server).
//
// The app is served by that server, so every address here is same-origin and
// relative: no server URL, no key, no sign-in. A paired phone's browser sends
// its pairing cookie by itself. On the computer Job Hound runs on, other
// accounts can reach the same address, so the server answers a browser there
// only when it carries the pass Job Hound gave it when it opened it: an
// HttpOnly cookie the browser sends by itself, and a page token Job Hound's
// open page left in this origin's storage, which the app sends with every
// request (pageHeaders, feedUrl). The app never makes, changes or shows that
// token; it sends what is stored.
//
// Nothing in this file runs at import time (no fetch, no `location`, no
// `window`), so the tests can import the modules that depend on it with only
// a stubbed `fetch`.

/** What a failed request looks like to the rest of the app. `message` is a
 *  sentence the server wrote for the user; show it as it is. */
export class ApiError extends Error {
  constructor(message, { status = 0, needsPairing = false, locked = false, body = null } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;             // 0 = the server could not be reached at all
    this.needsPairing = needsPairing; // this phone is not paired (or was removed)
    this.locked = locked;             // a window on the computer that Job Hound did not let in (or no longer does)
    this.body = body;                 // the parsed JSON body, when there was one
  }
}

// ---------- the page token ----------
// Where Job Hound's open page keeps the token: this origin's storage, under
// this key, as up to four tokens separated by spaces (one per data folder that
// used this address).
const PAGE_KEY = "jh-page";
const PAGE_HEADER = "X-Job-Hound-Page";
// The live feed's address. An EventSource cannot send a header, so the token
// rides as the feed's one `page` value; the server reads it there and nowhere
// else.
const FEED = "/api/events";

// The stored value, read at the moment a request goes out: a browser opened
// again through Job Hound has a new one. Storage that cannot be read (site data
// blocked) or a value no header could carry counts as none.
function storedToken() {
  let value = null;
  try { value = globalThis.localStorage?.getItem(PAGE_KEY); } catch { value = null; }
  return typeof value === "string" && /^[\x21-\x7e]+(?: [\x21-\x7e]+)*$/.test(value) && value.length <= 4096 ? value : "";
}

/** The header that carries this window's page token: { "X-Job-Hound-Page": value }, or {} when none is stored. */
export function pageHeaders() {
  const token = storedToken();
  return token ? { [PAGE_HEADER]: token } : {};
}

/** The live feed's address, with the page token as its `page` value when one is stored. */
export function feedUrl() {
  const token = storedToken();
  return token ? `${FEED}?page=${encodeURIComponent(token)}` : FEED;
}

// Listeners told about the connection as requests succeed or fail, so the
// status chip can say "can't reach Job Hound", "this phone isn't paired" or
// "this window isn't let in" without every caller reporting it.
const watchers = new Set();
let lastState = "";
function report(state) {
  if (state === lastState) return;
  lastState = state;
  for (const fn of watchers) { try { fn(state); } catch { /* a listener must not break a request */ } }
}
/** fn("ok" | "unreachable" | "unpaired" | "locked" | "closing"); returns an unsubscribe. */
export function onConnection(fn) { watchers.add(fn); return () => watchers.delete(fn); }
export function connectionState() { return lastState; }

const UNREACHABLE = "Can't reach Job Hound. Check that it is running on your computer.";

/** What a window on the computer that Job Hound does not let in (any more) is
 *  told. A tap on the status chip at the top sends the Job Hound app's own
 *  window through a fresh link; in a browser it leads to the page that says
 *  how to open Job Hound there. Plain text, safe to put in HTML. */
export const NOT_LET_IN_HERE = "This window isn't let in to Job Hound any more. Tap “This window isn't let in” at the top to open it again, or open Job Hound with npm run open, then try again.";

/**
 * One request to the server.
 *   api("/api/jobs")                         → the parsed JSON body
 *   api("/api/tasks", { body: {...} })       → POST with a JSON body
 *   api(path, { method: "PUT", raw: blob })  → a raw body (documents)
 *   api(path, { blob: true })                → the response as a Blob
 * Throws ApiError for anything that is not a success. `timeoutMs` only limits
 * how long we wait for the server to START answering. Every request carries
 * this window's page token (pageHeaders).
 */
export async function api(path, { method, body, raw, blob = false, signal, timeoutMs = 0, headers } = {}) {
  const init = { method: method || (body !== undefined || raw !== undefined ? "POST" : "GET"), headers: { ...pageHeaders(), ...(headers || {}) } };
  if (body !== undefined) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(body); }
  else if (raw !== undefined) init.body = raw;

  let timer = null, ctl = null;
  if (timeoutMs > 0 || signal) {
    ctl = new AbortController();
    if (signal) { if (signal.aborted) ctl.abort(); else signal.addEventListener("abort", () => ctl.abort(), { once: true }); }
    if (timeoutMs > 0) timer = setTimeout(() => ctl.abort(), timeoutMs);
    init.signal = ctl.signal;
  }

  let res;
  try { res = await fetch(path, init); }
  catch (e) {
    // The caller cancelling is not a connection problem.
    if (!(signal && signal.aborted)) report("unreachable");
    throw new ApiError(UNREACHABLE, { status: 0 });
  }
  finally { if (timer) clearTimeout(timer); }

  if (res.ok && blob) { report("ok"); return res.blob(); }

  let data = null;
  try { data = await res.json(); } catch { data = null; }

  if (!res.ok || (data && data.ok === false)) {
    const needsPairing = !!(data && data.needsPairing);
    const locked = !needsPairing && !!(data && data.locked === true);
    if (needsPairing) report("unpaired");
    else if (locked) report("locked");
    else if (res.status === 503) report("closing");
    else report("ok");   // the server answered; this is an ordinary refusal
    throw new ApiError((data && data.error) || `Job Hound answered with an error (${res.status}).`,
      { status: res.status, needsPairing, locked, body: data });
  }
  // Health answers 200 { needsPairing: true } to a phone that is not paired,
  // and 200 { locked: true } to a window on the computer it did not let in.
  report(data && data.needsPairing ? "unpaired" : data && data.locked === true ? "locked" : "ok");
  return data;
}

// ---------- settings ----------

/** A setting's payload, or null when it has never been saved. */
export async function getSetting(key) {
  const { row } = await api(`/api/settings/${encodeURIComponent(key)}`);
  return row ? row.payload : null;
}

/** The whole row ({ key, payload, updated_at }) or null. */
export async function getSettingRow(key) {
  const { row } = await api(`/api/settings/${encodeURIComponent(key)}`);
  return row || null;
}

/**
 * Save a setting so that it ALWAYS lands: no timestamp is sent, so the server
 * stamps it with its own clock, strictly after whatever is stored. Use this
 * for a deliberate one-shot save (a toggle, a profile edit, a decision).
 * Rows the sync loop owns (jobs, weights, the kv keys) carry their own stamp
 * and go through the sync client instead, where the newest stamp wins.
 * Returns the stored row.
 */
export async function putSetting(key, payload) {
  const { row } = await api(`/api/settings/${encodeURIComponent(key)}`, { method: "PUT", body: { payload } });
  return row;
}

/** How many times updateSetting tries again when the row changed under it. */
export const UPDATE_RETRIES = 3;
const KEPT_CHANGING = "Job Hound changed this setting several times while yours was being saved, so yours wasn't saved. Try again.";

/** One millisecond after a stored stamp: the earliest stamp that wins over it. */
function justAfter(stamp) {
  const ms = Date.parse(stamp || "");
  return Number.isFinite(ms) ? new Date(ms + 1).toISOString() : null;
}

/**
 * Read a setting, change it, save it — for settings the server also writes
 * (the search stamps `agent.last_run`; decisions and corrections get items
 * from both sides). `change(current)` gets the freshest payload (or null) and
 * returns the new one, or undefined to write nothing. Never hold a payload
 * from when a panel opened and write it back later: that undoes whatever the
 * server wrote in between.
 *
 * A compare-and-swap: the save carries a stamp one millisecond after the row
 * it read, and Job Hound keeps a save only when its stamp is strictly newer
 * than what is stored. So it lands only if nothing was written in between.
 * If something was, Job Hound answers with the row it holds; `change` runs
 * again on that and the save is tried again, up to UPDATE_RETRIES times,
 * after which this throws (status 409) and nothing of this change is saved.
 * `change` may therefore run more than once: it must only compute.
 * With no row stored yet the save carries no stamp, so it always lands.
 * Resolves with the payload as saved.
 */
export async function updateSetting(key, change) {
  let row = await getSettingRow(key);
  for (let tries = 0; ; tries++) {
    const current = row ? row.payload : null;
    const next = await change(current);
    if (next === undefined) return current;
    const stamp = row ? justAfter(row.updated_at) : null;
    if (!stamp) {
      const saved = await putSetting(key, next);
      return saved ? saved.payload : next;
    }
    const res = await api(`/api/settings/${encodeURIComponent(key)}`, { method: "PUT", body: { payload: next, updated_at: stamp } });
    if (res.applied !== false) return res.row ? res.row.payload : next;
    const stored = res.row || null;
    // Refused although nothing was written since the read: the stored stamp
    // is more than a day ahead, and Job Hound judged ours by its own clock
    // instead (a device with a broken clock saved it last). Only a save with
    // no stamp, stamped just after the stored one, gets past that.
    if (stored && Date.parse(stored.updated_at) === Date.parse(row.updated_at)) {
      const saved = await putSetting(key, next);
      return saved ? saved.payload : next;
    }
    if (tries >= UPDATE_RETRIES) throw new ApiError(KEPT_CHANGING, { status: 409 });
    row = stored;
  }
}

// ---------- documents ----------

/** "tailored/2026-12-09 Acme/Resume.docx" → the same path, safe inside a URL.
 *  Encoded piece by piece so the slashes stay slashes. */
export function encPath(path) {
  return String(path || "").split("/").filter(Boolean).map(encodeURIComponent).join("/");
}

// Records saved while the app still used Supabase hold document paths that
// start with the old account id ("<uuid>/tailored/…"). The local store has no
// accounts, so that first piece is dropped wherever a path is used.
const ACCOUNT_PREFIX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\//i;
export function docPath(path) { return String(path || "").replace(/^\/+/, "").replace(ACCOUNT_PREFIX, ""); }

/** Files and folders directly under `prefix` ("" = the top):
 *  [{ name, path, size, updated_at, isDir }], newest first. */
export async function listDocuments(prefix = "") {
  const { files } = await api(`/api/documents?prefix=${encodeURIComponent(docPath(prefix))}`);
  return Array.isArray(files) ? files : [];
}

/** Only the files (no folders, no dot-files): what a picker should show. */
export async function listDocumentFiles(prefix = "") {
  return (await listDocuments(prefix)).filter(f => !f.isDir && f.name && !f.name.startsWith("."));
}

export function putDocument(path, blob) {
  return api(`/api/documents/${encPath(docPath(path))}`, { method: "PUT", raw: blob });
}

/** The document's bytes as a Blob. To show or save one, hand the browser a
 *  blob: address made from it: an /api address loaded by the browser itself (a
 *  frame, a link, a new window) would go without the page token, and Job Hound
 *  would refuse it. */
export function getDocument(path) {
  return api(`/api/documents/${encPath(docPath(path))}`, { blob: true });
}

export function deleteDocument(path) {
  return api(`/api/documents/${encPath(docPath(path))}`, { method: "DELETE" });
}

// ---------- health ----------

let health = null, healthAt = 0, healthInflight = null;

/**
 * What the server says about itself, or null when it can't be reached, this
 * phone is not paired, or this window on the computer is not let in. Cached
 * for 15 s (pass true to ask again now).
 *   { version, capabilities: [...], tasks: { running, waiting },
 *     models: { primary, stages } | null, remote: { enabled },
 *     trusted: boolean,        // true only in the browser on the computer itself
 *     dataDir?: string }       // only when trusted
 */
export async function serverHealth(force = false) {
  if (!force && healthAt && Date.now() - healthAt < 15000) return health;
  if (healthInflight) return healthInflight;
  healthInflight = (async () => {
    try {
      const h = await api("/api/health", { timeoutMs: 4000 });
      health = h && !h.needsPairing && h.locked !== true ? h : null;
    } catch { health = null; }
    healthAt = Date.now();
    healthInflight = null;
    return health;
  })();
  return healthInflight;
}

/** True when the server is reachable and offers this (a task kind such as
 *  "tailor", "apply", "addrole", "cleanup", "search", or "tasks", "remote"…). */
export async function serverCan(capability, force = false) {
  const h = await serverHealth(force);
  return !!(h && Array.isArray(h.capabilities) && h.capabilities.includes(capability));
}

/** True in the browser on the computer Job Hound runs on; false on a phone.
 *  Some things (phone access on/off, pairing, import, a program's location)
 *  can only be changed there. */
export async function onThisComputer() {
  const h = await serverHealth();
  return !!(h && h.trusted);
}
