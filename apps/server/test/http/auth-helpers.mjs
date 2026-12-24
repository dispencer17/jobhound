// Shared setup for the auth and remote tests: a real store on an in-memory
// database, a real key file in a temp folder, a clock the test moves by hand,
// and request objects shaped like the ones node:http hands to a handler. No
// network beyond 127.0.0.1.
//
// The key's checks read the computer's own clock (core/local-key.mjs), not
// the test's: a pass or header made here is made with the real time.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { openDb, closeDb } from "../../src/core/db.mjs";
import { createStore } from "../../src/core/store.mjs";
import { createLocalKey, readKeyFile, headerValueFor } from "../../src/core/local-key.mjs";
import { runIdFor } from "../../src/core/runfile.mjs";
import { createAuth } from "../../src/http/auth.mjs";

export const T0 = "2026-12-08T10:00:00.000Z";
export const TAILNET = "100.101.102.103";
// The running server's run secret and id, as run.json would give them.
export const RUN_SECRET = "5f0e1d2c3b4a59687766554433221100ffeeddccbbaa99887766554433221100";
export const RUN = runIdFor(RUN_SECRET);

/**
 * A real auth on a real key. `pass(port)` → { cookie, page }: a Cookie
 * header value and a page token, made now, as a browser holds them after
 * GET /open/<ticket>. `header(port, run)` → a program header's value made now.
 */
export function setup({ runId = RUN } = {}) {
  const db = openDb(":memory:");
  const clock = { ms: Date.parse(T0) };
  const now = () => new Date(clock.ms);
  const logged = [];
  const log = line => logged.push(String(line));
  const store = createStore(db, { now, log });
  const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), "jh-auth-"));
  const localKey = createLocalKey({ root: keyDir, log });
  const keyBytes = readKeyFile(keyDir);
  const auth = createAuth({ store, now, log, localKey, runId });
  const pass = (port = 8787) => {
    const p = localKey.passFor(port);
    return { cookie: p.setCookie.split(";")[0], page: p.page };
  };
  const header = (port = 8787, run = runId ?? RUN) => headerValueFor(keyBytes, port, Math.floor(Date.now() / 1000), run);
  return {
    db, store, auth, clock, now, logged, log, localKey, keyBytes, keyDir, runId, pass, header,
    close: () => { closeDb(db); fs.rmSync(keyDir, { recursive: true, force: true }); }
  };
}

/**
 * A request as classify() and claimPairing() see it. `host: null` leaves the
 * Host header out. `localPort` is the port it arrived on.
 */
export function fakeReq({ socket = "127.0.0.1", host = "localhost:8787", localPort = 8787, method = "GET", url = "/", cookie, origin, proto, headers = {} } = {}) {
  const all = { ...headers };
  if (host !== null) all.host = host;
  if (cookie !== undefined) all.cookie = cookie;
  if (origin !== undefined) all.origin = origin;
  if (proto !== undefined) all["x-forwarded-proto"] = proto;
  // As node:http gives them: every header as a list of the values sent.
  const distinct = {};
  for (const [name, value] of Object.entries(all)) distinct[name.toLowerCase()] = [].concat(value).map(String);
  return { method, url, socket: { remoteAddress: socket, localPort }, headers: all, headersDistinct: distinct };
}

/** A phone as the server sees it: not this machine, asking for the tailnet address. */
export const phoneReq = (extra = {}) => fakeReq({ socket: "100.90.80.70", host: `${TAILNET}:8787`, ...extra });

/** A six-digit code that is certainly not `code`. */
export const wrongCodeFor = code => String((Number(code) + 1) % 1_000_000).padStart(6, "0");

/** Pair one device the normal way. → { device, token, cookie } where cookie is a ready Cookie header value. */
export function pairDevice(h, name = "Test phone", req = phoneReq()) {
  const { code } = h.auth.startPairing();
  const claim = h.auth.claimPairing(code, name, req);
  if (!claim.ok) throw new Error(`pairing failed in test setup: ${claim.error}`);
  const token = /^jh_session=([0-9a-f]{64});/.exec(claim.setCookie)[1];
  return { device: claim.device, token, cookie: `jh_session=${token}`, setCookie: claim.setCookie };
}

/** A port on 127.0.0.1 that was free a moment ago. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.once("error", reject);
    s.listen({ host: "127.0.0.1", port: 0 }, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/**
 * One HTTP request to 127.0.0.1 with no connection reuse, so nothing is left
 * open to keep a server (or the test process) alive.
 * → { status, headers, text, json }
 */
export function call(port, method, path, { host, cookie, origin, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const all = { ...headers };
    if (host) all.Host = host;
    if (cookie) all.Cookie = cookie;
    if (origin) all.Origin = origin;
    if (payload) { all["Content-Type"] ??= "application/json"; all["Content-Length"] = payload.length; }
    const req = http.request({ host: "127.0.0.1", port, method, path, headers: all, agent: false }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON (the pairing page) */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    req.end(payload || undefined);
  });
}

/** Wait, in short real-time steps, until `check()` is truthy. For things that finish on the network's schedule. */
export async function until(check, what = "condition", ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

export const closeServer = server => new Promise(resolve => {
  server.close(() => resolve());
  server.closeAllConnections?.();
});
