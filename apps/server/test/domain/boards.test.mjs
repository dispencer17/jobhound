// Board reading, req matching and liveness — run with:
//   node --test apps/server/test/domain/boards.test.mjs
//
// Two groups. The first is board detection and partial reads. In the second,
// each test is the mechanical form of a rule that, as prose, failed to stop a
// false deprecation. No test here touches the network — fetch is always a stub.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  detectBoard, readBoard, coveredCompanies, boardKey, pollBoards, prefilter, normUrl,
  stripHtml, stripQuery, reqKey, workdayReqId, indexPostings, findPosting, boardPresenceOf, existingKeys,
  checkLiveness, postingIdentity, boardByName, livenessReadsPage, WORKDAY_GAP_MS
} from "../../src/domain/boards.mjs";
import { BOARDS } from "../../src/domain/config.mjs";
import { httpStateOf, implausibleAbsences } from "../../src/domain/lanes.mjs";
import { chk, reply, fakeFetch, noSleep } from "./helpers.mjs";

// =====================================================================
// board detection and partial reads (10 cases)
// =====================================================================

// ---------- board detection ----------
chk("greenhouse posting → its board", () => detectBoard("https://job-boards.greenhouse.io/spacex/jobs/7"), { type: "greenhouse", token: "spacex" });
chk("greenhouse embed → its board", () => detectBoard("https://boards.greenhouse.io/embed/job_board?for=xai"), { type: "greenhouse", token: "xai" });
chk("ashby name with a space", () => detectBoard("https://jobs.ashbyhq.com/Acme%20Labs/abc"), { type: "ashby", token: "Acme Labs" });
chk("workday with a locale", () => detectBoard("https://acme.wd1.myworkdayjobs.com/en-US/External/job/Tulsa/X_1"), { type: "workday", tenant: "acme", site: "External", wd: 1 });
chk("workday without a locale", () => detectBoard("https://kla.wd1.myworkdayjobs.com/Search"), { type: "workday", tenant: "kla", site: "Search", wd: 1 });
chk("an unreadable careers site → null (found by web search instead)", () => detectBoard("https://www.tesla.com/careers/search/job/1"), null);
chk("not a URL → null", () => detectBoard("widgetco"), null);

// ---------- partial reads are not coverage ----------
chk("a searched/partial board can't prove a req closed", () => [...coveredCompanies([
  { name: "Globex", ok: true, count: 900 }, { name: "Initech", ok: true, count: 101, partial: true }, { name: "Dead", ok: false, count: 0 }
])], ["Globex"]);

// ---------- workday: partial reads ----------
// These two run with NO fetch passed in, against a replaced globalThis.fetch,
// which proves a caller that passes nothing still gets the global one.
const legacyWorkdayFetch = async (url, init) => reply(200, { total: 500, jobPostings: JSON.parse(init.body).offset === 0 ? Array.from({ length: 3 }, (_, i) => ({ title: "Process Engineer " + i, externalPath: `/job/x/${JSON.parse(init.body).searchText}-${i}` })) : [] });
const withGlobalFetch = async (stub, fn) => {
  const real = globalThis.fetch;
  globalThis.fetch = stub;
  try { return await fn(); } finally { globalThis.fetch = real; }
};
chk("workday searched per term, merged, marked partial", () => withGlobalFetch(legacyWorkdayFetch, async () => {
  const wdSearched = await readBoard({ type: "workday", tenant: "acme", site: "External", wd: 1, name: "Acme" }, { searchTerms: ["process engineer", "quality engineer"] });
  return [wdSearched.length, wdSearched.partial];
}), [6, true]);
chk("workday skim with total > read is partial too", () => withGlobalFetch(legacyWorkdayFetch, async () => {
  const wdPaged = await readBoard({ type: "workday", tenant: "acme", site: "External", wd: 1, name: "Acme" }, {});
  return wdPaged.partial;
}), true);

// =====================================================================
// new
// =====================================================================

const GH = (token, jobs) => url => url.includes(`boards-api.greenhouse.io/v1/boards/${token}/jobs?content=true`) ? reply(200, { jobs }) : undefined;

describe("req ids: one key for a req, however its URL is written", () => {
  // Greenhouse's API returns
  //   https://boards.greenhouse.io/spacex/jobs/4000012345?gh_jid=4000012345
  // and splitting that on "/jobs/" gives "4000012345?gh_jid=4000012345", which
  // matches no stored link.
  test("the exact failure: splitting absolute_url on /jobs/ gives a string that is not the id", () => {
    const abs = "https://boards.greenhouse.io/spacex/jobs/4000012345?gh_jid=4000012345";
    assert.equal(abs.split("/jobs/")[1], "4000012345?gh_jid=4000012345");   // what the run compared
    assert.equal(reqKey(abs), "greenhouse:4000012345");                      // what it should have
  });

  test("the stored link and the board's URL for the same req agree", () => {
    assert.equal(reqKey("https://job-boards.greenhouse.io/spacex/jobs/4000012345"),
      reqKey("https://boards.greenhouse.io/spacex/jobs/4000012345?gh_jid=4000012345"));
  });

  test("a #fragment is ignored the same way", () => {
    assert.equal(reqKey("https://job-boards.greenhouse.io/spacex/jobs/4000012345#app"), "greenhouse:4000012345");
  });

  test("a Greenhouse req on the employer's own site is known by its ?gh_jid", () => {
    assert.equal(reqKey("https://www.initrode.example/open-vacancies/senior-process-engineer?gh_jid=7654321"), "greenhouse:7654321");
  });

  test("the embedded application form names it as ?token", () => {
    assert.equal(reqKey("https://boards.greenhouse.io/embed/job_app?for=xai&token=4455667"), "greenhouse:4455667");
  });

  // A Workday board lists JR012345-1; the stored link ends JR012345. An exact
  // comparison reported a healthy req as absent from a
  // board that had been read completely.
  test("Workday: the trailing -N the board adds is not part of the req id", () => {
    assert.equal(
      reqKey("https://globex.wd5.myworkdayjobs.com/en-US/Globex_Careers/job/Springfield-IL/Widget-Integration-Engineer_JR012345-1"),
      reqKey("https://globex.wd5.myworkdayjobs.com/Globex_Careers/job/Springfield-IL/Widget-Integration-Engineer_JR012345"));
    assert.equal(reqKey("https://globex.wd5.myworkdayjobs.com/Globex_Careers/job/Springfield-IL/Widget-Integration-Engineer_JR012345"), "workday:globex:jr012345");
  });

  test("workdayReqId strips the suffix from either side, and only a suffix", () => {
    assert.equal(workdayReqId("JR012345-1"), "JR012345");
    assert.equal(workdayReqId("JR012345"), "JR012345");
    assert.equal(workdayReqId("R-12345-2"), "R-12345");
    assert.equal(workdayReqId("R-12345"), "R-12345", "the number after the dash IS the id here");
    assert.equal(workdayReqId("REQ123456-12"), "REQ123456");
    assert.equal(workdayReqId(""), "");
  });

  test("two different Workday reqs never share a key", () => {
    const a = reqKey("https://intel.wd1.myworkdayjobs.com/External/job/Santa-Clara/Test-Engineer_JR0500001");
    const b = reqKey("https://intel.wd1.myworkdayjobs.com/External/job/Santa-Clara/Test-Engineer_JR0500002");
    assert.notEqual(a, b);
    assert.notEqual(reqKey("https://a.wd1.myworkdayjobs.com/S/job/x/T_R-100"), reqKey("https://a.wd1.myworkdayjobs.com/S/job/x/T_R-200"));
  });

  test("the same req number at two tenants is two reqs", () => {
    assert.notEqual(reqKey("https://intel.wd1.myworkdayjobs.com/External/job/x/T_JR1"), reqKey("https://micron.wd1.myworkdayjobs.com/External/job/x/T_JR1"));
  });

  test("where there is no req id to read, there is no key (the URL itself is compared)", () => {
    assert.equal(reqKey("https://jobs.lever.co/hooli"), "");
    assert.equal(reqKey("https://jobs.lever.co/hooli/not-a-posting-id"), "");
    assert.equal(reqKey("https://jobs.ashbyhq.com/Acme%20Labs"), "");
    assert.equal(reqKey("https://kla.wd1.myworkdayjobs.com/Search"), "");
    assert.equal(reqKey("not a url"), "");
    assert.equal(reqKey(""), "");
  });

  // Lever and Ashby name each req by a UUID of its own. The same req
  // is written several ways — the EU host, a trailing slash or /apply, upper
  // case, the employer's own careers page with ?ashby_jid= — and only the
  // UUID is the same in all of them.
  test("Lever and Ashby: the req's own UUID is the key, however the link is written", () => {
    const LEVER = "lever:3f0a1b2c-1111-2222-3333-444455556666";
    for (const u of [
      "https://jobs.lever.co/hooli/3f0a1b2c-1111-2222-3333-444455556666",
      "https://jobs.lever.co/hooli/3f0a1b2c-1111-2222-3333-444455556666/",
      "https://jobs.lever.co/hooli/3f0a1b2c-1111-2222-3333-444455556666/apply?lever-source=LinkedIn",
      "https://jobs.eu.lever.co/hooli/3F0A1B2C-1111-2222-3333-444455556666"
    ]) assert.equal(reqKey(u), LEVER, u);
    const ASHBY = "ashby:aaaaaaaa-1111-2222-3333-444455556666";
    for (const u of [
      "https://jobs.ashbyhq.com/Acme%20Labs/aaaaaaaa-1111-2222-3333-444455556666",
      "https://jobs.ashbyhq.com/Acme%20Labs/aaaaaaaa-1111-2222-3333-444455556666/application",
      "https://www.acmelabs.example/careers?ashby_jid=AAAAAAAA-1111-2222-3333-444455556666"
    ]) assert.equal(reqKey(u), ASHBY, u);
    // Two reqs are two keys, and a UUID on some other site is not a req.
    assert.notEqual(reqKey("https://jobs.lever.co/hooli/00000000-1111-2222-3333-444455556666"), LEVER);
    assert.equal(reqKey("https://www.example.com/jobs/3f0a1b2c-1111-2222-3333-444455556666"), "");
  });

  test("Lever and Ashby keys leave every posting's id as it was", () => {
    const u = "https://jobs.lever.co/hooli/3f0a1b2c-1111-2222-3333-444455556666";
    assert.equal(postingIdentity(u), normUrl(u));
  });

  test("a tracked Lever role saved from another host is still found on the board", () => {
    const board = [{ company: "Hooli Labs", title: "Buyer", url: "https://jobs.lever.co/hooli/3f0a1b2c-1111-2222-3333-444455556666" }];
    assert.equal(boardPresenceOf({ company: "Hooli Labs", link: "https://jobs.eu.lever.co/hooli/3f0a1b2c-1111-2222-3333-444455556666" },
      indexPostings(board), new Set(["Hooli Labs"])), "listed");
    assert.equal(existingKeys([{ link: "https://jobs.eu.lever.co/hooli/3f0a1b2c-1111-2222-3333-444455556666" }]).has("lever:3f0a1b2c-1111-2222-3333-444455556666"), true);
  });

  // The same shape of mismatch, one ATS over: the listing API gives a bare
  // numeric id, the public link carries the title after it.
  test("SmartRecruiters: the API's bare id and the public link with its title are the same req", () => {
    assert.equal(reqKey("https://jobs.smartrecruiters.com/Initrode/744000012345678"), "smartrecruiters:744000012345678");
    assert.equal(reqKey("https://jobs.smartrecruiters.com/Initrode/744000012345678-line-technician?oga=true"), "smartrecruiters:744000012345678");
    assert.equal(reqKey("https://jobs.smartrecruiters.com/Initrode"), "");
    assert.equal(reqKey("https://jobs.smartrecruiters.com/Initrode/about-us"), "");
  });

  // An employer showing its Greenhouse reqs on its own site often serves them
  // all from ONE page, told apart only by ?gh_jid. normUrl drops the query.
  describe("postingIdentity: normUrl, except where that would merge two reqs", () => {
    test("an ordinary URL is exactly its normUrl, so ids and keys made before are unchanged", () => {
      for (const u of ["https://jobs.lever.co/hooli/3f0a1b2c-1111-2222-3333-444455556666/", "https://www.example.com/jobs/1?utm=x", "not a url"]) {
        assert.equal(postingIdentity(u), normUrl(u), u);
      }
    });
    test("a Greenhouse-hosted URL already has the id in its path — unchanged, ?gh_jid or not", () => {
      assert.equal(postingIdentity("https://boards.greenhouse.io/spacex/jobs/4000012345?gh_jid=4000012345"), "boards.greenhouse.io/spacex/jobs/4000012345");
    });
    test("two reqs served from one page on the employer's site stay two reqs", () => {
      const a = "https://www.initrode.example/careers/job?gh_jid=111", b = "https://www.initrode.example/careers/job?gh_jid=222";
      assert.equal(normUrl(a), normUrl(b), "normUrl alone cannot tell them apart");
      assert.notEqual(postingIdentity(a), postingIdentity(b));
      assert.equal(postingIdentity(a), "initrode.example/careers/job?gh_jid=111");
      assert.equal(postingIdentity(a + "&utm_source=x#apply"), postingIdentity(a));
    });
    // "Is the id already in the path?" was a substring test, so a short id
    // inside a longer number in the path (a year, a site section) counted.
    test("…even when the path holds a longer number the id is part of", () => {
      const a = "https://www.acme.com/careers/2026/job?gh_jid=20", b = "https://www.acme.com/careers/2026/job?gh_jid=26";
      assert.notEqual(postingIdentity(a), postingIdentity(b));
      assert.equal(postingIdentity(a), "acme.com/careers/2026/job?gh_jid=20");
      // The id as a path segment of its own is still recognised as already there.
      assert.equal(postingIdentity("https://www.acme.com/careers/job/20?gh_jid=20"), "acme.com/careers/job/20");
    });
  });

  test("stripQuery drops everything from the first ? or #", () => {
    assert.equal(stripQuery("https://boards.greenhouse.io/spacex/jobs/4000012345?gh_jid=4000012345"), "https://boards.greenhouse.io/spacex/jobs/4000012345");
    assert.equal(stripQuery("https://x.applytojob.com/apply/abc#apply"), "https://x.applytojob.com/apply/abc");
    assert.equal(stripQuery("https://x.test/a?b=1#c"), "https://x.test/a");
    assert.equal(stripQuery(null), "");
  });
});

describe("Greenhouse board read", () => {
  const jobs = [
    { id: 4000012345, title: "Process Engineer", absolute_url: "https://boards.greenhouse.io/globex/jobs/4000012345?gh_jid=4000012345", location: { name: "Kansas City, MO" }, updated_at: "2026-10-18", content: "&lt;p&gt;Pay: $140,000 &amp;mdash; $180,000 &amp;amp; equity&lt;/p&gt;&lt;ul&gt;&lt;li&gt;CNC&lt;/li&gt;&lt;/ul&gt;" },
    { id: 222, title: "Packaging Engineer", absolute_url: "https://careers.example.com/role-a", location: { name: "Richmond, VA" }, content: "" }
  ];

  test("the req id comes from the JSON id field, never from the URL", async () => {
    const got = await readBoard({ type: "greenhouse", token: "globex", name: "Globex" }, { fetch: fakeFetch(GH("globex", jobs)) });
    assert.deepEqual(got.map(p => [p.reqId, p.reqKey]), [["4000012345", "greenhouse:4000012345"], ["222", "greenhouse:222"]]);
    assert.equal(got[0].url, "https://boards.greenhouse.io/globex/jobs/4000012345?gh_jid=4000012345", "the link itself is kept as the employer gave it");
  });

  // Greenhouse content is HTML escaped as entities, and "&mdash;"
  // arrives as "&amp;mdash;". One unescape pass left a literal "&mdash;"
  // between the two figures, a salary pattern expecting a dash missed a POSTED
  // range, and the role read as "no range stated".
  test("double-escaped content is fully unescaped: no stray entities, no tags", async () => {
    const got = await readBoard({ type: "greenhouse", token: "globex", name: "Globex" }, { fetch: fakeFetch(GH("globex", jobs)) });
    assert.equal(got[0].content, "Pay: $140,000 — $180,000 & equity CNC");
    assert.match(got[0].content, /\$[\d,]+\s*[-–—]\s*\$[\d,]+/, "a dash-separated range is readable");
  });

  test("stripHtml alone handles the double escaping", () => {
    assert.equal(stripHtml("&lt;p&gt;A &amp;amp; B &amp;mdash; C&amp;nbsp;D&lt;/p&gt;"), "A & B — C D");
    assert.equal(stripHtml("<p>plain <b>html</b> &amp; text</p>"), "plain html & text");
    assert.equal(stripHtml("<style>p{}</style><script>x()</script>kept"), "kept");
    assert.equal(stripHtml(null), "");
  });

  // Unescaping must not turn ordinary escaped text into "markup" and delete it:
  // only what is shaped like a tag is stripped after a decode.
  test("escaped comparison signs are text, not a tag — nothing between them is lost", () => {
    assert.equal(stripHtml("<p>fill weight &lt; 500 g and seal strength &gt; 98%</p>"), "fill weight < 500 g and seal strength > 98%");
    assert.equal(stripHtml("&lt;li&gt;residue &amp;lt; 5 ppm&lt;/li&gt;"), "residue < 5 ppm");
  });

  // Postings pasted from Word carry <o:p></o:p>. It is markup like any other.
  test("a namespaced tag uncovered by unescaping is still a tag", () => {
    assert.equal(stripHtml("&lt;p&gt;Pay&lt;o:p&gt;&lt;/o:p&gt; range&lt;/p&gt;"), "Pay range");
  });

  test("a non-200 from the board is an error, not an empty board", async () => {
    await assert.rejects(readBoard({ type: "greenhouse", token: "nope", name: "X" }, { fetch: fakeFetch(() => reply(404, "{}")) }), /→ 404/);
  });

  test("an unknown board type is refused", async () => {
    await assert.rejects(readBoard({ type: "taleo", token: "x" }, { fetch: fakeFetch(() => undefined) }), /no fetcher for type "taleo"/);
  });
});

describe("board presence: listed / absent / unknown", () => {
  // The matching bug, replayed on made-up reqs. 12 tracked roles; the board
  // (read in full) still lists 10 of them, under boards.greenhouse.io URLs with
  // a ?gh_jid suffix, while the tracker stored job-boards.greenhouse.io links.
  const ids = Array.from({ length: 12 }, (_, i) => 4000012000 + i);
  const tracked = ids.map(id => ({ id: "ag-" + id, company: "Globex", listing: "active", link: `https://job-boards.greenhouse.io/globex/jobs/${id}` }));
  const boardJobs = [
    ...ids.slice(0, 10).map(id => ({ id, title: "Engineer " + id, absolute_url: `https://boards.greenhouse.io/globex/jobs/${id}?gh_jid=${id}`, location: { name: "Tulsa, OK" }, content: "" })),
    ...Array.from({ length: 30 }, (_, i) => ({ id: 9000000000 + i, title: "Other " + i, absolute_url: `https://boards.greenhouse.io/globex/jobs/${9000000000 + i}?gh_jid=${9000000000 + i}`, location: { name: "Tulsa, OK" }, content: "" }))
  ];
  const poll = () => pollBoards([], () => {}, {
    boards: [{ type: "greenhouse", token: "globex", name: "Globex", expectMin: 5 }],
    fetch: fakeFetch(GH("globex", boardJobs)), sleep: noSleep
  });

  test("10 of 12 are listed and 2 absent — not all 12 absent", async () => {
    const { postings, health } = await poll();
    const index = indexPostings(postings);
    const covered = coveredCompanies(health);
    const presence = tracked.map(j => boardPresenceOf(j, index, covered));
    assert.equal(presence.filter(p => p === "listed").length, 10);
    assert.equal(presence.filter(p => p === "absent").length, 2);
    assert.deepEqual(implausibleAbsences(tracked.map((j, i) => ({ ...j, boardPresence: presence[i] }))), []);
  });

  test("the comparison the old code made (URL against URL) finds none of them — which is the bug", async () => {
    const { postings } = await poll();
    const byUrl = new Set(postings.map(p => normUrl(p.url)));
    assert.equal(tracked.filter(j => byUrl.has(normUrl(j.link))).length, 0);
  });

  test("findPosting returns the board's posting for a tracked link", async () => {
    const { postings } = await poll();
    const hit = findPosting(indexPostings(postings), tracked[0].link);
    assert.equal(hit.reqId, String(ids[0]));
    assert.equal(findPosting(indexPostings(postings), "https://job-boards.greenhouse.io/globex/jobs/1"), undefined);
  });

  test("Workday: stored link ends JR012345, board lists JR012345-1 → listed, not absent", () => {
    const postings = [{ company: "Globex", title: "Widget Integration Engineer", location: "Springfield, IL", content: "",
      url: "https://globex.wd5.myworkdayjobs.com/en-US/Globex_Careers/job/Springfield-IL/Widget-Integration-Engineer_JR012345-1" }];
    const j = { company: "Globex", link: "https://globex.wd5.myworkdayjobs.com/en-US/Globex_Careers/job/Springfield-IL/Widget-Integration-Engineer_JR012345" };
    assert.equal(boardPresenceOf(j, indexPostings(postings), new Set(["Globex"])), "listed");
    assert.notEqual(normUrl(j.link), normUrl(postings[0].url), "an exact URL match would have missed it");
  });

  test("a plain URL match still works where there is no req id (Lever, JazzHR)", () => {
    const postings = [{ company: "Initech", title: "Packaging Engineer", url: "https://jobs.lever.co/initech/3f0a1b2c-1111-2222-3333-444455556666", location: "", content: "" }];
    const index = indexPostings(postings);
    assert.equal(boardPresenceOf({ company: "Initech", link: "https://jobs.lever.co/initech/3f0a1b2c-1111-2222-3333-444455556666/" }, index, new Set(["Initech"])), "listed");
    assert.equal(boardPresenceOf({ company: "Initech", link: "https://jobs.lever.co/initech/00000000-1111-2222-3333-444455556666" }, index, new Set(["Initech"])), "absent");
  });

  test("an employer whose board was not read this run is unknown, never absent", () => {
    const j = { company: "Umbrella", link: "https://careers.umbrella.example/job/1" };
    assert.equal(boardPresenceOf(j, indexPostings([]), new Set(["Globex"])), "unknown");
  });

  // "absent" means: we read the board and this URL was not on it. A link that
  // lives somewhere the board's own URLs never point (and carries no req id)
  // cannot be looked up at all — failing to find it proves nothing.
  test("a link that can't be compared with the board's URLs is unknown, never absent", () => {
    const postings = [{ company: "Vandelay", title: "Process Engineer", url: "https://www.vandelay.example/open-vacancies/process-engineer?gh_jid=111", reqKey: "greenhouse:111", location: "Milwaukee, WI", content: "" }];
    const index = indexPostings(postings);
    const covered = new Set(["Vandelay"]);
    assert.equal(boardPresenceOf({ company: "Vandelay", link: "https://www.linkedin.com/jobs/view/999" }, index, covered), "unknown");
    assert.equal(boardPresenceOf({ company: "Vandelay", link: "https://www.vandelay.example/open-vacancies/line-engineer?gh_jid=222" }, index, covered), "absent");
    assert.equal(boardPresenceOf({ company: "Vandelay", link: "https://job-boards.greenhouse.io/vandelay/jobs/111" }, index, covered), "listed");
  });

  test("a role with no link is unknown", () => {
    assert.equal(boardPresenceOf({ company: "Globex", link: "" }, indexPostings([]), new Set(["Globex"])), "unknown");
  });

  // Reqs served from one page of the employer's site (…/job?gh_jid=N). Looked
  // up by URL with the query dropped, a closed req would "match" whichever
  // open req shares its page and stay active forever.
  test("a closed req is not kept alive by another req that shares its page", () => {
    const postings = [111, 222].map(id => ({ company: "Vandelay", title: "Engineer " + id, url: `https://www.vandelay.example/careers/job?gh_jid=${id}`, location: "Milwaukee, WI", content: "" }));
    const index = indexPostings(postings);
    const covered = new Set(["Vandelay"]);
    assert.equal(boardPresenceOf({ company: "Vandelay", link: "https://www.vandelay.example/careers/job?gh_jid=222" }, index, covered), "listed");
    assert.equal(boardPresenceOf({ company: "Vandelay", link: "https://www.vandelay.example/careers/job?gh_jid=333" }, index, covered), "absent");
    assert.equal(findPosting(index, "https://www.vandelay.example/careers/job?gh_jid=222").title, "Engineer 222");
  });

  test("SmartRecruiters: a link stored with its title slug is found under the API's bare id", () => {
    const postings = [{ company: "Initrode", title: "Line Technician", url: "https://jobs.smartrecruiters.com/Initrode/744000012345678", location: "Springfield, IL", content: "" }];
    const j = { company: "Initrode", link: "https://jobs.smartrecruiters.com/Initrode/744000012345678-line-technician" };
    assert.notEqual(normUrl(j.link), normUrl(postings[0].url), "an exact URL match would have missed it");
    assert.equal(boardPresenceOf(j, indexPostings(postings), new Set(["Initrode"])), "listed");
  });
});

describe("Workday pagination", () => {
  const board = { type: "workday", tenant: "globex", site: "External", wd: 1, name: "Globex" };
  const post = i => ({ title: "Engineer " + i, externalPath: `/job/Tulsa/Engineer_JR${String(i).padStart(6, "0")}-1`, locationsText: "Tulsa, OK", postedOn: "Posted Today" });
  // A tenant of `size` reqs. `totalAt(offset)` is what it claims the total is.
  // A well-behaved tenant serves a short or empty page at the end; one that
  // wraps always serves a full page, starting over from req 0 past the end.
  const tenant = (size, totalAt, { wrap = false } = {}) => fakeFetch((url, init) => {
    assert.equal(url, "https://globex.wd1.myworkdayjobs.com/wday/cxs/globex/External/jobs");
    const { offset, limit } = init.json;
    const page = wrap
      ? Array.from({ length: limit }, (_, k) => post((offset + k) % size))
      : Array.from({ length: Math.max(0, Math.min(limit, size - offset)) }, (_, k) => post(offset + k));
    return reply(200, { total: totalAt(offset), jobPostings: page });
  });

  // A tenant can report its real total on page 1 and 0 on a later page. A loop that trusts the latest total stops early and the unread reqs
  // read as absent.
  test("total is the max seen on any page — a later 0 does not end the read", async () => {
    const f = tenant(45, offset => (offset === 0 ? 45 : 0));
    const got = await readBoard(board, { fetch: f, sleep: noSleep });
    assert.equal(got.length, 45);
    assert.equal(got.total, 45);
    assert.equal(got.partial, false);
  });

  test("a read that stops short of the reported total is partial — unknown, never absent", async () => {
    const f = tenant(664, () => 664);
    const got = await readBoard(board, { fetch: f, sleep: noSleep });
    assert.ok(got.length < 664);
    assert.equal(got.total, 664);
    assert.equal(got.partial, true);
    assert.deepEqual([...coveredCompanies([{ name: "Globex", ok: true, count: got.length, partial: got.partial }])], []);
  });

  // Offsets past the end re-serve earlier pages, so a loop that waits for an
  // empty page never stops: it collects several times the board's real size.
  test("a tenant that wraps past the end is read once, bounded by the total", async () => {
    const f = tenant(40, () => 40, { wrap: true });
    const got = await readBoard(board, { fetch: f, sleep: noSleep });
    assert.equal(got.length, 40);
    assert.equal(f.calls.length, 2, "two pages of 20, and not one request more");
    assert.equal(got.partial, false);
  });

  test("…also when the total goes to 0 after page 1 on the same tenant", async () => {
    const f = tenant(40, offset => (offset === 0 ? 40 : 0), { wrap: true });
    const got = await readBoard(board, { fetch: f, sleep: noSleep });
    assert.deepEqual([got.length, f.calls.length, got.partial], [40, 2, false]);
  });

  test("no total at all, and it wraps: nothing is collected twice and the read stops at the first all-repeat page", async () => {
    const f = tenant(15, () => 0, { wrap: true });
    const got = await readBoard(board, { fetch: f, sleep: noSleep });
    assert.equal(new Set(got.map(p => p.url)).size, got.length);
    assert.equal(got.length, 15);
    assert.equal(f.calls.length, 2);
    assert.equal(got.partial, true, "with no total to check the count against, the read can't be called complete");
  });

  test("the count must equal the total before the read counts as complete", async () => {
    // Claims 60, but the third page repeats the second: 40 unique.
    const f = fakeFetch((url, init) => {
      const { offset } = init.json;
      const from = offset >= 40 ? 20 : offset;
      return reply(200, { total: 60, jobPostings: Array.from({ length: 20 }, (_, k) => post(from + k)) });
    });
    const got = await readBoard(board, { fetch: f, sleep: noSleep });
    assert.equal(got.length, 40);
    assert.equal(got.partial, true);
  });

  test("a search is always partial, and each term is bounded by its own total", async () => {
    const f = tenant(40, () => 40, { wrap: true });
    const got = await readBoard(board, { fetch: f, sleep: noSleep, searchTerms: ["packaging engineer", "process engineer"] });
    assert.equal(f.calls.length, 4);
    // Breadth first: every term's first page before any term's second.
    assert.deepEqual(f.calls.map(c => c.body.searchText), ["packaging engineer", "process engineer", "packaging engineer", "process engineer"]);
    assert.equal(got.partial, true);
  });

  test("postings carry the normalised req key", async () => {
    const got = await readBoard(board, { fetch: tenant(3, () => 3), sleep: noSleep });
    assert.equal(got[0].reqKey, "workday:globex:jr000000");
    assert.equal(got[0].url, "https://globex.wd1.myworkdayjobs.com/en-US/External/job/Tulsa/Engineer_JR000000-1");
  });

  // A clock that moves only when something sleeps, so the waits are exact.
  const clocked = waits => { let ms = 0; return { now: () => ms, sleep: async w => { waits.push(w); ms += w; } }; };

  test("pages are spaced with the injected sleep, never a real timer", async () => {
    const waits = [];
    await readBoard(board, { fetch: tenant(45, () => 45), ...clocked(waits) });
    assert.deepEqual(waits, [WORKDAY_GAP_MS, WORKDAY_GAP_MS], "one before each request after the first");
  });

  test("…and so are search terms", async () => {
    const waits = [];
    await readBoard(board, { fetch: tenant(40, () => 40, { wrap: true }), ...clocked(waits), searchTerms: ["packaging engineer", "process engineer"] });
    assert.deepEqual(waits, [WORKDAY_GAP_MS, WORKDAY_GAP_MS, WORKDAY_GAP_MS], "four requests, a pause before each after the first");
  });

  test("…even after a short page: every Workday request waits its turn", async () => {
    const waits = [];
    const f = tenant(5, () => 5);
    await readBoard(board, { fetch: f, ...clocked(waits), searchTerms: ["packaging engineer", "process engineer", "quality engineer"] });
    assert.equal(f.calls.length, 3, "one short page per term");
    assert.deepEqual(waits, [WORKDAY_GAP_MS, WORKDAY_GAP_MS]);
  });

  test("an HTTP error is thrown, not read as an empty board", async () => {
    await assert.rejects(readBoard(board, { fetch: fakeFetch(() => reply(500, "{}")), sleep: noSleep }), /→ 500/);
  });
});

describe("SmartRecruiters pagination (a board of thousands of reqs, 100 a page)", () => {
  const board = { type: "smartrecruiters", token: "Initrode", name: "Initrode" };
  const company = size => fakeFetch(url => {
    const u = new URL(url);
    assert.equal(u.origin + u.pathname, "https://api.smartrecruiters.com/v1/companies/Initrode/postings");
    const offset = Number(u.searchParams.get("offset") || 0), limit = Number(u.searchParams.get("limit"));
    return reply(200, { totalFound: size, content: Array.from({ length: Math.max(0, Math.min(limit, size - offset)) }, (_, k) => ({ id: String(offset + k), name: "Analyst " + (offset + k), location: { city: "Springfield", region: "IL" } })) });
  });

  test("every page is read when the board fits", async () => {
    const f = company(250);
    const got = await readBoard(board, { fetch: f, sleep: noSleep });
    assert.deepEqual([got.length, f.calls.length, got.partial], [250, 3, false]);
    assert.equal(got[249].url, "https://jobs.smartrecruiters.com/Initrode/249");
  });

  test("a board bigger than the read is partial — its missing reqs are unknown, not absent", async () => {
    const f = company(2575);
    const got = await readBoard(board, { fetch: f, sleep: noSleep });
    assert.ok(got.length < 2575);
    assert.equal(got.partial, true);
  });

  test("one short page with no total is a complete read (the common small board)", async () => {
    const f = fakeFetch(() => reply(200, { content: [{ id: "1", name: "Tech", location: {} }] }));
    const got = await readBoard(board, { fetch: f, sleep: noSleep });
    assert.deepEqual([got.length, f.calls.length, !!got.partial], [1, 1, false]);
  });
});

describe("pollBoards", () => {
  const roster = [
    { type: "greenhouse", token: "initrode", name: "Initrode", expectMin: 1, global: true },
    { type: "lever", token: "newco", name: "NewCo", expectMin: 0 },
    { type: "lever", token: "broken", name: "Broken", expectMin: 0 },
    { type: "greenhouse", token: "quiet", name: "Quiet", expectMin: 5 },
    { type: "taleo", token: "x", name: "Taleo Co", expectMin: 0 }
  ];
  const routes = url => {
    if (url.includes("/boards/initrode/jobs")) return reply(200, { jobs: [{ id: 1, title: "Process Engineer", absolute_url: "https://www.initrode.example/open-vacancies/pe?gh_jid=1", location: { name: "Milwaukee, WI" }, content: "" }] });
    if (url.includes("/postings/newco")) return reply(200, [{ text: "Process Engineer", hostedUrl: "https://jobs.lever.co/newco/1", categories: { location: "Richmond, VA" }, descriptionPlain: "x" }, { text: "", hostedUrl: "https://jobs.lever.co/newco/2" }]);
    if (url.includes("/postings/broken")) return reply(500, "oops");
    if (url.includes("/boards/quiet/jobs")) return reply(200, { jobs: [] });
    return undefined;
  };

  test("reads the roster it is given with the fetch it is given, and reports each board", async () => {
    const f = fakeFetch(routes);
    const logs = [];
    const { postings, health } = await pollBoards([], l => logs.push(l), { boards: roster, fetch: f, sleep: noSleep });
    assert.deepEqual(postings.map(p => [p.company, p.boardKey]), [["Initrode", "greenhouse:initrode"], ["NewCo", "lever:newco"]]);
    assert.deepEqual(health.map(h => [h.board, h.ok, h.count]), [
      ["greenhouse:initrode", true, 1], ["lever:newco", true, 1], ["lever:broken", false, 0], ["greenhouse:quiet", false, 0], ["taleo:x", false, 0]
    ]);
    assert.match(health[2].error, /→ 500/);
    assert.equal(health[3].error, "below expectMin");
    assert.match(health[4].error, /no fetcher/);
    assert.ok(logs.some(l => /SUSPECT/.test(l)) && logs.some(l => /FAILED/.test(l)) && logs.some(l => /SKIPPED/.test(l)));
  });

  test("a board that returned nothing where postings were expected is not coverage", async () => {
    const { health } = await pollBoards([], () => {}, { boards: roster, fetch: fakeFetch(routes), sleep: noSleep });
    assert.deepEqual([...coveredCompanies(health)].sort(), ["Initrode", "NewCo"]);
  });

  test("postings from a global board are marked, so they can be filtered by place before scoring", async () => {
    const { postings } = await pollBoards([], () => {}, { boards: roster, fetch: fakeFetch(routes), sleep: noSleep });
    assert.equal(postings.find(p => p.company === "Initrode").global, true);
    assert.equal(postings.find(p => p.company === "NewCo").global, undefined);
  });

  test("extra boards are added to the roster once each", async () => {
    const f = fakeFetch(routes);
    const { health } = await pollBoards([{ type: "lever", token: "newco", name: "NewCo again" }, { type: "lever", token: "extra", name: "Extra" }], () => {},
      { boards: roster.slice(0, 2), fetch: f, sleep: noSleep });
    assert.deepEqual(health.map(h => h.board), ["greenhouse:initrode", "lever:newco", "lever:extra"]);
  });

  test("with no roster passed it polls the built-in one", async () => {
    const f = fakeFetch(() => reply(503, "down"));
    const { health, postings } = await pollBoards([], () => {}, { fetch: f, sleep: noSleep });
    assert.equal(health.length, BOARDS.length);
    assert.equal(postings.length, 0);
    assert.ok(health.every(h => !h.ok));
    assert.deepEqual(health.map(h => h.name), BOARDS.map(b => b.name));
  });

  test("boards are spaced with the injected sleep", async () => {
    const waits = [];
    await pollBoards([], () => {}, { boards: roster.slice(0, 2), fetch: fakeFetch(routes), sleep: async ms => { waits.push(ms); } });
    assert.deepEqual(waits, [1500, 1500]);
  });

  // Extra boards come from settings rows: one board object (or none) where a
  // list belongs ended the search with "extraBoards is not iterable".
  test("extra boards given as one board, or as nothing, are read as a list", async () => {
    const one = await pollBoards({ type: "lever", token: "newco", name: "NewCo" }, null, { boards: [], fetch: fakeFetch(routes), sleep: noSleep });
    assert.deepEqual(one.health.map(h => [h.board, h.ok]), [["lever:newco", true]]);
    for (const none of [undefined, null, ""]) {
      const { health } = await pollBoards(none, null, { boards: roster.slice(0, 1), fetch: fakeFetch(routes), sleep: noSleep });
      assert.deepEqual(health.map(h => h.board), ["greenhouse:initrode"], String(none));
    }
  });
});

describe("prefilter", () => {
  const profile = { target_titles: ["Process Engineer"], core_skills: ["HACCP"], locations: { preferred: ["Richmond", "Milwaukee"] }, avoid: ["contract"] };
  const p = (over = {}) => ({ company: "Acme", title: "Process Engineer", location: "Richmond, VA", url: "https://jobs.lever.co/acme/1", postedAt: "2026-10-01", content: "", ...over });

  test("keeps a title match in a preferred place", () => {
    assert.equal(prefilter([p()], profile, new Set(), 10).length, 1);
  });
  test("drops wrong titles, other places and avoid-list matches", () => {
    const out = prefilter([p({ title: "Accountant" }), p({ location: "Boston, MA" }), p({ title: "Contract Process Engineer" })], profile, new Set(), 10);
    assert.deepEqual(out, []);
  });
  test("a role already tracked under the same URL is skipped", () => {
    assert.deepEqual(prefilter([p()], profile, new Set(["jobs.lever.co/acme/1"]), 10), []);
  });
  test("the cap keeps the strongest title matches", () => {
    const out = prefilter([p({ title: "Line Technician", url: "https://x/1" }), p({ url: "https://x/2" })], profile, new Set(), 1);
    assert.deepEqual(out.map(x => x.url), ["https://x/2"]);
  });

  // The other face of the id-matching bug: a tracked role whose stored link
  // differs from the board's URL for it (another Greenhouse host, a ?gh_jid
  // suffix, a Workday -N) was "new" every run and came back as a duplicate.
  test("a role already tracked under a different URL for the same req is skipped", () => {
    const jobs = [
      { link: "https://job-boards.greenhouse.io/spacex/jobs/4000012345" },
      { link: "https://globex.wd5.myworkdayjobs.com/Globex_Careers/job/Springfield-IL/Process-Engineer_JR012345" },
      { link: "" }
    ];
    const existing = existingKeys(jobs);
    const postings = [
      p({ url: "https://boards.greenhouse.io/spacex/jobs/4000012345?gh_jid=4000012345", reqKey: "greenhouse:4000012345" }),
      p({ url: "https://globex.wd5.myworkdayjobs.com/en-US/Globex_Careers/job/Springfield-IL/Process-Engineer_JR012345-1" }),
      p({ url: "https://boards.greenhouse.io/spacex/jobs/555?gh_jid=555", reqKey: "greenhouse:555" })
    ];
    assert.deepEqual(prefilter(postings, profile, existing, 10).map(x => x.url), ["https://boards.greenhouse.io/spacex/jobs/555?gh_jid=555"]);
  });

  test("existingKeys holds each link's plain URL form too, so old callers keep working", () => {
    const keys = existingKeys([{ link: "https://www.example.com/jobs/1/" }]);
    assert.ok(keys.has("example.com/jobs/1"));
  });

  // …and the reverse: tracking ONE req served from a shared page must not
  // make every other req on that page look "already tracked".
  test("tracking one req on a shared page does not hide the others on it", () => {
    const existing = existingKeys([{ link: "https://www.initrode.example/careers/job?gh_jid=111" }]);
    const postings = [p({ url: "https://www.initrode.example/careers/job?gh_jid=111" }), p({ url: "https://www.initrode.example/careers/job?gh_jid=222" })];
    assert.deepEqual(prefilter(postings, profile, existing, 10).map(x => x.url), ["https://www.initrode.example/careers/job?gh_jid=222"]);
  });

  test("a posting with no location or body text is filtered, not crashed on", () => {
    assert.deepEqual(prefilter([p({ location: undefined, content: undefined })], profile, new Set(), 10), []);
    assert.equal(prefilter([p({ location: undefined, content: undefined })], { ...profile, locations: {} }, new Set(), 10).length, 1);
  });

  // On a global board the req that ranks top on title can be on another
  // continent and need another language.
  describe("a global board is filtered by place, strictly", () => {
    const remoteOk = { ...profile, locations: { preferred: ["Milwaukee", "Remote"], constraints: "" } };
    const overseas = p({ company: "Initrode", global: true, location: "Lyon, France", url: "https://www.initrode.example/open-vacancies/a?gh_jid=1",
      title: "Senior Process Engineer", content: "Own remote monitoring of the filling line." });
    const usSite = p({ company: "Initrode", global: true, location: "Milwaukee, WI", url: "https://www.initrode.example/open-vacancies/b?gh_jid=2" });

    test("an overseas site does not pass because its text happens to say \"remote\"", () => {
      assert.deepEqual(prefilter([overseas, usSite], remoteOk, new Set(), 10).map(x => x.location), ["Milwaukee, WI"]);
    });
    test("…while on an ordinary board the body-text remote rule is unchanged", () => {
      const local = { ...overseas, global: undefined, location: "Hybrid" };
      assert.equal(prefilter([local], remoteOk, new Set(), 10).length, 1);
    });
    test("a global board's role whose LOCATION says remote still passes for a remote-friendly profile", () => {
      assert.equal(prefilter([{ ...overseas, location: "Remote - United States" }], remoteOk, new Set(), 10).length, 1);
    });
  });
});

describe("checkLiveness", () => {
  const page = (status, html, url) => reply(status, html, { url, type: "text/html" });
  const LOOKS_ALIVE = "<html><body><main>" + "Open roles at this company. Apply now. ".repeat(40) + "</main></body></html>";

  // A closed Greenhouse req answers 302
  // to /<token>?error=true — a page that reads as alive to a status check. The
  // single-job API answers a clean 404.
  describe("Greenhouse: the single-job API, never the page", () => {
    const link = "https://job-boards.greenhouse.io/globex/jobs/4000012345";
    const api = "https://boards-api.greenhouse.io/v1/boards/globex/jobs/4000012345";

    test("a dead req is dead, though its page would have looked alive", async () => {
      const f = fakeFetch(url => url === api ? reply(404, { status: 404, error: "Job not found" }) : page(200, LOOKS_ALIVE, "https://job-boards.greenhouse.io/globex?error=true"));
      const live = await checkLiveness(link, { fetch: f });
      assert.equal(live.state, "dead");
      assert.equal(live.status, 404);
      assert.deepEqual(f.calls.map(c => c.url), [api], "the page is never asked");
      assert.equal(httpStateOf(live), "gone");
    });

    test("a live req is live", async () => {
      const f = fakeFetch(url => url === api ? reply(200, { id: 4000012345, title: "Engineer" }) : undefined);
      assert.deepEqual(await checkLiveness(link, { fetch: f }), { state: "live", status: 200, via: "greenhouse-api" });
    });

    test("the board's own URL form, ?gh_jid and all, goes to the same endpoint", async () => {
      const f = fakeFetch(url => url === api ? reply(200, {}) : undefined);
      await checkLiveness("https://boards.greenhouse.io/globex/jobs/4000012345?gh_jid=4000012345", { fetch: f });
      assert.deepEqual(f.calls.map(c => c.url), [api]);
    });

    test("an API error proves nothing: ambiguous, and still no fallback to the misleading page", async () => {
      const f = fakeFetch(url => url === api ? reply(500, "down") : page(200, LOOKS_ALIVE, link));
      const live = await checkLiveness(link, { fetch: f });
      assert.deepEqual([live.state, live.status], ["ambiguous", 500]);
      assert.equal(f.calls.length, 1);
    });

    test("a network failure is ambiguous, never dead", async () => {
      const f = async () => { throw new Error("socket hang up"); };
      const live = await checkLiveness(link, { fetch: f });
      assert.deepEqual([live.state, live.status, live.reason], ["ambiguous", 0, "socket hang up"]);
    });

    test("a req on the employer's own site is checked through its board when the board is known", async () => {
      const f = fakeFetch(url => url === "https://boards-api.greenhouse.io/v1/boards/initrode/jobs/7654321" ? reply(404, {}) : page(200, LOOKS_ALIVE, url));
      const live = await checkLiveness("https://www.initrode.example/open-vacancies/pe?gh_jid=7654321", { fetch: f, board: { type: "greenhouse", token: "initrode" } });
      assert.equal(live.state, "dead");
      assert.equal(f.calls.length, 1);
    });
  });

  // The public Workday page answers 200 with a JavaScript shell even for a
  // closed req. The CXS
  // job-detail endpoint answers a clean 404.
  describe("Workday: the job-detail endpoint, never the page", () => {
    const link = "https://intel.wd1.myworkdayjobs.com/en-US/External/job/Santa-Clara/Test-Engineer_JR0500001";
    const api = "https://intel.wd1.myworkdayjobs.com/wday/cxs/intel/External/job/Santa-Clara/Test-Engineer_JR0500001";
    const SHELL = "<html><body><div id=\"root\"></div><script src=\"/app.js\"></script></body></html>";

    test("a closed req is dead, though its page answers 200", async () => {
      const f = fakeFetch(url => url === api ? reply(404, {}) : page(200, SHELL, link));
      const live = await checkLiveness(link, { fetch: f });
      assert.deepEqual([live.state, live.status], ["dead", 404]);
      assert.deepEqual(f.calls.map(c => c.url), [api]);
    });

    test("an open req is live", async () => {
      const f = fakeFetch(url => url === api ? reply(200, { jobPostingInfo: { title: "Test Engineer" } }) : undefined);
      assert.equal((await checkLiveness(link, { fetch: f })).state, "live");
    });

    // A known trap: an extra "job/" segment in the path returns
    // 422, "which reads like a dead req". It is our mistake, not a closed req.
    test("422 means the path was wrong — ambiguous, not dead", async () => {
      const f = fakeFetch(() => reply(422, {}));
      assert.equal((await checkLiveness(link, { fetch: f })).state, "ambiguous");
    });

    test("a Workday link with no job path can't be checked: ambiguous rather than trusting the shell", async () => {
      const f = fakeFetch(() => page(200, SHELL, "https://intel.wd1.myworkdayjobs.com/External"));
      const live = await checkLiveness("https://intel.wd1.myworkdayjobs.com/External", { fetch: f });
      assert.equal(live.state, "ambiguous");
      assert.equal(f.calls.length, 0);
    });
  });

  describe("any other page", () => {
    const link = "https://careers.example.com/jobs/10001-senior-widget-engineer";

    test("404 and 410 are dead", async () => {
      for (const s of [404, 410]) {
        const live = await checkLiveness(link, { fetch: fakeFetch(() => page(s, "gone", link)) });
        assert.deepEqual([live.state, live.status, live.reason], ["dead", s, String(s)]);
        assert.equal(httpStateOf(live), "gone");
      }
    });

    test("a page that loads normally is live", async () => {
      const live = await checkLiveness(link, { fetch: fakeFetch(() => page(200, LOOKS_ALIVE, link)) });
      assert.deepEqual(live, { state: "live", status: 200 });
    });

    // A page can render "This role is closed". That is the employer saying so — not a failed
    // fetch — and it is reported as `closed` so Gate A can tell the two apart.
    test("a page that says the role is closed → dead, flagged closed", async () => {
      for (const words of ["This role is closed", "No longer accepting applications", "This position has been filled.", "The job posting is closed"]) {
        const live = await checkLiveness(link, { fetch: fakeFetch(() => page(200, `<html><body><h1>Senior Widget Engineer</h1><p>${words}</p></body></html>`, link)) });
        assert.deepEqual([live.state, live.status, live.closed], ["dead", 200, true], words);
        assert.equal(httpStateOf(live), "closed", words);
      }
    });

    test("…and so do the other ways of saying it: \"no longer available\", \"has been closed\"", async () => {
      for (const words of ["This job is no longer available.", "Sorry, this position is no longer open", "The opening has been closed", "This requisition is now closed"]) {
        const live = await checkLiveness(link, { fetch: fakeFetch(() => page(200, `<html><body><h1>Senior Widget Engineer</h1><p>${words}</p></body></html>`, link)) });
        assert.deepEqual([live.state, live.closed], ["dead", true], words);
      }
    });

    test("ordinary wording about closing dates is not a closed notice", async () => {
      const html = "<html><body><p>Applications close on 30 November. This role is close to our plant team.</p></body></html>";
      const live = await checkLiveness(link, { fetch: fakeFetch(() => page(200, html, link)) });
      assert.equal(live.state, "live");
    });

    test("a redirect to somewhere else is ambiguous, with an excerpt for a second opinion", async () => {
      const live = await checkLiveness(link, { fetch: fakeFetch(() => page(200, LOOKS_ALIVE, "https://careers.example.com/")) });
      assert.deepEqual([live.state, live.reason], ["ambiguous", "redirected"]);
      assert.ok(live.excerpt.length > 0);
    });

    test("a blocked page is ambiguous and keeps its status for the blocked-page check", async () => {
      const live = await checkLiveness(link, { fetch: fakeFetch(() => page(403, "Access Denied", link)) });
      assert.deepEqual(live, { state: "ambiguous", status: 403, reason: "HTTP 403" });
    });

    test("a timeout is ambiguous", async () => {
      const f = async () => { const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e; };
      assert.deepEqual(await checkLiveness(link, { fetch: f }), { state: "ambiguous", status: 0, reason: "timeout" });
    });

    test("with no fetch passed it uses the global one", async () => {
      const real = globalThis.fetch;
      globalThis.fetch = fakeFetch(() => page(410, "", link));
      try { assert.equal((await checkLiveness(link)).state, "dead"); } finally { globalThis.fetch = real; }
    });

    test("a response that doesn't say where it landed is not called a redirect", async () => {
      const live = await checkLiveness(link, { fetch: fakeFetch(() => page(200, LOOKS_ALIVE, "")) });
      assert.equal(live.state, "live");
    });

    // A tracked link is whatever was stored. Fetched from here,
    // 127.0.0.1:8787 is this server; 192.168.1.1 is the router.
    test("a link on this computer or the home network is never fetched — ambiguous, with a plain sentence", async () => {
      for (const bad of ["http://127.0.0.1:8787/api/settings", "http://localhost/x", "http://192.168.1.1/admin", "http://[::1]/"]) {
        const f = fakeFetch(() => page(200, LOOKS_ALIVE, bad));
        const live = await checkLiveness(bad, { fetch: f });
        assert.deepEqual([live.state, live.status], ["ambiguous", 0], bad);
        assert.match(live.reason, /is on this computer or a private network .*so Job Hound did not open it\.$/, bad);
        assert.equal(f.calls.length, 0, bad);
      }
    });

    test("a redirect to a private address is not followed (and the real redirect is followed by hand)", async () => {
      const hop = to => ({ ...page(302, ""), headers: new Map([["location", to]]) });
      const bad = fakeFetch(url => (url === link ? hop("http://127.0.0.1:8787/api/settings") : page(200, LOOKS_ALIVE, url)));
      const live = await checkLiveness(link, { fetch: bad });
      assert.equal(live.state, "ambiguous");
      assert.match(live.reason, /redirected to 127\.0\.0\.1/);
      assert.deepEqual(bad.calls.map(c => c.url), [link]);
      // A public redirect off the posting path is followed and judged as before.
      const home = fakeFetch(url => (url === link ? hop("https://careers.example.com/") : page(200, LOOKS_ALIVE, url)));
      const moved = await checkLiveness(link, { fetch: home });
      assert.deepEqual([moved.state, moved.reason], ["ambiguous", "redirected"]);
    });
  });
});

describe("board reads refuse private addresses too", () => {
  test("a board whose request is redirected to a private address is a failed board, not a crash", async () => {
    const boards = [{ type: "jazzhr", token: "acmeco", name: "Acme", expectMin: 0 }];
    const f = fakeFetch(() => ({ ...reply(302, ""), headers: new Map([["location", "http://10.0.0.5/apply"]]) }));
    const { postings, health } = await pollBoards([], null, { boards, fetch: f, sleep: noSleep });
    assert.deepEqual(postings, []);
    assert.equal(health[0].ok, false);
    assert.match(health[0].error, /redirected to 10\.0\.0\.5, which is on this computer or a private network/);
    assert.equal(f.calls.length, 1);
  });

  test("every board request goes out with redirect: \"manual\"", async () => {
    const seen = [];
    const f = async (url, init) => { seen.push(init.redirect); return reply(200, { jobs: [] }); };
    await pollBoards([], null, { boards: [{ type: "greenhouse", token: "acme", name: "Acme" }], fetch: f, sleep: noSleep });
    await checkLiveness("https://job-boards.greenhouse.io/acme/jobs/1", { fetch: f });
    assert.deepEqual(seen, ["manual", "manual"]);
  });
});

// Gate A's "listed, but the page says closed" row can only fire if someone
// reads the page of a role the board lists. Reading only the board never
// does ("a listed job needs no fetch at all"). This says which listed roles are worth
// the fetch: the ones whose check reads the page itself, where the employer's
// own "this role is closed" could be found. A Greenhouse or Workday check asks
// the same system the board listing came from — it has nothing new to say.
describe("livenessReadsPage", () => {
  test("true for a page the check reads itself", () => {
    assert.equal(livenessReadsPage("https://careers.example.com/jobs/10001-senior-widget-engineer"), true);
    assert.equal(livenessReadsPage("https://jobs.lever.co/hooli/3f0a1b2c-1111-2222-3333-444455556666"), true);
  });
  test("false where the check goes to the ATS's API, or can't be made at all", () => {
    assert.equal(livenessReadsPage("https://job-boards.greenhouse.io/spacex/jobs/4000012345"), false);
    assert.equal(livenessReadsPage("https://intel.wd1.myworkdayjobs.com/en-US/External/job/Santa-Clara/Test-Engineer_JR0500001"), false);
    assert.equal(livenessReadsPage("https://intel.wd1.myworkdayjobs.com/External"), false);
    assert.equal(livenessReadsPage("https://www.initrode.example/open-vacancies/pe?gh_jid=7654321", { type: "greenhouse", token: "initrode" }), false);
    assert.equal(livenessReadsPage(""), false);
    assert.equal(livenessReadsPage("not a url"), false);
  });
  test("an employer-site ?gh_jid link with no board known is read as a page", () => {
    assert.equal(livenessReadsPage("https://www.initrode.example/open-vacancies/pe?gh_jid=7654321"), true);
  });
  test("it agrees with what checkLiveness actually does", async () => {
    const cases = [
      ["https://careers.example.com/jobs/1", null], ["https://job-boards.greenhouse.io/spacex/jobs/1", null],
      ["https://intel.wd1.myworkdayjobs.com/External/job/x/T_JR1", null], ["https://www.initrode.example/x?gh_jid=5", { type: "greenhouse", token: "initrode" }]
    ];
    for (const [url, board] of cases) {
      const f = fakeFetch(u => reply(200, "<html><body>" + "Apply now. ".repeat(60) + "</body></html>", { url: u, type: "text/html" }));
      await checkLiveness(url, { fetch: f, board });
      assert.equal(f.calls[0].url === url, livenessReadsPage(url, board), url);
    }
  });
});

describe("boardKey", () => {
  test("type plus token, or tenant for Workday", () => {
    assert.equal(boardKey({ type: "greenhouse", token: "initrode" }), "greenhouse:initrode");
    assert.equal(boardKey({ type: "workday", tenant: "intel", site: "External" }), "workday:intel");
  });
});

describe("boardByName", () => {
  test("the roster entry for the employer name a tracked role carries", () => {
    const [first] = BOARDS;
    assert.equal(boardByName(first.name), first, "the built-in roster, when no other is given");
    assert.equal(boardByName("Nobody Inc"), null);
    assert.equal(boardByName("NewCo", [{ type: "lever", token: "newco", name: "NewCo" }]).token, "newco");
  });

  test("…which is what lets a link on the employer's own site be asked of Greenhouse", async () => {
    const f = fakeFetch(url => url === "https://boards-api.greenhouse.io/v1/boards/initrode/jobs/7654321" ? reply(200, {}) : undefined);
    const live = await checkLiveness("https://www.initrode.example/open-vacancies/pe?gh_jid=7654321", { fetch: f, board: boardByName("Initrode", [{ type: "greenhouse", token: "initrode", name: "Initrode" }]) });
    assert.equal(live.state, "live");
  });
});

// =====================================================================
// harder cases: ways the rules above could still be fooled
// =====================================================================

describe("a link saved from the application form is the same req", () => {
  // Stored as …/apply, a healthy role matched nothing on a board that had
  // been read in full — the same shape of false absence as the "-1" suffix.
  test("Workday: /apply (and the form steps after it) do not change the req key", () => {
    const key = "workday:globex:jr012345";
    assert.equal(reqKey("https://globex.wd5.myworkdayjobs.com/Globex_Careers/job/Springfield-IL/Engineer_JR012345/apply"), key);
    assert.equal(reqKey("https://globex.wd5.myworkdayjobs.com/en-US/Globex_Careers/job/Springfield-IL/Engineer_JR012345-1/apply/applyManually?source=LinkedIn"), key);
  });

  test("Lever and Ashby: found on the board by the posting it belongs to — listed, not absent", () => {
    const lever = [{ company: "Initech", title: "Packaging Engineer", url: "https://jobs.lever.co/initech/3f0a1b2c-1111-2222-3333-444455556666" }];
    assert.equal(boardPresenceOf({ company: "Initech", link: "https://jobs.lever.co/initech/3f0a1b2c-1111-2222-3333-444455556666/apply" },
      indexPostings(lever), new Set(["Initech"])), "listed");
    const ashby = [{ company: "Hooli Foods", title: "Process Engineer", url: "https://jobs.ashbyhq.com/Hooli%20Foods/aaaaaaaa-1111-2222-3333-444455556666" }];
    assert.equal(boardPresenceOf({ company: "Hooli Foods", link: "https://jobs.ashbyhq.com/Hooli%20Foods/aaaaaaaa-1111-2222-3333-444455556666/application" },
      indexPostings(ashby), new Set(["Hooli Foods"])), "listed");
    // …while a different posting's form is still absent
    assert.equal(boardPresenceOf({ company: "Initech", link: "https://jobs.lever.co/initech/00000000-1111-2222-3333-444455556666/apply" },
      indexPostings(lever), new Set(["Initech"])), "absent");
  });

  test("a role tracked under its /apply link is not found again as new", () => {
    const profile = { target_titles: ["Packaging Engineer"], locations: {} };
    const existing = existingKeys([{ link: "https://jobs.lever.co/initech/3f0a1b2c-1111-2222-3333-444455556666/apply" }]);
    const board = [{ company: "Initech", title: "Packaging Engineer", location: "Omaha, NE", url: "https://jobs.lever.co/initech/3f0a1b2c-1111-2222-3333-444455556666", postedAt: "", content: "" }];
    assert.deepEqual(prefilter(board, profile, existing, 10), []);
  });
});

describe("\"absent\" needs a board that was read in full — the board the link is ON", () => {
  // One employer, two boards under the same name: a Workday tenant read by
  // search (always partial) and a small Greenhouse board read completely. The
  // complete one makes the employer "covered" — and that used to be enough to
  // call a Workday link missing from the PARTIAL read absent.
  const boards = [
    { type: "workday", tenant: "globex", site: "External", wd: 1, name: "Globex", expectMin: 0 },
    { type: "greenhouse", token: "globex", name: "Globex", expectMin: 0 }
  ];
  const f = () => fakeFetch(url => /myworkdayjobs/.test(url)
    ? reply(200, { total: 500, jobPostings: [{ title: "Process Engineer", externalPath: "/job/OK/Process-Engineer_JR1" }] })
    : reply(200, { jobs: [{ id: 5, title: "Process Engineer", absolute_url: "https://job-boards.greenhouse.io/globex/jobs/5", content: "" }] }));
  const poll = () => pollBoards([], null, { boards, fetch: f(), sleep: noSleep, searchTerms: ["process engineer"] });

  test("postings from a board that wasn't read in full say so", async () => {
    const { postings } = await poll();
    assert.deepEqual(postings.map(p => [p.boardKey, !!p.partial]), [["workday:globex", true], ["greenhouse:globex", false]]);
  });

  test("a link on the partly read board is unknown; one on the fully read board is absent", async () => {
    const { postings, health } = await poll();
    const index = indexPostings(postings);
    const covered = coveredCompanies(health);
    assert.deepEqual([...covered], ["Globex"]);
    assert.equal(boardPresenceOf({ company: "Globex", link: "https://globex.wd1.myworkdayjobs.com/External/job/WI/Packaging-Engineer_JR999" }, index, covered), "unknown");
    assert.equal(boardPresenceOf({ company: "Globex", link: "https://job-boards.greenhouse.io/globex/jobs/77" }, index, covered), "absent");
  });

  test("a partly read board can still say a role IS there", async () => {
    const { postings, health } = await poll();
    assert.equal(boardPresenceOf({ company: "Globex", link: "https://globex.wd1.myworkdayjobs.com/External/job/OK/Process-Engineer_JR1" }, indexPostings(postings), coveredCompanies(health)), "listed");
  });

  test("the same for a board that came back short of its expectMin", async () => {
    const two = [
      { type: "lever", token: "acme", name: "Acme", expectMin: 5 },          // 1 posting where 5+ were expected: suspect
      { type: "greenhouse", token: "acme", name: "Acme", expectMin: 1 }
    ];
    const fetch = fakeFetch(url => url.includes("lever.co")
      ? reply(200, [{ text: "Engineer", hostedUrl: "https://jobs.lever.co/acme/aaaaaaaa-1111-2222-3333-444455556666" }])
      : reply(200, { jobs: [{ id: 9, title: "Engineer", absolute_url: "https://job-boards.greenhouse.io/acme/jobs/9", content: "" }] }));
    const { postings, health } = await pollBoards([], null, { boards: two, fetch, sleep: noSleep });
    assert.equal(boardPresenceOf({ company: "Acme", link: "https://jobs.lever.co/acme/bbbbbbbb-1111-2222-3333-444455556666" }, indexPostings(postings), coveredCompanies(health)), "unknown");
  });
});

describe("one bad posting does not take the board down", () => {
  test("a numeric entity that is no character is left in the text; the board is still read", async () => {
    const jobs = [
      { id: 1, title: "Process Engineer", absolute_url: "https://job-boards.greenhouse.io/x/jobs/1", content: "fine" },
      { id: 2, title: "Packaging Engineer", absolute_url: "https://job-boards.greenhouse.io/x/jobs/2", content: "odd &amp;#99999999999; entity" }
    ];
    const got = await readBoard({ type: "greenhouse", token: "x", name: "X" }, { fetch: fakeFetch(GH("x", jobs)) });
    assert.deepEqual(got.map(p => p.content), ["fine", "odd &#99999999999; entity"]);
  });

  test("detectBoard: a URL with a broken %-escape is read as written, not thrown on", () => {
    assert.deepEqual(detectBoard("https://jobs.lever.co/%E0%A4%A/x"), { type: "lever", token: "%E0%A4%A" });
    assert.deepEqual(detectBoard("https://micron.wd1.myworkdayjobs.com/en-US/External/job/%ZZ"), { type: "workday", tenant: "micron", site: "External", wd: 1 });
  });
});

// Greenhouse hosts some boards in a second region. Their reqs are not in the
// main API, which answers 404 for all of them — "closed", for a live req.
describe("a regional Greenhouse board is asked of its own region", () => {
  const link = "https://job-boards.eu.greenhouse.io/acme/jobs/4001234101";
  test("liveness goes to the regional API", async () => {
    const f = fakeFetch(url => url === "https://boards-api.eu.greenhouse.io/v1/boards/acme/jobs/4001234101" ? reply(200, {}) : reply(404, {}));
    const live = await checkLiveness(link, { fetch: f });
    assert.equal(live.state, "live");
    assert.deepEqual(f.calls.map(c => c.url), ["https://boards-api.eu.greenhouse.io/v1/boards/acme/jobs/4001234101"]);
  });
  test("the req key is the same as for any Greenhouse req", () => {
    assert.equal(reqKey(link), "greenhouse:4001234101");
  });
});

// Reading the roster takes minutes (dozens of boards, a pause after each). A
// cancelled search must stop there and then — and must not leave "board
// FAILED" or "couldn't read the posting" behind as if they were findings.
describe("cancelling (opts.signal)", () => {
  const roster = [
    { type: "lever", token: "a", name: "A", expectMin: 0 },
    { type: "lever", token: "b", name: "B", expectMin: 0 },
    { type: "lever", token: "c", name: "C", expectMin: 0 }
  ];
  // A fetch that behaves like the real one: it rejects when its signal fires.
  const hanging = () => fakeFetch((url, init) => new Promise((resolve, reject) => {
    if (init.signal.aborted) return reject(init.signal.reason);
    init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
  }));

  test("pollBoards stops between boards", async () => {
    const ac = new AbortController();
    const f = fakeFetch(url => { if (url.endsWith("/a?mode=json")) ac.abort(); return reply(200, []); });
    await assert.rejects(pollBoards([], null, { boards: roster, fetch: f, sleep: noSleep, signal: ac.signal }), { name: "AbortError" });
    assert.equal(f.calls.length, 1, "boards b and c were never asked");
  });

  test("pollBoards stops in the middle of a request, and the cancel is not logged as a failed board", async () => {
    const ac = new AbortController();
    const logs = [];
    const pending = pollBoards([], l => logs.push(l), { boards: roster, fetch: hanging(), sleep: noSleep, signal: ac.signal });
    ac.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.deepEqual(logs, []);
  });

  // The pause after the last board is where a long poll spends its final
  // second and a half; a cancel that lands there must not come back as a
  // finished poll the caller then acts on.
  test("a cancel during the pause after the last board is still a cancel", async () => {
    const ac = new AbortController();
    const f = fakeFetch(() => reply(200, []));
    const sleep = async () => { ac.abort(); };
    await assert.rejects(pollBoards([], null, { boards: roster.slice(0, 1), fetch: f, sleep, signal: ac.signal }), { name: "AbortError" });
    assert.equal(f.calls.length, 1);
  });

  test("already cancelled → nothing is fetched", async () => {
    const f = hanging();
    await assert.rejects(pollBoards([], null, { boards: roster, fetch: f, sleep: noSleep, signal: AbortSignal.abort() }), { name: "AbortError" });
    await assert.rejects(checkLiveness("https://careers.example.com/jobs/1", { fetch: f, signal: AbortSignal.abort() }), { name: "AbortError" });
    assert.equal(f.calls.length, 0);
  });

  test("readBoard passes the signal to every page request", async () => {
    const ac = new AbortController();
    const pending = readBoard({ type: "workday", tenant: "intel", site: "External", wd: 1, name: "Intel" }, { fetch: hanging(), sleep: noSleep, signal: ac.signal });
    ac.abort();
    await assert.rejects(pending, { name: "AbortError" });
  });

  test("checkLiveness: a cancel is thrown, never returned as \"ambiguous\" (that would be an unreadable strike)", async () => {
    for (const link of ["https://careers.example.com/jobs/1", "https://job-boards.greenhouse.io/spacex/jobs/1", "https://intel.wd1.myworkdayjobs.com/External/job/x/T_JR1"]) {
      const ac = new AbortController();
      const pending = checkLiveness(link, { fetch: hanging(), signal: ac.signal });
      ac.abort();
      await assert.rejects(pending, { name: "AbortError" }, link);
    }
  });

  test("without a signal a failed request is still just a result", async () => {
    const live = await checkLiveness("https://careers.example.com/jobs/1", { fetch: async () => { throw new Error("socket hang up"); } });
    assert.equal(live.state, "ambiguous");
  });
});

// =====================================================================
// second review (2026-12-08)
// =====================================================================

describe("what unescaping uncovers is markup only when it is written like markup", () => {
  // "<target and seal strength >" is shaped like a tag with attributes, and
  // the first cut of the tag pattern deleted it. A tag carries either nothing
  // after its name or an attribute that is assigned a value.
  test("a comparison followed straight by a word is kept, in ordinary single-escaped HTML", () => {
    assert.equal(stripHtml("<p>weight &lt;target and seal strength &gt;98%</p>"), "weight <target and seal strength >98%");
  });
  test("…and in Greenhouse's escaped-again content", () => {
    assert.equal(stripHtml("&lt;p&gt;weight &amp;lt;target and seal strength &amp;gt;98%&lt;/p&gt;"), "weight <target and seal strength >98%");
  });
  test("tags with attributes, self-closing tags and comments uncovered by unescaping still go", () => {
    assert.equal(stripHtml("&lt;p class=\"x\"&gt;A&lt;br/&gt;B&lt;br /&gt;C&lt;a href='https://x.test/?a=1' target=_blank&gt;D&lt;/a&gt;&lt;!-- note --&gt;E&lt;/p&gt;"), "A B C D E");
  });
  // A comment ends at the first "-->", as a browser reads it. Making the
  // comment pattern linear by "giving up at the next <!--" cut this one in
  // two and left "<!-- x" in the text.
  test("a comment holding a \"<!--\" of its own still goes whole, tags inside it too", () => {
    assert.equal(stripHtml("&lt;p&gt;A&lt;!-- x &lt;!-- y --&gt;B&lt;/p&gt;"), "A B");
    assert.equal(stripHtml("&lt;p&gt;A&lt;!-- &lt;b class=\"z\"&gt;hidden&lt;/b&gt; --&gt;B&lt;/p&gt;"), "A B");
    // An opener nothing closes is text, and the tags after it still go.
    assert.equal(stripHtml("&lt;p&gt;A &lt;!-- B&lt;/p&gt;"), "A <!-- B");
  });

  // The pattern that recognises uncovered markup ran in time growing with the
  // square of the text when an opening "<name " was followed by a long run of
  // "=" and nothing closed it (or by many unclosed comment openers). A posting
  // body is untrusted text off the internet: 16,000 characters took a fifth of
  // a second, and a 300 KB board read would have stalled the server for
  // minutes. The bound is loose on purpose — it fails on the square, not on a
  // slow machine.
  test("text built to make the tag pattern backtrack is read in linear time", () => {
    for (const body of ["&lt;a " + "x=".repeat(40000), "&lt;!--".repeat(40000), "&lt;a " + "=".repeat(80000)]) {
      const t0 = performance.now();
      const out = stripHtml(body);
      const ms = performance.now() - t0;
      assert.ok(ms < 1000, `${ms.toFixed(0)} ms for ${body.slice(0, 12)}…`);
      assert.ok(out.length > 0);
    }
  });

  // The tag pattern "<…>" and the <style>/<script> blocks once had the
  // same flaw — tried again from every opener when nothing closes them. A
  // liveness check reads 200 KB of whatever the link serves.
  test("unclosed tag openers and unclosed <style>/<script> blocks are read in linear time", () => {
    for (const body of ["<a".repeat(50000), "<style".repeat(16000), "<script".repeat(15000), "&lt;style".repeat(10000), "&lt;script x".repeat(8000)]) {
      const t0 = performance.now();
      stripHtml(body);
      const ms = performance.now() - t0;
      assert.ok(ms < 1000, `${ms.toFixed(0)} ms for ${body.slice(0, 12)}…`);
    }
  });
  test("…and they strip what they always stripped", () => {
    assert.equal(stripHtml("a<style>p{}</style>b<SCRIPT>x()</script>c <d e> 3 < 4"), "a b c 3 < 4");
    assert.equal(stripHtml("a<script>never closed"), "a never closed");
    assert.equal(stripHtml("&lt;p&gt;A&lt;style&gt;x{}&lt;/style&gt;B&lt;/p&gt;"), "A B");
  });
});

describe("one bad roster entry does not take the poll down", () => {
  const routes = url => (url.includes("/postings/newco")
    ? reply(200, [{ text: "Process Engineer", hostedUrl: "https://jobs.lever.co/newco/1", categories: { location: "Richmond, VA" }, descriptionPlain: "x" }])
    : undefined);

  // watch_boards and discovered_boards are settings rows: JSON somebody, or
  // something, wrote. A null in the list used to end the whole search with
  // "Cannot read properties of null".
  test("an entry that is not a board is reported and skipped; the boards after it are still read", async () => {
    const f = fakeFetch(routes);
    const logs = [];
    const { postings, health } = await pollBoards([null, "jobs.lever.co/x", { token: "no-type" }, { type: "lever", token: "newco", name: "NewCo" }], l => logs.push(l),
      { boards: [], fetch: f, sleep: noSleep });
    assert.deepEqual(postings.map(p => p.url), ["https://jobs.lever.co/newco/1"]);
    assert.deepEqual(health.map(h => [h.board, h.ok]), [["invalid", false], ["invalid", false], ["undefined:no-type", false], ["lever:newco", true]]);
    assert.ok(health.slice(0, 2).every(h => /not a board/.test(h.error)));
    assert.equal(f.calls.length, 1, "nothing was fetched for the bad entries");
  });

  // A Workday tenant and a JazzHR token become part of the HOSTNAME that is
  // fetched. Anything but a plain hostname label there would send the request
  // (and the search terms in it) to some other site.
  test("a Workday tenant or JazzHR token that is not a hostname label is refused, never fetched", async () => {
    const f = fakeFetch(() => reply(200, { total: 0, jobPostings: [] }));
    for (const b of [
      { type: "workday", tenant: "evil.example/x#", site: "External", wd: 1, name: "X" },
      { type: "workday", tenant: "intel", site: "External", wd: "1.evil.example/", name: "X" },
      { type: "workday", tenant: "", site: "External", name: "X" },
      { type: "workday", tenant: "intel", site: "", name: "X" },
      { type: "jazzhr", token: "evil.example/x#", name: "X" }
    ]) {
      await assert.rejects(readBoard(b, { fetch: f, sleep: noSleep }), /not a valid/, JSON.stringify(b));
    }
    assert.equal(f.calls.length, 0);
    const { health } = await pollBoards([{ type: "workday", tenant: "evil.example/x#", site: "External", name: "X" }], null, { boards: [], fetch: f, sleep: noSleep });
    assert.equal(health[0].ok, false);
    assert.match(health[0].error, /not a valid/);
    assert.equal(f.calls.length, 0);
  });

  test("the roster's own Workday and JazzHR entries all pass that check", async () => {
    const f = fakeFetch(url => (url.includes("applytojob.com") ? reply(200, "<html></html>", { type: "text/html" }) : reply(200, { total: 0, jobPostings: [] })));
    for (const b of BOARDS.filter(x => x.type === "workday" || x.type === "jazzhr")) {
      await readBoard(b, { fetch: f, sleep: noSleep });
    }
    assert.equal(f.calls.length, BOARDS.filter(x => x.type === "workday" || x.type === "jazzhr").length);
  });
});

describe("prefilter reads settings as they are, not as they should be", () => {
  const p = (over = {}) => ({ company: "Acme", title: "Process Engineer", location: "Richmond, VA", url: "https://jobs.lever.co/acme/1", postedAt: "2026-10-01", content: "", ...over });

  // A posting found by the web search is built outside the board fetchers. A
  // date given as a number (or not at all) made .localeCompare throw and
  // ended the whole search.
  test("a posted date that is a number, or missing, ranks rather than throws", () => {
    const profile = { target_titles: ["Process Engineer"], locations: { preferred: ["Richmond"] } };
    const out = prefilter([
      p({ url: "https://x/1", postedAt: 1767225600000 }), p({ url: "https://x/2", postedAt: undefined }), p({ url: "https://x/3", postedAt: null })
    ], profile, new Set(), 10);
    assert.deepEqual(out.map(x => x.url).sort(), ["https://x/1", "https://x/2", "https://x/3"]);
  });

  // The profile is a settings row. A field that holds one string where a list
  // was expected ended the whole search with "flatMap is not a function".
  test("a profile field that is one string instead of a list is read as a list of one", () => {
    const profile = { target_titles: "Process Engineer", core_skills: "HACCP", locations: { preferred: "Richmond" }, avoid: "contract" };
    const out = prefilter([p(), p({ title: "Accountant", url: "https://x/2" }), p({ location: "Boston, MA", url: "https://x/3" }), p({ title: "Contract Process Engineer", url: "https://x/4" })], profile, new Set(), 10);
    assert.deepEqual(out.map(x => x.url), ["https://jobs.lever.co/acme/1"]);
  });
  test("a hole in the postings list is skipped", () => {
    assert.equal(prefilter([null, p(), undefined], { target_titles: ["Process Engineer"] }, new Set(), 10).length, 1);
  });
  test("no set of tracked roles passed → nothing counts as tracked", () => {
    assert.equal(prefilter([p()], { target_titles: ["Process Engineer"] }, undefined, 10).length, 1);
  });
});

describe("a response nobody reads is let go", () => {
  // An unread body keeps its connection open until the garbage collector
  // notices. A program that exits minutes later gets away with that; this
  // server doesn't.
  const withBody = (status, url = "") => {
    const r = reply(status, "{}", { url });
    r.cancelled = 0;
    r.body = { cancel: async () => { r.cancelled++; } };
    return r;
  };
  test("the single-job API answers by status alone — its body is cancelled, dead or alive", async () => {
    for (const status of [200, 404, 500]) {
      const r = withBody(status);
      await checkLiveness("https://job-boards.greenhouse.io/spacex/jobs/1", { fetch: async () => r });
      assert.equal(r.cancelled, 1, String(status));
    }
  });
  test("a page that answers 404 or 403 is not read either", async () => {
    for (const status of [404, 403]) {
      const r = withBody(status, "https://careers.example.com/jobs/1");
      await checkLiveness("https://careers.example.com/jobs/1", { fetch: async () => r });
      assert.equal(r.cancelled, 1, String(status));
    }
  });
  test("a board that answers with an error has its body let go before the error is raised", async () => {
    for (const b of [{ type: "greenhouse", token: "x", name: "X" }, { type: "workday", tenant: "x", site: "External", name: "X" }, { type: "jazzhr", token: "x", name: "X" }]) {
      const r = withBody(503);
      await assert.rejects(readBoard(b, { fetch: async () => r, sleep: noSleep }), /503/);
      assert.equal(r.cancelled, 1, b.type);
    }
  });
  test("a body whose cancel fails changes nothing", async () => {
    const r = reply(404, "{}");
    r.body = { cancel: async () => { throw new Error("already locked"); } };
    assert.equal((await checkLiveness("https://job-boards.greenhouse.io/spacex/jobs/1", { fetch: async () => r })).state, "dead");
  });
});

describe("plain text is not HTML", () => {
  // Lever gives each description twice: as HTML and as plain text. The plain
  // one was put through the tag stripper, where "< 200 g and seal rate >"
  // looks like one long tag and was deleted from the text.
  test("Lever's descriptionPlain keeps its comparison signs", async () => {
    const f = fakeFetch(() => reply(200, [
      { text: "Process Engineer", hostedUrl: "https://jobs.lever.co/newco/1", descriptionPlain: "Fill weight < 200 g and\nseal rate > 98%.   R&D role.", description: "<p>ignored</p>" },
      { text: "Packaging Engineer", hostedUrl: "https://jobs.lever.co/newco/2", description: "<p>Fill &lt; 5 mL &amp; more</p>" }
    ]));
    const got = await readBoard({ type: "lever", token: "newco", name: "NewCo" }, { fetch: f });
    assert.deepEqual(got.map(p => p.content), ["Fill weight < 200 g and seal rate > 98%. R&D role.", "Fill < 5 mL & more"]);
  });
});

describe("a page is read up to a limit, not to its end", () => {
  // The link is whatever a tracked role (or a web search) says it is. One
  // that streams without end, or points at a 4 GB download, was read whole
  // into memory before the first 200,000 characters were looked at.
  const endless = () => {
    let sent = 0;
    const stream = new ReadableStream({
      // "Endless" stops at 1,000 chunks (~55 MB): if the limit under test is
      // ever lost, the assertion below fails instead of the machine filling up.
      pull(c) { if (++sent > 1000) return c.close(); c.enqueue(new TextEncoder().encode("<p>" + "shelf life ".repeat(5000) + "</p>")); },
      cancel() { stream.cancelled = true; }
    });
    stream.sent = () => sent;
    return stream;
  };
  test("checkLiveness stops reading a page that never ends, and lets it go", async () => {
    const body = endless();
    const live = await checkLiveness("https://careers.example.com/jobs/1", { fetch: async () => new Response(body, { status: 200 }) });
    assert.equal(live.state, "live");
    assert.ok(body.sent() < 20, `read ${body.sent()} chunks`);
    assert.equal(body.cancelled, true);
  });
  test("a closed notice near the top of a long page is still found", async () => {
    const html = "<html><body><h1>Engineer</h1><p>This role is closed</p>" + "<p>filler</p>".repeat(50000) + "</body></html>";
    const live = await checkLiveness("https://careers.example.com/jobs/1", { fetch: async () => new Response(html, { status: 200 }) });
    assert.deepEqual([live.state, live.closed], ["dead", true]);
  });
  test("a JazzHR board page is bounded the same way", async () => {
    const body = endless();
    await readBoard({ type: "jazzhr", token: "x", name: "X" }, { fetch: async () => new Response(body, { status: 200 }) });
    assert.ok(body.sent() < 400, `read ${body.sent()} chunks`);
    assert.equal(body.cancelled, true);
  });
});

// "absent" means the role's OWN board was read in full and does not
// list it. An employer can have two Greenhouse boards (a second, un-rostered
// token); reading the first one in full said nothing about the second, but
// the employer counted as covered and the link as "a Greenhouse link", so a
// role on the second board was judged absent — a false "may have been filled".
describe("an employer with two boards of one kind", () => {
  const read = [{ company: "Hooli", title: "Engineer", url: "https://job-boards.greenhouse.io/hooli/jobs/111", boardKey: "greenhouse:hooli" }];
  const covered = new Set(["Hooli"]);

  test("a role on the board that was not read is unknown, not absent", () => {
    assert.equal(boardPresenceOf({ company: "Hooli", link: "https://job-boards.greenhouse.io/hoolilabs/jobs/222" }, indexPostings(read), covered), "unknown");
    assert.equal(boardPresenceOf({ company: "Hooli", link: "https://boards.greenhouse.io/embed/job_app?for=hoolilabs&token=222" }, indexPostings(read), covered), "unknown");
  });

  test("a role missing from the board that was read is still absent, however its link is written", () => {
    for (const link of ["https://job-boards.greenhouse.io/hooli/jobs/333", "https://boards.greenhouse.io/Hooli/jobs/333",
      "https://boards.greenhouse.io/embed/job_app?for=hooli&token=333"]) {
      assert.equal(boardPresenceOf({ company: "Hooli", link }, indexPostings(read), covered), "absent", link);
    }
  });

  test("a link on the employer's own site still counts by its kind (no board in the link to compare)", () => {
    const own = [{ company: "Vandelay", title: "Engineer", url: "https://www.vandelay.example/careers/job?gh_jid=111", boardKey: "greenhouse:vandelay" }];
    assert.equal(boardPresenceOf({ company: "Vandelay", link: "https://www.vandelay.example/careers/job?gh_jid=999" }, indexPostings(own), new Set(["Vandelay"])), "absent");
  });

  test("two Lever boards of one employer are told apart the same way", () => {
    const lever = [{ company: "Initech", title: "Packaging Engineer", url: "https://jobs.lever.co/initech/3f0a1b2c-1111-2222-3333-444455556666" }];
    assert.equal(boardPresenceOf({ company: "Initech", link: "https://jobs.lever.co/initech-other/00000000-1111-2222-3333-444455556666" },
      indexPostings(lever), new Set(["Initech"])), "unknown");
    assert.equal(boardPresenceOf({ company: "Initech", link: "https://jobs.lever.co/initech/00000000-1111-2222-3333-444455556666" },
      indexPostings(lever), new Set(["Initech"])), "absent");
  });
});
