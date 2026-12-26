// Shared by the integration tests: the REAL app on a temp data folder, spoken
// to over real HTTP. Everything is the real part — store, documents, engine,
// auth, phone access, pipelines, the model picker (llm.mjs) — except:
//   * the AI runtime: a stand-in with AgentRuntime's surface (structured,
//     runAgent, catalog, registry) that answers from a script and records
//     every call it was asked;
//   * the network: ctx.fetch is a stub that serves made-up posting pages and
//     job boards;
//   * the clock: a clock the test owns, so nothing depends on today's date.
//     The key's checks never read it: tickets, passes and program headers are
//     made and checked on the computer's own clock, as in the real thing.
// No model is called, no browser is started, nothing leaves this computer.
//
// WHO IS ASKING. The app trusts a caller on this computer only when it proves
// it holds the data folder's key. A test acts as the computer by sending the
// program header, made per request from the data folder's local-key.json and
// run.json (request(..., { key: <data folder> })); boot()'s h.* do that by
// default. A test about trust passes key: false, and h.pass() lets a test act
// as a browser Job Hound opened. A phone comes in through h.phonePort, a door
// that shows the app the socket a phone's request has (../http/phone-door.mjs):
// a connection from this computer is never taken for a phone.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createApp } from "../../src/app.mjs";
import { writeZip } from "../../src/domain/zip.mjs";
import { createRunFile } from "../../src/core/runfile.mjs";
import { keyHeaderFor, LOCAL_HEADER } from "../../src/core/local-key.mjs";
import { phoneDoor } from "../http/phone-door.mjs";

export const T0 = "2026-12-08T10:00:00.000Z";
// The made-up Tailscale address a phone asks for (h.phone).
export const PHONE_TAILNET = "100.101.102.103";
export const TODAY = "2026-12-08";

export const FAKE_PW = fileURLToPath(new URL("../../../../packages/browser-gate-mcp/test/fake-playwright-mcp.mjs", import.meta.url));
export const GATE_SERVER = fileURLToPath(new URL("../../../../packages/browser-gate-mcp/src/server.mjs", import.meta.url));
export const HITL_SERVER = fileURLToPath(new URL("../../src/mcp/hitl-server.mjs", import.meta.url));

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** A fresh folder outside the repo; real path so Windows short names never confuse a path check. */
export function tempDir(prefix = "jh-int-") {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/** Delete a folder; Windows may still be letting go of a file a child process had open. */
export function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

/**
 * Wait until `check()` is truthy. The limit is a safety net for a broken
 * test, not a timing the test relies on.
 */
export async function until(check, what = "condition", limitMs = 15000) {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

// ── The clock ───────────────────────────────────────────────────────────────
export function testClock(start = T0) {
  let ms = Date.parse(start);
  return {
    now: () => new Date(ms),
    advance(by) { ms += by; },
    set(iso) { ms = Date.parse(iso); }
  };
}

// ── The AI runtime ──────────────────────────────────────────────────────────
export const PROVIDERS = () => [
  {
    id: "alpha", displayName: "Alpha", status: "ready", authenticated: true, installed: true, binaryPath: "C:\\Tools\\alpha\\alpha.exe",
    models: [
      { id: "alpha-large", provider: "alpha", displayName: "Alpha Large", efforts: ["low", "medium", "high"], defaultEffort: "medium", isDefault: true },
      { id: "alpha-small", provider: "alpha", displayName: "Alpha Small", efforts: ["low"], defaultEffort: "low", isDefault: false }
    ]
  },
  {
    id: "beta", displayName: "Beta", status: "ready", authenticated: true, installed: true, binaryPath: "",
    models: [{ id: "beta-one", provider: "beta", displayName: "Beta One", efforts: [], defaultEffort: "", isDefault: true }]
  }
];

/**
 * A stand-in for AgentRuntime. `answer(call)` gives the data of a structured
 * call (throw to fail it); `agent(args, call)` plays the agent of a runAgent
 * call. Both can be replaced by a test at any time. Every call is recorded
 * in `calls` with what it was asked, including the selection.
 */
export function fakeRuntime({ providers = PROVIDERS(), answer, agent } = {}) {
  const configs = new Map();
  const calls = [];
  const registry = {
    listDriverIds: () => providers.map(p => p.id),
    getConfig: id => ({ ...(configs.get(id) || {}) }),
    configure(id, patch) { configs.set(id, { ...(configs.get(id) || {}), ...patch }); return registry; }
  };
  const runtime = {
    registry, calls,
    answer: answer || (call => { throw new Error(`No scripted answer for this model call (${String(call.system).slice(0, 60)}…).`); }),
    agent: agent || (async () => { throw new Error("No scripted agent for this run."); }),
    structuredCalls: () => calls.filter(c => c.method === "structured"),
    async catalog() {
      const list = providers.map(p => ({ ...p, enabled: registry.getConfig(p.id).enabled !== false, models: p.models.map(m => ({ ...m })) }));
      return { providers: list, models: list.flatMap(p => p.models), fetchedAt: T0 };
    },
    async structured(args) {
      const call = { method: "structured", ...args, selection: { ...(args.selection || {}) } };
      calls.push(call);
      args.signal?.throwIfAborted();
      // A hop through the event loop, as a real provider would take.
      await new Promise(resolve => setImmediate(resolve));
      const data = await runtime.answer(call);
      args.signal?.throwIfAborted();
      return {
        data, rawText: JSON.stringify(data), provider: call.selection.provider || "alpha",
        model: call.selection.model || "alpha-large", effort: call.selection.effort || "", costUsd: 0, usage: null, attempts: 1
      };
    },
    async runAgent(args) {
      const call = { method: "runAgent", ...args, selection: { ...(args.selection || {}) } };
      calls.push(call);
      return runtime.agent(args, call);
    }
  };
  return runtime;
}

// ── The network ─────────────────────────────────────────────────────────────
/** A real fetch Response; `url` is what the request ended at, as fetch reports it. */
export function respond(status, body, { type = "text/html; charset=utf-8", url = "" } = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const r = new Response(status === 204 ? null : text, { status, headers: { "content-type": typeof body === "string" ? type : "application/json" } });
  Object.defineProperty(r, "url", { value: url });
  return r;
}

/** A stubbed fetch: routes are tried in order, each (url, init) → a Response or undefined; nothing matched → 404. */
export function stubFetch(...routes) {
  const calls = [];
  const f = async (input, init = {}) => {
    const url = String(input?.url ?? input);
    init?.signal?.throwIfAborted?.();
    calls.push({ url, method: init?.method || "GET" });
    for (const route of f.routes) {
      const r = await route(url, init);
      if (r) return r;
    }
    return respond(404, "not found", { type: "text/plain", url });
  };
  f.routes = routes.flat();
  f.calls = calls;
  f.add = (...more) => { f.routes.push(...more.flat()); };
  return f;
}

/** A posting page long enough for posting.mjs to read as text. */
export const postingPage = (title = "Process Engineer", extra = "") => `<html><body><main><h1>${title}</h1>
<p>Beta Foods makes cold-pressed juices and teas. We are hiring a ${title} for our filling line in Richmond, VA.</p>
<ul><li>Own filler recipes and CIP cycles across several lines.</li>
<li>Run designed experiments (DOE) and statistical process control (SPC).</li>
<li>Work with technicians, quality and maintenance teams every day.</li></ul>
<p>Requirements: a degree in food science or chemical engineering and three or more years in pasteurization or aseptic filling.
Experience with Python or JMP for data analysis is a plus. This is an onsite role with rotating coverage of the line.</p>
<p>Pay: $120,000 - $145,000 per year.</p>${extra}</main></body></html>`;

/** Serve one page at one exact address. */
export const page = (url, html, status = 200) => u => (u === url ? respond(status, html, { url }) : undefined);

// ── Greenhouse boards (the search) ──────────────────────────────────────────
export const ghLink = (token, id) => `https://job-boards.greenhouse.io/${token}/jobs/${id}`;

/** A Greenhouse board and its single-job API; a req the board does not list answers 404. */
export function ghBoard(token, jobs) {
  const base = `https://boards-api.greenhouse.io/v1/boards/${token}/jobs`;
  return url => {
    if (url === `${base}?content=true`) {
      return respond(200, { jobs: jobs.map(j => ({
        id: j.id, title: j.title, absolute_url: `${ghLink(token, j.id)}?gh_jid=${j.id}`,
        location: { name: j.location ?? "Richmond, VA" }, content: j.content ?? "", updated_at: "2026-12-01T00:00:00Z"
      })) }, { url });
    }
    if (url.startsWith(`${base}/`)) {
      const id = url.slice(base.length + 1).split("?")[0];
      const job = jobs.find(j => String(j.id) === id);
      return job
        ? respond(200, { id: job.id, title: job.title, location: { name: job.location ?? "Richmond, VA" }, content: job.content ?? "" }, { url })
        : respond(404, { status: 404, error: "Job not found" }, { url });
    }
    return undefined;
  };
}

// ── A real .docx ────────────────────────────────────────────────────────────
const STAMP = { time: 10 << 11, date: ((2026 - 1980) << 9) | (12 << 5) | 8 };
const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const para = (text, bold = false) => `<w:p><w:r>${bold ? "<w:rPr><w:b/></w:rPr>" : ""}<w:t xml:space="preserve">${esc(text)}</w:t></w:r></w:p>`;

/** A one-page resume as Word writes it: paragraph ids from parseDocx are R0, R1, … in this order. */
export const RESUME_LINES = [
  ["Alex Q. Sample", true],                                                       // R0
  ["Process Engineer · Pasteurization", false],                                       // R1
  ["SUMMARY", true],                                                              // R2
  ["Process engineer with five years of pasteurization and filling line work.", false], // R3
  ["EXPERIENCE", true],                                                           // R4
  ["Process Engineer — Acme Foods", true],                                          // R5
  ["Cut CIP cycle time by 25% across five lines.", false],               // R6
  ["Ran a 12-run DOE on pasteurizer time and temperature.", false]                      // R7
];

export function resumeDocx(lines = RESUME_LINES) {
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${lines.map(([t, b]) => para(t, b)).join("")}<w:sectPr/></w:body></w:document>`;
  return writeZip([
    { name: "[Content_Types].xml", data: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>' },
    { name: "_rels/.rels", data: '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>' },
    { name: "word/document.xml", data: xml }
  ].map(e => ({ ...e, ...STAMP })));
}

// ── HTTP ────────────────────────────────────────────────────────────────────
/**
 * The headers to send, with the program header added when `key` names a data
 * folder (and the caller did not set one itself). Made at the moment of the
 * call, on the computer's own clock, from that folder's key and run.json.
 */
function withKey(port, headers, key) {
  if (typeof key !== "string" || !key) return { ...headers };
  if (Object.keys(headers).some(name => name.toLowerCase() === LOCAL_HEADER.toLowerCase())) return { ...headers };
  return { ...headers, ...keyHeaderFor(key, port) };
}

/**
 * One request on a connection of its own. `host` is the address dialled;
 * headers.host overrides the Host header. `key`: a data folder, to call as
 * the computer itself (the program header); left out, the caller proves nothing.
 */
export function request(port, method, pathname, { headers = {}, json, body, host = "127.0.0.1", key } = {}) {
  return new Promise((resolve, reject) => {
    const send = json !== undefined ? Buffer.from(JSON.stringify(json)) : body;
    const all = withKey(port, headers, key);
    if (json !== undefined && !("content-type" in all)) all["content-type"] = "application/json";
    if (send !== undefined && !("content-length" in all)) all["content-length"] = Buffer.byteLength(send);
    const req = http.request({ host, port, method, path: pathname, headers: all, agent: false }, res => {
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
 * Open the live feed and collect its events: { events, next(type, where?), close() }.
 * `key` as for request(); `pathname` to send a page token as the `page` value.
 */
export function openFeed(port, { headers = {}, key, pathname = "/api/events" } = {}) {
  return new Promise((resolve, reject) => {
    const events = [];
    const waiters = [];
    let ended = false;
    const offer = ev => {
      for (const w of [...waiters]) {
        if (w.type === ev.event && w.where(ev.data)) { waiters.splice(waiters.indexOf(w), 1); ev.taken = true; w.resolve(ev); return; }
      }
    };
    const req = http.request({ host: "127.0.0.1", port, method: "GET", path: pathname, headers: withKey(port, headers, key), agent: false }, res => {
      let buffered = "";
      res.setEncoding("utf8");
      res.on("data", chunk => {
        buffered += chunk;
        let end;
        while ((end = buffered.indexOf("\n\n")) >= 0) {
          const frame = buffered.slice(0, end);
          buffered = buffered.slice(end + 2);
          if (frame.startsWith(":")) continue;          // a heartbeat
          const ev = { id: null, event: "message", data: "" };
          for (const line of frame.split("\n")) {
            if (line.startsWith("id: ")) ev.id = line.slice(4);
            else if (line.startsWith("event: ")) ev.event = line.slice(7);
            else if (line.startsWith("data: ")) ev.data += line.slice(6);
          }
          try { ev.data = JSON.parse(ev.data); } catch { /* left as text */ }
          events.push(ev);
          offer(ev);
        }
      });
      res.on("error", () => {});
      res.on("close", () => { ended = true; });
      resolve({
        status: res.statusCode, headers: res.headers, events,
        get ended() { return ended; },
        /** The next event of this type (matching `where`) not handed out yet. */
        next(type, where = () => true) {
          const already = events.find(e => e.event === type && !e.taken && where(e.data));
          if (already) { already.taken = true; return Promise.resolve(already); }
          return new Promise(res2 => waiters.push({ type, where, resolve: res2 }));
        },
        close() { req.destroy(); }
      });
    });
    req.on("error", reject);
    req.end();
  });
}

// ── The app ─────────────────────────────────────────────────────────────────
/**
 * Boot the real app on port 0. Options go to createApp; the defaults are the
 * ones every test wants: a temp folder, the fake runtime, a stub fetch, the
 * test's clock, no scheduler, a short stop grace, and the log collected.
 *
 * As index.mjs does, the app gets a run file's proof, ticket mac and run id,
 * and run.json is written once it listens (removed by stop() and cleanup()),
 * so that the program header and tickets work as they do for real. With
 * start: false, h.start() starts it and writes run.json.
 */
export async function boot({ dataDir, runtime = fakeRuntime(), fetch = stubFetch(), clock = testClock(), scheduler = false, env = {}, start = true, ...rest } = {}) {
  const root = dataDir || tempDir();
  const logged = [];
  const files = createRunFile(root);
  const app = await createApp({
    dataDir: root, port: 0, env, runtime, fetch, scheduler, now: clock.now, stopGraceMs: 2000,
    log: line => logged.push(String(line)),
    proof: files.prove, openMac: files.openMac, runId: files.runId(),
    ...rest
  });
  let port = 0;
  let door = null;
  // Every h.* call is the computer itself unless init.key says otherwise.
  const asComputer = (init = {}) => ({ key: root, ...init });
  const h = {
    app, ctx: app.ctx, root, logged, runtime, fetch, clock, files,
    get port() { return port; },
    /** Where a phone's requests come in (see WHO IS ASKING). */
    get phonePort() { return door?.port ?? 0; },
    async start() {
      port = (await app.start()).port;
      await files.write(port);
      door ||= await phoneDoor(app.handler);
      return port;
    },
    request: (method, pathname, init) => request(port, method, pathname, asComputer(init)),
    /** A request from a phone on the network, asking for this computer's Tailscale address. Proves nothing but what it carries. */
    phone: (method, pathname, init = {}) => request(door.port, method, pathname, {
      ...init, key: false, headers: { host: `${PHONE_TAILNET}:${port}`, ...(init.headers || {}) }
    }),
    get: (pathname, init) => request(port, "GET", pathname, asComputer(init)),
    post: (pathname, json, init) => request(port, "POST", pathname, asComputer({ ...init, json })),
    put: (pathname, json, init) => request(port, "PUT", pathname, asComputer({ ...init, json })),
    feed: init => openFeed(port, asComputer(init)),
    /** The program header for this server, made now: { "X-Job-Hound-Local": value }. */
    keyHeader: () => keyHeaderFor(root, port),
    /** A ticket for /open/<ticket>, good for `lifeMs` (at most ten minutes and five seconds). */
    ticket: (lifeMs = 60_000) => files.openTicket(lifeMs),
    /**
     * Let a browser in, as Job Hound does: a ticket redeemed over HTTP.
     * → { cookie, page, headers } where cookie is a ready Cookie header value,
     * page the page token, and headers both, ready to send.
     */
    async pass() {
      const res = await request(port, "GET", `/open/${files.openTicket(60_000)}`, { headers: { accept: "text/html", host: `127.0.0.1:${port}` } });
      const set = res.headers["set-cookie"]?.[0];
      const page = /<main[^>]* data-page="([^"]+)"/.exec(res.text)?.[1];
      if (res.status !== 200 || !set || !page) throw new Error(`/open answered ${res.status} without a pass: ${res.text.slice(0, 200)}`);
      const cookie = set.split(";")[0];
      return { cookie, page, headers: { cookie, "x-job-hound-page": page } };
    },
    /** Start a task over HTTP → its id. */
    async startTask(body) {
      const r = await request(port, "POST", "/api/tasks", { json: body, key: root });
      if (r.status !== 202) throw new Error(`POST /api/tasks answered ${r.status}: ${r.text}`);
      return r.json.task.id;
    },
    async task(id) { return (await request(port, "GET", `/api/tasks/${id}`, { key: root })).json?.task; },
    /** Poll GET /api/tasks/:id until `check(task)`. */
    async taskUntil(id, check, what) {
      return until(async () => { const t = await h.task(id); return t && check(t) ? t : null; }, what || `task ${id}`);
    },
    waitingFor: (id, type) => h.taskUntil(id, t => (t.state === "waiting" && t.waiting?.type === type) || ["done", "failed", "cancelled"].includes(t.state), `${type} on ${id}`)
      .then(t => { if (t.state !== "waiting") throw new Error(`expected task ${id} to ask "${type}", but it is ${t.state}: ${t.error}`); return t; }),
    finished: id => h.taskUntil(id, t => ["done", "failed", "cancelled"].includes(t.state), `task ${id} to end`),
    answer: (id, input) => request(port, "POST", `/api/tasks/${id}/input`, { json: input, key: root }),
    async stop() { await app.stop(); files.remove(); await door?.close(); door = null; },
    async cleanup() { await app.stop(); files.remove(); await door?.close(); door = null; if (!dataDir) removeDir(root); }
  };
  if (start) await h.start();
  return h;
}

// ── MCP over stdio ──────────────────────────────────────────────────────────
/** Environment for a helper program: this process's, minus anything Job Hound or the gate would read. */
export function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(JOB_HOUND_|BROWSER_GATE_|PLAYWRIGHT_MCP_)/i.test(key)) delete env[key];
  return { ...env, ...extra };
}

/**
 * Start a stdio MCP server the way an agent's runtime does — from the
 * { command, args, env } entry it was given — and speak MCP to it.
 */
export function startMcp({ command, args = [], env = {} }, { extraEnv = {} } = {}) {
  const child = spawn(command, args, { env: cleanEnv({ ...env, ...extraEnv }), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const waiting = new Map();
  let out = "", err = "", nextId = 1;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    out += chunk;
    for (let nl; (nl = out.indexOf("\n")) >= 0;) {
      const line = out.slice(0, nl).replace(/\r$/, "");
      out = out.slice(nl + 1);
      if (!line) continue;
      let msg = null;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg?.id !== undefined && msg.method === undefined && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => { err += chunk; });
  child.stdin.on("error", () => {});
  const exited = new Promise(resolve => child.on("exit", (code, signal) => resolve({ code, signal })));
  const send = msg => { try { child.stdin.write(JSON.stringify(msg) + "\n"); } catch { /* gone */ } };
  const request = (method, params) => {
    const id = nextId++;
    const answer = new Promise((resolve, reject) => {
      waiting.set(id, resolve);
      exited.then(() => reject(new Error(`the program ended before answering ${method}; stderr: ${err.slice(-800)}`)));
    });
    answer.catch(() => {});
    send({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    return answer;
  };
  return {
    child, exited, request,
    stderr: () => err,
    async init() {
      const hello = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "integration-agent", version: "0" } });
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      return hello;
    },
    /** tools/call → { text, isError, refused } */
    async call(name, args = {}) {
      const msg = await request("tools/call", { name, arguments: args });
      const text = (msg.result?.content || []).filter(p => p.type === "text").map(p => p.text).join("\n");
      const isError = msg.result?.isError === true || !!msg.error;
      return { text: msg.error ? `RPC ERROR ${JSON.stringify(msg.error)}` : text, isError, refused: isError && /^REFUSED/.test(text) };
    },
    async close() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try { child.stdin.end(); } catch { /* gone */ }
      const gone = await Promise.race([exited, sleep(5000).then(() => null)]);
      if (!gone) { child.kill(); await exited; }
    },
    kill() { if (child.exitCode === null && child.signalCode === null) child.kill(); }
  };
}

/** What the fake browser process wrote to its side-channel log. */
export function readLog(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
}
