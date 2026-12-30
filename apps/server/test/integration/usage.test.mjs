// The Usage page's server side, whole: a task runs on a made-up runtime that
// reports tokens and limits, and the routes answer with what came of it.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { boot, fakeRuntime, stubFetch, respond, until } from "./helpers.mjs";
import { PRICE_LIST } from "../../src/domain/usage-prices.mjs";

const RESET = "2026-12-08T14:00:00.000Z", WEEK = "2026-12-12T00:00:00.000Z";
const prices = url => (url === PRICE_LIST ? respond(200, { "alpha-large": { input_cost_per_token: 0.001, output_cost_per_token: 0.002 } }, { url }) : undefined);

/** One model call per task; each uses 1,000 tokens in and 500 out ($2) and moves the limits by 4 and 1 points. */
function world({ limits, credits = 0 } = {}) {
  const runtime = fakeRuntime({ answer: () => ({ ok: true }) });
  const state = { session: 10, weekly: 5, reads: 0, credits, resets: [], hold: null };
  const real = runtime.structured;
  runtime.structured = async args => {
    try { return await real(args); }
    finally {
      state.session += 4; state.weekly += 1;
      args.onSpend?.({ provider: "alpha", partial: false, models: [{ model: "alpha-large", input: 1000, cachedInput: 0, cacheWrite: 0, output: 500, costUsd: null }] });
    }
  };
  runtime.providerNames = () => [{ id: "alpha", name: "Alpha" }, { id: "beta", name: "Beta" }];
  runtime.limits = limits || (async id => {
    state.reads++;
    if (id === "beta") return { supported: false, plan: "", windows: [], resetCredits: null, error: "C:\\Users\\someone\\beta.exe said no" };
    return { supported: true, plan: "pro", error: "", resetCredits: state.credits ? { count: state.credits, nextExpiresAt: null } : null, windows: [
      { id: "5h", kind: "session", label: "5-hour limit", minutes: 300, usedPercent: state.session, resetsAt: RESET, scope: "all" },
      { id: "7d", kind: "weekly", label: "Weekly limit", minutes: 10080, usedPercent: state.weekly, resetsAt: WEEK, scope: "all" }
    ] };
  });
  runtime.useResetCredit = async (id, { requestId }) => {
    state.resets.push(requestId);
    if (state.hold) await state.hold;
    if (state.fail) throw new Error("The connection was lost.");
    state.credits--; state.session = 0;
    return "reset";
  };
  const pipelines = { tailor: async (task, ctx) => {
    const r = await ctx.llm.structured({ stage: "tailor", step: "rewording", system: "s", prompt: "p", schema: {}, signal: task.signal });
    if (task.options.ask) await task.wait("pick", {});
    return r.data;
  } };
  return { runtime, state, pipelines };
}
const start = (w, more = {}) => boot({ runtime: w.runtime, pipelines: w.pipelines, fetch: stubFetch(prices), ...more });
const JOB = { id: "j1", company: "Beta Foods", role: "Process Engineer" };
async function run(h, options = {}) {
  const task = h.ctx.engine.start("tailor", { job: JOB, options }, h.ctx.pipelines.tailor);
  await until(() => ["done", "failed", "cancelled"].includes(task.state), "the task");
  return task;
}
const stretches = h => h.ctx.usage.records.stretches().length;

describe("GET /api/usage", () => {
  test("a task is listed with its tokens and cost at once, and its percentage once enough was learned", async () => {
    const w = world(), h = await start(w);
    try {
      h.ctx.store.setSetting("models", { primary: { provider: "alpha", model: "alpha-large" } });
      await run(h);
      await until(() => stretches(h) === 2, "the first stretch");
      let u = (await h.get("/api/usage?days=1")).json.usage;
      assert.equal(u.totals.tokens, 1500);
      assert.equal(u.totals.cost, 2);
      assert.equal(u.tasks[0].company, "Beta Foods");
      assert.equal(u.tasks[0].state, "done");
      assert.equal(u.tasks[0].steps[0].step, "Rewording");
      assert.equal(u.tasks[0].subs[0].session, null);
      for (let i = 2; i <= 6; i++) { h.clock.advance(60000); await run(h); await until(() => stretches(h) === i * 2, `stretch ${i}`); }
      u = (await h.get("/api/usage?days=7")).json.usage;
      assert.equal(u.tasks.length, 6);
      // 4 points and 1 point for each $2 task.
      assert.equal(u.tasks[5].subs[0].session, 4);
      assert.equal(u.tasks[5].subs[0].weekly, 1);
    } finally { await h.cleanup(); }
  });

  test("a task that waited for the user, or was cancelled, teaches nothing", async () => {
    const w = world(), h = await start(w);
    try {
      h.ctx.store.setSetting("models", { primary: { provider: "alpha" } });
      const a = h.ctx.engine.start("tailor", { job: JOB, options: { ask: true } }, w.pipelines.tailor);
      await until(() => a.state === "waiting", "the question");
      a.provide({});
      await until(() => a.state === "done", "the end");
      const b = h.ctx.engine.start("tailor", { job: JOB, options: { ask: true } }, w.pipelines.tailor);
      await until(() => b.state === "waiting", "the question");
      b.cancel();
      await until(() => b.state === "cancelled", "the end");
      await run(h);
      await until(() => stretches(h) === 2, "the plain task's stretch");
      const u = (await h.get("/api/usage?days=1")).json.usage;
      assert.deepEqual(u.tasks.map(t => t.state).sort(), ["cancelled", "done", "done"]);
    } finally { await h.cleanup(); }
  });

  test("a task never waits for a reading that hangs, and ends well when one fails", async () => {
    const w = world({ limits: () => new Promise(() => {}) }), h = await start(w);
    try {
      h.ctx.store.setSetting("models", { primary: { provider: "alpha" } });
      assert.equal((await run(h)).state, "done");
      assert.equal((await h.get("/api/usage?days=30")).json.usage.tasks.length, 1);
    } finally { await h.cleanup(); }
  });

  test("a reading that comes back after the task's call teaches nothing", async () => {
    const w = world(), h = await start(w);
    try {
      h.ctx.store.setSetting("models", { primary: { provider: "alpha" } });
      const real = w.runtime.limits; let first = true, release;
      w.runtime.limits = async id => { const r = await real(id); if (first) { first = false; await new Promise(f => { release = f; }); } return r; };
      await run(h);
      h.clock.advance(1000);
      release();
      await until(async () => { await h.get("/api/usage/limits"); return true; }, "the reading");
      await new Promise(r => setTimeout(r, 50));
      assert.equal(stretches(h), 0);
    } finally { await h.cleanup(); }
  });

  test("with nothing chosen, or only one stage, the subscription last used is still learned from", async () => {
    const w = world(), h = await start(w);
    try {
      h.ctx.store.setSetting("models", { stages: { apply: { provider: "beta" } } });
      await run(h);
      h.clock.advance(60000);
      await run(h);
      await until(() => stretches(h) === 2, "the second task's stretch");
    } finally { await h.cleanup(); }
  });

  test("a database that cannot be written while limits are read stops nothing", async () => {
    const w = world(), h = await start(w);
    const real = h.ctx.store.setMeta;
    try {
      h.ctx.store.setSetting("models", { primary: { provider: "alpha" } });
      h.ctx.store.setMeta = () => { throw new Error("database is locked"); };
      assert.equal((await run(h)).state, "done");
      assert.equal((await h.get("/api/usage/limits")).status, 200);
    } finally { h.ctx.store.setMeta = real; await h.cleanup(); }
  });

  test("a record that cannot be written does not fail the task", async () => {
    const w = world(), h = await start(w);
    try {
      h.ctx.usage.records.addCall = () => { throw new Error("disk full"); };
      assert.equal((await run(h)).state, "done");
      assert.ok(h.logged.some(l => l.includes("disk full")));
    } finally { await h.cleanup(); }
  });

  test("only the ranges the page offers are answered, and only GET", async () => {
    const h = await start(world());
    try {
      assert.equal((await h.get("/api/usage?days=5")).status, 400);
      assert.equal((await h.post("/api/usage", {})).status, 405);
      assert.equal((await h.get("/api/usage")).status, 200);
      assert.equal((await h.phone("GET", "/api/usage")).status, 401);
    } finally { await h.cleanup(); }
  });
});

describe("GET /api/usage/limits", () => {
  test("every provider is answered for, read once in five minutes unless asked again", async () => {
    const w = world(), h = await start(w);
    try {
      const one = (await h.get("/api/usage/limits")).json;
      assert.equal(one.canReset, true);
      assert.deepEqual(one.providers.map(p => [p.id, p.supported]), [["alpha", true], ["beta", false]]);
      await h.get("/api/usage/limits");
      assert.equal(w.state.reads, 2);
      const fresh = (await h.get("/api/usage/limits?refresh=1")).json;
      assert.equal(w.state.reads, 4);
      assert.notEqual(fresh.providers[0].checkedAt, one.providers[0].checkedAt);
    } finally { await h.cleanup(); }
  });
  test("a runtime that cannot read limits gives an empty list", async () => {
    const h = await boot({ runtime: fakeRuntime() });
    try { assert.deepEqual((await h.get("/api/usage/limits")).json.providers, []); } finally { await h.cleanup(); }
  });
});

describe("POST /api/usage/limits/:id/reset", () => {
  const seen = async h => (await h.get("/api/usage/limits")).json.providers[0].checkedAt;
  test("two presses spend one reset, and the limits are read again", async () => {
    const w = world({ credits: 2 }), h = await start(w);
    try {
      let release; w.state.hold = new Promise(r => { release = r; });
      const checkedAt = await seen(h);
      const both = [h.post("/api/usage/limits/alpha/reset", { checkedAt }), h.post("/api/usage/limits/alpha/reset", { checkedAt })];
      await until(() => w.state.resets.length === 1, "the reset");
      setTimeout(release, 50);
      const [a, b] = await Promise.all(both);
      assert.equal(w.state.resets.length, 1);
      assert.equal(a.json.outcome, "reset");
      assert.equal(a.json.limits.windows[0].usedPercent, 0);
      assert.ok(b.status === 200 || b.status === 409);
      assert.equal((await h.post("/api/usage/limits/alpha/reset", { checkedAt })).status, 409, "the page is old now");
      assert.equal(w.state.resets.length, 1);
    } finally { await h.cleanup(); }
  });
  test("a try after a lost answer is the same request", async () => {
    const w = world({ credits: 1 }), h = await start(w);
    try {
      w.state.fail = true;
      const checkedAt = await seen(h);
      assert.equal((await h.post("/api/usage/limits/alpha/reset", { checkedAt })).status, 502);
      w.state.fail = false;
      assert.equal((await h.post("/api/usage/limits/alpha/reset", { checkedAt })).status, 200);
      assert.equal(w.state.resets[0], w.state.resets[1]);
    } finally { await h.cleanup(); }
  });
  test("a try that could not start keeps the request whose answer was lost", async () => {
    const w = world({ credits: 2 }), h = await start(w);
    try {
      const real = w.runtime.useResetCredit, checkedAt = await seen(h), press = () => h.post("/api/usage/limits/alpha/reset", { checkedAt });
      w.state.fail = true; await press();
      w.runtime.useResetCredit = async () => { throw Object.assign(new Error("Not installed."), { kind: "not_installed" }); }; await press();
      w.runtime.useResetCredit = real; w.state.fail = false; await press();
      assert.equal(w.state.resets.length, 2);
      assert.equal(w.state.resets[0], w.state.resets[1]);
    } finally { await h.cleanup(); }
  });
  test("a reading from before the reset is never shown as the one after it", async () => {
    const w = world({ credits: 2 }), h = await start(w);
    try {
      const checkedAt = await seen(h), real = w.runtime.limits; let slow = true, release;
      w.runtime.limits = async id => { const r = await real(id); if (slow && id === "alpha") { slow = false; await new Promise(f => { release = f; }); } return r; };
      const refresh = h.get("/api/usage/limits?refresh=1");
      await until(() => release, "the slow reading");
      const reset = h.post("/api/usage/limits/alpha/reset", { checkedAt });
      await until(() => w.state.resets.length === 1, "the reset");
      release();
      const [{ json }] = [await reset, await refresh];
      assert.equal(json.limits.windows[0].usedPercent, 0);
      assert.equal(json.limits.resetCredits.count, 1);
      assert.equal((await h.get("/api/usage/limits")).json.providers[0].windows[0].usedPercent, 0);
    } finally { await h.cleanup(); }
  });
  test("nothing is spent without a reset to use, a reading, or from another device", async () => {
    const w = world(), h = await start(w);
    try {
      assert.equal((await h.post("/api/usage/limits/alpha/reset", { checkedAt: "x" })).status, 409);
      assert.equal((await h.post("/api/usage/limits/alpha/reset", { checkedAt: await seen(h) })).status, 409);
      assert.equal((await h.post("/api/usage/limits/alpha/reset", {})).status, 400);
      assert.equal((await h.phone("POST", "/api/usage/limits/alpha/reset", { json: { checkedAt: "x" } })).status, 401);
      assert.equal(w.state.resets.length, 0);
    } finally { await h.cleanup(); }
  });
  test("a paired phone sees usage and limits, but no path on the computer, and cannot use a reset", async () => {
    const w = world({ credits: 1 }), h = await start(w);
    try {
      const { code } = (await h.post("/api/pair/start", {})).json;
      const claim = await h.phone("POST", "/api/pair/claim", { json: { code, name: "Phone" } });
      const headers = { cookie: claim.headers["set-cookie"].find(c => /=/.test(c)).split(";")[0] };
      assert.equal((await h.phone("GET", "/api/usage", { headers })).status, 200);
      const l = (await h.phone("GET", "/api/usage/limits", { headers })).json;
      assert.equal(l.canReset, false);
      assert.ok(!JSON.stringify(l).includes("sample"), "a path on the computer was shown");
      const r = await h.phone("POST", "/api/usage/limits/alpha/reset", { headers, json: { checkedAt: l.providers[0].checkedAt } });
      assert.equal(r.status, 403);
      assert.equal(w.state.resets.length, 0);
    } finally { await h.cleanup(); }
  });
});
