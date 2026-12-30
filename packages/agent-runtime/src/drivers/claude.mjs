// Anthropic Claude driver & adapter — wraps @anthropic-ai/claude-agent-sdk on
// the user's Claude.ai subscription. It deliberately strips ANTHROPIC_API_KEY
// and ANTHROPIC_AUTH_TOKEN (in any letter case on Windows) so nothing bills
// pay-as-you-go API credits.
//
// Every session it starts is isolated: no settings files, no saved transcript,
// no MCP server except the ones the call was given (strictMcpConfig, so the
// account's claude.ai connectors stay out), built-in tools limited to what the
// call allows, the prompt delivered as written (no `@path` file expansion),
// and permission mode "default" with every permission question answered by
// decidePermission() (contracts.mjs); with a permission handler, an ask rule
// for each built-in so Claude Code asks about the calls it would otherwise
// run unasked. No session ever runs as bypassPermissions.
//
// Option names and meanings are those of the SDK actually installed
// (node_modules/@anthropic-ai/claude-agent-sdk 0.3.337, sdk.d.ts).
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { locateBinary, defaultCliDirs, cmdShimTarget, cleanEnv } from "../binary.mjs";
import { claudeSpend, reportSpend } from "../spend.mjs";
import { claudeLimits, noLimits } from "../limits.mjs";
import {
  RuntimeError,
  normalizeModel,
  normalizeMcpServers,
  parseMcpToolName,
  decidePermission,
  PERMISSION_POLICIES
} from "../contracts.mjs";

const PROVIDER = "claude";
const SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";
const API_KEY_VARS = Object.freeze(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]);

/** Default time limit for one structured() call (10 minutes), as the other drivers use. */
const STRUCTURED_TIMEOUT_MS = 600000;
/** How long listModels() waits for the handshake when the caller sets no limit. */
const LIST_MODELS_TIMEOUT_MS = 30000;

const WEB_TOOLS = Object.freeze(["WebSearch", "WebFetch"]);

// The SDK's own sign-in command. `claude login` is not one: Claude Code 2.1.x
// reads "login" there as a prompt (`claude auth --help` lists login, logout,
// status).
const LOGIN_HINT = "Run `claude auth login` in a terminal to sign in with your Claude.ai account.";

/**
 * How to install Claude Code and sign in, for when no Claude Code program is
 * found. The commands are Claude Code's own native installers
 * (code.claude.com/docs/en/setup, December 2026).
 * @param {string} [platform]
 * @returns {string}
 */
export function claudeInstallHint(platform = process.platform) {
  return platform === "win32"
    ? "Install Claude Code: in PowerShell run `irm https://claude.ai/install.ps1 | iex`, then open a new terminal and run `claude auth login` to sign in with your Claude.ai account."
    : "Install Claude Code: in a terminal run `curl -fsSL https://claude.ai/install.sh | bash`, then run `claude auth login` to sign in with your Claude.ai account.";
}

// What a permission request is about, by the tool names Claude Code reports
// (sdk.d.ts BUILTIN_TOOL_NAMES, plus the older names it still aliases).
// Anything not listed is "other", which no policy short of "allow-all" lets
// through unless the host named the tool in allowBuiltinTools.
const TOOL_KINDS = new Map([
  ...["WebSearch", "WebFetch"].map(n => [n, "web"]),
  ...["Bash", "PowerShell", "BashOutput", "KillShell", "KillBash", "Monitor"].map(n => [n, "shell"]),
  ...["Read", "Glob", "Grep", "LS", "NotebookRead"].map(n => [n, "file-read"]),
  ...["Write", "Edit", "MultiEdit", "NotebookEdit"].map(n => [n, "file-write"])
]);

const configError = (message) => new RuntimeError(message, { kind: "config", provider: PROVIDER });
const cancelledError = () => new RuntimeError("cancelled", { kind: "cancelled", provider: PROVIDER });

// ─── Loading the SDK and finding the program it runs ─────────────────────────

/**
 * The SDK module: the one the host injected (config.sdk, or config.loadSdk()
 * for tests and embedders), else the installed package. null when there is none.
 */
async function loadClaudeSdk(config = {}) {
  if (config.sdk) return config.sdk;
  try {
    if (typeof config.loadSdk === "function") return (await config.loadSdk()) || null;
    return await import(SDK_PACKAGE);
  } catch {
    return null;
  }
}

const isInjected = (config) => !!(config.sdk || typeof config.loadSdk === "function");

function isMuslLinux() {
  if (process.platform !== "linux") return false;
  try {
    const report = typeof process.report?.getReport === "function" ? process.report.getReport() : null;
    return report != null && report.header?.glibcVersionRuntime === undefined;
  } catch {
    return false;
  }
}

function resolveFromSdk(spec) {
  // The SDK resolves its program relative to its own file (sdk.mjs:
  // createRequire(import.meta.url)), so resolve from the same place.
  const here = createRequire(import.meta.url);
  return createRequire(here.resolve(SDK_PACKAGE)).resolve(spec);
}

/**
 * Where the Agent SDK's own Claude Code program is: the SDK starts it from an
 * optional per-platform package, looked up in this order (sdk.mjs, the
 * function that picks the native binary when pathToClaudeCodeExecutable is
 * not set). "" when it is not installed (e.g. npm ran with --omit=optional).
 *
 * @param {{ resolve?: (spec: string) => string, platform?: string, arch?: string,
 *   exists?: (file: string) => boolean, preferMusl?: boolean }} [opts] for tests
 * @returns {string}
 */
export function bundledClaudeExecutable({
  resolve = resolveFromSdk,
  platform = process.platform,
  arch = process.arch,
  exists = existsSync,
  preferMusl
} = {}) {
  const musl = preferMusl ?? (platform === "linux" && isMuslLinux());
  const ext = platform === "win32" ? ".exe" : "";
  const base = `${SDK_PACKAGE}-${platform === "android" ? "linux" : platform}-${arch}`;
  const packages = platform === "android" ? [`${base}-android`]
    : platform === "linux" ? (musl ? [`${base}-musl`, base] : [base, `${base}-musl`])
    : [base];
  for (const pkg of packages) {
    try {
      const file = resolve(`${pkg}/claude${ext}`);
      if (file && exists(file)) return file;
    } catch { /* that package is not installed; try the next */ }
  }
  return "";
}

const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

/**
 * What the Agent SDK can be given as pathToClaudeCodeExecutable for a program
 * that was found. The SDK starts that path itself with child_process.spawn and
 * no shell (sdk.mjs: a path ending in .js, .mjs, .ts, .tsx or .jsx is run with
 * `node` from PATH; anything else is started directly), and Node on Windows
 * refuses to start a .cmd or .bat that way (spawn EINVAL). npm installs
 * Claude Code on Windows as such a launcher (claude.cmd), so the launcher is
 * read for the program it starts: since 2.1.x that is the package's native
 * bin/claude.exe; an older release's is a script run with node.
 *
 * @returns {{ path: string, launcher: string, error: string }} path: what the
 *   SDK should start ("" when it cannot); launcher: the file that was found;
 *   error: why it cannot be used, without the advice (the caller adds it).
 */
function startableBySdk(file, { env, platform }) {
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(file)) return { path: file, launcher: file, error: "" };
  const target = cmdShimTarget(file);
  if (!target) {
    return {
      path: "", launcher: file,
      error: `${file} is a .cmd or .bat launcher, which the Claude Agent SDK cannot start, and not one whose program Job Hound could find.`
    };
  }
  if (!isFile(target)) {
    return { path: "", launcher: file, error: `${file} is an npm launcher whose program is missing: ${target}.` };
  }
  if (/\.(exe|com)$/i.test(target)) return { path: target, launcher: file, error: "" };
  if (/\.m?js$/i.test(target)) {
    if (!locateBinary({ names: ["node"], env, platform }).path) {
      return {
        path: "", launcher: file,
        error: `${file} runs ${target} with Node.js, and no Node.js (node) was found on PATH to run it with.`
      };
    }
    return { path: target, launcher: file, error: "" };
  }
  return { path: "", launcher: file, error: `${file} starts ${target}, which the Claude Agent SDK cannot start.` };
}

// What to do about a Claude Code install that was found but cannot be used.
function reinstallAdvice(platform) {
  const native = platform === "win32"
    ? "in PowerShell run `irm https://claude.ai/install.ps1 | iex`"
    : "in a terminal run `curl -fsSL https://claude.ai/install.sh | bash`";
  return `Install Claude Code with its own installer (${native}), or update it with \`npm install -g @anthropic-ai/claude-code@latest\`, ` +
    `or set a custom path to the claude program (${platform === "win32" ? "claude.exe" : "claude"}).`;
}

/**
 * Which Claude Code program sessions run, and where that came from. Looked
 * for in this order:
 *
 *   1. "custom": config.binaryPath, else the CLAUDE_BINARY environment
 *      variable. When set it is the only place looked: it is honoured
 *      exactly or reported as wrong, never swapped for another install.
 *   2. "bundled": the SDK's own program from its per-platform package. The
 *      SDK starts it by itself, so nothing is passed for it.
 *   3. "path": the user's own Claude Code, found the way the other drivers
 *      find their programs (locateBinary: PATH, then the folders Claude
 *      Code's installers use). The desktop app ships without the bundled
 *      program, so this is what it normally runs.
 *
 * A custom or found program is passed to the SDK as
 * pathToClaudeCodeExecutable, so the one reported is the one that runs. On
 * Windows an npm launcher (claude.cmd) is read for the program it starts
 * (see startableBySdk); one that cannot be used is reported, unless a plain
 * claude.exe further along PATH or in the install folders can be.
 *
 * @param {object} [config]
 * @param {{ bundled?: () => string, env?: Record<string, string | undefined>,
 *   platform?: string, dirs?: string[] }} [opts] for tests: the bundled
 *   lookup, the environment (PATH and CLAUDE_BINARY), the platform, and the
 *   install folders searched after PATH (default defaultCliDirs("claude"))
 * @returns {{ path: string, launcher: string, source: "custom" | "bundled" | "path" | "none", error: string }}
 *   path: what the SDK runs ("" when nothing usable was found).
 *   launcher: the file that was found (an npm claude.cmd whose program is
 *   `path`; else the same as path); what a person runs to sign in.
 *   error: a sentence for the Settings screen when path is "".
 */
export function locateClaudeExecutable(config = {}, {
  bundled = bundledClaudeExecutable,
  env = process.env,
  platform = process.platform,
  dirs
} = {}) {
  const fromConfig = typeof config.binaryPath === "string" ? config.binaryPath.trim() : "";
  const custom = fromConfig || String(env.CLAUDE_BINARY || "").trim();
  if (custom) {
    const found = locateBinary({ names: ["claude"], customPath: custom, env, platform });
    if (found.error || !found.path) {
      return { path: "", launcher: "", source: "custom", error: found.error || `Custom path not found: ${custom}` };
    }
    const usable = startableBySdk(found.path, { env, platform });
    if (!usable.path) {
      return {
        path: "", launcher: found.path, source: "custom",
        error: `Custom path is not a program the Claude Agent SDK can start: ${usable.error} Point it at claude.exe instead.`
      };
    }
    return { path: usable.path, launcher: usable.launcher, source: "custom", error: "" };
  }

  let path = "";
  try { path = bundled(); } catch { path = ""; }
  if (path) return { path, launcher: path, source: "bundled", error: "" };

  const extraDirs = Array.isArray(dirs) ? dirs : defaultCliDirs("claude");
  const found = locateBinary({ names: ["claude"], extraDirs, env, platform });
  if (found.path) {
    const usable = startableBySdk(found.path, { env, platform });
    if (usable.path) return { path: usable.path, launcher: usable.launcher, source: "path", error: "" };
    // A launcher it cannot use comes first only because of where it sits; a
    // plain claude.exe further on can still be started.
    const exe = platform === "win32" ? locateBinary({ names: ["claude.exe"], extraDirs, env, platform }) : { path: "" };
    if (exe.path) return { path: exe.path, launcher: exe.path, source: "path", error: "" };
    return { path: "", launcher: found.path, source: "path", error: `${usable.error} ${reinstallAdvice(platform)}` };
  }
  return {
    path: "",
    launcher: "",
    source: "none",
    error: "Claude Code isn't installed on this computer: no claude program was found on PATH or in the folders its installers use."
  };
}

// ─── The version of the user's own Claude Code ───────────────────────────────

/**
 * The oldest Claude Code this driver runs. Every session with a prompt sets
 * verbatimPrompts, so text nobody here wrote (a job posting, a web page)
 * cannot read files with `@path` or run a "/command"; sdk.d.ts: "Requires
 * Claude Code 2.1.248 or later; older CLIs ignore the field", without a word.
 * The SDK's bundled program is the version the SDK was built with; the
 * user's own install, or a custom path, can be any age.
 */
export const MIN_CLAUDE_CODE = "2.1.248";

/** "2.1.339 (Claude Code)" → "2.1.339"; "" when the text is not Claude Code's version line. */
export function parseClaudeVersion(text) {
  const first = String(text || "").trim().split(/\r?\n/)[0] || "";
  const m = /^(\d+)\.(\d+)\.(\d+)(?=$|[\s(-])/.exec(first);
  return m ? `${m[1]}.${m[2]}.${m[3]}` : "";
}

/** Is version `a` older than `b` ("x.y.z", compared as numbers)? */
export function versionBelow(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0);
  }
  return false;
}

// path → { stamp, version }: a program is asked once, and again when it
// changes (an update replaces the file).
const versionCache = new Map();
const VERSION_TIMEOUT_MS = 15000;

/**
 * The version a Claude Code program reports (`<program> --version`), or ""
 * when it cannot be read (it did not start, did not answer in time, or
 * printed something else). An npm install's Node script (cli.js) is run with
 * this Node, as the SDK would run it with `node`.
 * @param {string} file
 * @returns {Promise<string>}
 */
export async function readClaudeVersion(file) {
  let stamp = "";
  try { const st = statSync(file); stamp = `${st.size}:${st.mtimeMs}`; } catch { return ""; }
  const known = versionCache.get(file);
  if (known && known.stamp === stamp) return known.version;
  const [cmd, args] = /\.m?js$/i.test(file) ? [process.execPath, [file, "--version"]] : [file, ["--version"]];
  const version = await new Promise(resolve => {
    try {
      execFile(cmd, args, {
        timeout: VERSION_TIMEOUT_MS, windowsHide: true, maxBuffer: 64 * 1024,
        env: cleanEnv(API_KEY_VARS)
      }, (err, stdout) => resolve(err ? "" : parseClaudeVersion(stdout)));
    } catch {
      resolve("");
    }
  });
  versionCache.set(file, { stamp, version });
  return version;
}

function updateHint(platform = process.platform) {
  return `Update Claude Code: run \`claude update\` in ${platform === "win32" ? "PowerShell" : "a terminal"} ` +
    `(or install it again: ${platform === "win32" ? "`irm https://claude.ai/install.ps1 | iex`" : "`curl -fsSL https://claude.ai/install.sh | bash`"}), ` +
    "then check again.";
}

// The program a person runs to sign in: the one the SDK runs, unless that is
// a script only `node` can start (an older npm install), where the npm
// launcher beside it is what a terminal can run.
const signInProgram = (exe) => (/\.m?js$/i.test(exe.path) && exe.launcher ? exe.launcher : exe.path);

function loginHintFor(executable, platform = process.platform) {
  if (!executable) return LOGIN_HINT;
  // PowerShell (the Windows terminal's default) reads a quoted path on its own
  // as a string, not a command; it needs the call operator `&` in front.
  if (platform === "win32") {
    return `Sign in with your Claude.ai account: in PowerShell run & "${executable}" auth login ` +
      `(in Command Prompt, the same without the &).`;
  }
  return `Sign in with your Claude.ai account: run "${executable}" auth login in a terminal.`;
}

// What a host can run for the user to sign in, or to update: Claude Code's own
// command, with the config folder sessions use (a host that gives Claude its
// own CLAUDE_CONFIG_DIR must sign in there, not in the user's default one).
function loginCommandFor(executable, extraEnv, args = ["auth", "login"]) {
  if (!executable) return null;
  const key = Object.keys(extraEnv || {}).find(k => k.toUpperCase() === "CLAUDE_CONFIG_DIR");
  const dir = key ? String(extraEnv[key] ?? "") : "";
  return { command: executable, args, ...(dir ? { env: { CLAUDE_CONFIG_DIR: dir } } : {}) };
}

// ─── MCP servers ─────────────────────────────────────────────────────────────

const isSdkServerConfig = (x) => !!x && typeof x === "object" && x.type === "sdk" && "instance" in x && !!x.instance;

// What the SDK accepts under `mcpServers[name]` (sdk.d.ts McpServerConfig). An
// in-process server must arrive as the SDK's own { type: "sdk", name, instance }
// object: the SDK recognises one only by `type === "sdk" && "instance" in it`
// and sends anything else to Claude Code as JSON, which a bare McpServer
// (circular) cannot survive.
function toClaudeMcpServers(servers) {
  const out = {};
  for (const s of servers) {
    if (s.type === "sdk") {
      out[s.name] = isSdkServerConfig(s.server) ? s.server
        : isSdkServerConfig(s.instance) ? s.instance
        : { type: "sdk", name: s.name, instance: s.instance };
    } else if (s.type === "stdio") {
      const env = Object.fromEntries((s.env || []).map(e => [e.name, e.value]));
      out[s.name] = {
        type: "stdio",
        command: s.command,
        args: s.args || [],
        ...(Object.keys(env).length ? { env } : {}),
        alwaysLoad: true
      };
    } else if (s.type === "http" || s.type === "sse") {
      out[s.name] = {
        type: s.type,
        url: s.url,
        ...(Object.keys(s.headers || {}).length ? { headers: s.headers } : {})
      };
    }
  }
  return out;
}

// ─── Permissions ─────────────────────────────────────────────────────────────

const isPlainObject = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

// The source Claude Code reports (canUseTool's `mcpServer.source`) for a
// server this run gave it in mcpServers: "sdk" for an in-process server (only
// the host can register one), "dynamic" for a stdio / http / sse one, because
// Claude Code reads the set the SDK delivers at start-up "as --mcp-config"
// (sdk.d.ts McpServerProvenance; bundled CLI 2.1.337 builds it as
// `source ?? (… serverType === "sdk" ? "sdk" : scope ?? "dynamic")`).
// The source is an open set and sdk.d.ts says to key trust on it and to read
// an unknown value as a server from someone else's configuration, so any
// other value is not the run's server, whatever its name.
const expectedSource = (type) => (type === "sdk" ? "sdk" : "dynamic");

// Does the provenance Claude Code reports for an MCP tool fit the server of
// that name this run was given? "" when it does (or when there is nothing to
// compare: older CLIs send no provenance, and a name the run was not given is
// refused by decidePermission anyway); else why not, in words.
function provenanceProblem(server, options, serverTypes) {
  const prov = isPlainObject(options) && isPlainObject(options.mcpServer) ? options.mcpServer : null;
  if (!prov) return "";
  if (typeof prov.name === "string" && prov.name !== server) {
    return `Claude Code reports it as a tool of the server ${JSON.stringify(prov.name)}`;
  }
  const source = prov.source;
  if (source === undefined || source === null || source === "") return "";
  const type = serverTypes.get(server);
  if (!type) return "";
  if (source !== expectedSource(type)) {
    return `Claude Code reports its server's source as ${JSON.stringify(source)}, ` +
      `and a server this run gave it reads ${JSON.stringify(expectedSource(type))}`;
  }
  return "";
}

/**
 * Turn Claude Code's permission question (canUseTool's arguments) into the
 * request decidePermission() expects.
 *
 *   mcp__<server>__<tool>       → kind "mcp" with that server, unless the
 *                                 provenance Claude Code reports contradicts it
 *   WebSearch, WebFetch         → "web"
 *   Bash, PowerShell, …         → "shell"
 *   Read, Glob, Grep            → "file-read"
 *   Write, Edit, NotebookEdit   → "file-write"
 *   anything else               → "other"
 *
 * @param {string} toolName
 * @param {object} input
 * @param {{ mcpServer?: { name?: string, source?: string } }} [options] canUseTool's third argument
 * @param {Map<string, string>} [serverTypes] the run's MCP servers: name → "stdio" | "http" | "sse" | "sdk"
 */
export function classifyClaudeTool(toolName, input, options = {}, serverTypes = new Map()) {
  const name = typeof toolName === "string" ? toolName : "";
  const request = {
    provider: PROVIDER,
    kind: "other",
    server: null,
    tool: name,
    input: isPlainObject(input) ? input : null,
    raw: { toolName, input, options }
  };
  if (/^mcp__/i.test(name)) {
    const parsed = parseMcpToolName(name);
    if (!parsed) return request;
    if (provenanceProblem(parsed.server, options, serverTypes)) return request;
    return { ...request, kind: "mcp", server: parsed.server };
  }
  return { ...request, kind: TOOL_KINDS.get(name) || "other" };
}

// A permission question still open when the session ends is answered with a
// deny, so nothing waits on a handler that will never answer.
function untilAborted(promise, signal) {
  if (!signal || typeof signal.addEventListener !== "function") return promise;
  if (signal.aborted) return Promise.resolve({ allow: false, message: "Denied: the session has ended." });
  return new Promise(resolve => {
    const onAbort = () => resolve({ allow: false, message: "Denied: the session has ended." });
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(value => { signal.removeEventListener("abort", onAbort); resolve(value); });
  });
}

/**
 * canUseTool for one session: every question goes to decidePermission() with
 * exactly the policy, built-ins, server names and handler the call received.
 */
function createCanUseTool({ policy, allowBuiltinTools, mcpServerNames, servers, handler }) {
  const serverTypes = new Map(servers.map(s => [s.name, s.type]));
  return async function canUseTool(toolName, input, options = {}) {
    const request = classifyClaudeTool(toolName, input, options, serverTypes);
    const decision = await untilAborted(decidePermission({
      policy,
      allowBuiltinTools,
      mcpServerNames,
      handler: handler || null,
      request
    }), options?.signal);
    if (decision.allow) {
      return { behavior: "allow", updatedInput: decision.updatedInput || (isPlainObject(input) ? input : {}) };
    }
    // A tool named after one of the run's servers but reported from somewhere
    // else is refused as "other"; say what was seen, so the refusal is not a
    // puzzle if a future Claude Code reports a source this driver does not know.
    const parsed = request.kind === "other" ? parseMcpToolName(request.tool) : null;
    const why = parsed ? provenanceProblem(parsed.server, options, serverTypes) : "";
    if (why) {
      return {
        behavior: "deny",
        message: `Denied: ${request.tool} is not taken as a tool of the MCP server ${JSON.stringify(parsed.server)} ` +
          `this run was given: ${why}.`
      };
    }
    return { behavior: "deny", message: decision.message || "Denied." };
  };
}

// The built-in tools a session has: exactly the ones the host named, plus web
// search / fetch when the call asks for the web and the policy allows it. Under
// "deny-all" there are none: Claude Code runs some built-ins (Read, Glob, Grep
// inside the working folder) without asking, so a tool the rule would refuse
// must not be in the session at all.
function sessionTools(policy, allowBuiltinTools, web) {
  if (policy === "deny-all") return [];
  const out = [];
  for (const t of [...allowBuiltinTools, ...(web ? WEB_TOOLS : [])]) if (!out.includes(t)) out.push(t);
  return out;
}

// With a permission handler, every built-in call must reach canUseTool, or the
// handler never hears of it. In "default" mode Claude Code runs some calls
// without asking: Read, Glob and Grep inside the working folder, and any other
// call its own check of the tool judges safe. A whole-tool ask rule is checked
// before that check (bundled CLI 2.1.337: deny rules, then whole-tool ask
// rules, then the tool's own check, then allow rules), so the session gets one
// for each built-in it has. It goes in the "flag settings" layer (sdk.d.ts
// Options.settings, Settings.permissions.ask; the SDK passes it as --settings
// at launch), which settingSources: [] leaves on: a handshake with
// settingSources: [] lists these rules with source "flagSettings". Without a
// handler none is needed: the session only has built-ins the policy already allows.
function askAboutEveryBuiltin(tools, handler) {
  return handler && tools.length ? { settings: { permissions: { ask: [...tools] } } } : {};
}

function checkHandler(handler, where) {
  if (handler !== null && handler !== undefined && typeof handler !== "function") {
    throw configError(`${where}: permissionHandler must be a function or null.`);
  }
}

function checkPolicy(policy, where) {
  if (typeof policy !== "string" || !PERMISSION_POLICIES.includes(policy)) {
    throw configError(`${where}: unknown permissionPolicy ${JSON.stringify(policy ?? null)}. Use one of: ${PERMISSION_POLICIES.join(", ")}.`);
  }
}

function checkBuiltins(list, where) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list) || !list.every(t => typeof t === "string" && t)) {
    throw configError(`${where}: allowBuiltinTools must be an array of tool names.`);
  }
  const mcpNamed = list.find(t => /^mcp__/i.test(t));
  if (mcpNamed) {
    throw configError(`${where}: allowBuiltinTools names an MCP tool (${JSON.stringify(mcpNamed)}); MCP tools are allowed by their server.`);
  }
  return [...list];
}

function checkTimeout(timeoutMs, where) {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw configError(`${where}: timeoutMs must be a number of milliseconds, 0 or more (0 means no limit).`);
  }
}

// ─── Failures ────────────────────────────────────────────────────────────────

function failureTexts(result) {
  const list = [];
  if (Array.isArray(result?.errors)) list.push(...result.errors);
  // An is_error result with subtype "success" carries its error text in
  // `result`, not `errors` (sdk.d.ts SDKResultMessage).
  if (result?.is_error === true && typeof result.result === "string") list.push(result.result);
  const out = [];
  for (const e of list) {
    const text = String(e ?? "").trim();
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

/**
 * The RuntimeError for a failed Claude turn.
 * @param {object | null} result the SDK result message, if one arrived
 * @param {string | null} assistantError an assistant message's `error` value
 * @param {{ loginHint?: string }} [opts]
 */
export function explainClaudeFailure(result, assistantError, { loginHint = LOGIN_HINT } = {}) {
  const errs = failureTexts(result).join("; ");
  if (assistantError === "authentication_failed" || assistantError === "oauth_org_not_allowed" || /auth|login|credential/i.test(errs)) {
    return new RuntimeError(`Claude isn't signed in. ${loginHint}`, {
      kind: "auth", provider: PROVIDER, detail: errs
    });
  }
  if (assistantError === "rate_limit" || /hit your|reached your|out of usage|usage limit/i.test(errs)) {
    return new RuntimeError("Your Claude plan's usage limit was reached — try again later or switch models.", {
      kind: "rate_limit", provider: PROVIDER, detail: errs
    });
  }
  if (assistantError === "model_not_found") {
    return new RuntimeError("That Claude model isn't available on your plan.", {
      kind: "model", provider: PROVIDER, detail: errs
    });
  }
  if (result?.subtype === "error_max_structured_output_retries") {
    return new RuntimeError("Claude couldn't produce valid structured output — try again.", {
      kind: "format", provider: PROVIDER, detail: errs
    });
  }
  if (result?.subtype === "error_max_turns") {
    return new RuntimeError("Claude ran out of turns before finishing.", {
      kind: "provider", provider: PROVIDER, detail: errs
    });
  }
  return new RuntimeError(errs || assistantError || "Claude request failed", {
    kind: "provider", provider: PROVIDER, detail: errs
  });
}

// The SDK replaces Claude Code's exit error with this prefix plus the error
// result's own text (sdk.mjs readMessages); the text is kept once, without it.
const thrownText = (err) => String(err?.message || err || "").replace(/^Claude Code returned an error result:\s*/, "").trim();

// ─── Sign-in ─────────────────────────────────────────────────────────────────

const present = (v) => typeof v === "string" && v.trim() !== "" && v.trim() !== "none";

/**
 * Is Claude Code signed in, on the user's Claude plan? Read from the SDK's
 * AccountInfo (sdk.d.ts). The handshake answers with a model list whether or
 * not anyone is signed in, so the account is the only evidence.
 *   - signed out: { tokenSource: "none", apiProvider: "firstParty" }
 *   - a subscription: email / organization / subscriptionType, and no
 *     tokenSource at all (so a missing tokenSource is NOT "signed out")
 *   - an API key in use: apiKeySource names it ("/login managed key", …)
 *   - a third-party cloud (bedrock, vertex, …): signed in outside Claude Code
 */
function judgeAccount(account, { keepApiKeys, loginHint }) {
  if (!isPlainObject(account)) {
    return {
      ok: false,
      error: `Could not tell whether you are signed in to Claude: this Claude Agent SDK did not report the account. ${loginHint}`
    };
  }
  const provider = account.apiProvider;
  if (typeof provider === "string" && provider && provider !== "firstParty") return { ok: true };
  if (present(account.apiKeySource) && !keepApiKeys) {
    return {
      ok: false,
      error: `Claude Code is set up to use an Anthropic API key (${account.apiKeySource.trim()}), which bills API credits ` +
        `instead of your Claude plan. ${loginHint}`
    };
  }
  if (account.tokenSource === "none" && !(keepApiKeys && present(account.apiKeySource))) {
    return { ok: false, error: `Claude isn't signed in. ${loginHint}` };
  }
  if (present(account.email) || present(account.subscriptionType) || present(account.tokenSource) ||
      (keepApiKeys && present(account.apiKeySource))) {
    return { ok: true };
  }
  // Nothing names a sign-in. Claude Code leaves tokenSource out for some
  // sign-ins it does not name (CLI 2.1.337: source "profile"), so this is not
  // proof of a sign-out either; it is not taken as signed in, and says so.
  return {
    ok: false,
    error: `Could not confirm that Claude is signed in to your Claude plan: Claude Code reported no sign-in details. ${loginHint}`
  };
}

async function readAccount(q) {
  if (typeof q.accountInfo === "function") return q.accountInfo();
  if (typeof q.initializationResult === "function") return (await q.initializationResult())?.account;
  return undefined;
}

// ─── Models ──────────────────────────────────────────────────────────────────

function toModels(raw) {
  const rows = (Array.isArray(raw) ? raw : []).filter(m => m && typeof m.value === "string" && m.value.trim());
  // The "default" row is an alias: its resolvedModel names the model Claude
  // Code uses when none is chosen (ModelInfo has no isDefault field).
  const def = rows.find(m => m.value === "default")?.resolvedModel || "";
  let marked = false;
  return rows.filter(m => m.value !== "default").map(m => {
    // Only levels the SDK lists for this model; a model without effort
    // support (Haiku 4.5) has none, and then no effort is ever sent for it.
    const efforts = m.supportsEffort !== false && Array.isArray(m.supportedEffortLevels)
      ? m.supportedEffortLevels.filter(e => typeof e === "string" && e)
      : [];
    const isDefault = !marked && !!def && (m.resolvedModel || m.value) === def;
    if (isDefault) marked = true;
    return normalizeModel({
      id: m.value,
      displayName: m.displayName || m.value,
      description: m.description || "",
      efforts,
      defaultEffort: efforts.includes("medium") ? "medium" : (efforts[0] || ""),
      isDefault,
      capabilities: { webSearch: true, mcp: true, structuredOutput: true }
    }, PROVIDER);
  });
}

// ─── The adapter ─────────────────────────────────────────────────────────────

// One call's abort wiring: the caller's signal and the time limit both abort
// the session's own controller; dispose() removes the listener and the timer
// however the call ends.
function linkAbort(signal, timeoutMs) {
  const ac = new AbortController();
  let timedOut = false;
  const onAbort = () => ac.abort();
  if (signal) signal.addEventListener("abort", onAbort, { once: true });
  const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; ac.abort(); }, timeoutMs) : null;
  return {
    ac,
    // Why the session was stopped, as the error to throw; null if it was not.
    stopped(what) {
      if (timedOut) {
        return new RuntimeError(`Claude timed out after ${timeoutMs} ms${what ? ` (${what})` : ""}.`, { kind: "timeout", provider: PROVIDER });
      }
      if (signal?.aborted || ac.signal.aborted) return cancelledError();
      return null;
    },
    dispose() {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  };
}

/**
 * @param {{
 *   sdk: { query: Function },
 *   keepApiKeys?: boolean,
 *   extraEnv?: Record<string, string>,
 *   executablePath?: string,   // a custom Claude Code program (pathToClaudeCodeExecutable)
 *   loginHint?: string
 * }} opts
 */
export function createClaudeAdapter({ sdk, keepApiKeys = false, extraEnv = {}, executablePath = "", loginHint = LOGIN_HINT }) {
  const env = cleanEnv(keepApiKeys ? [] : API_KEY_VARS, extraEnv);

  // What every session shares: isolation, the environment, the program.
  const isolation = () => ({
    settingSources: [],
    strictMcpConfig: true,
    persistSession: false,
    env,
    ...(executablePath ? { pathToClaudeCodeExecutable: executablePath } : {})
  });

  // What a session that is given a prompt adds. The host builds the prompt,
  // often around text nobody here wrote (a job posting, a web page). Sent as
  // typed text, Claude Code would read the file of any `@path` in it into the
  // turn without asking canUseTool, and would run a leading "/command".
  // verbatimPrompts delivers the text as written (sdk.d.ts
  // Options.verbatimPrompts: "Use when prompt text is assembled from content
  // the end user did not type"; Claude Code 2.1.248 or newer).
  const promptIsolation = () => ({ ...isolation(), verbatimPrompts: true });

  function startQuery(params) {
    try {
      return sdk.query(params);
    } catch (err) {
      // The SDK refuses some sessions before they start (an option it cannot send).
      throw new RuntimeError(String(err?.message || err || "Claude could not start a session."), {
        kind: "provider", provider: PROVIDER, cause: err
      });
    }
  }

  async function listModels({ signal, timeoutMs } = {}) {
    if (signal?.aborted) throw cancelledError();
    const limit = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : LIST_MODELS_TIMEOUT_MS;
    const link = linkAbort(signal, limit);
    const { ac } = link;
    // A prompt that never sends anything: the handshake answers the model list
    // and the account without a single token spent.
    const idle = async function* () {
      await new Promise(r => ac.signal.addEventListener("abort", r, { once: true }));
    };
    try {
      const q = startQuery({
        prompt: idle(),
        options: { ...isolation(), tools: [], abortController: ac }
      });
      const [raw, account] = await Promise.all([q.supportedModels(), readAccount(q)]);
      const verdict = judgeAccount(account, { keepApiKeys, loginHint });
      if (!verdict.ok) return { authenticated: false, models: [], error: verdict.error };
      return { authenticated: true, models: toModels(raw) };
    } catch (err) {
      const stop = link.stopped("listing models");
      if (stop) throw stop;
      const msg = String(err?.message || "");
      if (/auth|login|credential/i.test(msg)) {
        return { authenticated: false, models: [], error: `Claude isn't signed in. ${loginHint}` };
      }
      if (err instanceof RuntimeError) throw err;
      throw new RuntimeError(msg || "couldn't list Claude models", { kind: "provider", provider: PROVIDER });
    } finally {
      link.dispose();
      ac.abort();
    }
  }

  // Run one session to its result. Returns { result, assistantError }; throws
  // RuntimeError for a timeout, a cancel or a failure.
  async function runSession(params, link, onMessage, onSpend) {
    let result = null;
    let assistantError = null;
    // What each assistant message says was used, for a session that is cut
    // off before its result. One message arrives in parts with one id.
    const seen = new Map();
    let began = false;
    try {
      return await run();
    } finally {
      const models = claudeSpend(result, seen);
      // Nothing is reported for a session that never started, or was not signed in.
      if (models.length || link.ac.signal.aborted || (began && assistantError !== "authentication_failed")) {
        reportSpend(onSpend, { partial: result === null, models });
      }
    }

    async function run() {
      try {
        const q = startQuery(params);
        for await (const msg of q) {
          began = true;
          if (msg?.type === "assistant" && msg.error) assistantError = msg.error;
          if (msg?.type === "assistant" && msg.message?.usage) {
            seen.set(msg.message.id || msg.uuid || String(seen.size), { model: String(msg.message.model || params.options?.model || ""), usage: msg.message.usage });
          }
          if (msg?.type === "result") result = msg;
          if (onMessage) onMessage(msg);
        }
      } catch (err) {
        const stop = link.stopped();
        if (stop) throw stop;
        if (err instanceof RuntimeError) throw err;
        // Keep the result that already arrived (its subtype says why the turn
        // stopped) together with the text the SDK threw.
        const thrown = thrownText(err);
        throw explainClaudeFailure(
          result ? { ...result, errors: [...(Array.isArray(result.errors) ? result.errors : []), thrown] } : { errors: [thrown] },
          assistantError,
          { loginHint }
        );
      }
      // The iterator may also simply end after an abort.
      const stop = link.stopped();
      if (stop && (!result || result.is_error || result.subtype !== "success")) throw stop;
      if (!result || result.subtype !== "success" || result.is_error) {
        throw explainClaudeFailure(result, assistantError, { loginHint });
      }
      return { result, assistantError };
    }
  }

  async function structured({
    model,
    effort = "",
    system,
    prompt,
    schema,
    webSearch = false,
    permissionPolicy,
    permissionHandler = null,
    allowBuiltinTools = [],
    // Every search and every page read is a turn, so research needs far more
    // of them than a plain question. The time limit still ends a runaway.
    maxTurns = webSearch ? 40 : 12,
    cwd,
    timeoutMs = STRUCTURED_TIMEOUT_MS,
    signal,
    onEvent,
    onSpend
  } = {}) {
    // The runtime always says which policy applies; a direct caller gets the
    // same one the runtime would pick.
    const policy = permissionPolicy ?? (webSearch ? "allow-web" : "deny-all");
    checkPolicy(policy, "structured()");
    const builtins = checkBuiltins(allowBuiltinTools, "structured()");
    checkTimeout(timeoutMs, "structured()");
    checkHandler(permissionHandler, "structured()");
    if (signal?.aborted) throw cancelledError();

    const web = !!webSearch && (policy === "allow-web" || policy === "allow-all");
    const tools = sessionTools(policy, builtins, web);
    const link = linkAbort(signal, timeoutMs);
    try {
      const { result } = await runSession({
        prompt,
        options: {
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          systemPrompt: system || undefined,
          tools,
          outputFormat: { type: "json_schema", schema },
          maxTurns,
          cwd: cwd || undefined,
          ...promptIsolation(),
          ...askAboutEveryBuiltin(tools, permissionHandler),
          // structured() is never given MCP servers: only built-ins can be asked about.
          permissionMode: "default",
          canUseTool: createCanUseTool({ policy, allowBuiltinTools: builtins, mcpServerNames: [], servers: [], handler: permissionHandler }),
          abortController: link.ac
        }
      }, link, null, onSpend);

      const structuredData = result.structured_output;
      const text = structuredData != null ? JSON.stringify(structuredData) : String(result.result || "");
      const out = {
        text,
        data: structuredData ?? null,
        provider: PROVIDER,
        model: model || "",
        costUsd: Number(result.total_cost_usd) || 0,
        usage: result.usage || null
      };
      if (onEvent) try { onEvent({ type: "done", result: out }); } catch { /* isolate */ }
      return out;
    } finally {
      link.dispose();
    }
  }

  async function runAgent({
    model,
    effort = "",
    system,
    prompt,
    mcpServers = [],
    mcpServerNames,
    allowBuiltinTools = [],
    permissionPolicy = "allow-mcp",
    permissionHandler = null,
    cwd,
    maxTurns = 200,
    // No limit by default: an apply run may wait on the candidate for hours.
    timeoutMs = 0,
    signal,
    onEvent,
    onSpend
  } = {}) {
    checkPolicy(permissionPolicy, "runAgent()");
    const builtins = checkBuiltins(allowBuiltinTools, "runAgent()");
    checkTimeout(timeoutMs, "runAgent()");
    checkHandler(permissionHandler, "runAgent()");
    let servers;
    try {
      servers = normalizeMcpServers(mcpServers, { strict: true });
    } catch (err) {
      throw configError(`runAgent(): ${err.message}.`);
    }
    // The servers whose tools the policy may allow: the ones this call was
    // given, narrowed by mcpServerNames when the caller passes it (the runtime
    // passes exactly the given names). A name in that list without a server
    // behind it could only ever match a server from somewhere else.
    const given = servers.map(s => s.name);
    const names = Array.isArray(mcpServerNames) ? given.filter(n => mcpServerNames.includes(n)) : given;
    if (signal?.aborted) throw cancelledError();

    const emit = ev => { if (onEvent) try { onEvent(ev); } catch { /* isolate */ } };
    const claudeServers = toClaudeMcpServers(servers);
    const tools = sessionTools(permissionPolicy, builtins, permissionPolicy === "allow-web");
    const link = linkAbort(signal, timeoutMs);
    let lastText = "";
    try {
      const { result } = await runSession({
        prompt,
        options: {
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          systemPrompt: system || undefined,
          tools,
          ...(Object.keys(claudeServers).length ? { mcpServers: claudeServers } : {}),
          cwd: cwd || undefined,
          maxTurns,
          ...promptIsolation(),
          ...askAboutEveryBuiltin(tools, permissionHandler),
          permissionMode: "default",
          canUseTool: createCanUseTool({
            policy: permissionPolicy,
            allowBuiltinTools: builtins,
            mcpServerNames: names,
            servers,
            handler: permissionHandler
          }),
          abortController: link.ac
        }
      }, link, (msg) => {
        if (msg?.type !== "assistant") return;
        for (const part of msg.message?.content || []) {
          if (part.type === "text" && part.text?.trim()) {
            lastText = part.text.trim();
            emit({ type: "text", text: part.text });
          } else if (part.type === "thinking" && part.thinking) {
            emit({ type: "thought", text: part.thinking });
          } else if (part.type === "tool_use" && part.name) {
            emit({ type: "tool_call", id: part.id || "", name: part.name, args: part.input, status: "running" });
          }
        }
      }, onSpend);

      const out = {
        text: typeof result.result === "string" && result.result ? result.result : lastText,
        stopReason: result.subtype || "success",
        provider: PROVIDER,
        model: model || "",
        costUsd: Number(result.total_cost_usd) || 0,
        usage: result.usage || null
      };
      emit({ type: "done", result: out });
      return out;
    } finally {
      link.dispose();
    }
  }

  // The plan's limits, asked of a session that is never given a prompt, as
  // listModels does. The SDK calls the method experimental, so one that is
  // missing or fails says "can't be read" and nothing more.
  async function readLimits({ signal, timeoutMs = LIST_MODELS_TIMEOUT_MS } = {}) {
    if (signal?.aborted) throw cancelledError();
    const link = linkAbort(signal, timeoutMs);
    const { ac } = link;
    const idle = async function* () {
      await new Promise(r => ac.signal.addEventListener("abort", r, { once: true }));
    };
    try {
      const q = startQuery({ prompt: idle(), options: { ...isolation(), tools: [], abortController: ac } });
      const ask = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
      if (typeof ask !== "function") return noLimits("This version of Claude Code can't say how much of the plan is used.");
      return claudeLimits(await ask.call(q, { skipBehaviors: true }));
    } catch (err) {
      const stop = link.stopped("reading limits");
      if (stop) throw stop;
      if (err instanceof RuntimeError) throw err;
      throw new RuntimeError("Claude did not say how much of the plan is used.", { kind: "provider", provider: PROVIDER, detail: String(err?.message || "") });
    } finally {
      link.dispose();
      ac.abort();
    }
  }

  return { providerId: PROVIDER, listModels, structured, runAgent, readLimits };
}

// ─── The driver ──────────────────────────────────────────────────────────────

// Whether a lookup leaves the provider without a program it can use. A custom
// path or an install that was found but cannot be started always does. With
// nothing found at all, only the installed SDK is stuck: an injected one (a
// host's or a test's) starts whatever it starts.
const unusableFor = (exe, config) => !exe.path && (exe.source !== "none" || !isInjected(config));

// The version of a program the user chose or installed (the SDK's bundled
// one is the SDK's own and is not asked), and whether it is too old for
// prompt isolation. A version that cannot be read does not block: the
// program found is still the one that runs, as before.
async function versionCheck(driver, exe) {
  if (!exe.path || (exe.source !== "custom" && exe.source !== "path")) return { version: "", tooOld: false, error: "" };
  const version = await driver.programVersion(exe.path);
  const tooOld = !!version && versionBelow(version, MIN_CLAUDE_CODE);
  return {
    version,
    tooOld,
    error: tooOld
      ? `This Claude Code is version ${version}; Job Hound needs ${MIN_CLAUDE_CODE} or newer, which keeps the text of a ` +
        `job posting or web page apart from your own instructions. ${updateHint()}`
      : ""
  };
}

export const ClaudeDriver = {
  id: PROVIDER,
  displayName: "Anthropic Claude (Claude Subscription)",
  shortName: "Claude",
  protocol: "claude-agent-sdk",
  description: "Uses your Claude Pro/Max subscription via the Claude Agent SDK.",
  installHint: claudeInstallHint(),
  loginHint: LOGIN_HINT,
  installer: Object.freeze({
    win32: Object.freeze({ url: "https://claude.ai/install.ps1", from: "claude.ai" })
  }),
  pathVariable: "CLAUDE_BINARY",
  apiKeyVars: API_KEY_VARS,
  // `claude auth login` opens the browser and also reads a code the page shows
  // when the browser cannot find its way back.
  signInTakesCode: true,

  /**
   * Find the Claude Code program: see locateClaudeExecutable().
   * @param {object} [config]
   * @param {object} [where] for tests (locateClaudeExecutable's opts)
   */
  locate(config = {}, where = {}) {
    return locateClaudeExecutable(config, where);
  },

  /**
   * The Claude Code program sessions will run ("" when there is none): a
   * custom path, else the SDK's bundled program, else the user's own install.
   */
  resolve(config = {}) {
    return this.locate(config).path;
  },

  /**
   * The version a Claude Code program reports, "" when it cannot be read
   * (cached per program until the file changes). Tests replace it.
   * @param {string} file
   */
  programVersion(file) {
    return readClaudeVersion(file);
  },

  async inspect(config = {}) {
    const sdk = await loadClaudeSdk(config);
    const base = {
      id: this.id,
      displayName: this.displayName,
      protocol: this.protocol,
      installHint: this.installHint
    };
    if (!sdk) {
      return {
        ...base, installed: false, binaryPath: "", binarySource: "none", loginHint: this.loginHint, loginCommand: null, updateCommand: null,
        canInstall: false, // Claude Code is not what is missing
        error: `Job Hound's copy of the Claude Agent SDK (${SDK_PACKAGE}) is missing, so Claude cannot be used. Reinstall Job Hound.`
      };
    }
    const exe = this.locate(config);
    const unusable = unusableFor(exe, config);
    const signIn = signInProgram(exe);
    const v = unusable ? { version: "", tooOld: false, error: "" } : await versionCheck(this, exe);
    return {
      ...base,
      installed: !unusable && !v.tooOld,
      binaryPath: exe.path,
      // Where the program came from: "custom", "bundled", "path" (the user's
      // own install) or "none".
      binarySource: exe.source,
      // The version a custom or found program reports ("" for the bundled
      // one, or when it could not be read); needsUpdate when it is older
      // than MIN_CLAUDE_CODE, which is then refused like a missing program.
      binaryVersion: v.version,
      needsUpdate: v.tooOld,
      ...(v.tooOld ? { installHint: updateHint() } : {}),
      loginHint: loginHintFor(signIn),
      loginCommand: loginCommandFor(signIn, config.env),
      updateCommand: v.tooOld ? loginCommandFor(signIn, config.env, ["update"]) : null,
      error: unusable ? exe.error : v.error
    };
  },

  async create(config = {}) {
    const sdk = await loadClaudeSdk(config);
    if (!sdk) {
      throw new RuntimeError(
        `Claude Agent SDK (${SDK_PACKAGE}) isn't installed.`,
        { kind: "not_installed", provider: this.id }
      );
    }
    const exe = this.locate(config);
    if (unusableFor(exe, config)) {
      throw new RuntimeError(exe.error, { kind: "not_installed", provider: this.id });
    }
    // Too old to keep a prompt apart from text nobody here wrote: no session.
    const v = await versionCheck(this, exe);
    if (v.tooOld) throw new RuntimeError(v.error, { kind: "not_installed", provider: this.id });
    return createClaudeAdapter({
      sdk,
      keepApiKeys: !!config.keepApiKeys,
      extraEnv: config.env || {},
      // The bundled program is the SDK's own choice and is not passed; a
      // custom path or the user's own install is, so it is what runs.
      executablePath: exe.source === "custom" || exe.source === "path" ? exe.path : "",
      loginHint: loginHintFor(signInProgram(exe))
    });
  }
};
