// createApp — builds the one local Job Hound server out of its parts.
//
// Everything hangs off a single `ctx` object made here: the data
// folder, the store, the documents, the live feed, the task engine, the AI
// runtime. No part reads the disk or the environment when it is imported, so
// a test can build an app on a temp folder with a fake runtime and nothing
// else on the machine is touched.
//
// The parts other modules own — the pipelines, the model picker, the
// scheduler, the importer, sign-in and phone access — are loaded with
// import() only when the caller did not hand one in. That keeps each layer's
// tests independent of the others, and means a missing optional part is found
// at start, with its name, not at import.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePaths, ensurePaths } from "./core/paths.mjs";
import { createLocalKey } from "./core/local-key.mjs";
import { createTicketBook } from "./core/runfile.mjs";
import { openDb, closeDb } from "./core/db.mjs";
import { createStore } from "./core/store.mjs";
import { createDocuments } from "./core/documents.mjs";
import { createEvents } from "./core/events.mjs";
import { createEngine } from "./tasks/engine.mjs";
import { createInternal } from "./http/routes/internal.mjs";
import { applyProviderConfig, followProviderConfig } from "./http/routes/providers.mjs";
import { createHandler } from "./http/server.mjs";
import { readWebBuild } from "./http/web-build.mjs";
import { guardFetch } from "./domain/net.mjs";
import { createProviderSetup } from "./domain/provider-setup.mjs";
import { createUsage } from "./domain/usage.mjs";

export const DEFAULT_PORT = 8787;

// How long an application may wait for the candidate's answer before the
// agent is told to carry on without it (JOB_HOUND_WAIT_HOURS overrides it).
export const DEFAULT_WAIT_HOURS = 3;

// Node gives a request five minutes to arrive in full, then cuts it off. A
// 40 MB resume upload from a phone on a weak signal can take longer than that,
// so the whole request gets half an hour. The headers still have to arrive
// within a minute: a caller that never finishes them is not an upload.
export const REQUEST_TIMEOUT_MS = 30 * 60 * 1000;
export const HEADERS_TIMEOUT_MS = 60 * 1000;

// Where this server's own helper programs reach it. Always the IPv4 loopback
// address by number: the helpers refuse any other host, and a name could
// resolve somewhere unexpected. start() makes sure something listens there.
const LOOPBACK = "127.0.0.1";

const ACTIVE = new Set(["queued", "running", "waiting"]);
const ENDED = new Set(["done", "failed", "cancelled"]);

const text = v => (typeof v === "string" ? v.trim() : "");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * JOB_HOUND_WAIT_HOURS (or nothing) → milliseconds. Anything that is not a
 * positive number of hours is reported and the default is used: a typo in a
 * variable must not make every question time out at once, or never.
 */
export function waitLimitMsFrom(value, log = () => {}) {
  const fallback = DEFAULT_WAIT_HOURS * 3600_000;
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const hours = Number(String(value).trim());
  if (!Number.isFinite(hours) || hours <= 0) {
    log(`JOB_HOUND_WAIT_HOURS is "${value}", which is not a number of hours above 0, so questions wait ${DEFAULT_WAIT_HOURS} hours.`);
    return fallback;
  }
  return Math.round(hours * 3600_000);
}

/** The HTTP server every Job Hound listener uses: the app's handler with the upload timeouts above. */
export function createHttpServer(handler) {
  return http.createServer({ requestTimeout: REQUEST_TIMEOUT_MS, headersTimeout: HEADERS_TIMEOUT_MS }, handler);
}

// ── Which pages a pipeline may fetch ─────────────────────────────────────────
// Posting links and job boards come from the user, from web pages and from a
// model. Fetched from here, http://127.0.0.1:8787/api/settings would be THIS
// server answering a trusted local caller (the user's own data, read back as
// "posting text" and sent on to the model), and http://192.168.1.1/ is the
// router. The domain's readers already refuse those (domain/net.mjs); the
// fetch every pipeline gets is wrapped in the same guard too, so a pipeline
// that one day calls ctx.fetch directly is held to the same rules. One rule
// set, not two that drift apart.

// The real network for them. An antivirus or an office network that inspects
// https shows its own certificate for every site, which the computer trusts and
// Node does not: without this no posting or job board would open there. Asked
// for with the first request, not at start: reading the computer's list takes
// some 40 ms.
function systemFetch() {
  const real = globalThis.fetch;
  return async (url, init) => {
    (await import("@job-hound/agent-runtime")).trustSystemCertificates();
    return real(url, init);
  };
}

// The helpers' base URL goes on ctx.internal under both names the apply
// pipeline may read. A property the internal routes already compute (a
// getter with no setter) is theirs and is left alone.
function setOn(target, key, value) {
  const own = Object.getOwnPropertyDescriptor(target, key);
  if (own && !own.writable && typeof own.set !== "function") return;
  target[key] = value;
}

// Whether a listener on this address also answers 127.0.0.1. "::" does on
// every system Job Hound runs on (Node opens it dual-stack).
const coversLoopback = address => address === LOOPBACK || address === "0.0.0.0" || address === "::";

/** A port number from an option, a flag or the environment → 0–65535, or a sentence saying what is wrong. */
export function portFrom(value, fallback = DEFAULT_PORT) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = typeof value === "number" ? value : /^\d+$/.test(String(value).trim()) ? Number(String(value).trim()) : NaN;
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(`"${value}" is not a port number. Use a whole number between 1 and 65535.`);
  }
  return n;
}

// Why the server could not start listening, in words the person starting it can act on.
function listenError(err, host, port) {
  let message;
  if (err?.code === "EADDRINUSE") {
    message = `Port ${port} is already in use, most likely by another copy of Job Hound. ` +
      "Close that one, or start this one on a different port with --port.";
  } else if (err?.code === "EACCES") {
    message = `This computer did not allow Job Hound to use port ${port}. Try a different port with --port (above 1024).`;
  } else {
    message = `Job Hound could not start listening on ${host}:${port} (${err?.code || err?.message || "unknown problem"}).`;
  }
  const out = new Error(message, { cause: err });
  out.code = err?.code;
  return out;
}

// The app that comes with this server: apps/web, beside apps/server. Found
// from this file rather than the folder Job Hound was started in, so
// `npm start` from anywhere (or a shortcut) opens the app with no flags.
export const BUNDLED_WEB_ROOT = fileURLToPath(new URL("../../web/", import.meta.url));

/**
 * Which folder the app is served from → a folder, or "" for none (then "/"
 * shows the status page). In order: the option, JOB_HOUND_WEB_ROOT, then the
 * bundled app when it has an index.html. `false` as the option means none at
 * all, whatever else is set (tests that are about the status page).
 */
export function webRootFrom(given, env = {}, bundled = BUNDLED_WEB_ROOT) {
  if (given === false) return "";
  const named = text(given) || text(env?.JOB_HOUND_WEB_ROOT);
  if (named) return named;
  try { if (fs.statSync(path.join(bundled, "index.html")).isFile()) return bundled; }
  catch { /* not there: no app to serve */ }
  return "";
}

function readVersion() {
  try { return String(JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version || ""); }
  catch { return ""; }
}

/**
 * @param {object} [opts]  every part is injectable; what is left out is built or loaded here
 * @param {string} [opts.dataDir]      default: JOB_HOUND_DATA_DIR, else the per-user data folder
 * @param {number} [opts.port]         default: JOB_HOUND_PORT, else 8787; 0 picks a free port (tests)
 * @param {string} [opts.host]         the address of the main listener; loopback unless a test says otherwise
 * @param {string | false} [opts.webRoot]  the folder the app is served from; default: JOB_HOUND_WEB_ROOT,
 *                                     else apps/web (BUNDLED_WEB_ROOT) when it has an index.html; false = none
 * @param {object} [opts.runtime]      the AI runtime (catalog, registry, structured, runAgent)
 * @param {object} [opts.llm]          pipelines/llm.mjs result
 * @param {object} [opts.pipelines]    { kind: (task, ctx) => result }
 * @param {object} [opts.auth]         a stand-in for http/auth.mjs, for tests only: without it (always,
 *                                     outside tests) the real auth is built on the data folder's key
 * @param {object | false} [opts.remote]          http/remote.mjs result; false = no phone access at all
 * @param {Function | false} [opts.remoteRoutes]  the built route function for pairing and phone access
 * @param {Function} [opts.importLegacy]          import/legacy.mjs importLegacy
 * @param {boolean | object | Function} [opts.scheduler]  false = none; an object with start()/stop(), or (ctx) => one
 * @param {() => Date} [opts.now]  @param {(line: string) => void} [opts.log]
 * @param {boolean} [opts.taskLines]   false: tasks' progress lines are not written to `log` (kept with the task)
 * @param {Function} [opts.fetch]      used as given (tests stub it); without it, the global fetch behind domain/net.mjs guardFetch()
 * @param {object} [opts.env]          read instead of process.env (tests)
 * @param {object} [opts.limits]       per-kind task limits, merged over the engine's own
 * @param {number} [opts.stopGraceMs]  how long stop() waits for cancelled tasks to wind down
 * @param {number} [opts.applyWaitLimitMs]  how long an application waits for an answer; default JOB_HOUND_WAIT_HOURS, else 3 hours
 * @param {(nonce: string) => string | null} [opts.proof]  the run file's proof (core/runfile.mjs), for GET /api/health?proof=;
 *                                     index.mjs hands it in; without it health answers carry no proof
 * @param {(expires: number, nonce: string) => string | null} [opts.openMac]  the run file's ticket mac; without it
 *                                     no /open ticket is ever good
 * @param {string} [opts.runId]        the run file's run id; without it no program header is accepted
 * @returns {Promise<{ ctx: object, handler: Function, start: () => Promise<{port: number}>, stop: () => Promise<void> }>}
 */
export async function createApp(opts = {}) {
  const env = opts.env || process.env;
  const host = text(opts.host) || LOOPBACK;
  const port = portFrom(opts.port ?? env.JOB_HOUND_PORT);
  const webRoot = webRootFrom(opts.webRoot, env);
  const now = typeof opts.now === "function" ? opts.now : () => new Date();
  const log = typeof opts.log === "function" ? opts.log : line => console.log(line);
  const stopGraceMs = Number.isFinite(opts.stopGraceMs) && opts.stopGraceMs >= 0 ? opts.stopGraceMs : 3000;
  const applyWaitLimitMs = Number.isFinite(opts.applyWaitLimitMs) && opts.applyWaitLimitMs > 0
    ? opts.applyWaitLimitMs : waitLimitMsFrom(env.JOB_HOUND_WAIT_HOURS, log);

  // A private data folder first, then its key, and only then the database: a
  // server that cannot read its key must open nothing, since it could not
  // tell the user's browser from another account's. The key is made with the
  // computer's own clock, never opts.now: tickets and headers are made by
  // other programs on that clock. A key among the options is never read.
  const paths = ensurePaths(resolvePaths(opts.dataDir, { env }), { log, env });
  const localKey = createLocalKey({ root: paths.root, log });
  const db = openDb(paths.db);

  let ctx, handler, scheduler = null;
  let server = null;
  let loopback = null;      // the extra 127.0.0.1 listener, when the main one is elsewhere
  let starting = null;     // the one start() in progress or done, shared by every caller
  let stopping = null;      // set the moment stop() is called; nothing new starts after that
  try {
    const store = createStore(db, { now, log });
    const documents = createDocuments(paths.documents, { now });
    const events = createEvents({ log });
    const engine = createEngine({ store, documents, paths, now, log, taskLines: opts.taskLines !== false, limits: opts.limits });
    const internal = createInternal();
    internal.port = port;       // the real one is filled in by start(); they differ only when port is 0
    // The helpers' address is only known once the listener is up (start()).
    setOn(internal, "url", "");
    setOn(internal, "baseUrl", "");

    // A new key file (the first start of this version, or the owner deleted
    // it, or it was damaged) lets every browser in again only through Job
    // Hound, so the phones are paired again too: before the key, any account
    // on this computer could pair a phone of its own.
    if (localKey.made !== "read") {
      const devices = store.listDevices();
      for (const d of devices) store.revokeDevice(d.id);
      if (devices.length) log(`${devices.length} paired device(s) must be paired again: Job Hound made a new key for this data folder.`);
    }

    // opts.auth is the one way round these checks, and only tests use it
    // (a guard test holds that): index.mjs never passes it.
    const auth = opts.auth || (await import("./http/auth.mjs")).createAuth({
      store, now, log, localKey, runId: typeof opts.runId === "string" ? opts.runId : null
    });
    // Nothing is started by creating the runtime: providers are only looked
    // for when something asks for the catalog or makes a call.
    const runtime = opts.runtime || new (await import("@job-hound/agent-runtime")).AgentRuntime();
    const fetch = typeof opts.fetch === "function" ? opts.fetch : guardFetch(systemFetch());
    // What the AI calls use, and how full the plans are (the Usage page).
    const usage = createUsage({
      db, paths, runtime, store, engine, fetch, now, log,
      inUse: () => { const d = llm.describe?.() || {}; return [d.primary, ...Object.values(d.stages || {})].map(s => s?.provider).filter(Boolean); }
    });
    const llm = opts.llm || (await import("./pipelines/llm.mjs")).createLlm({ runtime, store, onSpend: spend => usage.record(spend) });
    const pipelines = opts.pipelines || (await import("./pipelines/index.mjs")).PIPELINES;
    const importLegacy = opts.importLegacy || (await import("./import/legacy.mjs")).importLegacy;

    ctx = {
      paths, store, documents, events, engine, runtime, llm, usage, log, now,
      // Installing, updating and signing in to the AI programs.
      providerSetup: createProviderSetup({ runtime, events, now, scriptDir: path.join(paths.tmp, "setup") }),
      // A fetch handed in (a test's stub) is used as it is. The real one only
      // reaches public web sites (domain/net.mjs guardFetch).
      fetch,
      internal,
      // Also on ctx, because the routes need them: the task kinds
      // that can be started, the importer, who is asking, phone access, and
      // the version /api/health reports.
      pipelines, importLegacy, auth, remote: null, version: readVersion(),
      // Which build of the web app is in the web folder now (GET /api/health):
      // asked each time, since the files can be replaced while this runs.
      webBuild: () => readWebBuild(webRoot),
      // How long the apply agent's questions wait for the candidate.
      applyWaitLimitMs,
      // Proves which data folder this server uses (GET /api/health?proof=).
      // A function: the run file's secret itself is never on ctx.
      proof: typeof opts.proof === "function" ? opts.proof : null,
      // The data folder's key (core/local-key.mjs): gives a browser its pass
      // when it is let in through /open. It never shows the key itself.
      localKey,
      // Which /open tickets are good, and which were used (core/runfile.mjs).
      tickets: typeof opts.openMac === "function" ? createTicketBook({ mac: opts.openMac }) : null
    };

    // ── The live feed ──────────────────────────────────────────────────────
    // The store announces a row only after it is committed, so an open app
    // window or a phone is never told about a change that could still be undone.
    store.on("job", row => { events.publish("job", row); });
    store.on("setting", row => {
      events.publish("setting", row);
      // Which providers are on, and where their programs are, is a setting.
      // The runtime has to follow it however it was changed — the providers
      // route, an import, or a restore.
      if (row?.key === "providers") followProviderConfig(ctx, row.payload);
    });
    engine.on("task", summary => {
      events.publish("task", summary);
      // The helper programs' token for a task dies with the task, even if the
      // pipeline forgot to hand it back.
      if (ENDED.has(summary?.state)) internal.release(summary.id);
    });
    // A stored setting the runtime cannot take must never keep Job Hound from
    // starting: the user could then not reach the screen that fixes it.
    try { applyProviderConfig(runtime, store.getSetting("providers", {})); }
    catch (err) { log(`providers: the saved provider settings could not be applied: ${err?.message || err}`); }

    // Pipelines get ctx as their second argument; it has to be in place
    // before anything can start one.
    engine.setContext(ctx);
    const restored = engine.load();
    if (restored) log(`tasks: ${restored} earlier task${restored === 1 ? "" : "s"} restored`);

    // ── HTTP ───────────────────────────────────────────────────────────────
    // The phone-access routes read ctx.remote on each request, and the remote
    // listener needs the finished handler, so: routes, then handler, then remote.
    // With phone access switched off entirely (remote: false) there is no
    // ctx.remote for those routes to read, so they are left out too unless
    // the caller hands in its own.
    const remoteRoutes = typeof opts.remoteRoutes === "function" ? opts.remoteRoutes
      : opts.remoteRoutes === false || opts.remote === false ? null
        : (await import("./http/routes/remote.mjs")).routes(ctx);
    // closing: once stop() has begun, a new request is refused rather than
    // allowed to start work (a task, an upload) that the shutdown would cut
    // off half-way or that would write to a database about to close.
    handler = createHandler(ctx, { auth, remoteRoutes, webRoot, closing: () => stopping !== null });
    if (opts.remote !== false) {
      // Only an object is a phone-access part; `remote: true` means "the usual one".
      ctx.remote = opts.remote && typeof opts.remote === "object" ? opts.remote : (await import("./http/remote.mjs")).createRemote({
        store, handler, log,
        // A function, because with port 0 the number is only known once the main listener is up.
        port: () => internal.port,
        // Phones are where slow uploads come from: their listeners get the
        // same upload timeouts as the main one.
        createServer: createHttpServer
      });
    }

    if (opts.scheduler && typeof opts.scheduler === "object") scheduler = opts.scheduler;
    else if (typeof opts.scheduler === "function") scheduler = opts.scheduler(ctx);
    else if (opts.scheduler !== false) scheduler = (await import("./scheduler.mjs")).createScheduler(ctx);
    // GET /api/health reports what its last check found (status()).
    ctx.scheduler = scheduler || null;
  } catch (err) {
    // A half-built app must not keep the database file open (Windows would
    // then refuse to delete or replace it).
    closeDb(db);
    throw err;
  }

  // One listener on host:port → the server, or a listenError sentence.
  async function listenOn(where, at) {
    const s = createHttpServer(handler);
    await new Promise((resolve, reject) => {
      const failed = err => reject(listenError(err, where, at));
      s.once("error", failed);
      s.listen({ host: where, port: at }, () => { s.off("error", failed); resolve(); });
    });
    // Once it is up, a listener error is a line in the log, not a crash.
    s.on("error", err => log(`http: the listener reported a problem: ${err?.message || err}`));
    return s;
  }

  function closeServer(s) {
    return new Promise(resolve => {
      if (!s) return resolve();
      s.close(() => resolve());
      // Idle keep-alive connections, and a helper program still waiting on
      // an internal tool call, would otherwise keep close() from finishing.
      s.closeAllConnections?.();
    });
  }

  async function open() {
    const s = await listenOn(host, port);
    const bound = s.address();
    // The helper programs always call 127.0.0.1. When the main listener is
    // somewhere else ("::1", or a "localhost" that resolved there), a second
    // one on 127.0.0.1 and the same port answers them — and the browser on
    // this computer, which is judged there exactly as on the main one.
    if (!coversLoopback(bound.address)) {
      try { loopback = await listenOn(LOOPBACK, bound.port); }
      catch (err) { await closeServer(s); throw err; }
    }
    server = s;
    ctx.internal.port = bound.port;
    setOn(ctx.internal, "url", `http://${LOOPBACK}:${bound.port}`);
    setOn(ctx.internal, "baseUrl", `http://${LOOPBACK}:${bound.port}`);

    if (ctx.remote) {
      try { await ctx.remote.apply(); }
      catch (err) { log(`remote: access from phones and other computers could not be set up: ${err?.message || err}`); }
    }
    try { await scheduler?.start?.(); }
    catch (err) { log(`scheduler: could not start: ${err?.message || err}`); }
    return { port: ctx.internal.port };
  }

  /**
   * Open the loopback listener, then phone access and the scheduler. → { port }
   * Every call gets the same start: two at once must not open two listeners
   * (the first would be left running, unclosable). A start that failed (the
   * port was taken) may be tried again.
   */
  function start() {
    if (stopping) return Promise.reject(new Error("This Job Hound server has been stopped. Create a new one to start again."));
    if (!starting) starting = open().catch(err => { starting = null; throw err; });
    return starting;
  }

  /**
   * Shut down in the order that loses nothing: stop starting new work, stop
   * the work in flight and give it a moment to wind down, write what is still
   * unsaved (and announce it, while the app windows still listen), let the
   * app windows go, close the listeners, close the database. Each step runs
   * even if the one before it failed. Safe to call twice.
   */
  function stop() {
    if (stopping) return stopping;
    const step = async (what, fn) => {
      try { await fn(); }
      catch (err) { log(`stop: ${what} did not close cleanly: ${err?.message || err}`); }
    };
    stopping = (async () => {
      // A start still opening the listener finishes first, so that what it
      // opens (the listener, phone access, the scheduler) is closed below
      // instead of coming up after the shutdown and never closing.
      try { await starting; } catch { /* it failed: nothing of it to close */ }

      await step("the scheduler", () => scheduler?.stop?.());

      // An installer or a sign-in must not outlive Job Hound. Stopped now and
      // waited for below, so that its few seconds and the tasks' run together.
      const setups = step("the AI programs' setup", () => ctx.providerSetup.close());

      // A pipeline left running would keep a browser or an AI program alive
      // and then write to a closed database. Each is told why and cancelled,
      // and given a moment to wind down. One that does not make it is stored
      // as running, and the next start reports it as interrupted. Looked for
      // again on every round: a request already under way when stop() began
      // can still start a task.
      await step("the running tasks", async () => {
        const active = () => ctx.engine.list().filter(t => ACTIVE.has(t.state));
        const deadline = Date.now() + stopGraceMs;
        do {
          for (const task of active()) {
            if (task.signal?.aborted) continue;
            // The application gate is shut at once, before the browser agent
            // has wound down: nothing is submitted after the user's "stop".
            try { ctx.internal.setApproved(task.id, false); } catch { /* not a task the helpers know */ }
            task.log("Job Hound is closing, so this was stopped. Start it again from the app.");
            task.cancel();
          }
          if (!active().length) break;
          await sleep(20);
        } while (Date.now() < deadline);
      });
      await setups;

      // Every task's last state is written now, and the events still waiting
      // for their window are sent — while the app windows are still there to
      // hear that their tasks were stopped.
      await step("the task engine", () => ctx.engine.flush());
      // Open event streams never end by themselves and would hold the listeners open.
      await step("the live feed", () => ctx.events.close());
      await step("the listeners for phones and other computers", () => ctx.remote?.close?.());
      await step("the listener", async () => {
        const open = [server, loopback];
        server = loopback = null;
        await Promise.all(open.map(closeServer));
      });
      // A pipeline that ignored the cancel may have written a line while the
      // listeners closed; this is its last chance to be saved.
      await step("the task engine", () => ctx.engine.flush());
      await step("the usage readings", () => ctx.usage.close());
      await step("the database", () => closeDb(db));
    })();
    return stopping;
  }

  return { ctx, handler, start, stop };
}
