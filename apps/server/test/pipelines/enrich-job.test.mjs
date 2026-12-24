// pipelines/enrich.mjs enrichJob — culture and location factors on one role.
//
// The model is a stand-in that answers with fixed research (enrich-helpers.mjs)
// and records what it was asked; the store is a real one on ":memory:"; the
// clock only moves when a test moves it. What is under test is everything the
// code does around the research: what it keeps, what it scores, what it
// refuses to write, and that it never throws.
//
// Run: node --test "apps/server/test/pipelines/enrich-*.test.mjs"
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";

import { RuntimeError } from "@job-hound/agent-runtime";
import { enrichJob, COMPANY_TTL_DAYS, METRO_TTL_DAYS, EMPTY_TTL_DAYS } from "../../src/pipelines/enrich.mjs";
import { checkJob, gateErrors } from "../../src/domain/validate-jobs.mjs";
import { makeWorld, kindOf, baseJob, acme, metroFacts, nobody, nowhere, research, frozen, HOME, SETUP, DAY, HOUR } from "./enrich-helpers.mjs";

const CULTURE_KEYS = ["wlb", "turnover", "pace", "mobility", "springboard"];   // what acme() supports
const LOCATION_KEYS = ["affordability", "schools", "gym", "airport"];   // the tests' setup: every built-in on, and a climbing gym

let world;
afterEach(() => { world?.close(); world = null; });

const open = (o = {}) => (world = makeWorld({ answer: research, ...o }));
const enrich = (job, { profile = HOME, task = world.task } = {}) => enrichJob(job, { ctx: world.ctx, task, profile });
// The gates are asked with the same setup and home city the research was done for.
const GATE = { setup: SETUP, home: HOME.based_in };

// apps/web/js/state.js reads localStorage when it loads; Node has none, so a
// throwaway stand-in is put in place first. The web app's normalizeJob keeps
// keys it does not know (a place of the user's own), which is what is checked.
async function normalizeJob() {
  if (!globalThis.localStorage) {
    const kept = new Map();
    globalThis.localStorage = { getItem: k => (kept.has(k) ? kept.get(k) : null), setItem: (k, v) => kept.set(k, String(v)), removeItem: k => kept.delete(k) };
  }
  return (await import("../../../web/js/state.js")).normalizeJob;
}

describe("a new role gets what is publicly known about the employer and the place", () => {
  test("every factor the research supports is scored, explained and cited; the rest are left out", async () => {
    open();
    const job = frozen(baseJob());   // the input is never written to
    const out = await enrich(job);
    assert.notEqual(out, job);

    // Culture: the five factors Acme's research supports. raise and startup had
    // no evidence, so they are ABSENT — left out of the match %, not guessed.
    assert.deepEqual(Object.keys(out.scores).sort(), ["comp", "rolefit", ...CULTURE_KEYS].sort());
    assert.equal(out.scores.comp, 5, "pay and fit are not enrich's to touch");
    assert.equal(out.scores.rolefit, 8);
    assert.ok(!("raise" in out.scores) && !("startup" in out.scores));
    // Location: the scores live in loc_.ls, beside their Gate G strings.
    assert.deepEqual(out.loc_.ls, { affordability: 8, schools: 7, gym: 8, airport: 9 });
    assert.equal(out.loc_.col, "COL 91.8 (US=100); +4% vs Omaha 87.9 — BestPlaces Jul 2026");
    assert.equal(out.loc_.gym, "Northside Climbing, 3.1 mi / 9 min; crag 24 mi — gyms.example.org");
    assert.equal(out.loc_.rent, "3BR median $2,224/mo — Columbus metro, Zillow Jun 2026");
    assert.equal(out.loc_.buy, "3BR median $428K — Redfin Jun 2026");
    assert.equal(out.loc_.airport, "CMH 12 mi / 14 min; ~55 nonstop destinations");

    // why[factor] = { note, src } for every score written, src a real page.
    for (const f of [...CULTURE_KEYS, ...LOCATION_KEYS]) {
      assert.ok(out.why[f]?.note.length > 30, `${f} note`);
      assert.match(out.why[f].src, /^https:\/\//, `${f} src`);
      assert.ok(out.sources.some(s => s.url === out.why[f].src), `${f} cited in sources`);
    }
    // The pages used are added once each, after the ones already there.
    assert.deepEqual(out.sources[0], { name: "Employer posting", url: baseJob().link });
    assert.equal(new Set(out.sources.map(s => s.url)).size, out.sources.length);
    assert.deepEqual(out.dataHistory, [], "a new role has nothing to put on the record");
  });

  test("the result passes every gate validate-jobs checks — no error, and no location or why-note finding at all", async () => {
    open();
    const out = await enrich(baseJob());
    assert.deepEqual(gateErrors(out, { now: world.ctx.now, ...GATE }), []);
    assert.deepEqual(checkJob(out, { now: world.ctx.now, ...GATE }).map(f => `${f.level} ${f.gate}: ${f.msg}`), []);
  });

  test("the result survives the web app's normalizeJob with nothing dropped, the user's own place included", async () => {
    open();
    const out = await enrich(baseJob());
    const kept = (await normalizeJob())(JSON.parse(JSON.stringify(out)));
    assert.deepEqual(kept.scores, out.scores);
    assert.deepEqual(kept.loc_, { gym: out.loc_.gym, schools: out.loc_.schools, col: out.loc_.col, rent: out.loc_.rent, buy: out.loc_.buy, airport: out.loc_.airport, ls: out.loc_.ls });
    assert.deepEqual(kept.why, Object.fromEntries(Object.entries(out.why).map(([k, v]) => [k, { note: v.note, src: v.src }])));
    assert.deepEqual(kept.sources, out.sources);
  });

  test("each lookup is one narrow model call: stage discover, web search on, the task's signal and model choice", async () => {
    open();
    world.task.options.model = "provider-x:model-y";
    await enrich(baseJob());
    assert.equal(world.calls.length, 2);
    for (const call of world.calls) {
      assert.equal(call.stage, "discover");
      assert.equal(call.webSearch, true);
      assert.equal(call.signal, world.task.signal);
      assert.equal(call.override, "provider-x:model-y");
      assert.ok(call.system.length > 200 && call.prompt.length > 10);
    }
    const [culture, metro] = [world.calls.find(c => kindOf(c) === "culture"), world.calls.find(c => kindOf(c) === "metro")];
    assert.match(culture.prompt, /EMPLOYER: Acme, Inc\./);
    assert.match(metro.prompt, /CITY: Columbus, OH/);
    assert.match(metro.prompt, /BASELINE CITY .*Omaha, NE/);
    assert.equal(world.task.costUsd, 0.02, "what the calls cost is added to the task");
  });
});

describe("research is kept: once per employer, once per city", () => {
  test("a second role at the same employer in the same city costs no model call and agrees with the first", async () => {
    open();
    const first = await enrich(baseJob());
    const second = await enrich(baseJob({ id: "ag-acme2", company: "ACME Inc", role: "Packaging Engineer", loc: "Columbus, Ohio" }));
    assert.equal(world.calls.length, 2, "one employer lookup and one city lookup, for both roles");
    for (const f of CULTURE_KEYS) assert.equal(second.scores[f], first.scores[f], f);
    assert.deepEqual(second.loc_, first.loc_, "two Columbus roles never disagree about Columbus");
    assert.ok(world.store.getCache("companies", "acme"));
    assert.ok(world.store.getCache("metros", "columbus, oh"));
  });

  test(`employer research is reused for ${COMPANY_TTL_DAYS} days and city research for ${METRO_TTL_DAYS}, then done again`, async () => {
    open();
    await enrich(baseJob());
    world.advance(COMPANY_TTL_DAYS * DAY - HOUR);
    await enrich(baseJob());
    assert.deepEqual([world.asked("culture"), world.asked("metro")], [1, 1], "an hour short of 90 days: both kept");
    world.advance(HOUR);
    await enrich(baseJob());
    assert.deepEqual([world.asked("culture"), world.asked("metro")], [2, 1], "at 90 days the employer is researched again; the city is not");
    world.advance((METRO_TTL_DAYS - COMPANY_TTL_DAYS) * DAY);
    await enrich(baseJob());
    // The employer research from day 90 is now 90 days old too.
    assert.deepEqual([world.asked("culture"), world.asked("metro")], [3, 2], "at 180 days the city is looked up again");
  });

  test(`a lookup that found nothing is tried again after ${EMPTY_TTL_DAYS} days, not kept for months`, async () => {
    open({ answer: (req, kind) => (kind === "culture" ? nobody() : nowhere()) });
    await enrich(baseJob());
    world.advance((EMPTY_TTL_DAYS - 1) * DAY);
    await enrich(baseJob());
    assert.equal(world.calls.length, 2);
    world.advance(DAY);
    await enrich(baseJob());
    assert.equal(world.calls.length, 4);
  });

  test("a different home city asks a different question, so the city is looked up again", async () => {
    open();
    await enrich(baseJob());
    await enrich(baseJob(), { profile: { based_in: "Richmond, VA" } });
    assert.deepEqual([world.asked("culture"), world.asked("metro")], [1, 2]);
    assert.match(world.calls.at(-1).prompt, /BASELINE CITY .*Richmond, VA/);
  });

  test("two roles at one employer researched at the same moment share one lookup", async () => {
    open();
    await Promise.all([enrich(baseJob()), enrich(baseJob({ id: "ag-acme2", role: "Packaging Engineer" }))]);
    assert.deepEqual([world.asked("culture"), world.asked("metro")], [1, 1]);
  });

  test("researching the same role again with the same findings changes nothing", async () => {
    open();
    const once = await enrich(baseJob());
    const twice = await enrich(once);
    assert.equal(twice, once, "the same object: nothing to write");
  });
});

describe("unknown is an answer, and it yields no score", () => {
  test("an employer and a city nothing is published about: no score, no string, no note — and the user is told", async () => {
    open({ answer: (req, kind) => (kind === "culture" ? nobody() : nowhere()) });
    const job = baseJob();
    const out = await enrich(job);
    // Nothing to add: the job is as it was, but for the day its city was
    // tried (so a search takes the roles tried longest ago first; a role whose
    // city never has figures cannot keep the others waiting).
    const { locResearch, ...rest } = out;
    assert.deepEqual(rest, job, "nothing to add");
    assert.deepEqual(locResearch, { tried: "2026-12-08" });
    assert.deepEqual(out.scores, { comp: 5, rolefit: 8 });
    assert.equal(out.loc_, undefined);
    assert.deepEqual(world.task.lines, [
      "Found no public information on what Acme, Inc. is like to work for, so its culture factors are left out of its match score.",
      "Found no sourced figures for Columbus, OH, so its location factors are left out of the match score."
    ]);
    assert.equal(await enrich(out), out, "tried again the same day: the very same job comes back");
  });

  test("only what was found is written: a missing figure leaves its string and its score out", async () => {
    open({
      answer: (req, kind) => (kind === "culture" ? acme() : metroFacts({
        schools: nowhere().schools,
        airport: { ...metroFacts().airport, miles: null, minutes: null },
        rent: { ...metroFacts().rent, bedrooms: "all" }
      }))
    });
    const out = await enrich(baseJob());
    assert.deepEqual(out.loc_.ls, { affordability: 9, gym: 8 }, "affordability on the index and the 3-bedroom price only");
    for (const k of ["schools", "airport", "rent"]) assert.ok(!(k in out.loc_), k);
    for (const f of ["schools", "airport"]) assert.ok(!(f in out.why), f);
    assert.deepEqual(gateErrors(out, GATE), []);
  });

  test("figures no page could hold are treated as unknown, and a source that is not a web page is no source", async () => {
    open({
      answer: (req, kind) => (kind === "culture"
        ? acme({ workLife: { rating: 38, reviews: 412, source: "Glassdoor", url: "https://www.glassdoor.com/x" }, pace: { ...acme().pace, url: "javascript:alert(1)" } })
        : metroFacts({ col: { ...metroFacts().col, index: 9640 }, schools: { ...metroFacts().schools, greatSchools: 60, nicheGrade: "" } }))
    });
    const out = await enrich(baseJob());
    assert.ok(!("wlb" in out.scores), "a rating of 38 out of 5 is a misread, not a 10");
    assert.ok(!("pace" in out.scores), "no web page behind it");
    assert.ok(!("affordability" in out.loc_.ls) && !("col" in out.loc_), "an index of 9640 is a misread");
    assert.ok(!("schools" in out.loc_.ls), "a GreatSchools 60/10 is a misread");
  });

  test("two addresses in one field: the first is the source, never a link made of both", async () => {
    const first = metroFacts().col.url, second = "https://www.bestplaces.net/cost_of_living/city/nebraska/omaha";
    for (const url of [`${first} ${second}`, `${first}, ${second}`, `${first};${second}`]) {
      open({ answer: (req, kind) => (kind === "culture" ? acme() : metroFacts({ col: { ...metroFacts().col, url } })) });
      const out = await enrich(baseJob());
      assert.ok(out.sources.some(s => s.url === first), url);
      assert.ok(!JSON.stringify(out).includes(second), url);
    }
  });
});

describe("the user's own scores", () => {
  test("a score with no source is the user's: it survives, and so do its note and its location string", async () => {
    open();
    const job = baseJob({
      scores: { comp: 5, rolefit: 8, wlb: 3, pace: 9 },
      why: {
        ...baseJob().why,
        wlb: { note: "A friend there says weekends are normal.", src: "" }
        // pace: no why at all — still typed in by hand
      },
      loc_: {
        schools: "My own look at the district, 9/10", col: "COL 120 (US=100); +30% vs Omaha 92 — BestPlaces Jan 2026",
        ls: { schools: 9, affordability: 4 }
      }
    });
    job.why.schools = { note: "I checked it myself.", src: "" };
    job.why.affordability = { note: "Old research.", src: "https://www.bestplaces.net/old" };
    const out = await enrich(job);
    assert.equal(out.scores.wlb, 3);
    assert.deepEqual(out.why.wlb, job.why.wlb);
    assert.equal(out.scores.pace, 9);
    assert.equal(out.loc_.ls.schools, 9);
    assert.equal(out.loc_.schools, "My own look at the district, 9/10");
    assert.deepEqual(out.why.schools, job.why.schools);
    // A score the research wrote earlier (it has a source) is the research's to update…
    assert.equal(out.loc_.ls.affordability, 8);
    assert.equal(out.loc_.col, "COL 91.8 (US=100); +4% vs Omaha 87.9 — BestPlaces Jul 2026");
    // …and replacing a figure that was there goes on the record, naming the sources.
    assert.equal(out.dataHistory.length, 1);
    const entry = out.dataHistory[0];
    assert.equal(entry.field, "loc_");
    assert.equal(entry.date, "2026-12-08");
    assert.match(entry.from, /COL 120/);
    assert.match(entry.to, /COL 91\.8/);
    assert.match(entry.reason, /Columbus, OH — source: .*bestplaces\.net/);
  });

  test("when every culture factor is the user's own, the employer is not looked up at all", async () => {
    open();
    const mine = { note: "", src: "" };
    const job = baseJob({ scores: { comp: 5, wlb: 5, turnover: 5, pace: 5, mobility: 5, raise: 5, springboard: 5, startup: 5 } });
    job.why = { comp: job.why.comp, ...Object.fromEntries(["wlb", "turnover", "pace", "mobility", "raise", "springboard", "startup"].map(f => [f, mine])) };
    await enrich(job);
    assert.deepEqual([world.asked("culture"), world.asked("metro")], [0, 1]);
  });
});

describe("where there is no place to research", () => {
  test("a remote role gets its employer researched and no city at all", async () => {
    open();
    const out = await enrich(baseJob({ loc: "Remote (US)" }));
    assert.deepEqual([world.asked("culture"), world.asked("metro")], [1, 0]);
    assert.equal(out.loc_, undefined);
    assert.equal(out.scores.wlb, 7);
    assert.deepEqual(world.task.lines, [], "being remote is not a problem to report");
  });

  test("a remote role is not researched even when its line also names a city", async () => {
    open();
    const out = await enrich(baseJob({ loc: "Columbus, OH or Remote" }));
    assert.equal(world.asked("metro"), 0);
    assert.equal(out.loc_, undefined);
  });

  test("a hybrid role still has an office to live near", async () => {
    open();
    const out = await enrich(baseJob({ loc: "Hybrid (remote 2 days), Columbus, OH" }));
    assert.equal(world.asked("metro"), 1);
    assert.equal(out.loc_.ls.gym, 8);
  });

  test("a place that is not a U.S. city is not looked up, and the user is told why in one line", async () => {
    open();
    const out = await enrich(baseJob({ loc: "Veldhoven, Netherlands" }));
    assert.equal(world.asked("metro"), 0);
    assert.equal(out.loc_, undefined);
    assert.deepEqual(world.task.lines, ["Couldn't tell which U.S. city \"Veldhoven, Netherlands\" is, so Acme, Inc. has no location scores."]);
  });

  // The comparison is with the city the profile names, so a user who lives
  // anywhere gets a col line.
  test("another home city: the col line compares with it, and passes every gate", async () => {
    open();
    const out = await enrich(baseJob(), { profile: { based_in: "Richmond, VA" } });
    assert.equal(out.loc_.col, "COL 91.8 (US=100); +4% vs Richmond 87.9 — BestPlaces Jul 2026");
    assert.equal(out.loc_.ls.affordability, 8);
    assert.match(out.why.affordability.note, /above Richmond's/);
    assert.deepEqual(gateErrors(out, { setup: SETUP, home: "Richmond, VA" }), []);
  });
});

describe("enrichJob never throws", () => {
  test("when the research cannot be done, the job comes back unchanged and the user reads one sentence", async () => {
    open({ answer: () => { throw new RuntimeError("Your AI provider is signed out. Sign in again under Providers & Models."); } });
    const job = frozen(baseJob());
    const out = await enrich(job);
    assert.equal(out, job, "the same object");
    assert.equal(world.task.lines.length, 1);
    assert.equal(world.task.lines[0],
      // What was not looked up is named from the factors that are on: the
      // three built-in ones, and the user's own place by its label.
      "Couldn't research Acme, Inc. as a place to work or look up the cost of living, schools, travel and Climbing gym for Columbus, OH this time, " +
      "so Process Engineer keeps its culture and location scores as they were (Your AI provider is signed out. Sign in again under Providers & Models.).");
    assert.equal(world.store.getCache("companies", "acme"), null, "a failed lookup is not kept");
    assert.equal(world.store.getCache("metros", "columbus, oh"), null);
  });

  test("an internal error's wording stays out of what the user reads", async () => {
    open({ answer: () => { throw new Error("connect ECONNRESET 10.0.0.7:443 at TLSSocket.onConnectEnd"); } });
    const out = await enrich(baseJob());
    assert.equal(world.task.lines.length, 1);
    assert.doesNotMatch(world.task.lines[0], /ECONNRESET|TLSSocket|10\.0\.0\.7/);
    assert.match(world.task.lines[0], /as they were\.$/);
    assert.equal(out.loc_, undefined);
  });

  test("one half failing does not cost the other: the city is added, the employer's part is left as it was", async () => {
    open({ answer: (req, kind) => { if (kind === "culture") throw new Error("timeout"); return metroFacts(); } });
    const out = await enrich(baseJob());
    assert.deepEqual(out.loc_.ls, { affordability: 8, schools: 7, gym: 8, airport: 9 });
    assert.deepEqual(out.scores, { comp: 5, rolefit: 8 });
    assert.deepEqual(world.task.lines, ["Couldn't research Acme, Inc. as a place to work this time, so Process Engineer keeps its culture scores as they were."]);
  });

  test("an answer that is not research at all, a missing store, or no job: still no throw", async () => {
    open({ answer: () => ({}) });
    // An empty object does not fit either schema, so the stand-in refuses it
    // exactly as the real runtime would.
    const job = baseJob();
    assert.equal(await enrich(job), job);
    assert.equal(world.task.lines.length, 1);

    const lines = [];
    const bare = await enrichJob(job, { ctx: {}, task: { log: l => lines.push(l), options: {} } });
    assert.equal(bare, job);
    assert.equal(lines.length, 1);
    assert.equal(await enrichJob(null, { ctx: world.ctx }), null);
    assert.equal(await enrichJob(job), job);
  });

  test("a cancelled task stops quietly: nothing added, nothing logged, the city never asked", async () => {
    open({ answer: (req) => { world.task.abort(); throw req.signal.reason; } });
    const job = baseJob();
    const out = await enrich(job);
    assert.equal(out, job);
    assert.deepEqual(world.task.lines, []);
    assert.equal(world.asked("metro"), 0);
  });
});
