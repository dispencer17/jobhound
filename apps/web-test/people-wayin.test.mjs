// "Find a way in" on the page (js/wayin.js) and the row its finds wait in (js/kv.js).
// Run: node --test "apps/web-test/people-*.test.mjs"
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

const store = new Map();
globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) };
const heard = {};
globalThis.document = { getElementById: () => null, querySelectorAll: () => [], addEventListener: (type, fn) => { (heard[type] ||= []).push(fn); }, hidden: false };
const kv = await import("../web/js/kv.js");
const st = await import("../web/js/state.js");
const { wayInHTML, findButton, initWayIn } = await import("../web/js/wayin.js");
st.loadState();
initWayIn();

const NOW = new Date().toISOString();
const dana = { id: "s1", name: "Dana Reyes", title: "Plant Manager", kind: "manager", why: "Leads the line.", email: "", url: "https://news.example.com/a", own: false, date: "2026-05-04", seen: "Dana Reyes, plant manager at Acme" };
const lee = { ...dana, id: "s2", name: "Lee Park", own: true };
const arrive = (row, id = "r1") => kv.applyRemoteKv({ key: "suggestions", payload: { items: { ...kv.kvGet("suggestions").items, [id]: { id, at: NOW, people: [], dropped: 0, looked: [], refused: [], updatedAt: new Date(Date.now() + ++n).toISOString(), ...row } } }, updated_at: NOW });
const press = dataset => { for (const fn of heard.click) fn({ target: { closest: () => ({ dataset }) } }); };
let n = 0;
const job = { id: "r1", company: "Acme", role: "Planner", loc: "Omaha, NE" };
st.addJob(job);
beforeEach(() => kv.removeAllPeople());

test("before a look there is only the button, and none for a role with no company", () => {
  assert.equal(wayInHTML({ ...job, id: "zz" }), "");
  assert.match(findButton({ ...job, id: "zz" }), />Find a way in</);
  assert.equal(findButton({ ...job, id: "zz", company: "—" }), "");
});

test("each person comes with where they were found, and nothing says they surely still work there", () => {
  arrive({ people: [{ ...dana, date: "" }, lee, { ...dana, id: "s3", date: "2001-05-04" }], dropped: 2 });
  const html = wayInHTML(job);
  assert.match(html, /Named with Acme, undated ↗<\/a>\. Check they still work there/);
  assert.match(html, /On Acme&#39;s own site/);
  assert.match(html, /May 4, 2001 ↗<\/a>\. <b class="wi-old">That was \d+ years ago/);
  assert.match(html, /2 more were left out/);
  assert.match(findButton(job), />Look again</);
});

test("text from a web page is shown as text, and only a web address becomes a link", () => {
  const bad = `<img src=x onerror="1">`;
  arrive({ people: [{ ...dana, name: bad, title: bad, why: bad, seen: bad, date: bad, url: "javascript:alert(1)" }], looked: [bad] });
  const html = wayInHTML({ ...job, company: bad });
  assert.doesNotMatch(html, /<img|javascript:/);
});

test("Keep makes a person linked to the role; Not for me is remembered; both leave the list", () => {
  arrive({ people: [dana, lee] });
  press({ wi: "keep", job: "r1", who: "s1" });
  const [p] = kv.allPeople();
  assert.deepEqual([p.name, p.title, p.company, p.warmth, p.roles, p.links[0].url], ["Dana Reyes", "Plant Manager", "Acme", "stranger", ["r1"], "https://news.example.com/a"]);
  assert.match(p.notes, /Leads the line/);
  press({ wi: "refuse", job: "r1", who: "s2" });
  assert.equal(kv.allPeople().length, 1);
  assert.deepEqual(kv.kvGet("suggestions").items.r1.refused, ["Lee Park"]);
  assert.equal(wayInHTML(job), "", "everyone dealt with: nothing left to say");
});

test("finding nobody says where it looked", () => {
  arrive({ people: [], looked: ["the company's site", "conference programs"], dropped: 1 });
  assert.match(wayInHTML(job), /couldn't confirm anyone at Acme[\s\S]*1 more was left out[\s\S]*the company&#39;s site; conference programs/);
});

test("finds are dropped after 30 days, by either side of the sync", () => {
  arrive({ people: [dana], at: new Date(Date.now() - 31 * 86400000).toISOString() }, "old");
  assert.equal(kv.suggestionsFor("old"), null);
  assert.ok(!kv.kvGet("suggestions").items.old);
});
