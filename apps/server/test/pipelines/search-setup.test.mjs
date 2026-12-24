// pipelines/search.mjs — the user's setup in a search: read once per run beside the profile, handed to every research step,
// used by every data check a write passes, and the roster it reads.
//
// Run: node --test apps/server/test/pipelines/search-setup.test.mjs
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { searchPipeline } from "../../src/pipelines/search.mjs";
import { jobIdFor } from "../../src/domain/search-prompts.mjs";
import { setup, ghBoard, ghLink, PROFILE } from "./search-helpers.mjs";
import { SETUP, setupWith } from "./enrich-helpers.mjs";

const tracked = (id, n, extra = {}) => ({
  id, company: "Acme", role: `Process Engineer ${n}`, loc: "Columbus, OH", link: ghLink("acme", n),
  listing: "active", firstSeen: "2026-11-01", lastVerified: "2026-12-01", ...extra
});
const BOARD = [{ id: 311, title: "Process Engineer 311", location: "Columbus, OH" }];
// A new posting in the profile's preferred city (Richmond), so the search reads it.
const NEW = [...BOARD, { id: 95, title: "Process Engineer", location: "Richmond, VA" }];
const idOf = n => jobIdFor(ghLink("acme", n));

const RENT_3 = "3BR median $2,120/mo — Columbus metro, Zillow Jun 2026";
const COL_BARE = "COL 96.4 (US=100) — BestPlaces Nov 2026";

/** A stand-in for enrich.mjs that records the setup each step is handed and writes `loc_`. */
function recorder({ loc_ = { rent: RENT_3 }, stale = () => true, corrected = null } = {}) {
  return {
    seen: [],
    async resolveCorrections({ setup: s, jobs }) {
      this.seen.push(["corrections", s]);
      return { changed: corrected ? jobs.filter(j => j.id === corrected.id).map(j => ({ ...j, ...corrected })) : [], resolved: 0 };
    },
    locationStale(job, { setup: s } = {}) { this.seen.push(["stale", s]); return stale(job); },
    cultureStale() { return false; },
    async enrichJob(job, { setup: s } = {}) { this.seen.push(["research", s]); return { ...job, loc_: { ...(job.loc_ || {}), ...loc_ } }; }
  };
}

describe("the setup is read once per run and handed to every research step", () => {
  test("corrections, the stale check and the research all get the stored setup, the same one", async t => {
    const enrich = recorder();
    const h = setup({ routes: [ghBoard("acme", NEW)], jobs: [tracked("t1", 311)], settings: { setup: SETUP }, enrich });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    assert.deepEqual([...new Set(enrich.seen.map(([step]) => step))].sort(), ["corrections", "research", "stale"]);
    const [first] = enrich.seen;
    for (const [step, s] of enrich.seen) {
      assert.equal(s, first[1], `${step}: the one setup read for the run`);
      assert.equal(s.housing.bedrooms, 3, step);
      assert.deepEqual(s.custom.map(f => f.key), ["gym"], step);
    }
  });

  test("a stored setup that is not one reads as the defaults; none stored reads as the defaults", async t => {
    for (const settings of [{ setup: "garbage" }, {}]) {
      const enrich = recorder();
      const h = setup({ routes: [ghBoard("acme", BOARD)], jobs: [tracked("t1", 311)], settings, enrich });
      t.after(() => h.close());
      const result = await searchPipeline(h.task, h.ctx);
      assert.equal(result.ok, true);
      assert.ok(enrich.seen.length && enrich.seen.every(([, s]) => s.housing.bedrooms === 3 && s.custom.length === 0), JSON.stringify(settings));
    }
  });
});

describe("every data check a write passes asks about the user's setup and home city", () => {
  test("fresh research at the setup's bedroom count is saved; at another count it is refused and said so", async t => {
    const ok = setup({ routes: [ghBoard("acme", BOARD)], jobs: [tracked("t1", 311)], settings: { setup: SETUP }, enrich: recorder() });
    t.after(() => ok.close());
    const saved = await searchPipeline(ok.task, ok.ctx);
    assert.equal(ok.job("t1").loc_.rent, RENT_3, "three bedrooms is what this setup asks for");
    assert.equal(saved.counts.refreshed, 1);

    const four = setup({ routes: [ghBoard("acme", BOARD)], jobs: [tracked("t1", 311)], settings: { setup: setupWith({ housing: { bedrooms: 4, tenure: "both" } }) }, enrich: recorder() });
    t.after(() => four.close());
    const refused = await searchPipeline(four.task, four.ctx);
    assert.equal(four.job("t1").loc_, undefined);
    assert.equal(refused.counts.refreshed, 0);
    assert.ok(four.task.said(/The new research on Acme — Process Engineer 311 was not saved: it would have broken a data check \(.*4-bedroom qualifier/), four.task.lines.join("\n"));
  });

  test("a cost of living with no comparison is refused only when the profile names a home city", async t => {
    const homed = setup({ profile: { ...PROFILE, based_in: "Omaha, NE" }, routes: [ghBoard("acme", BOARD)], jobs: [tracked("t1", 311)], settings: { setup: SETUP }, enrich: recorder({ loc_: { col: COL_BARE } }) });
    t.after(() => homed.close());
    await searchPipeline(homed.task, homed.ctx);
    assert.equal(homed.job("t1").loc_, undefined);
    assert.ok(homed.task.said(/was not saved: .*the delta vs the city you live in/), homed.task.lines.join("\n"));

    const none = setup({ routes: [ghBoard("acme", BOARD)], jobs: [tracked("t1", 311)], settings: { setup: SETUP }, enrich: recorder({ loc_: { col: COL_BARE } }) });
    t.after(() => none.close());
    await searchPipeline(none.task, none.ctx);
    assert.equal(none.job("t1").loc_.col, COL_BARE);
  });

  test("a new role whose research breaks the setup's checks waits for the user's call", async t => {
    const h = setup({ routes: [ghBoard("acme", NEW)], settings: { setup: setupWith({ housing: { bedrooms: 2, tenure: "both" } }) }, enrich: recorder() });
    t.after(() => h.close());
    await searchPipeline(h.task, h.ctx);
    const job = h.job(idOf(95));
    assert.equal(job.listing, "review");
    assert.ok(h.task.said(/Process Engineer at Acme needs your call: .*2-bedroom qualifier/), h.task.lines.join("\n"));

    const fine = setup({ routes: [ghBoard("acme", NEW)], settings: { setup: SETUP }, enrich: recorder() });
    t.after(() => fine.close());
    await searchPipeline(fine.task, fine.ctx);
    assert.equal(fine.job(idOf(95)).listing, "active");
    assert.equal(fine.job(idOf(95)).loc_.rent, RENT_3);
  });

  test("a correction that breaks the setup's checks is not saved", async t => {
    const enrich = recorder({ stale: () => false, corrected: { id: "t1", loc_: { rent: RENT_3 } } });
    const h = setup({ routes: [ghBoard("acme", BOARD)], jobs: [tracked("t1", 311)], settings: { setup: setupWith({ housing: { bedrooms: 5, tenure: "both" } }) }, enrich });
    t.after(() => h.close());
    await searchPipeline(h.task, h.ctx);
    assert.equal(h.job("t1").loc_, undefined);
    assert.ok(h.task.said(/A correction to Acme — Process Engineer 311 was not saved: .*5-or-more-bedroom qualifier/), h.task.lines.join("\n"));
  });
});

describe("the roster is the setup's packs", () => {
  const boardsRead = h => h.fetch.calls.map(c => c.url).filter(u => !u.startsWith("https://job-boards.greenhouse.io/"));

  test("with no pack chosen, no built-in board is read", async t => {
    const h = setup({ settings: { setup: SETUP } });
    t.after(() => h.close());
    delete h.ctx.search.boards;
    const result = await searchPipeline(h.task, h.ctx);
    assert.equal(result.ok, true);
    assert.deepEqual(boardsRead(h), []);
  });

  test("a chosen pack's boards are read, and no other pack's", async t => {
    const h = setup({ settings: { setup: setupWith({ packs: ["neurotech"] }) } });
    t.after(() => h.close());
    delete h.ctx.search.boards;
    await searchPipeline(h.task, h.ctx);
    const read = boardsRead(h).join("\n");
    assert.match(read, /boards\/neuralink\/jobs/);
    assert.doesNotMatch(read, /spacex|myworkdayjobs/);
  });

  test("a roster the caller hands in is read as it is", async t => {
    const h = setup({ routes: [ghBoard("acme", BOARD)], settings: { setup: SETUP } });
    t.after(() => h.close());
    await searchPipeline(h.task, h.ctx);
    assert.match(boardsRead(h).join("\n"), /boards\/acme\/jobs/);
  });
});

// Data from before setups existed: titles in the profile and no setup row.
// Run now still searches, but the defaults (three bedrooms, no packs, no
// places) must not rewrite the figures the user's own setup researched.
describe("no setup row yet", () => {
  test("the search says the setup was never reviewed, and leaves the tracked roles' location figures alone", async t => {
    const enrich = recorder();
    const h = setup({ routes: [ghBoard("acme", BOARD)], jobs: [tracked("t1", 311, { loc_: { rent: "4BR median $2,650/mo — Columbus metro, Zillow Nov 2026" } })], settings: {}, enrich });
    t.after(() => h.close());
    const result = await searchPipeline(h.task, h.ctx);
    assert.equal(result.ok, true);
    assert.ok(h.task.said(/Your setup was never reviewed.*⚙ Agent → Setup/), h.task.lines.join("\n"));
    assert.ok(!enrich.seen.some(([step]) => step === "stale" || step === "research"), JSON.stringify(enrich.seen.map(([s]) => s)));
    assert.equal(h.job("t1").loc_.rent, "4BR median $2,650/mo — Columbus metro, Zillow Nov 2026");
  });

  test("with a setup row, nothing is said about it", async t => {
    const h = setup({ routes: [ghBoard("acme", BOARD)], jobs: [tracked("t1", 311)], settings: { setup: SETUP }, enrich: recorder() });
    t.after(() => h.close());
    await searchPipeline(h.task, h.ctx);
    assert.ok(!h.task.said(/never reviewed/));
  });
});

// Only so many tracked roles are brought up to date per search. A role that is
// due on every search (a figure that is never found) must not keep the rest
// waiting: a moved role goes first, then the roles tried longest ago.
describe("which tracked roles are brought up to date first", () => {
  // The board lists every tracked role, so all stay open across searches.
  const listing = ns => ghBoard("acme", ns.map(n => ({ id: n, title: `Process Engineer ${n}`, location: "Columbus, OH" })));
  function rotating(movedIds = []) {
    return {
      tried: [],
      async resolveCorrections() { return { changed: [], resolved: 0 }; },
      locationStale() { return true; },
      locationMoved(job) { return movedIds.includes(job.id); },
      cultureStale() { return false; },
      async enrichJob(job) {
        this.tried.push(job.id);
        return { ...job, locResearch: { ...(job.locResearch || {}), tried: "2026-12-08" } };
      }
    };
  }

  test("a moved role first, then the ones tried longest ago (never tried before any)", async t => {
    const jobs = [
      tracked("a", 301, { locResearch: { tried: "2026-12-01" } }),
      tracked("b", 302, { locResearch: { tried: "2026-11-01" } }),
      tracked("c", 303),
      tracked("d", 304, { locResearch: { tried: "2026-12-05" } }),
      tracked("e", 305, { locResearch: { tried: "2026-12-07" } })
    ];
    const enrich = rotating(["e"]);
    const h = setup({ routes: [listing([301, 302, 303, 304, 305])], jobs, settings: { setup: SETUP }, enrich, config: { MAX_LOCATION_REFRESH: 3 } });
    t.after(() => h.close());
    await searchPipeline(h.task, h.ctx);
    assert.deepEqual(enrich.tried, ["e", "c", "b"]);
    assert.ok(h.task.said(/2 more tracked roles are due fresh research/), h.task.lines.join("\n"));
  });

  test("roles due on every search take turns: the next search reaches the ones left waiting", async t => {
    const jobs = ["a", "b", "c", "d"].map((id, i) => tracked(id, 301 + i));
    const enrich = rotating();
    const h = setup({ routes: [listing([301, 302, 303, 304])], jobs, settings: { setup: SETUP }, enrich, config: { MAX_LOCATION_REFRESH: 2 } });
    t.after(() => h.close());
    await searchPipeline(h.task, h.ctx);
    assert.deepEqual(enrich.tried, ["a", "b"]);
    h.clock.ms += 7 * 86400000;
    enrich.tried = [];
    await searchPipeline(h.task, h.ctx);
    assert.deepEqual(enrich.tried, ["c", "d"]);
  });
});
