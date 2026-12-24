// Which provider / model / effort a call ends up on (runtime.mjs
// resolveSelection), the honest "nothing is ready" error, the repair retry and
// the runtime's own time limit (timeoutMs is enforced by the runtime too, not
// only by each driver).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AgentRuntime, ProviderRegistry, RuntimeError, normalizeSelection, S } from "../src/index.mjs";

const wait = ms => new Promise(r => setTimeout(r, ms));

const model = (provider, id, over = {}) => ({
  id, provider, displayName: id, description: "", efforts: ["low", "high"], defaultEffort: "low",
  isDefault: false, capabilities: { webSearch: true, mcp: true, structuredOutput: false }, ...over
});

// A provider driver whose every answer the test controls.
function mockDriver(id, opts = {}) {
  const state = {
    installed: true,
    authenticated: true,
    models: [model(id, `${id}-1`, { isDefault: true }), model(id, `${id}-2`)],
    listError: null,
    listCalls: 0,
    structured: async ({ model: m }) => ({ text: JSON.stringify({ picked: m }), model: m }),
    runAgent: async ({ model: m }) => ({ text: `ran ${m}`, model: m }),
    ...opts
  };
  const driver = {
    id,
    displayName: id.toUpperCase(),
    protocol: "mock",
    installHint: `install ${id}`,
    loginHint: `login ${id}`,
    // The same fields the built-in drivers' inspect() returns.
    inspect() {
      return {
        id: this.id, displayName: this.displayName, protocol: this.protocol,
        installed: state.installed, binaryPath: state.installed ? `/bin/${id}` : "",
        installHint: this.installHint, loginHint: this.loginHint
      };
    },
    create: () => {
      if (!state.installed) throw new RuntimeError(`${id} wasn't found.`, { kind: "not_installed", provider: id });
      return {
        listModels: async () => {
          state.listCalls++;
          if (state.listError) throw state.listError;
          return state.authenticated
            ? { authenticated: true, models: state.models }
            : { authenticated: false, models: [], error: `login ${id}` };
        },
        structured: opts2 => state.structured(opts2),
        runAgent: opts2 => state.runAgent(opts2)
      };
    }
  };
  return { driver, state };
}

function setup({ defaultSelection = null, alpha: alphaOpts, beta: betaOpts, configs } = {}) {
  const alpha = mockDriver("alpha", alphaOpts);
  const beta = mockDriver("beta", betaOpts);
  const registry = new ProviderRegistry({ drivers: [alpha.driver, beta.driver], configs });
  const runtime = new AgentRuntime({ registry, defaultSelection });
  return { runtime, registry, alpha: alpha.state, beta: beta.state };
}

describe("resolveSelection: a model named without a provider", () => {
  const DEFAULT = { provider: "alpha", model: "alpha-1", effort: "high" };

  it("goes to the provider that owns the model, not to the default provider", async () => {
    const { runtime } = setup({ defaultSelection: DEFAULT });
    assert.deepEqual(await runtime.resolveSelection({ model: "beta-1" }), { provider: "beta", model: "beta-1", effort: "" });
    assert.deepEqual(await runtime.resolveSelection("beta-1"), { provider: "beta", model: "beta-1", effort: "" });
  });

  it("a model nobody offers is an error of kind 'model', never forwarded to another provider", async () => {
    const { runtime, beta } = setup();
    beta.installed = false;
    await assert.rejects(
      runtime.resolveSelection({ model: "beta-old" }),
      err => err instanceof RuntimeError && err.kind === "model" && /"beta-old"/.test(err.message) && /ALPHA \(2 models\)/.test(err.message) && /BETA \(not installed\)/.test(err.message)
    );
    const withDefault = setup({ defaultSelection: DEFAULT });
    await assert.rejects(withDefault.runtime.resolveSelection({ model: "gone-model" }), { kind: "model" });
  });

  it("naming the default provider alone keeps the default's model and effort", async () => {
    const { runtime } = setup({ defaultSelection: DEFAULT });
    assert.deepEqual(await runtime.resolveSelection({ provider: "alpha" }), { provider: "alpha", model: "alpha-1", effort: "high" });
    // Naming a different provider does not drag the default's model along.
    assert.deepEqual(await runtime.resolveSelection({ provider: "beta" }), { provider: "beta", model: "", effort: "" });
  });

  it("a model the default provider also offers stays on the default provider", async () => {
    const { runtime, beta } = setup({ defaultSelection: { provider: "beta", model: "beta-1" } });
    beta.models = [...beta.models, model("beta", "shared")];
    const other = mockDriver("alpha");
    other.state.models.push(model("alpha", "shared"));
    runtime.registry.register(other.driver);
    assert.equal((await runtime.resolveSelection({ model: "shared" })).provider, "beta");
  });

  it("the default model named on its own resolves without probing anything", async () => {
    const { runtime, alpha, beta } = setup({ defaultSelection: DEFAULT });
    assert.deepEqual(await runtime.resolveSelection({ model: "alpha-1" }), { provider: "alpha", model: "alpha-1", effort: "high" });
    assert.equal(alpha.listCalls + beta.listCalls, 0);
  });

  it("'provider:model' is split only when the text before the colon is a provider", async () => {
    const ids = ["alpha", "beta"];
    assert.deepEqual(normalizeSelection("anthropic.claude-v2:1", { providerIds: ids }), { provider: "", model: "anthropic.claude-v2:1", effort: "" });
    assert.deepEqual(normalizeSelection("beta:beta-2", { providerIds: ids }), { provider: "beta", model: "beta-2", effort: "" });
    assert.deepEqual(normalizeSelection("beta:family:tag", { providerIds: ids }), { provider: "beta", model: "family:tag", effort: "" });

    const { runtime, alpha } = setup();
    alpha.models = [...alpha.models, model("alpha", "anthropic.claude-v2:1")];
    assert.deepEqual(await runtime.resolveSelection("anthropic.claude-v2:1"), { provider: "alpha", model: "anthropic.claude-v2:1", effort: "" });
    assert.deepEqual(await runtime.resolveSelection("beta:beta-2"), { provider: "beta", model: "beta-2", effort: "" });
    runtime.setDefaultSelection("beta:beta-2");
    assert.deepEqual(runtime.getDefaultSelection(), { provider: "beta", model: "beta-2", effort: "" });
  });
});

describe("resolveSelection: effort follows the model", () => {
  it("the default's effort is not carried over to a different model", async () => {
    const { runtime } = setup({ defaultSelection: { provider: "alpha", model: "alpha-1", effort: "high" } });
    assert.deepEqual(await runtime.resolveSelection({ model: "alpha-2" }), { provider: "alpha", model: "alpha-2", effort: "" });
    assert.deepEqual(await runtime.resolveSelection({ provider: "alpha", model: "alpha-2" }), { provider: "alpha", model: "alpha-2", effort: "" });
    assert.deepEqual(await runtime.resolveSelection({ provider: "alpha", model: "alpha-1" }), { provider: "alpha", model: "alpha-1", effort: "high" });
  });

  it("an effort the caller asks for that the model does not list is an error naming the supported levels", async () => {
    const { runtime } = setup();
    await runtime.catalog();
    await assert.rejects(
      runtime.resolveSelection({ provider: "beta", model: "beta-1", effort: "xhigh-nonexistent" }),
      err => err.kind === "model" && err.provider === "beta" && /does not support effort "xhigh-nonexistent"\. Supported: low, high\./.test(err.message)
    );
    assert.equal((await runtime.resolveSelection({ provider: "beta", model: "beta-1", effort: "high" })).effort, "high");
  });

  it("the check does not lapse when the catalog entry is past its reuse time", async () => {
    // What a model supports does not change by the minute; an entry too old to
    // answer "is it signed in?" still answers "does this model have that level?".
    const alpha = mockDriver("alpha");
    const registry = new ProviderRegistry({ drivers: [alpha.driver], catalogTtlMs: 20 });
    const runtime = new AgentRuntime({ registry });
    await runtime.catalog();
    await wait(60);
    assert.deepEqual(registry.cachedProviders(), [], "the entry is no longer fresh");
    assert.equal(registry.cachedProviders({ stale: true }).length, 1);
    await assert.rejects(
      runtime.resolveSelection({ provider: "alpha", model: "alpha-1", effort: "ultra" }),
      err => err.kind === "model" && /Supported: low, high/.test(err.message)
    );
    assert.equal(alpha.state.listCalls, 1, "and it never starts the CLI just to check a level");
    // A changed configuration is a different install: nothing is assumed about it.
    registry.configure("alpha", { binaryPath: "/elsewhere" });
    assert.deepEqual(registry.cachedProviders({ stale: true }), []);
    assert.equal((await runtime.resolveSelection({ provider: "alpha", model: "alpha-1", effort: "ultra" })).effort, "ultra");
  });

  it("an INHERITED effort the model does not list is swapped for the model's own default", async () => {
    const { runtime, alpha } = setup({ defaultSelection: { provider: "alpha", model: "alpha-1", effort: "xhigh" } });
    alpha.models = [model("alpha", "alpha-1", { efforts: ["low", "medium", "high"], defaultEffort: "medium" })];
    await runtime.catalog();
    assert.deepEqual(await runtime.resolveSelection(), { provider: "alpha", model: "alpha-1", effort: "medium" });
  });

  it("a model that lists no efforts at all is left alone", async () => {
    const { runtime, alpha } = setup();
    alpha.models = [model("alpha", "alpha-1", { efforts: [], defaultEffort: "" })];
    await runtime.catalog();
    assert.equal((await runtime.resolveSelection({ provider: "alpha", model: "alpha-1", effort: "medium" })).effort, "medium");
  });

  it("structured() reports the effort that was actually sent", async () => {
    const { runtime, alpha } = setup({ defaultSelection: { provider: "alpha", model: "alpha-1", effort: "high" } });
    const sent = [];
    alpha.structured = async opts => { sent.push(opts.effort); return { text: '{"ok":true}' }; };
    const out = await runtime.structured({ selection: { model: "alpha-2" }, prompt: "p", schema: S.obj({ ok: S.bool() }) });
    assert.deepEqual(sent, [""]);
    assert.equal(out.effort, "");
    assert.equal(out.model, "alpha-2");
  });

  it("when the driver says which effort really ran (a provider-side downgrade), that is what is reported", async () => {
    const { runtime, alpha } = setup();
    alpha.structured = async () => ({ text: '{"ok":true}', effort: "low" });
    const asked = { provider: "alpha", model: "alpha-1", effort: "high" };
    const out = await runtime.structured({ selection: asked, prompt: "p", schema: S.obj({ ok: S.bool() }) });
    assert.equal(out.effort, "low");
    // A driver that says nothing, or something that is not a string, is not believed.
    alpha.structured = async () => ({ text: '{"ok":true}', effort: 3 });
    assert.equal((await runtime.structured({ selection: asked, prompt: "p", schema: S.obj({ ok: S.bool() }) })).effort, "high");
  });
});

describe("resolveSelection: a saved default that can no longer be used", () => {
  const schema = S.obj({ picked: S.str() });

  it("default provider not installed: the error says the saved default is the problem", async () => {
    const { runtime, alpha } = setup({ defaultSelection: { provider: "alpha" } });
    alpha.installed = false;
    await assert.rejects(
      runtime.structured({ prompt: "p", schema }),
      err => err.kind === "not_installed" && err.provider === "alpha" && /saved default provider, ALPHA, is not installed/.test(err.message) && /install alpha/.test(err.message)
    );
  });

  it("default provider no longer registered", async () => {
    const { runtime } = setup({ defaultSelection: { provider: "removed-provider", model: "x" } });
    await assert.rejects(
      runtime.structured({ prompt: "p", schema }),
      err => err.kind === "provider" && /saved default provider "removed-provider" is no longer available \(available: alpha, beta\)/.test(err.message)
    );
  });

  it("default provider turned off in settings", async () => {
    const { runtime } = setup({ defaultSelection: { provider: "beta" }, configs: { beta: { enabled: false } } });
    await assert.rejects(
      runtime.structured({ prompt: "p", schema }),
      err => err.kind === "provider" && /saved default provider, BETA, is turned off/.test(err.message)
    );
  });

  it("a provider the REQUEST names still fails the plain way", async () => {
    const { runtime } = setup({ defaultSelection: { provider: "alpha" } });
    await assert.rejects(
      runtime.structured({ selection: { provider: "nope" }, prompt: "p", schema }),
      err => err.kind === "provider" && /Unknown provider "nope"/.test(err.message) && !/saved default/.test(err.message)
    );
  });

  it("a usable default is used without asking any provider for its models", async () => {
    const { runtime, alpha, beta } = setup({ defaultSelection: { provider: "beta", model: "beta-2", effort: "low" } });
    const out = await runtime.structured({ prompt: "p", schema });
    assert.equal(out.provider, "beta");
    assert.equal(out.data.picked, "beta-2");
    assert.equal(alpha.listCalls + beta.listCalls, 0);
  });
});

describe("no selection and no default: the first ready provider", () => {
  it("picks the first signed-in provider in driver order and its default model", async () => {
    const { runtime, alpha } = setup();
    alpha.authenticated = false;
    assert.deepEqual(await runtime.resolveSelection(), { provider: "beta", model: "beta-1", effort: "low" });
  });

  it("an effort given on its own is kept", async () => {
    const { runtime } = setup();
    assert.deepEqual(await runtime.resolveSelection({ effort: "high" }), { provider: "alpha", model: "alpha-1", effort: "high" });
  });

  it("a healthy first provider is picked from the cache without probing again", async () => {
    const { runtime, alpha, beta } = setup();
    await runtime.catalog();
    const before = alpha.listCalls + beta.listCalls;
    await runtime.resolveSelection();
    await runtime.resolveSelection({ model: "beta-2" });
    assert.equal(alpha.listCalls + beta.listCalls, before);
  });
});

describe("when no provider is ready the error tells the truth", () => {
  it("a provider whose check FAILED is reported with its real error and kind 'provider', not 'auth'", async () => {
    const { runtime, alpha, beta } = setup();
    alpha.listError = new Error("JSON-RPC timeout after 30000ms waiting for initialize");
    beta.installed = false;
    await assert.rejects(
      runtime.resolveSelection(),
      err => err.kind === "provider"
        && /No AI provider is ready\./.test(err.message)
        && /ALPHA: JSON-RPC timeout after 30000ms waiting for initialize/.test(err.message)
        && /BETA: not installed\. install beta/.test(err.message)
    );
  });

  it("kind 'auth' only when a provider needs signing in and none is broken", async () => {
    const { runtime, alpha, beta } = setup();
    alpha.authenticated = false;
    beta.installed = false;
    await assert.rejects(
      runtime.resolveSelection(),
      err => err.kind === "auth" && /ALPHA: not signed in\. login alpha/.test(err.message)
    );
    beta.installed = true;
    beta.listError = new Error("spawn ENOENT");
    runtime.registry.configure("beta", {});
    await assert.rejects(runtime.resolveSelection(), err => err.kind === "provider" && /spawn ENOENT/.test(err.message));
  });

  it("kind 'not_installed' when nothing is installed; no provider names are hardcoded", async () => {
    const { runtime, alpha, beta } = setup();
    alpha.installed = false;
    beta.installed = false;
    await assert.rejects(
      runtime.resolveSelection(),
      err => err.kind === "not_installed" && !/Claude|Antigravity|Codex|Gemini/.test(err.message) && /ALPHA/.test(err.message) && /BETA/.test(err.message)
    );
  });

  it("says so when every provider is turned off, or none is registered", async () => {
    const off = setup({ configs: { alpha: { enabled: false }, beta: { enabled: false } } });
    await assert.rejects(off.runtime.resolveSelection(), err => err.kind === "provider" && /turned off in settings \(ALPHA, BETA\)/.test(err.message));
    const none = new AgentRuntime({ registry: new ProviderRegistry({ drivers: [] }) });
    await assert.rejects(none.resolveSelection(), err => err.kind === "provider" && /No AI provider is registered/.test(err.message));
  });
});

describe("structured(): the repair retry", () => {
  const schema = S.obj({ a: S.num() });

  function scripted(responses) {
    const calls = [];
    const s = setup({ defaultSelection: { provider: "alpha", model: "alpha-1" } });
    s.alpha.structured = async opts => {
      calls.push(opts);
      const next = responses[calls.length - 1];
      return typeof next === "string" ? { text: next, costUsd: 0.01 } : next;
    };
    return { ...s, calls };
  }

  it("the retry shows the model its invalid answer and the validator's reason", async () => {
    const { runtime, calls } = scripted(['{"a":"seven","extra":true}', '{"a":7}']);
    const out = await runtime.structured({ prompt: "PROMPT", schema });
    assert.deepEqual(out.data, { a: 7 });
    assert.equal(out.attempts, 2);
    assert.equal(out.costUsd, 0.02);
    const retry = calls[1].prompt;
    assert.ok(retry.startsWith("PROMPT"));
    assert.ok(retry.includes('{"a":"seven","extra":true}'), "the rejected answer is shown");
    assert.ok(retry.includes("$.a: expected number, got string"), "with the reason");
    assert.ok(retry.includes("$.extra: unexpected property"));
  });

  it("a literal null answer gets a real reason, not '()'", async () => {
    const { runtime, calls } = scripted(["null", '{"a":1}']);
    await runtime.structured({ prompt: "PROMPT", schema });
    assert.ok(!calls[1].prompt.includes("()"));
    assert.match(calls[1].prompt, /expected object, got null/);
  });

  it("the repair does not redo web research when there is an answer to fix", async () => {
    const { runtime, calls } = scripted(['Found it. {"a":"seven"}', '{"a":7}']);
    const events = [];
    await runtime.structured({ prompt: "PROMPT", schema, webSearch: true, onEvent: ev => events.push(ev) });
    assert.equal(calls[0].webSearch, true);
    assert.equal(calls[0].permissionPolicy, "allow-web");
    assert.equal(calls[1].webSearch, false, "the retry only reformats");
    assert.equal(calls[1].permissionPolicy, "deny-all");
    assert.deepEqual(events.filter(e => e.type === "repair"), [
      { type: "repair", attempt: 1, reason: "$.a: expected number, got string", webSearch: false }
    ]);
  });

  it("research stays on when the first answer was empty or held no complete JSON", async () => {
    for (const first of ["", "   ", "I could not reach the site.", '{"a": 7, "trunc']) {
      const { runtime, calls } = scripted([first, '{"a":7}']);
      await runtime.structured({ prompt: "PROMPT", schema, webSearch: true });
      assert.equal(calls[1].webSearch, true, `first answer ${JSON.stringify(first)}`);
      assert.equal(calls[1].permissionPolicy, "allow-web");
    }
  });

  it("a stale error is not carried into the final message", async () => {
    const { runtime } = scripted(['{"a":"x"}', ""]);
    await assert.rejects(
      runtime.structured({ prompt: "PROMPT", schema }),
      err => err.kind === "format" && /the response was empty/.test(err.message) && !/expected number/.test(err.message)
    );
  });

  it("a native structured value (res.data) is validated too, and used when valid", async () => {
    const good = scripted([{ data: { a: 3 }, text: "" }]);
    assert.deepEqual((await good.runtime.structured({ prompt: "P", schema })).data, { a: 3 });
    const bad = scripted([{ data: { a: "x" }, text: "" }, { data: { a: 4 }, text: '{"a":4}' }]);
    const out = await bad.runtime.structured({ prompt: "P", schema });
    assert.deepEqual(out.data, { a: 4 });
    assert.ok(bad.calls[1].prompt.includes('{"a":"x"}'));
  });

  it("of several JSON values in the text, the last one that validates is returned", async () => {
    const { runtime } = scripted(['Schema: {"type":"object"} Draft: {"a": 1} Final: {"a": 9}\nExample of a wrong one: {"a":"no"}']);
    assert.deepEqual((await runtime.structured({ prompt: "P", schema })).data, { a: 9 });
  });
});

describe("structured(): bad calls are refused before any provider is contacted", () => {
  it("a schema keyword the validator cannot enforce is a 'config' error, at call time", async () => {
    const { runtime, alpha, beta } = setup();
    let called = 0;
    alpha.structured = async () => { called++; return { text: "{}" }; };
    await assert.rejects(
      runtime.structured({ prompt: "p", schema: { type: "object", properties: { v: { $ref: "#/$defs/x" } } } }),
      err => err instanceof RuntimeError && err.kind === "config" && /\$ref/.test(err.message)
    );
    assert.equal(called, 0);
    assert.equal(alpha.listCalls + beta.listCalls, 0, "not even the catalog was probed");
  });

  it("a missing prompt or schema, or a bad retries / timeoutMs value, is a 'config' error", async () => {
    const { runtime } = setup();
    const schema = S.obj({ picked: S.str() });
    await assert.rejects(runtime.structured({ schema }), { kind: "config" });
    await assert.rejects(runtime.structured({ prompt: "p" }), { kind: "config" });
    await assert.rejects(runtime.structured({ prompt: "p", schema, retries: -1 }), { kind: "config" });
    await assert.rejects(runtime.structured({ prompt: "p", schema, retries: NaN }), { kind: "config" });
    await assert.rejects(runtime.structured({ prompt: "p", schema, timeoutMs: -5 }), { kind: "config" });
    await assert.rejects(runtime.runAgent({ prompt: "p", timeoutMs: "soon" }), { kind: "config" });
  });
});

describe("timeoutMs is passed to the driver AND enforced by the runtime", () => {
  const schema = S.obj({ picked: S.str() });

  it("the driver receives timeoutMs and a signal (defaults: 10 minutes for structured, no limit for runAgent)", async () => {
    const { runtime, alpha } = setup({ defaultSelection: { provider: "alpha", model: "alpha-1" } });
    const seen = [];
    alpha.structured = async opts => { seen.push(opts); return { text: '{"picked":"x"}' }; };
    alpha.runAgent = async opts => { seen.push(opts); return { text: "ok" }; };
    await runtime.structured({ prompt: "p", schema });
    await runtime.structured({ prompt: "p", schema, timeoutMs: 1234 });
    await runtime.runAgent({ prompt: "p" });
    await runtime.runAgent({ prompt: "p", timeoutMs: 99000 });
    assert.deepEqual(seen.map(o => o.timeoutMs), [600000, 1234, 0, 99000]);
    assert.ok(seen.every(o => o.signal instanceof AbortSignal));
  });

  it("a driver that ignores timeoutMs is still stopped: kind 'timeout', and its signal is aborted", async () => {
    const { runtime, alpha } = setup({ defaultSelection: { provider: "alpha", model: "alpha-1" } });
    let driverSignal = null;
    const never = opts => { driverSignal = opts.signal; return new Promise(() => {}); };
    alpha.structured = never;
    alpha.runAgent = never;

    const started = Date.now();
    await assert.rejects(
      runtime.structured({ prompt: "p", schema, timeoutMs: 150 }),
      err => err instanceof RuntimeError && err.kind === "timeout" && err.provider === "alpha"
    );
    assert.ok(Date.now() - started < 3000);
    assert.equal(driverSignal.aborted, true);

    await assert.rejects(runtime.runAgent({ prompt: "p", timeoutMs: 150 }), { kind: "timeout" });
    assert.equal(driverSignal.aborted, true);
  });

  it("a driver that reports the timeout itself is believed (its message wins)", async () => {
    const { runtime, alpha } = setup({ defaultSelection: { provider: "alpha", model: "alpha-1" } });
    alpha.structured = async ({ timeoutMs }) => {
      await wait(timeoutMs);
      throw new RuntimeError("alpha timed out waiting for a response.", { kind: "timeout", provider: "alpha", detail: "stderr tail" });
    };
    await assert.rejects(
      runtime.structured({ prompt: "p", schema, timeoutMs: 100, retries: 0 }),
      err => err.kind === "timeout" && err.detail === "stderr tail"
    );
  });

  it("cancelling stops a driver that ignores the signal: kind 'cancelled'", async () => {
    const { runtime, alpha } = setup({ defaultSelection: { provider: "alpha", model: "alpha-1" } });
    alpha.runAgent = () => new Promise(() => {});
    const ac = new AbortController();
    const run = runtime.runAgent({ prompt: "p", signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(run, err => err.kind === "cancelled");

    const already = new AbortController();
    already.abort();
    let called = false;
    alpha.runAgent = async () => { called = true; return { text: "" }; };
    await assert.rejects(runtime.runAgent({ prompt: "p", signal: already.signal }), { kind: "cancelled" });
    assert.equal(called, false);
  });

  it("a late failure from the driver after the runtime gave up is not an unhandled rejection", async () => {
    const { runtime, alpha } = setup({ defaultSelection: { provider: "alpha", model: "alpha-1" } });
    alpha.runAgent = ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => setTimeout(() => reject(new Error("late")), 50));
    });
    const seen = [];
    const onRejection = err => seen.push(err?.message);
    process.on("unhandledRejection", onRejection);
    try {
      await assert.rejects(runtime.runAgent({ prompt: "p", timeoutMs: 50 }), { kind: "timeout" });
      await wait(200);
    } finally {
      process.removeListener("unhandledRejection", onRejection);
    }
    assert.deepEqual(seen, []);
  });
});
