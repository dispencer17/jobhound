// pipelines/llm.mjs against the REAL AgentRuntime and the real settings store,
// with two made-up providers whose every answer the test controls. This is the
// check that what llm.mjs hands over is something the runtime accepts and acts
// on — the other llm test only sees a recording.
//
// Run: node --test "apps/server/test/pipelines/llm-*.test.mjs"
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";

import { AgentRuntime, ProviderRegistry, RuntimeError, S } from "@job-hound/agent-runtime";
import { openDb, closeDb } from "../../src/core/db.mjs";
import { createStore } from "../../src/core/store.mjs";
import { createLlm } from "../../src/pipelines/llm.mjs";

const model = (provider, id, over = {}) => ({
  id, provider, displayName: id, description: "", efforts: ["low", "high"], defaultEffort: "low",
  isDefault: false, capabilities: { webSearch: true, mcp: true, structuredOutput: false }, ...over
});

// A provider driver in the shape the runtime's own tests use.
function mockDriver(id) {
  const seen = [];
  const state = { seen, fail: null, answer: { ok: true } };
  const driver = {
    id, displayName: id.toUpperCase(), protocol: "mock", installHint: `install ${id}`, loginHint: `login ${id}`,
    inspect() { return { id, displayName: this.displayName, protocol: "mock", installed: true, binaryPath: `/bin/${id}`, installHint: this.installHint, loginHint: this.loginHint }; },
    create: () => ({
      listModels: async () => ({ authenticated: true, models: [model(id, `${id}-1`, { isDefault: true }), model(id, `${id}-2`)] }),
      structured: async opts => {
        seen.push({ fn: "structured", ...opts });
        if (state.fail) throw state.fail;
        return { text: JSON.stringify(state.answer), model: opts.model, costUsd: 0.125 };
      },
      runAgent: async opts => { seen.push({ fn: "runAgent", ...opts }); return { text: `ran ${opts.model}`, model: opts.model }; }
    })
  };
  return { driver, state };
}

let db;
afterEach(() => { closeDb(db); db = null; });

function build(models) {
  db = openDb(":memory:");
  const store = createStore(db, { log: () => {} });
  if (models !== undefined) store.setSetting("models", models);
  const alpha = mockDriver("alpha"), beta = mockDriver("beta");
  const runtime = new AgentRuntime({ registry: new ProviderRegistry({ drivers: [alpha.driver, beta.driver] }) });
  return { store, runtime, alpha: alpha.state, beta: beta.state, llm: createLlm({ runtime, store }) };
}

const SCHEMA = S.obj({ ok: S.bool() });
const ask = (llm, extra = {}) => llm.structured({ stage: "score", system: "s", prompt: "p", schema: SCHEMA, ...extra });

describe("llm over the real runtime", () => {
  test("nothing chosen → the first signed-in provider answers with its default model", async () => {
    const { llm, alpha, beta } = build();
    const r = await ask(llm);
    assert.deepEqual(r, { data: { ok: true }, costUsd: 0.125, provider: "alpha", model: "alpha-1" });
    assert.equal(alpha.seen.length, 1);
    assert.equal(beta.seen.length, 0);
  });

  test("the stage's setting decides the provider, the model and the effort", async () => {
    const { llm, alpha, beta } = build({ primary: { provider: "alpha", model: "alpha-2", effort: "low" }, stages: { score: { provider: "beta", model: "beta-2", effort: "high" } } });
    const r = await ask(llm);
    assert.deepEqual([r.provider, r.model], ["beta", "beta-2"]);
    assert.deepEqual([beta.seen[0].model, beta.seen[0].effort], ["beta-2", "high"]);
    // A stage with no setting of its own runs on the primary.
    await llm.structured({ stage: "tailor", prompt: "p", schema: SCHEMA });
    assert.deepEqual([alpha.seen[0].model, alpha.seen[0].effort], ["alpha-2", "low"]);
  });

  test("a change saved in Settings applies to the very next call", async () => {
    const { llm, store, alpha, beta } = build({ primary: { provider: "alpha", model: "alpha-1", effort: "" }, stages: {} });
    await ask(llm);
    store.setSetting("models", { primary: { provider: "beta", model: "beta-1", effort: "" }, stages: {} });
    await ask(llm);
    assert.deepEqual([alpha.seen.length, beta.seen.length], [1, 1]);
  });

  test("a task's own choice, written as \"provider:model\", wins over the settings", async () => {
    const { llm, beta } = build({ primary: { provider: "alpha", model: "alpha-1", effort: "" }, stages: {} });
    const r = await ask(llm, { override: "beta:beta-2" });
    assert.deepEqual([r.provider, r.model, beta.seen[0].model], ["beta", "beta-2", "beta-2"]);
  });

  test("a model the task names without a provider is found on whichever provider offers it", async () => {
    const { llm, beta } = build();
    const r = await ask(llm, { override: "beta-2" });
    assert.deepEqual([r.provider, r.model], ["beta", "beta-2"]);
    assert.equal(beta.seen.length, 1);
  });

  test("no tools unless web search is asked for, and then only the web", async () => {
    const { llm, alpha } = build();
    await ask(llm);
    await ask(llm, { webSearch: true });
    assert.deepEqual(alpha.seen.map(c => [c.webSearch, c.permissionPolicy]), [[false, "deny-all"], [true, "allow-web"]]);
    for (const call of alpha.seen) {
      assert.deepEqual(call.mcpServers, []);
      assert.deepEqual(call.allowBuiltinTools, []);
    }
  });

  test("the runtime's own errors reach the caller as they are", async () => {
    const { llm, alpha } = build();
    alpha.fail = new RuntimeError("You are not signed in. Sign in from Settings → Providers.", { kind: "auth", provider: "alpha" });
    await assert.rejects(() => ask(llm), err => err === alpha.fail);

    // A model nobody offers: the runtime says so, and nothing is sent anywhere else.
    alpha.fail = null;
    alpha.seen.length = 0;
    await assert.rejects(() => ask(llm, { override: "no-such-model" }), err => err instanceof RuntimeError && err.kind === "model");
    assert.equal(alpha.seen.length, 0);
  });

  test("a cancelled signal stops the call before any provider is asked", async () => {
    const { llm, alpha } = build();
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() => ask(llm, { signal: ac.signal }), err => err instanceof RuntimeError && err.kind === "cancelled");
    assert.equal(alpha.seen.length, 0);
  });

  test("runAgent runs on the apply stage's choice with the servers and limits it was given", async () => {
    const { llm, beta } = build({ primary: null, stages: { apply: { provider: "beta", model: "beta-1", effort: "low" } } });
    const out = await llm.runAgent({
      stage: "apply", system: "s", prompt: "go", maxTurns: 40, allowBuiltinTools: [], permissionPolicy: "allow-mcp",
      mcpServers: [{ name: "browser", command: "node", args: ["gate.mjs"], env: { A: "1" } }]
    });
    assert.equal(out.text, "ran beta-1");
    const [call] = beta.seen;
    assert.deepEqual([call.fn, call.model, call.effort, call.maxTurns, call.permissionPolicy], ["runAgent", "beta-1", "low", 40, "allow-mcp"]);
    assert.deepEqual(call.mcpServerNames, ["browser"]);
  });

  test("describe() reports the settings without waking any provider", () => {
    const { llm, alpha, beta } = build({ primary: { provider: "alpha", model: "alpha-1", effort: "" }, stages: { apply: { provider: "beta", model: "beta-2", effort: "high" } } });
    assert.deepEqual(llm.describe(), {
      primary: { provider: "alpha", model: "alpha-1", effort: "" },
      stages: {
        discover: { provider: "alpha", model: "alpha-1", effort: "" },
        score: { provider: "alpha", model: "alpha-1", effort: "" },
        tailor: { provider: "alpha", model: "alpha-1", effort: "" },
        apply: { provider: "beta", model: "beta-2", effort: "high" }
      }
    });
    assert.deepEqual([alpha.seen.length, beta.seen.length], [0, 0]);
  });
});

// usable(): asked by the search before it starts work and by the scheduler
// before it starts a search, so that "no AI provider yet" stops a search
// before it begins instead of recording an empty run (scheduler.mjs).
describe("usable(): can a stage reach a model right now?", () => {
  // A provider whose install and sign-in the test decides. Its model calls
  // are counted: usable() must never make one.
  function provider(id, { installed = true, signedIn = true, models = [`${id}-1`], error = "" } = {}) {
    const state = { calls: 0 };
    const driver = {
      id, displayName: id.toUpperCase(), protocol: "mock",
      inspect: () => ({ id, displayName: id.toUpperCase(), protocol: "mock", installed, binaryPath: installed ? `/bin/${id}` : "", ...(error ? { error } : {}) }),
      create: () => ({
        listModels: async () => ({ authenticated: signedIn, models: signedIn ? models.map((m, i) => model(id, m, { isDefault: i === 0 })) : [], ...(error ? { error } : {}) }),
        structured: async () => { state.calls++; return { text: "{}" }; },
        runAgent: async () => { state.calls++; return { text: "" }; }
      })
    };
    return { driver, state };
  }
  function build2(drivers, models) {
    db = openDb(":memory:");
    const store = createStore(db, { log: () => {} });
    if (models !== undefined) store.setSetting("models", models);
    const registry = new ProviderRegistry({ drivers: drivers.map(d => d.driver) });
    return { store, registry, llm: createLlm({ runtime: new AgentRuntime({ registry }), store }) };
  }
  const SEARCH = ["discover", "score"];

  test("nothing chosen and a provider signed in: usable, and no model was called", async () => {
    const alpha = provider("alpha");
    const { llm } = build2([provider("beta", { signedIn: false }), alpha]);
    assert.deepEqual(await llm.usable(SEARCH), { ok: true, checked: true });
    assert.equal(alpha.state.calls, 0);
  });

  test("no provider at all", async () => {
    const { llm } = build2([]);
    assert.deepEqual(await llm.usable(SEARCH), { ok: false, stage: "discover", reason: "No AI provider is set up on this computer yet." });
  });

  test("providers that are not signed in, not installed or switched off are named, each with why", async () => {
    const { llm, registry } = build2([provider("alpha", { signedIn: false }), provider("beta", { installed: false }), provider("gamma")]);
    registry.configure("gamma", { enabled: false });
    const r = await llm.usable(SEARCH);
    assert.equal(r.ok, false);
    assert.equal(r.reason, "No AI provider is ready yet (ALPHA: not signed in; BETA: not installed; GAMMA: turned off).");
  });

  test("a provider's own error text never reaches the sentence (it can name folders on the computer)", async () => {
    const { llm } = build2([provider("alpha", { signedIn: false, error: "Custom path not found: C:\Users\someone\alpha.exe" })]);
    const r = await llm.usable(SEARCH);
    assert.equal(r.ok, false);
    assert.doesNotMatch(r.reason, /C:\|Users|someone|alpha\.exe/);
  });

  test("a stage's own choice must be usable: its provider signed in, its model still listed", async () => {
    const drivers = [provider("alpha"), provider("beta", { signedIn: false })];
    let { llm } = build2(drivers, { primary: null, stages: { score: { provider: "beta", model: "beta-1", effort: "" } } });
    assert.deepEqual(await llm.usable(SEARCH), { ok: false, stage: "score", reason: "BETA, chosen for scoring, is not signed in." });
    closeDb(db);

    ({ llm } = build2([provider("alpha")], { primary: { provider: "alpha", model: "alpha-9", effort: "" }, stages: {} }));
    assert.deepEqual(await llm.usable(SEARCH), { ok: false, stage: "discover", reason: "ALPHA no longer offers the model chosen for finding roles (\"alpha-9\")." });
    closeDb(db);

    ({ llm } = build2([provider("alpha")], { primary: { provider: "zeta", model: "z", effort: "" }, stages: {} }));
    assert.match((await llm.usable(SEARCH)).reason, /The AI provider chosen for finding roles \("zeta"\) is not available on this computer\./);
  });

  test("a provider chosen outright whose check failed is not held back (the call finds out); with nothing chosen it cannot be picked", async () => {
    const flaky = provider("alpha");
    const create = flaky.driver.create;
    flaky.driver.create = () => ({ ...create(), listModels: async () => { throw new Error("the program did not answer"); } });
    let { llm } = build2([flaky], { primary: { provider: "alpha", model: "alpha-1", effort: "" }, stages: {} });
    assert.deepEqual(await llm.usable(SEARCH), { ok: true, checked: true });
    closeDb(db);
    ({ llm } = build2([flaky]));
    assert.deepEqual(await llm.usable(SEARCH), { ok: false, stage: "discover", reason: "No AI provider is ready yet (ALPHA: could not be checked)." });
  });

  test("a model chosen without a provider is usable when a signed-in provider lists it", async () => {
    let { llm } = build2([provider("alpha", { models: ["alpha-1", "shared-2"] })], { primary: { model: "shared-2" }, stages: {} });
    assert.equal((await llm.usable(SEARCH)).ok, true);
    closeDb(db);
    ({ llm } = build2([provider("alpha")], { primary: { model: "shared-2" }, stages: {} }));
    assert.deepEqual(await llm.usable(SEARCH), { ok: false, stage: "discover", reason: "No connected AI provider offers the model chosen for finding roles (\"shared-2\")." });
  });

  test("only the stages asked about count, and a task's own choice wins over the settings", async () => {
    const { llm } = build2([provider("alpha"), provider("beta", { signedIn: false })], { primary: null, stages: { tailor: { provider: "beta", model: "beta-1" } } });
    assert.equal((await llm.usable(SEARCH)).ok, true, "tailoring is not part of a search");
    assert.equal((await llm.usable(["tailor"])).ok, false);
    assert.equal((await llm.usable(["tailor"], "alpha:alpha-1")).ok, true);
    await assert.rejects(() => llm.usable(["nope"]), TypeError);
  });

  test("a runtime that cannot list providers cannot say: usable, marked unchecked", async () => {
    db = openDb(":memory:");
    const store = createStore(db, { log: () => {} });
    const llm = createLlm({ runtime: { structured: async () => ({}) }, store });
    assert.deepEqual(await llm.usable(SEARCH), { ok: true, checked: false });
    const broken = createLlm({ runtime: { catalog: async () => { throw new Error("boom"); } }, store });
    assert.deepEqual(await broken.usable(SEARCH), { ok: true, checked: false });
  });
});
