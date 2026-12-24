// The apply pipeline against its real neighbours: the two helper programs it
// hands the agent (packages/browser-gate-mcp/src/server.mjs and
// mcp/hitl-server.mjs), started exactly as it describes them, talking to the
// server's real internal routes (http/routes/internal.mjs) over loopback.
//
// Each part was built and tested against fakes of the others. This checks
// that the addresses, the key and the approval flag the pipeline sets up are
// the ones the helpers actually use.
//
// Still no browser and no model: the gate's browser underneath is the gate
// package's own stand-in (test/fake-playwright-mcp.mjs, a few fixed pages on
// jobs.example.com, never fetched), and "the agent" is this test's script.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createApplyPipeline } from "../../src/pipelines/apply.mjs";
import { createInternal } from "../../src/http/routes/internal.mjs";
import { setup, DOCS } from "./apply-helpers.mjs";

const FAKE_BROWSER = fileURLToPath(new URL("../../../../packages/browser-gate-mcp/test/fake-playwright-mcp.mjs", import.meta.url));
const APPLY_PAGE = "https://jobs.example.com/apply";
const SUBMIT = { element: "Submit application", target: "e12" };     // a send button on that page

const OPTIONS = (extra = {}) => ({
  docs: DOCS(), applicant: { name: "Jane Doe", email: "jane@example.com" }, profile: {}, skillFacts: [],
  fitChecked: true, ...extra
});

// Spawning two programs (and the gate's own browser stand-in) takes far
// longer than the event-loop waits the other apply tests use.
async function waitFor(check, what, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const got = check();
    if (got) return got;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/**
 * Start one of the tool servers the pipeline described, the way an agent's
 * runtime does: its command, its arguments, its environment on top of ours.
 * Speaks MCP over stdio (one JSON message per line).
 */
function startHelper(server, extraEnv = {}) {
  const inherited = { ...process.env };
  for (const key of Object.keys(inherited)) if (/^(BROWSER_GATE_|JOB_HOUND_)/.test(key)) delete inherited[key];
  const proc = spawn(server.command, server.args, { stdio: ["pipe", "pipe", "pipe"], env: { ...inherited, ...server.env, ...extraEnv } });
  const pending = new Map();
  let buffer = "", stderr = "", nextId = 1;
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", d => { stderr += d; });
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", chunk => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && msg.method === undefined && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    }
  });
  const exited = new Promise(resolve => proc.once("exit", resolve));
  const send = obj => proc.stdin.write(JSON.stringify(obj) + "\n");
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`no answer to ${method}; stderr: ${stderr.slice(-800)}`)); }, 20000);
    pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
    send({ jsonrpc: "2.0", id, method, params });
  });
  return {
    stderr: () => stderr,
    /** Send a tool call and give up on it at once, as an agent's runtime does when its own time limit runs out. */
    callAndGiveUp(name, args) {
      const id = nextId++;
      send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
      return () => send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "timed out" } });
    },
    async init() {
      const msg = await request("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "test-agent", version: "1" }, capabilities: {} });
      assert.ok(msg.result, `initialize failed: ${JSON.stringify(msg.error)}; stderr: ${stderr.slice(-800)}`);
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
    },
    async call(name, args) {
      const msg = await request("tools/call", { name, arguments: args });
      if (msg.error) return { isError: true, text: `RPC ERROR ${JSON.stringify(msg.error)}` };
      const text = (msg.result.content || []).filter(c => c.type === "text").map(c => c.text).join("\n");
      return { isError: !!msg.result.isError, text };
    },
    async close() {
      try { proc.stdin.end(); } catch { /* already gone */ }
      const done = await Promise.race([exited, new Promise(resolve => setTimeout(() => resolve("late"), 4000))]);
      if (done === "late") { try { proc.kill(); } catch { /* already gone */ } }
    }
  };
}

/** The app's side: the real internal routes on a loopback listener. */
async function startServer() {
  const internal = createInternal();
  const server = http.createServer(async (req, res) => {
    const handled = await internal.handle(req, res, new URL(`http://localhost${req.url}`));
    if (!handled) { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen({ host: "127.0.0.1", port: 0 }, resolve));
  internal.port = server.address().port;
  return { internal, close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); }) };
}

function rig() {
  const env = setup();
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "jh-gate-log-"));
  const logFile = path.join(logDir, "browser.log");
  const browserLog = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : []);
  return {
    env, logFile, browserLog,
    submitted: () => browserLog().filter(e => e.event === "FORM-SUBMITTED"),
    // Both helpers, as the agent's runtime would start them for this run.
    helpers: args => ({
      gate: startHelper(args.mcpServers.find(s => s.name === "browser"), { BROWSER_GATE_PLAYWRIGHT_CLI: FAKE_BROWSER, FAKE_PW_LOG: logFile }),
      hitl: startHelper(args.mcpServers.find(s => s.name === "job_hound"))
    }),
    close() { env.close(); fs.rmSync(logDir, { recursive: true, force: true }); }
  };
}

describe("the apply pipeline with its real helper programs and the real internal routes", () => {
  test("review on: the submit is refused until the candidate approves in the app, then goes through once", { timeout: 60000 }, async () => {
    const r = rig();
    const srv = await startServer();
    const seen = {};
    try {
      r.env.ctx.internal = srv.internal;
      r.env.ctx.llm = {
        async runAgent(args) {
          const { gate, hitl } = r.helpers(args);
          seen.token = args.mcpServers.find(s => s.name === "job_hound").env.JOB_HOUND_TASK_TOKEN;
          try {
            await gate.init();
            await hitl.init();
            await gate.call("browser_navigate", { url: APPLY_PAGE });
            seen.early = await gate.call("browser_click", SUBMIT);
            seen.verdict = await hitl.call("request_review", { summary: "All filled.", fields: [{ label: "Email", value: "jane@example.com" }], documents: ["Jane Doe - Resume - Acme.docx"] });
            seen.late = await gate.call("browser_click", SUBMIT);
            seen.finish = await hitl.call("finish", { outcome: "submitted", summary: "Sent.", confirmation: "ref 4471" });
            seen.gateLog = gate.stderr();
          } finally {
            await gate.close();
            await hitl.close();
          }
          return { text: "Done." };
        }
      };
      const task = r.env.start(createApplyPipeline(), { options: OPTIONS() });
      await waitFor(() => task.waiting?.type === "review-application" || !["queued", "running", "waiting"].includes(task.state), "the review question");
      assert.equal(task.waiting?.type, "review-application", task.error);
      // While the candidate looks, nothing has gone out.
      assert.equal(seen.early.isError, true);
      assert.match(seen.early.text, /^REFUSED/);
      assert.deepEqual(r.submitted(), []);

      task.provide({ type: "review-application", decision: "approve" });
      await waitFor(() => ["done", "failed", "cancelled"].includes(task.state), "the task to end");
      assert.equal(task.state, "done", task.error);

      assert.match(seen.verdict.text, /^APPROVED\./);
      assert.equal(seen.late.isError, false, seen.late.text);
      assert.equal(r.submitted().length, 1, "sent exactly once");
      assert.equal(seen.finish.text, "Recorded. You're done — end your turn now.");
      assert.equal(task.result.outcome, "submitted");
      assert.equal(task.result.confirmation, "ref 4471");
      assert.equal("notApprovedInJobHound" in task.result, false);
      // The key the helpers used is dead once the task is over.
      assert.equal(srv.internal.isApproved(task.id), false);
      assert.ok(seen.token.length >= 32);
      assert.ok(!seen.gateLog.includes(seen.token), "the key never reaches the gate's log");
      assert.ok(!JSON.stringify(r.browserLog()).includes(seen.token), "nor anything the browser was given");
    } finally {
      await srv.close();
      r.close();
    }
  });

  test("a review the agent gave up on: the candidate's later approve opens nothing", { timeout: 60000 }, async () => {
    const r = rig();
    const srv = await startServer();
    const seen = {};
    // Watch the signal the route hands the pipeline's handler for each call.
    const signals = [];
    const register = srv.internal.registerTool;
    srv.internal.registerTool = (id, fn) => register(id, (name, args, signal) => { signals.push(signal); return fn(name, args, signal); });
    let task = null;
    try {
      r.env.ctx.internal = srv.internal;
      r.env.ctx.llm = {
        async runAgent(args) {
          const { gate, hitl } = r.helpers(args);
          try {
            await gate.init();
            await hitl.init();
            await gate.call("browser_navigate", { url: APPLY_PAGE });
            const giveUp = hitl.callAndGiveUp("request_review", { summary: "All filled.", fields: [], documents: [] });
            await waitFor(() => task.waiting?.type === "review-application", "the review question");
            giveUp();
            await waitFor(() => signals[0]?.aborted, "the route to notice the helper hung up");
            seen.hungUp = true;
            // The candidate approves now, with nobody waiting for the answer.
            await waitFor(() => task.progress.some(p => /stopped waiting/.test(p.line)), "the late approve");
            seen.click = await gate.call("browser_click", SUBMIT);
            await hitl.call("finish", { outcome: "failed", summary: "Lost track of the review." });
          } finally {
            await gate.close();
            await hitl.close();
          }
          return {};
        }
      };
      task = r.env.start(createApplyPipeline(), { options: OPTIONS() });
      await waitFor(() => seen.hungUp || !["queued", "running", "waiting"].includes(task.state), "the helper to hang up");
      assert.equal(task.waiting?.type, "review-application", task.error);
      task.provide({ type: "review-application", decision: "approve" });
      await waitFor(() => ["done", "failed", "cancelled"].includes(task.state), "the task to end");
      assert.equal(task.state, "done", task.error);
      assert.equal(seen.click.isError, true);
      assert.match(seen.click.text, /^REFUSED/);
      assert.deepEqual(r.submitted(), []);
      assert.ok(task.progress.some(p => p.line === "You approved, but the assistant had stopped waiting for that answer, so nothing was opened for submitting. If it asks again, approve again."));
    } finally {
      await srv.close();
      r.close();
    }
  });

  test("review switched off: the submit goes through without asking, and a cancel closes the gate at once", { timeout: 60000 }, async () => {
    const r = rig();
    const srv = await startServer();
    const seen = {};
    const firstPress = Promise.withResolvers();
    try {
      r.env.ctx.internal = srv.internal;
      r.env.ctx.llm = {
        async runAgent(args) {
          const { gate, hitl } = r.helpers(args);
          const cancelled = new Promise(resolve => args.signal.addEventListener("abort", resolve, { once: true }));
          try {
            await gate.init();
            await hitl.init();
            await gate.call("browser_navigate", { url: APPLY_PAGE });
            seen.before = await gate.call("browser_press_key", { key: "Tab" });
            firstPress.resolve();
            // An agent whose runtime has not stopped it yet, still trying.
            await cancelled;
            seen.after = await gate.call("browser_click", SUBMIT);
            seen.ask = await hitl.call("ask_user", { question: "Start date?" });
          } finally {
            await gate.close();
            await hitl.close();
          }
          return {};
        }
      };
      const task = r.env.start(createApplyPipeline(), { options: OPTIONS({ reviewApp: false }) });
      await Promise.race([firstPress.promise, waitFor(() => !["queued", "running", "waiting"].includes(task.state), "the first key press")]);
      assert.equal(seen.before?.isError, false, `${seen.before?.text} / ${task.error}`);
      task.cancel();
      await waitFor(() => ["done", "failed", "cancelled"].includes(task.state), "the task to end");
      assert.equal(task.state, "cancelled");
      assert.equal(seen.after.isError, true);
      assert.match(seen.after.text, /^REFUSED/);
      assert.deepEqual(r.submitted(), [], "nothing was sent after the cancel");
      assert.match(seen.ask.text, /cancelled/i);
    } finally {
      await srv.close();
      r.close();
    }
  });
});
