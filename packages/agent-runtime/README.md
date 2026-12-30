# `@job-hound/agent-runtime`

A reusable, zero-app-coupling multi-provider local agent runtime modeled on T3 Code's `Driver` / `Adapter` / `Registry` architecture.

It drives the AI subscriptions the user already has, through the programs installed on their computer, behind two primitives — with **no model name written anywhere**: models come from each provider's live list.

| Provider id | What it runs | Protocol |
| --- | --- | --- |
| `claude` | `@anthropic-ai/claude-agent-sdk`, running its bundled Claude Code, or the user's own `claude` when the bundled one is not installed | Agent SDK |
| `codex` | `codex app-server` | Codex app-server JSON-RPC |
| `antigravity` | `agy acp` | Agent Client Protocol (ACP) |
| `gemini-cli` | `gemini --acp` (falls back to `--experimental-acp` only for an older release that refuses `--acp`) | ACP |

## Primitives

```js
import { AgentRuntime, S } from "@job-hound/agent-runtime";

const runtime = new AgentRuntime();

// 1. Live provider & model discovery (for any app's Settings UI). No tokens spent.
const { providers, models } = await runtime.catalog();

// 2. Schema-validated structured output (one repair attempt on invalid JSON by default).
//    No tool except web search, and that only with webSearch: true.
const { data } = await runtime.structured({
  selection: { provider: models[0].provider, model: models[0].id },
  system: "Extract job posting facts.",
  prompt: postingText,
  schema: S.obj({ title: S.str(), company: S.str(), remote: S.bool() }),
  webSearch: false
});

// 3. A tool-using agent run with streaming events.
const result = await runtime.runAgent({
  selection: { provider: models[0].provider, model: models[0].id },
  system: "Complete the task using the provided MCP tools.",
  prompt: "...",
  mcpServers: [{ name: "browser", command: process.execPath, args: ["server.mjs"], env: { KEY: "value" } }],
  permissionPolicy: "allow-mcp",   // the default
  allowBuiltinTools: [],           // none of the agent's own tools
  maxTurns: 200,
  cwd: taskFolder,
  signal,                          // an AbortSignal: cancels the run and stops the program
  onEvent: ev => console.log(ev.type, ev.text || ev.name || "")
});
```

A `selection` may also be `"provider:model"`, a model id alone (the provider that lists it is used), or left out (the saved default, else the first signed-in provider's default model). A model nobody offers is an error; it is never sent to another provider.

`onSpend` (both calls): called as each session ends, also when it failed or was cancelled, with `{ provider, partial, models: [{ model, input, cachedInput, cacheWrite, output, costUsd }] }`. The four counts never overlap. `models` is empty when the provider reported no counts; `costUsd` is null when it reported no cost.

`limits(id)` says how full the user's plan is, without using any of it: `{ supported, plan, windows, resetCredits, error }`. It never rejects. `useResetCredit(id, { requestId })` spends one banked reset; the same `requestId` never spends two.

`timeoutMs`: `structured()` allows 10 minutes per attempt by default; `runAgent()` has no limit by default, because a run may wait on a person for hours.

## Installing and signing in

```js
const controller = new AbortController();
const job = await runtime.startSetup("codex", "install", {   // or "update", "signin"
  signal: controller.signal,                                  // stops it (see below)
  onUrl: url => showLink(url)                                 // a sign-in's address, once
});
if (job) {                                                    // null: not possible for this provider now
  // job.takesCode → job.sendCode(text) hands over a code the user copied from the sign-in page
  const { ok, reason, detail } = await job.done;              // never rejects
}
```

`startSetup()` gets a provider's program ready without a terminal: nothing opens but the browser a sign-in needs. What is run is fixed in the driver; the caller only names the provider and the action. A new look at the provider decides whether the action is possible.

- **install** (Windows only) downloads the maker's own installer script (https at every step, at most 1 MB, not a web page), saves it to a new folder, runs it with Windows PowerShell and removes the folder. Pass `scriptDir`, a folder only the user can write to; the default is the temp folder, which on some computers other accounts can write to. The download believes the certificates the computer trusts as well as Node's own (`trustSystemCertificates()`, for the whole process; a host can call it before its own downloads).
- **update** and **signin** run the program itself (`updateCommand`, `loginCommand` of the catalog entry), with the provider's configured `env` and without its API keys.
- A cancel or time-out stops an install or update with everything it started. Of a sign-in it ends only the program (for a `.cmd` launcher: `cmd.exe`, `node.exe` and what is installed with the launcher), because the browser it opened may hold all the user's tabs.
- `reason` is `""`, `offline`, `certificate`, `download`, `blocked`, `failed`, `timeout` (15 minutes; 10 for a sign-in), `cancelled` or `start` (see `SETUP_REASONS`). `detail` is the end of what the program printed, without address queries and without the code that was sent. Nothing is logged.
- `ok` means the program ended without an error. Look at the provider again to see whether it is there, or signed in.
- One job per provider at a time is the host's to keep.

Every catalog entry says what is possible: `canInstall`, `installFrom` (the host the installer comes from), `loginCommand`, `updateCommand`, `signInTakesCode`, and `offered` (`false`: do not suggest it to someone who does not have it; Gemini CLI, which Google replaced with Antigravity for personal plans).

## The permission rule

Every driver answers every "may the model do this?" question with one shared function, `decidePermission()` (`src/contracts.mjs`). The driver classifies the request from the protocol's structured fields — never from a human-readable title — into a kind: `mcp`, `shell`, `file-read`, `file-write`, `web` or `other`.

| `permissionPolicy` | Allowed |
| --- | --- |
| `deny-all` | nothing |
| `allow-mcp` (default for `runAgent`) | tools of the MCP servers given to this call, plus built-in tools named exactly in `allowBuiltinTools` |
| `allow-web` | as `allow-mcp`, plus web search / web fetch |
| `allow-all` | everything (only for a host that asks for it by name) |

- A tool named `mcp__…` is never a built-in: MCP tools are allowed by passing their server in `mcpServers`, and `allowBuiltinTools` may not name one.
- `permissionHandler(request)`, when given, is asked only about what the policy already allows, and must answer `{ allow: true }` to let it through. Anything else — a throw, `true`, `"yes"`, a changed input the protocol cannot pass on — is a refusal.
- Anything a driver cannot classify with certainty is `other`, which only `allow-all` lets through. Some MCP calls therefore fail safe today: Antigravity's permission requests carry no structured server name, so under `allow-mcp` its MCP tools are refused.
- Approvals are one-time only: "allow always" options are never chosen.
- `structured()` always runs `deny-all`, or `allow-web` with `webSearch: true`, in a new empty folder.

What each driver does to keep the agent asking:

- **Claude**: permission mode `default` with every question sent to `canUseTool`; no settings files, no saved session, only the given MCP servers (`strictMcpConfig`), the prompt delivered as written (`verbatimPrompts`), built-in tools limited to the allowed ones.
- **Codex**: an ephemeral thread with a read-only sandbox, the shell, sub-agents, apps, plugins and the user's own MCP servers switched off, approvals sent to this client (never to a reviewer model), and every MCP tool call asked about. MCP servers get `tool_timeout_sec` as long as the run may last (a week when it has no limit), so a tool that waits on a person is not cut off by Codex's much shorter default. Codex has no turn limit of its own: `maxTurns` stops the turn after that many tool calls.
- **ACP (Antigravity, Gemini CLI)**: the session is put in the agent's `default` mode (the one that asks before edits and commands) or not run; no file-system or terminal capability is offered. ACP has no turn limit: `maxTurns` stops the turn after that many tool calls.

## Configuration and environment

Per-provider settings go through `new AgentRuntime({ configs: { codex: { binaryPath, enabled, env, args, keepApiKeys } } })` or `runtime.registry.configure(id, patch)`.

| Variable | Read by | Meaning |
| --- | --- | --- |
| `CLAUDE_BINARY` | claude | a custom Claude Code program (`claude.exe`; npm's `claude.cmd` is read for the program it starts); without it the SDK's bundled one runs, and without that the user's own `claude` from PATH or the folders Claude Code's installers use. `inspect()` reports which as `binarySource`: `custom`, `bundled`, `path` or `none` |
| `CODEX_BINARY` | codex | a custom `codex` program; without it PATH, the folder of Codex's own installer, npm's global folder and the Codex desktop app's own copy are searched |
| `AGY_BINARY` | antigravity | a custom `agy` program |
| `GEMINI_CLI_BINARY` | gemini-cli | a custom `gemini` program |

A custom path is the only place looked when set; a wrong one is reported as an error, not swapped for another install, and `canInstall` is then `false`.

So that nothing is billed to a pay-as-you-go API key instead of the subscription, these are removed from the environment of the programs the runtime starts, unless the provider's config sets `keepApiKeys: true`: `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` (Claude), `OPENAI_API_KEY` (Codex), `GEMINI_API_KEY` and `GOOGLE_API_KEY` (Antigravity, Gemini CLI). On Windows the names are matched without regard to case.

`node packages/agent-runtime/src/cli-check.mjs` lists what is installed and signed in, and every model, without spending a token.

## Architecture

- **`contracts.mjs`** — `S` JSON-Schema builders, `RuntimeError` (with a `kind`: `not_installed`, `auth`, `rate_limit`, `model`, `format`, `cancelled`, `timeout`, `config`, `provider`), the model / selection / MCP normalizers, and `decidePermission()`.
- **`json.mjs`** — JSON extraction and the schema validator `structured()` checks every answer with.
- **`binary.mjs`** — finding a CLI, starting it (Windows `.cmd` shims included), reading what an npm `.cmd` launcher starts (`cmdShimTarget`), and stopping it: with everything it started (`killProcessTree`), or without what it opened for the user (`killProgram`).
- **`certificates.mjs`** — makes this process trust the certificates the computer trusts.
- **`setup.mjs`** — running an installer, an update or a sign-in for `startSetup()`: the download, the clean environment, finding the sign-in address in the output, cancel and time-out.
- **`transport/jsonrpc-stdio.mjs`** — bidirectional NDJSON JSON-RPC 2.0 over stdio (shared by ACP and Codex). Error codes are the peer's own; none is invented.
- **`drivers/acp-adapter.mjs`** — generic ACP v1 adapter; `classifyAcpPermission`, `pickPermissionOption`, `parseAcpModeState` are exported for hosts.
- **`drivers/antigravity.mjs`** — `AntigravityDriver` (`agy acp`) and `GeminiCliDriver` (`gemini --acp`).
- **`drivers/codex.mjs`** — `CodexDriver` (`codex app-server`); `CODEX_BUILTIN_TOOLS` names Codex's built-ins for `allowBuiltinTools`.
- **`drivers/claude.mjs`** — `ClaudeDriver` (Claude Agent SDK); `classifyClaudeTool`, `locateClaudeExecutable`, `bundledClaudeExecutable` are exported for hosts.
- **`registry.mjs`** — discovery, per-provider config, cached catalogs; a check that hangs is stopped after 60 s.
- **`runtime.mjs`** — `structured()`, `runAgent()` and `startSetup()`: picks the provider and model, checks the call's inputs before any provider is contacted, and enforces the time limits.

The browser tools an apply run uses come from `@job-hound/browser-gate-mcp`, a separate package (see its README).
