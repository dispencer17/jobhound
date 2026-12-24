// pipelines/enrich.mjs resolveCorrections — the corrections inbox.
//
// The user presses "Flag something wrong" and the app files
// { id, field, note, filed, applied: null } in setting "corrections"
// (apps/web/js/review.js). Every open item is re-derived from the
// posting (a location figure from the location sources), and then EITHER the
// corrected value is written with a dataHistory entry naming the source, OR —
// when it cannot be settled — the value is left alone and the role goes to the
// review lane with reason "ambiguous-field". Either way the item is marked
// `applied` with a `resolution`; an item is never dropped silently.
//
// The posting comes from a stubbed fetch, the model is a stand-in, the store
// is real on ":memory:".
//
// Run: node --test "apps/server/test/pipelines/enrich-*.test.mjs"
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";

import { resolveCorrections, enrichJob } from "../../src/pipelines/enrich.mjs";
import { gateErrors } from "../../src/domain/validate-jobs.mjs";
import { makeWorld, reply, baseJob, research, metroFacts, nowhere, noPlace, acme, HOME, SETUP, LINK, DAY } from "./enrich-helpers.mjs";

const TODAY = "2026-12-08";
const TOMORROW = "2026-12-09";
const PROFILE = { target_total_comp_usd: { min: 155000, max: 195000 }, based_in: HOME.based_in };
// The gates, asked with the setup and home city the research was done for.
const GATE = { setup: SETUP, home: HOME.based_in };
const PAY_LINE = "The pay range for this role is $67,000 - $98,000 USD per year, plus equity.";

// A careers page that embeds its posting for search engines (schema.org
// JobPosting), the way most employer sites do — fetchPosting reads it.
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

let world;
afterEach(() => { world?.close(); world = null; });

/**
 * A world with one stored role and an inbox. `answer` answers the corrections
 * re-check (the research calls get the usual fixtures); `html` is the posting.
 */
function setup({ job = baseJob(), items, answer, html = postingPage(), status = 200, profile = PROFILE, extra = {} } = {}) {
  world = makeWorld({
    answer: (req, kind) => (kind === "correction" ? answer?.(req) : research(req, kind)),
    page: url => (url === LINK ? reply(status, html, LINK) : null),
    ...extra
  });
  world.store.setSetting("profile", profile);
  world.store.upsertJobs([job]);
  world.store.setSetting("corrections", { items, other: "kept" });
  return world;
}

const flag = (field, note = "this looks wrong", over = {}) => ({ id: "ag-acme1", field, note, filed: "2026-12-07", applied: null, ...over });
const run = (jobs = world.store.listJobs()) => resolveCorrections({ ctx: world.ctx, task: world.task, jobs });
const inbox = () => world.store.getSetting("corrections").items;
const stored = (id = "ag-acme1") => world.store.listJobs().find(j => j.id === id);

// The stored role as an earlier search left it: researched, its employer and
// city kept in the cache. Then a day passes before the user flags something.
async function researched() {
  const job = await enrichJob(stored(), { ctx: world.ctx, task: world.task, profile: PROFILE });
  world.store.upsertJobs([job]);
  world.task.lines.length = 0;
  world.advance(DAY);
}

describe("a flagged detail the posting settles is corrected, with the source on the record", () => {
  test("the posting states a range, the app shows an estimate", async () => {
    const job = baseJob({
      salary: "$85K–$125K (est.)", salaryQuote: "", salarySource: "estimate",
      scores: { comp: 7, rolefit: 8 },
      why: { comp: { note: "Estimated from the levels.fyi band for this level.", src: "https://www.levels.fyi/companies/acme" }, rolefit: baseJob().why.rolefit }
    });
    const done = flag("salary", "posting says $67,000-$98,000, app shows an estimate", { filed: "2026-12-01", applied: "2026-12-02", resolution: "old" });
    setup({
      job, items: [flag("salary", "posting says $67,000-$98,000, app shows an estimate"), done],
      html: postingPage({ lines: [PAY_LINE] }),
      answer: () => ({ stated: true, value: "$67,000 - $98,000 USD", quote: PAY_LINE })
    });
    const jobs = world.store.listJobs();
    const out = await run(jobs);

    assert.equal(out.resolved, 1);
    assert.equal(out.changed.length, 1);
    const fixed = out.changed[0];
    assert.equal(fixed.salary, "$67K–$98K (posted)");
    assert.equal(fixed.salaryQuote, "$67,000 - $98,000 USD");
    assert.equal(fixed.salarySource, "posted");
    assert.equal(fixed.scores.comp, 3, "the pay score follows the pay: midpoint $111K against a $175K target");
    assert.equal(fixed.why.comp.src, LINK);
    assert.equal(fixed.listing, "active");
    assert.deepEqual(gateErrors(fixed, GATE), []);
    // On the record, naming where the new value came from.
    assert.deepEqual(fixed.dataHistory.at(-1), {
      date: TODAY, field: "salary", from: "$85K–$125K (est.)", to: "$67K–$98K (posted)",
      reason: `You flagged this. The posting states "$67,000 - $98,000 USD" — source: ${LINK}`
    });

    // Saved: the job, and the item's mark, together.
    assert.equal(stored().salary, "$67K–$98K (posted)");
    assert.equal(stored().updated_at, fixed.updated_at);
    const [item, old] = inbox();
    assert.equal(item.applied, TODAY);
    assert.equal(item.resolution, `Changed the pay range from "$85K–$125K (est.)" to "$67K–$98K (posted)": the posting states "$67,000 - $98,000 USD" (${LINK}).`);
    assert.deepEqual(old, done, "an item already dealt with is left exactly as it was");
    assert.equal(world.store.getSetting("corrections").other, "kept");
    // The caller's working list now holds the fix, so it cannot write the old value back.
    assert.equal(jobs.find(j => j.id === "ag-acme1").salary, "$67K–$98K (posted)");

    // One narrow call: the posting text, the stage for reading facts, no web search.
    assert.deepEqual(world.fetched, [LINK]);
    assert.equal(world.calls.length, 1);
    const call = world.calls[0];
    assert.equal(call.stage, "discover");
    assert.equal(call.webSearch, false);
    assert.equal(call.signal, world.task.signal);
    assert.match(call.prompt, /DETAIL TO RE-CHECK: the pay range/);
    assert.match(call.prompt, /a hint, not evidence\): posting says \$67,000-\$98,000/);
    assert.ok(call.prompt.includes(PAY_LINE));
    assert.deepEqual(world.task.lines, [
      "Checking the detail you flagged as wrong.",
      `Acme, Inc. — Process Engineer: ${item.resolution}`
    ]);
  });

  test("the title is read from the posting's own record, verbatim, with no model call", async () => {
    setup({ items: [flag("role", "the title is Senior Process Engineer II")], html: postingPage({ title: "Senior Process Engineer II" }) });
    const out = await run();
    assert.equal(world.calls.length, 0);
    assert.equal(out.changed[0].role, "Senior Process Engineer II");
    assert.deepEqual(out.changed[0].dataHistory.at(-1), {
      date: TODAY, field: "role", from: "Process Engineer", to: "Senior Process Engineer II",
      reason: `You flagged this. The posting gives it as "Senior Process Engineer II" — source: ${LINK}`
    });
    assert.equal(inbox()[0].applied, TODAY);
  });

  test("a role that turns out to be in another city loses the old city's figures and gets the new city's", async () => {
    // Richmond's gym could not be found: Columbus's must not stand in for it.
    const richmondFacts = metroFacts({ col: { ...metroFacts().col, index: 101.3, url: "https://www.bestplaces.net/cost_of_living/city/virginia/richmond" }, places: { gym: noPlace() } });
    setup({
      items: [flag("loc", "it's in Richmond")], html: postingPage({ city: "Richmond", region: "VA" }),
      extra: { answer: (req, kind) => (kind === "metro" && /CITY: Richmond/.test(req.prompt) ? richmondFacts : research(req, kind)) }
    });
    await researched();
    const out = await run();
    const moved = out.changed[0];
    assert.equal(moved.loc, "Richmond, VA");
    assert.match(world.calls.filter(c => /CITY:/.test(c.prompt)).at(-1).prompt, /CITY: Richmond, VA/);
    assert.equal(world.asked("culture"), 1, "the employer did not move: its research is not repeated");
    assert.equal(moved.loc_.col, "COL 101.3 (US=100); +15% vs Omaha 87.9 — BestPlaces Jul 2026");
    assert.equal(moved.loc_.gym, "", "Columbus's gym is not Richmond's");
    assert.ok(!("gym" in moved.loc_.ls) && !("gym" in moved.why));
    assert.ok(moved.sources.some(s => /Richmond, VA$/.test(s.name)));
    const [cleared, relocated] = moved.dataHistory.slice(-2);
    assert.deepEqual(cleared, {
      date: TOMORROW, field: "loc_", from: "COL 91.8 (US=100); +4% vs Omaha 87.9 — BestPlaces Jul 2026", to: "",
      reason: "The role is in \"Richmond, VA\", not \"Columbus, OH\", so the old place's figures were cleared"
    });
    assert.equal(relocated.field, "loc");
    assert.match(relocated.reason, /source: https:\/\/careers\.acme\.com/);
    assert.deepEqual(gateErrors(moved, GATE), []);
  });

  test("U.S.-person status: 'in-ear' is not export law, and the equal-opportunity line is not a requirement", async () => {
    setup({
      job: baseJob({ itar: true }), items: [flag("itar", "nothing in the posting asks for citizenship")],
      html: postingPage({ lines: ["You will fit in-ear hearing protection for the bottling line."] }),
      answer: () => ({ stated: false, value: "no", quote: "" })
    });
    const out = await run();
    assert.equal(out.changed[0].itar, false);
    assert.deepEqual(out.changed[0].dataHistory.at(-1).to, "no");
    assert.equal(out.changed[0].listing, "active");
  });

  test("a flagged location figure is re-researched even though the kept research is fresh", async () => {
    // The first lookup finds $2,224; a second one, $2,320.
    let lookups = 0;
    const higher = metroFacts({ rent: { ...metroFacts().rent, amount: 2320 } });
    setup({
      items: [flag("rent", "rent there is higher than that")],
      extra: { answer: (req, kind) => (kind === "metro" ? (lookups++ ? higher : metroFacts()) : research(req, kind)) }
    });
    await researched();
    assert.equal(world.asked("metro"), 1);
    const out = await run();
    assert.equal(world.asked("metro"), 2, "the kept research is a day old, and it is exactly what the user disputes");
    const now = out.changed[0];
    assert.equal(now.loc_.rent, "3BR median $2,320/mo — Columbus metro, Zillow Jun 2026");
    const entry = now.dataHistory.at(-1);
    assert.equal(entry.date, TOMORROW);
    assert.equal(entry.field, "loc_");
    assert.equal(entry.from, "3BR median $2,224/mo — Columbus metro, Zillow Jun 2026");
    assert.equal(entry.to, "3BR median $2,320/mo — Columbus metro, Zillow Jun 2026");
    assert.match(entry.reason, /^You flagged this\. Location figures re-read for Columbus, OH — source: .*zillow\.com/);
    assert.match(inbox()[0].resolution, /^Re-read the location figures for Columbus, OH: it now reads "3BR median \$2,320\/mo/);
  });

  test("a flagged culture score is researched again, and the new score goes on the record", async () => {
    setup({
      job: baseJob({ scores: { comp: 5, rolefit: 8, wlb: 9 }, why: { ...baseJob().why, wlb: { note: "Old research.", src: "https://www.glassdoor.com/old" } } }),
      items: [flag("wlb", "people there work weekends")]
    });
    const out = await run();
    assert.equal(world.asked("culture"), 1);
    const now = out.changed[0];
    assert.equal(now.scores.wlb, 7);
    assert.deepEqual({ ...now.dataHistory.at(-1), reason: "" }, { date: TODAY, field: "scores.wlb", from: "9", to: "7", reason: "" });
    assert.match(now.dataHistory.at(-1).reason, /source: https:\/\/www\.glassdoor\.com\/Reviews\/Acme-Reviews-E1\.htm$/);
  });

  test("a pay score worked out for the old figure goes when no new one can be worked out (no target band set)", async () => {
    const job = baseJob({
      salary: "$85K–$125K (est.)", salaryQuote: "", salarySource: "estimate", scores: { comp: 7, rolefit: 8 },
      why: { comp: { note: "Estimated from the levels.fyi band.", src: "https://www.levels.fyi/x" }, rolefit: baseJob().why.rolefit }
    });
    setup({ job, profile: {}, items: [flag("salary")], html: postingPage({ lines: [PAY_LINE] }), answer: () => ({ stated: true, value: "$67,000 - $98,000 USD", quote: PAY_LINE }) });
    const out = await run();
    const fixed = out.changed[0];
    assert.equal(fixed.salary, "$67K–$98K (posted)");
    assert.ok(!("comp" in fixed.scores), "left out of the match %, not kept from the wrong pay");
    assert.ok(!("comp" in fixed.why));
    assert.deepEqual(gateErrors(fixed, GATE), []);
  });

  test("the user's own pay score survives a pay correction", async () => {
    const job = baseJob({
      salary: "$85K–$125K (est.)", salaryQuote: "", salarySource: "estimate", scores: { comp: 9, rolefit: 8 },
      why: { comp: { note: "My own read: the equity is worth a lot.", src: "" }, rolefit: baseJob().why.rolefit }
    });
    setup({ job, items: [flag("salary")], html: postingPage({ lines: [PAY_LINE] }), answer: () => ({ stated: true, value: "$67,000 - $98,000 USD", quote: PAY_LINE }) });
    const out = await run();
    assert.equal(out.changed[0].salary, "$67K–$98K (posted)");
    assert.equal(out.changed[0].scores.comp, 9);
    assert.deepEqual(out.changed[0].why.comp, job.why.comp);
  });
});

describe("a flagged detail that cannot be settled goes to the review lane, untouched", () => {
  test("the posting does not say: the value stays, the role asks the user, the item is answered", async () => {
    setup({ items: [flag("level", "it's a senior role")], answer: () => ({ stated: false, value: "", quote: "" }) });
    const out = await run();
    assert.equal(out.resolved, 1);
    const job = out.changed[0];
    assert.equal(job.level, "Mid", "never a guess");
    assert.equal(job.listing, "review");
    assert.deepEqual(job.review.reasons, [{
      code: "ambiguous-field",
      detail: "You flagged the level as wrong (\"it's a senior role\"), but the posting does not say what level the role is, so the stored value was left as it is.",
      src: LINK
    }]);
    assert.equal(job.review.since, TODAY);
    assert.equal(job.review.decision, null);
    assert.deepEqual(gateErrors(job, GATE), [], "a review-lane role with its reason passes the lane checks");
    assert.equal(stored().listing, "review");
    assert.equal(inbox()[0].applied, TODAY);
    assert.equal(inbox()[0].resolution, "Couldn't confirm this: the posting does not say what level the role is. The stored value was left as it is and the role is now under \"Needs your call\".");
  });

  test("a figure the model 'copied' that is not in the posting is not believed", async () => {
    setup({ items: [flag("salary")], answer: () => ({ stated: true, value: "$160,000 - $190,000", quote: "The range is $160,000 - $190,000." }) });
    const out = await run();
    assert.equal(out.changed[0].salary, "$67K–$98K (posted)");
    assert.equal(out.changed[0].listing, "review");
    assert.match(out.changed[0].review.reasons[0].detail, /could not be found in the posting's own text/);
  });

  test("Gate B: a posted range is never replaced by an estimate, even one read from the role's own link", async () => {
    // A role whose link is a job board, holding a range it was told was posted.
    const board = "https://www.linkedin.com/jobs/view/123";
    const job = baseJob({ link: board, salary: "$100K–$120K (posted)", salaryQuote: "$100,000 - $120,000", salarySource: "posted", sources: [] });
    world = makeWorld({ answer: () => ({ stated: true, value: "$67,000 - $98,000 USD", quote: PAY_LINE }), page: url => (url === board ? reply(200, postingPage({ lines: [PAY_LINE] }), board) : null) });
    world.store.setSetting("profile", PROFILE);
    world.store.upsertJobs([job]);
    world.store.setSetting("corrections", { items: [flag("salary")] });
    const out = await run();
    assert.equal(out.changed[0].salary, "$100K–$120K (posted)", "the stated range stays");
    assert.equal(out.changed[0].listing, "review");
    assert.match(out.changed[0].review.reasons[0].detail, /may not replace a posted one/);
  });

  test("an unreadable posting and a closed one are each said plainly, with no model call", async () => {
    setup({ items: [flag("salary")], status: 503, html: "Service unavailable" });
    await run();
    assert.equal(world.calls.length, 0);
    assert.match(inbox()[0].resolution, /^Couldn't confirm this: the posting could not be read\./);
    world.close();

    setup({ items: [flag("salary")], status: 404, html: "gone" });
    const out = await run();
    assert.equal(out.changed[0].listing, "review");
    assert.match(inbox()[0].resolution, /^Couldn't confirm this: the posting appears to have been taken down\./);
  });

  test("an export-control line the model says is not a requirement is not settled by the model", async () => {
    setup({
      job: baseJob({ itar: true }), items: [flag("itar")],
      html: postingPage({ lines: ["Applicants must be a U.S. person as defined by ITAR."] }),
      answer: () => ({ stated: false, value: "no", quote: "" })
    });
    const out = await run();
    assert.equal(out.changed[0].itar, true);
    assert.equal(out.changed[0].listing, "review");
  });

  test("a detail no posting can settle ('other', 'link') goes straight to the user, with no fetch", async () => {
    setup({ items: [flag("other", "the team is actually in Westerville")] });
    const out = await run();
    assert.deepEqual(world.fetched, []);
    assert.equal(out.changed[0].listing, "review");
    assert.match(out.changed[0].review.reasons[0].detail, /^You flagged the detail as wrong/);
  });

  test("a correction that would break a data check is not written; the user is asked instead", async () => {
    // The role's posting link is the employer's own, but the source it lists
    // as "the posting" is a job board: a range written as "posted" would fail
    // Gate C. So it is not written.
    const job = baseJob({
      salary: "$85K–$125K (est.)", salaryQuote: "", salarySource: "estimate",
      why: { comp: { note: "Estimated from levels.fyi.", src: "https://www.levels.fyi/x" }, rolefit: baseJob().why.rolefit },
      sources: [{ name: "Posting copy", url: "https://www.linkedin.com/jobs/view/1" }]
    });
    setup({ job, items: [flag("salary")], html: postingPage({ lines: [PAY_LINE] }), answer: () => ({ stated: true, value: "$67,000 - $98,000 USD", quote: PAY_LINE }) });
    const out = await run();
    assert.equal(out.changed[0].salary, "$85K–$125K (est.)");
    assert.equal(out.changed[0].listing, "review");
    assert.match(inbox()[0].resolution, /did not pass Job Hound's own data checks/);
  });

  test("a role the user set aside is not pulled back into the list; the item is still answered", async () => {
    const job = baseJob({ listing: "deprecated", review: { reasons: [], since: "", decision: "dismissed", decidedAt: "2026-12-01", decidedBy: "user", note: "" } });
    setup({ job, items: [flag("level")], answer: () => ({ stated: false, value: "", quote: "" }) });
    const out = await run();
    assert.deepEqual(out.changed, [], "nothing about the role changed");
    assert.equal(stored().listing, "deprecated");
    assert.equal(stored().review.decision, "dismissed");
    assert.equal(out.resolved, 1);
    assert.equal(inbox()[0].resolution, "Couldn't confirm this: the posting does not say what level the role is. The stored value was left as it is.");
  });
});

describe("every item is answered, or stays open on purpose", () => {
  test("a value the posting confirms stands, and the item says why", async () => {
    setup({ items: [flag("loc", "wrong city")], html: postingPage({ city: "Columbus", region: "Ohio" }) });
    const out = await run();
    assert.deepEqual(out.changed, []);
    assert.equal(out.resolved, 1);
    assert.equal(inbox()[0].resolution, `The posting gives the location as "Columbus, Ohio", the same place the app shows. Nothing was changed. Checked against ${LINK}.`);
  });

  test("a role no longer in the list is answered as such", async () => {
    setup({ items: [flag("salary", "x", { id: "ag-gone" })] });
    const out = await run();
    assert.equal(out.resolved, 1);
    assert.equal(inbox()[0].resolution, "That role is no longer in your list, so there was nothing to re-check.");
  });

  test("when the AI cannot be reached the item stays open for the next search, and nothing is written", async () => {
    setup({ items: [flag("salary")], answer: () => { throw new Error("socket hang up"); } });
    const before = stored();
    const out = await run();
    assert.deepEqual(out, { changed: [], resolved: 0 });
    assert.equal(inbox()[0].applied, null);
    assert.deepEqual(stored(), before);
    assert.deepEqual(world.task.lines.slice(1), ["Couldn't re-check the pay range you flagged on Acme, Inc. — Process Engineer this time; it stays on the list for the next search."]);
  });

  test("two flags on one role: the second builds on the first", async () => {
    const job = baseJob({ salary: "$85K–$125K (est.)", salaryQuote: "", salarySource: "estimate", why: { comp: { note: "est.", src: "https://www.levels.fyi/x" } } });
    setup({
      job, items: [flag("salary"), flag("role", "title", { filed: "2026-12-06" })],
      html: postingPage({ title: "Process Engineer II", lines: [PAY_LINE] }),
      answer: () => ({ stated: true, value: "$67,000 - $98,000 USD", quote: PAY_LINE })
    });
    const out = await run();
    assert.equal(out.resolved, 2);
    assert.equal(out.changed.length, 1);
    assert.equal(stored().salary, "$67K–$98K (posted)");
    assert.equal(stored().role, "Process Engineer II");
    assert.deepEqual(stored().dataHistory.map(h => h.field), ["salary", "role"]);
  });

  test("a flag withdrawn while it was being checked: nothing is saved, and the user is not told it was", async () => {
    setup({
      items: [flag("salary")], html: postingPage({ lines: [PAY_LINE] }),
      answer: () => { world.store.setSetting("corrections", { items: [] }); return { stated: true, value: "$67,000 - $98,000 USD", quote: PAY_LINE }; }
    });
    const job = baseJob({ salary: "$85K–$125K (est.)", salaryQuote: "", salarySource: "estimate", why: { comp: { note: "est.", src: "https://www.levels.fyi/x" } } });
    world.store.upsertJobs([job]);
    const out = await run();
    assert.deepEqual(out, { changed: [], resolved: 0 });
    assert.equal(stored().salary, "$85K–$125K (est.)");
    assert.match(world.task.lines.at(-1), /withdrawn or already answered while it was being checked, so nothing was changed\.$/);
  });

  test("a cancelled search writes nothing for the item in flight, and it stays open", async () => {
    setup({ items: [flag("salary"), flag("level")], html: postingPage({ lines: [PAY_LINE] }), answer: () => { world.task.abort(); return { stated: true, value: "$67,000 - $98,000 USD", quote: PAY_LINE }; } });
    const before = stored();
    const out = await run();
    assert.deepEqual(out, { changed: [], resolved: 0 });
    assert.deepEqual(inbox().map(i => i.applied), [null, null]);
    assert.deepEqual(stored(), before);
  });

  test("an empty inbox, or none at all, does nothing and says nothing", async () => {
    setup({ items: [flag("salary", "x", { applied: "2026-12-01" })] });
    assert.deepEqual(await run(), { changed: [], resolved: 0 });
    world.store.setSetting("corrections", null);
    assert.deepEqual(await run(), { changed: [], resolved: 0 });
    assert.deepEqual(world.task.lines, []);
    assert.equal(world.fetched.length, 0);
  });

  test("never throws: a broken context is one sentence and an empty result", async () => {
    const lines = [];
    const out = await resolveCorrections({ ctx: {}, task: { log: l => lines.push(l) } });
    assert.deepEqual(out, { changed: [], resolved: 0 });
    assert.deepEqual(lines, ["Couldn't read the details you flagged as wrong this time; they stay on the list for the next search."]);
    assert.deepEqual(await resolveCorrections(), { changed: [], resolved: 0 });
  });

  test("without a list from the caller, the stored jobs are used", async () => {
    setup({ items: [flag("level")], answer: () => ({ stated: false, value: "", quote: "" }) });
    const out = await resolveCorrections({ ctx: world.ctx, task: world.task });
    assert.equal(out.resolved, 1);
    assert.equal(stored().listing, "review");
  });
});

// Fixture sanity: acme() and metroFacts() are what research() answers with.
test("the research fixtures fit the schemas the code asks for", () => {
  assert.ok(acme().found && metroFacts().found);
});
