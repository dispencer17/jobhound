// Harder cases for the search: what the first tests didn't try. Each case
// here is a way the run could write something untrue, write a role twice,
// crash on a settings row it should tolerate, or reach a machine it should
// never reach.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { searchPipeline } from "../../src/pipelines/search.mjs";
import { jobIdFor } from "../../src/domain/search-prompts.mjs";
import { gateErrors } from "../../src/domain/validate-jobs.mjs";
import { setup, ghBoard, ghLink, leverBoard, reply, titleIn, plainEnrich, PROFILE, TODAY } from "./search-helpers.mjs";

const idOf = n => jobIdFor(ghLink("acme", n));
const QUIET = [{ id: 1, title: "Accountant" }];
const tracked = (id, n, extra = {}) => ({ id, company: "Acme", role: `Process Engineer ${n}`, link: ghLink("acme", n), listing: "active", ...extra });

describe("one req, one role", () => {
  test("the same req found on the board and by the web search under another URL form is read once and added once", async t => {
    const other = "https://boards.greenhouse.io/acme/jobs/55";        // the board lists job-boards.greenhouse.io/acme/jobs/55?gh_jid=55
    const h = setup({
      profile: { ...PROFILE, run: { min_fit_to_add: 6 } },             // web search on
      routes: [ghBoard("acme", [{ id: 55, title: "Process Engineer", content: "Shelf life. ".repeat(30) }])],
      script: { web: { postings: [{ company: "Acme", title: "Process Engineer", location: "Richmond, VA", url: other, why: "w", snippet: "s" }], boards: [] } }
    });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(h.llm.of("extract").length, 1);
    assert.equal(h.store.listJobs().length, 1);
    assert.equal(result.added, 1);
  });

  test("a role the user added meanwhile under another URL form of the same req is not added a second time", async t => {
    let h;
    const board = [{ id: 77, title: "Process Engineer" }];
    h = setup({
      routes: [ghBoard("acme", board)],
      script: {
        score: () => {
          // While the search is scoring, the user pastes the same req in by hand.
          h.store.upsertJobs([{ id: "mine", company: "Acme", role: "Process Engineer", link: "https://boards.greenhouse.io/acme/jobs/77", listing: "active" }]);
          return { rolefit: 8, note: "n", flags: [] };
        }
      }
    });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    assert.deepEqual(h.store.listJobs().map(j => j.id), ["mine"]);
  });
});

describe("settings rows read as they are, not as they should be", () => {
  test("preferred places and the avoid list given as one string each do not end the run", async t => {
    const h = setup({
      profile: { ...PROFILE, locations: { preferred: "Richmond" }, avoid: "Accountant" },
      routes: [ghBoard("acme", [{ id: 90, title: "Process Engineer" }])],
      script: { extract: a => ({ title: titleIn(a.prompt), location: "Omaha, NE", remote: false, salaryQuote: null, level: "", tech: [], summary: "s" }) }
    });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(result.ok, true);
    // "Omaha, NE" is not "Richmond": the one-string list still counts.
    assert.deepEqual(h.job(idOf(90)).review.reasons.map(r => r.code), ["location-outside"]);
  });

  test("target titles given as one string are still searched for", async t => {
    const h = setup({ profile: { ...PROFILE, target_titles: "Process Engineer" }, routes: [ghBoard("acme", [{ id: 91, title: "Process Engineer" }])] });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(result.ok, true);
    assert.equal(result.added, 1);
  });

  test("a threshold cleared to blank in the app is the default, not zero", async t => {
    const h = setup({
      profile: { ...PROFILE, run: { ...PROFILE.run, min_fit_to_add: "  ", max_new_roles_per_run: " " } },
      routes: [ghBoard("acme", [{ id: 92, title: "Process Engineer" }])],
      script: { score: { rolefit: 3, note: "weak", flags: [] } }
    });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    // 3/10 against the default 6 (and its 2-point band) is not a fit at all.
    assert.equal(h.store.listJobs().length, 0);
    assert.equal(result.counts.notAFit, 1);
  });
});

describe("what the user did while the search was running (more)", () => {
  test("a note and feedback the user added to an open question are kept when the same question is raised again", async t => {
    let h;
    const open = { reasons: [{ code: "orphaned-posting", detail: "…", src: "" }], since: "2026-11-24", decision: null, decidedAt: "", decidedBy: "", note: "" };
    h = setup({
      routes: [ghBoard("acme", [...QUIET, { id: 900, title: "Process Engineer" }], { alsoOpen: [210] })],
      jobs: [tracked("t210", 210, { listing: "review", review: open })],
      script: {
        score: () => {
          const j = h.job("t210");
          h.store.upsertJobs([{ ...j, review: { ...j.review, note: "asked the recruiter", feedback: { tags: ["still-open"], note: "they replied", at: TODAY } } }]);
          return { rolefit: 8, note: "n", flags: [] };
        }
      }
    });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    const job = h.job("t210");
    assert.equal(job.listing, "review");
    assert.equal(job.review.reasons[0].code, "orphaned-posting");
    assert.equal(job.review.since, "2026-11-24");
    assert.equal(job.review.note, "asked the recruiter");
    assert.deepEqual(job.review.feedback, { tags: ["still-open"], note: "they replied", at: TODAY });
    assert.equal(job.lastVerified, TODAY);
  });

  test("a history entry written meanwhile is kept beside the run's own", async t => {
    let h;
    h = setup({
      routes: [ghBoard("acme", [{ id: 211, title: "Accountant" }, { id: 901, title: "Process Engineer" }])],
      jobs: [tracked("t211", 211, { listing: "deprecated", deprecatedReason: "x", deadStrikes: 2 })],
      script: {
        score: () => {
          const j = h.job("t211");
          h.store.upsertJobs([{ ...j, dataHistory: [{ date: TODAY, field: "notes", from: "", to: "x", reason: "you edited it" }] }]);
          return { rolefit: 8, note: "n", flags: [] };
        }
      }
    });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    const job = h.job("t211");
    assert.equal(job.listing, "active");
    assert.deepEqual(job.dataHistory.map(e => e.reason), ["you edited it", "still listed on the employer's own job board — the earlier removal was wrong"]);
    assert.equal(result.resurrected, 1);
  });
});

describe("never a guess written as fact", () => {
  test("a new role whose pay lost its source on the way is stored without that pay, and asks", async t => {
    const enrich = plainEnrich();
    // Something between scoring and the write left a figure with no word on where it came from.
    enrich.enrichJob = async job => ({ ...job, salary: "$155K–$190K", scores: { ...job.scores, comp: 8 }, why: { ...job.why, comp: { note: "guessed", src: "" } } });
    const h = setup({ routes: [ghBoard("acme", [{ id: 93, title: "Process Engineer" }])], enrich });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    const job = h.job(idOf(93));
    assert.equal(job.listing, "review");
    assert.equal(job.review.reasons[0].code, "ambiguous-field");
    assert.match(job.review.reasons[0].detail, /where the pay figure came from/);
    assert.match(job.review.reasons[0].detail, /left off/);
    assert.equal(job.salary, undefined);
    assert.equal(job.salaryQuote, undefined);
    assert.equal(job.salarySource, undefined);
    assert.equal(job.scores.comp, undefined);
    assert.equal(job.why.comp, undefined);
    assert.deepEqual(gateErrors(job).filter(f => f.gate === "B" || f.gate === "C"), []);
  });

  test("one \"gone\" never deprecates a role on an unread board, whatever the configuration says", async t => {
    const down = url => (url.endsWith("/boards/acme/jobs?content=true") ? reply(500, "down", { type: "text/plain" }) : undefined);
    const h = setup({ routes: [down], jobs: [tracked("t220", 220)], config: { DEAD_STRIKES_REQUIRED: 1 } });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(h.job("t220").listing, "review");
    assert.equal(h.job("t220").review.reasons[0].code, "dead-1");
    assert.equal(result.deprecated, 0);
  });

  test("a listed role whose page answered with an error keeps the status it really got", async t => {
    const page = "https://jobs.lever.co/newco/abc-1";
    const h = setup({
      boards: [{ type: "lever", token: "newco", name: "NewCo", expectMin: 1 }],
      routes: [leverBoard("newco", [{ id: "abc-1", title: "Accountant" }]), url => (url === page ? reply(403, "denied", { type: "text/html" }) : undefined)],
      jobs: [{ id: "l1", company: "NewCo", role: "Accountant", link: page, listing: "active" }]
    });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    assert.equal(h.job("l1").listing, "active");                // the board wins
    assert.equal(h.job("l1").httpStatus, 403);
  });
});

describe("no evidence, no verdict", () => {
  const api = n => `https://boards-api.greenhouse.io/v1/boards/acme/jobs/${n}`;
  const busy = n => url => (url === api(n) ? reply(500, "busy", { type: "text/plain" }) : undefined);
  const down = url => (url.endsWith("/boards/acme/jobs?content=true") ? reply(500, "down", { type: "text/plain" }) : undefined);

  test("a removed role the user once kept is not brought back by a page that merely failed to load", async t => {
    // Kept once as "off the board, page still loads"; later removed when the page went too.
    const kept = { reasons: [{ code: "orphaned-posting", detail: "…" }], since: "2026-11-01", decision: "accepted", decidedBy: "user", decidedAt: "2026-11-02", note: "" };
    const h = setup({
      routes: [busy(230), ghBoard("acme", QUIET)],
      jobs: [tracked("t230", 230, { listing: "deprecated", deprecatedReason: "removed from the employer's board and the posting is gone", deadStrikes: 1, review: kept })]
    });
    t.after(() => h.close());
    const before = h.store.getJobRow("t230");

    const result = await searchPipeline(h.task, h.ctx);

    assert.deepEqual(h.store.getJobRow("t230"), before);        // still off the board, and nothing loaded: nothing to tell
    assert.equal(result.resurrected, 0);
    assert.equal(result.verified, 0);
    assert.equal(result.to_review, 0);
  });

  test("a removed role is not asked about again because its page is gone", async t => {
    // Removed by hand, or imported that way: no strikes on record. An unread
    // board and a 404 used to send it to "gone once — confirming next run".
    const h = setup({ routes: [down], jobs: [tracked("t231", 231, { listing: "deprecated", deprecatedReason: "x", deadStrikes: 0 })] });
    t.after(() => h.close());
    const before = h.store.getJobRow("t231");

    const result = await searchPipeline(h.task, h.ctx);

    assert.deepEqual(h.store.getJobRow("t231"), before);
    assert.equal(result.to_review, 0);
  });

  test("a role whose page couldn't be read is not counted as confirmed open", async t => {
    const h = setup({ routes: [down, busy(232)], jobs: [tracked("t232", 232)] });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    const job = h.job("t232");
    assert.equal(job.listing, "active");                       // a blip is not news…
    assert.equal(job.unreadableStrikes, 1);                    // …but it is counted
    assert.equal(job.lastVerified, TODAY);
    assert.equal(result.verified, 0);
    assert.equal(result.unconfirmed, 1);
    assert.doesNotMatch(result.message, /1 confirmed still open/);
    assert.match(result.message, /1 couldn't be checked this time/);
    assert.match(result.notes, /1 role\(s\) left as they were though their posting couldn't be read/);
  });
});

describe("links that are not job postings", () => {
  test("a board posting whose link is not a web page never becomes a role", async t => {
    const h = setup({
      boards: [{ type: "lever", token: "newco", name: "NewCo", expectMin: 1 }],
      routes: [url => (url === "https://api.lever.co/v0/postings/newco?mode=json"
        ? reply(200, [{ text: "Process Engineer", hostedUrl: "javascript:alert(1)", categories: { location: "Richmond, VA" }, descriptionPlain: "x" },
          { text: "Process Engineer II", hostedUrl: "http://192.168.1.1/jobs/1", categories: { location: "Richmond, VA" }, descriptionPlain: "x" }])
        : undefined)]
    });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(h.llm.calls.length, 0);
    assert.equal(h.store.listJobs().length, 0);
    assert.equal(result.counts.candidates, 0);
  });
});

describe("a model that can't be used", () => {
  test("a model the settings name but no provider offers is asked once, and said once", async t => {
    const gone = Object.assign(new Error("No connected provider offers a model called \"x\". Pick a model from the current list."), { kind: "model" });
    const h = setup({ routes: [ghBoard("acme", Array.from({ length: 6 }, (_, i) => ({ id: 950 + i, title: `Process Engineer ${i}` })))], script: { extract: () => { throw gone; } } });
    t.after(() => h.close());

    const result = await searchPipeline(h.task, h.ctx);

    assert.equal(h.llm.of("extract").length, 3);
    assert.equal(h.task.lines.filter(l => /No connected provider offers/.test(l)).length, 1);
    assert.equal(result.counts.failed, 6);
  });
});
