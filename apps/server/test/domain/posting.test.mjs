// Reading one posting — run with: node --test apps/server/test/domain/posting.test.mjs
//
// These cover the rules posting.mjs gained, each after a live req was misread — dead reqs that look
// alive, double-escaped Greenhouse content, the Workday job-detail path — and
// that the network is injectable. Nothing here reaches the real network.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  decodeEntities, decodeEntitiesDeep, htmlToText, escapedHtmlToText, fetchPosting,
  greenhouseRef, greenhouseJobApiUrl, workdayJobApiUrl, withoutApplyTail, textUpTo, dropComments,
  peekPosting, PEEK_TIMEOUT
} from "../../src/domain/posting.mjs";
import { USER_AGENT } from "../../src/domain/net.mjs";
import { moneyNums, salaryDisplay } from "../../src/domain/comp.mjs";
import { reply, fakeFetch } from "./helpers.mjs";

const page = (status, html, url) => reply(status, html, { url, type: "text/html" });
const LONG = "Validate pasteurization and shelf life for the pilot line. ".repeat(12);

describe("entities", () => {
  test("named, decimal and hex entities decode", () => {
    assert.equal(decodeEntities("A &amp; B &lt;c&gt; &#8212; &#x2014; &mdash; &quot;q&quot;"), "A & B <c> — — — \"q\"");
  });
  test("an unknown entity is left as it is", () => {
    assert.equal(decodeEntities("&bogus; &amp;"), "&bogus; &");
  });

  // Greenhouse `content` holds "&amp;mdash;". One
  // pass leaves a literal "&mdash;" between the two pay figures.
  test("one pass over double-escaped text leaves an entity behind — the bug", () => {
    assert.equal(decodeEntities("$140,000 &amp;mdash; $180,000"), "$140,000 &mdash; $180,000");
  });
  test("decodeEntitiesDeep keeps going until nothing changes", () => {
    assert.equal(decodeEntitiesDeep("$140,000 &amp;mdash; $180,000"), "$140,000 — $180,000");
    assert.equal(decodeEntitiesDeep("&amp;amp;lt;p&amp;amp;gt;"), "<p>", "three levels");
    assert.equal(decodeEntitiesDeep("plain text, 100% & fine"), "plain text, 100% & fine");
    assert.equal(decodeEntitiesDeep(null), "");
  });
  test("…but not forever: at most three passes", () => {
    assert.equal(decodeEntitiesDeep("&amp;amp;amp;lt;"), "&lt;");
  });

  test("htmlToText keeps list and paragraph breaks", () => {
    assert.equal(htmlToText("<p>Requirements:</p><ul><li>5+ years</li><li>CNC</li></ul><script>x()</script>"), "Requirements:\n\n• 5+ years\n\n• CNC");
  });

  // String.fromCodePoint throws on a number that is no character. One such
  // entity in one posting's text took the whole board read down with it
  // (thousands of reqs, all "unreadable" because of one).
  test("a numeric entity that is no character is left as written, never a throw", () => {
    assert.equal(decodeEntities("a &#99999999999; b &#x110000; c &#65;"), "a &#99999999999; b &#x110000; c A");
    assert.equal(htmlToText("<p>bad &#x7FFFFFFF; entity</p>"), "bad &#x7FFFFFFF; entity");
  });
});

describe("escapedHtmlToText — Greenhouse's `content`, however many times it was escaped", () => {
  test("escaped once (what the API documents): tags go, entities in the text are text", () => {
    assert.equal(escapedHtmlToText("&lt;p&gt;Requirements:&lt;/p&gt;&lt;ul&gt;&lt;li&gt;R&amp;amp;D&lt;/li&gt;&lt;/ul&gt;"), "Requirements:\n\n• R&D");
  });

  // Unescaping everything first and stripping tags afterwards reads the "<"
  // and ">" of ordinary prose as one long tag and deletes what is between them.
  test("comparison signs in the text are not a tag — nothing between them is lost", () => {
    assert.equal(escapedHtmlToText("&lt;p&gt;Fill weight &amp;lt; 200 g and seal rate &amp;gt; 98% across the line&lt;/p&gt;"),
      "Fill weight < 200 g and seal rate > 98% across the line");
    assert.equal(escapedHtmlToText("&lt;li&gt;&amp;lt;5 ppm residue, &amp;gt;5 years&lt;/li&gt;"), "• <5 ppm residue, >5 years");
  });
  test("…and the same when the whole thing was escaped twice", () => {
    assert.equal(escapedHtmlToText("&amp;lt;p&amp;gt;Fill weight &amp;amp;lt; 500 g and seal strength &amp;amp;gt; 98%&amp;lt;/p&amp;gt;"),
      "Fill weight < 500 g and seal strength > 98%");
  });
  test("a dash escaped twice or three times comes out a dash", () => {
    assert.equal(escapedHtmlToText("&lt;p&gt;$140,000 &amp;mdash; $180,000&lt;/p&gt;"), "$140,000 — $180,000");
    assert.equal(escapedHtmlToText("&amp;lt;p&amp;gt;$50 &amp;amp;ndash; $60&amp;lt;/p&amp;gt;"), "$50 – $60");
  });
  test("lists escaped twice still become bullets", () => {
    assert.equal(escapedHtmlToText("&amp;lt;ul&amp;gt;&amp;lt;li&amp;gt;CNC&amp;lt;/li&amp;gt;&amp;lt;li&amp;gt;EDM&amp;lt;/li&amp;gt;&amp;lt;/ul&amp;gt;"), "• CNC\n\n• EDM");
  });
  // Postings pasted from Word carry <o:p></o:p>. It is markup like any other.
  test("a namespaced tag uncovered by a later pass is still a tag", () => {
    assert.equal(escapedHtmlToText("&amp;lt;p&amp;gt;Pay&amp;lt;o:p&amp;gt;&amp;lt;/o:p&amp;gt; range&amp;lt;/p&amp;gt;"), "Pay range");
  });
  // "<limit and yield >" is shaped like a tag with two attributes — and "<li"
  // is how a list item starts. Both patterns used to take it for markup.
  test("a comparison followed straight by a word is kept, not read as a tag or a list item", () => {
    assert.equal(escapedHtmlToText("&lt;p&gt;defect rate &amp;lt;limit and yield &amp;gt;95%&lt;/p&gt;"), "defect rate <limit and yield >95%");
    assert.equal(escapedHtmlToText("&amp;lt;p&amp;gt;weight &amp;amp;lt;target and seal rate &amp;amp;gt;98%&amp;lt;/p&amp;gt;"), "weight <target and seal rate >98%");
  });
  test("tags with attributes uncovered by a later pass still go, and list items still become bullets", () => {
    assert.equal(escapedHtmlToText("&amp;lt;ul class=\"x\"&amp;gt;&amp;lt;li style=\"a:b\"&amp;gt;CNC&amp;lt;/li&amp;gt;&amp;lt;li&amp;gt;CIP&amp;lt;br/&amp;gt;HACCP&amp;lt;/li&amp;gt;&amp;lt;/ul&amp;gt;"), "• CNC\n\n• CIP\nHACCP");
  });
  test("nothing to do → nothing done", () => {
    assert.equal(escapedHtmlToText("plain text, 100% & fine"), "plain text, 100% & fine");
    assert.equal(escapedHtmlToText(null), "");
  });
  // A comment ends at the first "-->", however many "<!--" are inside it, and
  // a tag inside a comment goes with the comment.
  test("a comment uncovered by a later pass goes whole", () => {
    assert.equal(escapedHtmlToText("&amp;lt;p&amp;gt;A&amp;lt;!-- x &amp;lt;!-- &amp;lt;b class=\"z\"&amp;gt;y --&amp;gt;B&amp;lt;/p&amp;gt;"), "A B");
    assert.equal(escapedHtmlToText("&amp;lt;p&amp;gt;A &amp;lt;!-- B&amp;lt;/p&amp;gt;"), "A <!-- B");
  });
  // Greenhouse content is untrusted text. Each of these took time growing
  // with the square of its length through the old patterns (a fifth of a
  // second at 16,000 characters). The bound is loose: it fails on the square,
  // not on a slow machine.
  test("text built to make the tag patterns backtrack is read in linear time", () => {
    for (const body of ["&amp;lt;a " + "x=".repeat(40000), "&amp;lt;li " + "=".repeat(80000), "&amp;lt;!--".repeat(40000)]) {
      const t0 = performance.now();
      escapedHtmlToText(body);
      const ms = performance.now() - t0;
      assert.ok(ms < 1000, `${ms.toFixed(0)} ms for ${body.slice(0, 14)}…`);
    }
  });
});

// Patterns that are retried from every opener in turn took time
// growing with the square of a page's length when nothing closed them — a
// page is up to 2 MB of whatever a link serves. 100 KB of each took seconds
// through the old forms. The bound is loose: it fails on the square, not on a
// slow machine.
describe("page text is read in linear time, whatever the page holds", () => {
  const timed = (fn, body) => {
    const t0 = performance.now();
    fn(body);
    const ms = performance.now() - t0;
    assert.ok(ms < 1000, `${ms.toFixed(0)} ms for ${body.slice(0, 16)}…`);
  };
  test("htmlToText: openers with no closing sign, unclosed blocks", () => {
    for (const body of ["<a".repeat(50000), "<li ".repeat(25000), "<script".repeat(15000), "<svg ".repeat(20000)]) timed(htmlToText, body);
  });
  test("fetchPosting: a page of unclosed <main>, <body> or <script> openers", async () => {
    for (const body of ["<main".repeat(20000), "<body".repeat(20000), "<script ".repeat(12500), "<script type=application/ld+json>".repeat(3000)]) {
      const t0 = performance.now();
      await fetchPosting("https://careers.example.com/jobs/1", { fetch: fakeFetch(() => page(200, body)) });
      const ms = performance.now() - t0;
      assert.ok(ms < 1000, `${ms.toFixed(0)} ms for ${body.slice(0, 16)}…`);
    }
  });
  test("…and what they read is what the old patterns read", async () => {
    assert.equal(htmlToText("a <b>x</b> 3 < 4 and <li>y <"), "a x 3 < 4 and\n• y <");
    assert.equal(htmlToText("x<script>var a = '<p>';</script>y<style>p{}</style>z<script>never closed"), "x y z never closed");
    assert.equal(htmlToText("<SCRIPT>a</script>b<Style>c</STYLE>d"), "b d");
    // The first <main> to the LAST </main>; with none, the body.
    const two = `<html><body><nav>menu</nav><main><p>${LONG}</p></main><aside>x</aside><main><p>second</p></main></body></html>`;
    const r = await fetchPosting("https://careers.example.com/jobs/1", { fetch: fakeFetch(() => page(200, two)) });
    assert.match(r.text, /second/);
    assert.doesNotMatch(r.text, /menu/);
    const ld = JSON.stringify({ "@type": "JobPosting", title: "Packaging Engineer", description: LONG });
    const withLd = `<script src="a.js"></script><script data-x="1" type="application/ld+json">${ld}</script>`;
    const r2 = await fetchPosting("https://careers.example.com/jobs/1", { fetch: fakeFetch(() => page(200, withLd)) });
    assert.deepEqual([r2.source, r2.title], ["json-ld", "Packaging Engineer"]);
  });
});

describe("dropComments", () => {
  test("each comment becomes a space; an unclosed opener and everything after it stay", () => {
    assert.equal(dropComments("a<!-- 1 -->b<!-- 2 <!-- 3 -->c<!-- d"), "a b c<!-- d");
    assert.equal(dropComments("<!---->"), " ");
    assert.equal(dropComments("no comments"), "no comments");
    assert.equal(dropComments(null), "");
  });
});

describe("a response nobody reads is let go", () => {
  const withBody = (status, url = "") => {
    const r = reply(status, "{}", { url });
    r.cancelled = 0;
    r.body = { cancel: async () => { r.cancelled++; } };
    return r;
  };
  test("an API error, a page that is gone and Greenhouse's \"job not found\" page are not read", async () => {
    const api = withBody(404);
    assert.equal((await fetchPosting("https://job-boards.greenhouse.io/spacex/jobs/1", { fetch: async () => api })).gone, true);
    assert.equal(api.cancelled, 1);

    const gone = withBody(410, "https://careers.example.com/jobs/1");
    assert.equal((await fetchPosting("https://careers.example.com/jobs/1", { fetch: async () => gone })).gone, true);
    assert.equal(gone.cancelled, 1);

    const down = withBody(503);
    const landed = withBody(200, "https://job-boards.greenhouse.io/spacex?error=true");
    const r = await fetchPosting("https://job-boards.greenhouse.io/spacex/jobs/1", { fetch: async url => (String(url).includes("boards-api") ? down : landed) });
    assert.equal(r.gone, true);
    assert.deepEqual([down.cancelled, landed.cancelled], [1, 1]);
  });
});

describe("a page is read up to a limit, not to its end", () => {
  test("textUpTo returns the start of a body and cancels the rest", async () => {
    let sent = 0, cancelled = false;
    const body = new ReadableStream({
      pull(c) { if (++sent > 1000) return c.close(); c.enqueue(new TextEncoder().encode("abcdefghij".repeat(100))); },
      cancel() { cancelled = true; }
    });
    const text = await textUpTo(new Response(body), 2500);
    assert.equal(text.length, 2500);
    assert.ok(text.startsWith("abcdefghij"));
    assert.ok(sent <= 6, `read ${sent} chunks`);
    assert.equal(cancelled, true);
  });
  test("a short body comes back whole, multi-byte characters intact across chunks", async () => {
    const bytes = new TextEncoder().encode("$140,000 — $180,000 • naïve");
    const body = new ReadableStream({ start(c) { for (const b of bytes) c.enqueue(new Uint8Array([b])); c.close(); } });
    assert.equal(await textUpTo(new Response(body), 1000), "$140,000 — $180,000 • naïve");
  });
  test("a response with no stream to read (an empty body, a test's stand-in) falls back to text()", async () => {
    assert.equal(await textUpTo(new Response(null, { status: 200 }), 10), "");
    assert.equal(await textUpTo({ text: async () => "0123456789abc" }, 10), "0123456789");
  });
  test("fetchPosting stops reading a page that never ends", async () => {
    let sent = 0;
    // Stops by itself at 1,000 chunks (~55 MB), so a lost limit fails the test rather than filling memory.
    const body = new ReadableStream({ pull(c) { if (++sent > 1000) return c.close(); c.enqueue(new TextEncoder().encode("<p>" + "shelf life ".repeat(5000) + "</p>")); } });
    const r = await fetchPosting("https://careers.example.com/jobs/1", { fetch: async () => new Response(body, { status: 200 }) });
    assert.equal(r.ok, true);
    assert.equal(r.text.length, 30000);
    assert.ok(sent < 60, `read ${sent} chunks`);
  });
});

describe("which API answers for a posting URL", () => {
  test("Greenhouse: token and id from either hosted form; a query string never leaks into the id", () => {
    assert.deepEqual(greenhouseRef("https://job-boards.greenhouse.io/spacex/jobs/4000012345"), { token: "spacex", id: "4000012345" });
    assert.deepEqual(greenhouseRef("https://boards.greenhouse.io/spacex/jobs/4000012345?gh_jid=4000012345#app"), { token: "spacex", id: "4000012345" });
    assert.equal(greenhouseJobApiUrl({ token: "spacex", id: "4000012345" }), "https://boards-api.greenhouse.io/v1/boards/spacex/jobs/4000012345");
  });
  test("Greenhouse embed: ?for names the board and ?token the req", () => {
    assert.deepEqual(greenhouseRef("https://boards.greenhouse.io/embed/job_app?for=xai&token=4455667"), { token: "xai", id: "4455667" });
  });
  test("Greenhouse on the employer's own site: only with the board known", () => {
    const url = "https://www.vandelay.example/open-vacancies/process-engineer?gh_jid=7654321";
    assert.equal(greenhouseRef(url), null);
    assert.deepEqual(greenhouseRef(url, { type: "greenhouse", token: "vandelay" }), { token: "vandelay", id: "7654321" });
    assert.equal(greenhouseRef(url, { type: "lever", token: "vandelay" }), null);
  });
  test("not Greenhouse → null", () => {
    assert.equal(greenhouseRef("https://jobs.lever.co/hooli/abc"), null);
    assert.equal(greenhouseRef("https://job-boards.greenhouse.io/spacex"), null);
    assert.equal(greenhouseRef("nope"), null);
  });

  // The detail endpoint is everything after myworkdayjobs.com/<site>/,
  // appended to the CXS base. Inserting an extra job/ segment returns 422.
  test("Workday: the path after the site, appended to the CXS base — no extra segment, no locale", () => {
    assert.equal(workdayJobApiUrl("https://intel.wd1.myworkdayjobs.com/en-US/External/job/Tulsa/Packaging-Engineer_JR054321"),
      "https://intel.wd1.myworkdayjobs.com/wday/cxs/intel/External/job/Tulsa/Packaging-Engineer_JR054321");
    assert.equal(workdayJobApiUrl("https://globex.wd5.myworkdayjobs.com/Globex_Careers/job/Springfield-IL/Engineer_JR012345?source=x"),
      "https://globex.wd5.myworkdayjobs.com/wday/cxs/globex/Globex_Careers/job/Springfield-IL/Engineer_JR012345");
  });
  test("Workday: a URL with no job path has no detail endpoint", () => {
    assert.equal(workdayJobApiUrl("https://intel.wd1.myworkdayjobs.com/External"), null);
    assert.equal(workdayJobApiUrl("https://example.com/job/x"), null);
  });

  // A link saved from the application form is the same req, one or two path
  // segments on. Asked of the detail endpoint as written, it names a path
  // Workday doesn't have — and a 404 there is read as "the req is closed".
  test("Workday: a link saved from the Apply form asks about the posting, not the form", () => {
    const api = "https://globex.wd5.myworkdayjobs.com/wday/cxs/globex/Globex_Careers/job/Springfield-IL/Engineer_JR012345";
    assert.equal(workdayJobApiUrl("https://globex.wd5.myworkdayjobs.com/en-US/Globex_Careers/job/Springfield-IL/Engineer_JR012345/apply"), api);
    assert.equal(workdayJobApiUrl("https://globex.wd5.myworkdayjobs.com/Globex_Careers/job/Springfield-IL/Engineer_JR012345/apply/applyManually?source=LinkedIn"), api);
    assert.equal(workdayJobApiUrl("https://globex.wd5.myworkdayjobs.com/Globex_Careers/job/apply"), null, "nothing left to ask about");
  });

  test("withoutApplyTail: the posting a link from the application form belongs to", () => {
    assert.equal(withoutApplyTail("https://jobs.lever.co/hooli/3f0a1b2c-1111-2222-3333-444455556666/apply"), "https://jobs.lever.co/hooli/3f0a1b2c-1111-2222-3333-444455556666");
    assert.equal(withoutApplyTail("https://jobs.ashbyhq.com/Acme%20Labs/aaaaaaaa-1111-2222-3333-444455556666/application?utm=x"), "https://jobs.ashbyhq.com/Acme%20Labs/aaaaaaaa-1111-2222-3333-444455556666?utm=x");
    assert.equal(withoutApplyTail("https://a.wd1.myworkdayjobs.com/S/job/x/T_R1/apply/autofillWithResume"), "https://a.wd1.myworkdayjobs.com/S/job/x/T_R1");
  });
  test("…and every other link exactly as it was given", () => {
    for (const u of ["https://jobs.lever.co/hooli/3f0a1b2c-1111-2222-3333-444455556666", "https://x.applytojob.com/apply/AbCdEfGh/Process-Engineer", "https://careers.example.com/jobs/1?x=1#y", "not a url", ""]) {
      assert.equal(withoutApplyTail(u), u);
    }
    assert.equal(withoutApplyTail(null), "");
  });

  // Greenhouse hosts some boards in a second region, under their own
  // hostnames. Asked of the main API, every one of their reqs answers 404 —
  // which is the answer for "closed".
  test("Greenhouse: a regional board is asked of its own region's API, never the main one", () => {
    const ref = greenhouseRef("https://job-boards.eu.greenhouse.io/acme/jobs/4001234101");
    assert.deepEqual(ref, { token: "acme", id: "4001234101", region: "eu" });
    assert.equal(greenhouseJobApiUrl(ref), "https://boards-api.eu.greenhouse.io/v1/boards/acme/jobs/4001234101");
  });
});

describe("fetchPosting", () => {
  test("rejects what isn't an http(s) link without fetching", async () => {
    const f = fakeFetch(() => undefined);
    assert.deepEqual(await fetchPosting("widgetco", { fetch: f }), { ok: false, text: "", source: "none", error: "no valid posting URL" });
    assert.equal((await fetchPosting("ftp://x/y", { fetch: f })).error, "not an http(s) URL");
    assert.equal(f.calls.length, 0);
  });

  describe("Greenhouse", () => {
    const link = "https://job-boards.greenhouse.io/acme/jobs/55";
    const api = "https://boards-api.greenhouse.io/v1/boards/acme/jobs/55?pay_transparency=true";

    test("reads the single-job API; a double-escaped pay range comes out readable", async () => {
      const content = "&lt;p&gt;" + LONG + "&lt;/p&gt;&lt;p&gt;Pay: $140,000 &amp;mdash; $180,000&lt;/p&gt;";
      const f = fakeFetch(url => url === api ? reply(200, { title: "Senior Process Engineer", location: { name: "Richmond, VA" }, content }) : undefined);
      const r = await fetchPosting(link, { fetch: f });
      assert.deepEqual([r.ok, r.source, r.title, r.location], [true, "greenhouse-api", "Senior Process Engineer", "Richmond, VA"]);
      assert.match(r.text, /Pay: \$140,000 — \$180,000/);
      assert.doesNotMatch(r.text, /&mdash;|&amp;|<p>/);
      // the point of the rule: the posted range is found, not read as "no range stated"
      const quote = r.text.match(/\$[\d,]+\s*[-–—]\s*\$[\d,]+/)?.[0];
      assert.deepEqual(moneyNums(quote), [140000, 180000]);
      assert.equal(salaryDisplay(quote), "$140K–$180K (posted)");
    });

    test("triple-escaped content is handled too", async () => {
      const content = "&amp;lt;p&amp;gt;" + LONG + " $50 &amp;amp;ndash; $60 per hour&amp;lt;/p&amp;gt;";
      const f = fakeFetch(url => url === api ? reply(200, { title: "T", content }) : undefined);
      const r = await fetchPosting(link, { fetch: f });
      assert.match(r.text, /\$50 – \$60 per hour/);
    });

    // Ordinary, correctly escaped content. Unescaping it all the way before
    // stripping tags deleted everything between a "<" and the next ">".
    test("comparison signs in the posting's text survive", async () => {
      const content = "&lt;p&gt;" + LONG + "&lt;/p&gt;&lt;p&gt;Fill weight &amp;lt; 200 g and seal rate &amp;gt; 98% across the line.&lt;/p&gt;";
      const f = fakeFetch(url => url === api ? reply(200, { title: "T", content }) : undefined);
      const r = await fetchPosting(link, { fetch: f });
      assert.match(r.text, /Fill weight < 200 g and seal rate > 98% across the line\./);
    });

    test("structured pay ranges are appended", async () => {
      const f = fakeFetch(url => url === api ? reply(200, { title: "T", content: LONG, pay_input_ranges: [{ title: "Base", min_cents: 14000000, max_cents: 18000000, currency_type: "USD" }] }) : undefined);
      assert.ok((await fetchPosting(link, { fetch: f })).text.endsWith("\n\nBase: 140000–180000 USD"));
    });

    // A closed Greenhouse req's page
    // redirects to /<token>?error=true — the board's index, full of text. Read
    // as HTML it would come back ok:true with the whole job board as "the
    // posting". The API's 404 is the truth.
    test("a closed req is reported gone — the board page it redirects to is never read as the posting", async () => {
      const boardIndex = "<html><body><main>" + "Open roles at Acme: Process Engineer, Packaging Engineer, Accountant. ".repeat(30) + "</main></body></html>";
      const f = fakeFetch(url => url === api ? reply(404, { status: 404, error: "Job not found" }) : page(200, boardIndex, "https://job-boards.greenhouse.io/acme?error=true"));
      const r = await fetchPosting(link, { fetch: f });
      assert.equal(r.ok, false);
      assert.equal(r.gone, true);
      assert.equal(r.source, "greenhouse-api");
      assert.match(r.error, /HTTP 404 — it may be closed/);
      assert.deepEqual(f.calls.map(c => c.url), [api]);
    });

    test("if the API is down, a redirect to ?error=true is still recognised as a closed req", async () => {
      const boardIndex = "<html><body><main>" + "Open roles at Acme. ".repeat(60) + "</main></body></html>";
      const f = fakeFetch(url => url === api ? reply(500, "down") : page(200, boardIndex, "https://job-boards.greenhouse.io/acme?error=true"));
      const r = await fetchPosting(link, { fetch: f });
      assert.deepEqual([r.ok, r.gone], [false, true]);
    });

    // The API just said the req exists — only its text was too short to use.
    // The page landing on the error redirect (or a 404) then disagrees with the
    // ATS's own record, and the record wins: unreadable, but never "gone",
    // which would put a live role on the way to being deprecated.
    test("a live but short API record is not overruled by the page into \"gone\"", async () => {
      const boardIndex = "<html><body><main>" + "Open roles at Acme. ".repeat(60) + "</main></body></html>";
      const short = reply(200, { title: "Process Engineer", content: "&lt;p&gt;See the PDF.&lt;/p&gt;" });
      const redirected = fakeFetch(url => url === api ? short : page(200, boardIndex, "https://job-boards.greenhouse.io/acme?error=true"));
      const a = await fetchPosting(link, { fetch: redirected });
      assert.deepEqual([a.ok, a.gone], [false, undefined]);
      assert.doesNotMatch(a.text, /Open roles/);
      const notFound = fakeFetch(url => url === api ? short : page(404, "nope", link));
      const b = await fetchPosting(link, { fetch: notFound });
      assert.deepEqual([b.ok, b.gone], [false, undefined]);
      assert.match(b.error, /HTTP 404/);
      // An empty 200 is not a record: the page's 404 still counts.
      const empty = fakeFetch(url => url === api ? reply(200, {}) : page(404, "nope", link));
      assert.equal((await fetchPosting(link, { fetch: empty })).gone, true);
    });

    test("a req on the employer's own site is read through its board when the board is known", async () => {
      const f = fakeFetch(url => url === "https://boards-api.greenhouse.io/v1/boards/vandelay/jobs/7654321?pay_transparency=true" ? reply(200, { title: "Process Engineer", content: LONG }) : undefined);
      const r = await fetchPosting("https://www.vandelay.example/open-vacancies/pe?gh_jid=7654321", { fetch: f, board: { type: "greenhouse", token: "vandelay" } });
      assert.deepEqual([r.ok, r.source], [true, "greenhouse-api"]);
    });
  });

  describe("Workday", () => {
    const link = "https://intel.wd1.myworkdayjobs.com/en-US/External/job/Tulsa/Packaging-Engineer_JR054321";
    const api = "https://intel.wd1.myworkdayjobs.com/wday/cxs/intel/External/job/Tulsa/Packaging-Engineer_JR054321";
    const SHELL = "<html><body><div id=\"root\"></div>" + "<p>Loading careers…</p>".repeat(60) + "</body></html>";

    test("reads the job-detail endpoint", async () => {
      const f = fakeFetch(url => url === api ? reply(200, { jobPostingInfo: { title: "Packaging Engineer", location: "Tulsa, OK", jobDescription: "<p>" + LONG + "</p>" } }) : undefined);
      const r = await fetchPosting(link, { fetch: f });
      assert.deepEqual([r.ok, r.source, r.title, r.location], [true, "workday-api", "Packaging Engineer", "Tulsa, OK"]);
    });

    // The public page answers 200 with a JavaScript shell
    // even for a closed req.
    test("a closed req is reported gone — the 200 shell page is not consulted", async () => {
      const f = fakeFetch(url => url === api ? reply(404, {}) : page(200, SHELL, link));
      const r = await fetchPosting(link, { fetch: f });
      assert.deepEqual([r.ok, r.gone, r.source], [false, true, "workday-api"]);
      assert.deepEqual(f.calls.map(c => c.url), [api]);
    });

    test("a link saved from the Apply form reads the posting it belongs to", async () => {
      const f = fakeFetch(url => url === api ? reply(200, { jobPostingInfo: { title: "Packaging Engineer", location: "Tulsa, OK", jobDescription: "<p>" + LONG + "</p>" } }) : undefined);
      const r = await fetchPosting(link + "/apply", { fetch: f });
      assert.deepEqual([r.ok, r.source, r.gone], [true, "workday-api", undefined]);
      assert.deepEqual(f.calls.map(c => c.url), [api]);
    });

    test("422 (a wrong path) is not \"gone\": it falls through and says the page couldn't be read", async () => {
      const f = fakeFetch(url => url === api ? reply(422, {}) : page(200, "<html><body><div id=\"root\"></div></body></html>", link));
      const r = await fetchPosting(link, { fetch: f });
      assert.equal(r.ok, false);
      assert.equal(r.gone, undefined);
      assert.match(r.error, /HTTP 422/);
    });
  });

  describe("Lever and Ashby", () => {
    test("Lever: description, lists and salary range", async () => {
      const id = "3f0a1b2c-1111-2222-3333-444455556666";
      const f = fakeFetch(url => url === `https://api.lever.co/v0/postings/globex/${id}` ? reply(200, {
        text: "Packaging Engineer", categories: { location: "Omaha, NE" }, descriptionPlain: LONG,
        lists: [{ text: "Requirements", content: "<li>HACCP</li>" }], salaryRange: { min: 120000, max: 145000, currency: "USD", interval: "per-year-salary" }
      }) : undefined);
      const r = await fetchPosting(`https://jobs.lever.co/globex/${id}`, { fetch: f });
      assert.deepEqual([r.ok, r.source, r.title], [true, "lever-api", "Packaging Engineer"]);
      assert.match(r.text, /Requirements\n• HACCP/);
      assert.ok(r.text.endsWith("Salary: 120000–145000 USD per-year-salary"));
    });

    test("Ashby: found on the board by id", async () => {
      const id = "aaaaaaaa-1111-2222-3333-444455556666";
      const f = fakeFetch(url => url.startsWith("https://api.ashbyhq.com/posting-api/job-board/Hooli%20Foods") ? reply(200, { jobs: [
        { id, title: "Process Engineer", location: "Richmond, VA", descriptionPlain: LONG, compensation: { compensationTierSummary: "$155K – $190K" } }
      ] }) : undefined);
      const r = await fetchPosting(`https://jobs.ashbyhq.com/Hooli%20Foods/${id}`, { fetch: f });
      assert.deepEqual([r.ok, r.source], [true, "ashby-api"]);
      assert.ok(r.text.endsWith("Compensation: $155K – $190K"));
    });
  });

  describe("any other site", () => {
    const link = "https://careers.example.com/jobs/1";

    test("schema.org JobPosting JSON-LD is preferred", async () => {
      const ld = JSON.stringify({ "@type": "JobPosting", title: "Process Engineer", description: "&lt;p&gt;" + LONG + "&lt;/p&gt;", hiringOrganization: { name: "Example" }, jobLocation: { address: { addressLocality: "Richmond", addressRegion: "VA" } } });
      const f = fakeFetch(() => page(200, `<html><head><script type="application/ld+json">${ld}</script></head><body></body></html>`, link));
      const r = await fetchPosting(link, { fetch: f });
      assert.deepEqual([r.ok, r.source, r.title, r.company, r.location], [true, "json-ld", "Process Engineer", "Example", "Richmond, VA"]);
    });

    test("otherwise the page's main text", async () => {
      const f = fakeFetch(() => page(200, `<html><body><nav>menu</nav><main><h1>Process Engineer</h1><p>${LONG}</p></main></body></html>`, link));
      const r = await fetchPosting(link, { fetch: f });
      assert.deepEqual([r.ok, r.source], [true, "html"]);
      assert.doesNotMatch(r.text, /menu/);
    });

    test("404 → not ok, flagged gone, with its fixed message", async () => {
      const r = await fetchPosting(link, { fetch: fakeFetch(() => page(404, "", link)) });
      assert.deepEqual(r, { ok: false, text: "", source: "html", error: "posting returned HTTP 404 — it may be closed", gone: true });
    });

    test("a JavaScript shell is unreadable, and says why", async () => {
      const r = await fetchPosting(link, { fetch: fakeFetch(() => page(200, "<html><body><div id=\"root\"></div></body></html>", link)) });
      assert.equal(r.ok, false);
      assert.match(r.error, /probably rendered by JavaScript/);
    });

    test("a network failure is unreadable, never a throw", async () => {
      const r = await fetchPosting(link, { fetch: async () => { throw new Error("getaddrinfo ENOTFOUND"); } });
      assert.deepEqual([r.ok, r.source, r.error], [false, "none", "getaddrinfo ENOTFOUND"]);
    });

    test("with no fetch passed it uses the global one", async () => {
      const real = globalThis.fetch;
      globalThis.fetch = fakeFetch(() => page(410, "", link));
      try { assert.equal((await fetchPosting(link)).gone, true); } finally { globalThis.fetch = real; }
    });

    // A 403, a 500 or a sign-in page is not the posting. Its body
    // used to be read as posting text and sent on to the model.
    test("a non-OK answer (403, 500) is never read as posting text", async () => {
      for (const status of [403, 500, 503]) {
        const r = await fetchPosting(link, { fetch: fakeFetch(() => page(status, `<html><body><main>${LONG}</main></body></html>`, link)) });
        assert.deepEqual([r.ok, r.text, r.status], [false, "", status], `HTTP ${status}`);
        assert.match(r.error, new RegExp(`the page answered HTTP ${status}`));
        assert.equal(r.gone, undefined, "a server error is not the req being closed");
      }
    });

    test("a link that lands on a sign-in page is not read as the posting", async () => {
      const moved = (to) => ({ ...page(302, ""), headers: new Map([["location", to]]) });
      const f = fakeFetch(url => (url === link ? moved("https://careers.example.com/login?next=%2Fjobs%2F1")
        : page(200, `<html><body><main>Sign in to see this job. ${LONG}</main></body></html>`, url)));
      const r = await fetchPosting(link, { fetch: f });
      assert.deepEqual([r.ok, r.text], [false, ""]);
      assert.match(r.error, /sign-in page/);
    });
  });

  // The link is whatever a user, a board or a
  // web page says it is. Fetched from here, 127.0.0.1:8787 is this server.
  describe("addresses on this computer or its network", () => {
    test("a private link is refused before anything is fetched, in a plain sentence", async () => {
      for (const bad of ["http://127.0.0.1:8787/api/settings", "http://localhost:8787/api/jobs", "http://192.168.1.1/", "http://[::1]/x", "http://intranet/jobs/1", "http://2130706433/"]) {
        const f = fakeFetch(() => page(200, `<html><body><main>${LONG}</main></body></html>`));
        const r = await fetchPosting(bad, { fetch: f });
        assert.deepEqual([r.ok, r.text, r.source], [false, "", "none"], bad);
        assert.match(r.error, /is on this computer or a private network .*so Job Hound did not open it\.$/, bad);
        assert.equal(f.calls.length, 0, `${bad} was fetched`);
      }
    });

    test("a public link that redirects to a private address is not followed", async () => {
      const link = "https://careers.example.com/jobs/1";
      const f = fakeFetch(url => (url === link ? { ...page(302, ""), headers: new Map([["location", "http://127.0.0.1:8787/api/settings"]]) }
        : page(200, `<html><body><main>${LONG}</main></body></html>`, url)));
      const r = await fetchPosting(link, { fetch: f });
      assert.deepEqual([r.ok, r.text], [false, ""]);
      assert.match(r.error, /redirected to 127\.0\.0\.1, which is on this computer or a private network/);
      assert.deepEqual(f.calls.map(c => c.url), [link], "the private address was never asked");
    });

    test("every request goes out with redirect: \"manual\" — the fetch never follows on its own", async () => {
      const seen = [];
      const f = async (url, init) => { seen.push(init.redirect); return page(200, `<html><body><main>${LONG}</main></body></html>`, url); };
      await fetchPosting("https://careers.example.com/jobs/1", { fetch: f });
      await fetchPosting("https://job-boards.greenhouse.io/acme/jobs/55", { fetch: f });
      assert.ok(seen.length >= 3);
      assert.ok(seen.every(r => r === "manual"), seen.join());
    });
  });

  // A cancelled task must not come back looking like "we couldn't read the
  // page": that answer gets written down (an unreadable strike, a failed add).
  describe("cancelling (opts.signal)", () => {
    const link = "https://careers.example.com/jobs/1";
    // A fetch that behaves like the real one: it rejects when its signal fires.
    const abortable = () => fakeFetch((url, init) => new Promise((resolve, reject) => {
      if (init.signal.aborted) return reject(init.signal.reason);
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    }));

    test("the caller's signal reaches the request, and a cancel is thrown — not reported as unreadable", async () => {
      const ac = new AbortController();
      const pending = fetchPosting(link, { fetch: abortable(), signal: ac.signal });
      ac.abort();
      await assert.rejects(pending, { name: "AbortError" });
    });
    test("…from the ATS API read as well, without going on to try the page", async () => {
      const ac = new AbortController();
      const f = abortable();
      const pending = fetchPosting("https://job-boards.greenhouse.io/acme/jobs/55", { fetch: f, signal: ac.signal });
      ac.abort();
      await assert.rejects(pending, { name: "AbortError" });
      assert.deepEqual(f.calls.map(c => c.url), ["https://boards-api.greenhouse.io/v1/boards/acme/jobs/55?pay_transparency=true"]);
    });
    test("already cancelled → nothing is fetched", async () => {
      const f = abortable();
      await assert.rejects(fetchPosting(link, { fetch: f, signal: AbortSignal.abort() }), { name: "AbortError" });
      assert.equal(f.calls.length, 0);
    });
  });
});

// The details a pasted link gives away for free, asked by Job Hound so the
// job board hears from it and not from the browser or a paired phone (the
// app's add-role box calls POST /api/postings/peek).
describe("peekPosting: a pasted link's title and location, from the ATS's own JSON", () => {
  const GH = "https://job-boards.greenhouse.io/acme/jobs/4000012345";
  const GH_API = "https://boards-api.greenhouse.io/v1/boards/acme/jobs/4000012345?pay_transparency=true";
  const LEVER_ID = "3f0a1b2c-1111-2222-3333-444455556666";
  const ASHBY_ID = "aaaaaaaa-1111-2222-3333-444455556666";
  const answers = url => {
    if (url === GH_API) return reply(200, { title: " Quality Engineer ", location: { name: "Tulsa, OK" }, content: "&lt;p&gt;HACCP&lt;/p&gt;" });
    if (url === `https://api.lever.co/v0/postings/globex/${LEVER_ID}`) return reply(200, { text: "Packaging Engineer", categories: { location: "Omaha, NE" } });
    if (url.startsWith("https://api.ashbyhq.com/posting-api/job-board/initech")) return reply(200, { jobs: [{ id: ASHBY_ID, title: "Process Engineer", location: "Richmond, VA" }] });
    return undefined;
  };

  test("Greenhouse, Lever and Ashby: the title and location, trimmed", async () => {
    const f = fakeFetch(answers);
    assert.deepEqual(await peekPosting(GH, { fetch: f }), { role: "Quality Engineer", loc: "Tulsa, OK" });
    assert.deepEqual(await peekPosting(`https://jobs.lever.co/globex/${LEVER_ID}`, { fetch: f }), { role: "Packaging Engineer", loc: "Omaha, NE" });
    assert.deepEqual(await peekPosting(`https://jobs.ashbyhq.com/initech/${ASHBY_ID}`, { fetch: f }), { role: "Process Engineer", loc: "Richmond, VA" });
    assert.deepEqual(f.calls.map(c => c.url.split("?")[0]), [GH_API.split("?")[0], `https://api.lever.co/v0/postings/globex/${LEVER_ID}`,
      "https://api.ashbyhq.com/posting-api/job-board/initech"]);
  });

  test("asked under Job Hound's own User-Agent", async () => {
    const seen = [];
    await peekPosting(GH, { fetch: async (url, init = {}) => { seen.push(new Headers(init.headers || {}).get("user-agent")); return answers(String(url)); } });
    assert.deepEqual(seen, [USER_AGENT]);
  });

  test("any other link asks nothing: reading the page is the agent's work", async () => {
    const f = fakeFetch(answers);
    for (const link of ["https://careers.vandelay.example/jobs/77", "https://acme.wd1.myworkdayjobs.com/External/job/Tulsa/QE_JR1",
      "https://jobs.lever.co/globex", "https://job-boards.greenhouse.io/acme", "not a link", "ftp://jobs.example/1", "", null]) {
      assert.deepEqual(await peekPosting(link, { fetch: f }), {}, String(link));
    }
    assert.deepEqual(f.calls, []);
  });

  test("an address on this computer or the home network is refused before anything is asked", async () => {
    const f = fakeFetch(answers);
    for (const link of ["http://127.0.0.1:8787/acme/jobs/1", "http://192.168.1.5/acme/jobs/1"]) assert.deepEqual(await peekPosting(link, { fetch: f }), {}, link);
    assert.deepEqual(f.calls, []);
  });

  test("best effort: a closed req, an error, a time-out or a cancel gives {}, never a throw", async () => {
    assert.deepEqual(await peekPosting(GH, { fetch: fakeFetch(() => reply(404, { status: 404 })) }), {});
    assert.deepEqual(await peekPosting(GH, { fetch: async () => { throw new TypeError("fetch failed"); } }), {});
    assert.deepEqual(await peekPosting(GH, { fetch: fakeFetch(() => reply(200, { title: 7, location: null })) }), {});
    const never = (url, init) => new Promise((resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
    assert.deepEqual(await peekPosting(GH, { fetch: never, timeoutMs: 20 }), {}, "the time limit");
    assert.deepEqual(await peekPosting(GH, { fetch: never, signal: AbortSignal.abort() }), {}, "already cancelled");
  });

  test("the time limit is short: the role waits on it before it is added", () => {
    assert.ok(PEEK_TIMEOUT > 0 && PEEK_TIMEOUT <= 10000, String(PEEK_TIMEOUT));
  });
});
