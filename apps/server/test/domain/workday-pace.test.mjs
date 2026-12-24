// Workday asked gently: one pacer spaces every Workday request a search makes,
// a budget caps the board poll's requests and is spent breadth first, and a
// 429 (or a Cloudflare challenge) is read as "slow down", never as a broken
// board or a closed req. No network: fake fetch, fake sleep, fake clock.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  readBoard, pollBoards, coveredCompanies, indexPostings, boardPresenceOf, checkLiveness, workdayPacer,
  WORKDAY_GAP_MS, LIMITED_MESSAGE, BUDGET_MESSAGE, SLOW_DOWN_WAIT_MS, RETRY_AFTER_CAP_MS, retryWaitMs, askedToSlowDown, isWorkdayLink
} from "../../src/domain/boards.mjs";
import { readConfig, MAX_WORKDAY_REQUESTS } from "../../src/domain/config.mjs";
import { httpStateOf } from "../../src/domain/lanes.mjs";
import { USER_AGENT } from "../../src/domain/net.mjs";
import { fetchPosting } from "../../src/domain/posting.mjs";
import { reply, fakeFetch, noSleep } from "./helpers.mjs";

const withHeaders = (r, headers) => ({ ...r, headers: new Map([...r.headers, ...Object.entries(headers)]) });
const slowDown = (headers = {}) => withHeaders(reply(429, "<html>slow down</html>", { type: "text/html" }), headers);
const challenge = status => withHeaders(reply(status, "<html>challenge</html>", { type: "text/html" }), { "cf-mitigated": "challenge" });

const wd = (tenant, name = tenant) => ({ type: "workday", tenant, site: "External", wd: 1, name, expectMin: 0 });
const post = (tenant, i) => ({ title: `Analyst ${i}`, externalPath: `/job/Springfield/Analyst_R${tenant}${String(i).padStart(4, "0")}`, locationsText: "Springfield, IL", postedOn: "Posted Today" });
const pageOf = (tenant, offset, size) => ({
  total: size,
  jobPostings: Array.from({ length: Math.max(0, Math.min(20, size - offset)) }, (_, k) => post(tenant, offset + k))
});
const tenantOf = url => new URL(url).hostname.split(".")[0];
// The first route that answers (fakeFetch takes one).
const either = (...routes) => (url, init) => { for (const r of routes) { const got = r(url, init); if (got) return got; } return undefined; };
// A fake Workday where each tenant serves `sizes[tenant]` reqs, and `refuse`
// decides, per call, whether to answer "slow down" instead.
function workday(sizes, refuse = () => null) {
  let n = 0;
  return fakeFetch((url, init) => {
    if (!url.includes(".myworkdayjobs.com/wday/cxs/")) return undefined;
    const t = tenantOf(url);
    const no = refuse(n++, t, init.json);
    if (no) return no;
    return reply(200, pageOf(t, init.json.offset, sizes[t] ?? 0));
  });
}
const asked = f => f.calls.filter(c => c.url.includes("myworkdayjobs")).map(c => `${tenantOf(c.url)}:${c.body.searchText}:${c.body.offset}`);
// A clock that only moves when something sleeps, so every wait is exact.
const fakeTime = () => {
  const t = { ms: 1_000_000, waits: [] };
  t.now = () => t.ms;
  t.sleep = async ms => { t.waits.push(ms); t.ms += ms; };
  return t;
};

describe("the Workday pacer", () => {
  test("waits the gap after the last Workday request ended; other addresses never wait", async () => {
    const time = fakeTime();
    const pacer = workdayPacer({ now: time.now, sleep: time.sleep });
    const f = pacer.wrap(async () => reply(200, {}));
    assert.equal(WORKDAY_GAP_MS, 12000);
    await f("https://alpha.wd1.myworkdayjobs.com/wday/cxs/alpha/External/jobs");
    await f("https://boards-api.greenhouse.io/v1/boards/initech/jobs");
    await f("https://boards-api.greenhouse.io/v1/boards/initech/jobs");
    assert.deepEqual(time.waits, [], "a Greenhouse board does not wait for Workday");
    time.ms += 3000;   // three seconds spent on other boards…
    await f("https://beta.wd5.myworkdayjobs.com/wday/cxs/beta/Jobs/job/x");
    assert.deepEqual(time.waits, [9000], "…count toward the gap");
    await f("https://alpha.wd1.myworkdayjobs.com/en-US/External/job/y");
    assert.deepEqual(time.waits, [9000, 12000]);
  });

  test("Workday requests go one at a time, even when asked for at once", async () => {
    let inFlight = 0, most = 0;
    const pacer = workdayPacer({ sleep: noSleep });
    const f = pacer.wrap(async () => { inFlight++; most = Math.max(most, inFlight); await new Promise(r => setImmediate(r)); inFlight--; return reply(200, {}); });
    await Promise.all([1, 2, 3].map(i => f(`https://t${i}.wd1.myworkdayjobs.com/wday/cxs/t${i}/External/jobs`)));
    assert.equal(most, 1);
  });

  test("wrapping twice with the same pacer does not wait twice", async () => {
    const time = fakeTime();
    const pacer = workdayPacer({ now: time.now, sleep: time.sleep });
    const once = pacer.wrap(async () => reply(200, {}));
    assert.equal(pacer.wrap(once), once);
  });

  test("a cancel ends the pacer's wait at once", async () => {
    const ac = new AbortController();
    const pacer = workdayPacer({ sleep: () => new Promise(() => {}), signal: ac.signal });
    const f = pacer.wrap(async () => reply(200, {}));
    await f("https://alpha.wd1.myworkdayjobs.com/x");
    const second = f("https://alpha.wd1.myworkdayjobs.com/y");
    setImmediate(() => ac.abort(new Error("stopped by the user")));
    await assert.rejects(second, /stopped by the user/);
  });

  test("a request's own time limit starts when it is sent, not when it starts waiting its turn", async t => {
    const link = "https://alpha.wd1.myworkdayjobs.com/en-US/External/job/Springfield/Analyst_R0001";
    const record = { jobPostingInfo: { title: "Analyst", location: "Springfield, IL", jobDescription: `<p>${"Weekly reports. ".repeat(40)}</p>` } };
    for (const [name, read] of [
      ["a tracked role's check", opts => checkLiveness(link, opts)],
      ["a posting's page", opts => fetchPosting(link, opts)],
      ["a board", opts => readBoard(wd("alpha"), opts)]
    ]) {
      const time = fakeTime();
      const begun = [];
      const limits = t.mock.method(AbortSignal, "timeout", () => { begun.push(time.ms); return new AbortController().signal; });
      const sent = [];
      const pacer = workdayPacer({ now: time.now, sleep: time.sleep });
      const f = pacer.wrap(async (url, init) => {
        sent.push({ at: time.ms, limitBegan: begun.at(-1), signal: init.signal });
        return reply(200, String(url).endsWith("/jobs") ? pageOf("alpha", 0, 3) : record);
      });
      await read({ fetch: f, workdayPacer: pacer });
      await read({ fetch: f, workdayPacer: pacer });
      limits.mock.restore();
      assert.equal(sent.length, 2, name);
      assert.equal(sent[1].at - sent[0].at, WORKDAY_GAP_MS, `${name}: the second waited its turn`);
      assert.equal(sent[1].limitBegan, sent[1].at, `${name}: none of its time was spent waiting`);
    }
  });

  test("a cancel still reaches a request whose time limit was started afresh", async () => {
    const ac = new AbortController();
    const time = fakeTime();
    const pacer = workdayPacer({ now: time.now, sleep: time.sleep, signal: ac.signal });
    const signals = [];
    const f = pacer.wrap(async (_url, init) => { signals.push(init.signal); return reply(200, pageOf("alpha", 0, 3)); });
    await readBoard(wd("alpha"), { fetch: f, workdayPacer: pacer, signal: ac.signal });
    ac.abort(new Error("stopped"));
    assert.equal(signals[0].aborted, true);
  });

  test("a board read is paced by it too: the gap between pages", async () => {
    const time = fakeTime();
    await readBoard(wd("alpha"), { fetch: workday({ alpha: 45 }), sleep: time.sleep, now: time.now });
    assert.deepEqual(time.waits, [WORKDAY_GAP_MS, WORKDAY_GAP_MS]);
  });
});

describe("the board poll's Workday budget, spent breadth first", () => {
  const tenants = ["alpha", "beta", "gamma"].map(t => wd(t));
  const big = { alpha: 100, beta: 100, gamma: 100 };

  test("the default budget is a tunable", () => {
    assert.equal(MAX_WORKDAY_REQUESTS, 24);
    assert.equal(readConfig({ MAX_WORKDAY_REQUESTS: "12" }).MAX_WORKDAY_REQUESTS, 12);
  });

  test("the first term for every tenant, then the next term, within the budget", async () => {
    const f = workday(big);
    const { health } = await pollBoards([], null, { boards: tenants, fetch: f, sleep: noSleep, searchTerms: ["nurse", "pharmacist"], workdayBudget: 5, random: () => 0 });
    assert.deepEqual(asked(f), ["alpha:nurse:0", "beta:nurse:0", "gamma:nurse:0", "alpha:pharmacist:0", "beta:pharmacist:0"]);
    // Every tenant was asked something: each is an ordinary searched read.
    assert.deepEqual(health.map(h => [h.ok, h.partial, !!h.skipped, !!h.limited]), [[true, true, false, false], [true, true, false, false], [true, true, false, false]]);
  });

  test("second pages only once every tenant has had every term", async () => {
    const f = workday({ alpha: 100 });
    await pollBoards([], null, { boards: [wd("alpha")], fetch: f, sleep: noSleep, searchTerms: ["nurse", "pharmacist"], workdayBudget: 3, random: () => 0 });
    assert.deepEqual(asked(f), ["alpha:nurse:0", "alpha:pharmacist:0", "alpha:nurse:20"]);
  });

  test("a term that ended on a short page costs nothing more", async () => {
    const f = workday({ alpha: 5, beta: 100 });
    await pollBoards([], null, { boards: [wd("alpha"), wd("beta")], fetch: f, sleep: noSleep, searchTerms: ["nurse"], workdayBudget: 40, random: () => 0 });
    assert.deepEqual(asked(f), ["alpha:nurse:0", "beta:nurse:0", "beta:nurse:20", "beta:nurse:40"]);
  });

  test("a tenant the budget never reached is not read this time — not broken, not limited, not coverage", async () => {
    const f = workday(big);
    const lines = [];
    const { health } = await pollBoards([], line => lines.push(line), { boards: tenants, fetch: f, sleep: noSleep, searchTerms: ["nurse"], workdayBudget: 2, random: () => 0 });
    assert.equal(f.calls.length, 2);
    const gamma = health[2];
    assert.deepEqual([gamma.ok, gamma.skipped, gamma.limited, gamma.count, gamma.error], [false, true, undefined, 0, BUDGET_MESSAGE]);
    assert.ok(lines.some(l => l.includes("NOT READ") && l.includes(BUDGET_MESSAGE)));
    assert.deepEqual([...coveredCompanies(health)], []);
  });

  test("every poll asks for the user's first title; the other titles and the tenants start somewhere else each time (opts.random)", async () => {
    const f = workday(big);
    await pollBoards([], null, { boards: tenants, fetch: f, sleep: noSleep, searchTerms: ["nurse", "pharmacist", "dentist"], workdayBudget: 7, random: () => 0.5 });
    assert.deepEqual(asked(f), [
      "beta:nurse:0", "gamma:nurse:0", "alpha:nurse:0",
      "beta:dentist:0", "gamma:dentist:0", "alpha:dentist:0",
      "beta:pharmacist:0"
    ]);
    // Health stays in the order the boards were given.
  });

  test("a budget of 0 asks Workday nothing", async () => {
    const f = workday(big);
    const { health } = await pollBoards([], null, { boards: tenants, fetch: f, sleep: noSleep, searchTerms: ["nurse"], workdayBudget: 0 });
    assert.equal(f.calls.length, 0);
    assert.ok(health.every(h => h.skipped && h.error === BUDGET_MESSAGE));
  });

  test("progress is told after every board and every Workday request, ending at the total", async () => {
    const seen = [];
    const gh = url => (url.startsWith("https://boards-api.greenhouse.io/") ? reply(200, { jobs: [] }) : undefined);
    const wdRoute = (url, init) => (url.includes("myworkdayjobs") ? reply(200, pageOf(tenantOf(url), init.json.offset, 3)) : undefined);
    await pollBoards([], null, {
      boards: [wd("alpha"), { type: "greenhouse", token: "initech", name: "Initech", expectMin: 0 }, wd("beta")],
      fetch: fakeFetch(either(gh, wdRoute)), sleep: noSleep, searchTerms: ["nurse"], workdayBudget: 10, progress: p => seen.push(p)
    });
    const last = seen.at(-1);
    assert.deepEqual([last.done, last.total, last.workdayAsked, last.workdayBudget], [3, 3, 2, 10]);
    assert.ok(seen.some(p => p.workdayAsked === 1 && p.done < 3), "told while Workday was still being read");
  });

  test("the other boards are read while Workday's gaps pass", async () => {
    let workdayWaiting = null;
    const order = [];
    const gh = url => {
      if (!url.startsWith("https://boards-api.greenhouse.io/")) return undefined;
      order.push("greenhouse");
      return reply(200, { jobs: [] });
    };
    const wdRoute = (url, init) => {
      if (!url.includes("myworkdayjobs")) return undefined;
      order.push(`workday:${tenantOf(url)}`);
      return reply(200, pageOf(tenantOf(url), init.json.offset, 3));
    };
    // Workday's gap only ends once the Greenhouse board has been read.
    const sleep = ms => (ms === WORKDAY_GAP_MS ? new Promise(r => { workdayWaiting = r; }) : Promise.resolve());
    const reading = pollBoards([], null, {
      boards: [wd("alpha"), wd("beta"), { type: "greenhouse", token: "initech", name: "Initech", expectMin: 0 }],
      fetch: fakeFetch(either(gh, wdRoute)), sleep, now: () => 0, searchTerms: ["nurse"], random: () => 0
    });
    while (!order.includes("greenhouse") || !workdayWaiting) await new Promise(r => setImmediate(r));
    assert.deepEqual([...order].sort(), ["greenhouse", "workday:alpha"], "Greenhouse was read while Workday waited to ask beta");
    workdayWaiting();
    const { health } = await reading;
    assert.deepEqual(health.map(h => h.name), ["alpha", "beta", "Initech"], "health in the order the boards were given");
  });
});

describe("asked to slow down", () => {
  test("what counts: a 429, or a 403/503 carrying Cloudflare's challenge; a plain 403 or 503 does not", () => {
    assert.equal(askedToSlowDown(slowDown()), true);
    assert.equal(askedToSlowDown(challenge(403)), true);
    assert.equal(askedToSlowDown(challenge(503)), true);
    assert.equal(askedToSlowDown(reply(403, "no")), false);
    assert.equal(askedToSlowDown(reply(503, "down")), false);
    assert.equal(askedToSlowDown(reply(200, {})), false);
    assert.equal(askedToSlowDown(null), false);
  });

  test("the wait: Retry-After in seconds or as a date, capped; a fixed wait without one", () => {
    const now = Date.parse("2026-12-01T12:00:00Z");
    assert.equal(retryWaitMs(slowDown({ "retry-after": "7" }), now), 7000);
    assert.equal(retryWaitMs(slowDown({ "retry-after": "600" }), now), RETRY_AFTER_CAP_MS);
    assert.equal(retryWaitMs(slowDown({ "retry-after": "Tue, 01 Dec 2026 12:00:20 GMT" }), now), 20000);
    assert.equal(retryWaitMs(slowDown({ "retry-after": "Tue, 01 Dec 2026 11:00:00 GMT" }), now), 0, "a date already past: no wait beyond the pacing");
    assert.equal(retryWaitMs(slowDown({ "retry-after": "soon" }), now), SLOW_DOWN_WAIT_MS);
    assert.equal(retryWaitMs(slowDown(), now), SLOW_DOWN_WAIT_MS);
    assert.ok(RETRY_AFTER_CAP_MS <= 60000 && SLOW_DOWN_WAIT_MS <= 30000);
  });

  test("a single refusal: wait as told, ask once more with the same request and User-Agent, and read on", async () => {
    const time = fakeTime();
    const agents = [];
    const f = workday({ alpha: 5 }, n => (n === 0 ? slowDown({ "retry-after": "7" }) : null));
    const spy = async (url, init) => { agents.push(init.headers["User-Agent"]); return f(url, init); };
    const got = await readBoard(wd("alpha"), { fetch: spy, sleep: time.sleep, now: time.now });
    assert.equal(got.length, 5);
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.calls[0].body, f.calls[1].body, "the very same request again");
    assert.deepEqual(agents, [USER_AGENT, USER_AGENT], "never disguised");
    assert.deepEqual(time.waits, [7000, WORKDAY_GAP_MS - 7000], "the Retry-After, then what was left of the gap");
  });

  test("a challenge with no Retry-After waits the fixed time (which covers the gap)", async () => {
    const time = fakeTime();
    const f = workday({ alpha: 5 }, n => (n === 0 ? challenge(403) : null));
    await readBoard(wd("alpha"), { fetch: f, sleep: time.sleep, now: time.now });
    assert.deepEqual(time.waits, [SLOW_DOWN_WAIT_MS]);
  });

  test("a plain 403 is still an ordinary failure, not asked again", async () => {
    const f = workday({ alpha: 5 }, () => reply(403, "forbidden", { type: "text/plain" }));
    await assert.rejects(readBoard(wd("alpha"), { fetch: f, sleep: noSleep }), /→ 403/);
    assert.equal(f.calls.length, 1);
  });

  test("refused twice: no third request, and a read on its own says so in a sentence", async () => {
    const f = workday({ alpha: 5 }, () => slowDown());
    await assert.rejects(readBoard(wd("alpha"), { fetch: f, sleep: noSleep }), e => e.message === LIMITED_MESSAGE && e.limited === true);
    assert.equal(f.calls.length, 2, "one retry, no more");
  });

  test("in a poll, Workday is asked nothing more once it refused twice; other boards still are", async () => {
    // alpha: page one answers, page two is refused twice. beta read its one
    // short page before that. gamma: never asked.
    const f0 = workday({ alpha: 45, beta: 5, gamma: 5 }, (n, t, body) => (t === "alpha" && body.offset === 20 ? slowDown() : null));
    const gh = url => (url.startsWith("https://boards-api.greenhouse.io/v1/boards/initech/")
      ? reply(200, { jobs: [{ id: 1, title: "Analyst", absolute_url: "https://job-boards.greenhouse.io/initech/jobs/1", location: { name: "Springfield, IL" }, content: "" }] })
      : undefined);
    const f = async (url, init) => (url.includes("greenhouse") ? gh(url) : f0(url, init));
    const lines = [];
    const { postings, health } = await pollBoards([], line => lines.push(line), {
      boards: [wd("alpha", "Alpha Foods"), wd("beta", "Beta Bank"), wd("gamma", "Gamma Air"), { type: "greenhouse", token: "initech", name: "Initech", expectMin: 1 }],
      fetch: f, sleep: noSleep, random: () => 0
    });
    // Skimmed breadth first: alpha's first page, beta's, gamma's, then alpha's second.
    assert.deepEqual(asked(f0), ["alpha::0", "beta::0", "gamma::0", "alpha::20", "alpha::20"]);

    const [alpha, beta, gamma, initech] = health;
    assert.deepEqual([alpha.ok, alpha.limited, alpha.partial, alpha.count, alpha.error], [false, true, true, 20, LIMITED_MESSAGE]);
    assert.deepEqual([beta.ok, beta.count], [true, 5]);
    assert.deepEqual([gamma.ok, gamma.count], [true, 5]);
    assert.equal(initech.ok, true);
    assert.ok(lines.some(l => l.includes("NOT READ") && l.includes(LIMITED_MESSAGE)));

    // What alpha gave before it refused is kept, marked partial.
    const fromAlpha = postings.filter(p => p.company === "Alpha Foods");
    assert.equal(fromAlpha.length, 20);
    assert.ok(fromAlpha.every(p => p.partial === true));

    // A board not read in full is never coverage: a role tracked there is
    // unknown, never absent; a req it did read is listed.
    const covered = coveredCompanies(health);
    assert.ok(!covered.has("Alpha Foods"));
    const index = indexPostings(postings);
    const missing = { company: "Alpha Foods", link: "https://alpha.wd1.myworkdayjobs.com/en-US/External/job/Springfield/Analyst_Ralpha9999" };
    const listed = { company: "Alpha Foods", link: `https://alpha.wd1.myworkdayjobs.com/en-US/External${post("alpha", 3).externalPath}` };
    assert.equal(boardPresenceOf(missing, index, covered), "unknown");
    assert.equal(boardPresenceOf(listed, index, covered), "listed");
  });

  test("tenants not yet asked when Workday refused are reported limited, not left for the budget", async () => {
    const f = workday({ alpha: 5, beta: 5 }, () => slowDown());
    const { health } = await pollBoards([], null, { boards: [wd("alpha"), wd("beta")], fetch: f, sleep: noSleep, searchTerms: ["nurse"], random: () => 0 });
    assert.equal(f.calls.length, 2);
    assert.deepEqual(health.map(h => [h.ok, !!h.limited, !!h.skipped, h.error]), [[false, true, false, LIMITED_MESSAGE], [false, true, false, LIMITED_MESSAGE]]);
  });

  test("a cancel ends a slow-down wait at once, however long it was going to be", async () => {
    const ac = new AbortController();
    const f = workday({ alpha: 5 }, () => slowDown({ "retry-after": "60" }));
    const never = () => new Promise(() => {});   // a wait that would never end by itself
    const reading = readBoard(wd("alpha"), { fetch: f, sleep: never, signal: ac.signal });
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    ac.abort(new Error("stopped by the user"));
    await assert.rejects(reading, /stopped by the user/);
    assert.equal(f.calls.length, 1, "the retry was never sent");
  });

  test("a cancel ends a whole poll at once, Workday's gaps and the other boards' pauses included", async () => {
    const ac = new AbortController();
    const gh = url => (url.startsWith("https://boards-api.greenhouse.io/") ? reply(200, { jobs: [] }) : undefined);
    const wdRoute = (url, init) => (url.includes("myworkdayjobs") ? reply(200, pageOf(tenantOf(url), init.json.offset, 3)) : undefined);
    const reading = pollBoards([], null, {
      boards: [wd("alpha"), wd("beta"), { type: "greenhouse", token: "initech", name: "Initech" }, { type: "greenhouse", token: "globex", name: "Globex" }],
      fetch: fakeFetch(either(gh, wdRoute)), sleep: () => new Promise(() => {}), signal: ac.signal, searchTerms: ["nurse"]
    });
    setImmediate(() => ac.abort(new Error("stopped")));
    await assert.rejects(reading, /stopped/);
  });

  test("the real timer is cleared by a cancel, not left running", async () => {
    const ac = new AbortController();
    const f = workday({ alpha: 5 }, () => slowDown({ "retry-after": "60" }));
    const started = Date.now();
    const reading = readBoard(wd("alpha"), { fetch: f, signal: ac.signal });   // the module's own sleep
    setTimeout(() => ac.abort(new Error("stopped")), 20);
    await assert.rejects(reading, /stopped/);
    assert.ok(Date.now() - started < 5000);
  });
});

describe("a single posting's check, asked to slow down", () => {
  const wdLink = "https://alpha.wd1.myworkdayjobs.com/en-US/External/job/Springfield/Analyst_R0001";
  const ghLink = "https://job-boards.greenhouse.io/initech/jobs/12";

  test("Workday's job API answering 429: unknown, flagged, never gone", async () => {
    const live = await checkLiveness(wdLink, { fetch: fakeFetch(() => slowDown()) });
    assert.equal(live.state, "ambiguous");
    assert.equal(live.limited, true);
    assert.equal(httpStateOf(live), "ambiguous");
    assert.ok(isWorkdayLink(wdLink));
  });

  test("checks of Workday links share the search's pacer", async () => {
    const time = fakeTime();
    const pacer = workdayPacer({ now: time.now, sleep: time.sleep });
    const f = fakeFetch(() => reply(200, { jobPostingInfo: { title: "Analyst" } }));
    await checkLiveness(wdLink, { fetch: f, workdayPacer: pacer });
    await checkLiveness(wdLink, { fetch: f, workdayPacer: pacer });
    assert.deepEqual(time.waits, [WORKDAY_GAP_MS]);
  });

  test("Greenhouse's job API and a plain page the same; a challenge too", async () => {
    assert.equal((await checkLiveness(ghLink, { fetch: fakeFetch(() => slowDown()) })).limited, true);
    assert.equal((await checkLiveness("https://careers.example.com/jobs/7", { fetch: fakeFetch(() => challenge(403)) })).limited, true);
  });

  test("a plain 403 page is blocked, not limited (the web lookup still applies to it)", async () => {
    const live = await checkLiveness("https://careers.example.com/jobs/7", { fetch: fakeFetch(() => reply(403, "no", { type: "text/html" })) });
    assert.equal(live.state, "ambiguous");
    assert.equal(live.limited, undefined);
    assert.equal(live.status, 403);
  });
});
