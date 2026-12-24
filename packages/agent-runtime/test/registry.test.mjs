import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ProviderRegistry,
  AgentRuntime,
  ClaudeDriver,
  createClaudeAdapter,
  normalizeMcpServers,
  mcpServerNamesOf,
  S
} from "../src/index.mjs";

// A stand-in for @anthropic-ai/claude-agent-sdk's query(). Everything it
// returns has the shape the installed SDK's types give (sdk.d.ts, 0.3.x):
//   - supportedModels() rows are ModelInfo: value, resolvedModel, displayName,
//     description, supportsEffort, supportedEffortLevels. There is NO isDefault
//     field; the row with value "default" names the default via resolvedModel,
//     and a model without effort support simply lacks the two effort fields.
//   - accountInfo() is AccountInfo as returned for a signed-in subscription
//     (email, organization, subscriptionType, apiProvider — no tokenSource).
//   - initializationResult() carries the same models and account.
//   - iteration yields what a real session yields, in order: the system/init
//     message (SDKSystemMessage), the assistant message (SDKAssistantMessage),
//     then the result (SDKResultSuccess: subtype, is_error, result, num_turns,
//     stop_reason, total_cost_usd, usage, permission_denials, structured_output).
const MODEL_ROWS = [
  { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)", description: "Opus 5.5" },
  {
    value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus", description: "Deep reasoning",
    supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"], supportsAdaptiveThinking: true
  },
  {
    value: "sonnet", resolvedModel: "claude-sonnet-5", displayName: "Sonnet", description: "Fast search",
    supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "max"]
  },
  { value: "claude-haiku-4-5-20251001", resolvedModel: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5", description: "Fastest" }
];
const SIGNED_IN_ACCOUNT = {
  email: "user@example.com",
  organization: "Example Org",
  subscriptionType: "max",
  apiProvider: "firstParty"
};

function makeMockClaudeSdk(captured = {}) {
  return {
    query({ prompt, options }) {
      captured.lastPrompt = prompt;
      captured.lastOptions = options;
      const session_id = "00000000-0000-4000-8000-000000000001";
      const gen = (async function* () {
        yield {
          type: "system",
          subtype: "init",
          apiKeySource: "none",
          claude_code_version: "2.1.337",
          cwd: options.cwd || process.cwd(),
          tools: Array.isArray(options.tools) ? options.tools : [],
          mcp_servers: [],
          model: options.model || "claude-opus-5-5",
          permissionMode: options.permissionMode || "default",
          slash_commands: [],
          output_style: "default",
          skills: [],
          plugins: [],
          uuid: "00000000-0000-4000-8000-000000000002",
          session_id
        };
        yield {
          type: "assistant",
          message: { content: [{ type: "text", text: "Hello from Claude" }] },
          parent_tool_use_id: null,
          uuid: "00000000-0000-4000-8000-000000000003",
          session_id
        };
        yield {
          type: "result",
          subtype: "success",
          duration_ms: 1200,
          duration_api_ms: 900,
          is_error: false,
          num_turns: 1,
          result: "Hello from Claude",
          stop_reason: "end_turn",
          total_cost_usd: 0.01,
          usage: { input_tokens: 12, output_tokens: 7 },
          permission_denials: [],
          structured_output: options.outputFormat ? { company: "Acme", fit: 9 } : undefined,
          uuid: "00000000-0000-4000-8000-000000000004",
          session_id
        };
      })();
      gen.supportedModels = async () => MODEL_ROWS.map(m => ({ ...m }));
      gen.accountInfo = async () => ({ ...SIGNED_IN_ACCOUNT });
      gen.initializationResult = async () => ({
        commands: [],
        agents: [],
        output_style: "default",
        available_output_styles: ["default"],
        models: MODEL_ROWS.map(m => ({ ...m })),
        account: { ...SIGNED_IN_ACCOUNT }
      });
      return gen;
    }
  };
}

describe("Claude adapter (subscription-only)", () => {
  it("strips ANTHROPIC_API_KEY from child env without mutating process.env", async () => {
    const prev = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-should-be-stripped";
    try {
      const captured = {};
      const adapter = createClaudeAdapter({ sdk: makeMockClaudeSdk(captured) });
      const list = await adapter.listModels();
      assert.equal(list.authenticated, true);
      // The "default" row is an alias, not a model of its own.
      assert.deepEqual(list.models.map(m => m.id), ["opus", "sonnet", "claude-haiku-4-5-20251001"]);
      assert.equal(captured.lastOptions.env.ANTHROPIC_API_KEY, undefined);
      assert.equal(process.env.ANTHROPIC_API_KEY, "sk-ant-should-be-stripped");
    } finally {
      if (prev === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prev;
    }
  });

  it("uses native json_schema outputFormat for structured()", async () => {
    const captured = {};
    const registry = new ProviderRegistry({
      drivers: [ClaudeDriver],
      configs: { claude: { sdk: makeMockClaudeSdk(captured) } }
    });
    const runtime = new AgentRuntime({ registry });
    const out = await runtime.structured({
      selection: { provider: "claude", model: "opus", effort: "medium" },
      system: "Score role",
      prompt: "Acme process engineer",
      schema: S.obj({ company: S.str(), fit: S.num() })
    });
    assert.deepEqual(out.data, { company: "Acme", fit: 9 });
    assert.equal(out.provider, "claude");
    assert.equal(out.costUsd, 0.01);
    assert.deepEqual(out.usage, { input_tokens: 12, output_tokens: 7 });
    assert.equal(captured.lastOptions.outputFormat.type, "json_schema");
    assert.deepEqual(captured.lastOptions.settingSources, []);
    assert.equal(captured.lastOptions.persistSession, false);
  });

  it("the registry lists the mocked Claude as ready with its real model ids", async () => {
    const registry = new ProviderRegistry({
      drivers: [ClaudeDriver],
      configs: { claude: { sdk: makeMockClaudeSdk() } }
    });
    const [claude] = (await registry.catalog()).providers;
    assert.equal(claude.id, "claude");
    assert.equal(claude.status, "ready");
    assert.equal(claude.authenticated, true);
    assert.deepEqual(claude.models.map(m => m.id), ["opus", "sonnet", "claude-haiku-4-5-20251001"]);
    assert.ok(claude.models.every(m => m.provider === "claude"));
  });
});

describe("ProviderRegistry & AgentRuntime dynamic resolution", () => {
  it("resolves provider automatically from model id or first ready provider (zero hardcoded defaults)", async () => {
    const mockDriverA = {
      id: "alpha", displayName: "Alpha", protocol: "mock", installHint: "", loginHint: "",
      inspect: () => ({ id: "alpha", displayName: "Alpha", protocol: "mock", installed: false, binaryPath: "", installHint: "install alpha", loginHint: "" }),
      create: () => { throw new Error("not installed"); }
    };
    const mockDriverB = {
      id: "beta", displayName: "Beta", protocol: "mock", installHint: "", loginHint: "",
      inspect: () => ({ id: "beta", displayName: "Beta", protocol: "mock", installed: true, binaryPath: "/bin/beta", installHint: "", loginHint: "" }),
      create: () => ({
        listModels: async () => ({
          authenticated: true,
          models: [
            { id: "beta-fast", provider: "beta", displayName: "Beta Fast", efforts: ["low", "high"], defaultEffort: "low", isDefault: false, capabilities: { webSearch: true, mcp: true, structuredOutput: false } },
            { id: "beta-pro", provider: "beta", displayName: "Beta Pro", efforts: ["medium", "high"], defaultEffort: "medium", isDefault: true, capabilities: { webSearch: true, mcp: true, structuredOutput: false } }
          ]
        }),
        structured: async ({ model }) => ({ text: JSON.stringify({ picked: model }), model }),
        runAgent: async ({ model }) => ({ text: `ran ${model}`, model })
      })
    };

    const registry = new ProviderRegistry({ drivers: [mockDriverA, mockDriverB] });
    const runtime = new AgentRuntime({ registry });

    const cat = await runtime.catalog();
    assert.equal(cat.providers[0].status, "not_installed");
    assert.equal(cat.providers[1].status, "ready");
    assert.equal(cat.models.length, 2);

    // No selection → automatically picks first ready provider's default model
    const r1 = await runtime.structured({ prompt: "hi", schema: S.obj({ picked: S.str() }) });
    assert.equal(r1.provider, "beta");
    assert.equal(r1.data.picked, "beta-pro");
    assert.equal(r1.effort, "medium");

    // Shorthand "beta:beta-fast"
    const r2 = await runtime.structured({ selection: "beta:beta-fast", prompt: "hi", schema: S.obj({ picked: S.str() }) });
    assert.equal(r2.data.picked, "beta-fast");

    // Model id alone resolves owning provider
    const r3 = await runtime.resolveSelection({ model: "beta-fast" });
    assert.deepEqual(r3, { provider: "beta", model: "beta-fast", effort: "" });

    const r4 = await runtime.runAgent({ selection: { model: "beta-pro" }, prompt: "go" });
    assert.equal(r4.text, "ran beta-pro");
  });
});

describe("normalizeMcpServers", () => {
  it("normalizes MCP server maps and arrays cleanly", () => {
    const arr = normalizeMcpServers({
      browser: { command: "node", args: ["a.mjs"], env: { FOO: "bar" } },
      remote: { type: "http", url: "http://127.0.0.1:9999/mcp" }
    });
    assert.equal(arr.length, 2);
    assert.deepEqual(arr[0], { name: "browser", type: "stdio", command: "node", args: ["a.mjs"], env: [{ name: "FOO", value: "bar" }] });
    assert.deepEqual(arr[1], { name: "remote", type: "http", url: "http://127.0.0.1:9999/mcp", headers: {} });
    assert.deepEqual(normalizeMcpServers([{ name: "s", type: "sse", url: "http://x/sse", headers: { A: "b" } }]), [
      { name: "s", type: "sse", url: "http://x/sse", headers: { A: "b" } }
    ]);
    assert.deepEqual(normalizeMcpServers(null), []);
    assert.deepEqual(mcpServerNamesOf({ browser: { command: "node" }, remote: { url: "http://x" } }), ["browser", "remote"]);
  });

  it("in map form the caller's key is the name, whatever `name` the config carries", () => {
    const out = normalizeMcpServers({ gate: { name: "something-else", command: "node", args: [] } });
    assert.equal(out[0].name, "gate");
  });

  it("is safe to apply twice (the runtime normalizes, then a driver may again)", () => {
    const inner = { connect() {} };
    const sdkServer = { type: "sdk", name: "internal", instance: inner };
    const once = normalizeMcpServers({
      browser: { command: "node", args: ["a.mjs"], env: { FOO: "bar" } },
      remote: { url: "http://127.0.0.1:9999/mcp", headers: { X: "1" } },
      gate: sdkServer
    });
    const twice = normalizeMcpServers(once);
    assert.deepEqual(twice, once);
    assert.equal(twice[2].server, sdkServer);
    assert.equal(twice[2].instance, inner);
  });

  it("drops unusable entries by default and names them when strict", () => {
    const messy = [null, "x", { command: "node" }, { name: "ok", command: "node" }, { name: "ok", command: "again" }, { name: "empty" }];
    assert.deepEqual(normalizeMcpServers(messy).map(s => s.name), ["ok"]);
    assert.throws(() => normalizeMcpServers([{ name: "empty" }], { strict: true }), /"empty" has no command, url or in-process instance/);
    assert.throws(() => normalizeMcpServers([{ command: "node" }], { strict: true }), /no name/);
    assert.throws(() => normalizeMcpServers([{ name: "a", command: "x" }, { name: "a", command: "y" }], { strict: true }), /used twice/);
    assert.throws(() => normalizeMcpServers("browser", { strict: true }), /array or a/);
  });

  it("an http/sse entry with no url, or a command that is not text, is not a server", () => {
    // Before: { type: "http" } became { url: "undefined" } and was handed to the provider.
    const broken = {
      noUrl: { type: "http" },
      emptyUrl: { type: "sse", url: "  " },
      numCommand: { command: 42 },
      blankCommand: { command: "   " }
    };
    assert.deepEqual(normalizeMcpServers(broken), []);
    for (const [name, cfg] of Object.entries(broken)) {
      assert.throws(
        () => normalizeMcpServers({ [name]: cfg }, { strict: true }),
        new RegExp(`"${name}" has no command, url or in-process instance`),
        name
      );
    }
    // Surrounding spaces are not part of a url or command.
    assert.deepEqual(normalizeMcpServers({ r: { url: " http://x/mcp " }, s: { command: " node " } }), [
      { name: "r", type: "http", url: "http://x/mcp", headers: {} },
      { name: "s", type: "stdio", command: "node", args: [], env: [] }
    ]);
  });

  it("an explicit type decides the transport: a 'stdio' entry is never turned into http by a stray url", () => {
    // The Claude SDK's McpServerConfig (sdk.d.ts) is stdio (type optional) | sse | http | sdk.
    assert.deepEqual(normalizeMcpServers({ a: { type: "stdio", command: "node", url: "http://stray" } }), [
      { name: "a", type: "stdio", command: "node", args: [], env: [] }
    ]);
    assert.deepEqual(normalizeMcpServers({ a: { type: "http", url: "http://x/mcp", command: "stray" } }), [
      { name: "a", type: "http", url: "http://x/mcp", headers: {} }
    ]);
    // An explicit type with the other transport's field only is not that transport.
    assert.deepEqual(normalizeMcpServers({ a: { type: "stdio", url: "http://x" }, b: { type: "sse", command: "node" } }), []);
    assert.throws(() => normalizeMcpServers({ a: { type: "stdio", url: "http://x" } }, { strict: true }), /"a" has no command/);
  });

  it("strict: an unknown transport type is refused, never guessed to be http", () => {
    for (const type of ["ws", "websocket", "HTTP", "streamable-http", 7]) {
      assert.deepEqual(normalizeMcpServers({ a: { type, url: "ws://x", command: "node" } }), [], String(type));
      assert.throws(
        () => normalizeMcpServers({ a: { type, url: "ws://x" } }, { strict: true }),
        /"a" has an unknown type .*"stdio", "http", "sse"/,
        String(type)
      );
    }
  });

  it("an in-process instance must be an MCP server (it has connect()); anything else is not a server", () => {
    for (const cfg of [{ instance: {} }, { type: "sdk", instance: { name: "x" } }, { instance: "server" }, { type: "sdk", name: "g", instance: { type: "sdk", instance: {} } }]) {
      assert.deepEqual(normalizeMcpServers({ g: cfg }), [], JSON.stringify(cfg));
      assert.throws(() => normalizeMcpServers({ g: cfg }, { strict: true }), /"g" has no command, url or in-process instance/, JSON.stringify(cfg));
    }
  });

  it("strict: a server name must be unambiguous inside a tool name like mcp__<server>__<tool>", () => {
    // Providers report an MCP tool as "mcp__<server>__<tool>" and the permission
    // rule matches <server> against the names given to the run. A name with a
    // space, a dot or "__" in it would be rewritten or split differently by the
    // provider, and the rule could no longer tell whose tool it is.
    for (const name of ["my server", "a.b", "a__b", "_lead__", "ünïcode", "x".repeat(65), "a/b"]) {
      assert.throws(
        () => normalizeMcpServers({ [name]: { command: "node" } }, { strict: true }),
        /letters, digits, "-" and single "_"/,
        name
      );
    }
    for (const name of ["browser", "job_hound", "Playwright-2", "a_b_c", "x".repeat(64)]) {
      assert.equal(normalizeMcpServers({ [name]: { command: "node" } }, { strict: true })[0].name, name);
    }
    // Not strict: left as the caller wrote it (a driver normalizing a second time must not lose servers).
    assert.equal(normalizeMcpServers({ "my server": { command: "node" } })[0].name, "my server");
  });

  // The shape createSdkMcpServer() returns: { type: "sdk", name, instance: McpServer }.
  // The SDK treats a server as in-process only when it sees exactly that
  // (sdk.mjs: `c.type === "sdk" && "instance" in c`), keyed by the map key.
  const fakeSdkServer = () => ({ type: "sdk", name: "gate-internal-name", instance: { connect() {}, server: {} } });

  function assertSdkEntry(entry, { name, original, raw }) {
    assert.equal(entry.name, name);
    assert.equal(entry.type, "sdk");
    assert.equal(entry.instance, raw, "instance is the raw McpServer");
    assert.equal(entry.server.type, "sdk");
    assert.ok("instance" in entry.server && entry.server.instance === raw, "server is what the SDK accepts");
    if (original) assert.equal(entry.server, original, "the caller's own object, by reference");
  }

  it("an in-process SDK server survives untouched under its map key", () => {
    const server = fakeSdkServer();
    const snapshot = { ...server };
    const [entry] = normalizeMcpServers({ gate: server });
    assertSdkEntry(entry, { name: "gate", original: server, raw: server.instance });
    assert.deepEqual(server, snapshot, "the caller's object is not modified");
    assert.equal(server.name, "gate-internal-name");
  });

  it("the array, wrapper and bare-instance forms all end up in the SDK's shape", () => {
    const server = fakeSdkServer();
    assertSdkEntry(normalizeMcpServers([server])[0], { name: "gate-internal-name", original: server, raw: server.instance });
    assertSdkEntry(normalizeMcpServers([{ name: "gate", instance: server }])[0], { name: "gate", original: server, raw: server.instance });
    assertSdkEntry(normalizeMcpServers({ gate: { instance: server } })[0], { name: "gate", original: server, raw: server.instance });
    assertSdkEntry(normalizeMcpServers({ gate: { type: "sdk", instance: server } })[0], { name: "gate", original: server, raw: server.instance });

    const rawOnly = [{ name: "gate", type: "sdk", instance: server.instance }];
    assertSdkEntry(normalizeMcpServers(rawOnly)[0], { name: "gate", original: rawOnly[0], raw: server.instance });
    const untyped = normalizeMcpServers([{ name: "gate", instance: server.instance }])[0];
    assertSdkEntry(untyped, { name: "gate", raw: server.instance });
    assert.deepEqual(untyped.server, { type: "sdk", name: "gate", instance: server.instance });
    assertSdkEntry(normalizeMcpServers({ gate: server.instance })[0], { name: "gate", raw: server.instance });
  });

  it("with the REAL createSdkMcpServer, map form reaches the driver as { type: 'sdk', instance } under the caller's key", async (t) => {
    let sdk;
    try { sdk = await import("@anthropic-ai/claude-agent-sdk"); } catch { /* optional dependency */ }
    if (!sdk?.createSdkMcpServer) return t.skip("@anthropic-ai/claude-agent-sdk is not installed");

    const server = sdk.createSdkMcpServer({ name: "gate-internal-name", version: "1.0.0", tools: [] });
    assert.equal(server.type, "sdk");
    assert.ok(server.instance, "the real SDK object has the shape this test's fake copies");

    const [entry] = normalizeMcpServers({ gate: server });
    assertSdkEntry(entry, { name: "gate", original: server, raw: server.instance });

    // And all the way through runAgent to what a driver receives.
    let got = null;
    const driver = {
      id: "rec", displayName: "Rec",
      inspect: () => ({ installed: true }),
      create: () => ({
        listModels: async () => ({ authenticated: true, models: [] }),
        runAgent: async opts => { got = opts; return { text: "" }; }
      })
    };
    const runtime = new AgentRuntime({ registry: new ProviderRegistry({ drivers: [driver] }), defaultSelection: { provider: "rec" } });
    await runtime.runAgent({ prompt: "go", mcpServers: { gate: server } });
    assert.deepEqual(got.mcpServerNames, ["gate"]);
    const value = got.mcpServers[0].server;
    assert.equal(got.mcpServers[0].name, "gate");
    assert.ok(value.type === "sdk" && value.instance, "passes the SDK's own in-process test");
    assert.equal(value, server);
  });
});
