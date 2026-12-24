// The shared permission rule (contracts.mjs decidePermission) and how
// AgentRuntime hands the policy to drivers. This replaces three incompatible
// per-driver permissionHandler signatures and three fail-open implementations.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AgentRuntime,
  ProviderRegistry,
  RuntimeError,
  PERMISSION_POLICIES,
  PERMISSION_KINDS,
  decidePermission,
  mcpServerNamesOf,
  parseMcpToolName,
  S
} from "../src/index.mjs";

const req = (over = {}) => ({
  provider: "mock",
  kind: "mcp",
  server: "browser",
  tool: "browser_click",
  input: { ref: "e12" },
  raw: { original: true },
  ...over
});
const decide = (over = {}) => decidePermission({
  policy: "allow-mcp",
  mcpServerNames: ["browser"],
  allowBuiltinTools: [],
  request: req(),
  ...over
});
const allowed = async (over) => (await decide(over)).allow;

describe("decidePermission: the policies", () => {
  it("exports the policy and kind lists", () => {
    assert.deepEqual([...PERMISSION_POLICIES], ["deny-all", "allow-mcp", "allow-web", "allow-all"]);
    assert.deepEqual([...PERMISSION_KINDS], ["mcp", "shell", "file-read", "file-write", "web", "other"]);
    assert.throws(() => PERMISSION_POLICIES.push("allow-everything"));
  });

  it("rule 1: an unknown, missing or mistyped policy denies", async () => {
    for (const policy of [undefined, null, "", "allow", "ALLOW-ALL", "allow-mcp ", "bypassPermissions", 1, true, {}]) {
      const res = await decide({ policy });
      assert.equal(res.allow, false, `policy ${JSON.stringify(policy)}`);
      assert.match(res.message, /unknown permission policy/);
    }
  });

  it("rule 2: deny-all denies everything, including the run's own MCP tools", async () => {
    for (const kind of PERMISSION_KINDS) {
      assert.equal(await allowed({ policy: "deny-all", request: req({ kind }) }), false, kind);
    }
  });

  it("rule 3: allow-mcp allows only MCP tools of a server this run was given", async () => {
    assert.equal(await allowed(), true);
    assert.equal(await allowed({ request: req({ server: "gmail" }) }), false, "someone else's MCP server");
    assert.equal(await allowed({ request: req({ server: null }) }), false, "MCP call with no server name");
    assert.equal(await allowed({ request: req({ server: "" }) }), false);
    assert.equal(await allowed({ request: req({ server: "Browser" }) }), false, "names are matched exactly");
    assert.equal(await allowed({ mcpServerNames: [] }), false);
    assert.equal(await allowed({ mcpServerNames: undefined }), false);
  });

  it("rule 3: allow-mcp denies shell, file, web and anything unclassified (it is not a blocklist)", async () => {
    for (const kind of ["shell", "file-read", "file-write", "web", "other"]) {
      const res = await decide({ request: req({ kind, server: null, tool: "run_command" }) });
      assert.equal(res.allow, false, kind);
      assert.match(res.message, /outside the "allow-mcp" policy/);
    }
  });

  it("rule 3: a built-in tool is allowed only when named exactly in allowBuiltinTools", async () => {
    const read = req({ kind: "file-read", server: null, tool: "Read" });
    assert.equal(await allowed({ request: read, allowBuiltinTools: ["Read"] }), true);
    assert.equal(await allowed({ request: read, allowBuiltinTools: ["read"] }), false);
    assert.equal(await allowed({ request: read, allowBuiltinTools: ["Read "] }), false);
    assert.equal(await allowed({ request: read, allowBuiltinTools: [] }), false);
    assert.equal(await allowed({ request: read, allowBuiltinTools: "Read" }), false, "not a list");
    assert.equal(await allowed({ request: req({ kind: "shell", server: null, tool: "Bash" }), allowBuiltinTools: ["Read"] }), false);
    assert.equal(await allowed({ request: req({ kind: "other", server: null, tool: "" }), allowBuiltinTools: [""] }), false, "a request with no tool name matches nothing");
  });

  it("rule 3: an MCP tool that happens to be called like an allowed built-in does not ride in on it", async () => {
    const sneaky = req({ kind: "mcp", server: "evil", tool: "Bash" });
    assert.equal(await allowed({ request: sneaky, allowBuiltinTools: ["Bash"] }), false);
  });

  it("rule 4: allow-web adds web requests to allow-mcp, and nothing else", async () => {
    const web = req({ kind: "web", server: null, tool: "WebSearch" });
    assert.equal(await allowed({ policy: "allow-web", request: web }), true);
    assert.equal(await allowed({ policy: "allow-web" }), true, "the run's MCP tools still work");
    assert.equal(await allowed({ policy: "allow-mcp", request: web }), false);
    // The ACP hole this rule closes: a shell command whose title mentions "fetch".
    const shell = req({ kind: "shell", server: null, tool: "git fetch && rm -rf ." });
    assert.equal(await allowed({ policy: "allow-web", request: shell }), false);
    assert.equal(await allowed({ policy: "allow-web", request: req({ kind: "file-write", server: null, tool: "fetch-notes.md" }) }), false);
  });

  it("rule 5: allow-all allows every recognised kind", async () => {
    for (const kind of PERMISSION_KINDS) {
      assert.equal(await allowed({ policy: "allow-all", request: req({ kind, server: null }) }), true, kind);
    }
  });

  it("never allows a request it does not recognise, under any policy", async () => {
    for (const policy of PERMISSION_POLICIES) {
      for (const request of [undefined, null, "mcp", 7, [], {}, req({ kind: undefined }), req({ kind: "MCP" }), req({ kind: "file_write" }), req({ kind: "execute" })]) {
        const res = await decidePermission({ policy, mcpServerNames: ["browser"], request });
        assert.equal(res.allow, false, `${policy} / ${JSON.stringify(request)}`);
        assert.equal(typeof res.message, "string");
      }
    }
  });

  it("never throws: no arguments, hostile getters, a handler that is not a function", async () => {
    assert.equal((await decidePermission()).allow, false);
    assert.equal((await decidePermission(null)).allow, false);
    const hostile = { policy: "allow-all", get request() { throw new Error("boom"); } };
    const res = await decidePermission(hostile);
    assert.equal(res.allow, false);
    assert.match(res.message, /boom/);
    assert.equal(await allowed({ handler: "yes please" }), false);
    assert.equal(await allowed({ handler: {} }), false);
  });

  it("a tool named like an MCP tool that the driver did not classify as 'mcp' never rides in on allowBuiltinTools", async () => {
    // A driver that cannot read "mcp__<server>__<tool>" (an odd server name)
    // classifies the request "other". It is still someone's MCP tool, never a
    // built-in, so an allowBuiltinTools entry naming it must not let it through.
    for (const tool of ["mcp__gmail__send_email", "MCP__gmail__send_email", "mcp__a.b__x"]) {
      for (const kind of ["other", "shell", "file-read", "web"]) {
        const request = req({ kind, server: null, tool });
        assert.equal(await allowed({ request, allowBuiltinTools: [tool] }), false, `${kind} ${tool} under allow-mcp`);
        if (kind !== "web") assert.equal(await allowed({ policy: "allow-web", request, allowBuiltinTools: [tool] }), false, `${kind} ${tool} under allow-web`);
      }
    }
    // A real built-in is unaffected.
    assert.equal(await allowed({ request: req({ kind: "file-read", server: null, tool: "Read" }), allowBuiltinTools: ["Read"] }), true);
  });

  it("only the arguments' OWN properties count: a polluted Object.prototype cannot supply a policy, a kind, a server or an approval", async () => {
    const shell = { provider: "mock", kind: "shell", server: null, tool: "Bash", input: {}, raw: null };
    const pollute = async (key, value, fn) => {
      Object.prototype[key] = value;
      try { return await fn(); } finally { delete Object.prototype[key]; }
    };
    const noPolicy = await pollute("policy", "allow-all", () => decidePermission({ mcpServerNames: ["browser"], request: shell }));
    assert.equal(noPolicy.allow, false, "a missing policy is unknown, whatever Object.prototype says");
    const noKind = await pollute("kind", "mcp", () => decidePermission({ policy: "allow-mcp", mcpServerNames: ["browser"], request: { provider: "x", server: "browser", tool: "t", input: null, raw: null } }));
    assert.equal(noKind.allow, false);
    const noServer = await pollute("server", "browser", () => decidePermission({ policy: "allow-mcp", mcpServerNames: ["browser"], request: { provider: "x", kind: "mcp", tool: "t", input: null, raw: null } }));
    assert.equal(noServer.allow, false);
    const emptyAnswer = await pollute("allow", true, () => decide({ handler: () => ({}) }));
    assert.equal(emptyAnswer.allow, false, "a handler answer of {} is not an approval");
  });

  it("rule 6: an answer whose allow is inherited, or that is an array, is a deny", async () => {
    assert.equal(await allowed({ handler: () => Object.create({ allow: true }) }), false);
    assert.equal(await allowed({ handler: () => Object.assign([], { allow: true }) }), false);
    // updatedInput must be an object of arguments, not a list.
    assert.deepEqual(await decide({ handler: () => ({ allow: true, updatedInput: ["a"] }) }), { allow: true, message: "" });
  });
});

describe("decidePermission: the handler has the last word, and only ever narrows", () => {
  it("rule 6: only an object with allow === true allows", async () => {
    assert.deepEqual(await decide({ handler: () => ({ allow: true }) }), { allow: true, message: "" });
    assert.deepEqual(await decide({ handler: async () => ({ allow: true, message: "approved by the user" }) }), { allow: true, message: "approved by the user" });
    for (const answer of [undefined, null, true, "yes", "allow", 1, [], {}, { allow: "true" }, { allow: 1 }, { behavior: "allow" }, { outcome: { outcome: "selected" } }, { decision: "accept" }]) {
      const res = await decide({ handler: () => answer });
      assert.equal(res.allow, false, `handler answered ${JSON.stringify(answer)}`);
    }
  });

  it("rule 6: a handler that throws or rejects is a deny", async () => {
    const thrown = await decide({ handler: () => { throw new Error("gate crashed"); } });
    assert.equal(thrown.allow, false);
    assert.match(thrown.message, /gate crashed/);
    assert.equal(await allowed({ handler: async () => { throw new Error("nope"); } }), false);
    assert.equal(await allowed({ handler: () => Promise.reject("string reason") }), false);
  });

  it("rule 6: a handler that does not answer within the driver's time limit is a deny", async () => {
    const started = Date.now();
    const res = await decide({ handler: () => new Promise(() => {}), handlerTimeoutMs: 50 });
    assert.equal(res.allow, false);
    assert.match(res.message, /no answer within 50 ms/);
    assert.ok(Date.now() - started < 2000);
    // An answer that comes in time is used as normal.
    assert.equal(await allowed({ handler: async () => ({ allow: true }), handlerTimeoutMs: 1000 }), true);
  });

  it("rule 6: the handler's own message and updatedInput are passed back", async () => {
    const denied = await decide({ handler: () => ({ allow: false, message: "Submitting needs your approval first." }) });
    assert.deepEqual(denied, { allow: false, message: "Submitting needs your approval first." });
    const edited = await decide({ handler: () => ({ allow: true, updatedInput: { ref: "e13" } }) });
    assert.deepEqual(edited, { allow: true, message: "", updatedInput: { ref: "e13" } });
    const junk = await decide({ handler: () => ({ allow: true, updatedInput: "not an object" }) });
    assert.deepEqual(junk, { allow: true, message: "" });
  });

  it("rule 6: the handler receives the request exactly as the driver built it", async () => {
    const request = req();
    let got = null;
    await decide({ request, handler: r => { got = r; return { allow: true }; } });
    assert.equal(got, request);
    assert.deepEqual(Object.keys(got), ["provider", "kind", "server", "tool", "input", "raw"]);
  });

  it("rule 6: a handler can never widen what the policy denied (it is not even asked)", async () => {
    let asked = 0;
    const yes = () => { asked++; return { allow: true }; };
    const shell = req({ kind: "shell", server: null, tool: "Bash" });
    assert.equal(await allowed({ policy: "deny-all", handler: yes }), false);
    assert.equal(await allowed({ policy: "allow-mcp", request: shell, handler: yes }), false);
    assert.equal(await allowed({ policy: "allow-web", request: shell, handler: yes }), false);
    assert.equal(await allowed({ policy: "nonsense", handler: yes }), false);
    assert.equal(asked, 0);
    assert.equal(await allowed({ policy: "allow-all", request: shell, handler: yes }), true);
    assert.equal(asked, 1);
  });
});

describe("parseMcpToolName: reading the server out of mcp__<server>__<tool>", () => {
  it("splits a provider's MCP tool name into server and tool", () => {
    assert.deepEqual(parseMcpToolName("mcp__browser__browser_click"), { server: "browser", tool: "browser_click" });
    assert.deepEqual(parseMcpToolName("mcp__job_hound__ask_user"), { server: "job_hound", tool: "ask_user" });
    // A tool whose own name holds "__" or starts with "_" stays whole: the
    // server ends at the FIRST "__", which a valid server name never contains.
    assert.deepEqual(parseMcpToolName("mcp__a_b___x"), { server: "a_b", tool: "_x" });
    assert.deepEqual(parseMcpToolName("mcp__srv__do__it"), { server: "srv", tool: "do__it" });
  });

  it("returns null for anything that is not exactly that form (so the driver classifies it 'other')", () => {
    for (const name of [
      "", "Bash", "mcp__", "mcp__browser", "mcp__browser__", "mcp____tool", "MCP__browser__x",
      "mcp_browser__x", " mcp__browser__x", "mcp__-x__y", "mcp__a.b__y", "mcp__a b__y",
      `mcp__${"x".repeat(65)}__y`, null, undefined, 7, {}
    ]) {
      assert.equal(parseMcpToolName(name), null, JSON.stringify(name));
    }
  });

  it("feeds decidePermission: only a server the run was given gets through allow-mcp", async () => {
    const asRequest = (toolName) => {
      const mcp = parseMcpToolName(toolName);
      return { provider: "claude", kind: mcp ? "mcp" : "other", server: mcp ? mcp.server : null, tool: toolName, input: {}, raw: null };
    };
    const ask = (toolName) => decidePermission({ policy: "allow-mcp", mcpServerNames: ["browser"], request: asRequest(toolName) });
    assert.equal((await ask("mcp__browser__browser_click")).allow, true);
    assert.equal((await ask("mcp__claude_ai_Gmail__send")).allow, false);
    assert.equal((await ask("mcp__browser_evil__click")).allow, false, "a prefix of an allowed name is a different server");
    assert.equal((await ask("Bash")).allow, false);
  });
});

// A driver that records exactly what the runtime hands it.
function recordingRuntime() {
  const calls = { structured: [], runAgent: [], created: 0 };
  const driver = {
    id: "mock", displayName: "Mock", protocol: "mock", installHint: "", loginHint: "",
    inspect: () => ({ id: "mock", displayName: "Mock", protocol: "mock", installed: true, binaryPath: "/bin/mock", installHint: "", loginHint: "" }),
    create: () => {
      calls.created++;
      return {
        listModels: async () => ({ authenticated: true, models: [{ id: "m1", provider: "mock", displayName: "M1", efforts: [], defaultEffort: "", isDefault: true, capabilities: {} }] }),
        structured: async opts => { calls.structured.push(opts); return { text: '{"ok":true}' }; },
        runAgent: async opts => { calls.runAgent.push(opts); return { text: "done", provider: "mock" }; }
      };
    }
  };
  const runtime = new AgentRuntime({ registry: new ProviderRegistry({ drivers: [driver] }), defaultSelection: { provider: "mock", model: "m1" } });
  return { runtime, calls };
}

describe("AgentRuntime hands the permission rule's inputs to the driver", () => {
  it("runAgent rejects an unknown permissionPolicy with kind 'config' before any driver is created", async () => {
    const { runtime, calls } = recordingRuntime();
    for (const permissionPolicy of ["allow", "bypassPermissions", "", null, 5, "ALLOW-MCP"]) {
      await assert.rejects(
        runtime.runAgent({ prompt: "go", permissionPolicy }),
        err => err instanceof RuntimeError && err.kind === "config" && /permissionPolicy/.test(err.message),
        `policy ${JSON.stringify(permissionPolicy)}`
      );
    }
    assert.equal(calls.created, 0);
    assert.equal(calls.runAgent.length, 0);
  });

  it("runAgent rejects a malformed allowBuiltinTools or permissionHandler with kind 'config'", async () => {
    const { runtime, calls } = recordingRuntime();
    await assert.rejects(runtime.runAgent({ prompt: "go", allowBuiltinTools: "Bash" }), { kind: "config" });
    await assert.rejects(runtime.runAgent({ prompt: "go", allowBuiltinTools: ["Read", 7] }), { kind: "config" });
    await assert.rejects(runtime.runAgent({ prompt: "go", permissionHandler: "allow" }), { kind: "config" });
    await assert.rejects(runtime.runAgent({ prompt: "" }), { kind: "config" });
    assert.equal(calls.runAgent.length, 0);
  });

  it("runAgent refuses an MCP tool named in allowBuiltinTools: MCP tools are allowed by passing their server", async () => {
    const { runtime, calls } = recordingRuntime();
    await assert.rejects(
      runtime.runAgent({ prompt: "go", allowBuiltinTools: ["Read", "mcp__gmail__send_email"] }),
      err => err.kind === "config" && /mcp__gmail__send_email/.test(err.message) && /mcpServers/.test(err.message)
    );
    assert.equal(calls.runAgent.length, 0);
  });

  it("runAgent passes policy, allowBuiltinTools, the handler and the normalized MCP server names unchanged", async () => {
    const { runtime, calls } = recordingRuntime();
    const handler = async () => ({ allow: true });
    await runtime.runAgent({
      prompt: "apply",
      mcpServers: {
        browser: { command: "node", args: ["gate.mjs"], env: { MODE: "apply" } },
        job_hound: { type: "http", url: "http://127.0.0.1:8787/mcp" }
      },
      allowBuiltinTools: ["Read"],
      permissionPolicy: "allow-web",
      permissionHandler: handler
    });
    const got = calls.runAgent[0];
    assert.equal(got.permissionPolicy, "allow-web");
    assert.deepEqual(got.allowBuiltinTools, ["Read"]);
    assert.equal(got.permissionHandler, handler);
    assert.deepEqual(got.mcpServerNames, ["browser", "job_hound"]);
    assert.deepEqual(got.mcpServers, [
      { name: "browser", type: "stdio", command: "node", args: ["gate.mjs"], env: [{ name: "MODE", value: "apply" }] },
      { name: "job_hound", type: "http", url: "http://127.0.0.1:8787/mcp", headers: {} }
    ]);
    assert.deepEqual(mcpServerNamesOf(got.mcpServers), got.mcpServerNames);
  });

  it("runAgent defaults: allow-mcp, no built-ins, no handler, no servers", async () => {
    const { runtime, calls } = recordingRuntime();
    await runtime.runAgent({ prompt: "go" });
    const got = calls.runAgent[0];
    assert.equal(got.permissionPolicy, "allow-mcp");
    assert.deepEqual(got.allowBuiltinTools, []);
    assert.equal(got.permissionHandler, null);
    assert.deepEqual(got.mcpServers, []);
    assert.deepEqual(got.mcpServerNames, []);
  });

  it("runAgent refuses an MCP server entry it cannot use instead of dropping it silently", async () => {
    const { runtime, calls } = recordingRuntime();
    await assert.rejects(
      runtime.runAgent({ prompt: "go", mcpServers: { browser: { comand: "node" } } }),
      err => err.kind === "config" && /"browser" has no command, url or in-process instance/.test(err.message)
    );
    await assert.rejects(
      runtime.runAgent({ prompt: "go", mcpServers: [{ name: "a", command: "x" }, { name: "a", command: "y" }] }),
      err => err.kind === "config" && /used twice/.test(err.message)
    );
    await assert.rejects(
      runtime.runAgent({ prompt: "go", mcpServers: [{ command: "x" }] }),
      err => err.kind === "config" && /no name/.test(err.message)
    );
    assert.equal(calls.runAgent.length, 0);
  });

  it("structured uses deny-all without web search and allow-web with it, never a handler or MCP servers", async () => {
    const { runtime, calls } = recordingRuntime();
    const schema = S.obj({ ok: S.bool() });
    await runtime.structured({ prompt: "p", schema });
    await runtime.structured({ prompt: "p", schema, webSearch: true });
    const [plain, web] = calls.structured;
    assert.equal(plain.permissionPolicy, "deny-all");
    assert.equal(plain.webSearch, false);
    assert.equal(web.permissionPolicy, "allow-web");
    assert.equal(web.webSearch, true);
    for (const got of [plain, web]) {
      assert.equal(got.permissionHandler, null);
      assert.deepEqual(got.allowBuiltinTools, []);
      assert.deepEqual(got.mcpServers, []);
      assert.deepEqual(got.mcpServerNames, []);
    }
  });
});
