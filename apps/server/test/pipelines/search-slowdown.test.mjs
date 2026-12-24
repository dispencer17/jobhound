// A site asking the search to slow down says nothing about a tracked role:
// no strike, no question, nothing written; the role waits for the next search.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { searchPipeline } from "../../src/pipelines/search.mjs";
import { LIMITED_MESSAGE } from "../../src/domain/boards.mjs";
import { setup, ghBoard, ghLink, reply, ACME } from "./search-helpers.mjs";

const QUIET = [{ id: 1, title: "Accountant" }];
const slowDown = () => ({ ...reply(429, "<html>slow down</html>", { type: "text/html" }), headers: new Map([["content-type", "text/html"], ["retry-after", "5"]]) });

describe("asked to slow down during a search", () => {
  test("a tracked role whose posting check answers 429 is left exactly as it was", async t => {
    const initech = url => (url.startsWith("https://boards-api.greenhouse.io/v1/boards/initech/jobs/") ? slowDown() : undefined);
    const h = setup({
      routes: [ghBoard("acme", QUIET), initech],
      jobs: [{ id: "t1", company: "Initech", role: "Analyst", link: ghLink("initech", 5), listing: "active", unreadableStrikes: 1 }]
    });
    t.after(() => h.close());

    await searchPipeline(h.task, h.ctx);

    const job = h.job("t1");
    assert.equal(job.listing, "active");
    assert.equal(job.unreadableStrikes, 1, "no strike for being asked to slow down");
    assert.equal(job.lastVerified, undefined, "not written at all");
    assert.equal(h.llm.calls.filter(c => c.kind === "blocked").length, 0, "no web lookup for a rate limit on an ATS's own API");
    assert.ok(h.task.said(/1 tracked role was left for the next search: the site asked Job Hound to slow down/));
  });

  test("Workday limiting the board poll: its boards are reported unread, and its tracked roles are not asked about", async t => {
    const alpha = { type: "workday", tenant: "alpha", site: "External", wd: 1, name: "Alpha Foods", expectMin: 0 };
    const beta = { type: "workday", tenant: "beta", site: "External", wd: 1, name: "Beta Bank", expectMin: 0 };
    const refuse = url => (url.includes(".myworkdayjobs.com/") ? slowDown() : undefined);
    const h = setup({
      boards: [ACME, alpha, beta],
      routes: [ghBoard("acme", QUIET), refuse],
      jobs: [{ id: "w1", company: "Alpha Foods", role: "Analyst", link: "https://alpha.wd1.myworkdayjobs.com/en-US/External/job/Springfield/Analyst_R0001", listing: "active" }]
    });
    t.after(() => h.close());
    h.ctx.search.random = () => 0;   // Workday's tenants in the order given

    await searchPipeline(h.task, h.ctx);

    const workdayCalls = h.fetch.calls.filter(c => c.url.includes("myworkdayjobs"));
    assert.equal(workdayCalls.length, 2, "alpha's first request and its one retry; beta and the role's job API never asked");
    assert.ok(workdayCalls.every(c => c.url.startsWith("https://alpha.wd1.myworkdayjobs.com/wday/cxs/alpha/External/jobs")));
    assert.ok(h.task.said(/Workday is limiting requests right now, so 2 Workday boards were not read in full\. The next search tries again\./));
    assert.ok(h.serverLog.some(l => l.includes(LIMITED_MESSAGE)));

    const job = h.job("w1");
    assert.equal(job.listing, "active");
    assert.equal(job.unreadableStrikes ?? 0, 0);
    assert.equal(job.deadStrikes ?? 0, 0);
    assert.ok(h.task.said(/1 tracked role was left for the next search/));
  });

  test("over the Workday budget: the boards left over are named as left for the next search, and progress is shown", async t => {
    const tenant = name => ({ type: "workday", tenant: name, site: "External", wd: 1, name: name[0].toUpperCase() + name.slice(1), expectMin: 0 });
    const page = url => (url.includes(".myworkdayjobs.com/wday/cxs/") ? reply(200, { total: 0, jobPostings: [] }) : undefined);
    const h = setup({
      boards: [ACME, tenant("alpha"), tenant("beta"), tenant("gamma")],
      routes: [ghBoard("acme", QUIET), page],
      config: { MAX_WORKDAY_REQUESTS: 2 }
    });
    t.after(() => h.close());
    h.ctx.search.random = () => 0;

    await searchPipeline(h.task, h.ctx);

    assert.equal(h.fetch.calls.filter(c => c.url.includes("myworkdayjobs")).length, 2, "the budget, and not one request more");
    assert.ok(h.task.said(/^1 Workday board was left for the next search: a search asks Workday at most 2 times, and each search picks at random which to ask first.$/));
    assert.ok(!h.task.said(/Workday is limiting/), "a board the budget left out is not \"limited\"");
    assert.ok(h.task.said(/^Reading job boards: 4 of 4… \(Workday: 2 of at most 2 requests\)$/));
  });
});
