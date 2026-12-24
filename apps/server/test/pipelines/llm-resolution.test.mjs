// pipelines/llm.mjs — which provider/model a stage resolves to, and what is
// handed to the runtime. The runtime here is a fake that records its calls;
// no model is asked anything.
//
// Run: node --test "apps/server/test/pipelines/llm-*.test.mjs"
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { RuntimeError } from "@job-hound/agent-runtime";
import { createLlm, STAGES } from "../../src/pipelines/llm.mjs";

// A store that holds settings in a plain object the test can edit between calls.
function fakeStore(settings = {}) {
  const reads = [];
  return {
    settings, reads,
    getSetting(key, fallback = null) { reads.push(key); return settings[key] ?? fallback; }
  };
}

function fakeRuntime({ providerIds, structuredResult, fail } = {}) {
  const calls = [];
  const runtime = {
    calls,
    async structured(opts) {
      calls.push({ fn: "structured", opts });
      if (fail) throw fail;
      return structuredResult || { data: { ok: true }, rawText: "{}", provider: "prov-a", model: "model-x", effort: "medium", costUsd: 0.5, usage: null, attempts: 1 };
    },
    async runAgent(opts) {
      calls.push({ fn: "runAgent", opts });
      return { text: "done", costUsd: 1.5 };
    }
  };
  if (providerIds) runtime.registry = { listDriverIds: () => providerIds };
  return runtime;
}

const A = { provider: "prov-a", model: "model-a", effort: "low" };
const B = { provider: "prov-b", model: "model-b", effort: "high" };
const C = { provider: "prov-c", model: "model-c", effort: "" };
const NONE = { provider: "", model: "", effort: "" };

describe("selectionFor: the order of the choices", () => {
  test("the task's own choice beats the stage setting, which beats the primary", async () => {
    const store = fakeStore({ models: { primary: A, stages: { tailor: B } } });
    const llm = createLlm({ runtime: fakeRuntime(), store });
    assert.deepEqual(await llm.selectionFor("tailor", C), C);
    assert.deepEqual(await llm.selectionFor("tailor"), B);
    assert.deepEqual(await llm.selectionFor("score"), A);
  });

  test("a stage set to null falls back to the primary", async () => {
    const store = fakeStore({ models: { primary: A, stages: { discover: null, score: null, tailor: null, apply: null } } });
    const llm = createLlm({ runtime: fakeRuntime(), store });
    for (const stage of STAGES) assert.deepEqual(await llm.selectionFor(stage), A);
  });

  test("nothing chosen anywhere → an empty selection, so the runtime picks", async () => {
    for (const models of [undefined, null, {}, { primary: null, stages: {} }, "nonsense", [A], { primary: 7, stages: [] }]) {
      const llm = createLlm({ runtime: fakeRuntime(), store: fakeStore({ models }) });
      assert.deepEqual(await llm.selectionFor("discover"), NONE, JSON.stringify(models));
    }
  });

  test("an override that names nothing is not a choice", async () => {
    const llm = createLlm({ runtime: fakeRuntime(), store: fakeStore({ models: { primary: A, stages: {} } }) });
    for (const override of [undefined, null, "", "   ", {}, { effort: "high" }, 42, true, ["prov-b:model-b"]]) {
      assert.deepEqual(await llm.selectionFor("score", override), A, JSON.stringify(override));
    }
  });

  test("an effort with no model is ignored at every level, not mixed into the next one", async () => {
    const store = fakeStore({ models: { primary: A, stages: { tailor: { effort: "high" } } } });
    const llm = createLlm({ runtime: fakeRuntime(), store });
    assert.deepEqual(await llm.selectionFor("tailor"), A);
  });

  test("the setting is read again on every call, so a change applies to the next step", async () => {
    const store = fakeStore({ models: { primary: A, stages: {} } });
    const llm = createLlm({ runtime: fakeRuntime(), store });
    assert.deepEqual(await llm.selectionFor("apply"), A);
    store.settings.models = { primary: A, stages: { apply: B } };
    assert.deepEqual(await llm.selectionFor("apply"), B);
    store.settings.models = { primary: C, stages: {} };
    assert.deepEqual(await llm.selectionFor("apply"), C);
    delete store.settings.models;
    assert.deepEqual(await llm.selectionFor("apply"), NONE);
  });

  test("the result is a copy: changing it does not change what is stored", async () => {
    const store = fakeStore({ models: { primary: { ...A }, stages: {} } });
    const llm = createLlm({ runtime: fakeRuntime(), store });
    const sel = await llm.selectionFor("score");
    sel.model = "changed";
    assert.deepEqual(await llm.selectionFor("score"), A);
  });
});

describe("selectionFor: the text form", () => {
  test("\"provider:model\" is split when the runtime knows that provider", async () => {
    const llm = createLlm({ runtime: fakeRuntime({ providerIds: ["prov-a", "prov-b"] }), store: fakeStore() });
    assert.deepEqual(await llm.selectionFor("tailor", "prov-b:model-b"), { provider: "prov-b", model: "model-b", effort: "" });
  });

  test("a model id with a colon of its own stays a model id", async () => {
    const llm = createLlm({ runtime: fakeRuntime({ providerIds: ["prov-a", "prov-b"] }), store: fakeStore() });
    assert.deepEqual(await llm.selectionFor("tailor", "family.model-v2:1"), { provider: "", model: "family.model-v2:1", effort: "" });
    assert.deepEqual(await llm.selectionFor("tailor", "model-b"), { provider: "", model: "model-b", effort: "" });
  });

  test("a stage may be stored as text too", async () => {
    const store = fakeStore({ models: { primary: "prov-a:model-a", stages: { score: "prov-b:model-b" } } });
    const llm = createLlm({ runtime: fakeRuntime({ providerIds: ["prov-a", "prov-b"] }), store });
    assert.deepEqual(await llm.selectionFor("score"), { provider: "prov-b", model: "model-b", effort: "" });
    assert.deepEqual(await llm.selectionFor("discover"), { provider: "prov-a", model: "model-a", effort: "" });
  });
});

describe("an unknown stage is a mistake in the calling code", () => {
  const llm = createLlm({ runtime: fakeRuntime(), store: fakeStore({ models: { primary: A, stages: {} } }) });
  for (const stage of ["rank", "Tailor", "", undefined, null, "constructor", "__proto__", 3]) {
    test(`selectionFor(${JSON.stringify(stage) ?? "undefined"}) rejects`, async () => {
      await assert.rejects(() => llm.selectionFor(stage), err => err instanceof TypeError && /unknown stage/.test(err.message) && /discover, score, tailor, apply/.test(err.message));
    });
  }

  test("structured() without a stage never reaches the runtime", async () => {
    const runtime = fakeRuntime();
    const strict = createLlm({ runtime, store: fakeStore() });
    await assert.rejects(() => strict.structured({ system: "s", prompt: "p", schema: { type: "object" } }), /unknown stage/);
    await assert.rejects(() => strict.structured({ stage: "search", prompt: "p", schema: { type: "object" } }), /unknown stage/);
    await assert.rejects(() => strict.runAgent({ stage: "browser", prompt: "p" }), /unknown stage/);
    assert.equal(runtime.calls.length, 0);
  });
});

describe("structured()", () => {
  const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false };

  test("returns { data, costUsd, provider, model } and nothing else", async () => {
    const llm = createLlm({ runtime: fakeRuntime(), store: fakeStore() });
    const r = await llm.structured({ stage: "score", system: "s", prompt: "p", schema });
    assert.deepEqual(r, { data: { ok: true }, costUsd: 0.5, provider: "prov-a", model: "model-x" });
  });

  test("hands the runtime the resolved selection, the prompt, the schema and the signal", async () => {
    const runtime = fakeRuntime();
    const llm = createLlm({ runtime, store: fakeStore({ models: { primary: A, stages: { score: B } } }) });
    const ac = new AbortController();
    await llm.structured({ stage: "score", system: "SYS", prompt: "PROMPT", schema, signal: ac.signal });
    assert.equal(runtime.calls.length, 1);
    const { opts } = runtime.calls[0];
    assert.deepEqual(opts.selection, B);
    assert.equal(opts.system, "SYS");
    assert.equal(opts.prompt, "PROMPT");
    assert.equal(opts.schema, schema);
    assert.equal(opts.signal, ac.signal);
    assert.equal(opts.webSearch, false);
    // No limit of our own: the runtime's default applies.
    assert.equal("timeoutMs" in opts, false);
    // Only what structured() is documented to pass. Nothing that could turn a tool on.
    assert.deepEqual(Object.keys(opts).sort(), ["prompt", "schema", "selection", "signal", "system", "webSearch"]);
  });

  test("the task's override is what the runtime is asked for", async () => {
    const runtime = fakeRuntime();
    const llm = createLlm({ runtime, store: fakeStore({ models: { primary: A, stages: { tailor: B } } }) });
    await llm.structured({ stage: "tailor", prompt: "p", schema, override: C });
    assert.deepEqual(runtime.calls[0].opts.selection, C);
  });

  test("nothing chosen → an empty selection reaches the runtime, which then picks", async () => {
    const runtime = fakeRuntime();
    const llm = createLlm({ runtime, store: fakeStore() });
    await llm.structured({ stage: "discover", prompt: "p", schema });
    assert.deepEqual(runtime.calls[0].opts.selection, NONE);
  });

  test("web search is on only for exactly true", async () => {
    const runtime = fakeRuntime();
    const llm = createLlm({ runtime, store: fakeStore() });
    await llm.structured({ stage: "discover", prompt: "p", schema, webSearch: true });
    for (const loose of ["true", 1, "yes", {}, ["WebSearch"]]) await llm.structured({ stage: "discover", prompt: "p", schema, webSearch: loose });
    assert.deepEqual(runtime.calls.map(c => c.opts.webSearch), [true, false, false, false, false, false]);
  });

  test("a time limit is passed on when given, 0 included", async () => {
    const runtime = fakeRuntime();
    const llm = createLlm({ runtime, store: fakeStore() });
    await llm.structured({ stage: "score", prompt: "p", schema, timeoutMs: 90000 });
    await llm.structured({ stage: "score", prompt: "p", schema, timeoutMs: 0 });
    assert.deepEqual(runtime.calls.map(c => c.opts.timeoutMs), [90000, 0]);
  });

  test("tool options a caller tries to slip in are not passed on", async () => {
    const runtime = fakeRuntime();
    const llm = createLlm({ runtime, store: fakeStore() });
    await llm.structured({ stage: "score", prompt: "p", schema, tools: ["Bash"], mcpServers: [{ name: "x", command: "x" }], permissionPolicy: "allow-all", allowBuiltinTools: ["Bash"] });
    const { opts } = runtime.calls[0];
    for (const key of ["tools", "mcpServers", "permissionPolicy", "allowBuiltinTools"]) assert.equal(key in opts, false, key);
  });

  test("a provider that reports no cost counts as 0, never NaN", async () => {
    for (const costUsd of [undefined, null, "n/a", NaN]) {
      const runtime = fakeRuntime({ structuredResult: { data: { ok: true }, provider: "prov-a", model: "model-x", costUsd } });
      const r = await createLlm({ runtime, store: fakeStore() }).structured({ stage: "score", prompt: "p", schema });
      assert.equal(r.costUsd, 0);
    }
  });

  test("a RuntimeError comes through unchanged — same object, same message, same kind", async () => {
    const fail = new RuntimeError("Your plan's usage limit was reached — try again after it resets.", { kind: "rate_limit", provider: "prov-a" });
    const llm = createLlm({ runtime: fakeRuntime({ fail }), store: fakeStore() });
    await assert.rejects(() => llm.structured({ stage: "tailor", prompt: "p", schema }), err => err === fail && err.kind === "rate_limit");
  });
});

describe("runAgent()", () => {
  test("resolves the stage and passes everything else through as given", async () => {
    const runtime = fakeRuntime();
    const llm = createLlm({ runtime, store: fakeStore({ models: { primary: A, stages: { apply: B } } }) });
    const ac = new AbortController();
    const onEvent = () => {};
    const mcpServers = [{ name: "browser", command: "node", args: ["gate.mjs"] }];
    const out = await llm.runAgent({
      stage: "apply", system: "SYS", prompt: "GO", mcpServers, cwd: "C:/work", signal: ac.signal, onEvent, maxTurns: 120,
      allowBuiltinTools: [], permissionPolicy: "allow-mcp"
    });
    assert.deepEqual(out, { text: "done", costUsd: 1.5 });
    const { fn, opts } = runtime.calls[0];
    assert.equal(fn, "runAgent");
    assert.deepEqual(opts.selection, B);
    assert.equal(opts.mcpServers, mcpServers);
    assert.equal(opts.signal, ac.signal);
    assert.equal(opts.onEvent, onEvent);
    assert.equal(opts.maxTurns, 120);
    assert.equal(opts.cwd, "C:/work");
    assert.deepEqual(opts.allowBuiltinTools, []);
    assert.equal(opts.permissionPolicy, "allow-mcp");
    assert.equal("stage" in opts, false);
    assert.equal("override" in opts, false);
  });

  test("the browser agent's stage is \"apply\" when none is named; an override still wins", async () => {
    const runtime = fakeRuntime();
    const llm = createLlm({ runtime, store: fakeStore({ models: { primary: A, stages: { apply: B } } }) });
    await llm.runAgent({ prompt: "GO" });
    await llm.runAgent({ prompt: "GO", override: C });
    assert.deepEqual(runtime.calls.map(c => c.opts.selection), [B, C]);
  });
});

describe("describe()", () => {
  test("resolves every stage from the settings, synchronously, without touching the runtime", () => {
    const runtime = fakeRuntime();
    const llm = createLlm({ runtime, store: fakeStore({ models: { primary: A, stages: { tailor: B, apply: null } } }) });
    const d = llm.describe();
    assert.deepEqual(d, { primary: A, stages: { discover: A, score: A, tailor: B, apply: A } });
    assert.equal(runtime.calls.length, 0);
  });

  test("nothing chosen → null everywhere (the runtime will pick)", () => {
    const d = createLlm({ runtime: fakeRuntime(), store: fakeStore() }).describe();
    assert.deepEqual(d, { primary: null, stages: { discover: null, score: null, tailor: null, apply: null } });
    // Plain data: /api/health sends it as JSON.
    assert.deepEqual(JSON.parse(JSON.stringify(d)), d);
  });

  test("follows the setting as it changes", () => {
    const store = fakeStore({ models: { primary: A, stages: {} } });
    const llm = createLlm({ runtime: fakeRuntime(), store });
    assert.deepEqual(llm.describe().stages.score, A);
    store.settings.models = { primary: A, stages: { score: C } };
    assert.deepEqual(llm.describe().stages.score, C);
  });
});

describe("createLlm", () => {
  test("refuses to be built without a runtime or a store", () => {
    assert.throws(() => createLlm({ store: fakeStore() }), TypeError);
    assert.throws(() => createLlm({ runtime: fakeRuntime() }), TypeError);
    assert.throws(() => createLlm(), TypeError);
    assert.throws(() => createLlm({ runtime: "a runtime", store: fakeStore() }), TypeError);
  });

  test("a runtime that can only list providers still describes the settings; a model call then says what is missing", async () => {
    const catalogOnly = { registry: { listDriverIds: () => ["prov-a"] }, async catalog() { return { providers: [] }; } };
    const llm = createLlm({ runtime: catalogOnly, store: fakeStore({ models: { primary: "prov-a:model-a", stages: {} } }) });
    assert.deepEqual(llm.describe().stages.score, { provider: "prov-a", model: "model-a", effort: "" });
    assert.deepEqual(await llm.selectionFor("score"), { provider: "prov-a", model: "model-a", effort: "" });
    await assert.rejects(() => llm.structured({ stage: "score", prompt: "p", schema: { type: "object" } }), err => err instanceof TypeError && /no structured\(\) method/.test(err.message));
    await assert.rejects(() => llm.runAgent({ prompt: "p" }), err => err instanceof TypeError && /no runAgent\(\) method/.test(err.message));
    // A stage mistake is still reported first, before the runtime is looked at.
    await assert.rejects(() => llm.structured({ stage: "rank", prompt: "p", schema: { type: "object" } }), /unknown stage/);
  });

  test("the runtime's methods are called on the runtime itself (a class instance keeps its `this`)", async () => {
    class Runtime {
      constructor() { this.seen = []; }
      async structured(opts) { this.seen.push(opts.selection); return { data: {}, costUsd: 0, provider: "p", model: "m" }; }
      async runAgent(opts) { this.seen.push(opts.selection); return { text: "ok" }; }
    }
    const runtime = new Runtime();
    const llm = createLlm({ runtime, store: fakeStore() });
    await llm.structured({ stage: "score", prompt: "p", schema: { type: "object" } });
    await llm.runAgent({ prompt: "p" });
    assert.equal(runtime.seen.length, 2);
  });

  test("the stages are the four the settings screen offers", () => {
    assert.deepEqual([...STAGES], ["discover", "score", "tailor", "apply"]);
  });
});
