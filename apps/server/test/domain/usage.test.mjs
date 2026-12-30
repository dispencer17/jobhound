import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { openDb, closeDb } from "../../src/core/db.mjs";
import { createUsageStore } from "../../src/core/usage-store.mjs";
import { samplesFrom, rateFrom, riseOf } from "../../src/domain/usage-estimate.mjs";
import { trimList, priceCall, createPrices } from "../../src/domain/usage-prices.mjs";
import { bucketsFor, summarize } from "../../src/domain/usage-summary.mjs";
import { STAGES, STEPS } from "../../src/pipelines/llm.mjs";
import { tempDir, removeDir, testClock } from "../integration/helpers.mjs";

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg || ""} ${a} is not ${b}`);
const call = (o = {}) => ({ at: "2026-12-08T09:00:00.000Z", taskId: "t1", first: true, step: "rewording", provider: "alpha", plan: "pro", model: "m1", counted: true, input: 0, cachedInput: 0, cacheWrite: 0, output: 0, costUsd: null, partial: false, ...o });

describe("the estimate", () => {
  const s = (rise, cost) => ({ rise, cost });
  test("small rises are added up until they make a sample of two points", () => {
    assert.deepEqual(samplesFrom([s(1, 1), s(0, 1), s(1, 2), s(4, 2)]), [0.5, 2]);
  });
  test("a stretch that cost nothing, or fell, is left out", () => {
    assert.deepEqual(samplesFrom([s(9, 0), s(-3, 1), s(2, 1)]), [2]);
  });
  test("nothing is said before three samples, then the lower quartile", () => {
    assert.equal(rateFrom([s(2, 1), s(4, 1)]).rate, null);
    assert.equal(rateFrom([s(2, 1), s(4, 1), s(90, 1)]).rate, 2);
    assert.equal(rateFrom([s(9, 1), s(8, 1), s(7, 1), s(6, 1), s(5, 1)]).rate, 6);
  });
  test("only the latest twenty samples count", () => {
    assert.equal(rateFrom([...Array(30).fill(s(2, 1)), ...Array(20).fill(s(10, 1))]).rate, 10);
  });
  test("two readings are compared only within one window", () => {
    const w = (usedPercent, resetsAt) => ({ usedPercent, resetsAt });
    assert.equal(riseOf(w(10, "2026-12-08T12:00:00Z"), w(13, "2026-12-08T12:00:40Z")), 3);
    assert.equal(riseOf(w(90, "2026-12-08T12:00:00Z"), w(3, "2026-12-08T17:00:00Z")), null);
    assert.equal(riseOf(w(10, null), w(13, null)), 3);
    assert.equal(riseOf(w(0, null), w(2, "2026-12-08T17:00:00Z")), 2, "a window that began with the task");
    assert.equal(riseOf(w(0, "2026-12-08T17:00:00Z"), w(2, "2026-12-08T17:20:00Z")), 2, "the end of an unused window moves");
    assert.equal(riseOf(w(97, null), w(100, null)), null, "the figure stops at the limit");
    assert.equal(riseOf(null, w(1, null)), null);
  });
});

describe("prices", () => {
  const list = {
    sample_spec: { input_cost_per_token: "text" },
    m1: { input_cost_per_token: 2, output_cost_per_token: 10, cache_read_input_token_cost: 0.5, cache_creation_input_token_cost: 3 },
    "reseller/m1": { input_cost_per_token: 99, output_cost_per_token: 99 },
    "reseller/only": { input_cost_per_token: 1, output_cost_per_token: 1 },
    free: { input_cost_per_token: 0, output_cost_per_token: 0 }
  };
  test("the list is cut down to four prices a model", () => {
    const t = trimList(list);
    assert.deepEqual(t.m1, [2, 10, 0.5, 3]);
    assert.deepEqual(Object.keys(t).sort(), ["m1", "only", "reseller/m1", "reseller/only"]);
    assert.deepEqual(t.only, [1, 1, null, null], "a model only a reseller prices is found by its own name");
    assert.deepEqual({ ...trimList(null) }, {});
  });
  test("a call is priced by type, with what the cache saved", () => {
    const r = priceCall(call({ input: 1, cachedInput: 4, cacheWrite: 2, output: 3 }), [2, 10, 0.5, 3]);
    assert.deepEqual(r, { cost: 40, byType: { input: 2, cachedInput: 2, cacheWrite: 6, output: 30, other: 0 }, saved: 6 });
  });
  test("a cost the provider said is kept, and split in the list's proportions", () => {
    const r = priceCall(call({ input: 1, output: 1, costUsd: 6 }), [2, 10, null, null]);
    assert.equal(r.cost, 6);
    near(r.byType.input, 1); near(r.byType.output, 5);
    assert.equal(priceCall(call({ input: 1, costUsd: 6 }), null).byType.other, 6);
  });
  test("no price and no report means no cost, never zero", () => {
    assert.equal(priceCall(call({ input: 5 }), null).cost, null);
    assert.equal(priceCall(call({ counted: false }), [1, 1, 1, 1]).cost, null);
  });

  test("the list is fetched once a day, kept on disk, and survives a failed fetch", async () => {
    const dir = tempDir(), file = path.join(dir, "prices.json"), clock = testClock();
    let calls = 0, ok = true;
    const fetch = async () => { calls++; if (!ok) throw new Error("offline"); return new Response(JSON.stringify(list)); };
    try {
      const p = createPrices({ file, fetch, now: clock.now });
      assert.equal(p.rateFor("m1"), null);
      await Promise.all([p.refresh(), p.refresh()]);
      await p.refresh();
      assert.equal(calls, 1);
      assert.deepEqual(p.rateFor("M1-20261201"), [2, 10, 0.5, 3], "a dated name is the same model");
      assert.deepEqual(p.rateFor("m1[1m]"), [2, 10, 0.5, 3]);
      assert.equal(p.rateFor("constructor"), null);
      const again = createPrices({ file, fetch, now: clock.now });
      assert.ok(again.ready && again.rateFor("m1"));
      clock.advance(25 * 3600000); ok = false;
      await again.refresh();
      await again.refresh();
      assert.equal(calls, 2, "a failed fetch is not repeated at once");
      assert.ok(again.rateFor("m1"), "yesterday's prices stay in use");
      fs.writeFileSync(file, "{broken");
      assert.equal(createPrices({ file, fetch, now: clock.now }).ready, false);
    } finally { removeDir(dir); }
  });
});

describe("the summary", () => {
  const now = new Date(2026, 11, 8, 10, 30);
  const at = (d, h = 9) => new Date(2026, 11, d, h).toISOString();
  const base = { tasks: [{ id: "t1", kind: "tailor", company: "Beta Foods", role: "Engineer", at: at(8), state: "done" }], days: 7, now,
    rateFor: () => [1, 1, 1, 1], percentPerDollar: () => null, providers: [{ id: "alpha", name: "Alpha" }, { id: "beta", name: "Beta" }], stepName: s => s };

  test("the columns are whole days ending today, or 24 hours", () => {
    assert.equal(bucketsFor(7, now).length, 7);
    assert.equal(bucketsFor(7, now)[6], new Date(2026, 11, 8).getTime());
    assert.equal(bucketsFor(1, now).length, 24);
    assert.equal(bucketsFor(1, now)[23], new Date(2026, 11, 8, 10).getTime());
  });
  test("totals, columns, providers and models add up", () => {
    const r = summarize({ ...base, calls: [
      call({ at: at(8), input: 3, output: 1 }), call({ at: at(7), taskId: "t2", provider: "beta", model: "m2", cachedInput: 6 }),
      call({ at: at(8), counted: false, model: "" })
    ] });
    assert.equal(r.totals.cost, 10);
    assert.equal(r.totals.tokens, 10);
    assert.equal(r.totals.tasks, 2);
    assert.equal(r.totals.unpriced, 1);
    assert.equal(r.buckets[6].by.alpha.unpriced, 1);
    assert.deepEqual([r.totals.uncounted, r.totals.unpricedTokens], [1, 0]);
    assert.deepEqual(r.buckets.map(b => b.cost), [0, 0, 0, 0, 0, 6, 4]);
    assert.equal(r.buckets[6].by.alpha.tokens, 4);
    assert.deepEqual(r.providers.map(p => [p.id, p.tasks, p.cost]), [["alpha", 1, 4], ["beta", 1, 6]]);
    assert.deepEqual(r.models.map(m => m.model), ["m2", "m1"], "a call without counts is no model's");
  });
  test("a task that began before the range is whole in the list, and only partly in the totals", () => {
    const r = summarize({ ...base, calls: [call({ at: at(1), input: 5 }), call({ at: at(8), input: 2 })] });
    assert.equal(r.totals.tokens, 2);
    assert.equal(r.tasks[0].subs[0].tokens, 7);
  });
  test("a task's percentage is its cost at the learned rate, per subscription", () => {
    const r = summarize({ ...base, percentPerDollar: (p, plan, kind) => (p === "alpha" && plan === "pro" ? (kind === "session" ? 2 : 0.5) : null),
      calls: [call({ at: at(8), input: 3 }), call({ at: at(8), input: 1 }), call({ at: at(8), provider: "beta", input: 9 })] });
    const [a, b] = r.tasks[0].subs;
    assert.deepEqual([a.name, a.session, a.weekly], ["Alpha", 8, 2]);
    assert.deepEqual([b.name, b.session, b.weekly], ["Beta", null, null]);
  });
  test("one unpriced call leaves the task without a percentage, and one without counts and tokens with a dash", () => {
    const r = summarize({ ...base, percentPerDollar: () => 1, calls: [call({ at: at(8), input: 3 }), call({ at: at(8), counted: false })] });
    assert.equal(r.tasks[0].subs[0].weekly, null);
    assert.equal(r.tasks[0].subs[0].tokens, 3);
    const only = summarize({ ...base, calls: [call({ at: at(8), counted: false })] });
    assert.equal(only.tasks[0].subs[0].tokens, null);
  });
  test("a step used by two models is one call for each session, not each row", () => {
    const r = summarize({ ...base, calls: [call({ at: at(8), input: 3 }), call({ at: at(8), input: 1, model: "helper", first: false })] });
    assert.equal(r.totals.calls, 1);
    assert.deepEqual(r.tasks[0].steps.map(s => [s.model, s.calls]), [["m1", 1], ["helper", 0]]);
  });
  test("nothing recorded is an empty page, not a failure", () => {
    const r = summarize({ ...base, tasks: [], calls: [] });
    assert.deepEqual([r.totals.cost, r.providers, r.models, r.tasks], [0, [], [], []]);
  });
});

describe("the records", () => {
  const task = { id: "tailor-1", kind: "tailor", job: { company: "Beta Foods", role: "Engineer" }, createdAt: "2026-12-08T09:00:00.000Z", state: "running" };
  test("calls are kept with their task, a year long", () => {
    const db = openDb(":memory:"), clock = testClock();
    try {
      const u = createUsageStore(db, { now: clock.now });
      u.addCall({ task, step: "rewording", provider: "alpha", plan: "pro", models: [{ model: "m1", input: 5, cachedInput: 1, cacheWrite: 2, output: 3, costUsd: 0.5 }, { model: "m2", input: 1, output: NaN, costUsd: null }] });
      u.addCall({ task, provider: "alpha", models: [], partial: true });
      const c = u.calls("2026-01-01T00:00:00.000Z");
      assert.deepEqual(c.map(x => [x.first, x.counted, x.input, x.output, x.costUsd, x.partial]), [[true, true, 5, 3, 0.5, false], [false, true, 1, 0, null, false], [true, false, 0, 0, null, true]]);
      assert.deepEqual(u.tasks("2026-01-01T00:00:00.000Z").map(t => [t.company, t.state]), [["Beta Foods", "running"]]);
      u.closeInterrupted();
      assert.equal(u.tasks("2026-01-01T00:00:00.000Z")[0].state, "failed");
      clock.advance(364 * 86400000); u.prune();
      assert.equal(u.calls("2026-01-01T00:00:00.000Z").length, 3);
      clock.advance(2 * 86400000); u.prune();
      assert.equal(u.calls("2026-01-01T00:00:00.000Z").length, 0);
      assert.equal(u.tasks("2026-01-01T00:00:00.000Z").length, 0);
    } finally { closeDb(db); }
  });
  test("a cancelled task whose session reports late is not left running", () => {
    const db = openDb(":memory:");
    try {
      const u = createUsageStore(db);
      u.addCall({ task: { ...task, state: "cancelled" }, provider: "alpha", models: [] });
      assert.equal(u.tasks("2000-01-01T00:00:00.000Z")[0].state, "cancelled");
    } finally { closeDb(db); }
  });
});

describe("the steps", () => {
  test("every model call in the pipelines names a step the page can show", () => {
    const dir = new URL("../../src/pipelines/", import.meta.url);
    let found = 0;
    for (const f of fs.readdirSync(dir).filter(n => n.endsWith(".mjs") && n !== "llm.mjs")) {
      const text = fs.readFileSync(new URL(f, dir), "utf8");
      for (const m of text.matchAll(/stage: "(\w+)",(.{0,40})/g)) {
        if (!STAGES.includes(m[1])) continue;
        const step = /^ step(?:: "(\w+)")?,/.exec(m[2]);
        assert.ok(step, `${f}: a call at stage "${m[1]}" names no step`);
        if (step[1]) assert.ok(Object.hasOwn(STEPS, step[1]), `${f}: "${step[1]}" is not a step`);
        found++;
      }
      for (const m of text.matchAll(/await ask\(env, \{ step: "(\w+)"/g)) assert.ok(Object.hasOwn(STEPS, m[1]));
    }
    assert.ok(found >= 17, `only ${found} calls were found`);
  });
});
