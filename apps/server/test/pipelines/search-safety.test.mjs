// What must hold when things go wrong: a failed model call, a cancel, a
// provider that is signed out — and the limit on calls in flight.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { searchPipeline, mapLimit, MODEL_CALLS_AT_ONCE } from "../../src/pipelines/search.mjs";
import { jobIdFor } from "../../src/domain/search-prompts.mjs";
import { createDocuments } from "../../src/core/documents.mjs";
import { resolvePaths, ensurePaths } from "../../src/core/paths.mjs";
import { createEngine, TaskCancelled } from "../../src/tasks/engine.mjs";
import { setup, ghBoard, ghLink, titleIn, plainEnrich, reply, turn, settle, PROFILE, T0 } from "./search-helpers.mjs";

const many = n => Array.from({ length: n }, (_, i) => ({ id: 100 + i, title: `Process Engineer ${i}` }));
const idOf = n => jobIdFor(ghLink("acme", n));
const cancelled = err => err instanceof TaskCancelled && err.cancelled === true;

// Everything a run could have written.
const written = h => ({
  jobs: h.store.listJobRows(),
  log: h.store.getSetting("agent_log"),
  agent: h.store.getSetting("agent"),
  decisions: h.store.getSetting("decisions"),
  boards: h.store.getSetting("discovered_boards")
});

describe("one posting the model can't process", () => {
  test("is counted and skipped; the rest of the run lands", async t => {
    const h = setup({
      routes: [ghBoard("acme", many(4))],
      script: { score: a => { if (/Process Engineer 2/.test(a.prompt)) throw new Error("the answer was cut off"); return { rolefit: 8, note: "n", flags: [] }; } }
    });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.deepEqual(h.store.listJobs().map(j => j.role).sort(), ["Process Engineer 0", "Process Engineer 1", "Process Engineer 3"]);
    assert.equal(result.added, 3);
    assert.equal(result.counts.failed, 1);
    assert.match(result.notes, /1 posting\(s\) the model couldn't process this run \(first problem: the answer was cut off\)/);
    assert.ok(h.task.said(/^Couldn't finish Process Engineer 2 at Acme this time \(the answer was cut off\)\. It will be tried again on the next search\.$/));
    assert.equal(h.runs().length, 1);
  });

  test("a failed read is skipped before any scoring is asked of it", async t => {
    const h = setup({
      routes: [ghBoard("acme", many(2))],
      script: { extract: a => { if (/Engineer 0/.test(a.prompt)) throw new Error("refused"); return { title: titleIn(a.prompt), location: "Richmond, VA", remote: false, salaryQuote: null, level: "", tech: [], summary: "s" }; } }
    });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.deepEqual(h.llm.of("score").map(c => titleIn(c.prompt)), ["Process Engineer 1"]);
    assert.equal(result.added, 1);
    assert.equal(result.counts.failed, 1);
  });

  test("an answer that is not a score is a failure, not a zero", async t => {
    const h = setup({ routes: [ghBoard("acme", many(1))], script: { score: { rolefit: "high", note: "", flags: [] } } });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(h.store.listJobs().length, 0);
    assert.equal(result.counts.failed, 1);
  });

  test("a score of null or blank is a failure too — never read as zero", async t => {
    const h = setup({
      routes: [ghBoard("acme", many(3))],
      script: { score: a => ({ rolefit: /Engineer 0/.test(a.prompt) ? null : /Engineer 1/.test(a.prompt) ? "  " : true, note: "", flags: [] }) }
    });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(h.store.listJobs().length, 0);
    assert.equal(result.counts.failed, 3);
    assert.equal(result.counts.notAFit, 0);
  });

  test("a provider that is signed out is asked once, and said once — then the run finishes without it", async t => {
    const signedOut = Object.assign(new Error("You are signed out of your AI plan. Sign in again from Settings."), { kind: "auth" });
    const tracked = { id: "t1", company: "Acme", role: "Process Engineer 0", link: ghLink("acme", 100), listing: "active" };
    const h = setup({ routes: [ghBoard("acme", many(6))], jobs: [tracked], script: { extract: () => { throw signedOut; } } });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    // Three calls were already in flight when the first one failed; nothing after that.
    assert.equal(h.llm.of("extract").length, MODEL_CALLS_AT_ONCE);
    assert.equal(h.llm.of("score").length, 0);
    assert.equal(h.task.lines.filter(l => /signed out/.test(l)).length, 1);
    assert.ok(h.task.said(/^The AI model can't be used right now: You are signed out of your AI plan\./));
    // What needs no model still happened and was written.
    assert.equal(result.verified, 1);
    assert.equal(result.added, 0);
    assert.equal(result.counts.failed, 5);
    assert.equal(h.runs().length, 1);
  });

  test("a web search that fails is reported and the boards' finds still land", async t => {
    const h = setup({
      profile: { ...PROFILE, run: { min_fit_to_add: 6 } },          // web search on
      routes: [ghBoard("acme", many(1))],
      script: { web: () => { throw new Error("search is unavailable"); } }
    });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(h.llm.of("web").length, 1);
    assert.equal(result.added, 1);
    assert.match(result.notes, /the web search didn't work \(search is unavailable\)/);
    assert.ok(h.task.said(/web search for employers beyond your list didn't work this time \(search is unavailable\)/));
  });
});

describe("at most three model calls in flight", () => {
  test("mapLimit never runs more than its limit, keeps order, and uses the whole limit", async () => {
    let inFlight = 0, max = 0;
    const out = await mapLimit([5, 4, 3, 2, 1, 0, 6, 7], 3, async n => {
      inFlight++; max = Math.max(max, inFlight);
      for (let i = 0; i < n; i++) await turn();
      inFlight--;
      return n * 2;
    });
    assert.deepEqual(out, [10, 8, 6, 4, 2, 0, 12, 14]);
    assert.equal(max, 3);
  });

  test("mapLimit: the first error stops new work and is the one rethrown", async () => {
    const started = [];
    await assert.rejects(mapLimit([1, 2, 3, 4, 5, 6], 2, async n => {
      started.push(n);
      if (n === 2) throw new Error("two");
      await turn();
      await turn();
      return n;
    }), /^Error: two$/);
    assert.deepEqual(started, [1, 2]);
  });

  test("mapLimit: nothing to do, and a limit that makes no sense", async () => {
    assert.deepEqual(await mapLimit([], 3, async () => 1), []);
    assert.deepEqual(await mapLimit([1, 2], 0, async n => n), [1, 2]);
    assert.deepEqual(await mapLimit([1, 2], NaN, async n => n), [1, 2]);
  });

  test("a whole run — second opinions, web search, reading, scoring — never exceeds three", async t => {
    const BLOCKS = "https://careers.umbrella.example/search/job/x-";
    const blockedJobs = [1, 2, 3, 4, 5].map(n => ({ id: `b${n}`, company: "Umbrella", role: `Role ${n}`, link: `${BLOCKS}${n}`, listing: "active" }));
    const h = setup({
      profile: { ...PROFILE, run: { min_fit_to_add: 6 } },          // web search on
      routes: [ghBoard("acme", many(9)), url => (url.startsWith(BLOCKS) ? reply(403, "no", { type: "text/html" }) : undefined)],
      jobs: blockedJobs
    });
    t.after(() => h.close());
    assert.equal(MODEL_CALLS_AT_ONCE, 3);

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(h.llm.of("blocked").length, 5);
    assert.equal(h.llm.of("web").length, 1);
    assert.equal(h.llm.of("extract").length, 9);
    assert.equal(h.llm.of("score").length, 9);
    assert.equal(h.llm.maxInFlight, 3);                      // the limit is reached, and never passed
    assert.equal(result.added, 9);
  });

  test("research on the roles being added runs one role at a time", async t => {
    const enrich = plainEnrich();
    let inFlight = 0, max = 0;
    enrich.enrichJob = async job => { inFlight++; max = Math.max(max, inFlight); await turn(); await turn(); inFlight--; return job; };
    const h = setup({ routes: [ghBoard("acme", many(5))], enrich });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    assert.equal(max, 1);
  });
});

describe("cancel", () => {
  const tracked = { id: "t1", company: "Acme", role: "Process Engineer 0", link: ghLink("acme", 100), listing: "active" };

  test("mid-run, while postings are being read: stops promptly and writes nothing", async t => {
    let h;
    const never = new Promise(() => {});
    h = setup({
      routes: [ghBoard("acme", many(8))], jobs: [tracked],
      settings: { agent: { enabled: true, run_requested: "2026-12-08T09:00:00.000Z" } },
      // The second posting's read cancels the task and then never answers.
      script: { extract: (a, call) => { if (h.llm.of("extract").indexOf(call) === 1) { h.task.cancel(); return never; } return never; } }
    });
    t.after(() => h.close());
    const before = written(h);

    await assert.rejects(searchPipeline(h.task, h.ctx), cancelled);

    const calls = h.llm.calls.length;
    await settle();
    assert.equal(h.llm.calls.length, calls);                 // nothing new was started after the cancel
    assert.ok(calls <= MODEL_CALLS_AT_ONCE);
    // Not the tracked role's re-check, not a run summary, not the stamp.
    assert.deepEqual(written(h), before);
    assert.equal(h.store.getSetting("agent").run_requested, "2026-12-08T09:00:00.000Z");
  });

  test("while the boards are being read", async t => {
    let h;
    h = setup({ routes: [url => { if (url.includes("/boards/acme/")) h.task.cancel(); return undefined; }, ghBoard("acme", many(3))], jobs: [tracked] });
    t.after(() => h.close());
    const before = written(h);

    await assert.rejects(searchPipeline(h.task, h.ctx), cancelled);

    assert.equal(h.llm.calls.length, 0);
    assert.deepEqual(written(h), before);
    assert.ok(!h.task.said(/couldn't be read this time/));    // a cancel is not "the board failed"
  });

  test("while a tracked posting is being checked", async t => {
    let h;
    const gone = { id: "t9", company: "Acme", role: "Gone", link: ghLink("acme", 999), listing: "active" };
    h = setup({ routes: [url => { if (url.endsWith("/jobs/999")) h.task.cancel(); return undefined; }, ghBoard("acme", many(3))], jobs: [gone] });
    t.after(() => h.close());
    const before = written(h);

    await assert.rejects(searchPipeline(h.task, h.ctx), cancelled);

    assert.equal(h.llm.calls.length, 0);
    assert.deepEqual(written(h), before);                    // above all: not written down as "couldn't read"
  });

  test("while the web search is out", async t => {
    let h;
    h = setup({
      profile: { ...PROFILE, run: { min_fit_to_add: 6 } },
      routes: [ghBoard("acme", many(3))], jobs: [tracked],
      script: { web: () => { h.task.cancel(); return new Promise(() => {}); } }
    });
    t.after(() => h.close());
    const before = written(h);

    await assert.rejects(searchPipeline(h.task, h.ctx), cancelled);

    assert.equal(h.llm.of("extract").length, 0);
    assert.deepEqual(written(h), before);
  });

  test("while a role is being researched, and while corrections are being settled", async t => {
    for (const step of ["enrichJob", "resolveCorrections"]) {
      let h;
      const enrich = plainEnrich();
      enrich[step] = () => { h.task.cancel(); return new Promise(() => {}); };
      h = setup({ routes: [ghBoard("acme", many(2))], jobs: [tracked], enrich });
      const before = written(h);

      await assert.rejects(searchPipeline(h.task, h.ctx), cancelled, step);

      assert.deepEqual(written(h), before, step);
      h.close();
    }
  });

  test("a task cancelled before it starts does nothing at all", async t => {
    const h = setup({ routes: [ghBoard("acme", many(2))], jobs: [tracked] });
    t.after(() => h.close());
    h.task.cancel();

    await assert.rejects(searchPipeline(h.task, h.ctx), cancelled);

    assert.equal(h.fetch.calls.length, 0);
    assert.equal(h.llm.calls.length, 0);
  });

  test("the pause between requests ends at once on cancel (the real timer, not the test's)", async t => {
    let h;
    h = setup({ routes: [url => { if (url.includes("/boards/acme/")) queueMicrotask(() => h.task.cancel()); return undefined; }, ghBoard("acme", many(1))] });
    t.after(() => h.close());
    delete h.ctx.search.sleep;                               // pollBoards now waits 1.5 s after each board — unless cancelled

    const started = Date.now();
    await assert.rejects(searchPipeline(h.task, h.ctx), cancelled);
    assert.ok(Date.now() - started < 1000);
  });
});

describe("through the real task engine", () => {
  function withEngine(t, h) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jh-"));
    const paths = ensurePaths(resolvePaths(root));
    const engine = createEngine({ store: h.store, documents: createDocuments(paths.documents, { now: h.now }), paths, now: h.now, log: () => {} });
    engine.setContext(h.ctx);
    // Flush before the database closes, and close it before the folder goes.
    t.after(() => { engine.flush(); h.close(); fs.rmSync(root, { recursive: true, force: true }); });
    return engine;
  }
  const until = async check => { for (let i = 0; i < 500 && !check(); i++) await turn(); assert.ok(check(), "timed out"); };

  test("the task ends done, and its result is the run summary", async t => {
    const h = setup({ routes: [ghBoard("acme", many(2))] });
    const engine = withEngine(t, h);

    const task = engine.start("search", { options: {} }, searchPipeline);
    await until(() => task.state !== "running" && task.state !== "queued");

    assert.equal(task.state, "done");
    assert.equal(task.result.added, 2);
    assert.equal(task.result.date, T0);
    assert.equal(task.result.notes, h.runs()[0].notes);
    assert.ok(Math.abs(task.costUsd - 0.04) < 1e-9);
    assert.ok(task.progress.some(p => /^Found 2 new postings worth reading…$/.test(p.line)));
    assert.deepEqual(JSON.parse(JSON.stringify(task.toJSON(true))).result.counts.added, 2);
  });

  test("cancelling it ends cancelled, with nothing written", async t => {
    let task;
    const h = setup({ routes: [ghBoard("acme", many(4))], script: { extract: () => { task.cancel(); return new Promise(() => {}); } } });
    const engine = withEngine(t, h);

    task = engine.start("search", { options: {} }, searchPipeline);
    await until(() => task.state !== "running" && task.state !== "queued");

    assert.equal(task.state, "cancelled");
    assert.equal(h.store.listJobs().length, 0);
    assert.equal(h.store.getSetting("agent_log"), null);
    assert.equal(idOf(100).startsWith("ag-"), true);
  });
});
