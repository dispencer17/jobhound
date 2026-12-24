#!/usr/bin/env node
// Provider-agnostic MCP stdio proxy wrapping `@playwright/mcp`.
//
// Any MCP-capable agent runtime (Claude, Antigravity, Codex) talks to this
// server over stdio. It starts `@playwright/mcp` privately underneath, shows
// the agent only the allowed tools, and puts every tool call through
// createBrowserGate() before anything reaches the browser.
//
// Configuration (environment, set by the host app):
//   BROWSER_GATE_TASK_DIR         task folder: the browser's workspace, where the chosen documents are
//   BROWSER_GATE_ALLOWED_DOCS     JSON array of absolute paths (or { path, sha256 }) that may be uploaded
//   BROWSER_GATE_PLAYWRIGHT_ARGS  JSON array of arguments for @playwright/mcp's cli.js
//   BROWSER_GATE_PLAYWRIGHT_CLI   path to @playwright/mcp's cli.js (default: the installed package)
//   BROWSER_GATE_APPROVAL_URL     \ before every gated action: GET <url> with "Authorization: Bearer <token>";
//   BROWSER_GATE_TOKEN            / only HTTP 200 with JSON { "approved": true } unlocks, for that one call
//   BROWSER_GATE_PREAPPROVED      "1" when the user switched review off (Job Hound never sets this; it
//                                 keeps the gate asking the server so a cancel always closes it)
//   BROWSER_GATE_CALL_TIMEOUT_MS  how long one browser call may take (default 120000)
//  Fallback, only when no URL is set (see approval.mjs for the conditions):
//   BROWSER_GATE_APPROVAL_FILE, BROWSER_GATE_TASK_ID, BROWSER_GATE_APPROVAL_NONCE
//
// Exit codes: 0 the client closed the connection; 1 the browser process
// ended; 2 a setting that can't be made safe (the reason is on stderr).
import readline from "node:readline";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createBrowserGate, filterAllowedTools, APPROVAL_GATED_TOOLS } from "./gate.mjs";
import { createApprovalSource, ApprovalConfigError, isInsideDir } from "./approval.mjs";
import { UpstreamClient } from "./upstream.mjs";
import { TARGET_FACTS_SOURCE, FOCUS_FACTS_SOURCE, readEvaluateResult, privatePagesIn } from "./observe.mjs";

const env = process.env;
const say = line => process.stderr.write(`[browser-gate] ${line}\n`);

/** Stop before doing anything: running with a broken setting would be a gate that only looks locked. */
function refuseToStart(message) {
  process.stderr.write(`[browser-gate] cannot start: ${message}\n`, () => process.exit(2));
  // Nothing below may run while the message drains.
  throw new StartupRefused();
}
class StartupRefused extends Error {}

function jsonArrayEnv(name) {
  const raw = env[name];
  if (raw === undefined || raw === "") return [];
  let value;
  try { value = JSON.parse(raw); } catch { refuseToStart(`${name} is not valid JSON.`); }
  if (!Array.isArray(value)) refuseToStart(`${name} must be a JSON array.`);
  return value;
}

function resolvePlaywrightCli() {
  if (env.BROWSER_GATE_PLAYWRIGHT_CLI) return env.BROWSER_GATE_PLAYWRIGHT_CLI;
  const require = createRequire(import.meta.url);
  return join(dirname(require.resolve("@playwright/mcp/package.json")), "cli.js");
}

/** Take every `--name value` / `--name=value` out of an argument list. */
function takeOption(args, name) {
  const rest = [];
  const values = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) { if (i + 1 < args.length) values.push(args[++i]); }
    else if (args[i].startsWith(name + "=")) values.push(args[i].slice(name.length + 1));
    else rest.push(args[i]);
  }
  return { rest, values };
}

function start() {
  const taskDir = resolve(env.BROWSER_GATE_TASK_DIR || process.cwd());

  const docs = jsonArrayEnv("BROWSER_GATE_ALLOWED_DOCS").map(d => {
    const entry = typeof d === "string" ? { path: d }
      : d && typeof d === "object" && !Array.isArray(d) ? { path: d.path, sha256: d.sha256 } : null;
    if (!entry || typeof entry.path !== "string" || !entry.path) {
      refuseToStart("every entry of BROWSER_GATE_ALLOWED_DOCS must be an absolute path or { path, sha256 }.");
    }
    // A relative name would be read against whatever folder this process
    // happens to run in, which need not be the folder the host meant.
    if (!isAbsolute(entry.path)) refuseToStart(`BROWSER_GATE_ALLOWED_DOCS must name absolute paths; "${entry.path}" is not one.`);
    // A hash that is given but unreadable is a host bug; quietly hashing the
    // file instead would pin whatever is on disk now, not what was chosen.
    if (entry.sha256 !== undefined && !(typeof entry.sha256 === "string" && /^[0-9a-f]{64}$/i.test(entry.sha256))) {
      refuseToStart(`the sha256 given for ${entry.path} in BROWSER_GATE_ALLOWED_DOCS is not 64 hexadecimal characters.`);
    }
    return entry;
  });
  const hostArgs = jsonArrayEnv("BROWSER_GATE_PLAYWRIGHT_ARGS").map(String);
  // With --port, @playwright/mcp stops speaking over its stdin and serves every
  // tool (browser_evaluate, browser_run_code_unsafe, ...) over HTTP instead
  // (program.ts: config.server.port starts the HTTP transport). Anything on
  // this machine could then drive the browser without going through this
  // proxy, and this proxy would hang waiting for an answer on stdout. --host
  // only matters together with --port, and nothing here needs either.
  for (const flag of ["--port", "--host"]) {
    if (hostArgs.some(a => a === flag || a.startsWith(flag + "="))) {
      refuseToStart(
        `${flag} in BROWSER_GATE_PLAYWRIGHT_ARGS would make @playwright/mcp serve every browser tool over HTTP, past the gate. ` +
        "Leave it out: this proxy talks to the browser process over stdio."
      );
    }
  }
  // The same settings can come from a --config file (its "server" section:
  // config.server.port / .host). Upstream reads the file relative to its own
  // working folder, the task folder, so it is read from there too. A file
  // that can't be read here can't be checked, so it stops the proxy as well.
  for (const given of takeOption(hostArgs, "--config").values) {
    const file = resolve(taskDir, given);
    let config;
    try { config = JSON.parse(readFileSync(file, "utf8")); } catch (err) {
      refuseToStart(`the --config file ${file} in BROWSER_GATE_PLAYWRIGHT_ARGS could not be read (${err?.code || err?.message}), so it can't be checked.`);
    }
    const server = config && typeof config === "object" ? config.server : undefined;
    for (const key of ["port", "host"]) {
      if (server && typeof server === "object" && server[key] !== undefined && server[key] !== null) {
        refuseToStart(
          `the --config file ${file} sets server.${key}, which would make @playwright/mcp serve every browser tool over HTTP, past the gate. ` +
          "Take the server section out of it: this proxy talks to the browser process over stdio."
        );
      }
    }
  }

  // ---- where the browser may write files
  // @playwright/mcp saves every download into its output folder under the
  // name the page suggests, overwriting what is there. So that folder must
  // never be the task folder (the chosen documents live there) nor hold the
  // approval file. The proxy always passes --output-dir itself: a command
  // line value beats both the environment and a --config file upstream.
  const approvalFile = !env.BROWSER_GATE_APPROVAL_URL && env.BROWSER_GATE_APPROVAL_FILE ? env.BROWSER_GATE_APPROVAL_FILE : "";
  const mustStayOutside = [taskDir, ...docs.map(d => d.path), ...(approvalFile ? [approvalFile] : [])];
  const { rest: otherArgs, values: givenOutputDirs } = takeOption(hostArgs, "--output-dir");
  const ownOutputDir = join(taskDir, ".browser-output");
  let outputDir = ownOutputDir;
  if (givenOutputDirs.length) {
    const wanted = resolve(taskDir, givenOutputDirs[givenOutputDirs.length - 1]); // upstream runs with cwd = task folder
    if (mustStayOutside.some(p => isInsideDir(wanted, p))) {
      say(`! --output-dir ${wanted} would let a page's downloads land beside the documents or the approval file; using ${ownOutputDir} instead`);
    } else {
      outputDir = wanted;
    }
  }
  // The proxy reads where every tab is from the text of each answer (the
  // "Page URL" line; a redirect or a link can land on this machine). With
  // --image-responses only, an answer that carries a screenshot has no text
  // part at all (response.ts serialize), so a screenshot of a page on this
  // machine would go to the agent unseen. "allow" and "omit" keep the text.
  // The mode is always named on the command line, because upstream merges
  // a --config file, then the environment, then the command line
  // (resolveCLIConfigForMCP): only the last can't be overridden.
  const { rest: keptArgs, values: imageModes } = takeOption(otherArgs, "--image-responses");
  const wantedMode = imageModes.length ? imageModes[imageModes.length - 1] : env.PLAYWRIGHT_MCP_IMAGE_RESPONSES;
  const imageMode = wantedMode === "omit" ? "omit" : "allow";
  if (wantedMode === "only") {
    say("! --image-responses only would hide the text that says which page a tab is on; using --image-responses allow instead");
  }
  const pwArgs = [...keptArgs, "--image-responses", imageMode, "--output-dir", outputDir];

  // @playwright/mcp only uploads files that are inside its workspace (its
  // working folder, which is the task folder) or its output folder
  // (context.ts checkFile). A chosen document kept anywhere else would pass
  // the gate and then be refused by the browser side in the middle of an
  // application, so say it now, where the host's log will show it.
  if (!hostArgs.includes("--allow-unrestricted-file-access")) {
    for (const d of docs) {
      if (!isInsideDir(taskDir, d.path) && !isInsideDir(outputDir, d.path)) {
        say(`! ${d.path} is outside the task folder (${taskDir}); the browser will refuse to upload it. Copy the chosen documents into the task folder.`);
      }
    }
  }
  const profileDirs = takeOption(hostArgs, "--user-data-dir").values.map(p => resolve(taskDir, p));

  let approval;
  try {
    approval = createApprovalSource({ env, taskDir, browserDirs: [taskDir, outputDir, ...profileDirs], log: say });
  } catch (err) {
    if (err instanceof ApprovalConfigError) refuseToStart(err.message);
    throw err;
  }

  const callTimeoutMs = /^[1-9]\d*$/.test(env.BROWSER_GATE_CALL_TIMEOUT_MS || "") ? Number(env.BROWSER_GATE_CALL_TIMEOUT_MS) : 120000;

  // The proxy's clients speak MCP and use bare tool names; a prefixed name
  // here would be some other server's tool.
  const gate = createBrowserGate({ taskDir, docs, log: say, serverName: "" });

  // ---- talking to the agent
  const out = obj => process.stdout.write(JSON.stringify(obj) + "\n");
  const reply = (id, result) => out({ jsonrpc: "2.0", id, result });
  const replyError = (id, code, message) => out({ jsonrpc: "2.0", id, error: { code, message } });
  const toolError = text => ({ isError: true, content: [{ type: "text", text }] });

  // ---- talking to the browser process
  let shuttingDown = false;
  // The browser process must not inherit the means to approve.
  const upstreamEnv = { ...env };
  for (const key of ["BROWSER_GATE_TOKEN", "BROWSER_GATE_APPROVAL_URL", "BROWSER_GATE_APPROVAL_FILE", "BROWSER_GATE_APPROVAL_NONCE"]) delete upstreamEnv[key];
  // @playwright/mcp reads a setting for nearly every option from PLAYWRIGHT_MCP_*
  // variables (config.ts configFromEnv). Inherited from whatever shell started
  // the host, they would undo the checks above: PLAYWRIGHT_MCP_PORT serves
  // every tool over HTTP past the gate, PLAYWRIGHT_MCP_CDP_ENDPOINT hands the
  // agent some other, already signed-in browser, PLAYWRIGHT_MCP_CONFIG loads a
  // file nobody here has seen. So none of them is passed on; the host sets
  // browser options through BROWSER_GATE_PLAYWRIGHT_ARGS, where they can be
  // checked. (The image mode was already read above and is on the command line.)
  // The match ignores case: Windows environment names do too.
  const dropped = [];
  for (const key of Object.keys(upstreamEnv)) {
    if (/^PLAYWRIGHT_MCP_/i.test(key)) {
      delete upstreamEnv[key];
      if (key.toUpperCase() !== "PLAYWRIGHT_MCP_IMAGE_RESPONSES") dropped.push(key);
    }
  }
  if (dropped.length) {
    say(`! not passed to the browser process: ${dropped.join(", ")} (set browser options through BROWSER_GATE_PLAYWRIGHT_ARGS instead)`);
  }

  const upstream = new UpstreamClient({
    command: process.execPath,
    args: [resolvePlaywrightCli(), ...pwArgs],
    cwd: taskDir,
    env: upstreamEnv,
    onStderr: line => process.stderr.write(`[playwright-mcp] ${line}\n`),
    onNotification: (method, params) => {
      // Logging, progress and tools/list_changed go on to the agent. A cancel
      // from the browser side would be about a request it sent us, and we
      // refuse all of those.
      if (method === "notifications/cancelled") return;
      out(params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params });
    },
    onExit: info => {
      if (shuttingDown || info.expected) return;
      // Without the browser this server can do nothing; staying up would
      // only turn every later call into the same error. Let the calls in
      // flight answer first, then end so the host sees it.
      say(`the browser process ${info.reason}; shutting down`);
      shuttingDown = true;
      setTimeout(() => process.stdout.write("", () => process.exit(1)), 150);
    }
  });

  const callTool = (name, args, signal, meta) =>
    upstream.request("tools/call", meta ? { name, arguments: args, _meta: meta } : { name, arguments: args }, { timeoutMs: callTimeoutMs, signal });

  /**
   * The tab is on this machine or its private network (a redirect or a link
   * took it there). Leave: close such background tabs, blank the current one.
   */
  async function leavePrivatePages(found, signal) {
    try {
      for (const tab of [...found.others].sort((a, b) => b.index - a.index)) {
        await callTool("browser_tabs", { action: "close", index: tab.index }, signal);
      }
      if (found.current) {
        const away = await callTool("browser_navigate", { url: "about:blank" }, signal);
        // A dialog on the page can block navigation; closing the browser cannot be blocked.
        if (away?.isError) await callTool("browser_close", {}, signal);
      }
    } catch (err) {
      if (err?.cancelled || err?.exited) throw err;
      say(`! could not leave the private page: ${err?.message || err}`);
    }
  }
  function privatePageRefusal(found) {
    const hit = found.current || found.others[0];
    let where = hit.url;
    try { where = new URL(hit.url).host || hit.url; } catch { /* keep the text */ }
    say(`✗ the browser reached ${where} (${hit.why}); the page was withheld and the tab sent away`);
    return toolError(
      `REFUSED: the browser ended up on ${where} — ${hit.why}. That is on this computer or its private network, which the agent's ` +
      "browser may not open, so the page was not read and the tab now shows a blank page. Return to the job site with browser_navigate."
    );
  }
  /** Check an upstream answer before anything of it is used or passed on. Returns a refusal, or null when the answer is fine. */
  async function refuseIfPrivate(result, signal) {
    const found = privatePagesIn(result);
    if (!found.current && !found.others.length) return null;
    await leavePrivatePages(found, signal);
    return privatePageRefusal(found);
  }

  /** Look at the page for the gate. Returns { observed } or { refusal }. */
  async function observe(needs, signal) {
    const args = needs.kind === "target"
      ? { target: needs.target, element: "element being checked by the browser gate", function: TARGET_FACTS_SOURCE }
      : { function: FOCUS_FACTS_SOURCE };
    let result;
    try {
      result = await callTool("browser_evaluate", args, signal);
    } catch (err) {
      if (err?.cancelled || err?.exited) throw err;
      return { refusal: toolError(`REFUSED: the gate could not look at the page before this action (${err?.message || err}). Take a fresh browser_snapshot and try again.`) };
    }
    const priv = await refuseIfPrivate(result, signal);
    if (priv) return { refusal: priv };
    const read = readEvaluateResult(result);
    if (!read.ok) {
      const what = needs.kind === "target" ? `ref ${needs.target}` : "the focused element";
      say(`✗ could not look at ${what}: ${read.why}`);
      return { refusal: toolError(`REFUSED: ${cantLookAdvice(what, read.why)}`) };
    }
    return { observed: { [needs.kind]: read.value } };
  }

  /**
   * What to tell the agent when the look failed. Three cases, because the
   * wrong advice sends it round in circles: a stale ref (take a new
   * snapshot), an open file chooser or dialog (deal with that first), and a
   * page on which the check itself can't run (stop and hand over to the
   * candidate — retrying will never work).
   */
  function cantLookAdvice(what, why) {
    if (/not found in the current page snapshot/i.test(why)) {
      return `${what} is not in the current page snapshot. Take a fresh browser_snapshot and use a ref from it.`;
    }
    if (/modal state/i.test(why)) {
      return "a file chooser or a dialog is open on the page, and nothing else can be done until it is dealt with. " +
        "For a file chooser call browser_file_upload (with one of the chosen documents, or with no paths to cancel it); " +
        "for a dialog call browser_handle_dialog.";
    }
    return `the gate can't check what ${what} is on this page (${why.replace(/[.\s]+$/, "")}), so before approval it can't let this through. ` +
      "Trying again will not help. If the application is otherwise complete, take review.png and call request_review; " +
      "if not, tell the candidate what is blocking you (ask_user).";
  }

  async function handleToolCall(params, signal) {
    const name = params?.name;
    const args = params?.arguments === undefined ? {} : params.arguments;

    // One question per gated action, asked now, used for this call only.
    const approved = typeof name === "string" && APPROVAL_GATED_TOOLS.has(name) ? (await approval.ask()) === true : false;
    if (signal.aborted) throw Object.assign(new Error("cancelled"), { cancelled: true });

    let verdict = gate(name, args, { approved });
    if (!verdict.allow && verdict.needs) {
      const seen = await observe(verdict.needs, signal);
      if (seen.refusal) return seen.refusal;
      verdict = gate(name, args, { approved, observed: seen.observed });
    }
    if (!verdict.allow) {
      // With no approval source the final step can never unlock. Say so, or
      // the agent asks for review, the candidate approves somewhere this
      // session can't see, and the agent keeps retrying the submit.
      const stuck = approval.kind === "none" && APPROVAL_GATED_TOOLS.has(name)
        ? " (This browser session has no way to receive the candidate's approval, so the final step can't be done here. Tell the candidate.)"
        : "";
      return toolError(`REFUSED: ${verdict.reason}${stuck}`);
    }

    // Forward the gate's copy of the arguments under the bare tool name. Of
    // the request's own _meta only the progress token is kept.
    const token = params?._meta && typeof params._meta === "object" ? params._meta.progressToken : undefined;
    const meta = typeof token === "string" || typeof token === "number" ? { progressToken: token } : undefined;
    let result;
    try {
      result = await callTool(name, verdict.args, signal, meta);
    } catch (err) {
      if (err?.timeout) {
        return toolError(
          `The browser did not answer within ${Math.round(callTimeoutMs / 1000)} s. The action may still have happened: ` +
          "take a browser_snapshot to see where things stand before you try it again."
        );
      }
      throw err;
    }
    return (await refuseIfPrivate(result, signal)) || result;
  }

  // Tool calls run one at a time. The gate looks at an element and then
  // clicks it; a second call slipping in between could move the page under it.
  let queue = Promise.resolve();
  const inTurn = fn => {
    const run = queue.then(fn, fn);
    queue = run.then(() => {}, () => {});
    return run;
  };

  // Requests the agent is still waiting on, so a cancel can find them.
  const inflight = new Map();
  const keyOf = id => `${typeof id}:${id}`;

  async function handleRequest(id, method, params) {
    const controller = new AbortController();
    inflight.set(keyOf(id), controller);
    const { signal } = controller;
    try {
      let result;
      if (method === "initialize") {
        // Client capabilities say what the SERVER may ask the client for
        // (roots, sampling, elicitation). The proxy relays none of that, and
        // without "roots" upstream keeps its own working folder — the task
        // folder — as the workspace.
        result = await upstream.request("initialize", { ...(params && typeof params === "object" ? params : {}), capabilities: {} }, { timeoutMs: 60000, signal });
      } else if (method === "ping") {
        result = {};
      } else if (method === "tools/list") {
        const res = await upstream.request("tools/list", params, { timeoutMs: 30000, signal });
        result = { ...res, tools: filterAllowedTools(res?.tools) };
      } else if (method === "tools/call") {
        result = await inTurn(() => {
          if (signal.aborted) throw Object.assign(new Error("cancelled"), { cancelled: true });
          return handleToolCall(params, signal);
        });
      } else {
        // Nothing else is forwarded: a method this proxy does not know could
        // be another way to run a tool.
        if (!signal.aborted) replyError(id, -32601, `Method not found: ${method}`);
        return;
      }
      if (!signal.aborted) reply(id, result);
    } catch (err) {
      // A cancelled request gets no answer (MCP: the receiver should not respond).
      if (signal.aborted || err?.cancelled) return;
      if (err?.exited) {
        const text = `The browser has closed: ${err.message}. No more browser actions are possible in this session.`;
        if (method === "tools/call") reply(id, toolError(text));
        else replyError(id, -32000, text);
        return;
      }
      replyError(id, Number.isInteger(err?.code) ? err.code : -32000, err?.message || String(err));
    } finally {
      inflight.delete(keyOf(id));
    }
  }

  function handleNotification(method, params) {
    if (method === "notifications/initialized") { upstream.notify(method, params); return; }
    if (method === "notifications/cancelled") {
      // The id is the agent's. Upstream knows the call under the proxy's own
      // id; aborting here sends the cancel with that id (upstream.mjs).
      // Passing the agent's number through would cancel nothing, or the
      // wrong call.
      const controller = inflight.get(keyOf(params?.requestId));
      if (controller) controller.abort(typeof params?.reason === "string" && params.reason ? params.reason : "cancelled");
      return;
    }
    // Every other notification is dropped, including a tools/call sent
    // without an id (a call nobody waits for is not a call the gate runs).
  }

  const shutdown = async code => {
    if (shuttingDown) return;
    shuttingDown = true;
    await upstream.close();
    process.exit(code);
  };

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", line => {
    const text = line.trim();
    if (!text) return;
    let msg;
    try { msg = JSON.parse(text); } catch { replyError(null, -32700, "Parse error: that line is not JSON"); return; }
    if (Array.isArray(msg)) {
      replyError(null, -32600, "Invalid request: batches are not supported (send one message per line)");
      return;
    }
    if (msg === null || typeof msg !== "object") { replyError(null, -32600, "Invalid request: expected a JSON-RPC object"); return; }

    const { id, method, params } = msg;
    const hasId = id !== undefined;
    if (typeof method !== "string") {
      // An answer to a request this proxy never sent: nothing to do with it.
      if (hasId && ("result" in msg || "error" in msg)) return;
      replyError(typeof id === "string" || typeof id === "number" ? id : null, -32600, "Invalid request: no method");
      return;
    }
    if (!hasId) { handleNotification(method, params); return; }
    if (id !== null && typeof id !== "string" && typeof id !== "number") { replyError(null, -32600, "Invalid request: the id must be a string or a number"); return; }
    handleRequest(id, method, params).catch(err => say(`! internal error while handling ${method}: ${err?.stack || err}`));
  });
  rl.on("close", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  process.on("SIGINT", () => shutdown(0));
}

try {
  start();
} catch (err) {
  if (!(err instanceof StartupRefused)) throw err;
}
