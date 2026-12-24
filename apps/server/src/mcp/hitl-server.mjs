#!/usr/bin/env node
// The apply agent's line to the candidate: a small MCP server, spoken over
// stdio, with four tools — ask_user, wait_for_user, request_review, finish.
//
// WHY A SEPARATE PROGRAM
// The agent that fills in an application may run on any provider the user is
// signed in to, and each provider starts tool servers its own way. The one
// thing they all support is "run this command and speak MCP to it". So the
// tools live here, in a program the agent's runtime starts, and this program
// holds no logic at all: every call is passed to the Job Hound server, which
// shows the question in the app and answers when the person has.
//
//   POST <JOB_HOUND_INTERNAL_URL>/internal/tasks/<JOB_HOUND_TASK_ID>/tool
//   Authorization: Bearer <JOB_HOUND_TASK_TOKEN>
//   { "name": "ask_user", "args": { … } }      →  { "ok": true, "text": "…" }
//
// THE THREE RULES
//   1. It waits as long as it takes. A person may answer in three hours;
//      nothing here gives up on a timer.
//   2. It never makes up an answer. If Job Hound cannot be reached, or says
//      no, the agent is told to stop and report the application as blocked —
//      never that something was approved.
//   3. Standard output carries MCP messages and nothing else; anything for a
//      person goes to standard error. The task's key is never written to
//      either.
//
// Configuration (environment, set by pipelines/apply.mjs):
//   JOB_HOUND_INTERNAL_URL   the server's own loopback address, e.g. http://127.0.0.1:8787
//   JOB_HOUND_TASK_ID        the apply task this agent belongs to
//   JOB_HOUND_TASK_TOKEN     the key minted for that one task
import http from "node:http";
import path from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

export const SERVER_NAME = "job_hound";
export const SERVER_VERSION = "2.0.0";

/**
 * The four tools: name, what the agent is told about it, and what it takes.
 */
export const TOOLS = Object.freeze([
  {
    name: "ask_user",
    description: "Ask the candidate something their data doesn't answer (a required field, a screening question). Blocks until they reply in the Job Hound app. Returns their answer.",
    inputSchema: { question: z.string(), why: z.string().optional(), options: z.array(z.string()).optional(), field: z.string().optional() }
  },
  {
    name: "wait_for_user",
    description: "Ask the candidate to do something themselves in the browser window: log in or create an account, solve a CAPTCHA, enter an emailed code. Blocks until they confirm in the Job Hound app.",
    inputSchema: { instruction: z.string() }
  },
  {
    name: "request_review",
    description: "Show the candidate the completed application for approval BEFORE the final submit. List every field and answer you filled and the documents attached. Take a full-page screenshot named review.png first. Returns APPROVED, CHANGES (with the candidate's instructions), MANUAL, or CANCEL.",
    inputSchema: { summary: z.string(), fields: z.array(z.object({ label: z.string(), value: z.string() })), documents: z.array(z.string()), notes: z.string().optional() }
  },
  {
    name: "finish",
    description: "Call exactly once when you are done. outcome: submitted (confirmed by the site), handed-off (candidate will submit), blocked (can't continue — say why), cancelled, failed.",
    inputSchema: { outcome: z.enum(["submitted", "handed-off", "blocked", "cancelled", "failed"]), summary: z.string(), confirmation: z.string().optional() }
  }
]);

// The internal routes only ever answer this computer talking to itself.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
// An answer is a sentence or two; anything far bigger is not from our server.
const MAX_ANSWER_BYTES = 1024 * 1024;

/**
 * Pass one tool call to the Job Hound server and wait for its answer —
 * however long that takes. Never rejects.
 *
 * @param {object} o
 * @param {string} o.baseUrl   JOB_HOUND_INTERNAL_URL
 * @param {string} o.taskId
 * @param {string} o.token
 * @param {string} o.name      the tool
 * @param {object} o.args      its arguments
 * @param {AbortSignal} [o.signal]  the agent withdrew the call
 * @param {Function} [o.request]    http.request, for tests
 * @returns {Promise<{ok: true, text: string} | {ok: false, why: string}>}
 *          `why` is for the log on standard error, not for the agent.
 */
export function forwardTool({ baseUrl, taskId, token, name, args, signal, request = http.request } = {}) {
  return new Promise(resolve => {
    let settled = false;
    let req = null;
    const onAbort = () => { fail("the agent withdrew the call"); };
    const done = value => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.("abort", onAbort);
      resolve(value);
    };
    const fail = why => {
      // Hang up too: a call nobody is waiting on must not stay open on the server.
      try { req?.destroy(); } catch { /* already gone */ }
      done({ ok: false, why });
    };

    if (!baseUrl || !taskId || !token) return fail("this program was started without the Job Hound address, the task or its key");
    let url;
    try { url = new URL(`/internal/tasks/${encodeURIComponent(taskId)}/tool`, baseUrl); }
    catch { return fail("the Job Hound address it was given is not a web address"); }
    // The key goes out with the request, so it is sent to this computer only.
    if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) return fail("the Job Hound address it was given is not on this computer");
    if (signal?.aborted) return fail("the agent withdrew the call");

    let body;
    try { body = Buffer.from(JSON.stringify({ name, args: args ?? {} }), "utf8"); }
    catch { return fail("the tool's arguments could not be written as JSON"); }

    try {
      // No timeout is set anywhere on this request, on purpose: the answer
      // comes when a person gives it. agent:false gives each call a connection
      // of its own, so nothing is shared with (or held up by) another call.
      req = request(url, {
        method: "POST",
        agent: false,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json; charset=utf-8",
          "content-length": body.length,
          accept: "application/json"
        }
      }, res => {
        const chunks = [];
        let size = 0;
        res.on("data", chunk => {
          size += chunk.length;
          if (size > MAX_ANSWER_BYTES) fail("Job Hound's answer was far too large to be one");
          else chunks.push(chunk);
        });
        res.on("error", err => fail(`the connection to Job Hound broke (${err?.code || err?.message || "error"})`));
        res.on("close", () => { if (!res.complete) fail("the connection to Job Hound was cut before the answer arrived"); });
        res.on("end", () => {
          let answer = null;
          try { answer = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* not JSON */ }
          const isObject = answer !== null && typeof answer === "object" && !Array.isArray(answer);
          if (res.statusCode === 200 && isObject && answer.ok === true && typeof answer.text === "string") {
            done({ ok: true, text: answer.text });
            return;
          }
          const said = isObject && typeof answer.error === "string" && answer.error.trim() ? `: ${answer.error.trim().slice(0, 200)}` : "";
          fail(`Job Hound answered ${res.statusCode}${said}`);
        });
      });
      req.on("error", err => fail(`Job Hound could not be reached (${err?.code || err?.message || "error"})`));
      // The server going away without closing the connection (a crash, sleep)
      // is noticed by the operating system's keep-alive rather than never.
      req.on("socket", socket => { try { socket.setKeepAlive(true, 60000); } catch { /* not a TCP socket */ } });
      signal?.addEventListener?.("abort", onAbort, { once: true });
      req.end(body);
    } catch (err) {
      fail(`the request to Job Hound could not be made (${err?.message || err})`);
    }
  });
}

/**
 * What the agent reads when its call did not get an answer from Job Hound:
 * the server is not running, or it refused the call (the task is over, the
 * key is no longer good). It must stop — and above all must not take silence
 * for a yes.
 */
export function unreachableText(name) {
  if (name === "finish") {
    // Telling it to call finish again would loop for as long as the server is away.
    return "Job Hound did not take this call, so this outcome was not recorded. Nothing has been approved: do not submit anything. You're done — end your turn now.";
  }
  return "Job Hound did not take this call, so the candidate has NOT answered and nothing has been approved. Do not submit anything and do not guess the answer. " +
    "Stop here: call finish with outcome \"blocked\" and say that the Job Hound app stopped responding.";
}

/**
 * The MCP server, not yet connected to anything.
 * @param {{baseUrl: string, taskId: string, token: string, log?: (line: string) => void, request?: Function}} config
 * @returns {McpServer}
 */
export function createHitlServer({ baseUrl, taskId, token, log = () => {}, request } = {}) {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  for (const tool of TOOLS) {
    server.registerTool(tool.name, { description: tool.description, inputSchema: tool.inputSchema }, async (args, extra) => {
      const answer = await forwardTool({ baseUrl, taskId, token, name: tool.name, args, signal: extra?.signal, ...(request ? { request } : {}) });
      if (answer.ok) return { content: [{ type: "text", text: answer.text }] };
      log(`${tool.name} got no answer: ${answer.why}`);
      return { isError: true, content: [{ type: "text", text: unreachableText(tool.name) }] };
    });
  }
  return server;
}

/** Run as a program: read the three settings, speak MCP on stdio until the agent hangs up. */
export async function main({ env = process.env } = {}) {
  const say = line => process.stderr.write(`[${SERVER_NAME}] ${line}\n`);
  // Standard output is the MCP channel. Anything that logs the usual way —
  // this file never does, a dependency might — goes to standard error.
  console.log = console.info = console.debug = (...parts) => console.error(...parts);

  const config = {
    baseUrl: env.JOB_HOUND_INTERNAL_URL || "",
    taskId: env.JOB_HOUND_TASK_ID || "",
    token: env.JOB_HOUND_TASK_TOKEN || ""
  };
  const missing = [["JOB_HOUND_INTERNAL_URL", config.baseUrl], ["JOB_HOUND_TASK_ID", config.taskId], ["JOB_HOUND_TASK_TOKEN", config.token]]
    .filter(([, value]) => !value).map(([key]) => key);
  // It still starts: an agent whose tools answer "stop, report blocked" ends
  // in an orderly way; an agent with no such tools at all would not know to.
  if (missing.length) say(`started without ${missing.join(", ")}: every call will tell the agent to stop`);

  // The agent's runtime closing our input is how it says goodbye. A call may
  // still be waiting on a person at that moment, and would keep this program
  // alive for hours — so leaving is explicit.
  const leave = () => process.exit(0);
  process.stdin.on("end", leave);
  process.stdin.on("close", leave);
  process.on("SIGTERM", leave);
  process.on("SIGINT", leave);

  await createHitlServer({ ...config, log: say }).connect(new StdioServerTransport());
}

// Started as a program (not imported by a test or by the pipeline)?
function startedDirectly() {
  const entry = process.argv[1];
  if (!entry) return false;
  const here = fileURLToPath(import.meta.url);
  const same = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (same(path.resolve(entry), here)) return true;
  // Reached through a link (node_modules/@job-hound/server → apps/server):
  // only then is the disk asked, and only for a file of this name.
  if (path.basename(entry) !== path.basename(here)) return false;
  try { return same(realpathSync(entry), realpathSync(here)); } catch { return false; }
}

if (startedDirectly()) {
  main().catch(err => {
    process.stderr.write(`[${SERVER_NAME}] could not start: ${err?.message || err}\n`, () => process.exit(1));
  });
}
