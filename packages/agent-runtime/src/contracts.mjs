// Shared contracts, error types, and schema helpers for @job-hound/agent-runtime.
// Zero app-specific concepts live here — any host app (Job Hound or future tools)
// talks to providers exclusively through these normalized shapes.

export class RuntimeError extends Error {
  /**
   * @param {string} message
   * @param {{ kind?: string, provider?: string, detail?: string, cause?: unknown }} [opts]
   */
  constructor(message, { kind = "provider", provider = "", detail = "", cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "RuntimeError";
    // "not_installed" | "auth" | "rate_limit" | "model" | "format" | "cancelled" |
    // "timeout" | "config" | "provider"
    // "config" means the HOST called the runtime wrongly (unknown permission
    // policy, unsupported schema keyword, malformed MCP server entry). It is
    // raised before any provider is contacted, so it never costs tokens.
    this.kind = kind;
    this.provider = provider;
    this.detail = detail;
  }
}

/**
 * Compact JSON Schema builder — every object property is required and
 * additionalProperties is false by default, so models can't quietly omit fields.
 */
export const S = {
  str: (description) => ({ type: "string", ...(description ? { description } : {}) }),
  num: (description) => ({ type: "number", ...(description ? { description } : {}) }),
  int: (description) => ({ type: "integer", ...(description ? { description } : {}) }),
  bool: (description) => ({ type: "boolean", ...(description ? { description } : {}) }),
  /**
   * Widen a schema so it also accepts null. JSON Schema checks `enum` and
   * `const` separately from `type`, so a nullable enum must list null in the
   * enum too, otherwise null can never validate.
   */
  nullable: (schema) => {
    // A schema with no `type` (anyOf, const, ...) has nothing to widen; wrap it.
    // The same for a `const` other than null: one value cannot be made two.
    const fixed = schema && Object.prototype.hasOwnProperty.call(schema, "const") && schema.const !== null;
    if (schema?.type === undefined || fixed) return { anyOf: [schema, { type: "null" }] };
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const out = { ...schema, type: types.includes("null") ? [...types] : [...types, "null"] };
    if (Array.isArray(schema.enum) && !schema.enum.includes(null)) out.enum = [...schema.enum, null];
    return out;
  },
  enumOf: (values, description) => ({ type: "string", enum: values, ...(description ? { description } : {}) }),
  arr: (items, description) => ({ type: "array", items, ...(description ? { description } : {}) }),
  obj: (properties, description) => ({
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
    ...(description ? { description } : {})
  })
};

/**
 * Normalize a model descriptor returned by any provider driver.
 * @param {object} raw
 * @param {string} provider
 */
export function normalizeModel(raw, provider) {
  const id = String(raw?.id || raw?.modelId || raw?.value || raw?.model || "").trim();
  const displayName = String(raw?.displayName || raw?.name || id).trim();
  const efforts = Array.isArray(raw?.efforts)
    ? [...new Set(raw.efforts.map(e => String(e).trim()).filter(Boolean))]
    : [];
  return {
    id,
    provider,
    displayName,
    description: String(raw?.description || "").trim(),
    efforts,
    defaultEffort: String(raw?.defaultEffort || (efforts.includes("medium") ? "medium" : efforts[0] || "")),
    isDefault: !!raw?.isDefault,
    capabilities: {
      webSearch: raw?.capabilities?.webSearch !== false,
      mcp: raw?.capabilities?.mcp !== false,
      structuredOutput: !!raw?.capabilities?.structuredOutput
    }
  };
}

// The Claude Agent SDK's createSdkMcpServer() returns { type: "sdk", name,
// instance: McpServer }, and the SDK recognises an in-process server ONLY by
// that shape (sdk.mjs: `c.type === "sdk" && "instance" in c`).
function isSdkServerConfig(x) {
  return !!x && typeof x === "object" && x.type === "sdk" && "instance" in x && !!x.instance;
}

// The SDK starts an in-process server with `instance.connect(transport)`
// (sdk.mjs connectSdkMcpServer), so anything without connect() is not one:
// accepting it would only move the failure into the middle of a session.
function isMcpServerInstance(x) {
  return !!x && typeof x === "object" && typeof x.connect === "function";
}

// The transports an entry may name: the Claude Agent SDK's McpServerConfig
// (sdk.d.ts) is stdio (type optional) | sse | http | sdk, and the other
// drivers take a subset of those.
const MCP_TYPES = ["stdio", "http", "sse", "sdk"];

// Callers hand over an in-process server four ways: the SDK's own object
// ({ gate: server } or [server]), a wrapper around it ([{ name, instance: server }]),
// an entry this module already normalized ({ name, type: "sdk", instance, server }),
// or the bare McpServer. Find the raw McpServer and, when the caller supplied
// one, the SDK-shaped config that holds it (returned by reference, never copied).
function unwrapSdkServer(s) {
  if (isSdkServerConfig(s.server) && !isSdkServerConfig(s.server.instance)) {
    return { instance: s.server.instance, config: s.server };
  }
  let cur = s;
  for (let depth = 0; depth < 4; depth++) {
    const inner = cur.instance;
    if (!inner || typeof inner !== "object") break;
    if (isSdkServerConfig(inner)) { cur = inner; continue; }
    return { instance: inner, config: cur.type === "sdk" ? cur : null };
  }
  // A bare McpServer (it has connect() and no `instance`) passed without a wrapper.
  if (cur === s && typeof s.connect === "function") return { instance: s, config: null };
  return null;
}

// Providers report an MCP tool as "mcp__<server>__<tool>", and decidePermission()
// matches <server> against the names a run was given. That only works when the
// name survives unchanged and cannot be split in two ways: no spaces or dots
// (providers rewrite them), no "__", no "_" at either end.
function isPlainMcpServerName(name) {
  return name.length <= 64 && /^[A-Za-z0-9](?:[A-Za-z0-9-]|_(?!_))*$/.test(name) && !name.endsWith("_");
}

/**
 * Split an MCP tool name as providers report it, "mcp__<server>__<tool>", into
 * its server and tool (for building a decidePermission() request). The server
 * ends at the first "__" after the prefix: a server name accepted by
 * normalizeMcpServers(…, { strict: true }) never contains "__" and never ends
 * in "_", so that split is the only one possible.
 *
 * Returns null for anything else — no prefix, an empty part, or a server part
 * that is not such a plain name — and the driver then classifies the request
 * as kind "other", which no policy short of "allow-all" lets through.
 *
 * @param {unknown} toolName
 * @returns {{ server: string, tool: string } | null}
 */
export function parseMcpToolName(toolName) {
  if (typeof toolName !== "string" || !toolName.startsWith("mcp__")) return null;
  const end = toolName.indexOf("__", 5);
  if (end < 0) return null;
  const server = toolName.slice(5, end);
  const tool = toolName.slice(end + 2);
  if (!server || !tool || !isPlainMcpServerName(server)) return null;
  return { server, tool };
}

/**
 * Normalize MCP server definitions so every driver (Claude SDK, ACP, Codex)
 * receives a uniform array. The result is safe to normalize again.
 *
 * Accepts an array `[{ name, type, command, args, env, url, headers, instance }]`
 * or a map `{ [name]: { type, command, args, env, url, headers, ... } }`. In map
 * form the KEY is the server's name: a `name` inside the config never overrides
 * it, because the key is what the caller's permission rules and the
 * `mcp__<name>__tool` prefix are written against.
 *
 * `type`, when given, decides the transport and must be "stdio", "http",
 * "sse" or "sdk" (the Claude Agent SDK's McpServerConfig); without it the
 * transport is read from what the entry holds: url → http, command → stdio,
 * instance → sdk. An in-process instance must have connect(), as McpServer does.
 *
 * Entries returned:
 *   - `{ name, type: "stdio", command, args: string[], env: [{ name, value }] }`
 *   - `{ name, type: "http" | "sse", url, headers }`
 *   - `{ name, type: "sdk", instance, server }` for an in-process server made with
 *     the Claude Agent SDK's createSdkMcpServer(). `server` is the object the SDK
 *     wants under `mcpServers[name]` — the caller's own object, untouched, when
 *     they passed the SDK's `{ type: "sdk", name, instance }` shape. `instance` is
 *     the raw McpServer inside it. Only the Claude driver can run these.
 *
 * @param {Array<object> | Record<string, object> | null | undefined} input
 * @param {{ strict?: boolean }} [opts] strict: throw (plain Error) on an entry
 *   with no name, a duplicate name, an unknown type, or no usable transport,
 *   instead of dropping it; and on a name that is not plain (letters, digits, "-" and
 *   single "_", at most 64 characters), because providers report MCP tools as
 *   "mcp__<server>__<tool>" and the permission rule must be able to tell whose
 *   tool it is. AgentRuntime.runAgent uses strict so a server the host asked
 *   for can never go missing, or go unrecognised, without a word.
 * @returns {Array<object>}
 */
export function normalizeMcpServers(input, { strict = false } = {}) {
  if (!input) return [];
  if (typeof input !== "object") {
    if (strict) throw new Error("mcpServers must be an array or a { name: config } map");
    return [];
  }
  // Keep each config object by reference (no spread) so an SDK server survives untouched.
  const pairs = Array.isArray(input)
    ? input.map(cfg => [cfg && typeof cfg === "object" ? cfg.name : "", cfg])
    : Object.entries(input);

  const out = [];
  const seen = new Set();
  const problem = (why) => { if (strict) throw new Error(why); };

  for (const [rawName, s] of pairs) {
    const name = String(rawName ?? "").trim();
    if (!s || typeof s !== "object") { problem(`MCP server "${name || "?"}" is not an object`); continue; }
    if (!name) { problem("An MCP server entry has no name"); continue; }
    if (seen.has(name)) { problem(`MCP server name "${name}" is used twice`); continue; }
    if (strict && !isPlainMcpServerName(name)) {
      problem(
        `MCP server name "${name}" cannot be used: names may hold letters, digits, "-" and single "_" only, ` +
        "start and end with a letter or digit, and be at most 64 characters"
      );
    }

    // A target that is not text (or is blank) is no target: { type: "http" } on
    // its own must not turn into the url "undefined" and reach a provider.
    const url = typeof s.url === "string" ? s.url.trim() : "";
    const command = typeof s.command === "string" ? s.command.trim() : "";

    // The transport is the one the entry names; only an entry with no `type`
    // has it worked out from what it holds. A named type outside MCP_TYPES is
    // refused, never guessed: a "ws" server sent on as http fails obscurely
    // inside the provider, and a "stdio" entry with a stray url is not http.
    const named = s.type !== undefined && s.type !== null && s.type !== "";
    if (named && !MCP_TYPES.includes(s.type)) {
      problem(`MCP server "${name}" has an unknown type ${JSON.stringify(s.type)}: use "stdio", "http", "sse" or an in-process (sdk) server`);
      continue;
    }
    const type = named ? s.type : s.url !== undefined ? "http" : s.command !== undefined ? "stdio" : "sdk";

    let entry = null;
    if (type === "http" || type === "sse") {
      if (url) {
        entry = {
          name,
          type,
          url,
          headers: s.headers && typeof s.headers === "object" ? { ...s.headers } : {}
        };
      }
    } else if (type === "stdio") {
      if (command) {
        const envEntries = Array.isArray(s.env)
          ? s.env.filter(e => e && e.name != null).map(e => ({ name: String(e.name), value: String(e.value ?? "") }))
          : Object.entries(s.env || {}).map(([k, v]) => ({ name: k, value: String(v ?? "") }));
        entry = {
          name,
          type: "stdio",
          command,
          args: Array.isArray(s.args) ? s.args.map(String) : [],
          env: envEntries
        };
      }
    } else {
      const sdk = unwrapSdkServer(s);
      if (sdk && isMcpServerInstance(sdk.instance)) {
        entry = {
          name,
          type: "sdk",
          instance: sdk.instance,
          server: sdk.config || { type: "sdk", name, instance: sdk.instance }
        };
      }
    }

    if (!entry) { problem(`MCP server "${name}" has no command, url or in-process instance`); continue; }
    seen.add(name);
    out.push(entry);
  }
  return out;
}

/**
 * The names of the MCP servers a call was given, after normalizing. This is the
 * `mcpServerNames` list decidePermission() checks "allow-mcp" against.
 * @param {Array<object> | Record<string, object> | null | undefined} input
 * @returns {string[]}
 */
export function mcpServerNamesOf(input) {
  return normalizeMcpServers(input).map(s => s.name);
}

/**
 * Normalize a provider/model selection object (or shorthand "provider:model").
 *
 * @param {object | string | null | undefined} sel
 * @param {{ providerIds?: string[] }} [opts] providerIds: the registered provider
 *   ids. When given, a string is split at its first colon only if the text before
 *   it is one of them, so a model id that itself contains a colon
 *   ("anthropic.claude-v2:1") stays a model id. Without the list every string
 *   with a colon is read as "provider:model".
 * @returns {{ provider: string, model: string, effort: string }}
 */
export function normalizeSelection(sel, { providerIds } = {}) {
  if (!sel) return { provider: "", model: "", effort: "" };
  if (typeof sel === "string") {
    const text = sel.trim();
    const idx = text.indexOf(":");
    if (idx > 0) {
      const head = text.slice(0, idx).trim();
      if (!Array.isArray(providerIds) || providerIds.includes(head)) {
        return { provider: head, model: text.slice(idx + 1).trim(), effort: "" };
      }
    }
    return { provider: "", model: text, effort: "" };
  }
  if (typeof sel !== "object") return { provider: "", model: "", effort: "" };
  return {
    provider: String(sel.provider || "").trim(),
    model: String(sel.model || "").trim(),
    effort: String(sel.effort || "").trim()
  };
}

/**
 * A promise with its resolve/reject handles, already marked as handled. Use it
 * for "this will finish later" promises that something may reject before anyone
 * awaits them (a turn cancelled while the request that starts it is still in
 * flight). Whoever awaits `promise` still sees the rejection; when nobody does,
 * Node does not treat it as an unhandled rejection and kill the host process.
 * @returns {{ promise: Promise<any>, resolve: (value?: any) => void, reject: (err: unknown) => void }}
 */
export function createDeferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  promise.catch(() => { /* observed here so it can never be "unhandled" */ });
  return { promise, resolve, reject };
}

// ─── The shared permission rule ──────────────────────────────────────────────

/**
 * The permission policies a host can ask for, from tightest to loosest.
 *   "deny-all"  — the model may use no tool at all.
 *   "allow-mcp" — only tools of the MCP servers this call was given, plus
 *                 built-in tools the host named exactly in allowBuiltinTools.
 *   "allow-web" — as allow-mcp, plus web search / web fetch.
 *   "allow-all" — everything. Only for a host that asks for it by name.
 */
export const PERMISSION_POLICIES = Object.freeze(["deny-all", "allow-mcp", "allow-web", "allow-all"]);

/**
 * What a permission request is about. The DRIVER classifies it from the
 * protocol's own structured fields (never from a human-readable title);
 * anything it cannot classify with certainty is "other".
 *   "mcp"        — a tool of an MCP server; `server` names it (parseMcpToolName
 *                  reads it from "mcp__<server>__<tool>").
 *   "shell"      — running a command or script.
 *   "file-read"  — reading, listing or searching files.
 *   "file-write" — creating, editing, moving or deleting files.
 *   "web"        — web search or fetching a URL.
 *   "other"      — anything else, or not sure.
 */
export const PERMISSION_KINDS = Object.freeze(["mcp", "shell", "file-read", "file-write", "web", "other"]);

const deny = (message) => ({ allow: false, message });

// Read a field only if the object holds it ITSELF. An inherited value — from a
// polluted Object.prototype, or a prototype the caller never meant to share —
// is never taken as a policy, a kind, a server or an approval.
const own = (obj, key) => (
  obj !== null && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined
);

// The prefix providers give MCP tools ("mcp__<server>__<tool>"). No built-in
// tool starts with it.
const MCP_TOOL_PREFIX = /^mcp__/i;

/**
 * The one rule every driver uses to answer "may the model do this?". It never
 * throws and never allows something it does not recognise.
 *
 * Order of the rules:
 *   1. unknown policy, or a request that is not an object with a known `kind` → deny.
 *   2. "deny-all" → deny.
 *   3. "allow-mcp" → allow only kind "mcp" whose `server` is in mcpServerNames,
 *      plus a non-MCP tool whose `tool` is named exactly in allowBuiltinTools.
 *      A tool named "mcp__…" is never a built-in, whatever kind the driver
 *      gave it, so it cannot come in through allowBuiltinTools.
 *   4. "allow-web" → as allow-mcp, plus kind "web".
 *   5. "allow-all" → allow.
 *   6. If the policy allowed it and a handler is given, the handler has the last
 *      word: `await handler(request)` must return an object (not an array) with
 *      its own `allow === true` (it may add `message` / `updatedInput`). A throw,
 *      a timeout, undefined, true, "yes", an inherited `allow` or any other
 *      shape is a deny. The handler is never asked about something the policy
 *      already denied, so it cannot widen the policy.
 *
 * Only the arguments' own properties are read (args, request and the
 * handler's answer), so nothing inherited — a polluted Object.prototype — can
 * supply a policy, a kind, a server or an approval.
 *
 * @param {{
 *   policy: string,
 *   allowBuiltinTools?: string[],
 *   mcpServerNames?: string[],
 *   handler?: ((request: object) => Promise<object> | object) | null,
 *   handlerTimeoutMs?: number,
 *   request: {
 *     provider: string,
 *     kind: "mcp" | "shell" | "file-read" | "file-write" | "web" | "other",
 *     server: string | null,
 *     tool: string,
 *     input: object | null,
 *     raw: unknown
 *   }
 * }} args
 *   request.server is the MCP server name for kind "mcp", else null.
 *   request.tool is the tool / command name exactly as the provider reports it.
 *   request.input is the arguments object or null; request.raw is the provider's
 *   original request, untouched.
 *   handlerTimeoutMs (default 0 = wait for ever) turns a handler that does not
 *   answer in time into a deny; a driver sets it when its protocol cannot wait.
 * @returns {Promise<{ allow: boolean, message: string, updatedInput?: object }>}
 */
export async function decidePermission(args) {
  try {
    const policy = own(args, "policy");
    const allowBuiltinTools = own(args, "allowBuiltinTools");
    const mcpServerNames = own(args, "mcpServerNames");
    const handler = own(args, "handler") ?? null;
    const handlerTimeoutMs = own(args, "handlerTimeoutMs") ?? 0;
    const request = own(args, "request");

    if (typeof policy !== "string" || !PERMISSION_POLICIES.includes(policy)) {
      return deny(`Denied: unknown permission policy ${JSON.stringify(policy ?? null)}.`);
    }
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      return deny("Denied: the permission request was not an object.");
    }
    const kind = own(request, "kind");
    if (typeof kind !== "string" || !PERMISSION_KINDS.includes(kind)) {
      return deny(`Denied: unknown request kind ${JSON.stringify(kind ?? null)}.`);
    }
    const rawTool = own(request, "tool");
    const tool = typeof rawTool === "string" ? rawTool : "";
    const label = tool || kind;

    if (policy === "deny-all") {
      return deny(`Denied: this step may not use tools (asked for ${label}).`);
    }

    if (policy !== "allow-all") {
      const servers = Array.isArray(mcpServerNames) ? mcpServerNames : [];
      const builtins = Array.isArray(allowBuiltinTools) ? allowBuiltinTools : [];
      const rawServer = own(request, "server");
      const server = typeof rawServer === "string" ? rawServer : "";

      const mcpOk = kind === "mcp" && server !== "" && servers.includes(server);
      // A built-in is never an MCP tool: an MCP server that names its tool
      // "Bash" must not ride in on the host's allowBuiltinTools entry, and nor
      // may an "mcp__<server>__<tool>" the driver could not read (and so
      // classified "other") ride in on an entry that names it.
      const builtinOk = kind !== "mcp" && tool !== "" && !MCP_TOOL_PREFIX.test(tool) && builtins.includes(tool);
      const webOk = policy === "allow-web" && kind === "web";

      if (!mcpOk && !builtinOk && !webOk) {
        const what = kind === "mcp"
          ? `MCP server ${JSON.stringify(server || null)} was not given to this run`
          : `${kind} is outside the "${policy}" policy`;
        return deny(`Denied: ${label} — ${what}.`);
      }
    }

    if (handler == null) return { allow: true, message: `Allowed by the "${policy}" policy.` };
    if (typeof handler !== "function") return deny("Denied: the permission handler is not a function.");

    let answer;
    try {
      answer = await withHandlerTimeout(handler, request, handlerTimeoutMs);
    } catch (err) {
      return deny(`Denied: the permission handler failed (${err?.message || String(err)}).`);
    }
    const isAnswer = answer !== null && typeof answer === "object" && !Array.isArray(answer);
    const said = isAnswer ? own(answer, "message") : undefined;
    if (!isAnswer || own(answer, "allow") !== true) {
      return deny((typeof said === "string" && said.trim()) || `Denied by the host's permission handler (${label}).`);
    }
    const result = { allow: true, message: typeof said === "string" ? said : "" };
    const updated = own(answer, "updatedInput");
    if (updated && typeof updated === "object" && !Array.isArray(updated)) result.updatedInput = updated;
    return result;
  } catch (err) {
    // Reached only by something like a getter that throws on the arguments.
    return deny(`Denied: the permission check itself failed (${err?.message || String(err)}).`);
  }
}

function withHandlerTimeout(handler, request, timeoutMs) {
  const ms = Number(timeoutMs);
  if (!(ms > 0)) return Promise.resolve().then(() => handler(request));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
    Promise.resolve().then(() => handler(request)).then(
      value => { clearTimeout(timer); resolve(value); },
      err => { clearTimeout(timer); reject(err); }
    );
  });
}
