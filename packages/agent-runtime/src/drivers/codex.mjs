// OpenAI Codex (`codex app-server`) driver & adapter — runs on the user's own
// ChatGPT subscription by talking JSON-RPC over stdio to their Codex install.
//
// Every protocol fact below was taken from the real server, not from memory:
// the schema it generates (`codex app-server generate-json-schema` and
// `generate-ts --experimental`, versions 0.167.0-alpha.3.2 and 0.175.0) and
// probes of the real binary with a local stand-in model (no prompt ever
// reached a real model). In short:
//   - The server asks the client before risky actions with its own requests:
//     item/commandExecution/requestApproval and item/fileChange/requestApproval
//     (answer { decision: "accept" | "decline" | ... }), mcpServer/elicitation/request
//     (an MCP tool approval carries _meta.codex_approval_kind "mcp_tool_call";
//     answer { action, content, _meta }), item/permissions/requestApproval
//     (answer { permissions, scope }), and the legacy execCommandApproval /
//     applyPatchApproval (answer { decision: ReviewDecision }).
//   - Every item / turn notification carries the threadId it belongs to;
//     sub-agents are threads of their own on the same connection.
//   - Sign-in state is reported by account/read ({ account, requiresOpenaiAuth });
//     model/list answers with or without a sign-in.
//   - Thread config is merged over the user's ~/.codex/config.toml, so whatever
//     the user configured (MCP servers, plugins, apps, sub-agents, an approval
//     reviewer model) is attached unless the thread switches it off.
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { JsonRpcStdioClient, JsonRpcError } from "../transport/jsonrpc-stdio.mjs";
import { locateBinary, defaultCliDirs, subfoldersNewestFirst, cleanEnv } from "../binary.mjs";
import {
  RuntimeError,
  normalizeModel,
  normalizeMcpServers,
  decidePermission,
  createDeferred,
  PERMISSION_POLICIES
} from "../contracts.mjs";
import { structuredPromptEnvelope } from "../json.mjs";
import { codexSpend, reportSpend } from "../spend.mjs";
import { codexLimits, codexResetOutcome } from "../limits.mjs";

const PROVIDER = "codex";
// A pay-as-you-go key would bill the API instead of the ChatGPT subscription.
const API_KEY_VARS = Object.freeze(["OPENAI_API_KEY"]);
const CLIENT_INFO = { name: "job-hound-agent-runtime", title: "Job Hound Agent Runtime", version: "0.1.0" };

/**
 * The tool names this driver puts in a decidePermission() request for Codex's
 * built-in actions, and so the names a host lists in allowBuiltinTools to let
 * one in. Codex's approval requests name the kind of action, not a model-facing
 * tool, so these are the protocol's own item types.
 *   shell       — running a command (item/commandExecution/requestApproval)
 *   fileChange  — editing files (item/fileChange/requestApproval)
 *   webSearch   — the hosted web search tool (decided once, when the thread starts)
 *   permissions — extra sandbox permissions (only "allow-all" grants these)
 */
export const CODEX_BUILTIN_TOOLS = Object.freeze({
  shell: "commandExecution",
  fileChange: "fileChange",
  webSearch: "webSearch",
  permissions: "permissions"
});

// Codex features that hand the model a tool or reach beyond this run: the
// user's ChatGPT apps and plugins, sub-agents, goals, the in-app browser,
// computer use, image tools, memories, the user's own lifecycle hooks, and a
// reviewer model that answers approval requests instead of the client
// ("Eligible OpenAI sessions default to auto_review"). All are switched off for
// an isolated run. A name a given Codex version does not know is ignored by it
// with a warning (checked on 0.167 and 0.175), so the list can be generous.
const ISOLATION_FEATURES = Object.freeze({
  multi_agent: false,
  multi_agent_v2: false,
  goals: false,
  apps: false,
  plugins: false,
  browser_use: false,
  computer_use: false,
  in_app_browser: false,
  image_generation: false,
  view_image: false,
  sleep_tool: false,
  tool_suggest: false,
  skill_search: false,
  memories: false,
  hooks: false,
  request_permissions_tool: false,
  guardian_approval: false,
  // On by default: when a prompt mentions a skill whose MCP servers are not
  // installed, Codex offers to "Install and enable the missing MCP servers in
  // your global config". A job posting's text is enough to mention one.
  skill_mcp_dependency_install: false,
  // MCP tool approvals must arrive as mcpServer/elicitation/request, the one
  // shape this driver answers, whatever the user set.
  tool_call_mcp_elicitation: true
});

// Item types that are a tool being used. Everything else (reasoning, plan,
// agent / user messages, context compaction, review mode, sub-agent activity)
// is not reported as a tool call.
const TOOL_ITEM_TYPES = new Set([
  "commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall",
  "collabAgentToolCall", "webSearch", "imageGeneration", "imageView"
]);

// Narrow on purpose: only words that can mean nothing but "not signed in", and
// only ever matched against the server's own error message, never stderr
// (a log line mentioning an account or a login says nothing about sign-in).
const AUTH_RE = /\b401\b|unauthori[sz]ed|not (?:logged|signed) in|(?:log|sign)(?:ged)?[ -]?in again/i;
const RATE_RE = /\b429\b|rate[ -]?limit|usage limit/i;

const RATE_LIMIT_INFOS = new Set([
  "usageLimitExceeded", "rateLimitExceeded", "sessionBudgetExceeded",
  "apiKeySpendLimitExceeded", "projectSpendLimitExceeded", "organizationSpendLimitExceeded"
]);

function errorInfoKey(info) {
  if (typeof info === "string") return { key: info, status: null };
  if (info && typeof info === "object") {
    const key = Object.keys(info)[0] || "";
    const status = Number(info[key]?.httpStatusCode);
    return { key, status: Number.isFinite(status) ? status : null };
  }
  return { key: "", status: null };
}

function seconds(ms) {
  return Math.round(ms / 100) / 10;
}

/**
 * Turn any failure into a RuntimeError. Sign-in is judged from the protocol's
 * structured codexErrorInfo first, then from the server's own message with a
 * narrow pattern; stderr only ever goes into `detail`.
 */
function toRuntimeError(err, { stderr = "", loginHint = "", model = "" } = {}) {
  if (err instanceof RuntimeError) return err;
  const message = String(err?.message || "");
  const detail = [message, stderr ? `stderr: ${stderr}` : ""].filter(Boolean).join(" | ");
  const make = (text, kind) => new RuntimeError(text, { kind, provider: PROVIDER, detail, ...(err instanceof Error ? { cause: err } : {}) });

  if (err?.cancelled) return make("cancelled", "cancelled");

  const { key, status } = errorInfoKey(err?.codexErrorInfo);
  if (key === "unauthorized" || status === 401) {
    return make(`Codex isn't signed in, or its sign-in has expired. ${loginHint}`.trim(), "auth");
  }
  if (RATE_LIMIT_INFOS.has(key) || status === 429) {
    return make("Your ChatGPT / Codex subscription hit a usage limit — try again later or switch models.", "rate_limit");
  }
  if (key === "modelNotFound") {
    return make(`Codex does not offer the model ${model ? `"${model}"` : "that was asked for"}. Pick a model from the current list.`, "model");
  }

  // Only messages the server wrote about this request are read for meaning.
  // A message carrying stderr (a process that exited) never is. A structured
  // codexErrorInfo other than "other" has already said what this is.
  const fromServer = err instanceof JsonRpcError || err?.fromTurn === true;
  if ((!key || key === "other") && fromServer) {
    if (AUTH_RE.test(message)) return make(`Codex isn't signed in. ${loginHint}`.trim(), "auth");
    if (RATE_RE.test(message)) {
      return make("Your ChatGPT / Codex subscription hit a usage limit — try again later or switch models.", "rate_limit");
    }
  }
  const rpcTimeout = /^JSON-RPC timeout after (\d+)ms waiting for (\S+)/.exec(message);
  if (rpcTimeout) {
    return make(`Codex did not answer ${rpcTimeout[2]} within ${seconds(Number(rpcTimeout[1]))} s.`, "timeout");
  }
  // The transport's own words for a process that died or never started.
  if (/^process exited \(/.test(message)) return make(`Codex stopped unexpectedly: ${message}`, "provider");
  if (/^failed to start /.test(message)) return make(`Could not start Codex: ${message}`, "provider");
  return make(message || "Codex request failed", "provider");
}

function processGoneError(info, stderr) {
  const how = info?.error
    ? info.error.message
    : `exit code ${info?.code ?? "none"}${info?.signal ? `, signal ${info.signal}` : ""}`;
  return new RuntimeError(
    `Codex stopped unexpectedly (${how})${stderr ? `: ${stderr}` : "."}`,
    { kind: "provider", provider: PROVIDER, detail: stderr || "" }
  );
}

// True when the server answered that it has no such method. The real server
// answers an unknown method with -32600 "Invalid request: unknown variant `x`".
function isUnknownMethod(err, method) {
  if (!(err instanceof JsonRpcError)) return false;
  if (err.code === -32601) return true;
  return err.code === -32600 && err.message.includes(`unknown variant \`${method}\``);
}

// The caller's MCP servers as Codex thread config. Every tool call of these
// servers is put to decidePermission: "prompt" makes Codex ask for each one,
// read-only tools included (its default, "auto", runs tools marked readOnlyHint
// without asking). "required" makes thread/start fail when a server the host
// asked for does not start, instead of the run going ahead without it.
function toCodexMcpServer(s, toolTimeoutSec) {
  const common = {
    enabled: true,
    required: true,
    default_tools_approval_mode: "prompt",
    // Codex gives up on a tool call after 60 s by default; the host's
    // human-in-the-loop tools wait for a person, for hours if need be.
    tool_timeout_sec: toolTimeoutSec
  };
  if (s.type === "stdio") {
    const env = Object.fromEntries(s.env.map(e => [e.name, e.value]));
    return { command: s.command, args: s.args, ...(Object.keys(env).length ? { env } : {}), ...common };
  }
  if (s.type === "http" || s.type === "sse") {
    return { url: s.url, ...(Object.keys(s.headers || {}).length ? { http_headers: s.headers } : {}), ...common };
  }
  throw new RuntimeError(
    `Codex cannot run the in-process MCP server "${s.name}": it starts MCP servers itself, so pass a stdio command or an http url.`,
    { kind: "config", provider: PROVIDER }
  );
}

function normalizeOwnServers(mcpServers) {
  try {
    return normalizeMcpServers(mcpServers, { strict: true });
  } catch (err) {
    throw new RuntimeError(`Codex: ${err.message}.`, { kind: "config", provider: PROVIDER, cause: err });
  }
}

function toolCallName(item) {
  switch (item.type) {
    case "mcpToolCall": return `${item.server || "mcp"}.${item.tool || "tool"}`;
    case "commandExecution": return item.command || "command";
    case "dynamicToolCall": return item.namespace ? `${item.namespace}.${item.tool}` : (item.tool || item.type);
    case "collabAgentToolCall": return item.tool || item.type;
    default: return item.type;
  }
}

function toUsage(tokenUsage) {
  const t = tokenUsage?.total;
  if (!t || typeof t !== "object") return null;
  const n = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return {
    inputTokens: n(t.inputTokens),
    cachedInputTokens: n(t.cachedInputTokens),
    outputTokens: n(t.outputTokens),
    reasoningOutputTokens: n(t.reasoningOutputTokens),
    totalTokens: n(t.totalTokens)
  };
}

// The answer of a turn is its final message, not every message glued together:
// a model that uses tools first writes "commentary" messages. Phase is not
// always set ("callers must treat None as phase unknown"), so: the last
// final_answer, else the last message that is not commentary, else the last.
function pickFinalMessage(messages) {
  const list = messages.filter(m => typeof m.text === "string" && m.text.trim());
  const last = arr => (arr.length ? arr[arr.length - 1].text : "");
  return last(list.filter(m => m.phase === "final_answer"))
    || last(list.filter(m => m.phase !== "commentary"))
    || last(list);
}

/**
 * @param {{
 *   binary: string,
 *   args?: string[],
 *   keepApiKeys?: boolean,
 *   extraEnv?: Record<string, string>,
 *   loginHint?: string,
 *   installHint?: string,
 *   handshakeTimeoutMs?: number,
 *   requestTimeoutMs?: number,
 *   threadStartTimeoutMs?: number
 * }} opts
 */
export function createCodexAdapter({
  binary,
  args = ["app-server"],
  keepApiKeys = false,
  extraEnv = {},
  loginHint = "",
  installHint = "",
  handshakeTimeoutMs = 30000,
  requestTimeoutMs = 30000,
  // thread/start waits for the thread's MCP servers to come up.
  threadStartTimeoutMs = 120000
}) {
  // Start the app-server and do the handshake. A handshake that fails or hangs
  // stops the process before the error is passed on, with its stderr attached.
  async function openClient({ cwd, onNotification, onRequest, signal }) {
    const env = cleanEnv(keepApiKeys ? [] : API_KEY_VARS, extraEnv);
    const client = new JsonRpcStdioClient({ command: binary, args, cwd, env, onNotification, onRequest });
    try {
      await client.request("initialize", {
        clientInfo: CLIENT_INFO,
        capabilities: { experimentalApi: true }
      }, { timeoutMs: handshakeTimeoutMs, signal });
      client.notify("initialized", {});
      return client;
    } catch (err) {
      const stderr = client.stderrTail(10);
      await client.close({ graceMs: 0 });
      throw toRuntimeError(err, { stderr, loginHint });
    }
  }

  async function listModels({ signal, timeoutMs } = {}) {
    if (signal?.aborted) throw new RuntimeError("cancelled", { kind: "cancelled", provider: PROVIDER });
    const perRequest = timeoutMs > 0 ? Math.min(requestTimeoutMs, timeoutMs) : requestTimeoutMs;
    let client;
    let cwd = "";
    try {
      cwd = await mkdtemp(join(tmpdir(), "jh-codex-"));
      client = await openClient({ cwd, signal });

      // Sign-in comes from the protocol's own account call: model/list
      // answers with Codex's bundled catalogue whether or not anyone is signed in.
      let account;
      try {
        account = await client.request("account/read", { refreshToken: false }, { timeoutMs: perRequest, signal });
      } catch (err) {
        if (isUnknownMethod(err, "account/read")) {
          throw new RuntimeError(
            "This Codex version cannot report whether you are signed in (it has no account/read), " +
            `so it is not used. Update Codex. ${installHint}`.trim(),
            { kind: "provider", provider: PROVIDER, detail: err.message }
          );
        }
        throw err;
      }
      if (!account || typeof account !== "object") {
        throw new RuntimeError("Codex answered account/read with nothing, so its sign-in state is unknown.", {
          kind: "provider", provider: PROVIDER
        });
      }
      // A provider that needs no OpenAI sign-in (an API-key or self-hosted
      // provider set up in config.toml) reports requiresOpenaiAuth: false.
      const authenticated = !!account.account || account.requiresOpenaiAuth === false;

      const models = [];
      let cursor = null;
      for (let page = 0; page < 10; page++) {
        const res = await client.request("model/list", cursor ? { cursor } : {}, { timeoutMs: perRequest, signal });
        const items = Array.isArray(res?.data) ? res.data : [];
        for (const m of items) {
          const efforts = Array.isArray(m.supportedReasoningEfforts)
            ? m.supportedReasoningEfforts.map(e => typeof e === "string" ? e : (e?.reasoningEffort || "")).filter(Boolean)
            : [];
          models.push(normalizeModel({
            id: m.id || m.model,
            displayName: m.displayName || m.id || m.model,
            description: m.description || "",
            efforts,
            defaultEffort: m.defaultReasoningEffort || "",
            isDefault: !!m.isDefault,
            capabilities: { webSearch: true, mcp: true, structuredOutput: true }
          }, PROVIDER));
        }
        cursor = res?.nextCursor || null;
        if (!cursor) break;
      }
      const usable = models.filter(m => m.id);
      if (!authenticated) {
        return { authenticated: false, models: usable, error: `Codex isn't signed in. ${loginHint}`.trim() };
      }
      return { authenticated: true, models: usable };
    } catch (err) {
      throw toRuntimeError(err, { stderr: client?.stderrTail(8) || "", loginHint });
    } finally {
      if (client) await client.close();
      if (cwd) await rm(cwd, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
  }

  /**
   * One thread with one turn. `policy` etc. decide everything the model may
   * do: what is attached to the thread, and the answer to every request the
   * server sends.
   */
  async function runTurn({
    model = "",
    effort = "",
    system = "",
    prompt,
    outputSchema = undefined,
    ownServers = [],
    mcpServerNames = [],
    allowBuiltinTools = [],
    policy,
    permissionHandler = null,
    webSearch = true,
    forcedApprovalPolicy,
    cwd = "",
    timeoutMs = 600000,
    maxTurns = 0,
    signal,
    onEvent,
    onSpend
  }) {
    if (signal?.aborted) throw new RuntimeError("cancelled", { kind: "cancelled", provider: PROVIDER });

    const emit = ev => { if (onEvent) try { onEvent(ev); } catch { /* isolate */ } };

    // Once the call is being stopped (cancel, time limit) or is over, nothing
    // more is approved: a request that crosses the user's cancel, or a
    // handler that says yes a moment after it, would otherwise let a tool run
    // in a run the user already stopped. The process is kept for up to 2 s
    // after turn/interrupt, so a late "accept" would still reach Codex.
    const stop = new AbortController();
    const refusal = () => ({ allow: false, message: "Denied: the run was stopped." });
    const stopped = new Promise(resolve => stop.signal.addEventListener("abort", () => resolve(refusal()), { once: true }));
    const decide = async request => {
      if (stop.signal.aborted) return refusal();
      const full = { provider: PROVIDER, server: null, input: null, ...request };
      const verdict = await Promise.race([
        decidePermission({ policy, allowBuiltinTools, mcpServerNames, handler: permissionHandler, request: full }),
        stopped
      ]);
      if (stop.signal.aborted) return refusal();
      // No Codex reply can carry new arguments (an MCP approval's `content` is
      // a form's answer, not the tool's input), so "yes, with this input
      // instead" would run the ORIGINAL call. Refuse it, as the ACP driver does.
      if (verdict.allow && verdict.updatedInput && JSON.stringify(verdict.updatedInput) !== JSON.stringify(full.input)) {
        return { allow: false, message: "Denied: the permission handler changed the tool input, which Codex cannot pass on." };
      }
      return verdict;
    };

    let client;
    let privateDir = "";
    let threadId = "";
    let turnId = "";
    let exitInfo = null;
    let stopCause = null;            // "cancelled" | "timeout" | "max_turns" once the call is being stopped
    let toolCalls = 0;               // tool items our turn has started, for maxTurns
    let interrupting = null;
    let tokenUsage = null;
    let modelUsed = model;
    let finished = false, signedOut = false;
    let lastTurnError = null;
    const messages = [];             // agentMessage items of our turn, in order
    const deltas = new Map();        // itemId → streamed text, fallback only
    const completions = new Map();   // turnId → Turn, for turn/completed of our thread
    // Settled by our turn/completed, a process exit, a cancel or the time
    // limit. Created handled, so a cancel before anyone awaits it is harmless.
    const turn = createDeferred();

    const settleIfDone = () => {
      if (!turnId) return;
      const done = completions.get(turnId);
      if (!done) return;
      if (done.status === "completed") { turn.resolve(done); return; }
      if (done.status === "interrupted" && stopCause) return; // our own cancel; already rejected
      const error = done.error || lastTurnError;
      const why = done.status === "failed"
        ? (error?.message || "Codex reported that the turn failed.")
        : `Codex stopped the turn before it finished (${done.status || "no status"}).`;
      turn.reject(Object.assign(new Error(why), { fromTurn: true, codexErrorInfo: error?.codexErrorInfo ?? null }));
    };

    const onNotification = (method, params) => {
      // Only our own thread: a sub-agent is a thread of its own whose
      // messages and turn/completed arrive on this same connection.
      if (!threadId || !params || params.threadId !== threadId) return;
      if (turnId && typeof params.turnId === "string" && params.turnId && params.turnId !== turnId) return;

      if (method === "item/agentMessage/delta") {
        const chunk = typeof params.delta === "string" ? params.delta : "";
        if (!chunk) return;
        const id = params.itemId || "";
        deltas.set(id, (deltas.get(id) || "") + chunk);
        emit({ type: "text", text: chunk });
      } else if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
        const chunk = typeof params.delta === "string" ? params.delta : "";
        if (chunk) emit({ type: "thought", text: chunk });
      } else if (method === "item/started") {
        const item = params.item || {};
        if (TOOL_ITEM_TYPES.has(item.type)) {
          emit({ type: "tool_call", id: item.id || "", name: toolCallName(item), status: "running", raw: item });
          // Codex has no turn limit a client can set, so maxTurns is enforced
          // by counting tool calls, as the ACP driver does. That is at least
          // as strict: a model turn that uses a tool makes one call or more.
          toolCalls++;
          if (maxTurns > 0 && toolCalls > maxTurns) halt("max_turns");
        }
      } else if (method === "item/completed") {
        const item = params.item || {};
        if (item.type === "agentMessage") {
          messages.push({ id: item.id || "", text: typeof item.text === "string" ? item.text : "", phase: item.phase ?? null });
        } else if (TOOL_ITEM_TYPES.has(item.type)) {
          const failed = item.status === "failed" || item.status === "declined";
          emit({ type: "tool_call", id: item.id || "", name: toolCallName(item), status: failed ? "failed" : "completed", raw: item });
        }
      } else if (method === "thread/tokenUsage/updated") {
        if (params.tokenUsage) tokenUsage = params.tokenUsage;
      } else if (method === "error") {
        if (params.error && !params.willRetry) lastTurnError = params.error;
      } else if (method === "turn/completed") {
        const done = params.turn || {};
        if (typeof done.id === "string") completions.set(done.id, done);
        settleIfDone();
      }
    };

    // Every request the server sends is answered through decidePermission,
    // in the exact reply shape the real schema gives for that request.
    const onRequest = async (method, params) => {
      const p = params && typeof params === "object" ? params : {};
      switch (method) {
        case "item/commandExecution/requestApproval": {
          const verdict = await decide({
            kind: "shell",
            tool: CODEX_BUILTIN_TOOLS.shell,
            input: { command: p.command ?? null, cwd: p.cwd ?? null, reason: p.reason ?? null, kind: p.kind ?? "command" },
            raw: params
          });
          return { decision: verdict.allow ? "accept" : "decline" };
        }
        case "execCommandApproval": {
          const verdict = await decide({
            kind: "shell",
            tool: CODEX_BUILTIN_TOOLS.shell,
            input: { command: p.command ?? null, cwd: p.cwd ?? null, reason: p.reason ?? null },
            raw: params
          });
          return { decision: verdict.allow ? "approved" : { denied: { rejection: verdict.message } } };
        }
        case "item/fileChange/requestApproval": {
          const verdict = await decide({
            kind: "file-write",
            tool: CODEX_BUILTIN_TOOLS.fileChange,
            input: { reason: p.reason ?? null, grantRoot: p.grantRoot ?? null },
            raw: params
          });
          return { decision: verdict.allow ? "accept" : "decline" };
        }
        case "applyPatchApproval": {
          const verdict = await decide({
            kind: "file-write",
            tool: CODEX_BUILTIN_TOOLS.fileChange,
            input: { fileChanges: p.fileChanges ?? null, reason: p.reason ?? null, grantRoot: p.grantRoot ?? null },
            raw: params
          });
          return { decision: verdict.allow ? "approved" : { denied: { rejection: verdict.message } } };
        }
        case "mcpServer/elicitation/request": {
          const meta = p._meta && typeof p._meta === "object" ? p._meta : {};
          if (meta.codex_approval_kind === "mcp_tool_call") {
            const server = typeof p.serverName === "string" ? p.serverName : "";
            const toolName = typeof meta.tool_name === "string" ? meta.tool_name : "";
            const verdict = await decide({
              kind: "mcp",
              server,
              tool: `mcp__${server}__${toolName}`,
              input: meta.tool_params && typeof meta.tool_params === "object" ? meta.tool_params : null,
              raw: params
            });
            return verdict.allow
              ? { action: "accept", content: {}, _meta: null }
              : { action: "decline", content: null, _meta: null };
          }
          // A real elicitation: an MCP server asking a person to fill in a
          // form or open a URL. Nobody is here to answer it.
          return { action: "decline", content: null, _meta: null };
        }
        case "item/permissions/requestApproval": {
          const verdict = await decide({
            kind: "other",
            tool: CODEX_BUILTIN_TOOLS.permissions,
            input: { permissions: p.permissions ?? null, reason: p.reason ?? null, cwd: p.cwd ?? null },
            raw: params
          });
          const granted = {};
          if (verdict.allow && p.permissions && typeof p.permissions === "object") {
            if (p.permissions.network) granted.network = p.permissions.network;
            if (p.permissions.fileSystem) granted.fileSystem = p.permissions.fileSystem;
          }
          return { permissions: granted, scope: "turn" };
        }
        case "item/tool/requestUserInput":
          // The model asking the person a question: there is no person in
          // this run, so it gets no answers and carries on.
          return { answers: {} };
        default:
          // Tool calls of dynamic tools (none are registered), token refresh
          // for external auth, attestation, and anything newer: not supported.
          throw Object.assign(new Error(`Job Hound does not support the Codex request ${method}`), { code: -32601 });
      }
    };

    const halt = cause => {
      if (stopCause) return;
      stopCause = cause;
      if (client && !client.closed && threadId && turnId) {
        interrupting = client.request("turn/interrupt", { threadId, turnId }, { timeoutMs: 3000 }).catch(() => {});
      }
      turn.reject(Object.assign(new Error(cause), { cancelled: cause === "cancelled" }));
      stop.abort();
    };
    const onAbort = () => halt("cancelled");
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    const timer = timeoutMs > 0 ? setTimeout(() => halt("timeout"), timeoutMs) : null;
    let stopExitWatch = () => {};

    try {
      // A folder of its own: nothing to read in it, no AGENTS.md to pick up,
      // and nothing of someone else's in the way when it is removed.
      let workDir = cwd;
      if (!workDir) {
        privateDir = await mkdtemp(join(tmpdir(), "jh-codex-"));
        workDir = privateDir;
      }
      client = await openClient({ cwd: workDir, onNotification, onRequest, signal: stop.signal });
      // A process that dies mid-turn fails the call at once, with its stderr.
      stopExitWatch = client.onExit(info => {
        exitInfo = info;
        turn.reject(processGoneError(info, client.stderrTail(8)));
      });

      // What Codex attaches at thread start it never asks about again, so the
      // shared rule decides it here. Shell and file edits: by policy only —
      // each command or edit that leaves the sandbox is still put to the
      // handler as it comes. Web search: the handler is asked too, because
      // Codex never asks per search. A handler that is slow to answer must
      // not hold up a cancel or the time limit, hence the race with `turn`
      // (which only a stop or a dead process can settle before turn/start).
      const ask = (kind, tool, withHandler) => Promise.race([
        decidePermission({
          policy,
          allowBuiltinTools,
          mcpServerNames,
          handler: withHandler ? permissionHandler : null,
          request: { provider: PROVIDER, kind, server: null, tool, input: null, raw: null }
        }),
        turn.promise
      ]);
      const shell = (await ask("shell", CODEX_BUILTIN_TOOLS.shell, false)).allow;
      const fileEdits = (await ask("file-write", CODEX_BUILTIN_TOOLS.fileChange, false)).allow;
      const web = webSearch && (await ask("web", CODEX_BUILTIN_TOOLS.webSearch, true)).allow;
      const isolate = policy !== "allow-all";

      // The user's own MCP servers come from their config.toml; each one this
      // call was not given is switched off for this thread.
      let userServerNames = [];
      if (isolate) {
        let effective;
        try {
          effective = await client.request("config/read", { includeLayers: false, cwd: workDir }, { timeoutMs: requestTimeoutMs, signal: stop.signal });
        } catch (err) {
          if (stopCause) throw err;
          throw new RuntimeError(
            "Codex could not list the MCP servers in your Codex settings, so the run was stopped " +
            `rather than risk giving the model access to them: ${err?.message || err}`,
            { kind: "provider", provider: PROVIDER, detail: err?.message || "" }
          );
        }
        const configured = effective?.config?.mcp_servers;
        userServerNames = configured && typeof configured === "object" ? Object.keys(configured) : [];
        const clash = ownServers.find(s => userServerNames.includes(s.name));
        if (clash) {
          // Merging the two would keep the user's settings for that server
          // (per-tool auto-approval among them) under the host's name.
          throw new RuntimeError(
            `Your Codex settings already have an MCP server called "${clash.name}", the name this run needs for its own. ` +
            "Rename or remove that server in ~/.codex/config.toml and try again.",
            { kind: "config", provider: PROVIDER }
          );
        }
      }

      const toolTimeoutSec = timeoutMs > 0 ? Math.ceil(timeoutMs / 1000) : 7 * 24 * 3600;
      const mcp_servers = {};
      for (const name of userServerNames) mcp_servers[name] = { enabled: false };
      for (const s of ownServers) mcp_servers[s.name] = toCodexMcpServer(s, toolTimeoutSec);
      const config = {
        web_search: web ? "live" : "disabled",
        ...(isolate
          ? {
            features: { ...ISOLATION_FEATURES, shell_tool: shell, unified_exec: shell },
            // The tool that asks the person a question: no person is here.
            tools: { experimental_request_user_input: { enabled: false } }
          }
          : {}),
        ...(Object.keys(mcp_servers).length ? { mcp_servers } : {})
      };

      // The approval policy decides which requests reach onRequest at all.
      // An isolated agent run lets only MCP tool approvals through, plus
      // sandbox escalations when the host named the shell or file edits
      // (Codex gates both with sandbox_approval: "sandbox escalation approval
      // requests"); everything else the server rejects by itself. Whatever
      // does come through is still put to the shared rule one by one, so
      // naming file edits never lets a command through. "never" asks about nothing.
      const approvalPolicy = forcedApprovalPolicy
        ? forcedApprovalPolicy
        : isolate
          ? { granular: { sandbox_approval: shell || fileEdits, rules: false, skill_approval: false, request_permissions: false, mcp_elicitations: true } }
          : "on-request";

      const started = await client.request("thread/start", {
        cwd: workDir,
        ...(model ? { model } : {}),
        sandbox: "read-only",
        approvalPolicy,
        // Approval requests come to this client, never to a reviewer model.
        approvalsReviewer: "user",
        // Nothing is written to the user's Codex history.
        ephemeral: true,
        ...(system ? { baseInstructions: system } : {}),
        config
      }, { timeoutMs: threadStartTimeoutMs, signal: stop.signal });

      threadId = started?.thread?.id || "";
      modelUsed = started?.model || model;
      if (!threadId) throw new Error("Codex app-server returned no thread id");

      const turnStart = await client.request("turn/start", {
        threadId,
        input: [{ type: "text", text: prompt }],
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(outputSchema ? { outputSchema } : {})
      }, { timeoutMs: requestTimeoutMs, signal: stop.signal });

      turnId = turnStart?.turn?.id || "";
      if (!turnId) throw new Error("Codex app-server returned no turn id");
      // The turn may have finished while turn/start's answer was on its way.
      settleIfDone();

      const completed = await turn.promise;
      finished = true;
      const fromItems = Array.isArray(completed?.items)
        ? completed.items.filter(i => i?.type === "agentMessage").map(i => ({ text: i.text, phase: i.phase ?? null }))
        : [];
      const lastDelta = [...deltas.values()].filter(t => t.trim()).pop() || "";
      const text = (pickFinalMessage(messages) || pickFinalMessage(fromItems) || lastDelta).trim();
      const effortUsed = effort || (typeof started?.reasoningEffort === "string" ? started.reasoningEffort : "");
      const result = {
        text,
        stopReason: "completed",
        provider: PROVIDER,
        model: started?.model || model || "",
        ...(effortUsed ? { effort: effortUsed } : {}),
        usage: toUsage(tokenUsage)
      };
      emit({ type: "done", result });
      return result;
    } catch (err) {
      const stderr = client?.stderrTail(10) || "";
      let rerr;
      if (stopCause === "timeout") {
        rerr = new RuntimeError(`Codex did not finish within ${seconds(timeoutMs)} s.`, { kind: "timeout", provider: PROVIDER, detail: stderr });
      } else if (stopCause === "cancelled") {
        rerr = new RuntimeError("cancelled", { kind: "cancelled", provider: PROVIDER, detail: stderr });
      } else if (stopCause === "max_turns") {
        rerr = new RuntimeError(
          `Codex was stopped after ${maxTurns} tool call${maxTurns === 1 ? "" : "s"} (the maxTurns limit).`,
          { kind: "provider", provider: PROVIDER, detail: stderr }
        );
      } else if (exitInfo && !(err instanceof RuntimeError)) {
        rerr = processGoneError(exitInfo, client.stderrTail(8));
      } else {
        rerr = toRuntimeError(err, { stderr, loginHint, model });
      }
      signedOut = rerr.kind === "auth";
      emit({ type: "error", error: rerr });
      throw rerr;
    } finally {
      const models = codexSpend(tokenUsage, modelUsed);
      if (models.length || (turnId && !signedOut)) reportSpend(onSpend, { partial: !finished, models });
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      // The call is over: an approval still waiting on the handler is refused.
      stop.abort();
      stopExitWatch();
      // Give a cancel's turn/interrupt a moment to land before the process
      // goes. The wait's timer is cleared when the answer comes first, so it
      // cannot hold the host's event loop open for the rest of the 2 s.
      if (interrupting) {
        let grace = null;
        await Promise.race([interrupting, new Promise(r => { grace = setTimeout(r, 2000); })]);
        clearTimeout(grace);
      }
      if (client) await client.close();
      if (privateDir) await rm(privateDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
  }

  /**
   * One schema-constrained answer. The model gets no tool but web search (and
   * that only when asked for and the policy allows it): no shell, no file
   * edits, no sub-agents, none of the user's MCP servers, plugins or apps, a
   * read-only sandbox, an approval policy that asks about nothing (so nothing
   * is ever approved), and a new empty folder of its own. The caller's `cwd`
   * is not used for that reason.
   */
  async function structured({
    model, effort, system, prompt, schema, webSearch = false,
    permissionPolicy, timeoutMs, signal, onEvent, onSpend
  }) {
    const policy = permissionPolicy ?? (webSearch ? "allow-web" : "deny-all");
    if (policy !== "deny-all" && policy !== "allow-web") {
      throw new RuntimeError(
        `Codex structured(): permission policy must be "deny-all" or "allow-web", not ${JSON.stringify(policy)}.`,
        { kind: "config", provider: PROVIDER }
      );
    }
    // Native outputSchema, and the schema in the prompt too, so builds that
    // treat the schema loosely still answer in the right shape.
    const body = structuredPromptEnvelope({ system: "", prompt, schema });
    return runTurn({
      model,
      effort,
      system,
      prompt: body,
      outputSchema: schema,
      ownServers: [],
      mcpServerNames: [],
      allowBuiltinTools: [],
      policy,
      permissionHandler: null,
      webSearch: !!webSearch,
      forcedApprovalPolicy: "never",
      cwd: "",
      timeoutMs,
      signal,
      onEvent,
      onSpend
    });
  }

  /**
   * A tool-using agent run. What the model may do is the permission policy's
   * call (see decidePermission): under the default "allow-mcp" it gets the
   * MCP servers passed here and nothing else — no shell, no web search, no
   * sub-agents, none of the user's own MCP servers, plugins or apps — and
   * every tool call of those servers is put to the policy (and the handler)
   * before it runs. "allow-all" leaves the user's Codex setup as it is.
   */
  async function runAgent({
    model, effort, system, prompt,
    mcpServers = [],
    mcpServerNames,
    allowBuiltinTools = [],
    permissionPolicy = "allow-mcp",
    permissionHandler = null,
    cwd,
    maxTurns = 0,
    timeoutMs = 0,
    signal,
    onEvent,
    onSpend
  }) {
    if (!PERMISSION_POLICIES.includes(permissionPolicy)) {
      throw new RuntimeError(
        `Codex runAgent(): unknown permission policy ${JSON.stringify(permissionPolicy)}. Use one of: ${PERMISSION_POLICIES.join(", ")}.`,
        { kind: "config", provider: PROVIDER }
      );
    }
    const servers = normalizeOwnServers(mcpServers);
    // Under "deny-all" no tool may run, so none is attached.
    const ownServers = permissionPolicy === "deny-all" ? [] : servers;
    for (const s of ownServers) toCodexMcpServer(s, 1); // refuses what Codex cannot run, before anything starts
    return runTurn({
      model,
      effort,
      system,
      prompt,
      ownServers,
      mcpServerNames: Array.isArray(mcpServerNames) ? mcpServerNames : servers.map(s => s.name),
      allowBuiltinTools: Array.isArray(allowBuiltinTools) ? allowBuiltinTools : [],
      policy: permissionPolicy,
      permissionHandler,
      webSearch: true,
      forcedApprovalPolicy: permissionPolicy === "deny-all" ? "never" : undefined,
      cwd: cwd || "",
      timeoutMs,
      maxTurns: Number.isInteger(maxTurns) && maxTurns > 0 ? maxTurns : 0,
      signal,
      onEvent,
      onSpend
    });
  }

  // One request to a server started for it. No thread, so no tokens.
  async function ask(method, params, { signal, timeoutMs } = {}) {
    if (signal?.aborted) throw new RuntimeError("cancelled", { kind: "cancelled", provider: PROVIDER });
    let client;
    let cwd = "";
    try {
      cwd = await mkdtemp(join(tmpdir(), "jh-codex-"));
      client = await openClient({ cwd, signal });
      return await client.request(method, params, { timeoutMs: timeoutMs > 0 ? timeoutMs : requestTimeoutMs, signal });
    } catch (err) {
      if (isUnknownMethod(err, method)) {
        throw new RuntimeError("This version of Codex can't do that. Update Codex, then try again.", { kind: "config", provider: PROVIDER, detail: err.message });
      }
      throw toRuntimeError(err, { stderr: client?.stderrTail(8) || "", loginHint });
    } finally {
      if (client) await client.close();
      if (cwd) await rm(cwd, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
  }

  /** The plan's limits, and how many reset credits are banked. */
  const readLimits = async opts => codexLimits(await ask("account/rateLimits/read", undefined, opts));

  /**
   * Spend one banked reset credit. `requestId` makes it safe to try again: the
   * same id never spends a second one.
   */
  async function useResetCredit({ requestId, signal } = {}) {
    if (typeof requestId !== "string" || !requestId) throw new RuntimeError("useResetCredit(): needs a requestId.", { kind: "config", provider: PROVIDER });
    const outcome = codexResetOutcome(await ask("account/rateLimitResetCredit/consume", { idempotencyKey: requestId }, { signal }));
    if (!outcome) throw new RuntimeError("Codex did not say whether the reset was used.", { kind: "provider", provider: PROVIDER });
    return outcome;
  }

  return { providerId: PROVIDER, listModels, structured, runAgent, readLimits, useResetCredit };
}

/**
 * Where the Codex desktop app keeps its own copy of the CLI on Windows:
 * %LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe, one folder per version,
 * newest first. (The copy inside C:\Program Files\WindowsApps cannot be listed
 * by a normal user, so it is not searched.)
 */
function desktopAppDirs(env, platform) {
  if (platform !== "win32") return [];
  const localApp = env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  return subfoldersNewestFirst(join(localApp, "OpenAI", "Codex", "bin"), "codex.exe");
}

export const CodexDriver = {
  id: PROVIDER,
  displayName: "OpenAI Codex (ChatGPT Subscription)",
  shortName: "Codex",
  protocol: "codex-app-server",
  description: "Uses your ChatGPT Plus/Pro/Team subscription via `codex app-server`.",
  installHint: process.platform === "win32"
    ? "PowerShell: irm https://chatgpt.com/codex/install.ps1 | iex"
    : "Install the Codex desktop app, or run `npm install -g @openai/codex`.",
  loginHint: "Open the Codex app, or run `codex` in a terminal once, and sign in with your ChatGPT account.",
  builtinTools: CODEX_BUILTIN_TOOLS,
  // The variable makes the script ask nothing.
  installer: Object.freeze({
    win32: Object.freeze({
      url: "https://chatgpt.com/codex/install.ps1", from: "chatgpt.com", env: Object.freeze({ CODEX_NON_INTERACTIVE: "1" })
    })
  }),
  pathVariable: "CODEX_BINARY",
  apiKeyVars: API_KEY_VARS,
  // `codex login` waits for the browser to come back to it; it reads no code.
  signInTakesCode: false,

  /**
   * Find the Codex CLI: the configured path only, when one is set; otherwise
   * PATH (on Windows npm's codex.cmd, never its extensionless sh shim), the
   * folder of Codex's own installer, npm's global folder, then the desktop
   * app's bundled codex.exe.
   * @param {object} [config]
   * @param {{ env?: Record<string, string | undefined>, platform?: string, baseDirs?: string[] }} [where]
   *   for tests: the environment and platform to look with, and the install
   *   folders searched before the desktop app's (default defaultCliDirs("codex")).
   * @returns {{ path: string, source: string, customPath: string, error: string }} see locateBinary()
   */
  locate(config = {}, { env = process.env, platform = process.platform, baseDirs = defaultCliDirs("codex") } = {}) {
    return locateBinary({
      names: ["codex"],
      customPath: config.binaryPath || env.CODEX_BINARY || "",
      extraDirs: [...baseDirs, ...desktopAppDirs(env, platform)],
      env,
      platform
    });
  },

  resolve(config = {}) {
    return this.locate(config).path;
  },

  inspect(config = {}) {
    const found = this.locate(config);
    return {
      id: this.id,
      displayName: this.displayName,
      protocol: this.protocol,
      installed: !!found.path,
      binaryPath: found.path,
      installHint: this.installHint,
      loginHint: this.loginHint,
      loginCommand: found.path ? { command: found.path, args: ["login"] } : null,
      ...(found.error ? { error: found.error } : {})
    };
  },

  create(config = {}) {
    const found = this.locate(config);
    if (!found.path) {
      throw new RuntimeError(
        found.error || `OpenAI Codex (codex) wasn't found. ${this.installHint}`,
        { kind: "not_installed", provider: this.id }
      );
    }
    const args = Array.isArray(config.args) && config.args.length ? config.args : ["app-server"];
    return createCodexAdapter({
      binary: found.path,
      args,
      keepApiKeys: !!config.keepApiKeys,
      extraEnv: config.env || {},
      loginHint: this.loginHint,
      installHint: this.installHint
    });
  }
};
