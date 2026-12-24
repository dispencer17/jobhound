// Re-checking tracked roles: two signals, lanes, and the plausibility guard.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { searchPipeline } from "../../src/pipelines/search.mjs";
import { setup, ghBoard, ghLink, leverBoard, reply, ACME, TODAY } from "./search-helpers.mjs";

// The board lists one req that matches nobody's profile, so nothing is ever a
// candidate in these tests: they are about the roles already tracked.
const QUIET = [{ id: 1, title: "Accountant" }];
const tracked = (id, n, extra = {}) => ({ id, company: "Acme", role: `Process Engineer ${n}`, link: ghLink("acme", n), listing: "active", ...extra });

describe("two signals for every tracked role", () => {
  test("gone from a fully read board and its req answers 404 → deprecated, with the reason", async t => {
    const h = setup({ routes: [ghBoard("acme", QUIET)], jobs: [tracked("t200", 200)] });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    const job = h.job("t200");
    assert.equal(job.listing, "deprecated");
    assert.equal(job.deprecatedReason, "removed from the employer's board and the posting is gone");
    assert.equal(job.boardPresence, "absent");
    assert.equal(job.httpStatus, 404);
    assert.equal(job.deadStrikes, 1);
    assert.equal(job.lastVerified, TODAY);
    assert.equal(job.role, "Process Engineer 200");          // everything else about the job is untouched
    assert.equal(result.deprecated, 1);
    assert.equal(result.verified, 0);
    assert.equal(h.llm.calls.length, 0);                     // settled without a model
    // Asked of Greenhouse's single-job API, never of the page (which would look alive).
    assert.ok(h.fetch.calls.some(c => c.url === "https://boards-api.greenhouse.io/v1/boards/acme/jobs/200"));
    assert.ok(!h.fetch.calls.some(c => c.url.startsWith("https://job-boards.greenhouse.io/")));
    assert.ok(h.task.said(/^Checking 1 tracked role…$/));
  });

  test("still listed → verified without any fetch of the posting", async t => {
    const h = setup({ routes: [ghBoard("acme", [{ id: 201, title: "Accountant" }])], jobs: [tracked("t201", 201, { deadStrikes: 1, unreadableStrikes: 2 })] });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    const job = h.job("t201");
    assert.equal(job.listing, "active");
    assert.equal(job.boardPresence, "listed");
    assert.equal(job.httpStatus, 200);
    assert.equal(job.deadStrikes, 0);
    assert.equal(job.unreadableStrikes, 0);
    assert.equal(job.verifiedAt, TODAY);
    assert.equal(result.verified, 1);
    assert.deepEqual(h.fetch.calls.map(c => c.url), ["https://boards-api.greenhouse.io/v1/boards/acme/jobs?content=true"]);
  });

  test("listed again after a wrong deprecation → restored, and its history says why", async t => {
    const h = setup({
      routes: [ghBoard("acme", [{ id: 202, title: "Accountant" }])],
      jobs: [tracked("t202", 202, { listing: "deprecated", deprecatedReason: "posting gone on 2 consecutive checks", deadStrikes: 2,
        dataHistory: [{ date: "2026-11-24", field: "listing", from: "active", to: "deprecated", reason: "410" }] })]
    });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    const job = h.job("t202");
    assert.equal(job.listing, "active");
    assert.equal(job.deprecatedReason, "");
    assert.equal(job.deadStrikes, 0);
    assert.equal(job.dataHistory.length, 2);
    assert.deepEqual(job.dataHistory[1], {
      date: TODAY, field: "listing", from: "deprecated", to: "active",
      reason: "still listed on the employer's own job board — the earlier removal was wrong"
    });
    assert.equal(result.resurrected, 1);
    assert.equal(result.verified, 1);
    assert.equal(result.deprecated, 0);
    assert.match(result.notes, /1 wrongly-deprecated role\(s\) restored/);
    assert.match(result.message, /1 restored after a wrong removal/);
  });

  test("deprecated and still gone → left exactly as it was, and not counted again", async t => {
    const h = setup({ routes: [ghBoard("acme", QUIET)], jobs: [tracked("t203", 203, { listing: "deprecated", deprecatedReason: "removed from the employer's board and the posting is gone", deadStrikes: 1 })] });
    t.after(() => h.close());
    const before = h.store.getJobRow("t203");

    const result = await searchPipeline(h.task, h.ctx);

    assert.deepEqual(h.store.getJobRow("t203"), before);      // no write: the 60-day re-check window can run out
    assert.equal(result.deprecated, 0);
    assert.equal(result.resurrected, 0);
    assert.equal(result.verified, 0);
  });

  test("a deprecated role is re-checked for 60 days, then left alone", async t => {
    const h = setup({ routes: [ghBoard("acme", [{ id: 204, title: "Accountant" }])], jobs: [tracked("t204", 204, { listing: "deprecated", deprecatedReason: "x" })] });
    t.after(() => h.close());
    h.clock.ms += 61 * 86400000;

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(h.job("t204").listing, "deprecated");
    assert.equal(result.resurrected, 0);
  });

  test("off the board but its req still answers → review: \"may have been filled\"", async t => {
    const h = setup({ routes: [ghBoard("acme", QUIET, { alsoOpen: [205] })], jobs: [tracked("t205", 205)] });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    const job = h.job("t205");
    assert.equal(job.listing, "review");
    assert.equal(job.review.reasons[0].code, "orphaned-posting");
    assert.equal(job.review.since, TODAY);
    assert.equal(job.review.decision, null);
    assert.equal(result.to_review, 1);
    assert.equal(result.review_open, 1);
  });

  test("a question the user already answered with \"keep it\" is not asked again", async t => {
    const answered = { reasons: [{ code: "orphaned-posting", detail: "…" }], since: "2026-11-01", decision: "accepted", decidedBy: "user", decidedAt: "2026-11-02", note: "" };
    const h = setup({ routes: [ghBoard("acme", QUIET, { alsoOpen: [206] })], jobs: [tracked("t206", 206, { review: answered })] });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    const job = h.job("t206");
    assert.equal(job.listing, "active");
    assert.deepEqual(job.review, answered);
    assert.equal(job.lastVerified, TODAY);
    assert.equal(result.to_review, 0);
    assert.equal(result.verified, 1);
  });

  test("an employer whose board couldn't be read: one \"gone\" is a rumour, two deprecate", async t => {
    // The board answers 500, so absence proves nothing; the req's own API says 404.
    const down = url => (url.endsWith("/boards/acme/jobs?content=true") ? reply(500, "down", { type: "text/plain" }) : undefined);
    const h = setup({ routes: [down], jobs: [tracked("t207", 207), tracked("t208", 208, { deadStrikes: 1 })] });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(h.job("t207").listing, "review");
    assert.equal(h.job("t207").review.reasons[0].code, "dead-1");
    assert.equal(h.job("t207").boardPresence, "unknown");
    assert.equal(h.job("t208").listing, "deprecated");
    assert.equal(h.job("t208").deprecatedReason, "posting gone on 2 consecutive checks");
    assert.deepEqual(result.boards_unreadable, ["Acme"]);
    assert.match(result.notes, /1 board\(s\) unreadable/);
    assert.ok(h.task.said(/1 couldn't be read this time: Acme\./));
  });

  test("listed on the board, but its own page says closed → review, nobody guesses", async t => {
    const page = "https://jobs.lever.co/newco/abc-1";
    const h = setup({
      boards: [{ type: "lever", token: "newco", name: "NewCo", expectMin: 1 }],
      routes: [
        leverBoard("newco", [{ id: "abc-1", title: "Accountant" }, { id: "abc-2", title: "Accountant II" }]),
        url => (url === page ? reply(200, "<html><body><h1>Accountant</h1><p>This role is closed.</p></body></html>", { url: page, type: "text/html" }) : undefined),
        url => (url === "https://jobs.lever.co/newco/abc-2" ? reply(200, "<html><body>Apply now</body></html>", { url, type: "text/html" }) : undefined)
      ],
      jobs: [
        { id: "l1", company: "NewCo", role: "Accountant", link: page, listing: "active" },
        { id: "l2", company: "NewCo", role: "Accountant II", link: "https://jobs.lever.co/newco/abc-2", listing: "active" }
      ]
    });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(h.job("l1").listing, "review");
    assert.equal(h.job("l1").review.reasons[0].code, "ambiguous-field");
    assert.match(h.job("l1").review.reasons[0].detail, /still lists this role, but its own page says it is closed/);
    assert.equal(h.job("l2").listing, "active");
    assert.equal(h.job("l2").httpStatus, 200);
    assert.equal(result.to_review, 1);
    assert.equal(result.verified, 1);
  });

  test("past the per-run page limit, a role the board lists is still confirmed; only the others wait", async t => {
    const page = n => `https://jobs.lever.co/newco/abc-${n}`;
    const h = setup({
      boards: [ACME, { type: "lever", token: "newco", name: "NewCo", expectMin: 1 }],
      routes: [ghBoard("acme", QUIET), leverBoard("newco", [{ id: "abc-1", title: "Accountant" }, { id: "abc-2", title: "Accountant II" }])],
      config: { MAX_PAGE_CHECKS: 1 },
      jobs: [
        tracked("t210", 210, { lastVerified: "2026-11-01" }),        // longest unchecked: read first
        { id: "l1", company: "NewCo", role: "Accountant", link: page(1), listing: "active", lastVerified: "2026-12-01" },
        { id: "l2", company: "NewCo", role: "Accountant II", link: page(2), listing: "active", lastVerified: "2026-12-01" },
        tracked("t211", 211, { lastVerified: "2026-12-02" })
      ]
    });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(h.job("t210").listing, "deprecated");
    // The board lists these two; their pages were not read, but the board alone settles them.
    for (const id of ["l1", "l2"]) {
      assert.equal(h.job(id).listing, "active");
      assert.equal(h.job(id).lastVerified, TODAY);
    }
    assert.ok(!h.fetch.calls.some(c => c.url.startsWith("https://jobs.lever.co/")));
    // Not listed, and over the limit: left exactly as it was, for the next search.
    assert.equal(h.job("t211").lastVerified, "2026-12-02");
    assert.ok(!h.fetch.calls.some(c => c.url.endsWith("/jobs/211")));
    assert.ok(h.task.said(/^1 tracked role was left for the next search — 1 posting is read per run, longest-unchecked first\.$/));
    assert.equal(result.verified, 2);
    assert.equal(result.deprecated, 1);
  });
});

describe("the plausibility guard", () => {
  // Four tracked Acme roles, none of them listed on a board that was read in
  // full, and every req's API answers 404. Without the guard that is four
  // deprecations in one run — the shape of a real matching bug that once read
  // nearly every tracked req at one employer as absent.
  const four = [300, 301, 302, 303].map(n => tracked(`t${n}`, n));

  test("nearly all of an employer's roles going absent at once is not believed", async t => {
    const h = setup({ routes: [ghBoard("acme", QUIET)], jobs: four });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    for (const j of h.store.listJobs()) {
      assert.equal(j.boardPresence, "unknown");
      assert.equal(j.listing, "review");                     // one "gone" with no board to back it: a rumour
      assert.equal(j.review.reasons[0].code, "dead-1");
    }
    assert.equal(result.deprecated, 0);
    assert.deepEqual(result.boards_doubted, ["Acme"]);
    assert.match(result.notes, /not believed: 4 of 4 tracked Acme roles are missing from a board that was read in full/);
    assert.ok(h.task.said(/^4 of 4 tracked Acme roles are missing .* Acme's board is being treated as unread for this search\.$/));
  });

  test("one or two reqs closing is ordinary, and is believed", async t => {
    const board = [{ id: 300, title: "Accountant" }, { id: 301, title: "Accountant" }, { id: 302, title: "Accountant" }];
    const h = setup({ routes: [ghBoard("acme", board)], jobs: four });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(h.job("t303").listing, "deprecated");
    assert.equal(result.deprecated, 1);
    assert.equal(result.verified, 3);
    assert.deepEqual(result.boards_doubted, []);
    assert.doesNotMatch(result.notes, /not believed/);
  });
});

describe("pages that can't be judged by code alone", () => {
  const WALLED = "https://www.globex.example/careers/job/process-engineer-prototype-line-1";
  const blockedJob = { id: "tf", company: "Globex", role: "Process Engineer, Prototype Line", loc: "Richmond, VA", link: WALLED, listing: "active", unreadableStrikes: 2 };
  const blocked = url => (url === WALLED ? reply(403, "<html>Access Denied</html>", { type: "text/html" }) : undefined);

  test("a page that blocks scripts is looked up on the web: seen open → stays, with where", async t => {
    const h = setup({
      routes: [ghBoard("acme", QUIET), blocked], jobs: [blockedJob],
      script: { blocked: { verdict: "live", evidence: "Listed on the careers site, posted 3 days ago", url: "https://jobright.ai/jobs/info/1" } }
    });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    const [call] = h.llm.of("blocked");
    assert.equal(call.stage, "discover");
    assert.equal(call.webSearch, true);
    assert.match(call.prompt, /Process Engineer, Prototype Line/);
    const job = h.job("tf");
    assert.equal(job.listing, "active");
    assert.equal(job.unreadableStrikes, 0);
    assert.equal(job.httpStatus, 403);
    assert.deepEqual(job.sources, [{ name: "seen open (web search)", url: "https://jobright.ai/jobs/info/1" }]);
    assert.equal(result.verified, 1);
    assert.ok(h.task.said(/the page blocks automated reading \(HTTP 403\); a web check says it is still open\./));
  });

  test("…seen closed → the ordinary \"gone once\" question, with the evidence kept in its history", async t => {
    const h = setup({
      routes: [ghBoard("acme", QUIET), blocked], jobs: [blockedJob],
      script: { blocked: { verdict: "dead", evidence: "Job board says no longer accepting applications", url: "" } }
    });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    const job = h.job("tf");
    assert.equal(job.listing, "review");
    assert.equal(job.review.reasons[0].code, "dead-1");
    assert.deepEqual(job.dataHistory, [{ date: TODAY, field: "listing", from: "active", to: "review",
      reason: "page blocks scripts; web check: Job board says no longer accepting applications" }]);
  });

  // A blocked page is looked up on the web BEFORE a strike counts. When the
  // lookup itself fails, it was never made,
  // so nothing is counted — the role is left for the next search, as the
  // run's own message says.
  test("…and when the web check itself fails, nothing is counted against the role — never a guess", async t => {
    const h = setup({
      routes: [ghBoard("acme", QUIET), blocked], jobs: [{ ...blockedJob, unreadableStrikes: 2 }],
      script: { blocked: () => { throw new Error("the provider timed out"); } }
    });
    t.after(() => h.close());
    const before = h.store.getJobRow("tf").updated_at;
    h.clock.ms += 60000;   // a write now would move updated_at

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(h.job("tf").listing, "active", "a third strike would have sent it to Needs your input");
    assert.equal(h.job("tf").unreadableStrikes, 2);
    assert.equal(h.store.getJobRow("tf").updated_at, before, "the role is not written at all");
    assert.equal(result.counts.failed, 1);
    assert.match(result.notes, /1 posting\(s\) the model couldn't process this run \(first problem: the provider timed out\)/);
    assert.ok(h.task.said(/web check for Globex — Process Engineer, Prototype Line .*not counted against it/), h.task.lines.join("\n"));
  });

  test("only so many blocked pages are looked up per run; the rest count as unread", async t => {
    const jobs = [1, 2, 3].map(n => ({ ...blockedJob, id: `tf${n}`, link: `${WALLED}${n}`, unreadableStrikes: 0 }));
    const h = setup({
      routes: [ghBoard("acme", QUIET), url => (url.startsWith(WALLED) ? reply(403, "no", { type: "text/html" }) : undefined)],
      jobs, config: { MAX_BLOCKED_CHECKS: 2 },
      script: { blocked: { verdict: "live", evidence: "open", url: "https://example.com/seen" } }
    });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    assert.equal(h.llm.of("blocked").length, 2);
    assert.deepEqual(h.store.listJobs().map(j => j.unreadableStrikes).sort(), [0, 0, 1]);
  });

  test("a page that redirected somewhere else gets a second opinion from its excerpt", async t => {
    const link = "https://careers.example.com/jobs/senior-widget-engineer-991";
    const h = setup({
      routes: [ghBoard("acme", QUIET), url => (url === link ? reply(200, "<html><body><h1>Careers at Example</h1><p>See all of our open roles.</p></body></html>", { url: "https://careers.example.com/", type: "text/html" }) : undefined)],
      jobs: [{ id: "rd", company: "Example", role: "Senior Widget Engineer", link, listing: "active", deadStrikes: 1 }],
      script: { liveness: { verdict: "dead", reason: "landed on the careers home page" } }
    });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    const [call] = h.llm.of("liveness");
    assert.equal(call.stage, "discover");
    assert.notEqual(call.webSearch, true);
    assert.match(call.prompt, /Job: Example — Senior Widget Engineer\nFetch result: redirected\nPage excerpt:\nCareers at Example/);
    assert.equal(h.job("rd").listing, "deprecated");
    assert.equal(h.job("rd").deprecatedReason, "posting gone on 2 consecutive checks");
    assert.equal(result.deprecated, 1);
  });

  test("an unclear second opinion never becomes \"dead\"", async t => {
    const link = "https://careers.example.com/jobs/senior-widget-engineer-991";
    const h = setup({
      routes: [ghBoard("acme", QUIET), url => (url === link ? reply(200, "<html><body>Careers at Example</body></html>", { url: "https://careers.example.com/", type: "text/html" }) : undefined)],
      jobs: [{ id: "rd", company: "Example", role: "Senior Widget Engineer", link, listing: "active", deadStrikes: 1 }],
      script: { liveness: { verdict: "probably dead?", reason: "" } }
    });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    assert.equal(h.job("rd").listing, "active");
    assert.equal(h.job("rd").unreadableStrikes, 1);
    assert.equal(h.job("rd").deadStrikes, 1);
  });
});

describe("what the user did while the search was running", () => {
  // The model call for the one candidate is where "meanwhile" happens.
  const board = [{ id: 400, title: "Accountant" }, { id: 401, title: "Accountant" }, { id: 402, title: "Accountant" }, { id: 900, title: "Process Engineer" }];
  const jobs = [400, 401, 402].map(n => tracked(`t${n}`, n));

  test("a note typed meanwhile is kept; a role deleted or dismissed meanwhile stays that way", async t => {
    let h;
    const meanwhile = () => {
      h.store.upsertJobs([
        { ...h.job("t400"), notes: "called the recruiter" },
        { ...h.job("t401"), deleted: true },
        { ...h.job("t402"), listing: "deprecated", review: { reasons: [], decision: "dismissed", decidedBy: "user", decidedAt: TODAY } }
      ]);
      return { rolefit: 8, note: "n", flags: [] };
    };
    h = setup({ routes: [ghBoard("acme", board)], jobs, script: { score: meanwhile } });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(h.job("t400").notes, "called the recruiter");
    assert.equal(h.job("t400").lastVerified, TODAY);          // …and still got its re-check
    assert.equal(h.store.getJobRow("t401").deleted, true);
    assert.equal(h.job("t402").listing, "deprecated");
    assert.equal(h.job("t402").review.decision, "dismissed");
    assert.equal(h.job("t402").lastVerified, undefined);
    assert.equal(result.verified, 1);                         // counted from what was really written
    assert.equal(result.added, 1);
  });

  test("a role with an old data problem of its own is still re-checked and deprecated", async t => {
    // Imported data carries failures like this one (Gate G). Refusing the
    // liveness write would leave a closed posting showing as open.
    const stale = tracked("t500", 500, { loc_: { col: "broadly mid-market for a metro of its size" } });
    const h = setup({ routes: [ghBoard("acme", [{ id: 1, title: "Accountant" }])], jobs: [stale] });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(h.job("t500").listing, "deprecated");
    assert.equal(result.deprecated, 1);
  });
});

describe("boards beyond the roster", () => {
  test("the profile's watch boards and the remembered ones are read too, once each", async t => {
    const h = setup({
      profile: { target_titles: ["Process Engineer"], run: { discover: false }, watch_boards: [{ type: "greenhouse", token: "watchco", name: "WatchCo" }, null, "junk"] },
      settings: { discovered_boards: { boards: [{ type: "greenhouse", token: "foundco", name: "FoundCo" }, { ...ACME }] } },
      routes: [ghBoard("acme", QUIET), ghBoard("watchco", [{ id: 11, title: "Process Engineer" }]), ghBoard("foundco", [{ id: 12, title: "Process Engineer" }])]
    });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.deepEqual(h.fetch.calls.filter(c => c.url.endsWith("?content=true")).map(c => c.url.split("/")[5]), ["acme", "watchco", "foundco"]);
    assert.deepEqual(h.store.listJobs().map(j => j.company).sort(), ["FoundCo", "WatchCo"]);
    assert.equal(result.added, 2);
    assert.ok(h.task.said(/^Read 3 job boards and found 3 open postings\.$/));
  });
});
