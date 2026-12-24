// ACP adapter (Antigravity / Gemini CLI): catalog, model + effort, MCP server
// forwarding, stop reasons and the answer text. The fake agent replays the
// real agents' shapes; see the header of fixtures/fake-acp-server.mjs.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpAdapter, AgentRuntime, ProviderRegistry, S, JsonRpcStdioClient } from "../src/index.mjs";

const FAKE_ACP = fileURLToPath(new URL("./fixtures/fake-acp-server.mjs", import.meta.url));

function fakeEnv({ flavor = "antigravity", mode = "", permissions = [], log = "", pidfile = "" } = {}) {
  return {
    FAKE_ACP_FLAVOR: flavor,
    FAKE_ACP_MODE: mode,
    FAKE_ACP_PERMISSIONS: JSON.stringify(permissions),
    FAKE_ACP_LOG: log,
    FAKE_ACP_PIDFILE: pidfile
  };
}

function fakeAdapter(opts = {}, cfg = {}) {
  return createAcpAdapter({
    providerId: "antigravity",
    binary: process.execPath,
    args: [FAKE_ACP],
    extraEnv: fakeEnv(opts),
    loginHint: "Run agy",
    ...cfg
  });
}

function makeFakeAcpDriver(opts = {}) {
  return {
    id: "antigravity",
    displayName: "Google Antigravity (Fake)",
    protocol: "acp",
    installHint: "",
    loginHint: "Run agy",
    inspect: () => ({ id: "antigravity", displayName: "Google Antigravity (Fake)", protocol: "acp", installed: true, binaryPath: process.execPath, installHint: "", loginHint: "Run agy" }),
    create: () => fakeAdapter(opts)
  };
}

const GEMINI_MCP_OPTIONS = [
  { optionId: "proceed_always_server", name: "Allow all \"browser\" server tools for this session", kind: "allow_always" },
  { optionId: "proceed_always_tool", name: "Allow tool \"browser_click\" for this session", kind: "allow_always" },
  { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
  { optionId: "cancel", name: "Reject", kind: "reject_once" }
];
const GEMINI_EXEC_OPTIONS = [
  { optionId: "proceed_always", name: "Allow for this session", kind: "allow_always" },
  { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
  { optionId: "cancel", name: "Reject", kind: "reject_once" }
];
const BROWSER_SERVER = { name: "browser", type: "stdio", command: process.execPath, args: ["fake.mjs"] };

describe("ACP adapter (Antigravity / Gemini)", () => {
  it("discovers models and effort options via configOptions (incl. grouped options)", async () => {
    const res = await fakeAdapter().listModels();
    assert.equal(res.authenticated, true);
    assert.equal(res.models.length, 2);
    assert.equal(res.models[0].id, "gemini-4-neon");
    assert.equal(res.models[0].displayName, "Gemini 4 Neon");
    assert.deepEqual(res.models[0].efforts, ["low", "medium", "high"]);
    assert.equal(res.models[0].isDefault, true);
  });

  it("discovers models via Gemini CLI's models.availableModels", async () => {
    const res = await fakeAdapter({ flavor: "gemini" }).listModels();
    assert.equal(res.authenticated, true);
    assert.equal(res.models[0].id, "gemini-4-neon");
    assert.equal(res.models[1].id, "gemini-4-flash");
  });

  it("switches model + effort, forwards MCP servers, streams events, and allows only the given server's MCP tool", async () => {
    const events = [];
    const res = await fakeAdapter({
      flavor: "gemini",
      permissions: [
        { toolCall: { toolCallId: "tc-shell", kind: "execute", title: "rm -rf build", status: "pending" }, options: GEMINI_EXEC_OPTIONS },
        {
          toolCall: {
            toolCallId: "tc-mcp", kind: "other", title: "browser_snapshot (browser MCP Server)", status: "pending",
            _meta: { "gemini-cli": { mcp: { server_name: "browser", tool_name: "browser_snapshot" } } }
          },
          options: GEMINI_MCP_OPTIONS
        }
      ]
    }).runAgent({
      model: "gemini-4-flash",
      prompt: "RETURN_ECHO_JSON",
      mcpServers: [BROWSER_SERVER],
      permissionPolicy: "allow-mcp",
      onEvent: ev => events.push(ev)
    });

    const parsed = JSON.parse(res.text);
    assert.equal(parsed.model, "gemini-4-flash");
    assert.equal(parsed.mcpCount, 1);
    // Shell execute must be DENIED, while the given server's MCP tool is ALLOWED (once).
    assert.deepEqual(parsed.permissions, ["tc-shell:cancel", "tc-mcp:proceed_once"]);
    assert.ok(events.some(e => e.type === "thought"));
    assert.ok(events.some(e => e.type === "text"));
    assert.ok(events.some(e => e.type === "done"));
  });

  it("switches model on Gemini CLI via session/set_model", async () => {
    const res = await fakeAdapter({ flavor: "gemini" }).runAgent({ model: "gemini-4-flash", prompt: "RETURN_ECHO_JSON" });
    assert.equal(JSON.parse(res.text).model, "gemini-4-flash");
  });

  it("AgentRuntime.structured() retries once and succeeds when ACP emits invalid JSON first", async () => {
    const registry = new ProviderRegistry({ drivers: [makeFakeAcpDriver({ mode: "bad_json_once" })] });
    const runtime = new AgentRuntime({ registry });
    // The echo also reports mode, cwd and capabilities; only these fields matter here.
    const schema = { type: "object", properties: { model: S.str(), effort: S.str(), mcpCount: S.num(), permissions: S.arr(S.str()) }, required: ["model", "effort", "mcpCount", "permissions"] };
    const out = await runtime.structured({
      selection: { provider: "antigravity", model: "gemini-4-neon", effort: "high" },
      prompt: "RETURN_ECHO_JSON",
      schema,
      retries: 1
    });
    assert.equal(out.provider, "antigravity");
    assert.equal(out.data.model, "gemini-4-neon");
    assert.equal(out.data.effort, "high");
  });
});

describe("thinking levels belong to the selected model", () => {
  it("lists levels only on the current model; the others are unknown until selected", async () => {
    const res = await fakeAdapter().listModels();
    assert.deepEqual(res.models[0].efforts, ["low", "medium", "high"]);
    assert.equal(res.models[0].defaultEffort, "medium");
    assert.deepEqual(res.models[1].efforts, [], "gemini-4-flash's levels are not the current model's levels");
  });

  it("sets the effort from the options the model switch returned, and reports what was set", async () => {
    const res = await fakeAdapter().runAgent({ model: "gemini-4-flash", effort: "high", prompt: "RETURN_ECHO_JSON" });
    const echo = JSON.parse(res.text);
    assert.equal(echo.model, "gemini-4-flash");
    assert.equal(echo.effort, "high");
    assert.equal(res.effort, "high");
  });

  it("refuses an effort the newly selected model does not have, instead of swallowing the agent's error", async () => {
    await assert.rejects(
      fakeAdapter().runAgent({ model: "gemini-4-flash", effort: "medium", prompt: "RETURN_ECHO_JSON" }),
      err => err.kind === "model" && /does not support effort "medium"/.test(err.message) && /low, high/.test(err.message)
    );
  });

  it("warns (and does not pretend) when the agent has no thinking-level setting at all", async () => {
    const events = [];
    const res = await fakeAdapter({ flavor: "gemini" }).runAgent({
      model: "gemini-4-flash", effort: "high", prompt: "RETURN_ECHO_JSON", onEvent: ev => events.push(ev)
    });
    assert.ok(events.some(e => e.type === "warning" && /effort "high" was not applied/.test(e.message)));
    assert.equal(res.effort, undefined);
  });

  it("refuses a model the agent does not offer", async () => {
    await assert.rejects(
      fakeAdapter().runAgent({ model: "gpt-9", prompt: "RETURN_ECHO_JSON" }),
      err => err.kind === "model" && /gpt-9/.test(err.message)
    );
  });
});

describe("only a normal end of turn is a result", () => {
  for (const [reason, pattern] of [["refusal", /refused/], ["max_tokens", /max_tokens/], ["max_turn_requests", /max_turn_requests/]]) {
    it(`stop reason ${reason} is a provider error, and no "done" event is sent`, async () => {
      const events = [];
      await assert.rejects(
        fakeAdapter({ mode: `stop:${reason}` }).runAgent({ prompt: "RETURN_ECHO_JSON", onEvent: ev => events.push(ev) }),
        err => err.kind === "provider" && pattern.test(err.message)
      );
      assert.ok(!events.some(e => e.type === "done"));
      assert.ok(events.some(e => e.type === "error"));
    });
  }

  it("stop reason cancelled is a cancel", async () => {
    await assert.rejects(
      fakeAdapter({ mode: "stop:cancelled" }).runAgent({ prompt: "hi" }),
      err => err.kind === "cancelled"
    );
  });

  it("structured() reports a cut-off answer as such, not as a schema mismatch after a wasted retry", async () => {
    const registry = new ProviderRegistry({ drivers: [makeFakeAcpDriver({ mode: "stop:max_tokens" })] });
    const runtime = new AgentRuntime({ registry });
    await assert.rejects(
      runtime.structured({ selection: { provider: "antigravity" }, prompt: "RETURN_ECHO_JSON", schema: S.obj({ model: S.str() }), retries: 1 }),
      err => err.kind === "provider" && /max_tokens/.test(err.message)
    );
  });

  it("drops the partial text of a stream that was retried (_meta.reset)", async () => {
    const res = await fakeAdapter({ mode: "reset_chunk" }).runAgent({ prompt: "RETURN_ECHO_JSON" });
    assert.doesNotThrow(() => JSON.parse(res.text), res.text);
    assert.ok(!res.text.includes("partial"));
  });

  it("separates messages instead of gluing narration to the answer", async () => {
    const res = await fakeAdapter({ mode: "two_messages" }).runAgent({ prompt: "RETURN_ECHO_JSON" });
    const [first, second] = res.text.split("\n");
    assert.equal(first, "Let me search.");
    assert.doesNotThrow(() => JSON.parse(second));
  });
});

describe("MCP servers are forwarded or refused, never dropped", () => {
  it("refuses an in-process (sdk) server by name, before starting the agent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-mcp-"));
    try {
      const pidfile = join(dir, "pid");
      const sdk = { name: "gate", type: "sdk", instance: { connect: async () => {} } };
      await assert.rejects(
        fakeAdapter({ pidfile }).runAgent({ prompt: "RETURN_ECHO_JSON", mcpServers: [sdk] }),
        err => err.kind === "provider" && /"gate"/.test(err.message) && /in-process/.test(err.message)
      );
      assert.equal(existsSync(pidfile), false, "the agent must not be started for a call that cannot work");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses an sse server the agent does not advertise (agy: mcpCapabilities { http: true })", async () => {
    await assert.rejects(
      fakeAdapter().runAgent({ prompt: "RETURN_ECHO_JSON", mcpServers: [{ name: "feed", type: "sse", url: "http://127.0.0.1:9/sse" }] }),
      err => err.kind === "provider" && /"feed"/.test(err.message) && /sse/.test(err.message)
    );
  });

  it("forwards an http server the agent advertises, in the schema's shape", async () => {
    const res = await fakeAdapter().runAgent({
      prompt: "RETURN_ECHO_JSON",
      mcpServers: [{ name: "gate", type: "http", url: "http://127.0.0.1:9/mcp", headers: { Authorization: "Bearer x" } }]
    });
    assert.deepEqual(JSON.parse(res.text).mcpServers, [
      { type: "http", name: "gate", url: "http://127.0.0.1:9/mcp", headers: [{ name: "Authorization", value: "Bearer x" }] }
    ]);
  });

  it("sends a stdio command as an absolute path (the schema's McpServerStdio.command)", async () => {
    const res = await fakeAdapter().runAgent({
      prompt: "RETURN_ECHO_JSON",
      mcpServers: [{ name: "browser", type: "stdio", command: "node", args: ["gate.mjs"], env: { A: "1" } }]
    });
    const [server] = JSON.parse(res.text).mcpServers;
    assert.equal(server.command, process.execPath);
    assert.deepEqual(server.args, ["gate.mjs"]);
    assert.deepEqual(server.env, [{ name: "A", value: "1" }]);
  });

  it("refuses a stdio program it cannot find, naming the server", async () => {
    await assert.rejects(
      fakeAdapter().runAgent({ prompt: "x", mcpServers: [{ name: "ghost", command: "no-such-program-acp-test-xyz" }] }),
      err => err.kind === "config" && /"ghost"/.test(err.message)
    );
  });
});

describe("the fake ACP server answers in the schema's shapes", () => {
  it("initialize, session/new, set_config_option and the auth error match the ACP schema and the real agents", async () => {
    const client = new JsonRpcStdioClient({ command: process.execPath, args: [FAKE_ACP], env: { ...process.env, ...fakeEnv() } });
    try {
      const init = await client.request("initialize", { protocolVersion: 1, clientInfo: { name: "t", version: "0" }, clientCapabilities: {} }, { timeoutMs: 5000 });
      assert.equal(init.protocolVersion, 1);
      assert.deepEqual(init.authMethods.map(m => m.id), ["oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"]);
      assert.deepEqual(init.agentCapabilities.mcpCapabilities, { http: true });

      const session = await client.request("session/new", { cwd: tmpdir(), mcpServers: [] }, { timeoutMs: 5000 });
      assert.equal(typeof session.sessionId, "string");
      assert.equal(session.modes.currentModeId, "default");
      assert.ok(session.modes.availableModes.every(m => typeof m.id === "string" && typeof m.name === "string"));
      for (const opt of session.configOptions) {
        // SessionConfigOption: id and name required; type "select" needs currentValue and options.
        assert.equal(typeof opt.id, "string");
        assert.equal(typeof opt.name, "string");
        assert.equal(opt.type, "select");
        assert.ok("currentValue" in opt && Array.isArray(opt.options));
      }
      const set = await client.request("session/set_config_option", { sessionId: session.sessionId, configId: "model", value: "gemini-4-flash" }, { timeoutMs: 5000 });
      assert.ok(Array.isArray(set.configOptions), "SetSessionConfigOptionResponse requires configOptions");
      await assert.rejects(
        client.request("session/prompt", { sessionId: "nope", prompt: [] }, { timeoutMs: 5000 }),
        err => err.code === -32002
      );
    } finally {
      await client.close();
    }

    const signedOut = new JsonRpcStdioClient({ command: process.execPath, args: [FAKE_ACP], env: { ...process.env, ...fakeEnv({ mode: "auth_error" }) } });
    try {
      await signedOut.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, { timeoutMs: 5000 });
      await assert.rejects(
        signedOut.request("session/new", { cwd: tmpdir(), mcpServers: [] }, { timeoutMs: 5000 }),
        err => err.code === -32000 && err.message === "Authentication required"
      );
    } finally {
      await signedOut.close();
    }
  });

  it("the Gemini flavour answers an unknown session as Gemini CLI 0.73.0 does (-32602), agy's as agy does (-32002)", async () => {
    for (const [flavor, code] of [["gemini", -32602], ["antigravity", -32002]]) {
      const client = new JsonRpcStdioClient({ command: process.execPath, args: [FAKE_ACP], env: { ...process.env, ...fakeEnv({ flavor }) } });
      try {
        await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, { timeoutMs: 5000 });
        await client.request("session/new", { cwd: tmpdir(), mcpServers: [] }, { timeoutMs: 5000 });
        await assert.rejects(
          client.request("session/set_mode", { sessionId: "nope", modeId: "default" }, { timeoutMs: 5000 }),
          err => err.code === code,
          flavor
        );
      } finally {
        await client.close();
      }
    }
  });

  it("the fake logs what it received, so tests can check the wire", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-log-"));
    try {
      const log = join(dir, "log.jsonl");
      await fakeAdapter({ log }).listModels();
      const methods = readFileSync(log, "utf8").trim().split("\n").map(l => JSON.parse(l)).filter(e => e.event === "recv").map(e => e.method);
      assert.deepEqual(methods.slice(0, 2), ["initialize", "session/new"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
