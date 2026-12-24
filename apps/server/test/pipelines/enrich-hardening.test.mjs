// pipelines/enrich.mjs — harder cases: ones that tried to break it.
//
// Each test here failed against the code as first written. They cover what the
// app really did (the older score editor kept the research note and source
// beside a number the user typed), what the network really returns (an applicant
// tracking system's "2 Locations"), what a model really says when it does not
// know ("0 miles"), and what a person really does during a search (deletes or
// edits the role whose flag is being checked).
//
// Run: node --test "apps/server/test/pipelines/enrich-*.test.mjs"
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";

import {
  enrichJob, resolveCorrections, describeCulture, describeMetro, parseMetro, companyKey, isRemote,
  locationStale, cultureStale, METRO_TTL_DAYS
} from "../../src/pipelines/enrich.mjs";
import { gateErrors } from "../../src/domain/validate-jobs.mjs";
import { basisOf } from "../../src/domain/setup.mjs";
import { makeWorld, makeTask, reply, baseJob, acme, metroFacts, nowhere, nobody, research, gymIn, noPlace, HOME, SETUP, setupWith, LINK, DAY } from "./enrich-helpers.mjs";

const PROFILE = { target_total_comp_usd: { min: 155000, max: 195000 }, based_in: HOME.based_in };
// The gates, asked with the setup and home city the research was done for.
const GATE = { setup: SETUP, home: HOME.based_in };
// How the research reads a city, for the tests that call it directly.
const metroOf = (facts, extra = {}) => describeMetro(facts, { metro: parseMetro("Columbus, OH"), month: "2026-12", home: parseMetro(HOME.based_in), setup: SETUP, ...extra });
const PAY_LINE = "The pay range for this role is $67,000 - $98,000 USD per year, plus equity.";

let world;
afterEach(() => { world?.close(); world = null; });

const open = (o = {}) => (world = makeWorld({ answer: research, ...o }));
const enrich = (job, { profile = HOME, task = world.task } = {}) => enrichJob(job, { ctx: world.ctx, task, profile });

// A careers page with its posting embedded for search engines (schema.org
// JobPosting): the title and place come from there, the text from its body.
function postingPage({ title = "Process Engineer", city = "Columbus", region = "OH", lines = [] } = {}) {
  const body = [
    "Acme is hiring a Process Engineer to run pasteurization and CIP for our Columbus plant.",
    "You will own the pasteurizers and fillers, write process control plans and lead shelf-life work with the product team.",
    "Requirements: a BS in food science or a related field and three years of plant experience.",
    ...lines,
    "Acme is an equal opportunity employer. All qualified applicants will receive consideration without regard to race, religion, sex, national origin, citizenship status or disability."
  ].map(l => `<p>${l}</p>`).join("");
  const ld = { "@context": "https://schema.org", "@type": "JobPosting", title, description: body, hiringOrganization: { name: "Acme" }, jobLocation: { address: { addressLocality: city, addressRegion: region } } };
  return `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify(ld)}</script></head><body><main>${body}</main></body></html>`;
}

function inbox({ job = baseJob(), items, answer, html = postingPage(), extra = {} } = {}) {
  world = makeWorld({
    answer: (req, kind) => (kind === "correction" ? answer?.(req) : research(req, kind)),
    page: url => (url === LINK ? reply(200, html, LINK) : null),
    ...extra
  });
  world.store.setSetting("profile", PROFILE);
  world.store.upsertJobs([job]);
  world.store.setSetting("corrections", { items });
  return world;
}
const flag = (field, note = "this looks wrong", over = {}) => ({ id: "ag-acme1", field, note, filed: "2026-12-07", applied: null, ...over });
const run = () => resolveCorrections({ ctx: world.ctx, task: world.task, jobs: world.store.listJobs() });
const items = () => world.store.getSetting("corrections").items;
const stored = () => world.store.getJobRow("ag-acme1");

describe("the user's own number, as the app really records it", () => {
  // The older app's score editor changed the number and left why[factor] —
  // research note, source and all — exactly as it was; rows it edited are
  // still in people's data. The web app's editor today (apps/web/js/state.js,
  // which clears the source) is pinned in apps/web-test/closer-joins.test.mjs.
  const typedOver = (job, scores, ls) => ({
    ...job, scores: { ...job.scores, ...scores }, loc_: { ...job.loc_, ls: { ...job.loc_.ls, ...ls } }
  });

  test("a score typed over a researched one survives the next research, string and note included", async () => {
    let round = 0;
    open({
      answer: (req, kind) => {
        if (kind === "culture") {
          return round < 1 ? acme() : acme({
            workLife: { ...acme().workLife, rating: 4.7 },
            turnover: { ...acme().turnover, score: 4 },
            pace: { ...acme().pace, score: 9 }
          });
        }
        return round < 1 ? metroFacts() : metroFacts({ airport: { ...metroFacts().airport, minutes: 70, miles: 55 } });
      }
    });
    const first = await enrich(baseJob());
    round = 1;
    const mine = typedOver(first, { wlb: 3, pace: 2 }, { airport: 2 });
    world.advance(METRO_TTL_DAYS * DAY);
    const out = await enrich(mine);
    assert.deepEqual([world.asked("culture"), world.asked("metro")], [2, 2], "both were researched again");
    assert.equal(out.scores.wlb, 3, "a sub-rating the user overrode");
    assert.equal(out.scores.pace, 2, "a judged factor the user overrode");
    assert.equal(out.loc_.ls.airport, 2);
    assert.deepEqual(out.why.wlb, first.why.wlb);
    assert.deepEqual(out.why.pace, first.why.pace);
    assert.equal(out.loc_.airport, first.loc_.airport, "the string belongs with the user's number");
    assert.equal(out.scores.turnover, 4, "a factor the user left alone is still the research's to update");
  });

  test("a judged culture score says in its note what it was scored, so a later change can be seen", () => {
    const got = describeCulture(acme());
    assert.equal(got.why.turnover.note, "Cut 8% of staff in March 2025, though median tenure on its team page is over four years. Scored 6/10 on that evidence.");
  });

  test("locationStale leaves alone an affordability score the user typed over", () => {
    const now = new Date("2026-12-08T10:00:00Z");
    // Only affordability on: with other factors on and empty, the role would be
    // due for those, which is not what this pins.
    const setup = setupWith({ off: ["schools", "airport"], custom: [] });
    const job = {
      loc: "Columbus, OH", loc_: { col: "", rent: "", buy: "", ls: { affordability: 4 } },
      why: { affordability: { note: "Cost-of-living index 91.8 … That is 8/10 on Job Hound's fixed scale (cost of living 9/10).", src: "https://www.bestplaces.net/x" } }
    };
    assert.equal(locationStale(job, { now, setup }), false);
    job.loc_.ls.affordability = 8;
    assert.equal(locationStale(job, { now, setup }), true, "the research's own number is the research's to refresh");
  });
});

describe("what a model says when it does not know", () => {
  test("0 miles, 0 minutes and 0 nonstops are 'unknown', not a perfect 10", () => {
    const zero = metroFacts({
      places: { gym: gymIn({ miles: 0, minutes: 0 }) },
      airport: { ...metroFacts().airport, miles: 0, minutes: 0, nonstops: 0 }
    });
    const got = metroOf(zero);
    assert.ok(!("gym" in got.scores) && !("gym" in got.fields));
    assert.ok(!("airport" in got.scores) && !("airport" in got.fields));
    const someNonstops = metroOf(metroFacts({ airport: { ...metroFacts().airport, nonstops: 0 } }));
    assert.equal(someNonstops.fields.airport, "CMH 12 mi / 14 min", "a zero count is left out, the drive is kept");
    assert.equal(someNonstops.scores.airport, 10, "the drive alone: 14 minutes is a 10");
  });

  test("a month that has not happened yet is not believed: the figure is dated when it was read", () => {
    const got = metroOf(metroFacts({ rent: { ...metroFacts().rent, asOf: "2027-05" } }));
    assert.equal(got.fields.rent, "3BR median $2,224/mo — Columbus metro, Zillow Dec 2026");
  });

  test("a source on a private address or a bare host name is no source", () => {
    // The second half: the names the server's shared address rule (domain/net.mjs) refuses as well.
    for (const url of ["http://127.0.0.1/acme", "http://localhost:8787/api/jobs", "https://intranet/acme", "http://[::1]/x", "http://acme.local/x",
      "http://my-pc.tail1234.ts.net/x", "http://files.corp/acme", "http://nas.home/acme", "http://2130706433/acme"]) {
      const got = describeCulture(acme({ pace: { ...acme().pace, url } }));
      assert.ok(!("pace" in got.scores), url);
    }
  });

  test("a cache entry this code did not write is checked like fresh research: nothing unreadable in it becomes a figure", async () => {
    open();
    // Kept for this setup and this home city, so it is used as it is.
    world.store.putCache("metros", "columbus, oh", { v: 1, metro: "Columbus, OH", baseline: "Omaha, NE", basis: basisOf(SETUP), month: "2026-12", facts: { col: 5, places: { gym: { name: 7, miles: "3", url: "javascript:x" } } } });
    world.store.putCache("companies", "acme", { v: 1, company: "Acme", facts: { found: true, wlb: { score: 99, evidence: 7, url: "javascript:x" } } });
    const out = await enrich(baseJob());
    assert.equal(world.asked("metro"), 0, "a fresh entry is used, not re-bought…");
    assert.equal(out.loc_, undefined, "…and nothing unreadable in it becomes a figure");
    assert.ok(!("wlb" in out.scores));
    assert.deepEqual(gateErrors(out, GATE), []);
  });
});

describe("the same place and the same employer, however they are written", () => {
  test("a home city typed in lower case is the same baseline: no second lookup", async () => {
    open();
    await enrich(baseJob());
    await enrich(baseJob(), { profile: { based_in: "omaha, ne " } });
    assert.equal(world.asked("metro"), 1);
  });

  test("city keys ignore accents and how 'Saint' is written; legal suffixes come off however many there are", () => {
    assert.equal(parseMetro("San José, CA").key, parseMetro("San Jose, CA").key);
    assert.equal(parseMetro("Saint Louis, MO").key, parseMetro("St. Louis, MO").key);
    assert.equal(parseMetro("San José, CA").name, "San José, CA", "the name shown is the one given");
    assert.equal(companyKey("Acme Co., Ltd."), "acme");
    assert.equal(companyKey("The Boring Company"), companyKey("Boring Co"));
    assert.equal(companyKey("Acme Holdings Inc"), "acme holdings");
  });

  test("'not remote' is not remote", () => {
    assert.equal(isRemote({ loc: "On-site (not remote), Columbus, OH" }), false);
    assert.equal(isRemote({ loc: "Non-remote — Richmond, VA" }), false);
    assert.equal(isRemote({ loc: "Remote (US)" }), true);
  });

  test("two lookups of one city against two home cities are two questions, even at the same moment", async () => {
    open();
    const [a, b] = await Promise.all([
      enrich(baseJob()),
      enrich(baseJob({ id: "ag-acme2" }), { profile: { based_in: "Richmond, VA" } })
    ]);
    assert.equal(world.asked("metro"), 2);
    assert.match(a.why.affordability.note, /Omaha/);
    assert.match(b.why.affordability.note, /Richmond/);
  });

  test("a lookup shared with a task that was then cancelled is done again for the task still running", async () => {
    let release;
    const held = new Promise(r => { release = r; });
    const first = makeTask();
    open({
      answer: async (req, kind) => {
        if (req.signal === first.signal) {
          await held;
          throw req.signal.reason;
        }
        return research(req, kind);
      }
    });
    const second = makeTask();
    const a = enrich(baseJob(), { task: first });
    const b = enrich(baseJob({ id: "ag-acme2" }), { task: second });
    await new Promise(r => setImmediate(r));
    first.abort();
    release();
    const [, out] = await Promise.all([a, b]);
    assert.equal(out.scores.wlb, 7, "the second task got its research");
    assert.ok(out.loc_.ls.affordability);
    assert.deepEqual(second.lines, [], "and nothing to apologise for");
  });
});

describe("research never stands in for the posting", () => {
  test("a review site the model calls 'job postings' does not become the posting Gate C checks a posted range against", async () => {
    open({
      answer: (req, kind) => (kind === "culture"
        ? acme({ workLife: { ...acme().workLife, source: "Indeed job postings", url: "https://www.indeed.com/cmp/Acme/reviews" } })
        : metroFacts())
    });
    // A role the user added by hand: its posted range, and no sources yet.
    const out = await enrich(baseJob({ sources: [] }));
    assert.ok(out.sources.length > 0);
    assert.ok(!out.sources.some(s => /posting/i.test(s.name)), JSON.stringify(out.sources.map(s => s.name)));
    assert.deepEqual(gateErrors(out, GATE), []);
  });
});

describe("the log says what happened", () => {
  test("a city where only the cost-of-living index was found is not reported as 'nothing found'", async () => {
    const only = { ...nowhere(), found: true, col: { ...metroFacts().col, baselineIndex: null } };
    open({ answer: (req, kind) => (kind === "culture" ? acme() : only) });
    const out = await enrich(baseJob());
    assert.equal(out.loc_.ls.affordability, 9);
    assert.deepEqual(world.task.lines, []);
  });
});

describe("a role that moves city", () => {
  test("keeps none of the old city's sources", async () => {
    const richmondFacts = metroFacts({ col: { ...metroFacts().col, url: "https://www.bestplaces.net/cost_of_living/city/virginia/richmond" }, places: { gym: noPlace() } });
    inbox({
      items: [flag("loc", "it's in Richmond")], html: postingPage({ city: "Richmond", region: "VA" }),
      extra: { answer: (req, kind) => (kind === "metro" && /CITY: Richmond/.test(req.prompt) ? richmondFacts : research(req, kind)) }
    });
    const researched = await enrichJob(world.store.listJobs()[0], { ctx: world.ctx, task: world.task, profile: PROFILE });
    world.store.upsertJobs([researched]);
    assert.ok(researched.sources.some(s => /Columbus, OH$/.test(s.name)));
    const out = await run();
    const moved = out.changed[0];
    assert.equal(moved.loc, "Richmond, VA");
    assert.deepEqual(moved.sources.filter(s => /Columbus, OH$/.test(s.name)), []);
    assert.ok(moved.sources.some(s => s.name === "Employer posting"), "the posting itself is not a city's source");
    assert.ok(moved.sources.some(s => /Richmond, VA$/.test(s.name)));
  });
});

describe("a role whose location was edited in the app", () => {
  test("is researched for its new city with nothing of the old one left over", async () => {
    const richmondFacts = metroFacts({ col: { ...metroFacts().col, index: 101.3, url: "https://www.bestplaces.net/cost_of_living/city/virginia/richmond" }, places: { gym: noPlace() } });
    open({ answer: (req, kind) => (kind === "metro" && /CITY: Richmond/.test(req.prompt) ? richmondFacts : research(req, kind)) });
    const first = await enrich(baseJob());
    assert.equal(first.loc_.ls.gym, 8);
    const out = await enrich({ ...first, loc: "Richmond, VA" });   // what the app's edit form saves
    assert.equal(world.asked("metro"), 2);
    assert.equal(out.loc_.gym, "", "Columbus's gym is not Richmond's");
    assert.ok(!("gym" in out.loc_.ls) && !("gym" in out.why));
    assert.equal(out.loc_.col, "COL 101.3 (US=100); +15% vs Omaha 87.9 — BestPlaces Jul 2026");
    assert.deepEqual(out.sources.filter(s => /Columbus, OH$/.test(s.name)), []);
    assert.equal(out.scores.wlb, first.scores.wlb, "the employer did not move");
    assert.match(out.dataHistory[0].reason, /now "Richmond, VA", not "Columbus, OH"/);
    assert.deepEqual(gateErrors(out, GATE), []);
  });

  test("made remote, it keeps none of the old city's figures and nothing is looked up", async () => {
    open();
    const first = await enrich(baseJob());
    const out = await enrich({ ...first, loc: "Remote (US)" });
    assert.equal(world.asked("metro"), 1);
    for (const k of ["col", "rent", "buy", "gym", "schools", "airport"]) assert.equal(out.loc_[k], "", k);
    assert.deepEqual(out.loc_.ls, {});
    assert.ok(["affordability", "gym", "schools", "airport"].every(f => !(f in out.why)));
    assert.deepEqual(out.sources.filter(s => /Columbus, OH$/.test(s.name)), []);
    assert.deepEqual(gateErrors(out, GATE), []);
  });

  test("a score the user set stays when the role moves; the rest follow the new city", async () => {
    const richmondFacts = metroFacts({ col: { ...metroFacts().col, index: 101.3, url: "https://www.bestplaces.net/cost_of_living/city/virginia/richmond" }, places: { gym: noPlace() } });
    open({ answer: (req, kind) => (kind === "metro" && /CITY: Richmond/.test(req.prompt) ? richmondFacts : research(req, kind)) });
    const first = await enrich(baseJob());
    const typed = { ...first, loc: "Richmond, VA", loc_: { ...first.loc_, ls: { ...first.loc_.ls, gym: 3 } } };
    const out = await enrich(typed);
    assert.equal(out.loc_.ls.gym, 3);
    assert.equal(out.loc_.gym, first.loc_.gym, "the user's factor keeps its line");
    assert.equal(out.loc_.col, "COL 101.3 (US=100); +15% vs Omaha 87.9 — BestPlaces Jul 2026");
    // Settled: the next search sees figures for the city the role is in.
    assert.equal(locationStale(out, { now: world.ctx.now, setup: SETUP }), false);
    const again = await enrich(out);
    assert.equal(again, out);
  });

  test("figures for another city are due a refresh however new they are", async () => {
    open();
    const first = await enrich(baseJob());
    const now = world.ctx.now;
    const setup = SETUP;
    assert.equal(locationStale(first, { now, setup }), false);
    assert.equal(locationStale({ ...first, loc: "Richmond, VA" }, { now, setup }), true);
    assert.equal(locationStale({ ...first, loc: "Remote" }, { now, setup }), true);
    assert.equal(locationStale({ ...first, loc: "Columbus, Ohio, United States" }, { now, setup }), false);
    // No state: it may be the same place, and it cannot be looked up anyway.
    assert.equal(locationStale({ ...first, loc: "Polaris Business Park" }, { now, setup }), false);
  });

  test("when the new city cannot be looked up, the old one's figures are still gone and the message says so", async () => {
    open({
      answer: (req, kind) => {
        if (kind === "metro" && /CITY: Richmond/.test(req.prompt)) throw new Error("the research service is busy");
        return research(req, kind);
      }
    });
    const first = await enrich(baseJob());
    world.task.lines.length = 0;
    const out = await enrich({ ...first, loc: "Richmond, VA" });
    assert.equal(out.loc_.col, "");
    assert.equal(out.loc_.gym, "");
    assert.ok(!("affordability" in out.loc_.ls));
    const said = world.task.lines.join("\n");
    assert.match(said, /Process Engineer has no location scores for its new place yet/);
    assert.doesNotMatch(said, /keeps its location scores/);
    assert.match(out.dataHistory.at(-1).reason, /not "Columbus, OH"/);
  });

  test("a line that names no recognisable city moves nothing", async () => {
    open();
    const first = await enrich(baseJob());
    const out = await enrich({ ...first, loc: "Polaris Business Park" });
    assert.deepEqual(out.loc_, first.loc_);
    assert.equal(world.asked("metro"), 1);
  });
});

// The same problem on the culture side. Culture sources did not
// name the employer, so a role whose company was edited kept the old
// employer's culture scores wherever the new one had no evidence.
describe("a role whose employer was edited in the app", () => {
  const CULTURE = ["wlb", "turnover", "pace", "mobility", "springboard"];
  const sourceOf = (job, f) => job.sources.find(s => s.url === job.why[f]?.src);
  // Nothing is published about the new employer.
  const answer = (req, kind) => (kind === "culture" && /EMPLOYER: Beta/.test(req.prompt) ? nobody() : research(req, kind));

  test("every culture source names the employer it is about", async () => {
    open();
    const out = await enrich(baseJob());
    for (const f of CULTURE) assert.match(sourceOf(out, f).name, /, Acme, Inc\.$/, f);
    // City pages still name their city, and nothing else changed shape.
    assert.ok(out.sources.some(s => /Columbus, OH$/.test(s.name)));
    assert.deepEqual(gateErrors(out, GATE), []);
  });

  test("cultureStale: only research that names another employer is due", async () => {
    open();
    const first = await enrich(baseJob());
    assert.equal(cultureStale(first), false);
    assert.equal(cultureStale({ ...first, company: "Beta Foods" }), true);
    assert.equal(cultureStale({ ...first, company: "ACME Inc" }), false, "the same employer, written another way");
    assert.equal(cultureStale({ ...first, company: "" }), false, "no name is no new employer");
    assert.equal(cultureStale(baseJob({ company: "Beta Foods" })), false, "nothing researched, nothing stale");
    // Research written before sources named the employer cannot be told apart.
    const older = { ...first, company: "Beta Foods", sources: first.sources.map(s => ({ ...s, name: s.name.replace(/, Acme, Inc\.$/, "") })) };
    assert.equal(cultureStale(older), false);
    assert.equal(cultureStale(null), false);
  });

  test("is researched for its new employer with nothing of the old one left over", async () => {
    open({ answer });
    const first = await enrich(baseJob());
    const out = await enrich({ ...first, company: "Beta Foods" });
    assert.equal(world.asked("culture"), 2);
    for (const f of CULTURE) assert.ok(!(f in out.scores) && !(f in out.why), f);
    assert.deepEqual(out.sources.filter(s => /Acme, Inc\.$/.test(s.name)), []);
    assert.deepEqual(out.scores, { comp: 5, rolefit: 8 }, "pay and fit are not culture");
    assert.deepEqual(out.loc_, first.loc_, "the place did not change");
    assert.match(out.dataHistory.at(-1).reason, /employer is now "Beta Foods", not "Acme, Inc\."/);
    assert.equal(cultureStale(out), false);
    assert.deepEqual(gateErrors(out, GATE), []);
  });

  test("a culture score the user set stays when the employer changes", async () => {
    open({ answer });
    const first = await enrich(baseJob());
    const typed = { ...first, company: "Beta Foods", scores: { ...first.scores, pace: 2 } };
    const out = await enrich(typed);
    assert.equal(out.scores.pace, 2);
    assert.ok(!("wlb" in out.scores));
  });

  test("when the new employer cannot be looked up, the old one's scores are still gone and the message says so", async () => {
    open({ answer: (req, kind) => { if (kind === "culture" && /EMPLOYER: Beta/.test(req.prompt)) throw new Error("busy"); return research(req, kind); } });
    const first = await enrich(baseJob());
    world.task.lines.length = 0;
    const out = await enrich({ ...first, company: "Beta Foods" });
    for (const f of CULTURE) assert.ok(!(f in out.scores), f);
    const said = world.task.lines.join("\n");
    assert.match(said, /Process Engineer has no culture scores for its new employer yet/);
    assert.doesNotMatch(said, /keeps its culture scores/);
  });
});

describe("corrections: the posting's own record is used only when it names one place", () => {
  test("an applicant tracking system's '2 Locations' is not written as the role's location", async () => {
    inbox({
      items: [flag("loc", "wrong city")], html: postingPage({ city: "2 Locations", region: "" }),
      answer: () => ({ stated: false, value: "", quote: "" })
    });
    const out = await run();
    assert.equal(world.asked("correction"), 1, "the posting text is read instead");
    const job = out.changed[0];
    assert.equal(job.loc, "Columbus, OH", "never a guess");
    assert.equal(job.listing, "review");
    assert.match(items()[0].resolution, /^Couldn't confirm this/);
  });

  test("a model's copy that names no single place is not written either", async () => {
    inbox({
      items: [flag("loc", "wrong city")], html: postingPage({ city: "US-OH-Columbus", region: "", lines: ["Work location: Multiple locations."] }),
      answer: () => ({ stated: true, value: "Multiple locations", quote: "Work location: Multiple locations." })
    });
    const out = await run();
    assert.equal(out.changed[0].loc, "Columbus, OH");
    assert.equal(out.changed[0].listing, "review");
  });

  test("a posting that lists the stored city among others confirms it", async () => {
    inbox({ items: [flag("loc", "wrong city")], html: postingPage({ city: "Richmond, VA; Columbus", region: "OH" }) });
    const out = await run();
    assert.deepEqual(out.changed, []);
    assert.match(items()[0].resolution, /the same place the app shows/);
  });
});

describe("corrections: what the model points at must say what it claims", () => {
  test("U.S.-person 'yes' needs a line that says so — any line of the posting is not enough", async () => {
    inbox({
      items: [flag("itar", "this is an ITAR role")],
      answer: () => ({ stated: true, value: "yes", quote: "You will own the pasteurizers and fillers, write process control plans and lead shelf-life work with the product team." })
    });
    const out = await run();
    assert.equal(out.changed[0].itar, false);
    assert.equal(out.changed[0].listing, "review");
  });

  test("the same pay range in other words stands: nothing is 'changed from X to X'", async () => {
    inbox({
      items: [flag("salary")], html: postingPage({ lines: ["Pay: $67,000 – $98,000 per year."] }),
      answer: () => ({ stated: true, value: "$67,000 – $98,000", quote: "Pay: $67,000 – $98,000 per year." })
    });
    const out = await run();
    assert.deepEqual(out.changed, []);
    assert.equal(stored().payload.dataHistory.length, 0);
    assert.match(items()[0].resolution, /^The posting states "\$67,000 – \$98,000", which is what the app shows\. Nothing was changed\./);
  });

  test("a flagged affordability score is settled when the score could be re-read, though the cost-of-living line could not", async () => {
    let lookups = 0;
    inbox({
      items: [flag("affordability", "it's pricier than that")],
      extra: {
        answer: (req, kind) => (kind !== "metro" ? research(req, kind)
          : lookups++ ? { ...nowhere(), found: true, col: { ...metroFacts().col, index: 131, baselineIndex: null } } : metroFacts())
      }
    });
    const researched = await enrichJob(world.store.listJobs()[0], { ctx: world.ctx, task: world.task, profile: PROFILE });
    world.store.upsertJobs([researched]);
    world.advance(DAY);
    const out = await run();
    const job = out.changed[0];
    assert.equal(job.listing, "active");
    assert.equal(job.loc_.ls.affordability, 5, "131 is just past the 130 edge: 5, from the index alone");
    assert.match(job.why.affordability.note, /index 131 against a U\.S\. average of 100/);
    assert.match(items()[0].resolution, /the affordability score is 5\/10/);
    // The old line said 91.8: beside a score from 131 it is out of date, so it
    // goes, on the record — rather than contradict the score next to it.
    assert.equal(job.loc_.col, "");
    assert.deepEqual({ ...job.dataHistory.at(-1), reason: "" },
      { date: "2026-12-09", field: "loc_", from: "COL 91.8 (US=100); +4% vs Omaha 87.9 — BestPlaces Jul 2026", to: "", reason: "" });
    assert.deepEqual(gateErrors(job, GATE), []);
  });

  test("an index that agrees with the stored line leaves the line alone", () => {
    const got = metroOf(metroFacts({ col: { ...metroFacts().col, baselineIndex: null } }));
    assert.deepEqual(got.stale, { col: "91.8" });
  });
});

describe("corrections: the smaller cases, said exactly", () => {
  test("a posted range stored without its quote gains the posting's own words, on the record", async () => {
    inbox({
      job: baseJob({ salaryQuote: "" }), items: [flag("salary")], html: postingPage({ lines: [PAY_LINE] }),
      answer: () => ({ stated: true, value: "$67,000 - $98,000 USD", quote: PAY_LINE })
    });
    assert.ok(gateErrors(baseJob({ salaryQuote: "" })).length, "Gate B: posted with no quote");
    const out = await run();
    const job = out.changed[0];
    assert.equal(job.salary, "$67K–$98K (posted)");
    assert.equal(job.salaryQuote, "$67,000 - $98,000 USD");
    assert.deepEqual({ ...job.dataHistory.at(-1), reason: "" }, { date: "2026-12-08", field: "salaryQuote", from: "", to: "$67,000 - $98,000 USD", reason: "" });
    assert.deepEqual(gateErrors(job), []);
    assert.match(items()[0].resolution, /^Changed the quoted pay range from "nothing" to "\$67,000 - \$98,000 USD"/);
  });

  test("a role with no pay figure at all is not told about 'the estimate shown'", async () => {
    inbox({
      job: baseJob({ salary: "TBD", salaryQuote: "", salarySource: "", scores: { rolefit: 8 }, why: { rolefit: baseJob().why.rolefit } }),
      items: [flag("salary")], answer: () => ({ stated: false, value: "", quote: "" })
    });
    await run();
    assert.equal(items()[0].resolution, `The posting states no pay range. Nothing was changed. Checked against ${LINK}.`);
  });

  test("a board the user watches is used to read the employer's own '?gh_jid=' link", async () => {
    const link = "https://hexalabs.com/careers/opening?gh_jid=4242";
    const api = "https://boards-api.greenhouse.io/v1/boards/hexa/jobs/4242?pay_transparency=true";
    const content = ["Hexa Foods is hiring a Process Engineer II for its Columbus plant.", "You will own pasteurization, CIP and the filling line.",
      "Requirements: a BS in food science and three years of plant experience.", "Benefits include health, dental and a 401(k) match."]
      .map(l => `&lt;p&gt;${l}&lt;/p&gt;`).join("");
    world = makeWorld({
      answer: research,
      page: url => (url === api ? reply(200, { title: "Process Engineer II", location: { name: "Columbus, OH" }, content }, url) : null)
    });
    world.store.setSetting("profile", { ...PROFILE, watch_boards: [{ type: "greenhouse", token: "hexa", name: "Hexa Foods" }] });
    world.store.upsertJobs([baseJob({ company: "Hexa Foods", link, sources: [{ name: "Employer posting", url: link }] })]);
    world.store.setSetting("corrections", { items: [flag("role", "it's the II role")] });
    const out = await run();
    assert.deepEqual(world.fetched, [api]);
    assert.equal(out.changed[0].role, "Process Engineer II");
    assert.equal(world.calls.length, 0, "the title is the board's own record");
  });
});

describe("corrections: what the user does meanwhile is never undone", () => {
  const estimate = () => baseJob({
    salary: "$85K–$125K (est.)", salaryQuote: "", salarySource: "estimate",
    why: { comp: { note: "Estimated from levels.fyi.", src: "https://www.levels.fyi/x" }, rolefit: baseJob().why.rolefit }
  });

  test("a role deleted while its flag was being checked stays deleted, and the flag is answered", async () => {
    inbox({
      job: estimate(), items: [flag("salary")], html: postingPage({ lines: [PAY_LINE] }),
      answer: () => {
        world.store.upsertJobRows([{ id: "ag-acme1", payload: stored().payload, deleted: true, updated_at: "2026-12-08T10:00:05.000Z" }]);
        return { stated: true, value: "$67,000 - $98,000 USD", quote: PAY_LINE };
      }
    });
    const out = await run();
    assert.equal(stored().deleted, true, "not brought back");
    assert.equal(stored().payload.salary, "$85K–$125K (est.)");
    assert.deepEqual(out.changed, []);
    assert.equal(out.resolved, 1);
    assert.equal(items()[0].applied, "2026-12-08");
    assert.match(items()[0].resolution, /removed from your list while it was being checked/);
  });

  test("a role edited while its flag was being checked keeps the edit; the flag waits for the next search", async () => {
    inbox({
      job: estimate(), items: [flag("salary")], html: postingPage({ lines: [PAY_LINE] }),
      answer: () => {
        world.store.upsertJobs([{ ...world.store.listJobs()[0], status: "Applied", notes: "Called the recruiter." }]);
        return { stated: true, value: "$67,000 - $98,000 USD", quote: PAY_LINE };
      }
    });
    const out = await run();
    assert.equal(stored().payload.notes, "Called the recruiter.");
    assert.equal(stored().payload.status, "Applied");
    assert.equal(stored().payload.salary, "$85K–$125K (est.)");
    assert.deepEqual(out, { changed: [], resolved: 0 });
    assert.equal(items()[0].applied, null);
    assert.match(world.task.lines.at(-1), /was changed while this was being checked.*next search\.$/);
  });

  test("a caller's reshaped copy of the stored role (defaults filled in) is still that role", async () => {
    inbox({
      job: estimate(), items: [flag("salary")], html: postingPage({ lines: [PAY_LINE] }),
      answer: () => ({ stated: true, value: "$67,000 - $98,000 USD", quote: PAY_LINE })
    });
    const reshaped = world.store.listJobs().map(j => ({ notes: "", contacts: "", priority: 0, ...j }));
    const out = await resolveCorrections({ ctx: world.ctx, task: world.task, jobs: reshaped });
    assert.equal(out.resolved, 1);
    assert.equal(stored().payload.salary, "$67K–$98K (posted)");
  });

  test("a caller's copy without its timestamp, keys in another order, is still that role", async () => {
    inbox({
      job: estimate(), items: [flag("salary")], html: postingPage({ lines: [PAY_LINE] }),
      answer: () => ({ stated: true, value: "$67,000 - $98,000 USD", quote: PAY_LINE })
    });
    // A caller that rebuilt its rows (normalizeJob keeps no updated_at) hands
    // over the same content in another shape.
    const rebuilt = world.store.listJobs().map(({ updated_at: _at, ...j }) => Object.fromEntries(Object.entries(j).reverse()));
    const out = await resolveCorrections({ ctx: world.ctx, task: world.task, jobs: rebuilt });
    assert.equal(out.resolved, 1);
    assert.equal(stored().payload.salary, "$67K–$98K (posted)");
  });
});
