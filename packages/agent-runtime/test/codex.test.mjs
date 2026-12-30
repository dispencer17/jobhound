import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCodexAdapter, CodexDriver, AgentRuntime, ProviderRegistry, JsonRpcStdioClient, S } from "../src/index.mjs";

const FAKE_CODEX = fileURLToPath(new URL("./fixtures/fake-codex-server.mjs", import.meta.url));
const tmpRoot = mkdtempSync(join(tmpdir(), "jh-codex-test-"));
after(() => rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 }));

let counter = 0;
// An adapter talking to the fake server, plus what the fake recorded.
function fake(mode = "ok", { userMcp, adapterOpts = {} } = {}) {
  const recordFile = join(tmpRoot, `record-${++counter}.json`);
  const adapter = createCodexAdapter({
    binary: process.execPath,
    args: [FAKE_CODEX],
    extraEnv: {
      FAKE_CODEX_MODE: mode,
      FAKE_CODEX_RECORD: recordFile,
      FAKE_CODEX_USER_MCP: JSON.stringify(userMcp || {})
    },
    loginHint: "Run codex",
    installHint: "Install Codex",
    ...adapterOpts
  });
  const record = () => JSON.parse(readFileSync(recordFile, "utf8"));
  return { adapter, record };
}
const threadStart = rec => rec.requests.find(r => r.method === "thread/start")?.params;
const repliesTo = (rec, method) => rec.replies.filter(r => r.method === method);
const sleep = ms => new Promise(r => setTimeout(r, ms));
function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === "EPERM"; }
}
async function waitFor(check, ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try { if (check()) return true; } catch { /* not yet */ }
    await sleep(20);
  }
  return false;
}
const BROWSER = { name: "browser", type: "stdio", command: "node", args: ["gate.mjs"] };
// Server requests the driver answers with a JSON-RPC error on purpose: dynamic
// tool calls (none are registered) and a method a newer Codex might add.
const UNSUPPORTED = ["item/tool/call", "item/somethingNew/requestApproval"];
const SCHEMA = S.obj({ ok: S.bool(), model: S.str(), effort: S.str(), sawSystem: S.bool(), mcpNames: S.arr(S.str()) });

function makeFakeCodexDriver(mode = "ok") {
  return {
    id: "codex",
    displayName: "OpenAI Codex (Fake)",
    protocol: "codex-app-server",
    installHint: "",
    loginHint: "Run codex",
    inspect: () => ({ id: "codex", displayName: "OpenAI Codex (Fake)", protocol: "codex-app-server", installed: true, binaryPath: process.execPath, installHint: "", loginHint: "Run codex" }),
    create: () => fake(mode).adapter
  };
}

describe("Codex adapter (codex app-server)", () => {
  it("lists models and reasoning efforts via model/list", async () => {
    const { adapter } = fake("ok");
    const res = await adapter.listModels();
    assert.equal(res.authenticated, true);
    assert.equal(res.models.length, 2);
    assert.equal(res.models[0].id, "gpt-5.3-codex");
    assert.deepEqual(res.models[0].efforts, ["low", "medium", "high"]);
    assert.equal(res.models[0].isDefault, true);
  });

  // Was "reports unauthenticated cleanly when model/list returns 401": the
  // real server never fails model/list when signed out (it lists its
  // catalogue), so that test passed on fiction. Sign-in comes from account/read.
  it("reports unauthenticated cleanly when account/read says nobody is signed in", async () => {
    const { adapter } = fake("signed_out");
    const res = await adapter.listModels();
    assert.equal(res.authenticated, false);
    assert.match(res.error, /isn't signed in/i);
    assert.match(res.error, /Run codex/);
  });

  it("runs structured() with native outputSchema and streams deltas", async () => {
    const registry = new ProviderRegistry({ drivers: [makeFakeCodexDriver("ok")] });
    const runtime = new AgentRuntime({ registry });
    const events = [];
    const out = await runtime.structured({
      selection: { provider: "codex", model: "gpt-5.3-codex-mini", effort: "low" },
      system: "Extract facts",
      prompt: "Analyze this",
      schema: SCHEMA,
      onEvent: ev => events.push(ev)
    });

    assert.equal(out.provider, "codex");
    assert.equal(out.data.ok, true);
    assert.equal(out.data.model, "gpt-5.3-codex-mini");
    assert.equal(out.data.effort, "low");
    assert.equal(out.data.sawSystem, true);
    assert.ok(events.some(e => e.type === "thought"));
    assert.ok(events.some(e => e.type === "text"));
  });

  it("runs runAgent() forwarding MCP servers into thread config", async () => {
    const { adapter } = fake("ok");
    const res = await adapter.runAgent({
      model: "gpt-5.3-codex",
      effort: "high",
      prompt: "Apply to job",
      mcpServers: [{ name: "browser_gate", type: "stdio", command: "node", args: ["gate.mjs"] }]
    });
    assert.match(res.text, /mcp=\[browser_gate\]/);
    assert.match(res.text, /gpt-5\.3-codex \(high\)/);
  });
});

describe("what the Codex driver must get right", () => {
  it("structured({webSearch:true}) runs with approvalPolicy never, no shell tool, read-only sandbox", async () => {
    const { adapter, record } = fake("ok");
    await adapter.structured({ prompt: "Research", schema: SCHEMA, webSearch: true, permissionPolicy: "allow-web" });
    const p = threadStart(record());
    assert.equal(p.approvalPolicy, "never", "on-request let the model run escalated shell commands");
    assert.equal(p.sandbox, "read-only");
    assert.equal(p.config.features.shell_tool, false);
    assert.equal(p.config.features.unified_exec, false);
  });

  it("structured() declines command and file approvals even when the server asks anyway", async () => {
    const { adapter, record } = fake("approvals_ignore_policy");
    await adapter.structured({ prompt: "Research", schema: SCHEMA, webSearch: true, permissionPolicy: "allow-web" });
    const rec = record();
    const cmd = repliesTo(rec, "item/commandExecution/requestApproval");
    const file = repliesTo(rec, "item/fileChange/requestApproval");
    assert.equal(cmd.length, 1);
    assert.deepEqual(cmd[0].result, { decision: "decline" });
    assert.deepEqual(file[0].result, { decision: "decline" });
    for (const r of repliesTo(rec, "mcpServer/elicitation/request")) {
      assert.deepEqual(r.result, { action: "decline", content: null, _meta: null });
    }
    assert.equal(typeof repliesTo(rec, "execCommandApproval")[0].result.decision.denied.rejection, "string");
    assert.ok(rec.replies.every(r => UNSUPPORTED.includes(r.method) || r.valid), "every reply matches the real response schema");
  });

  it("runAgent (allow-mcp, no handler) accepts its own MCP servers' tool calls and declines everything else", async () => {
    const { adapter, record } = fake("approvals_ignore_policy");
    await adapter.runAgent({ prompt: "Apply", mcpServers: [BROWSER], permissionPolicy: "allow-mcp", allowBuiltinTools: [] });
    const rec = record();
    assert.deepEqual(repliesTo(rec, "item/commandExecution/requestApproval")[0].result, { decision: "decline" });
    assert.deepEqual(repliesTo(rec, "item/fileChange/requestApproval")[0].result, { decision: "decline" });
    const mcp = repliesTo(rec, "mcpServer/elicitation/request");
    const byServer = Object.fromEntries(mcp.filter(r => r.params._meta).map(r => [r.params.serverName, r.result]));
    assert.deepEqual(byServer.browser, { action: "accept", content: {}, _meta: null }, "the run's own MCP tool must be accepted");
    assert.deepEqual(byServer.usermcp, { action: "decline", content: null, _meta: null }, "someone else's MCP server");
    const form = mcp.find(r => !r.params._meta);
    assert.deepEqual(form.result, { action: "decline", content: null, _meta: null }, "a form asking a person for input");
    assert.deepEqual(repliesTo(rec, "item/permissions/requestApproval")[0].result, { permissions: {}, scope: "turn" });
    assert.ok(repliesTo(rec, "execCommandApproval")[0].result.decision.denied);
    assert.ok(repliesTo(rec, "applyPatchApproval")[0].result.decision.denied);
    assert.deepEqual(repliesTo(rec, "item/tool/requestUserInput")[0].result, { answers: {} });
    assert.ok(repliesTo(rec, "item/tool/call")[0].error, "an unsupported request is answered with an error");
    for (const r of rec.replies.filter(x => !UNSUPPORTED.includes(x.method))) {
      assert.equal(r.valid, true, `${r.method} reply matches the real response schema: ${JSON.stringify(r.result)}`);
    }
  });

  it("runAgent starts the thread so only MCP tool approvals reach the client, and asks about every tool call", async () => {
    const { adapter, record } = fake("approvals");
    await adapter.runAgent({ prompt: "Apply", mcpServers: [BROWSER], permissionPolicy: "allow-mcp", allowBuiltinTools: [] });
    const rec = record();
    const p = threadStart(rec);
    assert.deepEqual(p.approvalPolicy, {
      granular: { sandbox_approval: false, rules: false, skill_approval: false, request_permissions: false, mcp_elicitations: true }
    });
    assert.equal(p.approvalsReviewer, "user", "approvals must not go to a reviewer model");
    assert.equal(p.config.features.shell_tool, false);
    assert.equal(p.config.mcp_servers.browser.default_tools_approval_mode, "prompt");
    assert.equal(p.config.mcp_servers.browser.required, true);
    assert.equal(p.config.mcp_servers.browser.enabled, true);
    assert.equal(p.config.mcp_servers.browser.command, "node");
    // With that policy the real server rejects escalations itself; only MCP approvals arrive.
    assert.equal(repliesTo(rec, "item/commandExecution/requestApproval").length, 0);
    const ours = repliesTo(rec, "mcpServer/elicitation/request").find(r => r.params.serverName === "browser" && r.params._meta);
    assert.equal(ours.result.action, "accept");
  });

  it("deny-all attaches no tool and declines every request", async () => {
    const { adapter, record } = fake("approvals_ignore_policy");
    await adapter.runAgent({ prompt: "Apply", mcpServers: [BROWSER], permissionPolicy: "deny-all" });
    const rec = record();
    const p = threadStart(rec);
    assert.equal(p.approvalPolicy, "never");
    assert.equal(p.config.mcp_servers?.browser, undefined, "no MCP server attached under deny-all");
    assert.equal(p.config.web_search, "disabled");
    for (const r of repliesTo(rec, "mcpServer/elicitation/request")) assert.equal(r.result.action, "decline");
    assert.equal(repliesTo(rec, "item/commandExecution/requestApproval")[0].result.decision, "decline");
  });

  it("the permission handler gets the normalised request and has the last word", async () => {
    const { adapter, record } = fake("approvals_ignore_policy");
    const asked = [];
    await adapter.runAgent({
      prompt: "Apply",
      mcpServers: [BROWSER],
      permissionPolicy: "allow-mcp",
      permissionHandler: req => { asked.push(req); return { allow: false, message: "not now" }; }
    });
    // Only what the policy would allow reaches the handler: the run's own MCP tool.
    assert.equal(asked.length, 1);
    assert.equal(asked[0].provider, "codex");
    assert.equal(asked[0].kind, "mcp");
    assert.equal(asked[0].server, "browser");
    assert.equal(asked[0].tool, "mcp__browser__click_thing");
    assert.deepEqual(asked[0].input, { ref: "e12" });
    const ours = repliesTo(record(), "mcpServer/elicitation/request").find(r => r.params.serverName === "browser" && r.params._meta);
    assert.deepEqual(ours.result, { action: "decline", content: null, _meta: null });
  });

  it("allowBuiltinTools ['commandExecution'] keeps the shell and lets escalations through the shared rule", async () => {
    const { adapter, record } = fake("approvals");
    await adapter.runAgent({ prompt: "Apply", mcpServers: [BROWSER], permissionPolicy: "allow-mcp", allowBuiltinTools: ["commandExecution"] });
    const rec = record();
    const p = threadStart(rec);
    assert.equal(p.config.features.shell_tool, true);
    assert.equal(p.approvalPolicy.granular.sandbox_approval, true);
    assert.deepEqual(repliesTo(rec, "item/commandExecution/requestApproval")[0].result, { decision: "accept" });
    assert.deepEqual(repliesTo(rec, "item/fileChange/requestApproval")[0].result, { decision: "decline" }, "file edits were not named");
  });

  it("allow-all accepts requests and leaves the user's Codex setup as it is", async () => {
    const { adapter, record } = fake("approvals", { userMcp: { usermcp: { command: "node", args: [], enabled: true } } });
    await adapter.runAgent({ prompt: "Apply", mcpServers: [BROWSER], permissionPolicy: "allow-all" });
    const rec = record();
    const p = threadStart(rec);
    assert.equal(p.approvalPolicy, "on-request");
    assert.equal(p.config.features, undefined);
    assert.equal(p.config.mcp_servers.usermcp, undefined, "the user's own server is not switched off");
    assert.equal(repliesTo(rec, "item/commandExecution/requestApproval")[0].result.decision, "accept");
  });

  it("an unknown policy or an in-process MCP server is refused before Codex starts", async () => {
    const { adapter } = fake("ok");
    await assert.rejects(adapter.runAgent({ prompt: "x", permissionPolicy: "bypassPermissions" }), err => err.kind === "config");
    await assert.rejects(
      adapter.runAgent({ prompt: "x", mcpServers: [{ name: "sdkgate", type: "sdk", instance: { connect() {} } }] }),
      err => err.kind === "config" && /in-process/.test(err.message)
    );
  });

  it("on Windows the npm install's codex.cmd is picked, never the extensionless sh shim", () => {
    const npm = join(tmpRoot, "npm-global");
    mkdirSync(npm, { recursive: true });
    writeFileSync(join(npm, "codex"), "#!/bin/sh\nexec node codex.js \"$@\"\n");
    writeFileSync(join(npm, "codex.cmd"), "@echo off\r\nnode codex.js %*\r\n");
    writeFileSync(join(npm, "codex.ps1"), "node codex.js $args\n");
    const found = CodexDriver.locate({}, { env: { PATH: npm, PATHEXT: ".COM;.EXE;.BAT;.CMD" }, platform: "win32", baseDirs: [] });
    assert.equal(found.path, join(npm, "codex.cmd"));
    const viaInstallDir = CodexDriver.locate({}, { env: { PATH: "" }, platform: "win32", baseDirs: [npm] });
    assert.equal(viaInstallDir.path, join(npm, "codex.cmd"));
  });

  it("the Codex desktop app's own codex.exe is found when nothing is on PATH (newest version first)", () => {
    const local = join(tmpRoot, "LocalAppData");
    const bin = join(local, "OpenAI", "Codex", "bin");
    const old = join(bin, "aaa-old");
    const newest = join(bin, "zzz-new");
    for (const d of [old, newest]) {
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "codex.exe"), "");
    }
    utimesSync(join(old, "codex.exe"), new Date(2020, 0, 1), new Date(2020, 0, 1));
    const found = CodexDriver.locate({}, { env: { PATH: "", LOCALAPPDATA: local }, platform: "win32", baseDirs: [] });
    assert.equal(found.path, join(newest, "codex.exe"));
    assert.equal(found.source, "extra");
  });

  it("the folder Codex's own installer uses is searched before npm's", { skip: process.platform !== "win32" && "Windows only" }, () => {
    const local = join(tmpRoot, "InstallerAppData");
    const bin = join(local, "Programs", "OpenAI", "Codex", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "codex.exe"), "");
    const saved = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = local;
    try {
      assert.equal(CodexDriver.locate({}, { env: { PATH: "", LOCALAPPDATA: local } }).path, join(bin, "codex.exe"));
    } finally {
      if (saved === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = saved;
    }
  });

  it("says how to install it and how to sign in, for a host to run", () => {
    assert.deepEqual(CodexDriver.installer.win32, {
      url: "https://chatgpt.com/codex/install.ps1", from: "chatgpt.com", env: { CODEX_NON_INTERACTIVE: "1" }
    });
    assert.equal(CodexDriver.signInTakesCode, false);
    if (process.platform === "win32") assert.match(CodexDriver.installHint, /irm https:\/\/chatgpt\.com\/codex\/install\.ps1 \| iex/);
    assert.deepEqual(CodexDriver.inspect({ binaryPath: process.execPath }).loginCommand, { command: process.execPath, args: ["login"] });
    assert.equal(CodexDriver.inspect({ binaryPath: join(tmpRoot, "nope", "codex.exe") }).loginCommand, null);
  });

  it("a wrong custom path is reported by inspect(), not swapped for another install", () => {
    const res = CodexDriver.inspect({ binaryPath: join(tmpRoot, "nope", "codex.exe") });
    assert.equal(res.installed, false);
    assert.match(res.error, /Custom path not found/);
    assert.throws(() => CodexDriver.create({ binaryPath: join(tmpRoot, "nope", "codex.exe") }), err => err.kind === "not_installed");
  });

  it("listModels reads sign-in from account/read, never from a working handshake", async () => {
    const out = await fake("signed_out").adapter.listModels();
    assert.equal(out.authenticated, false, "the real server lists models when signed out");
    assert.equal(out.models.length, 2, "the catalogue is still listed");
    const rec = fake("api_provider");
    const api = await rec.adapter.listModels();
    assert.equal(api.authenticated, true, "a provider that needs no OpenAI sign-in is usable");
    assert.ok(rec.record().requests.some(r => r.method === "account/read"));
  });

  it("a Codex without account/read fails loudly instead of claiming a sign-in", async () => {
    await assert.rejects(fake("no_account_read").adapter.listModels(), err =>
      err.kind === "provider" && /cannot report whether you are signed in/.test(err.message));
  });

  it("webSearch true asks for live web search, false switches it off", async () => {
    const on = fake("ok");
    await on.adapter.structured({ prompt: "x", schema: SCHEMA, webSearch: true, permissionPolicy: "allow-web" });
    assert.equal(threadStart(on.record()).config.web_search, "live");
    const off = fake("ok");
    await off.adapter.structured({ prompt: "x", schema: SCHEMA, webSearch: false, permissionPolicy: "deny-all" });
    assert.equal(threadStart(off.record()).config.web_search, "disabled");
    const policyWins = fake("ok");
    await policyWins.adapter.structured({ prompt: "x", schema: SCHEMA, webSearch: true, permissionPolicy: "deny-all" });
    assert.equal(threadStart(policyWins.record()).config.web_search, "disabled");
  });

  it("runAgent has no web search under allow-mcp and live search under allow-web", async () => {
    const mcp = fake("ok");
    await mcp.adapter.runAgent({ prompt: "x", mcpServers: [BROWSER], permissionPolicy: "allow-mcp" });
    assert.equal(threadStart(mcp.record()).config.web_search, "disabled");
    const web = fake("ok");
    await web.adapter.runAgent({ prompt: "x", mcpServers: [BROWSER], permissionPolicy: "allow-web" });
    assert.equal(threadStart(web.record()).config.web_search, "live");
    const named = fake("ok");
    await named.adapter.runAgent({ prompt: "x", permissionPolicy: "allow-mcp", allowBuiltinTools: ["webSearch"] });
    assert.equal(threadStart(named.record()).config.web_search, "live");
  });

  it("a sub-agent's turn/completed on another thread does not end the call", async () => {
    const { adapter, record } = fake("foreign_thread");
    const events = [];
    const res = await adapter.runAgent({ model: "gpt-5.3-codex", prompt: "Apply", mcpServers: [BROWSER], onEvent: e => events.push(e) });
    assert.doesNotMatch(res.text, /SUBAGENT/);
    assert.match(res.text, /^Codex gpt-5\.3-codex/);
    assert.equal(res.usage.totalTokens, 18, "the sub-agent's usage is not ours");
    assert.ok(!events.some(e => e.type === "text" && /SUBAGENT/.test(e.text)), "a sub-agent's text is not streamed as ours");
    assert.equal(threadStart(record()).config.features.multi_agent, false, "sub-agents are switched off too");
  });

  it("cancelling while thread/start is pending raises no unhandled rejection and stops Codex", async () => {
    const unhandled = [];
    const onUnhandled = reason => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { adapter, record } = fake("hang_thread_start");
      const ac = new AbortController();
      const call = adapter.structured({ prompt: "x", schema: SCHEMA, signal: ac.signal });
      assert.ok(await waitFor(() => record().requests.some(r => r.method === "thread/start")));
      ac.abort();
      await assert.rejects(call, err => err.kind === "cancelled");
      await sleep(100);
      assert.deepEqual(unhandled.map(r => r?.message || String(r)), []);
      assert.equal(isAlive(record().pid), false, "the app-server is stopped");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("cancelling mid-turn sends turn/interrupt and reports cancelled", async () => {
    const { adapter, record } = fake("slow_turn");
    const ac = new AbortController();
    const call = adapter.runAgent({ prompt: "x", mcpServers: [BROWSER], signal: ac.signal });
    assert.ok(await waitFor(() => record().requests.some(r => r.method === "turn/start")));
    await sleep(50);
    ac.abort();
    await assert.rejects(call, err => err.kind === "cancelled");
    const interrupt = record().requests.find(r => r.method === "turn/interrupt");
    assert.deepEqual(interrupt.params, { threadId: "thr-main-1", turnId: "turn-main-1" });
  });

  it("under allow-mcp with no built-ins a shell command, a file read and a file write are declined, the run's own MCP tool is accepted", async () => {
    // What the apply pipeline sends: two stdio servers, allowBuiltinTools [],
    // allow-mcp, no permission handler.
    const HITL = { name: "job_hound", command: "node", args: ["hitl.mjs"], env: { JOB_HOUND_TASK_ID: "t1" } };
    const { adapter, record } = fake("read_attempts");
    await adapter.runAgent({ prompt: "Apply", mcpServers: [BROWSER, HITL], permissionPolicy: "allow-mcp", allowBuiltinTools: [], maxTurns: 250 });
    const rec = record();
    const p = threadStart(rec);
    // Nothing to run commands with, and no escalation reaches the client.
    assert.equal(p.config.features.shell_tool, false);
    assert.equal(p.config.features.unified_exec, false);
    assert.equal(p.sandbox, "read-only");
    assert.equal(p.approvalPolicy.granular.sandbox_approval, false);
    assert.equal(p.config.web_search, "disabled");
    // Asked anyway, each one is declined.
    const [read] = repliesTo(rec, "item/commandExecution/requestApproval");
    assert.equal(read.params.commandActions[0].type, "read");
    assert.deepEqual(read.result, { decision: "decline" }, "a command that reads a file");
    const [perm] = repliesTo(rec, "item/permissions/requestApproval");
    assert.deepEqual(perm.result, { permissions: {}, scope: "turn" }, "no extra file-system read access is granted");
    assert.deepEqual(repliesTo(rec, "item/fileChange/requestApproval")[0].result, { decision: "decline" }, "a file write");
    const mcp = repliesTo(rec, "mcpServer/elicitation/request");
    assert.deepEqual(mcp.map(r => [r.params.serverName, r.result.action]), [["browser", "accept"], ["job_hound", "accept"]]);
    assert.ok(rec.replies.every(r => r.valid), "every reply matches the real response schema");
  });

  it("stdio MCP servers get a tool timeout long enough for a person to decide (config.toml tool_timeout_sec)", async () => {
    // Codex gives up on a tool call after 60 s unless the server's
    // tool_timeout_sec says otherwise. thread/start's `config` is merged
    // over config.toml (the generated schema types it as an open object), so
    // the field is the one RawMcpServerConfig reads; the codex binary lists
    // it beside startup_timeout_sec and default_tools_approval_mode.
    const noLimit = fake("ok");
    await noLimit.adapter.runAgent({ prompt: "x", mcpServers: [BROWSER] });
    const sec = threadStart(noLimit.record()).config.mcp_servers.browser.tool_timeout_sec;
    assert.ok(Number.isInteger(sec) && sec >= 24 * 3600, `with no time limit on the run a tool may wait at least a day (got ${sec})`);

    const limited = fake("ok");
    await limited.adapter.runAgent({ prompt: "x", mcpServers: [BROWSER], timeoutMs: 90 * 60 * 1000 });
    assert.equal(threadStart(limited.record()).config.mcp_servers.browser.tool_timeout_sec, 90 * 60, "a run with a limit: as long as the run may last");
  });

  it("maxTurns is honoured: Codex has no limit of its own, so the turn is stopped after that many tool calls", async () => {
    // The "items" turn makes two tool calls (an MCP call and a command).
    const { adapter, record } = fake("items");
    await assert.rejects(
      adapter.runAgent({ prompt: "x", mcpServers: [BROWSER], maxTurns: 1 }),
      err => err.kind === "provider" && /stopped after 1 tool call/.test(err.message) && /maxTurns/.test(err.message)
    );
    assert.ok(record().requests.some(r => r.method === "turn/interrupt"), "the turn is interrupted at Codex, not just abandoned");
    const enough = await fake("items").adapter.runAgent({ prompt: "x", mcpServers: [BROWSER], maxTurns: 2 });
    assert.match(enough.text, /mcp=\[browser\]/);
    const unlimited = await fake("items").adapter.runAgent({ prompt: "x", mcpServers: [BROWSER] });
    assert.match(unlimited.text, /mcp=\[browser\]/, "no maxTurns means no limit");
  });

  it("maxTurns reaches the Codex driver through the runtime", async () => {
    const registry = new ProviderRegistry({ drivers: [makeFakeCodexDriver("items")] });
    const rt = new AgentRuntime({ registry });
    await assert.rejects(
      rt.runAgent({ selection: { provider: "codex", model: "gpt-5.3-codex" }, prompt: "x", mcpServers: [BROWSER], maxTurns: 1 }),
      err => err.kind === "provider" && /maxTurns/.test(err.message)
    );
  });

  it("after a cancel no timer is left behind to keep the host's event loop alive", async () => {
    const timers = () => process.getActiveResourcesInfo().filter(r => r === "Timeout").length;
    const { adapter, record } = fake("slow_turn");
    const ac = new AbortController();
    const call = adapter.runAgent({ prompt: "x", mcpServers: [BROWSER], signal: ac.signal });
    assert.ok(await waitFor(() => record().requests.some(r => r.method === "turn/start")));
    await sleep(50);
    const before = timers();
    ac.abort();
    await assert.rejects(call, err => err.kind === "cancelled");
    await sleep(20);
    // The fake answers turn/interrupt at once, so the 2 s wait for it must be gone too.
    assert.ok(timers() <= before, `timers before the cancel: ${before}, after the call ended: ${timers()}`);
  });

  it("Codex exiting mid-turn fails the call at once, with its stderr", async () => {
    const { adapter } = fake("exit_mid_turn");
    const started = Date.now();
    await assert.rejects(
      adapter.runAgent({ prompt: "x", mcpServers: [BROWSER], timeoutMs: 20000 }),
      err => err.kind === "provider" && /stopped unexpectedly/.test(err.message) && /fatal: simulated crash/.test(err.message)
    );
    assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms; must not wait for the time limit`);
  });

  it("a turn that never finishes ends at the time limit with kind timeout", async () => {
    const { adapter } = fake("slow_turn");
    await assert.rejects(adapter.runAgent({ prompt: "x", timeoutMs: 400 }), err => err.kind === "timeout");
  });

  it("structured() strips shell, sub-agents, goals, apps, plugins and the user's MCP servers, in a private empty folder", async () => {
    const userMcp = { usermcp: { command: "node", args: ["mine.mjs"], enabled: true }, notes: { url: "http://127.0.0.1:1/mcp", enabled: true } };
    const { adapter, record } = fake("ok", { userMcp });
    const callerDir = mkdtempSync(join(tmpRoot, "caller-"));
    writeFileSync(join(callerDir, "secret.txt"), "do not read");
    await adapter.structured({ prompt: "x", schema: SCHEMA, webSearch: false, cwd: callerDir });
    const rec = record();
    const p = threadStart(rec);
    assert.deepEqual(p.config.mcp_servers, { usermcp: { enabled: false }, notes: { enabled: false } });
    // skill_mcp_dependency_install (on by default in 0.167 and 0.175) offers to
    // "Install and enable the missing MCP servers in your global config" when
    // a prompt mentions a skill; a posting's text can do that.
    for (const f of ["shell_tool", "unified_exec", "multi_agent", "goals", "apps", "plugins", "view_image", "browser_use", "computer_use", "guardian_approval", "skill_mcp_dependency_install"]) {
      assert.equal(p.config.features[f], false, `feature ${f}`);
    }
    assert.deepEqual(p.config.tools, { experimental_request_user_input: { enabled: false } });
    assert.notEqual(p.cwd, callerDir, "the caller's folder is not used");
    assert.notEqual(p.cwd, tmpdir(), "not the whole temp folder");
    assert.deepEqual(rec.cwdAtThreadStart.entries, [], "the working folder is empty");
    assert.equal(existsSync(p.cwd), false, "the private folder is removed afterwards");
  });

  it("runAgent keeps only the caller's servers and refuses a name the user's own config already uses", async () => {
    const userMcp = { usermcp: { command: "node", args: [] } };
    const ok = fake("ok", { userMcp });
    await ok.adapter.runAgent({ prompt: "x", mcpServers: [BROWSER] });
    const servers = threadStart(ok.record()).config.mcp_servers;
    assert.deepEqual(Object.keys(servers).sort(), ["browser", "usermcp"]);
    assert.deepEqual(servers.usermcp, { enabled: false });
    const clash = fake("ok", { userMcp: { browser: { url: "http://127.0.0.1:1/mcp" } } });
    await assert.rejects(clash.adapter.runAgent({ prompt: "x", mcpServers: [BROWSER] }), err =>
      err.kind === "config" && /already have an MCP server called "browser"/.test(err.message));
  });

  it("an MCP server the host asked for that cannot start fails the call instead of going missing", async () => {
    const { adapter } = fake("ok");
    await assert.rejects(
      adapter.runAgent({ prompt: "x", mcpServers: [{ name: "browser", type: "stdio", command: "C:/does-not-exist/gate.exe" }] }),
      err => err.kind === "provider" && /required MCP servers failed to initialize: browser/.test(err.message)
    );
  });

  it("a codex.cmd shim in a folder whose path has a space starts", { skip: process.platform !== "win32" && "Windows only" }, async () => {
    const dir = join(tmpRoot, "with space", "npm");
    mkdirSync(dir, { recursive: true });
    const shim = join(dir, "codex.cmd");
    writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${FAKE_CODEX}" %*\r\n`);
    const adapter = CodexDriver.create({ binaryPath: shim, env: { FAKE_CODEX_MODE: "ok" } });
    const res = await adapter.listModels();
    assert.equal(res.authenticated, true);
    assert.equal(res.models.length, 2);
  });

  it("every thread is ephemeral, so nothing lands in the user's Codex history", async () => {
    const s = fake("ok");
    await s.adapter.structured({ prompt: "x", schema: SCHEMA });
    assert.equal(threadStart(s.record()).ephemeral, true);
    const a = fake("ok");
    await a.adapter.runAgent({ prompt: "x" });
    assert.equal(threadStart(a.record()).ephemeral, true);
  });

  it("the result is the final_answer message, not commentary glued to it", async () => {
    const { adapter } = fake("commentary");
    const events = [];
    const res = await adapter.runAgent({ model: "gpt-5.3-codex", prompt: "Apply", onEvent: e => events.push(e) });
    assert.match(res.text, /^Codex gpt-5\.3-codex \(medium\)/);
    assert.doesNotMatch(res.text, /score this role/);
    assert.ok(events.some(e => e.type === "text" && /score this role/.test(e.text)), "commentary still streams as text");
    const s = fake("commentary");
    const out = await s.adapter.structured({ prompt: "x", schema: SCHEMA });
    assert.doesNotThrow(() => JSON.parse(out.text), "structured text is exactly the JSON answer");
  });

  it("usage comes from thread/tokenUsage/updated", async () => {
    const { adapter } = fake("ok");
    const res = await adapter.runAgent({ prompt: "x" });
    assert.deepEqual(res.usage, { inputTokens: 11, cachedInputTokens: 2, outputTokens: 7, reasoningOutputTokens: 3, totalTokens: 18 });
    const registry = new ProviderRegistry({ drivers: [makeFakeCodexDriver("ok")] });
    const out = await new AgentRuntime({ registry }).structured({ selection: { provider: "codex", model: "gpt-5.3-codex" }, prompt: "x", schema: SCHEMA });
    assert.equal(out.usage.totalTokens, 18);
  });

  it("stderr that mentions a login or an account never makes an error 'not signed in'", async () => {
    await assert.rejects(
      fake("stderr_noise,turn_failed:badRequest:The requested model is not available for your account.").adapter.runAgent({ prompt: "x" }),
      err => err.kind === "provider" && /not available for your account/.test(err.message)
    );
    const listed = await fake("stderr_noise").adapter.listModels();
    assert.equal(listed.authenticated, true);
  });

  it("codexErrorInfo decides the kind: unauthorized, usage limit, unknown model", async () => {
    await assert.rejects(fake("turn_failed:unauthorized:token expired").adapter.runAgent({ prompt: "x" }),
      err => err.kind === "auth" && /Run codex/.test(err.message));
    await assert.rejects(fake("turn_failed:usageLimitExceeded:You've hit your usage limit").adapter.runAgent({ prompt: "x" }),
      err => err.kind === "rate_limit");
    await assert.rejects(fake("turn_failed:modelNotFound:no such model").adapter.runAgent({ model: "gpt-9", prompt: "x" }),
      err => err.kind === "model" && /gpt-9/.test(err.message));
    await assert.rejects(fake("turn_failed:none:unexpected status 401 Unauthorized").adapter.runAgent({ prompt: "x" }),
      err => err.kind === "auth", "the server's own message, when it has no codexErrorInfo");
  });

  it("a hung initialize times out and the Codex process is stopped", async () => {
    const { adapter, record } = fake("hang_initialize", { adapterOpts: { handshakeTimeoutMs: 300 } });
    await assert.rejects(adapter.listModels(), err => err.kind === "timeout" && /initialize/.test(err.message));
    assert.equal(isAlive(record().pid), false);
  });

  it("a failed initialize stops the process too, for listModels and for a call", async () => {
    const a = fake("initialize_error");
    await assert.rejects(a.adapter.listModels(), err => err.kind === "provider" && /initialize failed/.test(err.message));
    assert.equal(isAlive(a.record().pid), false);
    const b = fake("initialize_error");
    await assert.rejects(b.adapter.runAgent({ prompt: "x" }), err => err.kind === "provider");
    assert.equal(isAlive(b.record().pid), false);
  });

  it("listModels stops when the registry gives up on it (abort signal)", async () => {
    const { adapter, record } = fake("hang_initialize");
    const ac = new AbortController();
    const call = adapter.listModels({ signal: ac.signal, timeoutMs: 60000 });
    await sleep(200);
    ac.abort();
    await assert.rejects(call, err => err.kind === "cancelled");
    assert.equal(isAlive(record().pid), false);
  });

  it("reasoning, plan and compaction items are not tool calls; MCP calls are named server.tool", async () => {
    const { adapter } = fake("items");
    const events = [];
    await adapter.runAgent({ prompt: "x", onEvent: e => events.push(e) });
    const calls = events.filter(e => e.type === "tool_call");
    assert.deepEqual(calls.map(c => `${c.name}:${c.status}`), [
      "browser.browser_click:running", "browser.browser_click:completed",
      "ls:running", "ls:failed"
    ]);
  });

  it("every approval kind gets the right answer under every policy, in the real schema's strings", async () => {
    // Sent whatever the thread's approval policy says (approvals_ignore_policy),
    // so the answers prove the client's own rule, not the server's gate.
    const want = {
      "deny-all": { cmd: "decline", file: "decline", ours: undefined, foreign: "decline" },
      "allow-mcp": { cmd: "decline", file: "decline", ours: "accept", foreign: "decline" },
      "allow-web": { cmd: "decline", file: "decline", ours: "accept", foreign: "decline" },
      "allow-all": { cmd: "accept", file: "accept", ours: "accept", foreign: "accept" }
    };
    for (const [policy, w] of Object.entries(want)) {
      const { adapter, record } = fake("approvals_ignore_policy");
      await adapter.runAgent({ prompt: "x", mcpServers: [BROWSER], permissionPolicy: policy });
      const rec = record();
      const tool = server => repliesTo(rec, "mcpServer/elicitation/request").find(r => r.params._meta && r.params.serverName === server)?.result.action;
      assert.equal(repliesTo(rec, "item/commandExecution/requestApproval")[0].result.decision, w.cmd, `${policy}: command`);
      assert.equal(repliesTo(rec, "item/fileChange/requestApproval")[0].result.decision, w.file, `${policy}: file change`);
      assert.equal(tool("browser"), w.ours, `${policy}: our MCP server's tool`);
      assert.equal(tool("usermcp"), w.foreign, `${policy}: another MCP server's tool`);
      const unknown = repliesTo(rec, "item/somethingNew/requestApproval")[0];
      assert.ok(unknown.error && unknown.result === null, `${policy}: an unknown request is refused, never answered`);
      for (const r of rec.replies.filter(x => !UNSUPPORTED.includes(x.method))) {
        assert.equal(r.valid, true, `${policy}: ${r.method} reply ${JSON.stringify(r.result)} matches the real schema`);
      }
    }
  });

  it("a handler that changes the tool input is refused, because Codex cannot pass a changed input on", async () => {
    // Neither McpServerElicitationRequestResponse ({action, content, _meta}:
    // content is the form's answer, not the tool's arguments) nor a command
    // decision can carry new arguments, so "yes, but with this input" would
    // run the ORIGINAL call. Same rule as the ACP driver.
    const changed = fake("approvals");
    await changed.adapter.runAgent({
      prompt: "x", mcpServers: [BROWSER], permissionPolicy: "allow-mcp",
      permissionHandler: req => ({ allow: true, updatedInput: { ...req.input, ref: "somewhere-else" } })
    });
    const ours = r => repliesTo(r, "mcpServer/elicitation/request").find(x => x.params.serverName === "browser" && x.params._meta);
    assert.deepEqual(ours(changed.record()).result, { action: "decline", content: null, _meta: null });
    const same = fake("approvals");
    await same.adapter.runAgent({
      prompt: "x", mcpServers: [BROWSER], permissionPolicy: "allow-mcp",
      permissionHandler: req => ({ allow: true, updatedInput: { ...req.input } })
    });
    assert.equal(ours(same.record()).result.action, "accept", "handing back the same input is not a change");
  });

  it("an MCP approval that crosses the cancel is declined and the handler is not asked", async () => {
    for (const withHandler of [false, true]) {
      const { adapter, record } = fake("slow_turn,approval_on_interrupt,slow_interrupt");
      const asked = [];
      const ac = new AbortController();
      const call = adapter.runAgent({
        prompt: "x", mcpServers: [BROWSER], permissionPolicy: "allow-mcp", signal: ac.signal,
        permissionHandler: withHandler ? req => { asked.push(req); return { allow: true }; } : null
      });
      try {
        assert.ok(await waitFor(() => record().requests.some(r => r.method === "turn/start")));
        await sleep(50);
        ac.abort();
        await assert.rejects(call, err => err.kind === "cancelled");
        const late = repliesTo(record(), "mcpServer/elicitation/request");
        assert.equal(late.length, 1, "the crossing approval was answered");
        assert.deepEqual(late[0].result, { action: "decline", content: null, _meta: null }, "nothing is approved once the user cancelled");
        assert.deepEqual(asked, [], "the host is not asked about a run it already cancelled");
      } finally {
        ac.abort();
        await call.catch(() => {});
      }
    }
  });

  it("a handler that says yes after the cancel does not get the tool run", async () => {
    const { adapter, record } = fake("mcp_call_pending,slow_interrupt");
    const ac = new AbortController();
    let askedAt = 0;
    const call = adapter.runAgent({
      prompt: "x", mcpServers: [BROWSER], permissionPolicy: "allow-mcp", signal: ac.signal,
      // A person answering "yes" a moment after the run was cancelled.
      permissionHandler: async () => { askedAt = Date.now(); await sleep(150); return { allow: true }; }
    });
    try {
      assert.ok(await waitFor(() => askedAt > 0), "the handler was asked about the tool call");
      ac.abort();
      await assert.rejects(call, err => err.kind === "cancelled");
      const [reply] = repliesTo(record(), "mcpServer/elicitation/request");
      assert.ok(reply, "the pending approval was answered before Codex was stopped");
      assert.deepEqual(reply.result, { action: "decline", content: null, _meta: null });
    } finally {
      ac.abort();
      await call.catch(() => {});
    }
  });

  it("cancelling (or the time limit) while the handler is asked about web search ends the call at once", async () => {
    for (const how of ["cancel", "timeout"]) {
      const { adapter, record } = fake("ok");
      const ac = new AbortController();
      let release;
      const answer = new Promise(r => { release = r; });
      let asked = false;
      const call = adapter.runAgent({
        prompt: "x", mcpServers: [BROWSER], permissionPolicy: "allow-web", signal: ac.signal,
        ...(how === "timeout" ? { timeoutMs: 400 } : {}),
        // A person who never answers the web-search question.
        permissionHandler: req => { if (req.kind === "web") { asked = true; return answer; } return { allow: true }; }
      });
      try {
        assert.ok(await waitFor(() => asked), "the handler was asked about web search");
        if (how === "cancel") ac.abort();
        const started = Date.now();
        const outcome = await Promise.race([call.then(() => "resolved", err => err.kind), sleep(4000).then(() => "still waiting")]);
        assert.equal(outcome, how === "cancel" ? "cancelled" : "timeout");
        assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
        assert.equal(record().requests.some(r => r.method === "thread/start"), false, "no thread was started");
        assert.ok(await waitFor(() => !isAlive(record().pid), 3000), "the app-server is stopped");
      } finally {
        release({ allow: false });
        await call.catch(() => {});
      }
    }
  });

  it("allowBuiltinTools ['fileChange'] lets file-change escalations reach the shared rule, and nothing else", async () => {
    const { adapter, record } = fake("approvals");
    await adapter.runAgent({ prompt: "x", mcpServers: [BROWSER], permissionPolicy: "allow-mcp", allowBuiltinTools: ["fileChange"] });
    const rec = record();
    const p = threadStart(rec);
    // Codex gates both command and file-change escalations with sandbox_approval.
    assert.equal(p.approvalPolicy.granular.sandbox_approval, true);
    assert.equal(p.config.features.shell_tool, false, "naming file edits does not bring the shell");
    assert.equal(p.config.features.unified_exec, false);
    assert.deepEqual(repliesTo(rec, "item/fileChange/requestApproval")[0].result, { decision: "accept" });
    assert.deepEqual(repliesTo(rec, "item/commandExecution/requestApproval")[0].result, { decision: "decline" });
  });

  it("the fake server follows the real protocol shapes", async () => {
    const recordFile = join(tmpRoot, "raw-record.json");
    const notes = [];
    const client = new JsonRpcStdioClient({
      command: process.execPath,
      args: [FAKE_CODEX],
      env: { ...process.env, FAKE_CODEX_MODE: "signed_out", FAKE_CODEX_RECORD: recordFile },
      onNotification: (method, params) => notes.push({ method, params })
    });
    try {
      await assert.rejects(client.request("model/list", {}), err => err.code === -32600 && /Not initialized/.test(err.message));
      await client.request("initialize", { clientInfo: { name: "t", title: "t", version: "0" }, capabilities: { experimentalApi: true } });
      const account = await client.request("account/read", {});
      assert.deepEqual(account, { account: null, userId: null, requiresOpenaiAuth: true, workspaceRouting: null });
      assert.equal((await client.request("model/list", {})).data.length, 2, "models are listed while signed out");
      await assert.rejects(client.request("nope/x", {}), err => err.code === -32600 && /unknown variant `nope\/x`/.test(err.message));
      const started = await client.request("thread/start", { approvalPolicy: "never", sandbox: "read-only", ephemeral: true });
      assert.equal(started.thread.ephemeral, true);
      assert.equal(started.thread.path, null);
      const turn = await client.request("turn/start", { threadId: started.thread.id, input: [{ type: "text", text: "hi" }] });
      assert.equal(turn.turn.status, "inProgress");
      assert.ok(await waitFor(() => notes.some(n => n.method === "turn/completed")));
      for (const n of notes.filter(x => x.method.startsWith("item/") || x.method.startsWith("turn/") || x.method === "thread/tokenUsage/updated")) {
        assert.equal(n.params.threadId, started.thread.id, `${n.method} carries the threadId`);
      }
      assert.equal(notes.find(n => n.method === "turn/completed").params.turn.usage, undefined, "a Turn has no usage field");
    } finally {
      await client.close();
    }
  });
});

describe("Codex limits", () => {
  it("reads how full the plan is and the banked resets, without starting a thread", async () => {
    const { adapter, record } = fake("ok");
    const l = await adapter.readLimits();
    assert.equal(l.supported, true);
    assert.deepEqual(l.windows.map(w => [w.kind, w.usedPercent, w.scope]), [["session", 12, "all"], ["weekly", 40, "all"]]);
    assert.equal(l.resetCredits.count, 2);
    assert.equal(threadStart(record()), undefined);
  });
  it("spends a reset under the caller's request id, and never without one", async () => {
    const { adapter, record } = fake("ok");
    await assert.rejects(adapter.useResetCredit({}), err => err.kind === "config");
    assert.equal(await adapter.useResetCredit({ requestId: "req-1" }), "reset");
    assert.deepEqual(record().requests.find(r => /consume/.test(r.method)).params, { idempotencyKey: "req-1" });
  });
});
