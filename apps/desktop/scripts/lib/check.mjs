// `stage.mjs --check`: prove a stage runs on its own.
//
// The stage is copied to a new temporary folder and run from there with the
// working folder somewhere else, no NODE_PATH or NODE_OPTIONS, the repo's
// folders taken off PATH, a temporary data folder and a free port. Nothing in
// any folder above the copy may be a node_modules folder, so nothing can be
// found outside it. Then:
//
//   1. GET /api/health answers, and the server uses the temporary data folder
//      (asked with the header made from that folder's key and run.json: the
//      server names its data folder only to a caller that proves it is this
//      account's own program)
//   2. GET / serves the stage's apps/web/index.html
//   3. every file in the service worker's precache list (apps/web/sw.js SHELL) is served as it is on disk
//      (the published app's files are open to every caller on this computer,
//      and a script's fetch is not a page load, so 2 and 3 need no header)
//   4. the Claude agent SDK imports from the copy (its program may be left out)
//   5. both MCP helpers the apply step starts answer an MCP "initialize":
//      the commands come from the copy's own buildMcpServers
//      (apps/server/src/pipelines/apply.mjs), run by the copy's Node
//
// Afterwards everything started is stopped and the copy is removed.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// The header's format lives in the server's own module, so the scripts and
// the server can never disagree about it.
import { keyHeaderFor } from "../../../server/src/core/local-key.mjs";
import { readRunFile } from "../../../server/src/core/runfile.mjs";

const sleep = ms => new Promise(r => setTimeout(r, ms));
const samePath = (a, b) => {
  const n = p => path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
};
const isInside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/** A port nothing listens on right now (never 8787). */
export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => (port === 8787 ? freePort().then(resolve, reject) : resolve(port)));
    });
  });
}

/** Folders above `dir` that hold a node_modules folder: Node would look there. */
export function nodeModulesAbove(dir) {
  const found = [];
  let d = path.dirname(path.resolve(dir));
  for (;;) {
    if (fs.existsSync(path.join(d, "node_modules"))) found.push(d);
    const parent = path.dirname(d);
    if (parent === d) return found;
    d = parent;
  }
}

/**
 * The environment the copy runs with: the user's, minus whatever could make
 * Node find or load something outside the copy (NODE_PATH, NODE_OPTIONS, the
 * repo's folders on PATH), minus Job Hound's and npm's own settings.
 */
export function cleanEnv(env, repo) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    const u = k.toUpperCase();
    if (u === "NODE_PATH" || u === "NODE_OPTIONS" || u.startsWith("JOB_HOUND_") || u.startsWith("NPM_") || u === "INIT_CWD") continue;
    out[k] = v;
  }
  const pathKey = Object.keys(out).find(k => k.toUpperCase() === "PATH");
  if (pathKey && repo) {
    out[pathKey] = String(out[pathKey]).split(path.delimiter).filter(p => p && !isInside(path.resolve(p), repo)).join(path.delimiter);
  }
  return out;
}

/**
 * Whether <data>/run.json names `port` within `ms`. A server writes it just
 * after it starts listening, so its first answers can come before it.
 */
export async function runFileNames(data, port, ms = 5000) {
  const t0 = Date.now();
  for (;;) {
    if (readRunFile(data)?.port === port) return true;
    if (Date.now() - t0 >= ms) return false;
    await sleep(100);
  }
}

/**
 * The header that tells the Job Hound on `port` this request comes from this
 * account's own program: made from <data>/local-key.json and the run.json of
 * the server running on that folder, good for two minutes, on that port,
 * against that run only. {} when either file is not there or run.json names
 * another port (a server still starting, a stand-in, another data folder's
 * server): the request then goes without it and gets what any caller gets.
 */
export function programHeader(data, port) {
  try { return keyHeaderFor(data, port); } catch { return {}; }
}

/** End a process and everything it started. */
function endTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  else { try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } } }
}

const exited = (child, ms) => new Promise(resolve => {
  if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
  const t = setTimeout(() => resolve(false), ms);
  child.once("exit", () => { clearTimeout(t); resolve(true); });
});

/** Start a program; its output is kept (the last 200 lines) for the report. */
function start(command, args, { cwd, env }) {
  const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
  child.lines = [];
  const keep = d => { for (const l of String(d).split(/\r?\n/)) if (l) child.lines.push(l); if (child.lines.length > 200) child.lines.splice(0, child.lines.length - 200); };
  child.stderr.on("data", keep);
  child.on("error", err => child.lines.push(`could not start: ${err.message}`));
  child.stdin.on("error", () => {});
  return child;
}

async function get(url, { timeoutMs = 10000, headers = {} } = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  return { status: res.status, type: res.headers.get("content-type") || "", body: Buffer.from(await res.arrayBuffer()) };
}

/** The files the service worker precaches, from the SHELL list in sw.js. */
export function precacheList(swSource) {
  const m = /const\s+SHELL\s*=\s*\[([\s\S]*?)\]/.exec(swSource);
  if (!m) throw new Error("apps/web/sw.js has no SHELL list.");
  return [...m[1].matchAll(/["'`]([^"'`]+)["'`]/g)].map(x => x[1]);
}

/** Speak MCP to a helper: initialize, then tools/list. → { serverInfo, tools, ms } or throws. */
function mcpProbe(child, { timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    let buf = "";
    let serverInfo = null;
    const timer = setTimeout(() => reject(new Error(`no answer to "initialize" within ${timeoutMs / 1000} s`)), timeoutMs);
    const done = (fn, v) => { clearTimeout(timer); child.stdout.removeAllListeners("data"); fn(v); };
    child.on("exit", code => done(reject, new Error(`it exited (code ${code}) before answering`)));
    child.stdout.on("data", d => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { return done(reject, new Error(`it wrote something that is not MCP on stdout: ${line.slice(0, 120)}`)); }
        if (msg.id === 1) {
          if (msg.error || !msg.result?.serverInfo) return done(reject, new Error(`"initialize" failed: ${JSON.stringify(msg.error || msg.result).slice(0, 200)}`));
          serverInfo = msg.result.serverInfo;
          const ms = Date.now() - t0;
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
          serverInfo.ms = ms;
        } else if (msg.id === 2) {
          return done(resolve, { serverInfo, tools: (msg.result?.tools || []).map(t => t.name), ms: serverInfo.ms });
        }
      }
    });
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "job-hound-stage-check", version: "1" } }
    }) + "\n");
  });
}

/**
 * Run the check.
 *
 * @param {string} stage            the stage folder
 * @param {object} o
 * @param {string} o.repo           the repo root: taken off PATH, and the copy must not be inside it
 * @param {(line: string) => void} [o.log]
 * @param {number} [o.startTimeoutMs]
 * @returns {Promise<{ok: boolean, results: {ok: boolean, what: string}[]}>}
 */
export async function checkStage(stage, { repo, log = () => {}, startTimeoutMs = 30000 } = {}) {
  const results = [];
  const record = (ok, what) => { results.push({ ok, what }); log(`  ${ok ? "pass" : "FAIL"}  ${what}`); };
  const info = what => log(`        ${what}`);
  const children = [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jh-stage-check-"));
  const copy = path.join(tmp, "stage");
  const cwd = path.join(tmp, "cwd");
  const data = path.join(tmp, "data");
  const taskDir = path.join(tmp, "task");
  let server = null;

  try {
    for (const d of [cwd, data, taskDir]) fs.mkdirSync(d, { recursive: true });

    // Nothing above the copy may lend it a package.
    const above = nodeModulesAbove(copy);
    if (repo && isInside(copy, repo)) throw new Error("The temporary folder is inside the repo, so the repo's packages would be in reach.");
    if (above.length) throw new Error(`A node_modules folder sits above the temporary folder (in ${above.join(", ")}), so packages could be found outside the copy. Point TEMP somewhere else.`);

    const t0 = Date.now();
    fs.cpSync(stage, copy, { recursive: true });
    info(`copied the stage to a temporary folder in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    const copyReal = fs.realpathSync(copy);
    const inCopy = p => isInside(path.resolve(p), copy) || isInside(path.resolve(p), copyReal);

    const node = path.join(copy, process.platform === "win32" ? "node.exe" : "node");
    if (!fs.existsSync(node)) throw new Error("The stage has no Node binary.");
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const env = { ...cleanEnv(process.env, repo), JOB_HOUND_PORT: String(port), JOB_HOUND_DATA_DIR: data, JOB_HOUND_EXIT_WITH_PARENT: "1" };

    // 1. The server.
    const started = Date.now();
    server = start(node, [path.join(copy, "apps", "server", "src", "index.mjs")], { cwd, env });
    children.push(server);
    server.stdout.on("data", d => { for (const l of String(d).split(/\r?\n/)) if (l) server.lines.push(l); });
    let health = null;
    while (Date.now() - started < startTimeoutMs && server.exitCode === null) {
      try {
        const r = await get(`${base}/api/health`, { timeoutMs: 2000 });
        if (r.status === 200) { health = JSON.parse(r.body.toString("utf8")); break; }
      } catch { /* not listening yet */ }
      await sleep(200);
    }
    if (!health) {
      record(false, `GET /api/health did not answer within ${startTimeoutMs / 1000} s${server.exitCode !== null ? ` (the server exited with code ${server.exitCode})` : ""}`);
      for (const l of server.lines.slice(-15)) info(`server: ${l}`);
      return { ok: false, results };
    }
    const who = [health.app && `app ${health.app}`, health.api !== undefined && `api ${health.api}`].filter(Boolean).join(", ");
    record(health.ok === true, `GET /api/health answered ${Date.now() - started} ms after the start${who ? ` (${who})` : ""}`);
    // Only this account's own program hears where the data is: ask with the
    // header made from the temporary folder's key and the server's run.json.
    let dataDir = null, why = "";
    try {
      if (!(await runFileNames(data, port, 5000))) throw new Error(`run.json in the temporary data folder did not name port ${port} within 5 s`);
      const r = await get(`${base}/api/health`, { headers: keyHeaderFor(data, port) });
      const full = JSON.parse(r.body.toString("utf8"));
      dataDir = typeof full.dataDir === "string" ? full.dataDir : null;
      if (!dataDir) why = full.locked ? "health with the header still answered as to a caller that is not let in" : `health with the header named no data folder (HTTP ${r.status})`;
    } catch (e) { why = e.message; }
    record(Boolean(dataDir) && samePath(dataDir, data), `the server keeps its data in the temporary data folder${why ? `: ${why}` : dataDir && !samePath(dataDir, data) ? ": it names another folder" : ""}`);

    // 2. The app.
    const web = path.join(copy, "apps", "web");
    const index = await get(`${base}/`);
    record(index.status === 200 && index.body.equals(fs.readFileSync(path.join(web, "index.html"))), `GET / serves apps/web/index.html (HTTP ${index.status})`);

    // 3. The service worker's precache list.
    const shell = precacheList(fs.readFileSync(path.join(web, "sw.js"), "utf8"));
    const missing = [];
    for (const entry of shell) {
      const url = new URL(entry, `${base}/`);
      let rel = decodeURIComponent(url.pathname).replace(/^\//, "");
      if (rel === "" || rel.endsWith("/")) rel += "index.html";
      const file = path.join(web, ...rel.split("/"));
      try {
        const r = await get(url.href);
        if (r.status !== 200 || !fs.existsSync(file) || !r.body.equals(fs.readFileSync(file))) missing.push(`${entry} (HTTP ${r.status})`);
      } catch (e) { missing.push(`${entry} (${e.message})`); }
    }
    record(missing.length === 0, `the service worker's ${shell.length} precached files are all served${missing.length ? `; not: ${missing.join(", ")}` : ""}`);

    // 4. The Claude agent SDK loads from the copy, with or without its own
    // program (the per-platform package is left out unless --with-claude):
    // the runtime imports it only when a Claude task runs, so the server's
    // start alone does not show it.
    const runtimePkg = path.join(copy, "node_modules", "@job-hound", "agent-runtime", "package.json");
    const sdkScript = `
      const { createRequire } = await import("node:module");
      const { pathToFileURL } = await import("node:url");
      const file = createRequire(${JSON.stringify(runtimePkg)}).resolve("@anthropic-ai/claude-agent-sdk");
      const sdk = await import(pathToFileURL(file).href);
      process.stdout.write(JSON.stringify({ file, query: typeof sdk.query }));`;
    const sdk = spawnSync(node, ["--input-type=module", "-e", sdkScript], { cwd, env, encoding: "utf8", windowsHide: true, timeout: 30000 });
    let loaded = null;
    try { loaded = JSON.parse(sdk.stdout); } catch { /* reported below */ }
    record(Boolean(loaded && loaded.query === "function" && inCopy(loaded.file)),
      loaded ? `the Claude agent SDK loads from the copy (query is a ${loaded.query})` : `the Claude agent SDK does not load from the copy: ${(sdk.stderr || sdk.error?.message || "no output").trim().split(/\r?\n/).slice(-2).join(" | ")}`);

    // 5. The MCP helpers, as the server would start them.
    const applyUrl = pathToFileURL(path.join(copy, "apps", "server", "src", "pipelines", "apply.mjs")).href;
    const script = `
      const { buildMcpServers } = await import(${JSON.stringify(applyUrl)});
      const servers = buildMcpServers({
        task: { id: "stage-check", dir: ${JSON.stringify(taskDir)} }, docs: [],
        paths: { browserProfile: ${JSON.stringify(path.join(tmp, "browser-profile"))} },
        internal: { port: ${port} }, token: "stage-check", reviewOn: true
      });
      process.stdout.write(JSON.stringify(servers));`;
    const listed = spawnSync(node, ["--input-type=module", "-e", script], { cwd, env, encoding: "utf8", windowsHide: true, timeout: 30000 });
    let helpers = [];
    try { const parsed = JSON.parse(listed.stdout); if (Array.isArray(parsed)) helpers = parsed; } catch { /* reported below */ }
    if (helpers.length === 0) {
      record(false, `the copy's buildMcpServers did not list the helpers: ${(listed.stderr || listed.error?.message || "no output").trim().split(/\r?\n/).slice(-3).join(" | ")}`);
    }
    for (const h of helpers) {
      const where = [h.command, ...(h.args || [])];
      if (!where.every(p => !path.isAbsolute(p) || inCopy(p))) {
        record(false, `MCP helper ${h.name} would start from outside the copy`);
        continue;
      }
      const child = start(h.command, h.args || [], { cwd, env: { ...env, ...(h.env || {}) } });
      children.push(child);
      try {
        const r = await mcpProbe(child);
        record(true, `MCP helper ${h.name} answered "initialize" in ${r.ms} ms (${r.serverInfo.name} ${r.serverInfo.version}, ${r.tools.length} tools)`);
      } catch (e) {
        record(false, `MCP helper ${h.name}: ${e.message}`);
        for (const l of child.lines.slice(-8)) info(`${h.name}: ${l}`);
      }
      child.stdin.end();
      if (!(await exited(child, 5000))) endTree(child);
    }

    return { ok: results.every(r => r.ok), results };
  } catch (e) {
    record(false, e.message);
    return { ok: false, results };
  } finally {
    // The server is asked to stop the way the desktop shell asks: its stdin closes.
    if (server && server.exitCode === null) {
      const t = Date.now();
      server.stdin.end();
      if (await exited(server, 8000)) info(`the server stopped ${Date.now() - t} ms after its stdin closed (exit code ${server.exitCode})`);
      else { endTree(server); await exited(server, 5000); info("the server did not stop when its stdin closed; it was ended"); }
    }
    for (const c of children) { endTree(c); await exited(c, 5000); }
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); }
    catch (e) { info(`could not remove the temporary folder: ${e.message}`); }
  }
}
