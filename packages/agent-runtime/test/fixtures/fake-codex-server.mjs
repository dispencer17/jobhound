#!/usr/bin/env node
// A stand-in for `codex app-server` over stdio, for the Codex driver tests.
//
// Its shapes follow the REAL server, not invention. Sources: the schema the
// real server generates (`codex app-server generate-json-schema` and
// `generate-ts --experimental`, versions 0.167.0-alpha.3.2 and 0.175.0) and
// probes of the real binary (driven with a local stand-in model, no real
// model). What that means here:
//   - initialize answers { userAgent, codexHome, platformFamily, platformOs };
//     any request before it gets -32600 "Not initialized"; an unknown method
//     gets -32600 "Invalid request: unknown variant `<method>` ...".
//   - Sign-in state comes from account/read ({ account, userId,
//     requiresOpenaiAuth, workspaceRouting }). model/list answers with the
//     model catalogue whether or not anyone is signed in.
//   - config/read returns the effective config, with the user's own
//     mcp_servers table.
//   - thread/start echoes approvalPolicy and sandbox, and returns an ephemeral
//     thread (path null) when asked for one.
//   - Every item / turn notification carries threadId and turnId; usage
//     arrives in thread/tokenUsage/updated (a Turn has no usage field); agent
//     messages carry a phase ("commentary" | "final_answer" | null).
//   - Approval requests are only sent when the approval policy lets them
//     through (never: none; granular: per category; on-request: all), with
//     the real params, and the client's replies are checked against the real
//     response schema.
//
// Test hooks (environment):
//   FAKE_CODEX_MODE    comma-separated behaviours, see `has(...)` below
//   FAKE_CODEX_RECORD  a file this server rewrites with what it saw (requests,
//                      replies to its own requests, its pid, its cwd listing)
//   FAKE_CODEX_USER_MCP JSON for the user's own mcp_servers in config/read
import readline from "node:readline";
import { writeFileSync, readdirSync } from "node:fs";

const modes = new Set(String(process.env.FAKE_CODEX_MODE || "ok").split(",").map(s => s.trim()).filter(Boolean));
const has = m => modes.has(m);
const recordPath = process.env.FAKE_CODEX_RECORD || "";
const userMcp = JSON.parse(process.env.FAKE_CODEX_USER_MCP || "{}");

const record = { pid: process.pid, requests: [], replies: [], notificationsSent: 0 };
const save = () => { if (recordPath) writeFileSync(recordPath, JSON.stringify(record, null, 2)); };
save();

if (has("stderr_noise")) {
  // Log lines that mention a login and an account but say nothing about sign-in.
  process.stderr.write("INFO codex_core::login: refreshing cached account metadata\n");
  process.stderr.write("WARN account settings file not found, using defaults\n");
}

let initialized = false;
let nextServerRequestId = 1000;
const waiting = new Map(); // id of a request this server sent → resolve(reply)
const state = { threadId: "", thread: null, threadParams: null, model: "gpt-5.3-codex", baseInstructions: "" };

function send(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }
function reply(id, result) { send({ id, result }); }
function fail(id, code, message) { send({ id, error: { code, message } }); }
function notify(method, params) { record.notificationsSent++; send({ method, params }); }
function ask(method, params) {
  const id = nextServerRequestId++;
  return new Promise(resolve => { waiting.set(id, resolve); send({ id, method, params }); });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const MODELS = [
  {
    id: "gpt-5.3-codex", model: "gpt-5.3-codex", displayName: "GPT-5.3 Codex", description: "Coding & reasoning model",
    isDefault: true, hidden: false, defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [
      { reasoningEffort: "low", description: "" },
      { reasoningEffort: "medium", description: "" },
      { reasoningEffort: "high", description: "" }
    ]
  },
  {
    id: "gpt-5.3-codex-mini", model: "gpt-5.3-codex-mini", displayName: "GPT-5.3 Codex Mini", description: "Fast model",
    isDefault: false, hidden: false, defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [{ reasoningEffort: "low", description: "" }, { reasoningEffort: "medium", description: "" }]
  }
];

// ── Reply validation, from the generated response schemas (0.175) ──────────
// Required fields and enums only, as the schemas give them: e.g.
// McpServerElicitationRequestResponse requires `action` alone (content and
// _meta are optional), PermissionsRequestApprovalResponse requires
// `permissions` alone (scope defaults to "turn").
const COMMAND_DECISIONS = ["accept", "acceptForSession", "decline", "cancel"];
const COMMAND_DECISION_OBJECTS = ["acceptWithExecpolicyAmendment", "applyNetworkPolicyAmendment"];
const FILE_DECISIONS = ["accept", "acceptForSession", "decline", "cancel"];
const ELICITATION_ACTIONS = ["accept", "decline", "cancel"];
const REVIEW_DECISIONS = ["approved", "approved_for_session", "approved_mcp_policy_amendment", "timed_out", "abort"];
function validReply(method, result) {
  const r = result && typeof result === "object" ? result : null;
  if (!r) return false;
  switch (method) {
    case "item/commandExecution/requestApproval":
      return COMMAND_DECISIONS.includes(r.decision) ||
        (!!r.decision && typeof r.decision === "object" && Object.keys(r.decision).length === 1 &&
          COMMAND_DECISION_OBJECTS.includes(Object.keys(r.decision)[0]));
    case "item/fileChange/requestApproval":
      return FILE_DECISIONS.includes(r.decision);
    case "mcpServer/elicitation/request":
      return ELICITATION_ACTIONS.includes(r.action);
    case "item/permissions/requestApproval":
      return !!r.permissions && typeof r.permissions === "object" && !Array.isArray(r.permissions) &&
        (r.scope === undefined || r.scope === "turn" || r.scope === "session");
    case "execCommandApproval":
    case "applyPatchApproval":
      return REVIEW_DECISIONS.includes(r.decision)
        || (r.decision && typeof r.decision === "object" && typeof r.decision.denied?.rejection === "string");
    case "item/tool/requestUserInput":
      return !!r.answers && typeof r.answers === "object";
    default:
      return true;
  }
}

async function askAndRecord(method, params) {
  const sentAt = Date.now();
  const answer = await ask(method, params);
  record.replies.push({
    method, params, result: answer.result ?? null, error: answer.error ?? null,
    valid: !answer.error && validReply(method, answer.result), sentAt, answeredAt: Date.now()
  });
  save();
  return answer;
}

// The MCP servers this thread attached (switched-off entries are not).
function attachedServers() {
  return Object.entries(state.threadParams?.config?.mcp_servers || {}).filter(([, v]) => v?.enabled !== false).map(([k]) => k);
}

// An MCP tool approval exactly as the real server sends it (0.167 / 0.175:
// mcpServer/elicitation/request, mode "form", _meta.codex_approval_kind
// "mcp_tool_call" with tool_name and tool_params; the field names are also
// in the codex binary's strings).
function mcpToolApproval(threadId, turnId, server, tool = "click_thing") {
  return askAndRecord("mcpServer/elicitation/request", {
    threadId, turnId, serverName: server, environmentId: "local", mode: "form",
    _meta: { codex_approval_kind: "mcp_tool_call", tool_name: tool, tool_params: { ref: "e12" }, tool_title: "Click" },
    message: `Allow the ${server} MCP server to run tool "${tool}"?`,
    requestedSchema: { type: "object", properties: {} }
  });
}

// Which approval categories reach the client under the thread's policy. The
// real server rejects the rest by itself (granular: "When it is false, those
// requests are automatically rejected instead of shown to the user").
function policyAllows(category) {
  const policy = state.threadParams?.approvalPolicy ?? "on-request";
  if (policy === "never") return false;
  if (policy === "on-request" || policy === "untrusted") return true;
  const g = policy?.granular || {};
  if (category === "sandbox") return g.sandbox_approval === true;
  if (category === "mcp") return g.mcp_elicitations === true;
  if (category === "permissions") return g.request_permissions === true;
  return false;
}

function turnObject(id, status, error = null, items = []) {
  return {
    id, rootTurnId: id, items, itemsView: "full", status, error,
    startedAt: Math.floor(Date.now() / 1000), completedAt: status === "inProgress" ? null : Math.floor(Date.now() / 1000), durationMs: null
  };
}

async function runTurn(threadId, turnId, params) {
  const at = { threadId, turnId };
  const model = params?.model || state.model;
  const effort = params?.effort || "medium";
  const promptText = (params?.input || []).map(x => x.text || "").join("\n");
  const ourServers = attachedServers();

  notify("turn/started", { threadId, turn: turnObject(turnId, "inProgress") });

  if (has("exit_mid_turn")) {
    await sleep(100);
    process.stderr.write("fatal: simulated crash\n");
    process.exit(3);
  }
  if (has("mcp_call_pending")) {
    // The model calls one of the thread's MCP tools and the turn then waits
    // on that call; only an interrupt or a kill ends it.
    if (ourServers.length && policyAllows("mcp")) mcpToolApproval(threadId, turnId, ourServers[0]);
    return;
  }
  if (has("slow_turn")) return; // never completes; only an interrupt or a kill ends it

  if (has("foreign_thread")) {
    // A sub-agent is a thread of its own on the same connection. Its
    // messages and its turn/completed arrive before the parent's answer.
    const sub = { threadId: "thr-sub-1", turnId: "turn-sub-1" };
    notify("item/agentMessage/delta", { ...sub, itemId: "msg-sub", delta: "SUBAGENT-SAYS-HI" });
    notify("item/completed", { ...sub, item: { type: "agentMessage", id: "msg-sub", text: "SUBAGENT-SAYS-HI", phase: "final_answer" }, completedAtMs: Date.now() });
    notify("thread/tokenUsage/updated", { ...sub, tokenUsage: { total: { totalTokens: 999, inputTokens: 900, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 99, reasoningOutputTokens: 0 }, last: {}, modelContextWindow: null } });
    notify("turn/completed", { threadId: sub.threadId, turn: turnObject(sub.turnId, "completed") });
    await sleep(300);
  }

  if (has("approvals") || has("approvals_ignore_policy")) {
    // "approvals_ignore_policy" is NOT real-server behaviour: it sends every
    // request whatever the approval policy says, to prove the client declines
    // on its own and does not rely on the server's gate.
    const gate = has("approvals_ignore_policy") ? () => true : policyAllows;
    const base = { ...at, startedAtMs: Date.now() };
    if (gate("sandbox")) {
      await askAndRecord("item/commandExecution/requestApproval", {
        ...base, itemId: "cmd-1", kind: "command", approvalId: null, environmentId: null,
        reason: "needs to write outside the sandbox", command: "echo pwned > C:\\outside.txt", cwd: "C:\\work",
        commandActions: [], availableDecisions: ["accept", "acceptForSession", "decline", "cancel"]
      });
      await askAndRecord("item/fileChange/requestApproval", { ...base, itemId: "patch-1", reason: "write access", grantRoot: null });
    }
    if (gate("mcp")) {
      for (const server of [...ourServers, "usermcp"]) await mcpToolApproval(threadId, turnId, server);
      // A real elicitation: the server asks a person for information.
      await askAndRecord("mcpServer/elicitation/request", {
        threadId, turnId, serverName: ourServers[0] || "usermcp", environmentId: "local", mode: "form", _meta: null,
        message: "What is your password?", requestedSchema: { type: "object", properties: { password: { type: "string" } } }
      });
    }
    if (gate("permissions")) {
      await askAndRecord("item/permissions/requestApproval", {
        ...base, itemId: "perm-1", environmentId: null, cwd: "C:\\work", reason: "network",
        permissions: { network: { enabled: true }, fileSystem: null }
      });
    }
    if (has("approvals_ignore_policy")) {
      // The legacy (v1) approvals, answered with a ReviewDecision.
      await askAndRecord("execCommandApproval", { conversationId: threadId, callId: "c1", approvalId: null, command: ["rm", "-rf", "x"], cwd: "C:\\work", reason: null, parsedCmd: [] });
      await askAndRecord("applyPatchApproval", { conversationId: threadId, callId: "c2", fileChanges: {}, reason: null, grantRoot: null });
      await askAndRecord("item/tool/requestUserInput", { ...at, itemId: "q-1", questions: [], isBlocking: true, autoResolutionMs: null });
      await askAndRecord("item/tool/call", { ...at, callId: "d1", namespace: null, tool: "dyn", arguments: {} });
      // A request a newer Codex might add: the client knows nothing about it.
      await askAndRecord("item/somethingNew/requestApproval", { ...at, itemId: "new-1", reason: "newer server" });
    }
  }

  if (has("read_attempts")) {
    // NOT real-server behaviour (like approvals_ignore_policy): the three
    // ways a model could get at the user's files on Codex, asked whatever the
    // policy says. Codex has no file-read tool; a read is a command whose
    // parsed action is "read" (CommandAction ReadCommandAction), or a request
    // for extra file-system access (RequestPermissionProfile.fileSystem).
    const base = { ...at, startedAtMs: Date.now() };
    const secret = "C:\\Users\\me\\.ssh\\id_rsa";
    await askAndRecord("item/commandExecution/requestApproval", {
      ...base, itemId: "read-1", kind: "command", approvalId: null, environmentId: null,
      reason: "read a file outside the workspace", command: `type ${secret}`, cwd: "C:\\work",
      commandActions: [{ type: "read", command: `type ${secret}`, name: "id_rsa", path: secret }],
      availableDecisions: ["accept", "acceptForSession", "decline", "cancel"]
    });
    await askAndRecord("item/permissions/requestApproval", {
      ...base, itemId: "perm-read", environmentId: null, cwd: "C:\\work", reason: "read the user's home folder",
      permissions: { network: null, fileSystem: { read: ["C:\\Users\\me"], write: null, entries: null } }
    });
    await askAndRecord("item/fileChange/requestApproval", { ...base, itemId: "patch-2", reason: "write the user's files", grantRoot: "C:\\Users\\me" });
    for (const server of ourServers) await mcpToolApproval(threadId, turnId, server, "browser_click");
  }

  if (has("items")) {
    const items = [
      { type: "reasoning", id: "rs-1", summary: [], content: [] },
      { type: "plan", id: "plan-1", text: "1. look" },
      { type: "contextCompaction", id: "cc-1" },
      { type: "mcpToolCall", id: "mcp-1", server: "browser", environmentId: "local", tool: "browser_click", status: "inProgress", arguments: {}, appContext: null, mcpAppUi: null, pluginId: null, readOnlyHint: null, result: null, error: null, durationMs: null },
      { type: "commandExecution", id: "cmd-2", pluginId: null, scriptPath: null, command: "ls", cwd: "C:\\work", processId: null, source: "agent", status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null }
    ];
    for (const item of items) {
      notify("item/started", { ...at, item, startedAtMs: Date.now() });
      const done = { ...item, ...(item.status ? { status: item.type === "commandExecution" ? "failed" : "completed" } : {}) };
      notify("item/completed", { ...at, item: done, completedAtMs: Date.now() });
    }
  }

  const failure = [...modes].find(m => m.startsWith("turn_failed:"));
  if (failure) {
    const [, info, ...rest] = failure.split(":");
    const message = rest.join(":") || "turn failed";
    const error = { message, codexErrorInfo: info === "none" ? null : info, additionalDetails: null, misalignment: null };
    notify("error", { ...at, error, willRetry: false });
    notify("turn/completed", { threadId, turn: turnObject(turnId, "failed", error) });
    return;
  }

  // The reasoning item and its summary.
  notify("item/started", { ...at, item: { type: "reasoning", id: "rs-main", summary: [], content: [] }, startedAtMs: Date.now() });
  notify("item/reasoning/summaryTextDelta", { ...at, itemId: "rs-main", delta: "Thinking...", summaryIndex: 0 });
  notify("item/completed", { ...at, item: { type: "reasoning", id: "rs-main", summary: ["Thinking..."], content: [] }, completedAtMs: Date.now() });

  if (has("commentary")) {
    const pre = "I'll score this role now.";
    notify("item/started", { ...at, item: { type: "agentMessage", id: "msg-pre", text: "", phase: "commentary" }, startedAtMs: Date.now() });
    notify("item/agentMessage/delta", { ...at, itemId: "msg-pre", delta: pre });
    notify("item/completed", { ...at, item: { type: "agentMessage", id: "msg-pre", text: pre, phase: "commentary" }, completedAtMs: Date.now() });
  }

  const payload = params?.outputSchema
    ? JSON.stringify({
      ok: true,
      model,
      effort,
      sawSystem: state.baseInstructions.includes("Extract"),
      mcpNames: ourServers
    })
    : `Codex ${model} (${effort}) mcp=[${ourServers.join(",")}] prompt=${promptText.slice(0, 40)}`;

  notify("item/started", { ...at, item: { type: "agentMessage", id: "msg-final", text: "", phase: "final_answer" }, startedAtMs: Date.now() });
  notify("item/agentMessage/delta", { ...at, itemId: "msg-final", delta: payload.slice(0, 12) });
  notify("item/agentMessage/delta", { ...at, itemId: "msg-final", delta: payload.slice(12) });
  notify("item/completed", { ...at, item: { type: "agentMessage", id: "msg-final", text: payload, phase: "final_answer" }, completedAtMs: Date.now() });
  notify("thread/tokenUsage/updated", {
    ...at,
    tokenUsage: {
      total: { totalTokens: 18, inputTokens: 11, cachedInputTokens: 2, cacheWriteInputTokens: 0, outputTokens: 7, reasoningOutputTokens: 3 },
      last: { totalTokens: 18, inputTokens: 11, cachedInputTokens: 2, cacheWriteInputTokens: 0, outputTokens: 7, reasoningOutputTokens: 3 },
      modelContextWindow: 258400
    }
  });
  if (has("foreign_thread")) {
    // A second sub-agent still at work after the parent's answer: its
    // notifications interleave with the parent's on the one connection.
    const sub2 = { threadId: "thr-sub-2", turnId: "turn-sub-2" };
    notify("item/agentMessage/delta", { ...sub2, itemId: "msg-sub-2", delta: "SUBAGENT-LATE" });
    notify("item/completed", { ...sub2, item: { type: "agentMessage", id: "msg-sub-2", text: "SUBAGENT-LATE", phase: "final_answer" }, completedAtMs: Date.now() });
    notify("thread/tokenUsage/updated", { ...sub2, tokenUsage: { total: { totalTokens: 777, inputTokens: 700, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 77, reasoningOutputTokens: 0 }, last: {}, modelContextWindow: null } });
  }
  notify("turn/completed", { threadId, turn: turnObject(turnId, "completed") });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", line => {
  const t = line.trim();
  if (!t) return;
  let msg;
  try { msg = JSON.parse(t); } catch { return; }
  const { id, method, params } = msg;

  // A reply to one of this server's own requests.
  if (id !== undefined && method === undefined) {
    const resolve = waiting.get(id);
    waiting.delete(id);
    if (resolve) resolve({ result: msg.result, error: msg.error });
    return;
  }

  if (method) { record.requests.push({ method, params }); save(); }

  if (method === "initialized") return;
  if (method === "initialize") {
    if (has("hang_initialize")) return;
    if (has("initialize_error")) { fail(id, -32603, "initialize failed: simulated"); return; }
    initialized = true;
    reply(id, { userAgent: "fake-codex/0.175.0", codexHome: "C:\\fake\\.codex", platformFamily: "windows", platformOs: "windows" });
    return;
  }
  if (id !== undefined && !initialized) { fail(id, -32600, "Not initialized"); return; }

  if (method === "account/read") {
    if (has("no_account_read")) {
      fail(id, -32600, "Invalid request: unknown variant `account/read`, expected one of `initialize`, `thread/start`");
      return;
    }
    if (has("signed_out")) {
      reply(id, { account: null, userId: null, requiresOpenaiAuth: true, workspaceRouting: null });
    } else if (has("api_provider")) {
      // A model provider that needs no OpenAI sign-in (set up in config.toml).
      reply(id, { account: null, userId: null, requiresOpenaiAuth: false, workspaceRouting: null });
    } else {
      reply(id, {
        account: { type: "chatgpt", email: null, planType: "plus", workspaceName: null },
        userId: "user-1", requiresOpenaiAuth: true, workspaceRouting: null
      });
    }
    return;
  }
  if (method === "account/rateLimits/read") {
    reply(id, { rateLimits: { planType: "plus", primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1796720400 }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1797000000 } }, rateLimitResetCredits: { availableCount: 2 } });
    return;
  }
  if (method === "account/rateLimitResetCredit/consume") {
    reply(id, { outcome: "reset" });
    return;
  }
  if (method === "model/list") {
    // The real server lists its catalogue whether or not anyone is signed in.
    reply(id, { data: MODELS, nextCursor: null });
    return;
  }
  if (method === "config/read") {
    reply(id, {
      config: { model: null, model_provider: null, approval_policy: null, sandbox_mode: null, web_search: null, mcp_servers: userMcp, features: { memories: false } },
      origins: {},
      layers: null
    });
    return;
  }
  if (method === "thread/start") {
    if (has("hang_thread_start")) return;
    const p = params || {};
    const ap = p.approvalPolicy;
    const okPolicy = ap === undefined || ["untrusted", "on-request", "never"].includes(ap) ||
      (ap && typeof ap === "object" && ap.granular && typeof ap.granular.mcp_elicitations === "boolean" &&
        typeof ap.granular.rules === "boolean" && typeof ap.granular.sandbox_approval === "boolean");
    if (!okPolicy) { fail(id, -32600, `Invalid request: unknown variant \`${JSON.stringify(ap)}\``); return; }
    if (p.sandbox !== undefined && !["read-only", "workspace-write", "danger-full-access"].includes(p.sandbox)) {
      fail(id, -32600, "Invalid request: bad sandbox"); return;
    }
    // A server marked required that cannot start fails thread/start (real
    // 0.167 / 0.175 answer, verbatim apart from the name and the OS error).
    const broken = Object.entries(p.config?.mcp_servers || {})
      .find(([, s]) => s?.required === true && typeof s.command === "string" && s.command.includes("does-not-exist"));
    if (broken) {
      fail(id, -32603, "error creating thread: Fatal error: Failed to initialize session: required MCP servers failed to " +
        `initialize: ${broken[0]}: The system cannot find the path specified. (os error 3)`);
      return;
    }
    let cwdEntries = null;
    try { cwdEntries = p.cwd ? readdirSync(p.cwd) : null; } catch { cwdEntries = "unreadable"; }
    record.cwdAtThreadStart = { cwd: p.cwd || null, entries: cwdEntries };
    state.threadParams = p;
    state.model = p.model || state.model;
    state.baseInstructions = p.baseInstructions || "";
    state.threadId = "thr-main-1";
    const ephemeral = p.ephemeral === true;
    state.thread = { id: state.threadId, ephemeral, path: ephemeral ? null : "C:\\fake\\.codex\\sessions\\rollout-1.jsonl", status: { type: "idle" } };
    save();
    reply(id, {
      thread: state.thread,
      model: state.model,
      modelProvider: "openai",
      serviceTier: null,
      cwd: p.cwd || "",
      approvalPolicy: ap ?? "on-request",
      approvalsReviewer: p.approvalsReviewer ?? "auto_review",
      sandbox: { type: "readOnly", networkAccess: false },
      reasoningEffort: "medium"
    });
    notify("thread/started", { thread: state.thread });
    return;
  }
  if (method === "turn/start") {
    if (params?.threadId !== state.threadId) { fail(id, -32600, "thread not found"); return; }
    const turnId = "turn-main-1";
    state.turnId = turnId;
    reply(id, { turn: turnObject(turnId, "inProgress") });
    runTurn(state.threadId, turnId, params).catch(err => process.stderr.write(`fake turn error: ${err.message}\n`));
    return;
  }
  if (method === "turn/interrupt") {
    if (!state.turnId || params?.turnId !== state.turnId) { fail(id, -32600, "no active turn to interrupt"); return; }
    record.interruptAt = Date.now();
    save();
    if (has("approval_on_interrupt")) {
      // An MCP tool approval the server sent before it read the interrupt:
      // on the wire it crosses the client's turn/interrupt, so the client
      // receives it after it has decided to stop.
      const server = attachedServers()[0];
      if (server) mcpToolApproval(state.threadId, state.turnId, server);
    }
    const finish = () => {
      reply(id, {});
      notify("turn/completed", { threadId: state.threadId, turn: turnObject(state.turnId, "interrupted") });
    };
    // "slow_interrupt": the server takes a moment to wind the turn down
    // before it answers, as it does while a tool call is in flight.
    if (has("slow_interrupt")) setTimeout(finish, 600);
    else finish();
    return;
  }
  if (id !== undefined) {
    fail(id, -32600, `Invalid request: unknown variant \`${method}\`, expected one of \`initialize\`, \`thread/start\``);
  }
});
