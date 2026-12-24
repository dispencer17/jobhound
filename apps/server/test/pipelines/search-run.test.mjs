// The search, end to end: boards in, roles and a run summary out.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { searchPipeline } from "../../src/pipelines/search.mjs";
import { jobIdFor } from "../../src/domain/search-prompts.mjs";
import { gateErrors } from "../../src/domain/validate-jobs.mjs";
import { setup, ghBoard, ghLink, titleIn, plainEnrich, PROFILE, TODAY, T0 } from "./search-helpers.mjs";

const PAY = "Validate pasteurization and shelf life for the pilot line. Pay: $140,000 - $180,000 per year.";
const BOARD = [
  { id: 101, title: "Senior Process Engineer", content: PAY },
  { id: 102, title: "Process Engineer II", content: "Sustain the fillers on the night shift." },
  { id: 103, title: "Process Engineer, Packaging", content: "Aseptic filling for plant-based drinks." },
  { id: 104, title: "Accountant", content: "Close the books each month." }
];
const FIT = { "Senior Process Engineer": 8, "Process Engineer II": 5, "Process Engineer, Packaging": 2 };
const script = {
  extract: a => ({
    title: titleIn(a.prompt), location: "Richmond, VA", remote: false,
    salaryQuote: a.prompt.includes("$140,000 - $180,000") ? "$140,000 - $180,000" : null,
    level: "Senior", tech: ["pasteurization", "CIP"], summary: "Runs pasteurization. Works with the plant team."
  }),
  score: a => ({ rolefit: FIT[titleIn(a.prompt)] ?? 1, note: "Concrete overlap in HACCP.", flags: [] })
};
const idOf = n => jobIdFor(ghLink("acme", n));

describe("a full run", () => {
  test("adds one active role, one for review, and skips one far below the threshold", async t => {
    const h = setup({
      routes: [ghBoard("acme", BOARD)], script,
      settings: { agent: { enabled: true, cadence: "weekly", run_requested: "2026-12-08T09:00:00.000Z", last_run: "2026-12-01T09:00:00.000Z" } }
    });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    // The accountant never reached a model; each of the other three was read
    // and scored in a call of its own — one posting per call (Gate D).
    assert.equal(h.llm.of("extract").length, 3);
    assert.equal(h.llm.of("score").length, 3);
    for (const c of h.llm.of("extract")) assert.equal(c.prompt.match(/^Title: /gm).length, 1);
    assert.ok(!h.llm.calls.some(c => /Accountant/.test(c.prompt)));
    assert.deepEqual([...new Set(h.llm.of("extract").map(c => c.stage))], ["discover"]);
    assert.deepEqual([...new Set(h.llm.of("score").map(c => c.stage))], ["score"]);
    assert.ok(h.llm.calls.every(c => c.signal === h.task.signal));

    const jobs = h.store.listJobs();
    assert.deepEqual(jobs.map(j => j.role).sort(), ["Process Engineer II", "Senior Process Engineer"]);

    const active = h.job(idOf(101));
    assert.equal(active.listing, "active");
    assert.equal(active.company, "Acme");
    assert.equal(active.loc, "Richmond, VA");
    assert.equal(active.source, "agent");
    assert.equal(active.status, "Not applied");
    assert.equal(active.foundDate, TODAY);
    assert.equal(active.verifiedAt, TODAY);
    assert.equal(active.boardPresence, "listed");
    assert.equal(active.scores.rolefit, 8);
    assert.equal(active.why.rolefit.src, active.link);
    assert.deepEqual(active.sources, [{ name: "posting", url: active.link }]);
    // Gate B / C: the pay figure, its verbatim quote and where it came from travel together.
    assert.equal(active.salary, "$140K–$180K (posted)");
    assert.equal(active.salaryQuote, "$140,000 - $180,000");
    assert.equal(active.salarySource, "posted");
    assert.equal(active.scores.comp, 8);
    assert.ok(active.why.comp.note);
    assert.equal(active.review, undefined);
    assert.deepEqual(gateErrors(active), []);

    const review = h.job(idOf(102));
    assert.equal(review.listing, "review");
    assert.equal(review.review.reasons[0].code, "below-fit");
    assert.match(review.review.reasons[0].detail, /5\/10 against your 6\/10/);
    assert.equal(review.review.reasons[0].src, review.link);
    assert.equal(review.review.decision, null);
    assert.equal(review.review.since, TODAY);
    assert.equal(review.salary, undefined);         // no quote → no salary field at all
    assert.equal(review.salarySource, undefined);

    assert.equal(h.job(idOf(103)), null);

    // The run summary, with the field names the app renders today.
    const [entry] = h.runs();
    assert.equal(entry.date, T0);
    assert.equal(entry.added, 1);
    assert.equal(entry.to_review, 1);
    assert.equal(entry.deprecated, 0);
    assert.equal(entry.verified, 0);
    assert.equal(entry.resurrected, 0);
    assert.equal(entry.proposals_filed, 0);
    assert.deepEqual(entry.boards_unreadable, []);
    assert.match(entry.notes, /3 candidates screened/);
    assert.match(entry.notes, /search search-model, ranking rank-model$/);

    // The agent row: stamped, the request cleared, everything else kept.
    assert.deepEqual(h.store.getSetting("agent"), { enabled: true, cadence: "weekly", run_requested: null, last_run: T0 });

    // The task's result is that summary plus counts.
    assert.equal(result.ok, true);
    assert.equal(result.added, 1);
    assert.equal(result.to_review, 1);
    assert.equal(result.notes, entry.notes);
    assert.deepEqual(
      { added: result.counts.added, toReview: result.counts.toReview, candidates: result.counts.candidates, notAFit: result.counts.notAFit, failed: result.counts.failed },
      { added: 1, toReview: 1, candidates: 3, notAFit: 1, failed: 0 });
    assert.match(result.message, /1 role added, 1 for you to decide on/);
    assert.ok(Math.abs(h.task.costUsd - 0.06) < 1e-9);

    // Progress the user reads: plain sentences.
    assert.ok(h.task.said(/^Reading the employers' job boards…$/));
    assert.ok(h.task.said(/^Found 3 new postings worth reading…$/));
    assert.ok(h.task.said(/^Search finished: 1 role added/));
    assert.deepEqual(h.task.phases.at(-1), "done");
    assert.ok(!h.task.said(/research step couldn't be loaded/));
  });

  test("a second run finds nothing new: what was added is not read again", async t => {
    const h = setup({ routes: [ghBoard("acme", BOARD)], script });
    t.after(() => h.close());
    await searchPipeline(h.task, h.ctx);
    const before = h.llm.calls.length;
    h.clock.ms += 7 * 86400000;

    const again = await searchPipeline(h.task, h.ctx);

    // Only the posting that was far below the threshold is read again (nothing
    // was kept of it); the two tracked ones are confirmed by the board alone.
    assert.deepEqual(h.llm.calls.slice(before).map(c => `${c.kind}:${titleIn(c.prompt)}`),
      ["extract:Process Engineer, Packaging", "score:Process Engineer, Packaging"]);
    assert.equal(again.added, 0);
    assert.equal(again.verified, 2);
    assert.equal(h.store.listJobs().length, 2);
    assert.equal(h.runs().length, 2);
    assert.equal(h.runs()[0].date, new Date(h.clock.ms).toISOString());
  });

  test("the run log keeps the ten newest runs", async t => {
    const old = Array.from({ length: 10 }, (_, i) => ({ date: `2026-11-${String(10 + i).padStart(2, "0")}T00:00:00.000Z`, added: i, notes: `run ${i}` }));
    const h = setup({ routes: [ghBoard("acme", BOARD)], script, settings: { agent_log: { runs: old } } });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    const runs = h.runs();
    assert.equal(runs.length, 10);
    assert.equal(runs[0].date, T0);
    assert.deepEqual(runs.slice(1).map(r => r.notes), old.slice(0, 9).map(r => r.notes));
  });

  test("no target titles: a clear message, no model call, no fetch, nothing written", async t => {
    const h = setup({
      profile: { core_skills: ["HACCP"], target_titles: ["  "] }, routes: [ghBoard("acme", BOARD)], script,
      settings: { agent: { enabled: true, run_requested: "2026-12-08T09:00:00.000Z" } }
    });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(result.ok, false);
    assert.match(result.message, /no target job titles yet/);
    assert.match(result.message, /Add the titles/);
    assert.ok(h.task.said(/no target job titles yet/));
    assert.equal(h.llm.calls.length, 0);
    assert.equal(h.fetch.calls.length, 0);
    assert.equal(h.store.listJobs().length, 0);
    assert.equal(h.store.getSetting("agent_log"), null);
    // The request is answered, so it does not start the same search every
    // hour; last_run is not stamped, because nothing ran.
    assert.deepEqual(h.store.getSetting("agent"), { enabled: true, run_requested: null });
  });

  // "Run now" (POST /api/tasks) runs whether or not the scheduled search was
  // ever set up. With no agent setting the app shows the schedule as off; the
  // row this run writes must not quietly switch it on (the scheduler reads a
  // row without `enabled` as on).
  test("a run with no agent setting records itself without switching the scheduled search on", async t => {
    const h = setup({ routes: [ghBoard("acme", BOARD)], script });
    t.after(() => h.close());
    assert.equal(h.store.getSetting("agent"), null);
    const result = await searchPipeline(h.task, h.ctx);
    assert.equal(result.ok, true);
    assert.deepEqual(h.store.getSetting("agent"), { enabled: false, run_requested: null, last_run: T0 });
  });

  test("a run with an agent setting that has no enabled flag leaves it that way", async t => {
    const h = setup({ routes: [ghBoard("acme", BOARD)], script, settings: { agent: { cadence: "daily" } } });
    t.after(() => h.close());
    await searchPipeline(h.task, h.ctx);
    assert.deepEqual(h.store.getSetting("agent"), { cadence: "daily", run_requested: null, last_run: T0 });
  });

  test("no profile at all is the same message — and needs no model to say it", async t => {
    const h = setup({ profile: null });
    t.after(() => h.close());
    const result = await searchPipeline(h.task, { ...h.ctx, llm: undefined });
    assert.equal(result.ok, false);
    assert.equal(h.store.getSetting("agent"), null);
  });
});

describe("what a run may add", () => {
  test("at most max_new_roles_per_run, best fit first; the rest are named in the run log", async t => {
    const board = Array.from({ length: 5 }, (_, i) => ({ id: 200 + i, title: `Process Engineer ${i}` }));
    const h = setup({
      profile: { ...PROFILE, run: { ...PROFILE.run, max_new_roles_per_run: 2 } },
      routes: [ghBoard("acme", board)],
      script: { score: a => ({ rolefit: 6 + Number(titleIn(a.prompt).slice(-1)), note: "n", flags: [] }) }
    });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.deepEqual(h.store.listJobs().map(j => j.role).sort(), ["Process Engineer 3", "Process Engineer 4"]);
    assert.equal(result.added, 2);
    assert.equal(result.counts.heldBack, 3);
    assert.match(result.notes, /held back 3 role\(s\): Acme — Process Engineer 2/);
    assert.match(result.notes, /over this run's limit/);
  });

  test("a model's warning flags, an avoid match, a place off the list and pay under the floor each ask first", async t => {
    const board = [
      { id: 301, title: "Process Engineer, Flagged" },
      { id: 302, title: "Process Engineer, Contract" },
      { id: 303, title: "Process Engineer, Cheap", content: "Salary: $60,000 - $80,000 a year." },
      { id: 304, title: "Process Engineer, Elsewhere" }
    ];
    const h = setup({
      profile: { ...PROFILE, avoid: ["contract"] },
      routes: [ghBoard("acme", board)],
      script: {
        extract: a => ({
          title: titleIn(a.prompt), location: /Elsewhere/.test(a.prompt) ? "Omaha, NE" : "Richmond, VA", remote: false,
          salaryQuote: a.prompt.includes("$60,000 - $80,000") ? "$60,000 - $80,000" : null, level: "", tech: [], summary: "s"
        }),
        score: a => ({ rolefit: 9, note: "n", flags: /Flagged/.test(a.prompt) ? ["night shifts", "onsite only", "travel 50%", "a fourth"] : [] })
      }
    });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    const codes = n => h.job(idOf(n))?.review?.reasons.map(r => r.code);
    assert.deepEqual(codes(301), ["hard-requirement"]);
    assert.deepEqual(h.job(idOf(301)).flags, ["night shifts", "onsite only", "travel 50%"]);
    // The prefilter already drops an avoid word in the TITLE, so "Contract" never gets this far.
    assert.equal(h.job(idOf(302)), null);
    assert.deepEqual(codes(303), ["comp-below-floor"]);
    assert.match(h.job(idOf(303)).review.reasons[0].detail, /tops out at \$80K, under your \$100K floor/);
    assert.deepEqual(codes(304), ["location-outside"]);
    assert.equal(h.job(idOf(304)).loc, "Omaha, NE");
  });

  test("a pay figure that is not in the posting's text is not written down", async t => {
    const h = setup({
      routes: [ghBoard("acme", [{ id: 401, title: "Process Engineer", content: "No pay is stated here." }])],
      script: { extract: a => ({ title: titleIn(a.prompt), location: "Richmond, VA", remote: false, salaryQuote: "$155,000 - $190,000", level: "", tech: [], summary: "s" }) }
    });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    const job = h.job(idOf(401));
    assert.equal(job.listing, "active");
    assert.equal(job.salary, undefined);
    assert.equal(job.salaryQuote, undefined);
    assert.equal(job.salarySource, undefined);
    assert.equal(job.scores.comp, undefined);
    assert.ok(h.task.said(/pay figure the model gave isn't in the posting's text/));
  });

  test("a role the user said no to is never read or added again", async t => {
    const h = setup({
      routes: [ghBoard("acme", [{ id: 501, title: "Process Engineer, Dismissed" }, { id: 502, title: "Process Engineer, Deleted" }, { id: 503, title: "Process Engineer, Archived" }])],
      // 501: only the decision is on file (the job row is long gone).
      settings: { decisions: { items: [{ id: idOf(501), decision: "dismissed", company: "Acme", role: "Process Engineer, Dismissed" }], proposals: [] } },
      jobs: [
        // 503: dismissed in the app — kept as a deprecated row with the user's decision on it.
        { id: idOf(503), company: "Acme", role: "Process Engineer, Archived", link: ghLink("acme", 503), listing: "deprecated", deprecatedReason: "not for me",
          review: { reasons: [], decision: "dismissed", decidedBy: "user", decidedAt: "2026-11-01" } },
        { id: "gone", company: "Acme", role: "Process Engineer, Deleted", link: ghLink("acme", 502), listing: "active" }
      ]
    });
    t.after(() => h.close());
    // 502: the user deleted it; only a tombstone is left.
    h.store.upsertJobs([{ id: "gone", company: "Acme", role: "Process Engineer, Deleted", link: ghLink("acme", 502), listing: "active", deleted: true }]);
    const archivedBefore = h.store.getJobRow(idOf(503));

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(h.llm.calls.length, 0);
    assert.equal(result.added, 0);
    assert.equal(result.verified, 0);
    assert.deepEqual(h.store.listJobs().map(j => j.id), [idOf(503)]);
    // Never re-checked: the dismissed row is byte for byte what it was.
    assert.deepEqual(h.store.getJobRow(idOf(503)), archivedBefore);
    assert.equal(h.store.getJobRow("gone").deleted, true);
    assert.ok(!h.fetch.calls.some(c => /jobs\/50[123]$/.test(c.url)));
  });
});

describe("research and gate checks on the roles being added", () => {
  const one = [{ id: 601, title: "Process Engineer" }];

  test("each role being added is researched — and only those", async t => {
    const enrich = plainEnrich();
    enrich.enrichJob = async function (job, { ctx, task, profile }) {
      this.calls.push(job.role);
      assert.equal(typeof ctx.llm.structured, "function");
      assert.equal(profile.target_titles[0], "Process Engineer");
      assert.ok(task.signal);
      return { ...job, scores: { ...job.scores, wlb: 7 }, why: { ...job.why, wlb: { note: "Glassdoor 3.9 work-life balance.", src: "https://example.com/g" } } };
    };
    const h = setup({ routes: [ghBoard("acme", BOARD)], script, enrich });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    assert.deepEqual(enrich.calls.sort(), ["Process Engineer II", "Senior Process Engineer"]);
    assert.equal(h.job(idOf(101)).scores.wlb, 7);
    assert.equal(h.job(idOf(101)).listing, "active");
  });

  test("research that throws is logged and the role is added without it", async t => {
    const enrich = plainEnrich();
    enrich.enrichJob = async () => { throw new Error("the metro lookup fell over"); };
    const h = setup({ routes: [ghBoard("acme", one)], enrich });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(result.added, 1);
    assert.equal(h.job(idOf(601)).listing, "active");
    assert.ok(h.task.said(/Couldn't research Acme any further \(the metro lookup fell over\)/));
  });

  test("a new role that fails a hard gate goes to review with the reason, not into the list as fact", async t => {
    const enrich = plainEnrich();
    // Gate G: a location field that is an impression, not a measurement.
    enrich.enrichJob = async job => ({ ...job, loc_: { col: "broadly mid-market for a metro of its size" } });
    const h = setup({ routes: [ghBoard("acme", one)], enrich });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    const job = h.job(idOf(601));
    assert.equal(job.listing, "review");
    assert.equal(job.review.reasons[0].code, "ambiguous-field");
    assert.match(job.review.reasons[0].detail, /couldn't confirm the location figures/);
    assert.match(job.review.reasons[0].detail, /loc_\.col/);
    assert.equal(job.review.reasons[0].src, job.link);
    assert.equal(job.review.decision, null);
    assert.equal(result.added, 0);
    assert.equal(result.to_review, 1);
    assert.ok(h.task.said(/needs your call: couldn't confirm the location figures/));
  });

  test("a role already headed for review keeps its own reason beside the gate's", async t => {
    const enrich = plainEnrich();
    enrich.enrichJob = async job => ({ ...job, loc_: { rent: "attainable" } });
    const h = setup({ routes: [ghBoard("acme", one)], enrich, script: { score: { rolefit: 5, note: "n", flags: [] } } });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    assert.deepEqual(h.job(idOf(601)).review.reasons.map(r => r.code), ["ambiguous-field", "below-fit"]);
  });

  test("corrections are settled first, saved, and the rest of the run builds on them", async t => {
    const tracked = { id: "t1", company: "Acme", role: "Old Title", link: ghLink("acme", 101), listing: "active" };
    const enrich = plainEnrich();
    let sawJobs = null;
    enrich.resolveCorrections = async ({ jobs, ctx, task }) => {
      sawJobs = jobs.map(j => j.id);
      assert.ok(ctx.store && task.signal);
      return { changed: [{ ...jobs[0], role: "Senior Process Engineer", dataHistory: [{ date: TODAY, field: "role", from: "Old Title", to: "Senior Process Engineer", reason: "you corrected it" }] }], resolved: 1 };
    };
    const h = setup({ routes: [ghBoard("acme", [BOARD[0]])], jobs: [tracked], enrich });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.deepEqual(sawJobs, ["t1"]);
    const job = h.job("t1");
    assert.equal(job.role, "Senior Process Engineer");       // the correction survived the liveness write
    assert.equal(job.dataHistory.length, 1);
    assert.equal(job.lastVerified, TODAY);
    assert.equal(result.verified, 1);
    assert.ok(h.task.said(/^Settled 1 correction you filed\.$/));
  });

  test("a correction the corrections step already saved is not saved a second time", async t => {
    const tracked = { id: "t1", company: "Acme", role: "Old Title", link: ghLink("acme", 101), listing: "active" };
    const enrich = plainEnrich();
    let h;
    // What pipelines/enrich.mjs really does: it saves each corrected job itself
    // and puts the saved copy in the list it was handed.
    enrich.resolveCorrections = async ({ jobs }) => {
      const fixed = { ...jobs[0], role: "Senior Process Engineer" };
      const row = h.store.upsertJobs([fixed]).applied[0];
      jobs[0] = { ...fixed, updated_at: row.updated_at };
      return { changed: [jobs[0]], resolved: 1 };
    };
    h = setup({ routes: [ghBoard("acme", [BOARD[0]])], jobs: [tracked], enrich });
    t.after(() => h.close());
    const writes = [];
    h.store.on("job", row => writes.push(row.id));

    const result = await searchPipeline(h.task, h.ctx);

    // Its own save, then this run's re-check — no third copy in between.
    assert.equal(writes.filter(id => id === "t1").length, 2);
    assert.equal(h.job("t1").role, "Senior Process Engineer");
    assert.equal(result.verified, 1);
  });

  test("a correction that would add a data problem is not saved — even when the list it was handed was changed in place", async t => {
    const tracked = { id: "t1", company: "Acme", role: "Process Engineer", link: ghLink("acme", 101), listing: "active" };
    const enrich = plainEnrich();
    enrich.resolveCorrections = async ({ jobs }) => {
      jobs[0] = { ...jobs[0], salary: "$155K–$190K" };     // Gate B: a pay figure with no word on where it came from
      return { changed: [jobs[0]], resolved: 1 };
    };
    const h = setup({ routes: [ghBoard("acme", [BOARD[0]])], jobs: [tracked], enrich });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(h.job("t1").salary, undefined);
    assert.equal(h.job("t1").lastVerified, TODAY);            // the re-check still landed, on the stored copy
    assert.equal(result.verified, 1);
    assert.ok(h.task.said(/^A correction to Acme — Process Engineer was not saved: it would have broken a data check \(salary "\$155K–\$190K" has no salarySource\)\.$/));
  });

  test("corrections that throw are logged and the run carries on", async t => {
    const enrich = plainEnrich();
    enrich.resolveCorrections = async () => { throw new Error("inbox unreadable"); };
    const h = setup({ routes: [ghBoard("acme", one)], enrich });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(result.added, 1);
    assert.ok(h.task.said(/corrections couldn't be worked through this time \(inbox unreadable\)/));
  });
});

describe("profile proposals", () => {
  test("a pattern in the decision history is filed as a proposal, never applied", async t => {
    const kept = i => ({ id: `k${i}`, decision: "accepted", company: `Co${i}`, role: "Process Engineer", rolefit: 4 });
    const h = setup({
      routes: [ghBoard("acme", [{ id: 701, title: "Accountant" }])],
      settings: { decisions: { items: [kept(1), kept(2), kept(3)], proposals: [{ id: "old", kind: "location", decision: "declined" }] } }
    });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    const decisions = h.store.getSetting("decisions");
    assert.equal(result.proposals_filed, 1);
    assert.deepEqual(decisions.proposals.map(p => p.kind), ["min_fit", "location"]);
    assert.equal(decisions.proposals[0].id, `pr-fit-${TODAY}`);
    assert.equal(decisions.items.length, 3);
    assert.equal(h.store.getSetting("profile").run.min_fit_to_add, 6);     // proposed, not applied
  });
});

describe("which models the run log names", () => {
  test("nothing answered: the settings' choice, from llm.describe()", async t => {
    const h = setup({ routes: [ghBoard("acme", [{ id: 801, title: "Accountant" }])] });
    t.after(() => h.close());
    h.llm.describe = () => ({ primary: { provider: "p", model: "everyday", effort: "" }, stages: { discover: { provider: "p", model: "finder", effort: "" }, score: null } });

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(h.llm.calls.length, 0);
    assert.match(result.notes, /· search finder, ranking everyday$/);
  });

  test("nothing answered and nothing chosen: the run log says the default model, not \"none\"", async t => {
    const h = setup({ routes: [ghBoard("acme", [{ id: 801, title: "Accountant" }])] });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.match(result.notes, /· search default model, ranking default model$/);
  });

  test("a task's own model choice is passed on as the override", async t => {
    const h = setup({ routes: [ghBoard("acme", [BOARD[0]])], script, options: { model: "p:special" } });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    assert.ok(h.llm.calls.length > 0);
    assert.ok(h.llm.calls.every(c => c.override === "p:special"));
  });
});
