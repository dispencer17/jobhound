// A stand-in for @anthropic-ai/claude-agent-sdk that the Claude driver's tests
// inject (createClaudeAdapter({ sdk }) or ClaudeDriver.create({ sdk })). It
// never starts a process and never talks to a model.
//
// What it does copies the SDK that is installed, 0.3.337 with its bundled
// Claude Code 2.1.337, and each rule names its source. sdk.d.ts and sdk.mjs
// below mean node_modules/@anthropic-ai/claude-agent-sdk/.
//
//   - query() checks `mcpServers` the way sdk.mjs does before a session
//     starts: an entry is in-process only when `type === "sdk" && "instance" in
//     entry`; every other entry is sent to Claude Code as JSON, so a value that
//     cannot be serialised (a bare McpServer is circular) throws synchronously
//     "The session was not started, because the mcpServers option can't be
//     sent to Claude Code: …" (sdk.mjs, the initialize-request check).
//   - With no permissionMode the session may start in "auto", where a model
//     classifier approves calls and canUseTool is asked only when it cannot
//     decide (sdk.d.ts Options.permissionMode). This fake's classifier approves
//     everything: the worst case the documentation allows.
//   - "default": allowedTools rules pre-approve; Read, Glob and Grep inside the
//     working folder run without asking (Claude Code's read-only tools); every
//     other call asks canUseTool(toolName, input, { signal, toolUseID,
//     mcpServer: { name, source } }) (sdk.d.ts CanUseTool). "dontAsk" denies
//     whatever no rule pre-approves; "bypassPermissions" asks nobody.
//   - An ask rule naming a whole tool (`settings.permissions.ask`, the "flag
//     settings" layer: sdk.d.ts Options.settings, Settings.permissions.ask)
//     is checked BEFORE the tool's own check, so it sends even Read, Glob and
//     Grep to canUseTool (bundled CLI 2.1.337, the permission check: deny
//     rules, then whole-tool ask rules, then tool.checkPermissions, then allow
//     rules; sdk.d.ts CanUseTool `matchedAskRule`). Under "dontAsk" an ask is a deny.
//   - The source canUseTool reports for an MCP server given in `mcpServers`
//     is "sdk" for an in-process server and "dynamic" for a stdio / http / sse
//     one: Claude Code reads the initialize-delivered set "as --mcp-config"
//     (CLI 2.1.337: `source ?? (… serverType === "sdk" ? "sdk" : scope ??
//     "dynamic")`; sdk.d.ts McpServerProvenance).
//   - Unless `verbatimPrompts: true`, a string prompt has its `@path` file
//     mentions expanded: Claude Code reads the file into the turn without
//     asking canUseTool (sdk.d.ts Options.verbatimPrompts; the SDK marks the
//     prompt `client_composed: true` only with that option, sdk.mjs). In CLI
//     2.1.337 the deny-rule check for a typed mention looks only at rules that
//     name a path, so the whole-tool Read deny that `tools: []` adds does not
//     cover it. The fake records each such path in `session.attachedFiles`.
//   - Without `strictMcpConfig: true` the session also carries the account's
//     claude.ai connector servers (source "claudeai"); `settingSources: []`
//     does not remove them (seen in a live handshake).
//   - `tools` is the set of built-in tools ([] = none); MCP tools come from the
//     servers. A tool the session does not have cannot be called.
//   - The stream is system/init, then assistant / user messages, then one
//     result (sdk.d.ts SDKSystemMessage, SDKAssistantMessage, SDKResult*).
//   - When Claude Code exits non-zero after an error result, the iterator
//     throws "Claude Code returned an error result: <text>", where <text> is
//     `result` for an is_error "success" result without `errors`, else the
//     joined `errors`; with no text it throws the exit error itself (sdk.mjs
//     readMessages).
//   - Aborting the session's abortController makes the iterator and pending
//     control requests throw "Operation aborted" (sdk.mjs).
//   - supportedModels() rows are ModelInfo; accountInfo() is the
//     initialization's `account` (sdk.mjs: `accountInfo(){return(await
//     this.initialization).account}`). Signed in with a subscription it holds
//     email, organization, subscriptionType, apiProvider and no tokenSource;
//     signed out it is { tokenSource: "none", apiProvider: "firstParty" }
//     (seen in live handshakes).

export const MODEL_ROWS = Object.freeze([
  { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)", description: "Opus 5.5 · Most capable" },
  {
    value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus", description: "Opus 5.5",
    supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"], supportsAdaptiveThinking: true, supportsAutoMode: true
  },
  {
    value: "sonnet", resolvedModel: "claude-sonnet-5", displayName: "Sonnet", description: "Sonnet 5",
    supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "max"], supportsAdaptiveThinking: true
  },
  {
    value: "haiku", resolvedModel: "claude-haiku-4-5-20251001", displayName: "Haiku", description: "Haiku 4.5",
    supportsThinkingOff: true
  },
  // A full id with no effort fields at all, as the live list has it.
  { value: "claude-haiku-4-5-20251001", resolvedModel: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5", description: "Haiku 4.5", overflow: true }
]);

export const SIGNED_IN_ACCOUNT = Object.freeze({
  email: "someone@example.com",
  organization: "Example",
  subscriptionType: "max",
  apiProvider: "firstParty"
});

export const SIGNED_OUT_ACCOUNT = Object.freeze({ tokenSource: "none", apiProvider: "firstParty" });

// The claude.ai connectors a signed-in account brings into every session that
// is not strict about its MCP configuration.
export const DEFAULT_CONNECTORS = Object.freeze([
  { name: "claude_ai_Gmail", tools: ["send_email", "search"] }
]);

const READ_ONLY_AUTO = new Set(["Read", "Glob", "Grep"]);

class AbortError extends Error {}
const abortError = () => new AbortError("Operation aborted");

const tick = () => new Promise(resolve => setImmediate(resolve));

function copy(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// The real check (sdk.mjs) serialises every entry that is not an in-process server.
function checkMcpServers(servers) {
  if (!servers || typeof servers !== "object") return;
  for (const cfg of Object.values(servers)) {
    if (cfg && cfg.type === "sdk" && "instance" in cfg) continue;
    try {
      JSON.stringify(cfg);
    } catch (err) {
      const [first] = String(err?.message || err).split("\n");
      throw new Error(
        `The session was not started, because the mcpServers option can't be sent to Claude Code: ${first.replace(/\.$/, "")}. Fix that value and try again.`
      );
    }
  }
}

// The flag-settings ask rules of a session (Options.settings is an object or
// a JSON string; a file path is not read here).
function askRulesOf(settings) {
  let s = settings;
  if (typeof s === "string") {
    try { s = JSON.parse(s); } catch { return []; }
  }
  const ask = s && typeof s === "object" ? s.permissions?.ask : undefined;
  return Array.isArray(ask) ? ask.filter(r => typeof r === "string") : [];
}

// `@path` mentions as Claude Code finds them in typed text: an "@" at the
// start of a word (so an e-mail address is not one), up to the next space.
function atMentions(prompt) {
  if (typeof prompt !== "string") return [];
  return [...prompt.matchAll(/(^|\s)@(\S+)/g)].map(m => m[2]);
}

// Permission rules as allowedTools spells them: an exact tool name, or an MCP
// server-level spec (mcp__server, mcp__server__*, mcp__*) per sdk.d.ts.
function ruleAllows(rules, toolName) {
  if (!Array.isArray(rules)) return false;
  for (const rule of rules) {
    if (rule === toolName) return true;
    if (toolName.startsWith("mcp__")) {
      if (rule === "mcp__*") return true;
      const server = toolName.slice(5).split("__")[0];
      if (rule === `mcp__${server}` || rule === `mcp__${server}__*`) return true;
    }
  }
  return false;
}

/**
 * A fake of the whole SDK module.
 *
 * @param {{
 *   models?: object[],
 *   account?: object | null,         // what accountInfo() returns (null: the method is missing)
 *   initAccount?: object | null,     // initializationResult().account (defaults to `account`)
 *   noAccountMethods?: boolean,      // neither accountInfo() nor initializationResult() exist
 *   connectors?: Array<{ name: string, tools: string[] }>,
 *   hangInit?: boolean,              // control requests never answer (until abort)
 *   initError?: string,              // control requests reject with this message
 *   turn?: Array<object> | ((session: object) => Array<object>),
 *   structuredOutput?: unknown,
 *   classifier?: (toolName: string) => boolean   // auto mode's verdict
 * }} [behaviour]
 *   A turn is a list of steps the "model" takes, in order:
 *     { text }                  — an assistant text block
 *     { thinking }              — an assistant thinking block
 *     { tool, input }           — a tool call (checked as described above)
 *     { assistantError }        — an assistant message carrying `error`
 *     { hang: true }            — nothing more happens until the session is aborted
 *     { result: { ... } }       — the result message's fields (default: success)
 *     { exit: code }            — after the result, Claude Code exits with this code
 *   Without a { result } step a success result ends the turn.
 */
export function createFakeClaudeSdk(behaviour = {}) {
  const sessions = [];

  function query({ prompt, options = {} } = {}) {
    checkMcpServers(options.mcpServers);
    const session = makeSession({ prompt, options, behaviour });
    sessions.push(session);
    return session.query;
  }

  return {
    query,
    sessions,
    get last() { return sessions[sessions.length - 1]; }
  };
}

function makeSession({ prompt, options, behaviour }) {
  const signal = options.abortController?.signal || null;
  const startMode = options.permissionMode ?? "auto";
  const servers = new Map();
  for (const [name, cfg] of Object.entries(options.mcpServers || {})) {
    servers.set(name, { source: cfg && cfg.type === "sdk" ? "sdk" : "dynamic", tools: null });
  }
  if (options.strictMcpConfig !== true) {
    for (const c of behaviour.connectors || DEFAULT_CONNECTORS) {
      if (!servers.has(c.name)) servers.set(c.name, { source: "claudeai", tools: c.tools });
    }
  }
  const builtins = Array.isArray(options.tools) ? options.tools : [];
  const askRules = askRulesOf(options.settings);

  const session = {
    prompt,
    options,
    startMode,
    servers,
    askRules,
    toolLog: [],
    canUseToolCalls: [],
    attachedFiles: [],
    messages: [],
    query: null
  };

  const aborted = () => !!signal?.aborted;
  const untilAbort = () => new Promise((_, reject) => {
    if (!signal) return; // the real SDK without an abortController waits for ever too
    if (signal.aborted) { reject(abortError()); return; }
    signal.addEventListener("abort", () => reject(abortError()), { once: true });
  });

  async function control(value) {
    await tick();
    if (aborted()) throw abortError();
    if (behaviour.initError) throw new Error(behaviour.initError);
    if (behaviour.hangInit) await untilAbort();
    return value();
  }

  const account = behaviour.account === undefined ? SIGNED_IN_ACCOUNT : behaviour.account;
  const initAccount = behaviour.initAccount === undefined ? account : behaviour.initAccount;
  const models = behaviour.models || MODEL_ROWS;

  function available(toolName) {
    if (toolName.startsWith("mcp__")) {
      const rest = toolName.slice(5);
      const cut = rest.indexOf("__");
      if (cut < 0) return null;
      const server = servers.get(rest.slice(0, cut));
      if (!server) return null;
      if (server.tools && !server.tools.includes(rest.slice(cut + 2))) return null;
      return { name: rest.slice(0, cut), source: server.source };
    }
    return builtins.includes(toolName) ? {} : null;
  }

  async function decide(toolName, input, toolUseID, provenance) {
    const rules = options.allowedTools;
    if (startMode === "bypassPermissions") return { allowed: true, asked: false, input };
    if (startMode === "auto") {
      const verdict = behaviour.classifier ? behaviour.classifier(toolName) : true;
      if (verdict !== undefined) return { allowed: !!verdict, asked: false, input, message: verdict ? "" : "classifier denied" };
    }
    // A whole-tool ask rule comes before the tool's own check and before allow rules.
    const askRule = askRules.includes(toolName);
    if (startMode === "dontAsk") {
      return !askRule && ruleAllows(rules, toolName)
        ? { allowed: true, asked: false, input }
        : { allowed: false, asked: false, input, message: `Permission to use ${toolName} has been denied.` };
    }
    // "default" (and "auto" when the classifier could not decide)
    if (!askRule && ruleAllows(rules, toolName)) return { allowed: true, asked: false, input };
    if (!askRule && READ_ONLY_AUTO.has(toolName)) return { allowed: true, asked: false, input };
    if (typeof options.canUseTool !== "function") {
      return { allowed: false, asked: false, input, message: "No permission prompt is available." };
    }
    const extra = { signal: signal || new AbortController().signal, toolUseID, suggestions: [] };
    if (provenance?.name) extra.mcpServer = { name: provenance.name, source: provenance.source };
    session.canUseToolCalls.push({ toolName, input, options: extra });
    const answer = await options.canUseTool(toolName, input, extra);
    if (answer && answer.behavior === "allow") {
      return { allowed: true, asked: true, input: answer.updatedInput ?? input };
    }
    return { allowed: false, asked: true, input, message: String(answer?.message || "denied") };
  }

  const base = { session_id: "00000000-0000-4000-8000-0000000000aa" };
  let seq = 0;
  const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

  async function* stream() {
    await tick();
    if (aborted()) throw abortError();
    const init = {
      type: "system",
      subtype: "init",
      apiKeySource: "none",
      claude_code_version: "2.1.337",
      cwd: options.cwd || process.cwd(),
      tools: [...builtins],
      mcp_servers: [...servers].map(([name, s]) => ({ name, status: "connected", source: s.source })),
      model: options.model || "claude-opus-5-5",
      permissionMode: startMode,
      slash_commands: [],
      output_style: "default",
      skills: [],
      plugins: [],
      uuid: uuid(),
      ...base
    };
    session.messages.push(init);
    yield init;

    // The turn-start attachment pass: `@path` mentions in a prompt that was
    // not sent verbatim are read into the turn, no permission asked.
    if (options.verbatimPrompts !== true) session.attachedFiles.push(...atMentions(prompt));

    const steps = typeof behaviour.turn === "function" ? behaviour.turn(session) : (behaviour.turn || [{ text: "ok" }]);
    let resultFields = null;
    let exitCode = null;
    let lastText = "";
    let turns = 1;

    for (const step of steps) {
      await tick();
      if (aborted()) throw abortError();
      if (step.hang) { await untilAbort(); }
      if (step.text !== undefined || step.thinking !== undefined) {
        const content = step.thinking !== undefined
          ? [{ type: "thinking", thinking: step.thinking, signature: "" }]
          : [{ type: "text", text: step.text }];
        if (step.text !== undefined) lastText = step.text;
        const msg = { type: "assistant", message: { role: "assistant", content }, parent_tool_use_id: null, uuid: uuid(), ...base };
        session.messages.push(msg);
        yield msg;
      }
      if (step.assistantError) {
        const msg = {
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: step.errorText || "API Error" }] },
          error: step.assistantError,
          parent_tool_use_id: null,
          uuid: uuid(),
          ...base
        };
        session.messages.push(msg);
        yield msg;
      }
      if (step.tool) {
        turns++;
        const id = `toolu_${String(seq + 1).padStart(4, "0")}`;
        const input = step.input || {};
        const call = { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: step.tool, input }] }, parent_tool_use_id: null, uuid: uuid(), ...base };
        session.messages.push(call);
        yield call;
        const provenance = available(step.tool);
        let entry;
        if (!provenance) {
          entry = { tool: step.tool, available: false, asked: false, allowed: false, input };
        } else {
          const d = await decide(step.tool, input, id, provenance);
          entry = { tool: step.tool, available: true, asked: d.asked, allowed: d.allowed, input: d.input, message: d.message || "" };
        }
        session.toolLog.push(entry);
        const resultText = !entry.available
          ? `<tool_use_error>Error: No such tool available: ${step.tool}</tool_use_error>`
          : entry.allowed ? "done" : entry.message;
        const back = {
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: resultText, is_error: !entry.allowed }] },
          parent_tool_use_id: null,
          uuid: uuid(),
          ...base
        };
        session.messages.push(back);
        yield back;
      }
      if (step.result) resultFields = step.result;
      if (step.exit !== undefined) exitCode = step.exit;
    }

    await tick();
    if (aborted()) throw abortError();
    const result = {
      type: "result",
      subtype: "success",
      duration_ms: 10,
      duration_api_ms: 8,
      is_error: false,
      num_turns: turns,
      result: lastText,
      stop_reason: "end_turn",
      total_cost_usd: 0.002,
      usage: { input_tokens: 10, output_tokens: 5 },
      modelUsage: {},
      permission_denials: session.toolLog.filter(e => e.available && !e.allowed).map(e => ({ tool_name: e.tool, tool_use_id: "", tool_input: e.input })),
      ...(options.outputFormat && behaviour.structuredOutput !== undefined ? { structured_output: copy(behaviour.structuredOutput) } : {}),
      uuid: uuid(),
      ...base,
      ...(resultFields || {})
    };
    session.messages.push(result);
    yield result;

    if (exitCode !== null && exitCode !== 0) {
      // sdk.mjs readMessages: the exit error is replaced by the error result's text.
      let text;
      if (result.is_error) {
        text = result.subtype === "success" && result.errors === undefined
          ? result.result
          : (result.errors ?? []).map(e => String(e).trim()).filter(Boolean).join("; ");
      }
      if (text) throw new Error(`Claude Code returned an error result: ${text}`);
      throw new Error(`Claude Code process exited with code ${exitCode}`);
    }
  }

  const gen = stream();
  gen.supportedModels = () => control(() => copy(models));
  gen.supportedCommands = () => control(() => []);
  gen.mcpServerStatus = () => control(() => [...servers].map(([name, s]) => ({ name, status: "connected", source: s.source, scope: s.source })));
  if (!behaviour.noAccountMethods) {
    if (account !== null) gen.accountInfo = () => control(() => copy(account));
    gen.initializationResult = () => control(() => ({
      commands: [],
      agents: [],
      output_style: "default",
      available_output_styles: ["default"],
      models: copy(models),
      account: copy(initAccount) ?? {},
      claude_code_version: "2.1.337"
    }));
  }
  gen.interrupt = async () => undefined;
  session.query = gen;
  return session;
}
