// Shared by the closer-*.test.mjs files: the REAL server (apps/server, built
// with createApp on a temp folder, port 0, a fake AI runtime so no model is
// called) and the app's own modules (apps/web/js) talking to it over real HTTP
// on 127.0.0.1. Not a test file itself (no .test.mjs), so node --test skips it.
//
// What a browser would give the app, and nothing more:
//   * fetch        relative addresses go to the server; each "window" sends its
//                  own Host (the computer, or a phone on another address, whose
//                  requests come in as over the network) and keeps its own
//                  cookies (a paired phone's session cookie, the computer's
//                  pass cookie)
//   * EventSource  the live feed over real HTTP, with a browser's rules: a
//                  non-200 answer closes it for good, a dropped connection
//                  reconnects by itself (to the same address, query included)
//   * localStorage, document   one per window
//
// HOW THE COMPUTER'S BROWSER IS LET IN
// As Job Hound does it for real: startServer makes the data folder's run file,
// writes run.json once the server listens, and redeems one ticket over HTTP
// (GET /open/<ticket>, the real route). The answer's cookie goes into every
// computer() identity, and the page token the open page would store goes into
// every computer window's storage ("jh-page"), so the app's own requests carry
// both halves of the pass. A test that wants a browser never let in uses
// computer({ pass: false }); s.letIn(win) lets a window in again with a new
// ticket, and the other tabs of that browser hear of the new page token as a
// "storage" event, as they would of the open page's write. The test's own requests (s.get, s.put, …) send the program header
// made from the data folder's key and run.json, as a program on this computer
// would.
//   * window       its events (addEventListener) per window; two windows opened
//                  with the same storage are two tabs of one browser, and a
//                  write by one reaches the others as a "storage" event
//
// SEVERAL WINDOWS IN ONE PROCESS
// Each window is its own copy of the app (every module imported with
// ?window=<name>, as agent-apply.test.mjs does), with its own storage, page
// and identity. The stand-ins above are global, so they tell windows apart by
// the module that is calling them: the app's frames on the stack carry
// "?window=<name>". The same trick holds the app's own timers (below).
//
// THE APP'S TIMERS ARE HELD
// A setTimeout or setInterval the app's code asks for is kept, not started:
// the save loop, the agent loops and the feed's reopen backoff run when a test
// says so (appTimers.run), never on their own. That makes every step here
// happen in the order the test writes it, and nothing of the app keeps the
// process alive. The server's timers and the test's own are untouched.
import http from "node:http";
import net from "node:net";
import { registerHooks } from "node:module";

import { createApp } from "../server/src/app.mjs";
import { createRunFile } from "../server/src/core/runfile.mjs";
import { createRemote } from "../server/src/http/remote.mjs";
import { PIPELINES } from "../server/src/pipelines/index.mjs";
import { fakeRuntime, stubFetch, tempDir, removeDir, until, sleep, request } from "../server/test/integration/helpers.mjs";
import { phoneDoor } from "../server/test/http/phone-door.mjs";

export { fakeRuntime, stubFetch, until, sleep, request };

Error.stackTraceLimit = Math.max(Error.stackTraceLimit || 0, 40);

const WEB_JS = new URL("../web/js/", import.meta.url).href;
const HERE = new URL(import.meta.url).pathname.split("/").pop();
const APP_FRAME = /\/apps\/web\/js\/([\w.-]+\.js)(?:\?window=([\w-]+))?:\d+:\d+/;

// ---------- one module graph per window ----------
registerHooks({
  resolve(specifier, context, nextResolve) {
    const r = nextResolve(specifier, context);
    const w = context.parentURL && /[?&]window=([\w-]+)/.exec(context.parentURL);
    if (w && r.url.startsWith(WEB_JS) && !r.url.includes("?")) return { ...r, url: `${r.url}?window=${w[1]}` };
    return r;
  }
});

/** The stack's frames below this file, top first. */
function frames() {
  return String(new Error().stack || "").split("\n").slice(1).filter(l => !l.includes(HERE));
}
/** The window whose app code is on the stack (the nearest app frame), or "". */
function windowOnStack() {
  for (const line of frames()) {
    const m = APP_FRAME.exec(line);
    if (m) return m[2] || "";
  }
  return "";
}
/** The app file that called a stand-in directly, or null when it was not app code. */
function appCaller() {
  const first = frames()[0] || "";
  const m = APP_FRAME.exec(first);
  return m ? { file: m[1], window: m[2] || "" } : null;
}

// ---------- the app's timers ----------
const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout;
const realSetInterval = globalThis.setInterval, realClearInterval = globalThis.clearInterval;
const held = new Map();     // handle → { fn, args, ms, file, window, repeat }
let heldSeq = 0;

function holdOr(real, repeat) {
  return function (fn, ms, ...args) {
    const who = appCaller();
    if (!who) return real(fn, ms, ...args);
    const id = ++heldSeq;
    const handle = { heldTimer: id, unref() { return this; }, ref() { return this; }, hasRef: () => false, [Symbol.toPrimitive]: () => id };
    held.set(handle, { fn, args, ms: Number(ms) || 0, file: who.file, window: who.window, repeat });
    return handle;
  };
}
globalThis.setTimeout = holdOr(realSetTimeout, false);
globalThis.setInterval = holdOr(realSetInterval, true);
globalThis.clearTimeout = h => { if (held.has(h)) held.delete(h); else realClearTimeout(h); };
globalThis.clearInterval = h => { if (held.has(h)) held.delete(h); else realClearInterval(h); };

export const appTimers = {
  /** How many of the app's timers wait, optionally only one file's or one window's. */
  count({ file, window } = {}) {
    return [...held.values()].filter(t => (!file || t.file === file) && (window === undefined || t.window === window)).length;
  },
  /** Run the app's held timers once (those of one file / one window when given). → how many ran */
  run({ file, window } = {}) {
    const due = [...held].filter(([, t]) => (!file || t.file === file) && (window === undefined || t.window === window));
    for (const [h, t] of due) {
      if (!t.repeat) held.delete(h);
      try { t.fn(...t.args); } catch (err) { console.error("a held app timer failed:", err); }
    }
    return due.length;
  },
  clear() { held.clear(); }
};

// ---------- windows ----------
export class MemStorage {
  constructor(from) { this.m = new Map(from ? from.m : []); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
  clear() { this.m.clear(); }
  key(i) { return [...this.m.keys()][i] ?? null; }
  get length() { return this.m.size; }
}

/** A page with only the elements a test adds (or, permissive, any id asked for). */
export function makeDocument({ permissive = false } = {}) {
  const els = new Map();
  const make = (id = "") => {
    const handlers = {};
    const el = {
      id, innerHTML: "", textContent: "", className: "", value: "", title: "", disabled: false, hidden: false, checked: false,
      dataset: {}, style: {}, scrollTop: 0, scrollHeight: 0, isConnected: true,
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      focus() {}, setAttribute() {}, removeAttribute() {}, appendChild() {}, remove() {},
      addEventListener(type, fn) { (handlers[type] ||= []).push(fn); },
      removeEventListener(type, fn) { handlers[type] = (handlers[type] || []).filter(f => f !== fn); },
      fire(type, ev = {}) { return Promise.all((handlers[type] || []).map(fn => fn({ target: el, preventDefault() {}, ...ev }))); },
      querySelector: () => null, querySelectorAll: () => [], closest: () => null, contains: () => false
    };
    return el;
  };
  const doc = {
    els, hidden: false, activeElement: null, body: { appendChild() {} },
    add(id) { const e = make(id); els.set(id, e); return e; },
    getElementById(id) { if (els.has(id)) return els.get(id); return permissive ? doc.add(id) : null; },
    createElement: () => make(),
    addEventListener() {}, removeEventListener() {},
    querySelector: () => null, querySelectorAll: () => []
  };
  return doc;
}

const windows = new Map();
const MAIN = { name: "", storage: new MemStorage(), document: makeDocument(), identity: null, requests: [], inflight: 0, hold: null, feedPaused: false, buffered: [], sources: new Set(),
  feeds: [], events: new EventTarget(), storageHeld: false, storageBuffered: [] };

// The browser's half of the pass that the page keeps: what Job Hound's open
// page stores, by its rule (drop the tokens of the same key id, the new one
// first, at most four, joined with single spaces).
const PAGE_KEY = "jh-page";
function keepToken(storage, token) {
  if (!token) return;
  const id = token.split(".")[1];
  const kept = String(storage.getItem(PAGE_KEY) || "").split(" ").filter(t => t && t.split(".")[1] !== id);
  storage.setItem(PAGE_KEY, [token, ...kept].slice(0, 4).join(" "));
}
const winOf = name => windows.get(name) || MAIN;
const currentWindow = () => winOf(windowOnStack());

// Two windows opened with the same storage are two tabs of one browser on
// one address. A write by one is announced to the others as a "storage"
// event on their `window`, a moment later — as a browser does (never to the
// window that wrote). A test may hold a window's storage events
// (win.holdStorageEvents) to play one that arrives late.
function announce(from, key, oldValue, newValue) {
  for (const w of [MAIN, ...windows.values()]) {
    if (w === from || w.storage !== from.storage) continue;
    const deliver = () => {
      const ev = new Event("storage");
      Object.assign(ev, { key, oldValue, newValue, storageArea: null, url: "" });
      w.events.dispatchEvent(ev);
    };
    setImmediate(() => { if (w.storageHeld) w.storageBuffered.push(deliver); else deliver(); });
  }
}
globalThis.localStorage = {
  getItem: k => currentWindow().storage.getItem(k),
  setItem: (k, v) => {
    const w = currentWindow();
    const old = w.storage.getItem(k);
    w.storage.setItem(k, v);
    const now = w.storage.getItem(k);
    if (now !== old) announce(w, k, old, now);
  },
  removeItem: k => {
    const w = currentWindow();
    const old = w.storage.getItem(k);
    w.storage.removeItem(k);
    if (old !== null) announce(w, k, old, null);
  },
  clear: () => { const w = currentWindow(); w.storage.clear(); announce(w, null, null, null); },
  key: i => currentWindow().storage.key(i),
  get length() { return currentWindow().storage.length; }
};
// `window` as the app's code sees it: its events are the calling window's own.
globalThis.window = {
  addEventListener: (type, fn, opts) => currentWindow().events.addEventListener(type, fn, opts),
  removeEventListener: (type, fn, opts) => currentWindow().events.removeEventListener(type, fn, opts),
  dispatchEvent: ev => currentWindow().events.dispatchEvent(ev)
};
globalThis.document = new Proxy({}, {
  get(_, prop) {
    const d = currentWindow().document;
    const v = d[prop];
    return typeof v === "function" ? v.bind(d) : v;
  },
  has: (_, prop) => prop in currentWindow().document
});
/** Where a tap on the status chip sent the page (sync.js calls location.assign). */
export const navigations = [];
globalThis.location = { assign: url => navigations.push({ window: windowOnStack(), url: String(url) }) };

// ---------- who a window is to the server ----------
let serverPort = 0;
// Where a phone's requests come in: a door that shows the server the socket a
// phone's request has (apps/server/test/http/phone-door.mjs). A connection
// from this computer is never taken for a phone, so a phone() window cannot
// use the server's own port.
let phonePort = 0;
/** The port the stand-ins talk to (set by startServer). */
export function useServer(port, phone = 0) { serverPort = port; phonePort = phone; }
// The pass the running server gave this computer's browser (startServer).
let currentPass = null;

/**
 * The browser on the computer Job Hound runs on, let in by Job Hound: a
 * loopback Host and the pass's cookie; openWindow puts the pass's page token
 * in the window's storage. With { pass: false }, a browser on this computer
 * that Job Hound never let in (another account's, say): it is locked.
 */
export const computer = ({ pass = true } = {}) => ({
  kind: "computer",
  cookies: new Map(pass && currentPass ? [[currentPass.name, currentPass.value]] : []),
  page: pass && currentPass ? currentPass.page : "",
  port: null, host: p => `127.0.0.1:${p}`
});
/** A phone: its requests come over the network (the phone door) and name another address, so it must pair. */
export const phone = () => ({ kind: "phone", cookies: new Map(), page: "", port: null, host: p => `phone-side.example:${p}` });

function portFor(identity) { return identity.port ?? (identity.kind === "phone" ? phonePort : serverPort); }

function keepCookies(identity, setCookie) {
  for (const line of [].concat(setCookie || [])) {
    const [pair, ...attrs] = String(line).split(";");
    const eq = pair.indexOf("=");
    if (eq < 1) continue;
    const name = pair.slice(0, eq).trim(), value = pair.slice(eq + 1).trim();
    const gone = !value || attrs.some(a => /^\s*max-age\s*=\s*0\s*$/i.test(a));
    if (gone) identity.cookies.delete(name); else identity.cookies.set(name, value);
  }
}
const cookieHeader = identity => [...identity.cookies].map(([k, v]) => `${k}=${v}`).join("; ");

/**
 * Open a window: its own storage, page and identity, and its own copy of every
 * app module (win.load("sync.js")). Requests it makes are logged in
 * win.requests ({ method, path, body, status, reply }); every address its live
 * feed connected to, in order, in win.feeds. A computer window that was let in
 * finds the pass's page token in its storage, as the open page left it.
 */
export function openWindow(name, { as = computer(), storage = new MemStorage(), permissive = false } = {}) {
  if (!/^[\w-]+$/.test(name)) throw new Error(`a window name is letters and digits: ${name}`);
  if (as?.page) keepToken(storage, as.page);
  const win = {
    name, identity: as, storage, document: makeDocument({ permissive }), requests: [], inflight: 0,
    hold: null, feedPaused: false, buffered: [], sources: new Set(), feeds: [],
    events: new EventTarget(), storageHeld: false, storageBuffered: [],
    /** Keep this window's "storage" events (another tab's writes) until releaseStorageEvents(). */
    holdStorageEvents() { win.storageHeld = true; },
    releaseStorageEvents() { win.storageHeld = false; for (const fn of win.storageBuffered.splice(0)) fn(); },
    /** Wait until none of this window's requests is on its way. */
    idle: (what = `window ${name} to settle`) => until(() => win.inflight === 0, what),
    load: file => import(new URL(`${file}?window=${name}`, WEB_JS).href),
    /** Hold this window's next request that matches, until release() is called. → { reached, release } */
    holdNext(match) {
      let release;
      const gate = new Promise(r => { release = r; });
      win.hold = { match, gate, reached: false, release: () => { win.hold = null; release(); } };
      return win.hold;
    },
    /** A request of the test's own, sent as this window (its Host, its cookies, and the
     *  page token its storage holds, as the app sends it) — what the pairing page does,
     *  say, which is not part of the app. → { status, json } */
    async call(method, path, json) {
      const body = json === undefined ? null : Buffer.from(JSON.stringify(json));
      const token = win.storage.getItem(PAGE_KEY);
      const headers = { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { "x-job-hound-page": token } : {}) };
      const res = await send(win, method, path, body, { headers });
      let parsed = null;
      try { parsed = await res.json(); } catch { /* not JSON */ }
      return { status: res.status, json: parsed };
    },
    /** Stop handing this window feed events (they are kept), or hand over what was kept. */
    pauseFeed() { win.feedPaused = true; },
    resumeFeed() { win.feedPaused = false; const kept = win.buffered.splice(0); for (const fn of kept) fn(); }
  };
  windows.set(name, win);
  return win;
}

/**
 * A window with the app's data layer running, as app.js starts it: state
 * loaded, sync started, connected (the feed said hello, the first full pull is
 * done, the chip says "✓ Saved"). → { name, win, chip, st, sync, kv, api }
 */
export async function appWindow(name, opts = {}) {
  const win = openWindow(name, opts);
  const chip = win.document.add("syncchip");
  const st = await win.load("state.js");
  st.loadState();
  const [sync, kv, api] = await Promise.all(["sync.js", "kv.js", "api.js"].map(f => win.load(f)));
  await sync.initSync();
  await until(() => chip.dataset.kind === "synced" && win.requests.some(r => r.path === "/api/settings"), `${name} to connect`);
  await win.idle();
  return { name, win, chip, st, sync, kv, api };
}

/** The last request a window made that matches. */
export const lastRequest = (win, method, path) => win.requests.filter(r => r.method === method && (typeof path === "string" ? r.path === path : path.test(r.path))).at(-1);

// ---------- fetch ----------
async function bodyBytes(body) {
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (typeof Blob !== "undefined" && body instanceof Blob) return Buffer.from(await body.arrayBuffer());
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  return Buffer.from(String(body), "utf8");
}

globalThis.fetch = async function fetch(input, init = {}) {
  const win = currentWindow();
  win.inflight++;
  try {
    const url = new URL(String(input?.url ?? input), "http://app.invalid");
    if (url.origin !== "http://app.invalid") throw new TypeError(`The app asked for another host (${url.origin}); a test window only reaches Job Hound.`);
    const method = String(init.method || "GET").toUpperCase();
    const path = url.pathname + url.search;
    const bytes = await bodyBytes(init.body);
    let logged = null;
    if (typeof init.body === "string") { try { logged = JSON.parse(init.body); } catch { logged = init.body; } }
    else if (bytes) logged = `<${bytes.length} bytes>`;
    const entry = { method, path, body: logged, status: 0, reply: null };
    win.requests.push(entry);
    if (win.hold && win.hold.match(entry)) {
      const h = win.hold;
      h.reached = true;
      await h.gate;
    }
    const res = await send(win, method, path, bytes, init);
    entry.status = res.status;
    if (/json/i.test(res.headers.get("content-type") || "")) { try { entry.reply = await res.clone().json(); } catch { /* not JSON after all */ } }
    return res;
  } finally {
    win.inflight--;
  }
};

async function send(win, method, path, bytes, init) {
  const identity = win.identity || computer();
  const port = portFor(identity);
  const host = identity.host(port);
  const headers = {};
  const given = init.headers instanceof Headers ? Object.fromEntries(init.headers) : (init.headers || {});
  for (const [k, v] of Object.entries(given)) headers[k.toLowerCase()] = String(v);
  headers.host = host;
  headers.accept ||= "*/*";
  headers["sec-fetch-site"] = "same-origin";
  if (method !== "GET" && method !== "HEAD") headers.origin = `http://${host}`;
  if (identity.cookies.size) headers.cookie = cookieHeader(identity);
  if (bytes) headers["content-length"] = String(bytes.length);
  const signal = init.signal;
  if (signal?.aborted) throw new DOMException("This operation was aborted", "AbortError");
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers, agent: false }, res => {
      keepCookies(identity, res.headers["set-cookie"]);
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("error", err => reject(new TypeError("fetch failed", { cause: err })));
      res.on("end", () => {
        const h = new Headers();
        for (const [k, v] of Object.entries(res.headers)) if (k !== "set-cookie") h.set(k, Array.isArray(v) ? v.join(", ") : String(v));
        const status = res.statusCode;
        const noBody = status === 204 || status === 304 || method === "HEAD";
        resolve(new Response(noBody ? null : Buffer.concat(chunks), { status, headers: h }));
      });
    });
    req.on("error", err => reject(new TypeError("fetch failed", { cause: err })));
    signal?.addEventListener?.("abort", () => { req.destroy(); reject(new DOMException("This operation was aborted", "AbortError")); }, { once: true });
    req.end(bytes || undefined);
  });
}

// ---------- EventSource ----------
export class TestEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  constructor(url) {
    this.url = String(url);
    this.readyState = TestEventSource.CONNECTING;
    this.win = currentWindow();
    this.listeners = new Map();
    this.req = null;
    this.retry = null;
    this.win.sources.add(this);
    this.connect();
  }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
  removeEventListener(type, fn) { this.listeners.set(type, (this.listeners.get(type) || []).filter(f => f !== fn)); }
  dispatch(type, ev) {
    const deliver = () => { for (const fn of [...(this.listeners.get(type) || [])]) { try { fn({ type, ...ev }); } catch (err) { console.error(err); } } };
    // Data events wait while a test has paused this window's feed; the state
    // events (open, error) do not.
    if (this.win.feedPaused && type !== "open" && type !== "error") this.win.buffered.push(() => { if (this.readyState !== TestEventSource.CLOSED) deliver(); });
    else deliver();
  }
  // A dropped connection: the browser keeps CONNECTING and tries again itself.
  dropped() {
    if (this.readyState === TestEventSource.CLOSED) return;
    this.readyState = TestEventSource.CONNECTING;
    this.dispatch("error", {});
    if (this.readyState === TestEventSource.CLOSED) return;
    this.retry = realSetTimeout(() => { this.retry = null; if (this.readyState !== TestEventSource.CLOSED) this.connect(); }, 50);
    this.retry.unref?.();
  }
  connect() {
    const identity = this.win.identity || computer();
    const port = portFor(identity);
    const headers = { host: identity.host(port), accept: "text/event-stream", "sec-fetch-site": "same-origin" };
    if (identity.cookies.size) headers.cookie = cookieHeader(identity);
    let ended = false;
    // The whole address, query included: the page token rides there.
    const u = new URL(this.url, "http://app.invalid");
    this.win.feeds.push(u.pathname + u.search);
    const req = http.request({ host: "127.0.0.1", port, method: "GET", path: u.pathname + u.search, headers, agent: false }, res => {
      if (res.statusCode !== 200) {
        // Not a stream: a browser gives up on this EventSource for good.
        res.resume();
        this.readyState = TestEventSource.CLOSED;
        this.dispatch("error", {});
        return;
      }
      this.readyState = TestEventSource.OPEN;
      this.dispatch("open", {});
      let buffered = "";
      res.setEncoding("utf8");
      res.on("data", chunk => {
        buffered += chunk;
        let end;
        while ((end = buffered.indexOf("\n\n")) >= 0) {
          const frame = buffered.slice(0, end);
          buffered = buffered.slice(end + 2);
          if (!frame || frame.startsWith(":")) continue;
          let type = "message", data = [], id = "";
          for (const line of frame.split("\n")) {
            if (line.startsWith("event: ")) type = line.slice(7);
            else if (line.startsWith("data: ")) data.push(line.slice(6));
            else if (line.startsWith("id: ")) id = line.slice(4);
          }
          if (this.readyState === TestEventSource.CLOSED) return;
          this.dispatch(type, { data: data.join("\n"), lastEventId: id });
        }
      });
      const gone = () => { if (!ended) { ended = true; this.dropped(); } };
      res.on("end", gone);
      res.on("close", gone);
      res.on("error", gone);
    });
    req.on("error", () => { if (!ended) { ended = true; this.dropped(); } });
    req.end();
    this.req = req;
  }
  close() {
    this.readyState = TestEventSource.CLOSED;
    if (this.retry) { realClearTimeout(this.retry); this.retry = null; }
    try { this.req?.destroy(); } catch { /* gone */ }
    this.win.sources.delete(this);
  }
}
globalThis.EventSource = TestEventSource;

// ---------- the server ----------
/** A port nothing listens on (for "Job Hound can't be reached"). */
export async function deadPort() {
  const s = net.createServer();
  await new Promise(r => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise(r => s.close(r));
  return port;
}

/** Each pipeline as Job Hound runs it, held at the start while a test closes its gate. */
export function gatedPipelines() {
  const gates = new Map();       // kind → { promise, open }
  const started = [];            // { id, kind, options } in the order they started
  const waitOrAbort = (p, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error("cancelled")); return; }
    signal?.addEventListener?.("abort", () => reject(new Error("cancelled")), { once: true });
    p.then(resolve, reject);
  });
  const pipelines = Object.fromEntries(Object.entries(PIPELINES).map(([kind, run]) => [kind, async (task, ctx) => {
    started.push({ id: task.id, kind, options: JSON.parse(JSON.stringify(task.options || {})) });
    const gate = gates.get(kind);
    if (gate) await waitOrAbort(gate.promise, task.signal);
    return run(task, ctx);
  }]));
  return {
    pipelines, started,
    /** Hold every task of this kind at its start until open() is called. */
    close(kind) {
      let open;
      const promise = new Promise(r => { open = r; });
      gates.set(kind, { promise, open: () => { gates.delete(kind); open(); } });
      return gates.get(kind);
    },
    open(kind) { gates.get(kind)?.open(); }
  };
}

/**
 * Let a browser in as Job Hound does: a ticket made from the run file, redeemed
 * over HTTP at the real /open route. → { name, value, cookie, page }: the
 * pass's cookie (its name and value, and both as a Cookie header) and the page
 * token the open page hands the browser to keep.
 */
async function redeemTicket(port, files) {
  const ticket = files.openTicket(60_000);
  const res = await request(port, "GET", `/open/${ticket}`, { headers: { accept: "text/html", host: `127.0.0.1:${port}` } });
  const set = String([].concat(res.headers["set-cookie"] || [])[0] || "");
  const pair = set.split(";")[0];
  const eq = pair.indexOf("=");
  const page = /<main[^>]* data-page="([^"]+)"/.exec(res.text)?.[1] || "";
  if (res.status !== 200 || eq < 1 || !page) throw new Error(`Job Hound's /open answered ${res.status} without a pass: ${res.text.slice(0, 200)}`);
  return { name: pair.slice(0, eq), value: pair.slice(eq + 1), cookie: pair, page };
}

/**
 * The real server, started on 127.0.0.1 and a free port, on a temp folder,
 * with the real clock (the app stamps with real time; a test clock would make
 * the server treat those stamps as far in the future).
 * As index.mjs does, the app gets the run file's proof, ticket mac and run id,
 * and run.json is written once it listens; then one ticket is redeemed at the
 * real /open route, and its pass is what every computer window carries.
 * Phone access is real (http/remote.mjs) but sees no network adapters, so
 * switching it on opens no listener: it says Tailscale isn't running.
 */
export async function startServer({ runtime = fakeRuntime(), fetch = stubFetch(), pipelines, scheduler = false, env = {}, ...rest } = {}) {
  const root = tempDir("jh-closer-");
  const logged = [];
  const log = line => logged.push(String(line));
  let remoteReal = null;
  const remote = {
    apply: () => (remoteReal ? remoteReal.apply() : Promise.resolve()),
    status: () => (remoteReal ? remoteReal.status() : { enabled: false, bind: "tailscale", listening: [], message: "" }),
    addresses: () => (remoteReal ? remoteReal.addresses() : []),
    reachable: () => (remoteReal ? remoteReal.reachable() : []),
    close: () => remoteReal?.close()
  };
  const files = createRunFile(root);
  const app = await createApp({
    dataDir: root, port: 0, env, runtime, fetch, scheduler, now: () => new Date(), stopGraceMs: 2000, log, remote,
    proof: files.prove, openMac: files.openMac, runId: files.runId(),
    ...(pipelines ? { pipelines } : {}), ...rest
  });
  remoteReal = createRemote({ store: app.ctx.store, handler: app.handler, port: () => app.ctx.internal.port, networkInterfaces: () => ({}), recheckMs: 0, log });
  const { port } = await app.start();
  await files.write(port);
  const door = await phoneDoor(app.handler);
  useServer(port, door.port);
  const pass = await redeemTicket(port, files);
  currentPass = pass;
  keepToken(MAIN.storage, pass.page);
  // The test's own requests come from a program on this computer: the program
  // header, made per request from this data folder's key and run.json.
  const asProgram = (init = {}) => ({ key: root, ...init });
  const s = {
    app, ctx: app.ctx, port, root, logged, runtime, files, pass,
    request: (method, path, init) => request(port, method, path, asProgram(init)),
    get: path => request(port, "GET", path, asProgram()),
    put: (path, json) => request(port, "PUT", path, asProgram({ json })),
    post: (path, json) => request(port, "POST", path, asProgram({ json })),
    async task(id) { return (await request(port, "GET", `/api/tasks/${encodeURIComponent(id)}`, asProgram())).json?.task; },
    taskUntil(id, check, what) { return until(async () => { const t = await s.task(id); return t && check(t) ? t : null; }, what || `task ${id}`); },
    /** Open Job Hound again in this window, through a new ticket: a new cookie, and a new
     *  page token kept by the open page's rule. → the new pass */
    async letIn(win) {
      const next = await redeemTicket(port, files);
      win.identity ||= computer();
      win.identity.cookies.set(next.name, next.value);
      const old = win.storage.getItem(PAGE_KEY);
      keepToken(win.storage, next.page);
      const now = win.storage.getItem(PAGE_KEY);
      if (now !== old) announce(win, PAGE_KEY, old, now);
      return next;
    },
    async stop() { await app.stop(); files.remove(); await door.close(); },
    async cleanup() {
      for (const w of windows.values()) for (const es of [...w.sources]) es.close();
      appTimers.clear();
      await app.stop();
      files.remove();
      await door.close();
      if (currentPass === pass) currentPass = null;
      removeDir(root);
    }
  };
  return s;
}

/** Forget every window (between tests). */
export function closeWindows() {
  for (const w of windows.values()) for (const es of [...w.sources]) es.close();
  windows.clear();
}
