#!/usr/bin/env node
// A fake ACP (Agent Client Protocol) agent over stdio for the ACP adapter tests.
//
// It replays the shapes the REAL agents send, not shapes invented for the
// adapter. Sources, so the next person can re-check them:
//   - ACP schema: @agentclientprotocol/sdk 2.13.2, schema/v1/schema.json
//     (SessionConfigOption needs id, name, type "select"; set_config_option
//     answers { configOptions }; ToolCallUpdate needs only toolCallId, so
//     `kind` may be missing; error -32000 is "Authentication required").
//   - Antigravity: the real agy 1.5.26 initialize answer (protocolVersion 1,
//     mcpCapabilities { http: true }, four authMethods, agentInfo "Antigravity
//     ACP Server"), its session/new answer when signed out (-32000
//     "Authentication required"), and its changelog (in the binary): session
//     modes default / accept-edits / plan / auto, one model and thinking level
//     per session, -32002 for an unknown sessionId.
//   - Gemini CLI 0.73.0 (bundle/gemini-26TLSIQJ.js): initialize (authMethods,
//     mcpCapabilities { http, sse }, sessionCapabilities.close), session/new
//     with modes default / autoEdit / yolo / plan and models.availableModels,
//     "Authentication required." (-32000), a tool_call update before every
//     permission request, MCP requests marked with
//     _meta["gemini-cli"].mcp.server_name, options proceed_once (allow_once) /
//     cancel (reject_once), _meta { retry, reset } on the first chunk after a
//     stream retry, 429 "Rate limit exceeded. Try again later.", and --acp
//     (older releases only know --experimental-acp and reject --acp with
//     yargs' "Unknown argument: acp").
//
//   - agy's changelog (embedded in the 1.5.26 binary): when a background task
//     or subagent wakes the agent after a turn ended, "its replies, tool calls,
//     and permission requests now reach the editor right away" — so a
//     permission request can arrive after session/prompt was answered.
//   - Unknown sessionId: agy answers -32002 ("Fixed `agy acp` returning error
//     code -32602 ... instead of -32002", same changelog); Gemini CLI 0.73.0
//     answers -32602 "Session not found: <id>".
//
// Environment:
//   FAKE_ACP_FLAVOR       "antigravity" (default) | "gemini"
//   FAKE_ACP_MODE         comma-separated behaviours, see `has()` below
//   FAKE_ACP_PERMISSIONS  JSON array of { toolCall, options, announce? } the
//                         agent asks about, in order, during a prompt
//   FAKE_ACP_LATE_PERMISSION  JSON { toolCall, options }: asked right after
//                         the prompt was answered (flag late_permission) or
//                         after session/cancel arrived (permission_after_cancel)
//   FAKE_ACP_LOG          file: one JSON line per message received / event
//   FAKE_ACP_PIDFILE      file: this process's pid
import readline from "node:readline";
import { appendFileSync, writeFileSync } from "node:fs";

const flavor = process.env.FAKE_ACP_FLAVOR || "antigravity";
const flags = String(process.env.FAKE_ACP_MODE || "").split(",").map(s => s.trim()).filter(Boolean);
const has = (name) => flags.some(f => f === name || f.startsWith(`${name}:`));
const arg = (name) => {
  const f = flags.find(x => x.startsWith(`${name}:`));
  return f ? f.slice(name.length + 1) : "";
};
const log = (entry) => {
  if (!process.env.FAKE_ACP_LOG) return;
  try { appendFileSync(process.env.FAKE_ACP_LOG, JSON.stringify(entry) + "\n"); } catch { /* ignore */ }
};
if (process.env.FAKE_ACP_PIDFILE) writeFileSync(process.env.FAKE_ACP_PIDFILE, String(process.pid));
log({ event: "start", argv: process.argv.slice(2) });

// ── Command line: Gemini CLI 0.2-0.3x knew only --experimental-acp and ran
// yargs in strict mode, so --acp made it print this and exit 1.
if (has("old_cli") && process.argv.includes("--acp")) {
  process.stderr.write("Unknown argument: acp\n");
  process.exit(1);
}
if (has("exit_on_start")) {
  process.stderr.write(`${arg("exit_on_start") || "fatal: something else went wrong"}\n`);
  process.exit(1);
}
if (has("stderr")) {
  // Any start-up line the CLI writes (a warning, its usage text).
  process.stderr.write(`${arg("stderr")}\n`);
}
if (has("stderr_credentials")) {
  // A line a signed-in CLI may write (Gemini CLI does with --debug): it must
  // not turn unrelated failures into "not signed in".
  process.stderr.write("Loaded cached credentials.\n");
}

// ── Static answers ──────────────────────────────────────────────────────────
// Verbatim from the real agy 1.5.26 (`agy acp`, signed-out temp profile,
// 2026-12-09), snake_case duplicates included.
const AGY_SESSION_CAPABILITIES = { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {}, fork: {} };
const ANTIGRAVITY_INIT = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    load_session: true,
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    sessionCapabilities: AGY_SESSION_CAPABILITIES,
    session_capabilities: AGY_SESSION_CAPABILITIES,
    mcpCapabilities: { http: true },
    mcp_capabilities: { http: true },
    auth: { logout: {} },
    _meta: { antigravity: { tier: true, systemPrompt: { append: true }, autoReview: true } }
  },
  agentInfo: { name: "Antigravity ACP Server", version: "1.5.26" },
  authMethods: [
    { id: "oauth-personal", name: "Log in with Google", description: "Log in with your Google account" },
    { id: "oauth-business", name: "Log in with Gemini Enterprise", description: "Log in with your Gemini Enterprise account" },
    { id: "gemini-api-key", name: "Gemini API key", description: "Use an API key with Gemini Developer API" },
    {
      id: "agent-platform",
      name: "Gemini Enterprise Agent Platform",
      description: "Use Gemini Enterprise Agent Platform (formerly Vertex AI) with Application Default Credentials"
    }
  ]
};
const GEMINI_INIT = {
  protocolVersion: 1,
  authMethods: [
    { id: "oauth-personal", name: "Log in with Google", description: "Log in with your Google account" },
    { id: "gemini-api-key", name: "Gemini API key", description: "Use an API key with Gemini Developer API" },
    { id: "vertex-ai", name: "Vertex AI", description: "Use an API key with Vertex AI GenAI API" },
    { id: "gateway", name: "AI API Gateway", description: "Use a custom AI API Gateway" }
  ],
  agentInfo: { name: "gemini-cli", title: "Gemini CLI", version: "0.73.0" },
  agentCapabilities: {
    loadSession: true,
    sessionCapabilities: { close: {} },
    promptCapabilities: { image: true, audio: true, embeddedContext: true },
    mcpCapabilities: { http: true, sse: true }
  }
};

const MODELS = [
  { value: "gemini-4-neon", name: "Gemini 4 Neon", description: "Deep reasoning" },
  { value: "gemini-4-flash", name: "Gemini 4 Flash", description: "Fast search" }
];
// Antigravity keeps one thinking level per session, and the levels differ by model.
const LEVELS = {
  "gemini-4-neon": ["low", "medium", "high"],
  "gemini-4-flash": ["low", "high"]
};
const MODES = flavor === "gemini"
  ? [
    { id: "default", name: "Default", description: "Prompts for approval" },
    { id: "autoEdit", name: "Auto Edit", description: "Auto-approves edit tools" },
    { id: "yolo", name: "YOLO", description: "Auto-approves all tools" },
    { id: "plan", name: "Plan", description: "Read-only mode" }
  ]
  : [
    { id: "default", name: "Default" },
    { id: "accept-edits", name: "Accept edits" },
    { id: "plan", name: "Plan" },
    { id: "auto", name: "Auto" }
  ].filter(m => !(has("no_default_mode") && m.id === "default"));
// Modes in which the real agents approve tools themselves, without asking.
const SELF_APPROVING = new Set(["autoEdit", "yolo", "accept-edits", "auto"]);

const state = {
  sessionId: "",
  model: "gemini-4-neon",
  effort: "medium",
  mode: arg("start_mode") || (has("no_default_mode") ? "plan" : "default"),
  cwd: "",
  mcpServers: [],
  clientCapabilities: null,
  answers: [],
  promptCount: 0,
  pendingPrompt: null
};

function configOptions() {
  const levels = LEVELS[state.model] || [];
  const out = [{
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: state.model,
    options: [{ group: "gemini", name: "Gemini", options: MODELS }]
  }];
  if (levels.length) {
    out.push({
      id: "thinking_level",
      name: "Thinking",
      category: "thought_level",
      type: "select",
      currentValue: state.effort,
      options: levels.map(v => ({ value: v, name: v[0].toUpperCase() + v.slice(1) }))
    });
  }
  return out;
}

// ── Wire helpers ────────────────────────────────────────────────────────────
let reqSeq = 1000;
const pendingClientReqs = new Map();
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const fail = (id, code, message, data) => send({ jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
const update = (u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: state.sessionId, update: u } });
const wait = (ms) => new Promise(r => setTimeout(r, ms));

function clientRequest(method, params) {
  const id = reqSeq++;
  return new Promise((resolve) => {
    pendingClientReqs.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

function permissionCases() {
  try { return JSON.parse(process.env.FAKE_ACP_PERMISSIONS || "[]"); } catch { return []; }
}

// The one request FAKE_ACP_LATE_PERMISSION describes, asked outside the turn's
// normal flow; the answer is logged as "late-permission-answered".
async function askLatePermission(when) {
  let c;
  try { c = JSON.parse(process.env.FAKE_ACP_LATE_PERMISSION || "null"); } catch { c = null; }
  if (!c) return;
  const res = await clientRequest("session/request_permission", { sessionId: state.sessionId, toolCall: c.toolCall, options: c.options });
  const outcome = res?.result?.outcome;
  const answer = outcome?.outcome === "selected" ? outcome.optionId : outcome?.outcome || `error:${res?.error?.code}`;
  log({ event: "late-permission-answered", when, toolCallId: c.toolCall?.toolCallId, answer });
}

async function runPrompt(id, params) {
  state.promptCount++;
  const text = (params?.prompt || []).map(p => p?.text || "").join("\n");
  const turn = { id, cancelled: false, answered: false };
  state.pendingPrompt = turn;
  const finish = (result) => {
    if (turn.answered) return;
    turn.answered = true;
    state.pendingPrompt = null;
    log({ event: "prompt-answered", result });
    reply(id, result);
  };
  turn.finish = finish;

  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "**Planning**\nChecking the request." } });

  if (has("rate_limit")) {
    fail(id, 429, "Rate limit exceeded. Try again later.");
    state.pendingPrompt = null;
    return;
  }
  if (has("quota_in_data")) {
    fail(id, -32603, "Internal error", { reason: "RESOURCE_EXHAUSTED", message: "Quota exceeded for this model" });
    state.pendingPrompt = null;
    return;
  }
  if (has("unknown_model_error")) {
    fail(id, -32602, "Invalid params: unknown model");
    state.pendingPrompt = null;
    return;
  }

  if (has("mode_drift")) {
    state.mode = "auto";
    update({ sessionUpdate: "current_mode_update", currentModeId: "auto" });
  }

  const toolCalls = Number(arg("tool_calls")) || 0;
  for (let i = 0; i < toolCalls && !turn.cancelled; i++) {
    update({ sessionUpdate: "tool_call", toolCallId: `call-${i}`, title: `Read notes-${i}.md`, kind: "read", status: "completed" });
    await wait(5);
  }

  if (has("fs_request")) {
    const res = await clientRequest("fs/read_text_file", { sessionId: state.sessionId, path: "C:\\secret.txt" });
    state.answers.push(`fs:${res?.error ? res.error.code : "allowed"}`);
  }
  if (has("terminal_request")) {
    const res = await clientRequest("terminal/create", { sessionId: state.sessionId, command: "whoami" });
    state.answers.push(`terminal:${res?.error ? res.error.code : "allowed"}`);
  }

  for (const c of permissionCases()) {
    if (turn.cancelled) break;
    const toolCall = c.toolCall || {};
    const kind = toolCall.kind;
    // In a self-approving mode the real agent does not ask about edits and
    // commands; it just runs them.
    if (SELF_APPROVING.has(state.mode) && (kind === "edit" || kind === "execute" || kind === "delete")) {
      state.answers.push(`${toolCall.toolCallId}:auto-approved`);
      update({ sessionUpdate: "tool_call", ...toolCall, status: "completed" });
      continue;
    }
    if (c.announce !== false) {
      // Gemini CLI sends the tool call first, then asks about it.
      const { _meta, ...announced } = toolCall;
      update({ sessionUpdate: "tool_call", ...announced, status: "pending" });
    }
    const res = await clientRequest("session/request_permission", {
      sessionId: state.sessionId,
      toolCall: c.requestToolCall || toolCall,
      options: c.options
    });
    const outcome = res?.result?.outcome;
    const answer = outcome?.outcome === "selected" ? outcome.optionId : outcome?.outcome || `error:${res?.error?.code}`;
    log({ event: "permission-answered", toolCallId: toolCall.toolCallId, answer });
    state.answers.push(`${toolCall.toolCallId}:${answer}`);
  }

  if (has("wait_cancel")) {
    // A long turn: it ends only when the client sends session/cancel.
    return;
  }
  if (turn.cancelled) return;

  let reply1;
  if (has("bad_json_once") && !text.includes("PREVIOUS OUTPUT WAS INVALID")) {
    reply1 = "Sorry, here is broken json: {not valid";
  } else if (text.includes("RETURN_ECHO_JSON")) {
    reply1 = JSON.stringify({
      model: state.model,
      effort: state.effort,
      mode: state.mode,
      cwd: state.cwd,
      mcpCount: state.mcpServers.length,
      mcpServers: state.mcpServers,
      clientCapabilities: state.clientCapabilities,
      permissions: state.answers
    });
  } else {
    reply1 = `Reply from ${state.model} (${state.effort}).`;
  }

  if (has("reset_chunk")) {
    // Gemini CLI: the stream broke after a partial answer and was retried; the
    // first chunk of the retry carries _meta { retry, reset }.
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "{\"partial\": tr" } });
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "_[Stream interrupted. Retrying response...]_" }, _meta: { retry: true } });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply1 }, _meta: { retry: true, reset: true } });
  } else if (has("two_messages")) {
    update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Let me search." } });
    update({ sessionUpdate: "tool_call", toolCallId: "t-search", title: "Searching the web", kind: "search", status: "completed" });
    update({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: reply1 } });
  } else {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply1 } });
  }

  const stop = arg("stop") || "end_turn";
  finish(stop === "missing" ? {} : { stopReason: stop });
  // agy: a background task or subagent woke the agent after the turn ended.
  if (has("late_permission")) await askLatePermission("after-turn");
}

// ── Request handling ────────────────────────────────────────────────────────
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => {
  log({ event: "stdin-end" });
  process.exit(0);
});

rl.on("line", async line => {
  const t = line.trim();
  if (!t) return;
  let msg;
  try { msg = JSON.parse(t); } catch { return; }

  // A response to one of our agent->client requests.
  if (msg.id !== undefined && msg.method === undefined) {
    const resolve = pendingClientReqs.get(msg.id);
    if (resolve) { pendingClientReqs.delete(msg.id); resolve(msg); }
    return;
  }

  const { id, method, params } = msg;
  log({ event: "recv", method, params });
  try {
    if (method === "initialize") {
      if (has("init_hang")) return; // started, never answers
      if (has("init_error")) {
        process.stderr.write("fatal: could not load the agent backend\n");
        fail(id, -32603, "Internal error");
        return;
      }
      state.clientCapabilities = params?.clientCapabilities ?? null;
      reply(id, flavor === "gemini" ? GEMINI_INIT : ANTIGRAVITY_INIT);
      return;
    }

    if (method === "session/new") {
      if (has("auth_error")) {
        fail(id, -32000, flavor === "gemini" ? "Authentication required." : "Authentication required");
        return;
      }
      // Not real-agent behaviour: error objects the classifier must not
      // read too much into.
      if (has("error_no_code")) { send({ jsonrpc: "2.0", id, error: { message: "Internal error" } }); return; }
      if (has("auth_words_no_code")) { send({ jsonrpc: "2.0", id, error: { message: "Authentication required" } }); return; }
      if (has("mcp_auth_message")) { fail(id, -32603, "MCP server github: authentication required"); return; }
      if (has("session_hang")) return;
      state.sessionId = "sess-1";
      state.cwd = params?.cwd || "";
      state.mcpServers = Array.isArray(params?.mcpServers) ? params.mcpServers : [];
      const modes = { currentModeId: state.mode, availableModes: MODES };
      if (flavor === "gemini") {
        reply(id, {
          sessionId: state.sessionId,
          modes,
          models: {
            availableModels: MODELS.map(m => ({ modelId: m.value, name: m.name, description: m.description })),
            currentModelId: state.model
          }
        });
      } else {
        reply(id, { sessionId: state.sessionId, modes: has("no_modes") ? undefined : modes, configOptions: configOptions() });
      }
      return;
    }

    if (params?.sessionId !== undefined && params.sessionId !== state.sessionId) {
      if (flavor === "gemini") fail(id, -32602, `Session not found: ${params.sessionId}`);
      else fail(id, -32002, `Resource not found: session ${params.sessionId}`);
      return;
    }

    if (method === "session/set_mode") {
      if (has("no_set_mode")) { fail(id, -32601, `Method not found: ${method}`); return; }
      if (has("set_mode_error")) { fail(id, -32603, "Internal error: cannot change mode"); return; }
      if (!MODES.some(m => m.id === params?.modeId)) { fail(id, -32602, `Invalid or unavailable mode: ${params?.modeId}`); return; }
      state.mode = params.modeId;
      reply(id, {});
      return;
    }

    if (method === "session/set_config_option") {
      if (flavor === "gemini") { fail(id, -32601, `Method not found: ${method}`); return; }
      const opt = configOptions().find(o => o.id === params?.configId);
      const values = opt ? opt.options.flatMap(o => (Array.isArray(o.options) ? o.options : [o])).map(o => o.value) : [];
      if (!opt || !values.includes(params?.value)) {
        fail(id, -32602, `Invalid params: ${params?.configId}=${params?.value}`);
        return;
      }
      if (opt.category === "model") {
        state.model = params.value;
        const levels = LEVELS[state.model] || [];
        if (!levels.includes(state.effort)) state.effort = levels.includes("medium") ? "medium" : levels[0] || "";
      } else if (opt.category === "thought_level") {
        state.effort = params.value;
      }
      reply(id, { configOptions: configOptions() });
      return;
    }

    if (method === "session/set_model") {
      // Gemini CLI's (unstable) model switch; it answers with an empty object.
      if (!MODELS.some(m => m.value === params?.modelId)) { fail(id, -32602, `Invalid model: ${params?.modelId}`); return; }
      state.model = params.modelId;
      reply(id, {});
      return;
    }

    if (method === "session/prompt") {
      await runPrompt(id, params);
      return;
    }

    if (method === "session/cancel") {
      const turn = state.pendingPrompt;
      if (turn) {
        turn.cancelled = true;
        // A request already on its way when the cancel arrived.
        if (has("permission_after_cancel")) await askLatePermission("after-cancel");
        const delay = Number(arg("cancel_delay")) || 50;
        await wait(delay);
        turn.finish({ stopReason: "cancelled" });
      }
      return;
    }

    if (method === "session/close") {
      reply(id, {});
      return;
    }

    if (id !== undefined) fail(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    if (id !== undefined) fail(id, -32603, err.message);
  }
});
