// The sync loop's connection to Job Hound on this computer.
//
// sync.js and kv.js were written against the hosted database's client and
// only ever used a narrow part of it: read every job, read every setting, read
// one setting, save a row, hear about changes. This object offers exactly that
// part, over the server the app was loaded from (same origin, relative paths,
// no address, no sign-in), so their merge and last-write-wins logic carries
// over unchanged. On the computer Job Hound runs on, each request also carries
// the page token Job Hound's open page stored for this window (api.js
// pageHeaders), and the feed carries it as its `page` value (api.js feedUrl):
// the other half of the pass is a cookie the browser sends by itself.
//
//   from("jobs").select("*")                         → { data: rows, error }
//   from("settings").select("*")                     → { data: rows, error }
//   from("settings").select(x).eq("key", k).maybeSingle() → { data: row | null, error }
//   from("jobs").upsert(row)                         POST /api/jobs { rows: [row] }
//   from("settings").upsert({ key, payload, updated_at })  PUT /api/settings/<key>
//   auth.getSession() / auth.onAuthStateChange()     a fixed local session; nothing to sign in to
//   channel(name).on("postgres_changes", { table }, cb).subscribe(statusCb)
//                                                    the live feed, GET /api/events
//   onFeed(type, cb)                                 the feed's other events ("task", "providers"), same connection
//   health()                                         is Job Hound reachable, is this device paired, is this window let in?
//   close()                                          stop the feed for good
//
// RULES
// - Every method RESOLVES { data, error } and never rejects. `error` is
//   { message, status, needsPairing, locked }: `message` is the server's own
//   sentence (show it as it is), `status` is 0 when the server could not be
//   reached, `locked` says a window on the computer was not let in (or no
//   longer is).
// - An upsert the server skips because it already holds a row at least as new
//   ({ applied: false }) is a success, not an error. The result also carries
//   `applied` and `row`, what the server stored (a settings save always returns
//   it; a job save returns it when the row was applied), so the caller can take
//   a stamp the server changed: a clock more than a day ahead is replaced by the
//   server's own "now".
// - ONE EventSource carries both tables. Every `hello` (each connect and each
//   reconnect) is reported as "SUBSCRIBED", which is when sync.js re-pulls: the
//   feed has no replay. A browser gives up on an EventSource for good when the
//   answer is not 200 (an unpaired or removed phone, a window not let in, a
//   server that is closing), so when it is CLOSED this reopens it itself, 2 s
//   doubling to 30 s, for as long as the page lives (or until close()). Each
//   reopen builds its address afresh, so it sends the token stored then (a
//   window opened again through Job Hound has a new one).
// - Nothing runs at import time. `fetch` and `EventSource` can be handed in
//   (tests); otherwise the browser's are looked up when they are used.
import { pageHeaders, feedUrl } from "./api.js";

const UNREACHABLE = "Can't reach Job Hound. Check that it is running on your computer.";
const NOT_PAIRED = "This device is not paired with Job Hound yet.";
const NOT_LET_IN = "Job Hound on this computer only answers browsers and programs it let in. Open it from the Job Hound app, or run npm run open where it was started.";
const UNREADABLE = "This page couldn't read Job Hound's answer. Something between this device and your computer may be in the way.";
const SESSION = Object.freeze({ user: Object.freeze({ id: "local", email: "" }) });
const TABLES = new Set(["jobs", "settings"]);

const fail = (message, status = 0, needsPairing = false, locked = false) =>
  ({ data: null, error: { message, status, needsPairing, locked } });

/**
 * @param {{ fetch?: Function, EventSource?: Function, backoff?: { first?: number, max?: number } }} [opts]
 */
export function createLocalClient({ fetch: fetchImpl, EventSource: SourceImpl, backoff = {} } = {}) {
  const FIRST = backoff.first > 0 ? backoff.first : 2000;
  const MAX = backoff.max > 0 ? backoff.max : 30000;

  // ---------- one request ----------
  // → { data: body } or { data: null, error }. Never throws.
  async function request(path, { method = "GET", body } = {}) {
    const init = { method, headers: { ...pageHeaders() } };
    if (body !== undefined) {
      try { init.body = JSON.stringify(body); }
      catch { return fail("This change could not be sent to Job Hound: it is not data that can be saved.", 400); }
      init.headers["Content-Type"] = "application/json";
    }
    let res;
    try {
      // Called on the global object: a browser's fetch refuses any other `this`.
      const f = fetchImpl || globalThis.fetch;
      res = await f.call(globalThis, path, init);
    } catch {
      return fail(UNREACHABLE, 0);
    }
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    const status = Number(res?.status) || 0;
    if (!res?.ok || (data && data.ok === false)) {
      const message = data && typeof data.error === "string" && data.error
        ? data.error
        : `Job Hound answered with an error (${status}).`;
      const needsPairing = !!(data && data.needsPairing);
      return fail(message, status, needsPairing, !needsPairing && !!(data && data.locked === true));
    }
    // Every answer from Job Hound is JSON. A success without it came from
    // something in between (a proxy, a network login page): taking it as
    // "no rows" or "saved" would clear the push queue with nothing saved.
    if (!data || typeof data !== "object") return fail(UNREADABLE, status);
    // /api/health answers 200 { needsPairing: true } to a phone that is not
    // paired, and 200 { locked: true } to a window on the computer that Job
    // Hound did not let in.
    if (data.needsPairing) return fail(NOT_PAIRED, status, true);
    if (data.locked === true) return fail(NOT_LET_IN, status, false, true);
    return { data, error: null };
  }

  // ---------- tables ----------
  async function listRows(table) {
    const r = await request(table === "jobs" ? "/api/jobs" : "/api/settings");
    if (r.error) return r;
    return { data: Array.isArray(r.data.rows) ? r.data.rows : [], error: null };
  }

  async function oneSetting(key) {
    const r = await request(`/api/settings/${encodeURIComponent(key)}`);
    if (r.error) return r;
    return { data: r.data.row || null, error: null };
  }

  function select(table) {
    const filters = [];
    const matches = row => filters.every(([col, val]) => row && row[col] === val);
    const run = async () => {
      const r = await listRows(table);
      return r.error ? r : { data: r.data.filter(matches), error: null };
    };
    const q = {
      eq(col, val) { filters.push([col, val]); return q; },
      async maybeSingle() {
        // A setting asked for by key is one request, not the whole list.
        if (table === "settings" && filters.length === 1 && filters[0][0] === "key") return oneSetting(String(filters[0][1]));
        const r = await run();
        return r.error ? r : { data: r.data[0] || null, error: null };
      },
      // Awaited directly: `await from("jobs").select("*")`.
      then(onDone, onFail) { return run().then(onDone, onFail); }
    };
    return q;
  }

  async function upsertJobs(input) {
    const rows = Array.isArray(input) ? input : [input];
    const r = await request("/api/jobs", { method: "POST", body: { rows } });
    if (r.error) return { ...r, applied: false, row: null };
    const stored = Array.isArray(r.data.applied) ? r.data.applied : [];
    const skipped = Array.isArray(r.data.skipped) ? r.data.skipped : [];
    return { data: stored, error: null, applied: stored.length > 0, row: stored[0] || null, rows: stored, skipped };
  }

  async function upsertSetting(row) {
    const key = row && typeof row.key === "string" ? row.key : "";
    if (!key) return { ...fail("A setting needs a name.", 400), applied: false, row: null };
    const body = { payload: row.payload };
    if (row.updated_at !== undefined && row.updated_at !== null && row.updated_at !== "") body.updated_at = row.updated_at;
    const r = await request(`/api/settings/${encodeURIComponent(key)}`, { method: "PUT", body });
    if (r.error) return { ...r, applied: false, row: null };
    const stored = r.data.row || null;
    return { data: stored, error: null, applied: r.data.applied !== false, row: stored };
  }

  async function upsertSettings(input) {
    if (!Array.isArray(input)) return upsertSetting(input);
    const out = [];
    for (const row of input) {
      const r = await upsertSetting(row);
      if (r.error) return r;
      out.push(r.row);
    }
    return { data: out, error: null, applied: true, row: out[0] || null, rows: out };
  }

  function from(table) {
    if (!TABLES.has(table)) {
      const unknown = async () => fail(`Job Hound has no "${table}" table.`, 400);
      const q = { eq: () => q, maybeSingle: unknown, then: (a, b) => unknown().then(a, b) };
      return { select: () => q, upsert: unknown };
    }
    return {
      select: () => select(table),
      upsert: input => (table === "jobs" ? upsertJobs(input) : upsertSettings(input))
    };
  }

  // ---------- the live feed ----------
  const handlers = { jobs: [], settings: [] };
  const others = new Map();  // feed event type ("task", "providers") → [cb]
  const statusCbs = [];
  let source = null;        // the EventSource now in use, if any
  let reopenTimer = null;
  let delay = FIRST;
  let closed = false;

  function tell(status) {
    for (const cb of statusCbs) {
      try { cb(status); } catch (err) { console.error("Job Hound: a sync status listener failed:", err); }
    }
  }

  function deliver(table, event) {
    let row;
    try { row = JSON.parse(event?.data); } catch { return; }
    if (!row || typeof row !== "object") return;
    for (const cb of handlers[table]) {
      try { cb({ new: row, old: null, eventType: "UPDATE", table }); }
      catch (err) { console.error(`Job Hound: applying a changed ${table === "jobs" ? "job" : "setting"} failed:`, err); }
    }
  }

  // One listener per type on each connection; events from a connection that
  // has been replaced are ignored like every other event.
  function listenFor(es, type) {
    es.addEventListener(type, event => {
      if (source !== es) return;
      let data = null;
      try { data = event?.data ? JSON.parse(event.data) : null; } catch { data = null; }
      for (const cb of [...(others.get(type) || [])]) {
        try { cb(data); } catch (err) { console.error(`Job Hound: a "${type}" listener failed:`, err); }
      }
    });
  }

  /** Hear one of the feed's other events (e.g. "task", "providers") on the same
   *  connection, across reopens. Returns a function that stops listening. */
  function onFeed(type, cb) {
    if (typeof type !== "string" || !type || typeof cb !== "function") return () => {};
    if (!others.has(type)) {
      others.set(type, []);
      if (source) listenFor(source, type);
    }
    others.get(type).push(cb);
    return () => {
      const list = others.get(type) || [];
      const i = list.indexOf(cb);
      if (i >= 0) list.splice(i, 1);
    };
  }

  function scheduleReopen() {
    if (closed || reopenTimer) return;
    const wait = delay;
    delay = Math.min(MAX, delay * 2);
    reopenTimer = setTimeout(() => { reopenTimer = null; openFeed(); }, wait);
  }

  function openFeed() {
    if (closed || source) return;
    const ES = SourceImpl || globalThis.EventSource;
    if (typeof ES !== "function") { tell("CHANNEL_ERROR"); return; }   // nothing to reopen with
    let es;
    try { es = new ES(feedUrl()); }
    catch { tell("CHANNEL_ERROR"); scheduleReopen(); return; }
    source = es;
    const CLOSED = typeof ES.CLOSED === "number" ? ES.CLOSED : 2;
    const mine = () => source === es;
    es.addEventListener("hello", () => {
      if (!mine()) return;
      delay = FIRST;            // a good connect starts the backoff over
      tell("SUBSCRIBED");
    });
    es.addEventListener("job", e => { if (mine()) deliver("jobs", e); });
    es.addEventListener("setting", e => { if (mine()) deliver("settings", e); });
    for (const type of others.keys()) listenFor(es, type);
    es.addEventListener("error", () => {
      if (!mine()) return;
      tell("CHANNEL_ERROR");
      // CONNECTING: the browser is retrying by itself. CLOSED: it has given up.
      if (es.readyState === CLOSED) {
        source = null;
        try { es.close(); } catch { /* already closed */ }
        scheduleReopen();
      }
    });
  }

  function channel() {
    const ch = {
      on(type, filter, cb) {
        if (type === "postgres_changes" && TABLES.has(filter?.table) && typeof cb === "function") handlers[filter.table].push(cb);
        return ch;
      },
      subscribe(statusCb) {
        if (typeof statusCb === "function") statusCbs.push(statusCb);
        openFeed();
        return ch;
      }
    };
    return ch;
  }

  /** Try the feed again now instead of waiting out the backoff (a tap on the status chip). */
  function reconnect() {
    if (closed) return;
    delay = FIRST;
    if (reopenTimer) { clearTimeout(reopenTimer); reopenTimer = null; }
    openFeed();
  }

  function close() {
    closed = true;
    if (reopenTimer) { clearTimeout(reopenTimer); reopenTimer = null; }
    if (source) { try { source.close(); } catch { /* already closed */ } source = null; }
  }

  return {
    from,
    channel,
    onFeed,
    reconnect,
    close,
    health: () => request("/api/health"),
    auth: {
      async getSession() { return { data: { session: SESSION }, error: null }; },
      onAuthStateChange() { return { data: { subscription: { unsubscribe() {} } } }; },
      async signOut() { return { error: null }; }
    }
  };
}
