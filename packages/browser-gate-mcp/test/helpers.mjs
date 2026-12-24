// Shared test helpers: a temp task folder, a raw NDJSON client for the proxy
// (raw on purpose: the tests must be able to send broken input, pick their
// own request ids and see every line the proxy writes), and a stand-in for
// the local server's approval route.
import { after } from "node:test";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const SERVER = fileURLToPath(new URL("../src/server.mjs", import.meta.url));
export const FAKE_PW = fileURLToPath(new URL("./fake-playwright-mcp.mjs", import.meta.url));

export const sleep = ms => new Promise(r => setTimeout(r, ms));

/** A fresh folder outside the repo; realpath so Windows short names don't confuse path checks. */
export function tempDir(prefix = "jh-gate-") {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** A task folder holding one approved document. */
export function makeTask() {
  const dir = tempDir("jh-gate-task-");
  const resume = join(dir, "Resume.docx");
  writeFileSync(resume, "ORIGINAL APPROVED RESUME CONTENT");
  return { dir, resume, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// The folders the fake upstream's logs go in. A test may still read a log
// after it closes the proxy, so they are removed when the test file ends.
const logFolders = [];
after(() => {
  for (const dir of logFolders.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

/** What the fake upstream wrote to its side-channel log. */
export function readLog(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
}

/**
 * Start src/server.mjs against the fake upstream.
 * Returns a raw client: req() resolves with the whole JSON-RPC message.
 */
export function startProxy({ task, env = {}, pwArgs = [], cli = FAKE_PW } = {}) {
  const logDir = tempDir("jh-gate-log-");
  logFolders.push(logDir);
  const logFile = join(logDir, "upstream.log");
  const clean = { ...process.env };
  for (const k of Object.keys(clean)) if (k.startsWith("BROWSER_GATE_")) delete clean[k];
  const proc = spawn(process.execPath, [SERVER], {
    cwd: task.dir,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...clean,
      BROWSER_GATE_TASK_DIR: task.dir,
      BROWSER_GATE_ALLOWED_DOCS: JSON.stringify([task.resume]),
      BROWSER_GATE_PLAYWRIGHT_CLI: cli,
      BROWSER_GATE_PLAYWRIGHT_ARGS: JSON.stringify(pwArgs),
      FAKE_PW_LOG: logFile,
      ...env
    }
  });
  const pending = new Map();
  const lines = [];      // every parsed line the proxy wrote
  const rawLines = [];
  let stderr = "";
  let buf = "";
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", d => { stderr += d; });
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", chunk => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      rawLines.push(line);
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      lines.push(msg);
      if (msg.method === undefined && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    }
  });
  const exited = new Promise(res => proc.once("exit", (code, signal) => res({ code, signal })));
  let nextId = 100;
  const raw = text => proc.stdin.write(text + "\n");
  const sendMsg = obj => raw(JSON.stringify(obj));
  const req = (method, params, { id = nextId++, timeoutMs = 20000 } = {}) => new Promise((res, rej) => {
    const timer = setTimeout(() => { pending.delete(id); rej(new Error(`test timeout waiting for ${method} (id ${id}); stderr: ${stderr.slice(-600)}`)); }, timeoutMs);
    pending.set(id, msg => { clearTimeout(timer); res(msg); });
    sendMsg({ jsonrpc: "2.0", id, method, params });
  });
  /** Call a tool; returns the result with `.text` (all text parts joined) and `.refused`. */
  const call = async (name, args, opts) => {
    const msg = await req("tools/call", { name, arguments: args }, opts);
    if (msg.error) return { rpcError: msg.error, isError: true, text: `RPC ERROR ${JSON.stringify(msg.error)}`, refused: false };
    const r = msg.result;
    r.text = (r.content || []).filter(c => c.type === "text").map(c => c.text).join("\n");
    r.refused = !!r.isError && /^REFUSED/.test(r.text);
    return r;
  };
  const init = async (capabilities = {}) => {
    const msg = await req("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "test", version: "1" }, capabilities });
    sendMsg({ jsonrpc: "2.0", method: "notifications/initialized" });
    return msg;
  };
  const close = async () => {
    try { proc.stdin.end(); } catch { /* already gone */ }
    const done = await Promise.race([exited, sleep(4000).then(() => null)]);
    if (!done) { try { proc.kill(); } catch { /* ignore */ } }
  };
  const log = () => readLog(logFile);
  /** The tools/call messages that actually reached the fake upstream. */
  const upstreamCalls = name => log().filter(e => e.event === "call" && (!name || e.name === name));
  return { proc, raw, send: sendMsg, req, call, init, close, exited, lines, rawLines, log, upstreamCalls, stderr: () => stderr };
}

/**
 * Stand-in for the local server's GET /internal/tasks/:id/approved.
 * `state.respond` decides each answer; every request is recorded.
 */
export async function startApprovalServer(token = "test-token-0123456789abcdef") {
  const state = {
    token,
    approved: false,
    requests: [],
    respond: null // (req, res) => void, to override the default answer
  };
  const server = http.createServer((req, res) => {
    state.requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization || "" });
    if (state.respond) return state.respond(req, res);
    if (req.headers.authorization !== `Bearer ${state.token}`) {
      res.writeHead(401, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "bad token" }));
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, approved: state.approved }));
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return {
    state,
    port,
    url: `http://127.0.0.1:${port}/internal/tasks/t1/approved`,
    close: () => new Promise(r => { server.closeAllConnections?.(); server.close(() => r()); })
  };
}
