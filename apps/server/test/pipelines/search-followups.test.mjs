// The search: follow-up cases, each describe naming the problem it closes. Same fakes as the other search
// tests: a real store on an in-memory database, a clock the test owns, a
// stubbed fetch and a scripted model. No network, no real model, no waiting.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { searchPipeline } from "../../src/pipelines/search.mjs";
import { jobIdFor, isDue } from "../../src/domain/search-prompts.mjs";
import { gateErrors } from "../../src/domain/validate-jobs.mjs";
import { setup, fakeTask, ghBoard, ghLink, reply, T0, TODAY } from "./search-helpers.mjs";
import { acme, metroFacts, kindOf, SETUP } from "./enrich-helpers.mjs";

const HOUR = 3600000;
const DAY = 24 * HOUR;
const idOf = n => jobIdFor(ghLink("acme", n));
const QUIET = [{ id: 1, title: "Accountant" }];
const tracked = (id, n, extra = {}) => ({ id, company: "Acme", role: `Process Engineer ${n}`, link: ghLink("acme", n), listing: "active", ...extra });
const api = n => `https://boards-api.greenhouse.io/v1/boards/acme/jobs/${n}`;
const down = url => (url.endsWith("/boards/acme/jobs?content=true") ? reply(500, "down", { type: "text/plain" }) : undefined);
const busy = n => url => (url === api(n) ? reply(500, "busy", { type: "text/plain" }) : undefined);
const at = ms => new Date(ms).toISOString();

// One more search on the same store, with a fresh task so its lines are its own.
async function again(h) {
  const task = fakeTask();
  const result = await searchPipeline(task, h.ctx);
  return { task, result };
}

describe("strikes need time between them", () => {
  test("a posting that is gone twice within the hour is asked about once, and removed only on a check 20 hours on", async t => {
    const h = setup({ routes: [down], jobs: [tracked("t1", 301)] });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);
    assert.equal(h.job("t1").listing, "review");
    assert.equal(h.job("t1").review.reasons[0].code, "dead-1");
    assert.equal(h.job("t1").deadStrikes, 1);
    assert.equal(h.job("t1").lastStrikeAt, T0);

    h.clock.ms += HOUR;                       // a second search in the same hour: an outage, not news
    const second = await again(h);
    assert.equal(h.job("t1").listing, "review");
    assert.equal(h.job("t1").deadStrikes, 1, "not counted again so soon");
    assert.equal(h.job("t1").lastStrikeAt, T0);
    assert.equal(second.result.deprecated, 0);
    assert.ok(second.task.said(/1 tracked role couldn't be confirmed this time, but its last failed check was less than 20 hours ago, so it was not counted again yet\./),
      second.task.lines.join("\n"));

    h.clock.ms += 20 * HOUR;                  // the next day: this one counts
    const third = await again(h);
    assert.equal(h.job("t1").listing, "deprecated");
    assert.equal(h.job("t1").deadStrikes, 2);
    assert.equal(third.result.deprecated, 1);
  });

  test("three unreadable checks in one afternoon do not send a role to Needs your input", async t => {
    const h = setup({ routes: [down, busy(302)], jobs: [tracked("t2", 302, { unreadableStrikes: 2, lastStrikeAt: at(Date.parse(T0) - 2 * HOUR) })] });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);
    assert.equal(h.job("t2").listing, "active");
    assert.equal(h.job("t2").unreadableStrikes, 2);

    h.clock.ms += 19 * HOUR;                  // 21 hours after the last counted one
    await again(h);
    const job = h.job("t2");
    assert.equal(job.listing, "review");
    assert.equal(job.unreadableStrikes, 3);
    assert.equal(job.review.reasons[0].code, "unverified-link");
    assert.match(job.review.reasons[0].detail, /at least 20 hours apart/);
  });

  test("a page that loads again clears the strikes and the time of the last one", async t => {
    const h = setup({
      routes: [ghBoard("acme", [{ id: 303, title: "Process Engineer 303" }])],
      jobs: [tracked("t3", 303, { unreadableStrikes: 2, lastStrikeAt: at(Date.parse(T0) - HOUR) })]
    });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    assert.deepEqual([h.job("t3").unreadableStrikes, h.job("t3").lastStrikeAt], [0, ""]);
  });
});

describe("a re-check of a removed role that changes nothing writes nothing", () => {
  test("its updated_at stays put, so the 60 days it is re-checked for can run out", async t => {
    const tenDaysAgo = at(Date.parse(T0) - 10 * DAY);
    const h = setup({
      start: tenDaysAgo,
      routes: [ghBoard("acme", QUIET)],
      jobs: [tracked("t4", 304, { listing: "deprecated", deprecatedReason: "removed from the employer's board and the posting is gone", deadStrikes: 1 })]
    });
    t.after(() => h.close());
    h.clock.ms = Date.parse(T0);
    const before = h.store.getJobRow("t4");
    assert.equal(before.updated_at, tenDaysAgo);

    const result = await searchPipeline(h.task, h.ctx);

    assert.ok(h.fetch.calls.some(c => c.url === api(304)), "it was re-checked");
    assert.deepEqual(h.store.getJobRow("t4"), before);
    assert.equal(result.deprecated, 0, "not counted as removed again");
  });
});

describe("\"Run now\" pressed during a search is not lost", () => {
  const board = ghBoard("acme", [{ id: 93, title: "Process Engineer" }]);

  test("a request made while the search ran stays standing, and the search is due again at once", async t => {
    let h;
    let pressed = "";
    h = setup({
      routes: [board],
      settings: { agent: { enabled: true, cadence: "weekly", run_requested: "2026-12-08T09:59:00.000Z" } },
      script: {
        score: () => {
          // Twenty minutes in, the user presses Run now again.
          h.clock.ms += 20 * 60000;
          pressed = h.now().toISOString();
          h.store.updateSetting("agent", a => ({ ...a, run_requested: pressed }), {});
          return { rolefit: 8, note: "n", flags: [] };
        }
      }
    });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    const agent = h.store.getSetting("agent");
    assert.equal(agent.last_run, T0, "stamped with the time the search started reading");
    assert.equal(agent.run_requested, pressed);
    assert.equal(isDue(agent, h.now), true, "the scheduler starts the follow-up as soon as this one ends");
    assert.equal(h.runs()[0].date, at(Date.parse(T0) + 20 * 60000), "the run summary is still dated when it finished");
  });

  test("the request the search answered is cleared", async t => {
    const h = setup({ routes: [board], settings: { agent: { enabled: true, run_requested: "2026-12-08T09:59:00.000Z" } } });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    assert.deepEqual(h.store.getSetting("agent"), { enabled: true, run_requested: null, last_run: T0 });
    assert.equal(isDue(h.store.getSetting("agent"), h.now), false);
  });

  test("with no titles to search for, only a request older than the run is answered", async t => {
    const later = at(Date.parse(T0) + 60000);
    const h = setup({ profile: { target_titles: [] }, settings: { agent: { enabled: true, run_requested: later } } });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    assert.deepEqual(h.store.getSetting("agent"), { enabled: true, run_requested: later });
  });
});

describe("the page reads per run come from the configuration", () => {
  test("MAX_PAGE_CHECKS in the environment limits the pages read", async t => {
    const h = setup({
      routes: [ghBoard("acme", QUIET)],
      jobs: [tracked("t5", 305, { lastVerified: "2026-11-01" }), tracked("t6", 306, { lastVerified: "2026-12-01" })]
    });
    t.after(() => h.close());
    h.ctx.search.env = { MAX_PAGE_CHECKS: "1" };

    await searchPipeline(h.task, h.ctx);

    assert.deepEqual(h.fetch.calls.filter(c => c.url === api(305) || c.url === api(306)).map(c => c.url), [api(305)]);
    assert.ok(h.task.said(/1 tracked role was left for the next search — 1 posting is read per run/));
  });
});

describe("a \"not for me\" holds whatever form the link comes back in", () => {
  test("a req dismissed under the older Greenhouse link is not read or offered again", async t => {
    const said = "https://boards.greenhouse.io/acme/jobs/93";
    const h = setup({
      routes: [ghBoard("acme", [{ id: 93, title: "Process Engineer" }])],
      settings: { decisions: { items: [{ id: jobIdFor(said), decision: "dismissed", company: "Acme", role: "Process Engineer", link: said }], proposals: [] } }
    });
    t.after(() => h.close());
    assert.notEqual(jobIdFor(said), idOf(93), "the board's form of the link is another id");

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(h.llm.of("extract").length, 0);
    assert.equal(h.store.listJobs().length, 0);
    assert.equal(result.added, 0);
  });
});

// ---------- tracked roles whose research has gone stale ----------
const OLD_COL = "COL 90.1 (US=100); +3% vs Omaha 87.9 — BestPlaces Jan 2026";
const NEW_COL = "COL 91.8 (US=100); +4% vs Omaha 87.9 — BestPlaces Nov 2026";
const staleRole = (id, n, extra = {}) => tracked(id, n, { loc: "Columbus, OH", loc_: { col: OLD_COL }, ...extra });

// A search with no setup row leaves tracked roles' location figures alone
// (data from before setups: the defaults are not the user's), so these runs
// have one.
const withSetup = o => setup({ ...o, settings: { setup: { v: 1 }, ...(o.settings || {}) } });

/** A stand-in for enrich.mjs that calls a role stale when its col line is the old one. */
function refresher({ during } = {}) {
  return {
    calls: [],
    async resolveCorrections() { return { changed: [], resolved: 0 }; },
    locationStale(job, { now } = {}) { this.now = now; return job.loc_?.col === OLD_COL; },
    async enrichJob(job) {
      this.calls.push(job.id);
      await during?.(job);
      return {
        ...job,
        loc_: { ...job.loc_, col: NEW_COL },
        dataHistory: [...(job.dataHistory || []), { date: TODAY, field: "loc_.col", from: OLD_COL, to: NEW_COL, reason: "the cost of living was looked up again" }]
      };
    }
  };
}

describe("a tracked role whose location research went stale is researched again", () => {
  test("the stale role gets the new figures and the lane check lands beside them; a current one is left alone", async t => {
    const enrich = refresher();
    const h = withSetup({
      routes: [ghBoard("acme", [{ id: 311, title: "Process Engineer 311" }, { id: 312, title: "Process Engineer 312" }])],
      jobs: [staleRole("t11", 311, { dataHistory: [{ date: "2026-01-02", field: "notes", from: "", to: "x", reason: "you edited it" }] }),
        tracked("t12", 312, { loc: "Columbus, OH", loc_: { col: NEW_COL } })],
      enrich
    });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.deepEqual(enrich.calls, ["t11"]);
    assert.equal(typeof enrich.now, "function", "staleness is judged by the run's own clock");
    const job = h.job("t11");
    assert.equal(job.loc_.col, NEW_COL);
    assert.deepEqual(job.dataHistory.map(e => e.reason), ["you edited it", "the cost of living was looked up again"]);
    assert.equal(job.lastVerified, TODAY, "the board's verdict landed too");
    assert.equal(h.job("t12").loc_.col, NEW_COL);
    assert.equal(result.counts.refreshed, 1);
    assert.match(result.notes, /1 tracked role\(s\) brought up to date/);
  });

  test("only so many are researched per run; the rest are told to wait", async t => {
    const enrich = refresher();
    const board = [311, 312, 313].map(n => ({ id: n, title: `Process Engineer ${n}` }));
    const h = withSetup({ routes: [ghBoard("acme", board)], jobs: [staleRole("a", 311), staleRole("b", 312), staleRole("c", 313)], enrich });
    t.after(() => h.close());
    h.ctx.search.env = { MAX_LOCATION_REFRESH: "1" };

    await searchPipeline(h.task, h.ctx);

    assert.equal(enrich.calls.length, 1);
    assert.equal(h.store.listJobs().filter(j => j.loc_?.col === NEW_COL).length, 1);
    assert.ok(h.task.said(/2 more tracked roles are due fresh research and will get it on a later search — 1 role is brought up to date per run\./), h.task.lines.join("\n"));
  });

  test("a role whose place the user changed while the search ran keeps their version", async t => {
    let h;
    const enrich = refresher({
      during: job => { h.store.upsertJobs([{ ...h.job(job.id), loc: "Omaha, NE" }]); }
    });
    h = withSetup({ routes: [ghBoard("acme", [{ id: 311, title: "Process Engineer 311" }])], jobs: [staleRole("t13", 311)], enrich });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    const job = h.job("t13");
    assert.equal(job.loc, "Omaha, NE");
    assert.equal(job.loc_.col, OLD_COL, "research for Columbus is not written onto a role in Omaha");
    assert.equal(result.counts.refreshed, 0);
  });

  test("a figure the user edited while the search ran is not overwritten", async t => {
    let h;
    const mine = "COL 99 (US=100); +13% vs Omaha 87.9 — my own lookup Dec 2026";
    const enrich = refresher({
      during: job => { h.store.upsertJobs([{ ...h.job(job.id), loc_: { col: mine } }]); }
    });
    h = withSetup({ routes: [ghBoard("acme", [{ id: 311, title: "Process Engineer 311" }])], jobs: [staleRole("t14", 311)], enrich });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    assert.equal(h.job("t14").loc_.col, mine);
  });

  test("removed roles, roles the user set aside and roles this run closes are not researched", async t => {
    const enrich = refresher();
    const h = withSetup({
      routes: [ghBoard("acme", QUIET)],
      jobs: [
        staleRole("gone", 321, { listing: "deprecated", deprecatedReason: "x" }),
        staleRole("aside", 322, { listing: "review", review: { reasons: [], decision: "dismissed", decidedBy: "user", decidedAt: "2026-12-01" } }),
        staleRole("closing", 323)                       // off the board and its page 404s: removed this run
      ],
      enrich
    });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    assert.deepEqual(enrich.calls, []);
    assert.equal(h.job("closing").listing, "deprecated");
  });

  // A role whose employer was edited in the app is researched for
  // the new one, the way an edited city is.
  test("a role whose culture research names another employer is researched again too", async t => {
    const enrich = { ...refresher(), locationStale: () => false, cultureStale: job => job.company === "Beta Foods" };
    enrich.calls = [];
    const board = [311, 312].map(n => ({ id: n, title: `Process Engineer ${n}` }));
    const h = withSetup({ routes: [ghBoard("acme", board)], jobs: [staleRole("moved", 311, { company: "Beta Foods" }), staleRole("same", 312)], enrich });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    assert.deepEqual(enrich.calls, ["moved"]);
  });

  test("a research step that fails for one role is told, and the others still get theirs", async t => {
    const enrich = refresher({ during: job => { if (job.id === "a") throw new Error("the lookup timed out"); } });
    const board = [311, 312].map(n => ({ id: n, title: `Process Engineer ${n}` }));
    const h = withSetup({ routes: [ghBoard("acme", board)], jobs: [staleRole("a", 311), staleRole("b", 312)], enrich });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(result.ok, true);
    assert.equal(h.job("a").loc_.col, OLD_COL);
    assert.equal(h.job("b").loc_.col, NEW_COL);
    assert.ok(h.task.said(/Couldn't bring the research on Acme — Process Engineer 311 up to date \(the lookup timed out\)\. It will be tried again on the next search\./));
  });
});

// The other search tests use a stand-in for enrich.mjs. This one runs the
// real one, with the model's research answers scripted.
describe("a whole search with the real research step", () => {
  test("a new role and a stale tracked role both get culture and location research that passes every gate", async t => {
    const h = setup({
      profile: { target_titles: ["Process Engineer"], core_skills: ["HACCP"], based_in: "Omaha, NE", locations: { preferred: ["Columbus"] }, target_total_comp_usd: { min: 100000, max: 180000 }, run: { min_fit_to_add: 6, discover: false } },
      settings: { setup: SETUP },
      routes: [ghBoard("acme", [
        { id: 93, title: "Process Engineer", location: "Columbus, OH" },
        { id: 94, title: "Process Engineer II", location: "Columbus, OH" }
      ])],
      jobs: [tracked("t94", 94, { role: "Process Engineer II", loc: "Columbus, OH" })],
      script: {
        extract: () => ({ title: "Process Engineer", location: "Columbus, OH", remote: false, salaryQuote: null, level: "Senior", tech: ["Python"], summary: "Runs pasteurization." }),
        // The research step's calls, told apart by what their prompt opens
        // with (the city's schema is built per setup, so is never one object).
        other: args => (kindOf(args) === "culture" ? acme() : metroFacts())
      }
    });
    t.after(() => h.close());
    delete h.ctx.enrich;                                  // the pipeline imports ./enrich.mjs itself

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(result.added, 1);
    assert.equal(result.counts.refreshed, 1);
    for (const id of [idOf(93), "t94"]) {
      const job = h.job(id);
      assert.ok(Number.isFinite(job.scores.springboard), `${id}: culture scored`);
      assert.match(job.loc_.col, /vs Omaha/, `${id}: cost of living compared with the profile's city`);
      assert.deepEqual(Object.keys(job.loc_.ls).sort(), ["affordability", "airport", "gym", "schools"], `${id}: location scored, the setup's own place included`);
      assert.deepEqual(gateErrors(job, { now: h.now, setup: SETUP, home: "Omaha, NE" }), [], id);
    }
    // One lookup per employer and one per city, shared by both roles.
    assert.equal(h.llm.of("other").length, 2);
  });
});
