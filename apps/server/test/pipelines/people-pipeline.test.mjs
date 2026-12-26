// pipelines/people.mjs: "Find a way in". The model's answer is a script here;
// what is under test is that nobody is offered whom a page does not show.
//
// Run: node --test "apps/server/test/pipelines/people-*.test.mjs"
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";

import { peoplePipeline, checkPage, isOwnSite, SUGGESTIONS_KEY } from "../../src/pipelines/people.mjs";
import { setup, fakeLlm, fakeFetch, finished, reply } from "./llm-fakes.mjs";

let env;
afterEach(() => { env?.close(); env = null; });

const job = { id: "r1", company: "Acme Foods, Inc.", role: "Operations Analyst", loc: "Omaha, NE" };
const who = (name, url, more = {}) => ({ name, title: "", kind: "team", why: "Does this work.", email: "", url, ...more });
const page = body => reply(200, `<html><head><title>News</title></head><body>${body}</body></html>`);

async function look({ people, pages = {}, before = {} }) {
  const llm = fakeLlm({ discover: [{ people, looked: ["the company's site"] }] });
  const fetch = fakeFetch(url => pages[url]);
  env = setup({ llm, fetch });
  for (const [k, v] of Object.entries(before)) env.store.setSetting(k, v);
  const task = await finished(env.run("people", peoplePipeline, { job, options: { job } }));
  return { task, llm, fetch, kept: env.store.getSetting(SUGGESTIONS_KEY, null)?.items?.r1 };
}

describe("only people a page shows at the company", () => {
  test("a confirmed person is kept with the page's own words; an invented one is dropped", async () => {
    const { task, kept } = await look({
      people: [who("Dana Reyes", "https://news.example.com/a", { title: "Plant Manager", email: "dana@acmefoods.example" }), who("Nobody Atall", "https://news.example.com/a"), who("Lee Park", "https://news.example.com/missing")],
      pages: { "https://news.example.com/a": page(`<meta property="article:published_time" content="2026-05-04T10:00:00Z"><p>Dana Reyes, plant manager at Acme Foods, opened the new line.</p>`) }
    });
    assert.equal(task.state, "done", task.error);
    assert.deepEqual(kept.people.map(p => p.name), ["Dana Reyes"]);
    const [p] = kept.people;
    assert.match(p.seen, /Dana Reyes, plant manager at Acme Foods/);
    assert.equal(p.title, "Plant Manager");
    assert.equal(p.date, "2026-05-04");
    assert.equal(p.email, "", "an address the page does not show is not passed on");
    assert.equal(kept.dropped, 2);
    assert.deepEqual(task.result, { found: 1, dropped: 2 });
  });

  test("an old page comes last, and one from ten years ago does not count", async () => {
    const on = date => page(`<p>${date}. Dana Reyes, Lee Park and Kim Vale of Acme Foods.</p>`);
    const { kept } = await look({
      people: [who("Dana Reyes", "https://n.example.com/old"), who("Lee Park", "https://n.example.com/ancient"), who("Kim Vale", "https://n.example.com/new")],
      pages: { "https://n.example.com/old": on("Oct 12, 2020"), "https://n.example.com/ancient": on("4 March 2011"), "https://n.example.com/new": on("May 4, 2026") }
    });
    assert.deepEqual(kept.people.map(p => [p.name, p.date]), [["Kim Vale", "2026-05-04"], ["Dana Reyes", "2020-10-12"]]);
    assert.equal(kept.dropped, 1);
  });

  test("the mention that says most is the one shown, without the page's code", () => {
    const html = `<h1>Dana Reyes</h1>${"<p>Filler words here.</p>".repeat(20)}<a title="a > b" role="button">Share</a><p>Dana Reyes, plant manager at Acme Foods, spoke.</p>`;
    const { seen } = checkPage(html, { name: "Dana Reyes", title: "Plant manager", url: "https://www.acmefoods.com/" }, job.company);
    assert.match(seen, /Dana Reyes, plant manager at Acme Foods/);
    assert.doesNotMatch(seen, /role=|">/);
  });

  test("a title the page does not give is left out", () => {
    const html = "<p>Dana Reyes of Acme Foods spoke.</p>";
    assert.equal(checkPage(html, { name: "Dana Reyes", title: "Vice President", url: "https://x.example.com/" }, job.company).title, "");
  });

  test("name and company far apart are not a match, except on the company's own site", () => {
    const html = `<p>Dana Reyes, Globex.</p>${"<p>Other news of the day.</p>".repeat(60)}<p>Acme Foods grew.</p>`;
    assert.equal(checkPage(html, { name: "Dana Reyes", url: "https://news.example.com/" }, job.company), null);
    assert.equal(checkPage(html, { name: "Dana Reyes", url: "https://www.acmefoods.com/team" }, job.company).own, true);
  });

  test("someone who left, or part of a longer name, is not a match", () => {
    const is = (text, name = "Dana Reyes") => !!checkPage(`<p>${text}</p>`, { name, url: "https://news.example.com/" }, job.company);
    assert.equal(is("Dana Reyes, a former Acme Foods manager, joined Globex."), false);
    assert.equal(is("Dana Reyes left Acme Foods in May."), false);
    assert.equal(is("In memory of Dana Reyes of Acme Foods."), false);
    assert.equal(is("Jordana Reyes of Acme Foods"), false);
    assert.equal(is("Dana Reyeson of Acme Foods"), false);
    assert.equal(is("Dana, Acme Foods", "Dana"), false, "a first name alone could be anyone");
    assert.equal(is("Dana Reyes of Acme Foodstuffs"), false);
  });

  test("the forms a name is written in", () => {
    const is = (text, name) => !!checkPage(`<p>${text}</p>`, { name, url: "https://news.example.com/" }, job.company);
    assert.ok(is("Dana M. Reyes, Acme Foods", "Dana Reyes"));
    assert.ok(is("DANA REYES (Acme Foods)", "Dr. Dana Reyes, PhD"));
    assert.ok(is("Dana Johnson-Reyes, DNP, of Acme Foods", "Dana Johnson-Reyes, DNP, RN, NE-BC"));
    assert.ok(is("Dana Johnson Reyes of Acme Foods", "Dana Johnson-Reyes"));
    assert.ok(is("Zoë Núñez, Acme Foods", "Zoe Nunez"));
    assert.ok(is("Zoe Nunez, Acme Foods", "Zoë Núñez"));
    assert.ok(checkPage(`<script>{"name":"Dana Reyes","org":"Acme Foods"}</script>`, { name: "Dana Reyes", url: "https://news.example.com/" }, job.company), "kept as data for a script");
  });

  test("whose site it is comes from the address, not from the page", () => {
    for (const [url, own] of [["https://careers.acmefoods.com/x", true], ["https://acme-foods.co.uk/", true], ["https://acmefoods.example.com/", false], ["https://acme.com/", false], ["nonsense", false]]) assert.equal(isOwnSite(url, "Acme Foods, Inc."), own, url);
  });
});

describe("what is never opened or repeated", () => {
  test("LinkedIn is not asked, also not after a redirect, nor is this computer", async () => {
    const { fetch, kept } = await look({
      people: [who("Dana Reyes", "https://www.linkedin.com/in/dana"), who("Lee Park", "https://go.example.com/lee"), who("Kim Vale", "http://127.0.0.1:8787/api/settings")],
      pages: { "https://go.example.com/lee": { ...reply(302, ""), headers: new Headers({ location: "https://linkedin.com/in/lee" }) } }
    });
    assert.deepEqual(fetch.calls, ["https://go.example.com/lee"]);
    assert.deepEqual(kept.people, []);
  });

  test("someone already saved or turned down is not offered, and the model is not told who", async () => {
    const pages = { "https://n.example.com/": page("<p>Dana Reyes and Lee Park and Kim Vale of Acme Foods.</p>") };
    const { kept, llm } = await look({
      pages, people: ["Dana Reyes", "Lee Park", "Kim Vale"].map(n => who(n, "https://n.example.com/")),
      before: { people: { items: { p1: { id: "p1", name: "Dana Reyes", company: "ACME Foods" } } }, suggestions: { items: { r1: { id: "r1", refused: ["Lee Park"], updatedAt: "2026-01-01T00:00:00.000Z" }, r2: { id: "r2" } } } }
    });
    assert.deepEqual(kept.people.map(p => p.name), ["Kim Vale"]);
    assert.deepEqual(kept.refused, ["Lee Park"]);
    assert.ok(env.store.getSetting(SUGGESTIONS_KEY).items.r2, "other roles are untouched");
    assert.doesNotMatch(llm.calls[0].prompt, /Dana|Lee Park/);
  });

  test("no name is written to the task or the log", async () => {
    const { task } = await look({ people: [who("Dana Reyes", "https://n.example.com/")], pages: { "https://n.example.com/": page("<p>Dana Reyes, Acme Foods</p>") } });
    assert.doesNotMatch(JSON.stringify(task.toJSON(true)) + env.logged.join("\n"), /Dana|Reyes/);
  });
});

test("finding nobody is an answer, and a role with no company is refused in words", async () => {
  const { task, kept } = await look({ people: [] });
  assert.equal(task.state, "done");
  assert.deepEqual([kept.people, kept.looked], [[], ["the company's site"]]);
  const bad = await finished(env.run("people", peoplePipeline, { job: { id: "r9", company: "" }, options: { job: { id: "r9", company: "—" } } }));
  assert.match(bad.error, /no company name yet/);
});
