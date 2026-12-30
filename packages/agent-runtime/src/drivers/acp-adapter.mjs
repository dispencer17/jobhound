// Agent Client Protocol (ACP) adapter over JSON-RPC stdio.
// Powers Google Antigravity (`agy acp`), Gemini CLI (`gemini --acp`) and any
// other ACP agent.
//
// The protocol source is the published schema (@agentclientprotocol/sdk,
// schema/v1/schema.json). Where an agent goes beyond it, the comment names the
// agent and the release whose code or output the behaviour was taken from.
//
// What this client can control, and how:
//   - Which tools run: ONLY through the answer to session/request_permission.
//     Every answer comes from decidePermission() (contracts.mjs), with the
//     request classified from the tool call's structured fields — never from
//     its human-readable title, which for a shell command is the command itself.
//     Only requests that belong to the running turn are approved, and only
//     with a one-time option (nothing the agent would remember).
//   - That the agent asks at all: the session is put in the agent's "default"
//     mode (the one that asks before edits and commands) before the prompt,
//     an agent that cannot be put there is not run, and the turn is stopped
//     if the agent leaves it.
//   - What the agent can reach without asking: no fs/* or terminal/*
//     capabilities are offered (and such requests are refused), and when the
//     caller gives no folder the agent works in an empty private one.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, isAbsolute, resolve as resolvePath } from "node:path";
import { JsonRpcStdioClient, JsonRpcError } from "../transport/jsonrpc-stdio.mjs";
import {
  RuntimeError,
  normalizeModel,
  normalizeMcpServers,
  decidePermission,
  createDeferred,
  PERMISSION_POLICIES
} from "../contracts.mjs";
import { cleanEnv, resolveBinary } from "../binary.mjs";
import { structuredPromptEnvelope } from "../json.mjs";
import { acpSpend, reportSpend } from "../spend.mjs";

// ACP protocol versions are integers; 1 is the current stable one (and what
// agy 1.5.26 and Gemini CLI 0.73.0 answer with).
const PROTOCOL_VERSION = 1;
const CLIENT_INFO = { name: "job-hound-agent-runtime", version: "0.2.0" };

// The session mode in which both real agents ask before every edit and every
// command: Gemini CLI "default" ("Prompts for approval"; the others are
// autoEdit / yolo / plan) and agy "default" (the others are accept-edits /
// plan / auto, which approve edits or commands on their own). "plan" is not
// stricter: Gemini CLI's plan policy writes *.md files in the workspace
// without asking, and changes what the model is told to produce.
const ASKING_MODE = "default";

// How long a cancelled turn is given to stop by itself (answer session/prompt
// with stopReason "cancelled", stop its tools, save its conversation) before
// the process tree is ended.
const DEFAULT_CANCEL_GRACE_MS = 5000;
const SESSION_CLOSE_TIMEOUT_MS = 2000;

// ACP ToolKind values that change files. ("move" renames files; the schema
// lists it next to edit and delete.)
const FILE_WRITE_KINDS = new Set(["edit", "delete", "move"]);
// Keys under which real agents put a shell command in rawInput: agy's
// run_command uses CommandLine (T3 Code's shipped Antigravity client tests
// exactly this), others use command / cmd.
const COMMAND_KEYS = ["CommandLine", "commandLine", "command", "cmd"];

// The launch arguments that worked for a binary whose first choice was
// refused (Gemini CLI before --acp existed), so later calls start right away.
const workingArgs = new Map();

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
// Only a field the object holds itself: nothing inherited is ever taken as a
// kind, a server or an option.
const own = (obj, key) => (isObj(obj) && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined);
const str = (v) => (typeof v === "string" ? v : "");
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const cancelledOutcome = () => ({ outcome: { outcome: "cancelled" } });

function safeJson(value) {
  try { return JSON.stringify(value) ?? ""; } catch { return String(value); }
}

// ─── Session catalog: models, thinking levels, modes ─────────────────────────

/** Flatten select choices: a flat option list or one grouped under headers. */
function flattenConfigChoices(options) {
  const out = [];
  for (const item of Array.isArray(options) ? options : []) {
    if (!isObj(item)) continue;
    if (Array.isArray(item.options)) {
      for (const sub of item.options) if (isObj(sub)) out.push(sub);
    } else {
      out.push(item);
    }
  }
  return out;
}

// A select option (the schema's SessionConfigOption with type "select"). An
// agent that leaves `type` out but sends options is read the same way.
function isSelect(option) {
  if (!isObj(option) || !Array.isArray(option.options)) return false;
  return option.type === "select" || option.type === undefined;
}

function selectValues(option) {
  return flattenConfigChoices(option?.options)
    .map(o => String(o.value ?? o.id ?? ""))
    .filter(Boolean);
}

function findEffortOption(configOptions) {
  // "thought_level" is the schema's category; the ids cover agents that leave
  // the category out.
  return configOptions.find(o => isSelect(o) && o.category === "thought_level") ||
    configOptions.find(o => isSelect(o) && (
      ["reasoning_effort", "effort", "thinking_level"].includes(o.category) ||
      ["thought_level", "reasoning_effort", "effort", "thinking_level", "reasoning"].includes(o.id)
    )) || null;
}

/**
 * Read the models and thinking levels from a `session/new` answer (or from a
 * `configOptions` list the agent sent later).
 *
 * Two shapes exist: `configOptions` with a select of category "model" (the
 * schema's way; agy uses it) and `models.availableModels` + `currentModelId`
 * (Gemini CLI). The thinking-level option describes the CURRENTLY selected
 * model only — levels differ by model — so only that model is given efforts;
 * the others are listed with none (unknown until selected).
 *
 * @param {object} session
 * @param {string} providerId
 * @returns {{ models: object[], modelConfigId: string, effortConfigId: string,
 *   currentModelId: string, efforts: string[], currentEffort: string }}
 */
export function parseAcpSessionCatalog(session, providerId) {
  const configOptions = Array.isArray(session?.configOptions) ? session.configOptions.filter(isObj) : [];
  const modelOpt = configOptions.find(o => isSelect(o) && (o.category === "model" || o.id === "model")) || null;
  const effortOpt = findEffortOption(configOptions);

  const efforts = effortOpt ? selectValues(effortOpt) : [];
  const currentEffort = effortOpt ? String(effortOpt.currentValue ?? "") : "";
  const defaultEffort = efforts.includes(currentEffort)
    ? currentEffort
    : (efforts.includes("medium") ? "medium" : efforts[0] || "");
  const capabilities = { webSearch: true, mcp: true, structuredOutput: false };

  let currentModelId = "";
  let raw = [];
  if (modelOpt) {
    currentModelId = String(modelOpt.currentValue ?? "");
    raw = flattenConfigChoices(modelOpt.options).map(o => ({
      id: o.value ?? o.id,
      displayName: o.name || o.label || o.value,
      description: o.description || ""
    }));
  } else if (Array.isArray(session?.models?.availableModels)) {
    currentModelId = String(session.models.currentModelId ?? "");
    raw = session.models.availableModels.filter(isObj).map(m => ({
      id: m.modelId ?? m.id,
      displayName: m.name || m.displayName || m.modelId,
      description: m.description || ""
    }));
  }

  const models = raw
    .map(m => {
      const current = !!currentModelId && String(m.id ?? "") === currentModelId;
      return normalizeModel({
        ...m,
        efforts: current ? efforts : [],
        defaultEffort: current ? defaultEffort : "",
        isDefault: current,
        capabilities
      }, providerId);
    })
    .filter(m => m.id);

  return {
    models,
    modelConfigId: modelOpt ? String(modelOpt.id ?? "") : "",
    effortConfigId: effortOpt ? String(effortOpt.id ?? "") : "",
    currentModelId: currentModelId || models[0]?.id || "",
    efforts,
    currentEffort
  };
}

/**
 * The session's mode state, from `modes` (SessionModeState) or from a select
 * config option of category "mode". null when the agent has no modes.
 * @returns {{ via: "modes" | "config", configId: string, current: string, available: string[] } | null}
 */
export function parseAcpModeState(session) {
  const modes = own(session, "modes");
  if (isObj(modes) && Array.isArray(modes.availableModes)) {
    return {
      via: "modes",
      configId: "",
      current: str(modes.currentModeId),
      available: modes.availableModes.map(m => str(own(m, "id"))).filter(Boolean)
    };
  }
  const configOptions = Array.isArray(own(session, "configOptions")) ? session.configOptions.filter(isObj) : [];
  const modeOpt = configOptions.find(o => isSelect(o) && o.category === "mode");
  if (modeOpt) {
    return { via: "config", configId: str(modeOpt.id), current: String(modeOpt.currentValue ?? ""), available: selectValues(modeOpt) };
  }
  return null;
}

// ─── MCP servers ─────────────────────────────────────────────────────────────

// ACP's McpServerStdio.command is "Absolute path to the MCP server
// executable": the agent starts it in its own working folder with its own
// PATH, so a bare name is resolved here, where the caller meant it.
function absoluteCommand(command, serverName, providerId) {
  if (isAbsolute(command)) return command;
  if (/[\\/]/.test(command)) return resolvePath(command);
  if (/^node(\.exe)?$/i.test(command) && !process.versions.electron) return process.execPath;
  const found = resolveBinary({ names: [command] });
  if (!found) {
    throw new RuntimeError(
      `MCP server "${serverName}": the program "${command}" was not found on PATH. ` +
      "An ACP agent needs the absolute path of the program to start; give the full path.",
      { kind: "config", provider: providerId }
    );
  }
  return found;
}

/**
 * Convert MCP servers into the ACP `session/new` mcpServers shape. Nothing is
 * dropped: an entry an ACP agent cannot use is an error naming the server.
 *
 * @param {Array<object> | Record<string, object>} mcpServers
 * @param {{ mcpCapabilities?: { http?: boolean, sse?: boolean } | null, providerId?: string }} [opts]
 *   mcpCapabilities: the agent's `agentCapabilities.mcpCapabilities` from
 *   initialize. When given, an http / sse server the agent does not advertise
 *   is refused (the schema's default is false for both). null skips that check.
 * @returns {Array<object>}
 * @throws {RuntimeError} kind "config" for a malformed entry or a stdio program
 *   that cannot be found; kind "provider" for an in-process (sdk) server or a
 *   transport the agent does not support.
 */
export function toAcpMcpServers(mcpServers, { mcpCapabilities = null, providerId = "acp" } = {}) {
  let list;
  try {
    list = normalizeMcpServers(mcpServers, { strict: true });
  } catch (err) {
    throw new RuntimeError(`MCP servers: ${err.message}.`, { kind: "config", provider: providerId, cause: err });
  }
  return list.map(s => {
    if (s.type === "sdk") {
      throw new RuntimeError(
        `MCP server "${s.name}" is an in-process (sdk) server, which ${providerId} cannot use: ` +
        "an ACP agent starts or connects to its MCP servers itself. Give it as a command (stdio) or a url (http).",
        { kind: "provider", provider: providerId }
      );
    }
    if (s.type === "stdio") {
      return { name: s.name, command: absoluteCommand(s.command, s.name, providerId), args: s.args, env: s.env };
    }
    if (mcpCapabilities && mcpCapabilities[s.type] !== true) {
      throw new RuntimeError(
        `MCP server "${s.name}" uses ${s.type}, which ${providerId} does not support ` +
        `(it advertises mcpCapabilities ${safeJson(mcpCapabilities)}). Give it as a command (stdio) instead.`,
        { kind: "provider", provider: providerId }
      );
    }
    return {
      type: s.type,
      name: s.name,
      url: s.url,
      headers: Object.entries(s.headers || {}).map(([name, value]) => ({ name, value: String(value) }))
    };
  });
}

// ─── Permission requests ─────────────────────────────────────────────────────

/**
 * Turn a `session/request_permission` into a decidePermission() request.
 *
 * Only structured fields are read — `kind`, `rawInput`, `name` and the
 * agent's own `_meta` — never `title`, which is free text (Gemini CLI uses
 * the command line itself as the title of a shell request). The schema lets
 * an agent leave `kind` out of the request (ToolCallUpdate needs only
 * toolCallId), so fields missing from it are taken from the earlier
 * tool_call / tool_call_update with the same id (`known`).
 *
 * Order (most dangerous first, so nothing can widen it):
 *   kind edit / delete / move               → "file-write"
 *   kind execute, or a command in rawInput  → "shell"
 *   kind switch_mode                        → "other"
 *   an MCP tool Gemini CLI identifies       → "mcp" with its server, from
 *     _meta["gemini-cli"].mcp.server_name. Gemini CLI 0.73.0 sets it from the
 *     MCP tool's own registration (DiscoveredMCPTool.serverName), and a server
 *     the client passes in session/new replaces any same-named one from the
 *     user's settings or extensions, so the name is the client's server.
 *   kind fetch, when opts.fetchKindIsWeb     → "web"
 *   kind read                               → "file-read"
 *   everything else ("search" is both local grep and web search in Gemini
 *   CLI, "think" is a Gemini subagent, "other", no kind) → "other"
 *
 * Not identified as MCP, so "other" (denied by "allow-mcp"):
 *   - Antigravity's MCP requests. They carry the server only in the title
 *     ("MCP Tool <tool>?", "Run mcp_<server>_<tool>?") and in
 *     rawInput.ServerName, the model's own argument text; agy also says MCP
 *     server names "collide across the user's config". Neither is proof.
 *   - A `name` shaped mcp__<server>__<tool>. ACP defines `name` only as the
 *     tool's "programmatic name", with no MCP naming rule, and neither agent
 *     driven here sends that shape, so it proves nothing about whose server
 *     the tool belongs to. (`name` is still the tool name that
 *     allowBuiltinTools is matched against.)
 *
 * Kind "fetch" is the schema's "Retrieving external data", which can be any
 * tool that reads from outside. It is "web" only for an agent where that is
 * verified (opts.fetchKindIsWeb): in Gemini CLI 0.73.0 only web_fetch has it.
 * agy files "browser navigation / read-only fetch" and "Access a URL, the
 * network, or an MCP tool." under one permission category (strings in the
 * 1.5.26 binary), so its "fetch" may be its browser subagent or an MCP tool.
 *
 * A toolCallId starting "interaction_" is Antigravity asking the user a
 * question (its options are the answers, per T3 Code's shipped client);
 * `question` is true and the caller must not pick an answer for the user.
 *
 * @param {object} params the request's params, untouched
 * @param {object | null} [known] fields seen earlier for this tool call
 * @param {string} [providerId]
 * @param {{ fetchKindIsWeb?: boolean }} [opts]
 * @returns {{ question: boolean, toolCallId: string, request: { provider: string,
 *   kind: string, server: string | null, tool: string, input: object | null, raw: object } }}
 */
export function classifyAcpPermission(params, known = null, providerId = "", { fetchKindIsWeb = false } = {}) {
  const tc = isObj(own(params, "toolCall")) ? params.toolCall : {};
  const field = (key) => {
    const v = own(tc, key);
    return v !== undefined && v !== null ? v : own(known, key);
  };
  const toolCallId = str(own(tc, "toolCallId"));
  const acpKind = str(field("kind"));
  const rawInput = field("rawInput");
  const input = isObj(rawInput) ? rawInput : null;
  const name = str(field("name")).trim();
  const geminiMcp = own(own(field("_meta"), "gemini-cli"), "mcp");
  const runsCommand = !!input && COMMAND_KEYS.some(k => typeof own(input, k) === "string");
  const question = toolCallId.startsWith("interaction_");

  let kind = "other";
  let server = null;
  let tool = name;
  if (question) {
    kind = "other";
  } else if (FILE_WRITE_KINDS.has(acpKind)) {
    kind = "file-write";
  } else if (acpKind === "execute" || runsCommand) {
    kind = "shell";
  } else if (acpKind !== "switch_mode") {
    const metaServer = str(own(geminiMcp, "server_name")).trim();
    if (metaServer) {
      kind = "mcp";
      server = metaServer;
      tool = name || str(own(geminiMcp, "tool_name"));
    } else if (acpKind === "fetch" && fetchKindIsWeb === true) {
      kind = "web";
    } else if (acpKind === "read") {
      kind = "file-read";
    }
  }
  return { question, toolCallId, request: { provider: providerId, kind, server, tool, input, raw: params } };
}

/**
 * The answer to send for a decision. Allow picks the agent's allow_once
 * option; deny picks a reject option (reject_once before reject_always). When
 * the agent offered no option of the wanted kind the answer is "cancelled" —
 * never an option of the other kind.
 *
 * allow_always is never picked: it is remembered beyond this one call. In
 * Gemini CLI 0.73.0 "proceed_always_server" puts the server on a process-wide
 * list whose later calls are no longer asked about (so the policy and the
 * host's handler never see them), and "proceed_always_and_save" writes a rule
 * into the user's own settings for every future session.
 * @param {unknown} options the request's `options`
 * @param {boolean} allow
 */
export function pickPermissionOption(options, allow) {
  const list = Array.isArray(options)
    ? options.filter(o => isObj(o) && typeof o.optionId === "string" && o.optionId !== "")
    : [];
  const kinds = allow ? ["allow_once"] : ["reject_once", "reject_always"];
  for (const kind of kinds) {
    const hit = list.find(o => own(o, "kind") === kind);
    if (hit) return { outcome: { outcome: "selected", optionId: hit.optionId } };
  }
  return cancelledOutcome();
}

// ─── Errors ──────────────────────────────────────────────────────────────────

/**
 * Map a failure to a RuntimeError. The JSON-RPC error itself decides: ACP's
 * -32000 is "Authentication required" (schema ErrorCode; agy sends exactly
 * that, Gemini CLI sends -32000 with its own text). Only a code the agent
 * really sent counts (the transport puts none in when the reply had none).
 * The words "authentication required" count only on an error with no code at
 * all: an error with some other code is about something else, such as an MCP
 * server that needs its own sign-in. stderr is only `detail`, except when the
 * process died before answering — then a few specific sign-in phrases in it
 * are read too. (Words like "credential" or "login" are not: a signed-in CLI
 * can log them.)
 */
function classifyAcpError(err, { providerId, loginHint = "", stderr = "", exited = false }) {
  if (err instanceof RuntimeError) return err;
  if (err?.cancelled) return new RuntimeError("cancelled", { kind: "cancelled", provider: providerId, detail: stderr });
  const message = str(err?.message) || `${providerId} request failed`;
  const code = err?.code;
  const dataText = err?.data === undefined ? "" : safeJson(err.data);
  const detail = [dataText, stderr].filter(Boolean).join(" | ");
  const fromAgent = err instanceof JsonRpcError;
  const uncoded = fromAgent && !Number.isInteger(code);

  if ((fromAgent && code === -32000) || (uncoded && /\bauthentication required\b/i.test(message))) {
    return new RuntimeError(`${providerId} isn't signed in. ${loginHint}`.trim(), {
      kind: "auth", provider: providerId, detail: [message, detail].filter(Boolean).join(" | ")
    });
  }
  if (code === 429 || /rate.?limit|quota|resource.?exhausted|usage limit|too many requests/i.test(`${message} ${dataText}`)) {
    return new RuntimeError(`${providerId} hit a usage or rate limit — try again later or switch models.`, {
      kind: "rate_limit", provider: providerId, detail: [message, detail].filter(Boolean).join(" | ")
    });
  }
  if (/JSON-RPC timeout after/i.test(message)) {
    return new RuntimeError(`${providerId} timed out waiting for a response.`, {
      kind: "timeout", provider: providerId, detail: [message, detail].filter(Boolean).join(" | ")
    });
  }
  if (exited && /not (?:logged|signed) in|please (?:log|sign) ?in|authentication required/i.test(stderr)) {
    return new RuntimeError(`${providerId} isn't signed in. ${loginHint}`.trim(), {
      kind: "auth", provider: providerId, detail: [message, stderr].filter(Boolean).join(" | ")
    });
  }
  return new RuntimeError(message, { kind: "provider", provider: providerId, detail });
}

const STOP_MESSAGES = {
  refusal: (p) => `${p} refused to continue (stop reason "refusal").`,
  max_tokens: (p) => `${p} stopped at its token limit (stop reason "max_tokens"); the answer is incomplete.`,
  max_turn_requests: (p) => `${p} stopped at its limit of model requests for one turn (stop reason "max_turn_requests"); the work is unfinished.`
};

// ─── The adapter ─────────────────────────────────────────────────────────────

/**
 * Create a live ACP adapter bound to a resolved binary and launch args.
 *
 * @param {{
 *   providerId: string,
 *   binary: string,
 *   args: string[],
 *   fallbackArgs?: string[] | null,
 *   useFallback?: (stderr: string) => boolean,
 *   stripEnv?: string[],
 *   extraEnv?: Record<string, string>,
 *   loginHint?: string,
 *   initTimeoutMs?: number,
 *   cancelGraceMs?: number,
 *   fetchKindIsWeb?: boolean
 * }} cfg
 *   fallbackArgs / useFallback: when the process exits before answering
 *   initialize and useFallback(its stderr) is true, start it once more with
 *   fallbackArgs (an older CLI that refuses the current flag).
 *   fetchKindIsWeb: true only for an agent whose tool kind "fetch" is known to
 *   mean nothing but reading a URL (see classifyAcpPermission); then
 *   "allow-web" approves it. Default false: "fetch" is "other" and denied.
 */
export function createAcpAdapter(cfg) {
  const {
    providerId,
    binary,
    args = ["acp"],
    fallbackArgs = null,
    useFallback = () => false,
    stripEnv = [],
    extraEnv = {},
    loginHint = "",
    initTimeoutMs = 30000,
    cancelGraceMs = DEFAULT_CANCEL_GRACE_MS,
    fetchKindIsWeb = false
  } = cfg;
  const argsKey = `${binary}\n${safeJson(args)}`;

  /**
   * Start the agent and run `initialize`. On any failure the process is
   * stopped before the error is thrown, so nothing is left running.
   */
  async function openClient({ cwd, onNotification, onRequest, signal, timeoutMs }) {
    const env = cleanEnv(stripEnv, extraEnv);
    let launchArgs = workingArgs.get(argsKey) || args;
    for (let attempt = 0; ; attempt++) {
      const state = { exited: null };
      const client = new JsonRpcStdioClient({ command: binary, args: launchArgs, cwd, env, onNotification, onRequest });
      client.onExit(info => { state.exited = info; });
      try {
        const init = await client.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: CLIENT_INFO,
          // Stated, not left to defaults: this client reads and writes no
          // files and runs no terminals for the agent.
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }
        }, { timeoutMs, signal });
        if (launchArgs !== args) workingArgs.set(argsKey, launchArgs);
        return { client, init: isObj(init) ? init : {}, state };
      } catch (err) {
        // Read before close(): close() ends the process, and that exit must
        // not pass for the CLI having quit by itself (refusing a flag, or
        // signed out), which is all that the retry and the stderr check mean.
        const exitedByItself = !!state.exited;
        const stderr = client.stderrTail(80);
        await client.close();
        const refusedFlag = attempt === 0 && exitedByItself && Array.isArray(fallbackArgs) && fallbackArgs.length > 0 &&
          !err?.cancelled && useFallback(stderr);
        if (refusedFlag) { launchArgs = fallbackArgs; continue; }
        throw classifyAcpError(err, { providerId, loginHint, stderr: client.stderrTail(10), exited: exitedByItself });
      }
    }
  }

  // Ask the agent to forget a session it advertised it can close (agy and
  // Gemini CLI both do), so a one-shot call does not linger in its history or
  // keep background tasks running. Best effort.
  async function closeSession(opened, sessionId) {
    if (!opened || !sessionId || opened.state.exited || opened.client.closed) return;
    if (!own(own(opened.init?.agentCapabilities, "sessionCapabilities"), "close")) return;
    await opened.client.request("session/close", { sessionId }, { timeoutMs: SESSION_CLOSE_TIMEOUT_MS }).catch(() => {});
  }

  async function privateFolder() {
    // An empty folder of its own: the agent reads its workspace without asking.
    return mkdtemp(join(tmpdir(), "agent-runtime-acp-"));
  }

  async function removeFolder(dir) {
    if (!dir) return;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }

  /**
   * List the models offered (initialize + session/new; no prompt, no tokens).
   * @param {{ cwd?: string, signal?: AbortSignal, timeoutMs?: number }} [opts]
   * @returns {Promise<{ authenticated: boolean, models: object[], error?: string,
   *   agentInfo?: object | null, authMethods: object[] }>}
   */
  async function listModels({ cwd = "", signal, timeoutMs = 0 } = {}) {
    if (signal?.aborted) throw new RuntimeError("cancelled", { kind: "cancelled", provider: providerId });
    const started = Date.now();
    const step = () => (timeoutMs > 0 ? Math.max(1, Math.min(initTimeoutMs, timeoutMs - (Date.now() - started))) : initTimeoutMs);
    const ownDir = cwd ? "" : await privateFolder();
    const workDir = cwd || ownDir;
    let opened = null;
    let sessionId = "";
    try {
      opened = await openClient({ cwd: workDir, signal, timeoutMs: step() });
      const session = await opened.client.request("session/new", { cwd: workDir, mcpServers: [] }, { timeoutMs: step(), signal });
      sessionId = str(own(session, "sessionId"));
      const catalog = parseAcpSessionCatalog(session, providerId);
      return {
        authenticated: true,
        models: catalog.models,
        agentInfo: opened.init.agentInfo || null,
        authMethods: Array.isArray(opened.init.authMethods) ? opened.init.authMethods : []
      };
    } catch (err) {
      const rerr = classifyAcpError(err, {
        providerId, loginHint, stderr: opened?.client.stderrTail(10) || "", exited: !!opened?.state.exited
      });
      if (rerr.kind === "auth") {
        return {
          authenticated: false,
          models: [],
          error: rerr.message,
          authMethods: Array.isArray(opened?.init.authMethods) ? opened.init.authMethods : []
        };
      }
      throw rerr;
    } finally {
      if (opened) {
        await closeSession(opened, sessionId);
        await opened.client.close();
      }
      await removeFolder(ownDir);
    }
  }

  async function runTurn({
    model = "",
    effort = "",
    prompt,
    mcpServers = [],
    permissionPolicy = "deny-all",
    permissionHandler = null,
    allowBuiltinTools = [],
    cwd = "",
    timeoutMs = 600000,
    maxTurns = 0,
    signal,
    onEvent,
    onSpend
  }) {
    if (!PERMISSION_POLICIES.includes(permissionPolicy)) {
      throw new RuntimeError(
        `Unknown permissionPolicy ${safeJson(permissionPolicy ?? null)}. Use one of: ${PERMISSION_POLICIES.join(", ")}.`,
        { kind: "config", provider: providerId }
      );
    }
    if (permissionHandler != null && typeof permissionHandler !== "function") {
      throw new RuntimeError("permissionHandler must be a function or null.", { kind: "config", provider: providerId });
    }
    if (signal?.aborted) throw new RuntimeError("cancelled", { kind: "cancelled", provider: providerId });

    // Checked before anything is started: an entry that cannot be forwarded
    // fails here, naming the server, instead of vanishing. (The transports the
    // agent supports are checked again once initialize has said which.)
    const serverNames = toAcpMcpServers(mcpServers, { providerId }).map(s => s.name);
    const builtins = Array.isArray(allowBuiltinTools) ? allowBuiltinTools.filter(t => typeof t === "string") : [];

    const emit = (ev) => { if (onEvent) try { onEvent(ev); } catch { /* isolate */ } };
    const started = Date.now();
    const remaining = () => (timeoutMs > 0 ? Math.max(1, timeoutMs - (Date.now() - started)) : 0);
    const step = (limit) => { const r = remaining(); return r === 0 ? limit : Math.min(limit, r); };

    const ownDir = cwd ? "" : await privateFolder();
    const workDir = cwd || ownDir;

    let opened = null;
    let sessionId = "";
    let prompting = false, signedOut = false;
    let guardMode = false;
    let liveConfigOptions = null;
    let usage = null;
    let answer = null;               // what session/prompt answered
    let modelUsed = model;
    let stopError = null;
    // Set once session/prompt has been answered. The caller is about to get
    // its result, so nothing more may be approved: agy can still send
    // permission requests then (a background task or subagent that woke the
    // agent after the turn, per its changelog).
    let turnOver = false;
    const stopTurn = createDeferred();
    // Open permission requests: each entry answers its request "cancelled"
    // unless it has been answered already.
    const inflight = new Set();
    const toolCalls = new Map();
    const segments = [];
    let afterTool = false;

    const cancelOpenRequests = () => { for (const cancel of [...inflight]) cancel(); };

    // Stop the turn: answer every permission request still open with
    // "cancelled" (the protocol requires it after session/cancel) and wake the
    // prompt wait. The first reason wins.
    const requestStop = (error) => {
      if (stopError) return;
      stopError = error;
      cancelOpenRequests();
      stopTurn.resolve(error);
    };

    const onNotification = (method, params) => {
      if (method !== "session/update" || !isObj(params)) return;
      const sid = own(params, "sessionId");
      if (sessionId && typeof sid === "string" && sid !== sessionId) return;
      const u = own(params, "update");
      if (!isObj(u)) return;
      const kind = own(u, "sessionUpdate");

      if (kind === "agent_message_chunk") {
        const content = own(u, "content");
        const chunk = typeof content === "string" ? content : (own(content, "type") === "text" ? str(own(content, "text")) : "");
        const messageId = str(own(u, "messageId"));
        let seg = segments[segments.length - 1];
        if (!seg || afterTool || (messageId && seg.id && messageId !== seg.id)) {
          seg = { id: messageId, text: "" };
          segments.push(seg);
        } else if (messageId && !seg.id) {
          seg.id = messageId;
        }
        // Gemini CLI marks the first chunk after a broken stream was retried
        // with _meta { retry, reset }: what this message streamed before is void.
        if (own(own(u, "_meta"), "reset") === true) seg.text = "";
        afterTool = false;
        if (chunk) {
          seg.text += chunk;
          emit({ type: "text", text: chunk });
        }
      } else if (kind === "agent_thought_chunk") {
        const content = own(u, "content");
        const chunk = typeof content === "string" ? content : str(own(content, "text"));
        if (chunk) emit({ type: "thought", text: chunk });
      } else if (kind === "tool_call" || kind === "tool_call_update") {
        const id = str(own(u, "toolCallId"));
        const isNew = !!id && !toolCalls.has(id);
        const cached = toolCalls.get(id) || {};
        for (const key of ["kind", "title", "name", "rawInput", "status", "_meta"]) {
          const v = own(u, key);
          if (v !== undefined && v !== null) cached[key] = v;
        }
        if (id) toolCalls.set(id, cached);
        afterTool = true;
        emit({
          type: "tool_call",
          id,
          name: str(cached.title) || str(cached.name) || str(cached.kind) || "tool",
          status: str(cached.status) || "pending",
          raw: u
        });
        // ACP has no turn limit a client can set; maxTurns is enforced by
        // counting tool calls, which is at least as strict.
        if (isNew && prompting && maxTurns > 0 && toolCalls.size > maxTurns) {
          requestStop(new RuntimeError(
            `${providerId} was stopped after ${maxTurns} tool calls (the maxTurns limit).`,
            { kind: "provider", provider: providerId }
          ));
        }
      } else if (kind === "current_mode_update") {
        onModeSeen(str(own(u, "currentModeId")));
      } else if (kind === "config_option_update") {
        const list = own(u, "configOptions");
        if (Array.isArray(list)) {
          liveConfigOptions = list;
          const modeState = parseAcpModeState({ configOptions: list });
          if (modeState) onModeSeen(modeState.current);
        }
      } else if (kind === "usage_update") {
        const { sessionUpdate: _drop, ...rest } = u;
        usage = rest;
      }
    };

    // The turn runs only in the mode that asks first. An agent that leaves it
    // mid-turn (a mode-switch tool that did not ask) could then act unasked.
    const onModeSeen = (modeId) => {
      if (!guardMode || !modeId || modeId === ASKING_MODE) return;
      requestStop(new RuntimeError(
        `${providerId} switched its session to the "${modeId}" mode during the turn, where it may act without asking, so the turn was stopped.`,
        { kind: "provider", provider: providerId }
      ));
    };

    const answerPermission = async (params) => {
      const toolCallId = str(own(own(params, "toolCall"), "toolCallId"));
      const { question, request } = classifyAcpPermission(params, toolCalls.get(toolCallId) || null, providerId, { fetchKindIsWeb });
      const event = { type: "permission", toolCallId, kind: request.kind, server: request.server, tool: request.tool, question };
      // Only the turn this call started may be given anything: before the
      // prompt was sent nothing of ours is running, and after it was answered
      // (or stopped) the caller has its result.
      if (!prompting || stopError || turnOver) {
        emit({ ...event, allow: false, message: "Cancelled: no turn of this call is running." });
        return cancelledOutcome();
      }
      const options = own(params, "options");
      const slot = createDeferred();
      let answered = false;
      // The one place a request is answered, so the event always tells what
      // was really sent, even when a stop overtakes a slow handler.
      const answer = (allow, message, outcome) => {
        if (answered) return;
        answered = true;
        emit({ ...event, allow, message });
        slot.resolve(outcome);
      };
      const cancel = () => answer(false, "Cancelled: the turn was stopped or is over.", cancelledOutcome());
      inflight.add(cancel);
      decidePermission({
        policy: permissionPolicy,
        allowBuiltinTools: builtins,
        mcpServerNames: serverNames,
        handler: permissionHandler,
        request
      }).then(decision => {
        let allow = decision.allow === true;
        let message = decision.message;
        if (allow && decision.updatedInput) {
          // ACP has no way to hand the agent a changed input; running the
          // original instead would ignore what the host asked for.
          allow = false;
          message = "Denied: the permission handler changed the tool input, which ACP cannot pass on.";
        }
        if (question) {
          // A question for the user: there is no one to ask, and choosing an
          // answer for them is never this client's call.
          allow = false;
          message = "Declined: questions to the user are not answered by the runtime.";
        }
        const outcome = question ? cancelledOutcome() : pickPermissionOption(options, allow);
        // An allow the agent offered no one-off option for is not given.
        const sent = allow && outcome.outcome.outcome !== "selected" ? false : allow;
        answer(sent, sent === allow ? message : "Not approved: the agent offered no one-time allow option.", outcome);
      }, () => answer(false, "Denied: the permission check failed.", question ? cancelledOutcome() : pickPermissionOption(options, false)));
      try {
        return await slot.promise;
      } finally {
        inflight.delete(cancel);
      }
    };

    const onRequest = async (method, params) => {
      if (method === "session/request_permission") return answerPermission(params);
      const refused = method.startsWith("fs/") || method.startsWith("terminal/");
      emit({ type: "refused", method });
      throw Object.assign(new Error(refused
        ? `${method} refused: this client gives the agent no file or terminal access`
        : `Method not implemented by client: ${method}`), { code: -32601 });
    };

    const onAbort = () => requestStop(new RuntimeError("cancelled", { kind: "cancelled", provider: providerId }));
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    let timer = null;

    try {
      opened = await openClient({ cwd: workDir, onNotification, onRequest, signal, timeoutMs: step(initTimeoutMs) });
      const { client, init } = opened;

      const mcpCapabilities = isObj(own(own(init, "agentCapabilities"), "mcpCapabilities"))
        ? init.agentCapabilities.mcpCapabilities
        : {};
      const acpServers = toAcpMcpServers(mcpServers, { mcpCapabilities, providerId });

      const session = await client.request("session/new", { cwd: workDir, mcpServers: acpServers }, { timeoutMs: step(initTimeoutMs), signal });
      sessionId = str(own(session, "sessionId"));
      if (!sessionId) throw new RuntimeError(`${providerId} returned no sessionId.`, { kind: "provider", provider: providerId });
      if (Array.isArray(own(session, "configOptions"))) liveConfigOptions = session.configOptions;

      // 1. The mode that asks before edits and commands.
      const modeState = parseAcpModeState(session);
      if (!modeState) {
        // The agent did not say which modes it has (agy and Gemini CLI both
        // do). Ask for the asking mode anyway, as T3 Code does with agy; an
        // agent that will not take it gives no sign it asks before acting.
        try {
          await client.request("session/set_mode", { sessionId, modeId: ASKING_MODE }, { timeoutMs: step(15000), signal });
        } catch (err) {
          if (err?.cancelled) throw err;
          throw new RuntimeError(
            `${providerId} reports no session modes and would not switch to "${ASKING_MODE}", the mode in which it ` +
            "asks before editing files or running commands, so there is no sign it will ask. Refusing to run.",
            { kind: "provider", provider: providerId, detail: str(err?.message) }
          );
        }
      } else if (modeState.current !== ASKING_MODE) {
        if (!modeState.available.includes(ASKING_MODE)) {
          throw new RuntimeError(
            `${providerId} offers no "${ASKING_MODE}" session mode (it is in "${modeState.current}"; ` +
            `offered: ${modeState.available.join(", ") || "none"}), so it cannot be made to ask before acting. Refusing to run.`,
            { kind: "provider", provider: providerId }
          );
        }
        try {
          if (modeState.via === "modes") {
            await client.request("session/set_mode", { sessionId, modeId: ASKING_MODE }, { timeoutMs: step(15000), signal });
          } else {
            const res = await client.request("session/set_config_option", {
              sessionId, configId: modeState.configId, value: ASKING_MODE
            }, { timeoutMs: step(15000), signal });
            if (Array.isArray(res?.configOptions)) liveConfigOptions = res.configOptions;
          }
        } catch (err) {
          if (err?.cancelled) throw err;
          throw new RuntimeError(
            `${providerId} would not switch from its "${modeState.current}" session mode to "${ASKING_MODE}", ` +
            "in which it asks before editing files or running commands. Refusing to run.",
            { kind: "provider", provider: providerId, detail: str(err?.message) }
          );
        }
      }
      guardMode = true;

      // 2. Model, then the thinking level of THAT model.
      const catalog = parseAcpSessionCatalog(session, providerId);
      let usedModel = catalog.currentModelId;
      if (model) {
        if (!catalog.models.length) {
          throw new RuntimeError(`${providerId} lists no models, so the model "${model}" cannot be selected.`, { kind: "model", provider: providerId });
        }
        if (!catalog.models.some(m => m.id === model)) {
          throw new RuntimeError(
            `${providerId} does not offer a model called "${model}". Available: ${catalog.models.map(m => m.id).join(", ")}.`,
            { kind: "model", provider: providerId }
          );
        }
        if (model !== catalog.currentModelId) {
          if (catalog.modelConfigId) {
            const res = await client.request("session/set_config_option", {
              sessionId, configId: catalog.modelConfigId, value: model
            }, { timeoutMs: step(15000), signal });
            // The schema's answer holds every option as it is now, including
            // the new model's thinking levels.
            if (Array.isArray(res?.configOptions)) liveConfigOptions = res.configOptions;
          } else {
            await client.request("session/set_model", { sessionId, modelId: model }, { timeoutMs: step(15000), signal });
          }
        }
        usedModel = model;
      }

      const levels = parseAcpSessionCatalog({ configOptions: liveConfigOptions || [] }, providerId);
      let usedEffort = levels.effortConfigId ? levels.currentEffort : undefined;
      if (effort) {
        if (!levels.effortConfigId) {
          emit({
            type: "warning",
            message: `${providerId} offers no thinking-level setting for "${usedModel || "its model"}"; effort "${effort}" was not applied.`
          });
        } else if (!levels.efforts.includes(effort)) {
          throw new RuntimeError(
            `Model "${usedModel}" on ${providerId} does not support effort "${effort}". Supported: ${levels.efforts.join(", ")}.`,
            { kind: "model", provider: providerId }
          );
        } else {
          if (effort !== levels.currentEffort) {
            const res = await client.request("session/set_config_option", {
              sessionId, configId: levels.effortConfigId, value: effort
            }, { timeoutMs: step(15000), signal });
            if (Array.isArray(res?.configOptions)) liveConfigOptions = res.configOptions;
          }
          usedEffort = effort;
        }
      }

      // 3. The prompt. It is NOT given the abort signal: a cancel must reach the
      // agent as session/cancel and be given time, not drop the request.
      if (stopError) throw stopError;
      prompting = true;
      const promptReq = client.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: prompt }]
      }, { timeoutMs: 0 });
      if (timeoutMs > 0) {
        timer = setTimeout(() => requestStop(new RuntimeError(
          `${providerId} did not finish within ${Math.round(timeoutMs / 100) / 10} s.`,
          { kind: "timeout", provider: providerId }
        )), remaining());
      }

      const first = await Promise.race([
        promptReq.then(value => ({ value }), error => ({ error })),
        stopTurn.promise.then(stop => ({ stop }))
      ]);
      if (first.stop) {
        client.notify("session/cancel", { sessionId });
        await Promise.race([promptReq.catch(() => {}), sleep(cancelGraceMs), client.exited]);
        throw first.stop;
      }
      turnOver = true;
      cancelOpenRequests();
      if (first.error) throw first.error;

      const resp = first.value;
      answer = resp;
      modelUsed = usedModel || model;
      const text = segments.map(s => s.text.trim()).filter(Boolean).join("\n");
      const stopReason = own(resp, "stopReason");
      // A missing stopReason (the schema requires one) is read as a normal end.
      if (stopReason !== undefined && stopReason !== null && stopReason !== "end_turn") {
        if (stopReason === "cancelled") throw new RuntimeError("cancelled", { kind: "cancelled", provider: providerId });
        const describe = STOP_MESSAGES[stopReason];
        throw new RuntimeError(
          describe ? describe(providerId) : `${providerId} ended the turn with an unknown stop reason ${safeJson(stopReason)}.`,
          { kind: "provider", provider: providerId, detail: text.slice(0, 500) }
        );
      }

      const result = {
        text,
        stopReason: "end_turn",
        provider: providerId,
        model: usedModel || model,
        usage: own(resp, "usage") || usage || null,
        ...(usedEffort !== undefined ? { effort: usedEffort } : {})
      };
      emit({ type: "done", result });
      return result;
    } catch (err) {
      const rerr = classifyAcpError(err, {
        providerId, loginHint, stderr: opened?.client.stderrTail(10) || "", exited: !!opened?.state.exited
      });
      signedOut = rerr.kind === "auth";
      emit({ type: "error", error: rerr });
      throw rerr;
    } finally {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      const models = acpSpend(own(answer, "usage"), modelUsed);
      if (answer || (prompting && !signedOut)) reportSpend(onSpend, { partial: !answer, models });
      // Never leave the agent waiting on an answer, and approve nothing more
      // while the session is closed.
      turnOver = true;
      cancelOpenRequests();
      if (opened) {
        await closeSession(opened, sessionId);
        await opened.client.close();
      }
      await removeFolder(ownDir);
    }
  }

  /**
   * One answer, no tools except web search (webSearch true). Always runs in a
   * fresh empty folder, whatever `cwd` says: the agent reads its workspace
   * without asking, and an approved web fetch could carry what it read away.
   */
  async function structured({ model, effort, system, prompt, schema, webSearch = false, timeoutMs, signal, onEvent, onSpend }) {
    const combinedPrompt = structuredPromptEnvelope({ system, prompt, schema });
    return runTurn({
      model,
      effort,
      prompt: combinedPrompt,
      mcpServers: [],
      permissionPolicy: webSearch ? "allow-web" : "deny-all",
      permissionHandler: null,
      allowBuiltinTools: [],
      cwd: "",
      timeoutMs,
      signal,
      onEvent,
      onSpend
    });
  }

  /**
   * A tool-using run. Only the tools of `mcpServers` the agent itself
   * identifies as theirs (today: Gemini CLI's _meta; Antigravity's cannot be
   * told apart, so they are denied), plus built-ins whose programmatic name is
   * in `allowBuiltinTools`, get through "allow-mcp" (see classifyAcpPermission).
   */
  async function runAgent({
    model,
    effort,
    system,
    prompt,
    mcpServers = [],
    allowBuiltinTools = [],
    permissionPolicy = "allow-mcp",
    permissionHandler = null,
    cwd,
    maxTurns = 0,
    timeoutMs,
    signal,
    onEvent,
    onSpend
  }) {
    const fullPrompt = system ? `SYSTEM INSTRUCTIONS:\n${system}\n\n${prompt}` : prompt;
    return runTurn({
      model,
      effort,
      prompt: fullPrompt,
      mcpServers,
      permissionPolicy,
      permissionHandler,
      allowBuiltinTools,
      cwd: cwd || "",
      maxTurns: Number.isInteger(maxTurns) && maxTurns > 0 ? maxTurns : 0,
      timeoutMs,
      signal,
      onEvent,
      onSpend
    });
  }

  return { providerId, listModels, structured, runAgent };
}
