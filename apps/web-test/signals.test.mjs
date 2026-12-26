// "Hiring soon" on the page (js/signals.js), the row its finds wait in
// (js/kv.js) and their marks on the map (js/map.js).
// Run: node --test "apps/web-test/signals.test.mjs"
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

const store = new Map();
globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) };
globalThis.document = { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null, addEventListener() {}, hidden: false };
const kv = await import("../web/js/kv.js");
const st = await import("../web/js/state.js");
const { signalCard, waitingSignals, followUp } = await import("../web/js/signals.js");
const { mapHTML } = await import("../web/js/map.js");
const { placeReader } = await import("../web/js/places.js");
const { PLACES } = await import("../web/js/us-places.js");
st.loadState();

const DAY = 86400000, ago = d => new Date(Date.now() - d * DAY).toISOString();
const acme = { id: "acme", company: "Acme Foods", kind: "opening", place: "Omaha, NE", role: "Line Planner", quote: "Acme Foods will open a second plant next spring", why: "New lines need planning.", who: "Dana Reyes", whoTitle: "Plant Manager", url: "https://news.example.com/a", posting: "", date: "2026-10-01", state: "new" };
const arrive = (...rows) => kv.applyRemoteKv({ key: "signals", payload: { items: Object.fromEntries(rows.map(r => [r.id, { at: ago(1), updatedAt: ago(1), ...r }])) }, updated_at: ago(0) });
beforeEach(() => kv.kvSet("signals", { items: {} }));

test("a find says what is reported, where and when, and claims no more than that", () => {
  const html = signalCard(acme);
  for (const words of [/Acme Foods/, /Opening a new site/, /Line Planner, Omaha, NE/, /“Acme Foods will open a second plant next spring”/, /Reported Oct 1, 2026/, /No posting seen\. Their careers page may have one\./, /Dana Reyes<\/b>, Plant Manager/, />Find a way in</]) assert.match(html, words);
  assert.match(signalCard({ ...acme, posting: "https://acme.example.com/1" }), /A posting they have open[\s\S]*>Add this role</);
  assert.match(signalCard({ ...acme, pasted: true, date: "", url: "" }), /From what you pasted<\/p>/);
});

test("text from a page is written as text, and only web links are links", () => {
  const bad = `"><img src=x onerror=alert(1)>`, html = signalCard({ ...acme, company: bad, place: bad, role: bad, quote: bad, why: bad, who: bad, whoTitle: bad, id: bad, url: "javascript:alert(1)", posting: "javascript:alert(1)" });
  assert.ok(!html.includes("<img") && !html.includes("javascript:"));
});

test("answered and expired finds no longer wait, and a no outlives a find", () => {
  arrive(acme, { ...acme, id: "globex", company: "Globex", date: "2026-11-01" }, { ...acme, id: "old", company: "Old", at: ago(61) }, { ...acme, id: "no", company: "No", state: "dismissed", at: ago(200) }, { id: "_last", found: 2, dropped: 1, looked: ["trade press"] });
  assert.deepEqual(waitingSignals().map(s => s.company), ["Globex", "Acme Foods"], "newest news first");
  assert.ok(kv.allSignals().some(s => s.id === "no"));
  assert.deepEqual([kv.lastLook().found, kv.lastLook().looked], [2, ["trade press"]]);
  kv.setSignal("acme", { state: "dismissed" });
  arrive({ ...acme, updatedAt: ago(1) });
  assert.deepEqual(waitingSignals().map(s => s.id), ["globex"], "an older copy from another device does not bring it back");
});

test("following one up makes a role that says there is no posting and never passes the article off as one", () => {
  arrive(acme);
  const job = followUp(waitingSignals()[0]);
  assert.deepEqual([job.company, job.role, job.loc, job.link, job.status], ["Acme Foods", "Line Planner (no posting yet)", "Omaha, NE", "", "Saved"]);
  assert.deepEqual(job.net.map(n => n.url), ["https://news.example.com/a"]);
  assert.match(job.notes, /Oct 1, 2026: “Acme Foods will open/);
  assert.equal(waitingSignals().length, 0);
});

test("one with a posting becomes that role, once, and is queued to be read", () => {
  const posting = "https://acme.example.com/jobs/1";
  arrive({ ...acme, posting });
  const job = followUp(waitingSignals()[0]);
  assert.deepEqual([job.role, job.link, kv.getLookup(job.id).url], ["Line Planner", posting, posting]);
  arrive({ ...acme, id: "again", posting });
  assert.equal(followUp(waitingSignals().find(s => s.id === "again")).id, job.id);
  kv.putLookup(job.id, { stage: "cancelled" });   // or its queue would keep asking for a Job Hound that is not there
});

test("on the map each stands where it is, beside the roles, and opens its own card", () => {
  const draw = (signals, more = {}) => mapHTML({ list: [{ id: "a", loc: "Omaha, NE", company: "Hooli", role: "Planner", addedDate: "2026-01-01" }], read: placeReader(PLACES), width: 975, score: () => null, today: "2026-01-10", signals, signalHTML: signalCard, ...more });
  const html = draw([acme, { ...acme, id: "two", company: "Globex" }, { ...acme, id: "nowhere", place: "" }]);
  const at = [...html.matchAll(/class="msig[^>]*data-spot="sig:(\w+)"[^>]*translate\(([^)]+)\)/g)].map(m => [m[1], m[2]]);
  assert.deepEqual(at.map(a => a[0]), ["acme", "two"]);
  assert.notEqual(at[0][1], at[1][1], "two in one town do not cover each other");
  assert.match(html, /May hire soon/);
  assert.match(draw([acme], { pick: "sig:acme" }), /<h3>Acme Foods<\/h3>/);
  assert.doesNotMatch(draw([], { pick: "sig:acme" }), /msig|May hire soon/, "one that is gone falls back to the usual panel");
});
