// Shared setup for the HTTP tests: a real store (in-memory database), real
// documents and task folders in a temp directory, a real task engine, and the
// real request handler on a loopback port the system picks.
//
// Everything another part owns is a fake made here: who is asking (auth), the
// AI runtime and the model picker. Nothing leaves this computer, no browser
// is started and no model is called.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { openDb, closeDb } from "../../src/core/db.mjs";
import { createStore } from "../../src/core/store.mjs";
import { createDocuments } from "../../src/core/documents.mjs";
import { createEvents } from "../../src/core/events.mjs";
import { resolvePaths, ensurePaths } from "../../src/core/paths.mjs";
import { createEngine } from "../../src/tasks/engine.mjs";
import { createProviderSetup } from "../../src/domain/provider-setup.mjs";
import { createInternal } from "../../src/http/routes/internal.mjs";
import { createHandler } from "../../src/http/server.mjs";

export const T0 = "2026-12-08T10:00:00.000Z";

export const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "jh-"));

/**
 * A stand-in for http/auth.mjs, and the only one: the real app always builds
 * the real auth on its key (app.mjs). A test says who it is with the `x-who`
 * header:
 *   (none) / "trusted"  the computer: a caller on this computer with the key's proof
 *   "locked"            a caller on this computer without it (another account, say)
 *   "cookie-only"       a caller on this computer with a pass's cookie but not its page token
 *   "paired"            a phone that has been paired
 *   "stranger"          a device that has not
 *   "elsewhere"         a request sent by another website (origin check fails)
 */
export function fakeAuth({ isPublic } = {}) {
  const open = new Set(["GET /pair", "POST /api/pair/claim", "GET /api/health"]);
  const seen = [];
  const LOCAL = new Set(["trusted", "locked", "cookie-only"]);
  return {
    seen,
    classify(req) {
      const who = req.headers["x-who"] || "trusted";
      seen.push(who);
      return {
        local: LOCAL.has(who),
        trusted: who === "trusted",
        pageOk: who === "trusted" || who === "cookie-only",
        device: who === "paired" ? { id: "dev-1", name: "Test phone" } : null,
        originOk: who !== "elsewhere"
      };
    },
    isPublic: isPublic || ((method, pathname) => open.has(`${method} ${pathname}`))
  };
}

/**
 * A stand-in for the AI runtime: a fixed list of made-up providers, and a
 * registry that remembers what it was told.
 */
export function fakeRuntime(providers = defaultProviders()) {
  const configs = new Map();
  const configured = [];
  const catalogCalls = [];
  const registry = {
    listDriverIds: () => providers.map(p => p.id),
    getConfig: id => ({ ...(configs.get(id) || {}) }),
    configure(id, patch) {
      configs.set(id, { ...(configs.get(id) || {}), ...patch });
      configured.push({ id, patch: { ...patch } });
      return registry;
    }
  };
  return {
    registry, configured, catalogCalls,
    async catalog(opts = {}) {
      catalogCalls.push(opts);
      const list = providers.map(p => ({ ...p, enabled: registry.getConfig(p.id).enabled !== false, models: p.models.map(m => ({ ...m })) }));
      return { providers: list, models: list.flatMap(p => p.models), fetchedAt: T0 };
    }
  };
}

export function defaultProviders() {
  return [
    {
      id: "alpha", displayName: "Alpha", status: "ready", authenticated: true, installed: true, binaryPath: "",
      models: [
        { id: "alpha-large", provider: "alpha", displayName: "Alpha Large", efforts: ["low", "medium", "high"], defaultEffort: "medium", isDefault: true },
        { id: "alpha-small", provider: "alpha", displayName: "Alpha Small", efforts: ["low", "medium"], defaultEffort: "low", isDefault: false }
      ]
    },
    {
      id: "beta", displayName: "Beta", status: "ready", authenticated: true, installed: true, binaryPath: "",
      models: [{ id: "beta-one", provider: "beta", displayName: "Beta One", efforts: [], defaultEffort: "", isDefault: true }]
    }
  ];
}

/** One request with full control of the headers, on a connection of its own. */
export function request(port, method, pathname, { headers = {}, body, json } = {}) {
  return new Promise((resolve, reject) => {
    const send = json !== undefined ? Buffer.from(JSON.stringify(json)) : body;
    const all = { ...headers };
    if (json !== undefined && !("content-type" in all)) all["content-type"] = "application/json";
    if (send !== undefined && !("content-length" in all)) all["content-length"] = Buffer.byteLength(send);
    const req = http.request({ host: "127.0.0.1", port, method, path: pathname, headers: all, agent: false }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("error", reject);
      res.on("end", () => {
        const buffer = Buffer.concat(chunks);
        const text = buffer.toString("utf8");
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, buffer, text, json: parsed });
      });
    });
    req.on("error", reject);
    req.end(send);
  });
}

/**
 * Open the live feed and collect its events.
 * → { events: [{ id, event, data }], next(type), close() }
 */
export function openFeed(port, { headers = {}, pathname = "/api/events" } = {}) {
  return new Promise((resolve, reject) => {
    const events = [];
    const waiters = [];
    const req = http.request({ host: "127.0.0.1", port, method: "GET", path: pathname, headers, agent: false }, res => {
      let buffered = "";
      res.setEncoding("utf8");
      res.on("data", chunk => {
        buffered += chunk;
        let end;
        while ((end = buffered.indexOf("\n\n")) >= 0) {
          const frame = buffered.slice(0, end);
          buffered = buffered.slice(end + 2);
          const ev = { id: null, event: "message", data: "" };
          for (const line of frame.split("\n")) {
            if (line.startsWith("id: ")) ev.id = line.slice(4);
            else if (line.startsWith("event: ")) ev.event = line.slice(7);
            else if (line.startsWith("data: ")) ev.data += line.slice(6);
          }
          if (frame.startsWith(":")) continue;        // a heartbeat comment
          try { ev.data = JSON.parse(ev.data); } catch { /* left as text */ }
          events.push(ev);
          for (const w of [...waiters]) {
            if (w.type === ev.event) { waiters.splice(waiters.indexOf(w), 1); w.resolve(ev); }
          }
        }
      });
      res.on("error", () => {});
      resolve({
        status: res.statusCode, headers: res.headers, events,
        /** The next event of this type that has not been handed out yet. */
        next(type) {
          const already = events.find(e => e.event === type && !e.taken);
          if (already) { already.taken = true; return Promise.resolve(already); }
          return new Promise(res2 => waiters.push({ type, resolve: ev => { ev.taken = true; res2(ev); } }));
        },
        close() { req.destroy(); }
      });
    });
    req.on("error", reject);
    req.end();
  });
}

/** Wait (in event-loop turns, not wall time) until `check()` is truthy. */
export async function until(check, what = "condition") {
  for (let i = 0; i < 2000; i++) {
    if (await check()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/**
 * Build a ctx like app.mjs does and serve it on a loopback port.
 * @param {object} [opts]  auth, runtime, llm, pipelines, importLegacy, remoteRoutes, webRoot, limits, extra (merged into ctx)
 */
export async function boot(opts = {}) {
  const root = tempDir();
  const paths = ensurePaths(resolvePaths(root, { env: {} }));
  const db = openDb(":memory:");
  const clock = { ms: Date.parse(T0) };
  const now = () => new Date(clock.ms);
  const logged = [];
  const log = line => logged.push(String(line));
  const store = createStore(db, { now, log });
  const documents = createDocuments(paths.documents, { now });
  const events = createEvents({ log });
  const engine = createEngine({ store, documents, paths, now, log, limits: opts.limits });
  const internal = createInternal();
  const runtime = opts.runtime || fakeRuntime();
  const auth = opts.auth || fakeAuth();
  const providerSetup = createProviderSetup({ runtime, events, now });
  const ctx = {
    paths, store, documents, events, engine, runtime, providerSetup, log, now, internal,
    llm: opts.llm || { describe: () => ({ primary: null, stages: {} }) },
    fetch: async () => { throw new Error("the network is not available in tests"); },
    pipelines: opts.pipelines || {},
    importLegacy: opts.importLegacy,
    auth, remote: null, version: "9.9.9",
    ...opts.extra
  };
  engine.setContext(ctx);

  const handler = createHandler(ctx, { auth, remoteRoutes: opts.remoteRoutes, webRoot: opts.webRoot });
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen({ host: "127.0.0.1", port: 0 }, resolve));
  const port = server.address().port;
  internal.port = port;

  let closed = false;
  return {
    root, paths, db, store, documents, events, engine, internal, runtime, auth, ctx, clock, logged, handler, server, port,
    request: (method, pathname, init) => request(port, method, pathname, init),
    feed: init => openFeed(port, init),
    // Listeners and streams first, then the engine's pending saves, then the
    // database — and only then the folder: Windows will not delete open files.
    async close() {
      if (closed) return;
      closed = true;
      for (const task of engine.list()) task.cancel();
      await providerSetup.close();
      events.close();
      await new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
      await new Promise(resolve => setImmediate(resolve));
      engine.flush();
      closeDb(db);
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  };
}
