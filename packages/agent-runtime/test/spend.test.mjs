// What each driver reports as used, and how full a plan is. No model, no
// network: the answers are the shapes the providers' programs give.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AgentRuntime, ProviderRegistry, RuntimeError, S, createClaudeAdapter,
  claudeSpend, codexSpend, acpSpend, claudeLimits, codexLimits, antigravityLimits
} from "../src/index.mjs";
import { codexResetOutcome } from "../src/limits.mjs";
import { createFakeClaudeSdk } from "./fixtures/fake-claude-sdk.mjs";

const SCHEMA = S.obj({ ok: S.bool() });
const usageOf = (i, o) => ({ input_tokens: i, output_tokens: o, cache_read_input_tokens: 5, cache_creation_input_tokens: 1 });

describe("token counts have one meaning", () => {
  it("Claude: every model of modelUsage, with the cost Claude gives", () => {
    assert.deepEqual(claudeSpend({ usage: usageOf(1, 1), modelUsage: {
      "claude-a": { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 300, cacheCreationInputTokens: 40, costUSD: 0.5 },
      "claude-b": { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 },
      "claude-c": { inputTokens: 0, outputTokens: 0 }
    } }), [
      { model: "claude-a", input: 10, cachedInput: 300, cacheWrite: 40, output: 20, costUsd: 0.5 },
      { model: "claude-b", input: 1, cachedInput: 0, cacheWrite: 0, output: 2, costUsd: 0 }
    ]);
  });
  it("Claude: with no result, or one with no counts, the messages seen are added up", () => {
    const seen = new Map([["m1", { model: "a", usage: usageOf(10, 3) }], ["m2", { model: "a", usage: usageOf(4, 2) }]]);
    const want = [{ model: "a", input: 14, cachedInput: 10, cacheWrite: 2, output: 5, costUsd: null }];
    assert.deepEqual(claudeSpend(null, seen), want);
    assert.deepEqual(claudeSpend({ modelUsage: {} }, seen), want);
  });
  it("Codex: cached tokens are taken out of the input", () => {
    assert.deepEqual(codexSpend({ total: { totalTokens: 118, inputTokens: 100, cachedInputTokens: 60, cacheWriteInputTokens: 10, outputTokens: 18, reasoningOutputTokens: 9 } }, "m"),
      [{ model: "m", input: 30, cachedInput: 60, cacheWrite: 10, output: 18, costUsd: null }]);
    for (const bad of [null, {}, { total: null }, { total: { inputTokens: "9" } }]) assert.deepEqual(codexSpend(bad, "m"), []);
  });
  it("ACP: how full the context is, is not what was used", () => {
    for (const bad of [{ used: 5000, size: 200000 }, null, { inputTokens: 5 }]) assert.deepEqual(acpSpend(bad, "m"), []);
  });
  it("ACP: the agent's own total says whether cached and thought tokens are inside", () => {
    const sum = m => m[0].input + m[0].cachedInput + m[0].cacheWrite + m[0].output;
    assert.equal(sum(acpSpend({ inputTokens: 10, outputTokens: 5, cachedReadTokens: 100, thoughtTokens: 7, totalTokens: 122 }, "m")), 122);
    assert.deepEqual(acpSpend({ inputTokens: 110, outputTokens: 12, cachedReadTokens: 100, thoughtTokens: 7, totalTokens: 122 }, "m"),
      [{ model: "m", input: 10, cachedInput: 100, cacheWrite: 0, output: 12, costUsd: null }]);
    assert.equal(sum(acpSpend({ inputTokens: 110, outputTokens: 5, cachedReadTokens: 100, thoughtTokens: 7, totalTokens: 122 }, "m")), 122);
  });
});

// A Claude session as a list of messages; `hang` waits for the abort.
const sdkOf = (messages, { hang = false } = {}) => ({
  query: ({ options }) => (async function* () {
    for (const m of messages) yield m;
    if (hang) await new Promise((_, no) => options.abortController.signal.addEventListener("abort", () => no(new Error("Operation aborted")), { once: true }));
  })()
});
const said = { type: "assistant", message: { id: "m1", model: "claude-a", content: [], usage: usageOf(10, 2) } };

describe("a session reports once, however it ends", () => {
  const collect = async (sdk, opts = {}) => {
    const got = [];
    const error = await createClaudeAdapter({ sdk }).runAgent({ prompt: "x", onSpend: r => got.push(r), ...opts }).then(() => null, e => e);
    return { got, error };
  };
  it("a finished one is whole", async () => {
    const { got, error } = await collect(createFakeClaudeSdk({}));
    assert.equal(error, null);
    assert.deepEqual(got.map(r => r.partial), [false]);
  });
  it("a cancelled one reports what was seen, each message once, marked partial", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    const { got, error } = await collect(sdkOf([said, said], { hang: true }), { signal: ac.signal });
    assert.equal(error.kind, "cancelled");
    assert.deepEqual(got, [{ partial: true, models: [{ model: "claude-a", input: 10, cachedInput: 5, cacheWrite: 1, output: 2, costUsd: null }] }]);
  });
  it("a failed one reports what its result says", async () => {
    const { got, error } = await collect(sdkOf([said, {
      type: "result", subtype: "error_max_turns", is_error: true, errors: [],
      modelUsage: { "claude-a": { inputTokens: 50, outputTokens: 6, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.1 } }
    }]));
    assert.ok(error instanceof RuntimeError);
    assert.deepEqual(got.map(r => r.models[0].input), [50]);
  });
  it("one that failed after it started is reported, without counts; one not signed in is not", async () => {
    const init = { type: "system", subtype: "init" };
    assert.deepEqual((await collect(sdkOf([init]))).got, [{ partial: true, models: [] }]);
    assert.deepEqual((await collect(sdkOf([init, { type: "assistant", error: "authentication_failed", message: { content: [] } }]))).got, []);
  });
  it("one that never reached a model reports nothing", async () => {
    const { got, error } = await collect({ query() { throw new Error("no"); } });
    assert.ok(error);
    assert.deepEqual(got, []);
  });
  it("an onSpend that throws changes nothing", async () => {
    assert.equal((await collect(createFakeClaudeSdk({}), { onSpend() { throw new Error("full disk"); } })).error, null);
  });
});

const runtimeWith = adapter => new AgentRuntime({ registry: new ProviderRegistry({ drivers: [{
  id: "made-up", displayName: "Made Up (A Plan)", shortName: "Made Up", inspect: () => ({ installed: true }), create: () => adapter
}] }) });
const selection = { provider: "made-up", model: "m" };

describe("the runtime", () => {
  it("passes on every attempt, with the provider's id", async () => {
    let n = 0;
    const got = [], one = { provider: "made-up", partial: false, models: [] };
    const rt = runtimeWith({ structured: async o => { o.onSpend({ partial: false, models: [] }); return { text: n++ ? '{"ok":true}' : "not json" }; } });
    await rt.structured({ selection, prompt: "x", schema: SCHEMA, onSpend: r => got.push(r) });
    assert.deepEqual(got, [one, one]);
  });
  it("names its providers", () => assert.deepEqual(runtimeWith({}).providerNames(), [{ id: "made-up", name: "Made Up" }]));
  it("limits() never rejects", async () => {
    assert.equal((await runtimeWith({}).limits("made-up")).supported, false);
    assert.equal((await runtimeWith({}).limits("nobody")).supported, false);
    const r = await runtimeWith({ readLimits: async () => { throw new Error("It broke."); } }).limits("made-up");
    assert.deepEqual([r.supported, r.error], [false, "It broke."]);
    assert.match((await runtimeWith({ readLimits: () => new Promise(() => {}) }).limits("made-up", { timeoutMs: 20 })).error, /timed out/);
  });
  it("useResetCredit() hands over the request id, and refuses a provider without it", async () => {
    const ids = [];
    assert.equal(await runtimeWith({ useResetCredit: async o => { ids.push(o.requestId); return "reset"; } }).useResetCredit("made-up", { requestId: "r1" }), "reset");
    assert.deepEqual(ids, ["r1"]);
    await assert.rejects(runtimeWith({}).useResetCredit("made-up", { requestId: "r1" }), e => e.kind === "config");
  });
});

describe("plan limits", () => {
  const at = "2030-01-01T05:00:00.000Z";
  it("Claude: the precise figure, but 100 stays 100", () => {
    const r = claudeLimits({ subscription_type: "max", rate_limits_available: true, rate_limits: {
      five_hour: { utilization: 5, utilization_precise: 4.5, resets_at: at }, seven_day: { utilization: 100, utilization_precise: 99.6, resets_at: null },
      model_scoped: [{ display_name: "Big", utilization: 12, resets_at: at }, { utilization: 3 }], extra_usage: { is_enabled: true, used_credits: 5, monthly_limit: 20 }
    } });
    assert.equal(r.plan, "max");
    assert.deepEqual(r.windows.map(w => [w.id, w.kind, w.usedPercent, w.resetsAt, w.scope]), [
      ["five_hour", "session", 4.5, at, "all"], ["seven_day", "weekly", 100, "", "all"], ["weekly:Big", "weekly", 12, at, "model"], ["monthly_spend", "monthly", 25, "", "model"]
    ]);
  });
  it("Codex: by length, not position; reset credits counted", () => {
    const r = codexLimits({ rateLimits: { primary: { usedPercent: 9 } }, rateLimitsByLimitId: { codex: { planType: "plus", primary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: Date.parse(at) / 1000 }, secondary: null } },
      rateLimitResetCredits: { availableCount: 2, credits: [{ status: "available", expiresAt: Date.parse(at) / 1000 }, { status: "used", expiresAt: 5 }] } });
    assert.deepEqual(r.windows, [{ id: "primary", kind: "weekly", label: "Weekly", minutes: 10080, usedPercent: 7, resetsAt: at, scope: "all" }]);
    assert.deepEqual(r.resetCredits, { count: 2, nextExpiresAt: at });
    assert.equal(codexLimits({ rateLimits: { planType: "free", primary: { usedPercent: 1 } } }).windows[0].kind, "monthly");
  });
  it("Antigravity: what is left becomes what is used", () => {
    const out = JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [{ name: "Gemini Models", buckets: [
      { id: "gemini-5h", window: "5h", remaining_fraction: 0.75, reset_time: at }, { id: "gemini-w", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }, { id: "x" }] }] } } });
    assert.deepEqual(antigravityLimits(out).windows.map(w => [w.label, w.usedPercent, w.resetsAt]), [["Session, Gemini", 25, at], ["Weekly, Gemini", 0, ""]]);
  });
  it("an answer in another shape is 'can't be read', never a throw", () => {
    for (const bad of [null, undefined, 5, "x", [], {}, { rate_limits_available: true }, { rate_limits_available: true, rate_limits: { five_hour: { utilization: "9" } } }, { rateLimits: { primary: 4 } }]) {
      for (const read of [claudeLimits, codexLimits, antigravityLimits]) {
        const r = read(bad);
        assert.equal(r.supported, false);
        assert.ok(r.error);
      }
    }
  });
  it("only the four known answers are an outcome", () => {
    assert.equal(codexResetOutcome({ outcome: "nothingToReset" }), "nothing_to_reset");
    for (const bad of [null, {}, { outcome: "constructor" }]) assert.equal(codexResetOutcome(bad), "");
  });
});

it("an ACP agent's own total settles which of its counts overlap", () => {
  const sum = u => { const [m] = acpSpend(u); return [m.input, m.cachedInput, m.output]; };
  const u = { inputTokens: 1000, cachedReadTokens: 400, outputTokens: 300, thoughtTokens: 100 };
  assert.deepEqual(sum({ ...u, totalTokens: 1800 }), [1000, 400, 400], "nothing overlaps");
  assert.deepEqual(sum({ ...u, totalTokens: 1700 }), [1000, 400, 300], "thinking is inside the output");
  assert.deepEqual(sum({ ...u, totalTokens: 1400 }), [600, 400, 400], "cached is inside the input");
  assert.deepEqual(sum({ ...u, totalTokens: 1300 }), [600, 400, 300], "both are inside");
  assert.deepEqual(sum(u), [1000, 400, 400], "no total");
});
