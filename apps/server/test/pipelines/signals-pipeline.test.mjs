// pipelines/signals.mjs: "Hiring soon". The model's answer is a script here;
// what is under test is that only news a page really carries is kept.
//
// Run: node --test "apps/server/test/pipelines/signals-*.test.mjs"
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";

import { signalsPipeline, publishedOn, carries, SIGNALS_KEY } from "../../src/pipelines/signals.mjs";
import { plain } from "../../src/pipelines/people.mjs";
import { setup, fakeLlm, fakeFetch, finished, reply } from "./llm-fakes.mjs";

let env;
afterEach(() => { env?.close(); env = null; });

const profile = { target_titles: ["Line Planner"], locations: ["Omaha, NE"] };
const SAYS = "Acme Foods will open a second plant in Lincoln next spring and add 120 jobs";
const find = (company, url, more = {}) => ({ company, kind: "opening", place: "Lincoln, NE", role: "Line Planner", quote: SAYS, why: "New lines need planning.", who: "", who_title: "", url, posting: "", ...more });
const page = (body, date = "2026-10-01") => reply(200, `<html><head><title>Business news</title>${date ? `<meta property="article:published_time" content="${date}T08:00:00Z">` : ""}</head><body>${body}</body></html>`);

async function look({ finds, pages = {}, before = {}, options = {}, who = profile }) {
  const llm = fakeLlm({ discover: [{ finds, looked: ["trade press"] }] }), fetch = fakeFetch(url => pages[url]);
  env = setup({ llm, fetch });
  for (const [k, v] of Object.entries({ profile: who, ...before })) env.store.setSetting(k, v);
  const task = await finished(env.run("signals", signalsPipeline, { options }));
  const items = env.store.getSetting(SIGNALS_KEY, null)?.items || {};
  return { task, llm, fetch, items, kept: Object.values(items).filter(x => x.company && x.at === "2026-12-08T10:00:00.000Z") };
}

describe("only news a page carries", () => {
  test("a confirmed find is kept with its date; an invented quote, a missing page and another company's news are dropped", async () => {
    const { task, kept, items } = await look({
      finds: [find("Acme Foods, Inc.", "https://n.example.com/a"), find("Globex", "https://n.example.com/b", { quote: "Globex will hire four hundred people in Lincoln soon" }), find("Initech", "https://n.example.com/gone"), find("Hooli", "https://n.example.com/a")],
      pages: { "https://n.example.com/a": page(`<p>“${SAYS},” the mayor said.</p>`), "https://n.example.com/b": page("<p>Globex sponsors a race in Lincoln.</p>") }
    });
    assert.equal(task.state, "done", task.error);
    assert.deepEqual(kept.map(x => [x.company, x.date, x.place, x.state]), [["Acme Foods, Inc.", "2026-10-01", "Lincoln, NE", "new"]]);
    assert.deepEqual([items._last.found, items._last.dropped, items._last.looked], [1, 3, ["trade press"]]);
    assert.deepEqual(task.result, { found: 1, dropped: 3 });
  });

  test("old and undated news is dropped, however new the page looks", async () => {
    const { kept } = await look({
      finds: ["old", "undated", "changed"].map((n, i) => find(["Acme Foods", "Globex", "Initech"][i], `https://n.example.com/${n}`, { quote: "will open a second plant in Lincoln next spring" })),
      pages: {
        "https://n.example.com/old": page(`<p>${SAYS}</p>`, "2024-10-01"),
        "https://n.example.com/undated": page(`<p>Tuesday, December 8, 2026</p><p>Globex will open a second plant in Lincoln next spring.</p>`, ""),
        "https://n.example.com/changed": reply(200, `<meta property="article:modified_time" content="2026-12-01"><p>Initech will open a second plant in Lincoln next spring.</p>`)
      }
    });
    assert.deepEqual(kept, []);
  });

  test("a place, a person or a posting that does not check out is left empty, and the rest stays", async () => {
    const pages = { "https://n.example.com/a": page(`<p>${SAYS}, said Dana Reyes, plant manager at Acme Foods.</p>`), "https://acmefoods.example.com/jobs/1": page("<p>Line Planner</p>") };
    const one = async more => { const r = await look({ finds: [find("Acme Foods", "https://n.example.com/a", more)], pages }); env.close(); return r.kept[0]; };
    const good = await one({ who: "Dana Reyes", who_title: "Plant Manager", posting: "https://acmefoods.example.com/jobs/1" });
    assert.deepEqual([good.who, good.whoTitle, good.posting], ["Dana Reyes", "Plant Manager", "https://acmefoods.example.com/jobs/1"]);
    const bad = await one({ place: "Fresno, CA", who: "Nobody Atall", who_title: "Chief", posting: "https://acmefoods.example.com/jobs/2" });
    assert.deepEqual([bad.place, bad.who, bad.whoTitle, bad.posting], ["", "", "", ""]);
    env = null;
  });

  test("the date comes from what the page calls published, or from its address", () => {
    assert.equal(publishedOn(`{"dateModified":"2026-12-01","datePublished":"2025-03-04T01:00"}`, "https://x.example.com/"), "2025-03-04");
    assert.equal(publishedOn(`<meta content="2026-02-03T00:00Z" property="article:published_time">`, "https://x.example.com/"), "2026-02-03");
    assert.equal(publishedOn("<p>x</p>", "https://x.example.com/2026/07/09/plant"), "2026-07-09");
    assert.equal(publishedOn(`"datePublished":"2026-07-25"`, "https://x.example.com/2026/07/09/plant"), "2026-07-09", "a story dated anew");
    assert.equal(publishedOn(`<time class="t" datetime="2026-05-06">May 6</time>`, "https://x.example.com/"), "2026-05-06");
    assert.equal(publishedOn(`<meta property="article:modified_time" content="2026-12-01">`, "https://x.example.com/9"), "");
  });

  test("the company must stand near the quote, and shrinking is not growth", () => {
    const has = (text, quote, company = "Acme Foods", title = "") => carries(plain(text), plain(title), quote, company);
    assert.ok(has(`${SAYS}.`, "will open a second plant in Lincoln"));
    assert.ok(!has(`Acme Foods grew. ${"Other news. ".repeat(120)} They will open a second plant in Lincoln.`, "will open a second plant in Lincoln"));
    assert.ok(has("They will open a second plant in Lincoln.", "will open a second plant in Lincoln", "Acme Foods", "Acme Foods grows"));
    assert.ok(!has("Acme Foods opens a plant", "opens a plant"), "too few words to mean anything");
    assert.ok(!has("Acme Foods will shut down its plant and move 100 jobs", "will shut down its plant and move 100 jobs"));
  });
});

test("LinkedIn and this computer are never opened, and one already found is not found again", async () => {
  const { fetch, kept, items, llm } = await look({
    finds: [find("Acme Foods", "https://www.linkedin.com/posts/1"), find("Initech", "http://127.0.0.1:8787/api/settings"), find("GLOBEX Corp", "https://n.example.com/a")],
    before: { [SIGNALS_KEY]: { items: { globex: { id: "globex", company: "Globex", state: "dismissed", at: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z" } } } }
  });
  assert.deepEqual([fetch.calls, kept], [[], []]);
  assert.equal(items.globex.state, "dismissed");
  assert.match(llm.calls[0].prompt, /ALREADY FOUND[^\n]*Globex/);
});

test("without a job title in the profile it says what to do, and asks no model", async () => {
  const { task, llm } = await look({ finds: [], who: {} });
  assert.match(task.error, /Add a job title in your Profile/);
  assert.equal(llm.calls.length, 0);
});

describe("a pasted post", () => {
  const post = "Kim Vale: my team at Acme Foods in Omaha is growing! We will be hiring two line planners in January. Not posted yet, so message me.";
  const said = { company: "Acme Foods", kind: "post", place: "Omaha, NE", role: "Line Planner", quote: "We will be hiring two line planners in January", why: "It is your kind of work.", who: "Kim Vale", who_title: "Director", posting: "" };

  test("is read without a web search, and only what it says is kept", async () => {
    const { task, kept, llm, fetch } = await look({ finds: [said], options: { pasted: { text: post, url: "https://www.linkedin.com/posts/1" } } });
    assert.equal(task.state, "done", task.error);
    assert.deepEqual([kept[0].who, kept[0].whoTitle, kept[0].place, kept[0].url, kept[0].pasted], ["Kim Vale", "", "Omaha, NE", "https://www.linkedin.com/posts/1", true]);
    assert.ok(!llm.calls[0].webSearch);
    assert.deepEqual(fetch.calls, []);
    assert.doesNotMatch(JSON.stringify(task.toJSON(true)) + env.logged.join("\n"), /Kim|Vale|Acme/, "the post is not left in the task or the log");
  });

  test("that names no company, or is quoted wrongly, is refused in words", async () => {
    const no = async f => { const { task } = await look({ finds: f, options: { pasted: { text: post } } }); env.close(); env = null; return task.error; };
    assert.match(await no([]), /Nothing in that text/);
    assert.match(await no([{ ...said, company: "Globex" }]), /doesn't name the company/);
    assert.match(await no([{ ...said, quote: "We are hiring ninety people right now" }]), /couldn't match/);
  });

  test("as a link: an article is opened, LinkedIn is not", async () => {
    const pages = { "https://n.example.com/a": page(`<p>${post}</p>`) };
    const { kept } = await look({ finds: [said], pages, options: { pasted: { url: "https://n.example.com/a" } } });
    assert.equal(kept[0].date, "2026-10-01");
    env.close();
    const { task, fetch } = await look({ finds: [said], options: { pasted: { url: "https://linkedin.com/posts/1" } } });
    assert.match(task.error, /never opens LinkedIn/);
    assert.deepEqual(fetch.calls, []);
  });
});
