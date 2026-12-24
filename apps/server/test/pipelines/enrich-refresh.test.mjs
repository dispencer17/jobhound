// pipelines/enrich.mjs — research already on a role when the setup, a site or
// the way a city is written changes:
//   · a role records what its location research was for (`locResearch`: the
//     setup's research mark, the month of the research, the day it was last
//     tried), and is due again when the setup asks something else: a factor
//     switched back on, a place added, a place's bands or reach changed; and
//     180 days after its month even when no string carries a stamp
//   · a role from before that record is due when a factor that is on has
//     nothing for it
//   · a site given with "www." still matches its pages
//   · a home city typed in lower case still gets its cost-of-living line
//   · a place far away keeps its miles up to the bands' own limit
//   · a page's name keeps its ", City, ST" however long the rest is
//
// Run: node --test apps/server/test/pipelines/enrich-refresh.test.mjs
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";

import { enrichJob, locationStale, locationMoved, researchMark } from "../../src/pipelines/enrich.mjs";
import { gateErrors } from "../../src/domain/validate-jobs.mjs";
import { LIMITS } from "../../src/domain/setup.mjs";
import { makeWorld, baseJob, acme, metroFacts, nowhere, research, gymIn, HOME, SETUP, setupWith, GYM } from "./enrich-helpers.mjs";

let world;
afterEach(() => { world?.close(); world = null; });

const open = (o = {}) => (world = makeWorld({ answer: research, ...o }));
const enrich = (job, { profile = HOME, setup } = {}) => enrichJob(job, { ctx: world.ctx, task: world.task, profile, setup });
const at = iso => new Date(iso);

describe("a role records what its location research was for", () => {
  test("the setup's mark, the research month and the day it was tried; the same again changes nothing", async () => {
    open();
    const out = await enrich(baseJob());
    assert.deepEqual(out.locResearch, { mark: researchMark(SETUP), month: "2026-12", tried: "2026-12-08" });
    assert.equal(locationStale(out, { now: world.ctx.now, setup: SETUP }), false);
    assert.equal(await enrich(out), out, "nothing changed, so the same object");
    assert.match(researchMark(SETUP), /^[0-9a-f]{12}$/);
  });

  test("the mark changes with what research asks and how a place is scored; not with a note or the walk-through", () => {
    const m = researchMark(SETUP);
    assert.equal(researchMark({ ...SETUP, done: true, step: "ai", glossary: [{ term: "QZX", means: "A made-up term." }] }), m);
    assert.equal(researchMark(setupWith({ custom: [{ ...GYM, tip: "Bouldering twice a week" }] })), m);
    for (const over of [
      { off: ["schools"] },
      { housing: { bedrooms: 5, tenure: "both" } },
      { custom: [] },
      { custom: [{ ...GYM, bands: [[2, 10], [5, 6]] }] },
      { custom: [{ ...GYM, reach: "town", bands: null }] },
      { custom: [{ ...GYM, also: { ...GYM.also, bands: [[10, 9]] } }] }
    ]) assert.notEqual(researchMark(setupWith(over)), m, JSON.stringify(over));
  });

  test("a factor switched back on, or a place added, makes a researched role due; one lookup brings it up to date", async () => {
    const before = setupWith({ off: ["schools"], custom: [] });
    open({ setup: before });
    const out = await enrich(baseJob(), { setup: before });
    const now = world.ctx.now;
    assert.ok(!out.loc_.schools && !out.loc_.gym);
    assert.equal(locationStale(out, { now, setup: before }), false);
    assert.equal(locationStale(out, { now, setup: setupWith({ custom: [] }) }), true, "schools switched back on");
    assert.equal(locationStale(out, { now, setup: setupWith({ off: ["schools"] }) }), true, "a place added");
    const after = await enrich(out, { setup: SETUP });
    assert.ok(after.loc_.schools && after.loc_.gym);
    assert.equal(locationStale(after, { now, setup: SETUP }), false);
  });

  test("a place's bands changed: due, and scored again from the kept research with no new lookup", async () => {
    open();
    const out = await enrich(baseJob());
    const nearer = setupWith({ custom: [{ ...GYM, bands: [[2, 10], [5, 6]] }] });
    assert.equal(locationStale(out, { now: world.ctx.now, setup: nearer }), true);
    const rescored = await enrich(out, { setup: nearer });
    assert.equal(world.asked("metro"), 1, "bands only score: the city is not looked up again");
    assert.equal(rescored.loc_.ls.gym, 7, "3.1 miles is a 6 on the new bands: (6 + 7) / 2 = 6.5");
    assert.equal(locationStale(rescored, { now: world.ctx.now, setup: nearer }), false);
  });

  test("with affordability off, research still ages: due once its month is 180 days gone", async () => {
    const setup = setupWith({ off: ["affordability"] });
    open({ setup });
    const out = await enrich(baseJob());
    assert.equal(out.locResearch.month, "2026-12");
    assert.equal(locationStale(out, { now: world.ctx.now, setup }), false);
    assert.equal(locationStale(out, { now: at("2027-06-15T00:00:00Z"), setup }), false, "December counts until it ends");
    assert.equal(locationStale(out, { now: at("2027-07-15T00:00:00Z"), setup }), true);
  });

  test("the month is the research's, not the day it was read from the cache", async () => {
    open();
    await enrich(baseJob());
    world.advance(40 * 86400000);
    const other = await enrich(baseJob({ id: "ag-acme2" }));
    assert.equal(world.asked("metro"), 1);
    assert.deepEqual(other.locResearch, { mark: researchMark(SETUP), month: "2026-12", tried: "2027-01-17" });
  });

  test("nothing found at all: tried is stamped, the rest is not, and the role stays due", async () => {
    open({ answer: (req, kind) => (kind === "culture" ? acme() : nowhere()) });
    const out = await enrich(baseJob());
    assert.deepEqual(out.locResearch, { tried: "2026-12-08" });
    assert.equal(locationStale(out, { now: world.ctx.now, setup: SETUP }), true);
  });
});

describe("a role from before the record", () => {
  const now = at("2026-12-08T10:00:00Z");
  const fresh = {
    loc: "Columbus, OH",
    loc_: {
      col: "COL 91.8 (US=100); +4% vs Omaha 87.9 — BestPlaces Nov 2026", rent: "3BR median $2,224/mo — Zillow Nov 2026",
      buy: "3BR median $428K — Redfin Nov 2026", airport: "CMH 12 mi / 14 min", schools: "Columbus City Schools — Niche B / GreatSchools 7/10",
      gym: "Northside Climbing, 3.1 mi / 9 min — gyms.example.org"
    }
  };
  // (Strings only: a score with no source beside it is one the user typed.)
  test("is due when a factor that is on has nothing for it", () => {
    assert.equal(locationStale(fresh, { now, setup: SETUP }), false);
    const { schools, ...noSchools } = fresh.loc_;
    assert.equal(locationStale({ ...fresh, loc_: noSchools }, { now, setup: SETUP }), true, "schools has nothing");
    const { gym, ...noGym } = fresh.loc_;
    assert.equal(locationStale({ ...fresh, loc_: noGym }, { now, setup: SETUP }), true, "a place added");
    // A factor the user scores by hand is theirs: nothing missing there.
    const mine = { ...fresh, loc_: { ...noGym, ls: { gym: 9 } }, why: { gym: { note: "mine", src: "" } } };
    assert.equal(locationStale(mine, { now, setup: SETUP }), false);
  });

  test("with affordability off it has no stamp to age by, so it is due once, to be dated", () => {
    assert.equal(locationStale(fresh, { now, setup: setupWith({ off: ["affordability"] }) }), true);
  });

  test("every factor that is on scored by hand: never due", () => {
    const setup = setupWith({ off: ["schools", "airport"], custom: [] });
    const job = { loc: "Columbus, OH", loc_: { ls: { affordability: 6 } }, why: { affordability: { note: "mine", src: "" } } };
    assert.equal(locationStale(job, { now, setup }), false);
  });
});

describe("what a setup names, however it is written", () => {
  test("a site given with www. matches its pages, stored before or after the rule", async () => {
    // Stored as it came, the way a row from before the rule still is.
    const setup = setupWith({ custom: [{ ...GYM, site: "www.gyms.example.org" }] });
    open({ setup, answer: (req, kind) => (kind === "metro" ? metroFacts({ places: { gym: gymIn({ url: "https://www.gyms.example.org/columbus/northside" }) } }) : acme()) });
    const out = await enrich(baseJob());
    assert.equal(out.loc_.gym, "Northside Climbing, 3.1 mi / 9 min; crag 24 mi — gyms.example.org");
    assert.equal(out.loc_.ls.gym, 8);
  });

  test("a home city typed in lower case: the cost of living is written and compared, and the role is settled", async () => {
    open();
    const out = await enrich(baseJob(), { profile: { based_in: "omaha, ne" } });
    assert.equal(out.loc_.col, "COL 91.8 (US=100); +4% vs Omaha 87.9 — BestPlaces Jul 2026");
    assert.deepEqual(gateErrors(out, { setup: SETUP, home: "omaha, ne" }), []);
    assert.equal(locationStale(out, { now: world.ctx.now, setup: SETUP }), false);
    // Words of two parts, and the baseline line for a role in the home city.
    const home = await enrich(baseJob({ id: "ag-acme3" }), { profile: { based_in: "columbus, oh" } });
    assert.match(home.loc_.col, /the Columbus baseline/);
  });

  test("a place far away keeps its miles up to the bands' own limit", async () => {
    const far = { ...GYM, reach: "region", bands: [[100, 10], [300, 8], [600, 5], [1000, 3]], also: null };
    const setup = setupWith({ custom: [far] });
    open({ setup, answer: (req, kind) => (kind === "metro" ? metroFacts({ places: { gym: gymIn({ name: "Some Park", miles: 550, minutes: 480, also: { name: "", miles: null } }) } }) : acme()) });
    const out = await enrich(baseJob());
    assert.equal(out.loc_.gym, "Some Park, 550 mi / 480 min — gyms.example.org");
    assert.equal(out.loc_.ls.gym, 5, "550 miles is a 5 on these bands");
    assert.ok(LIMITS.bandMilesMax >= 550);
  });

  test("a page's name keeps its city however long the site and the label are, so a move is still seen", async () => {
    const label = "Bouldering & climbing gym with a top wall";
    const site = "locations.northside-bouldering-and-climbing-gyms.example.org";
    const setup = setupWith({ off: ["affordability", "schools", "airport"], custom: [{ ...GYM, label: label.slice(0, 40), site, also: null }] });
    open({ setup, answer: (req, kind) => (kind === "metro" ? metroFacts({ places: { gym: gymIn({ url: `https://${site}/rsm`, also: { name: "", miles: null } }) } }) : acme()) });
    const out = await enrich(baseJob({ loc: "Rancho Santa Margarita, CA" }));
    const page = out.sources.find(s => s.url === out.why.gym.src);
    assert.ok(page.name.endsWith(", Rancho Santa Margarita, CA"), page.name);
    assert.ok(page.name.length <= 120, page.name);
    const moved = { ...out, loc: "Irvine, CA" };
    assert.equal(locationMoved(moved), true);
    assert.equal(locationStale(moved, { now: world.ctx.now, setup }), true);
  });
});
