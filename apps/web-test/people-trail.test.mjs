// The Trail as drawn (js/peopleui.js) and the map's star (js/map.js).
// Run: node --test "apps/web-test/people-*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.document = { getElementById: () => null, addEventListener() {}, hidden: false };
const { trailInner, knowsSomeone } = await import("../web/js/peopleui.js");
const { normalizePerson } = await import("../web/js/people.js");
const { mapHTML } = await import("../web/js/map.js");

const TODAY = "2026-03-20";
const job = { id: "r1", company: "Acme", role: "Planner", contacts: "", loc: "Omaha, NE", status: "Saved", addedDate: "2026-01-01" };
const who = (name, more = {}) => normalizePerson({ id: name, name, company: "Acme", warmth: "met", ...more });
const stops = html => (html.match(/class="tr-stop[" ]/g) || []).length;

test("nobody known: a gap to fill, a way to fill it, and no message buttons", () => {
  const html = trailInner(job, [], TODAY);
  assert.match(html, /Nobody yet/);
  assert.match(html, /You don&#39;t know anyone at Acme yet/);
  assert.match(html, /data-pa="add" data-job="r1"/);
  assert.doesNotMatch(html, /data-pa="log"/);
});

test("the road stays the same size with many people, and says how many are not drawn", () => {
  const html = trailInner(job, Array.from({ length: 40 }, (_, i) => who(`P${i}`)), TODAY);
  assert.equal(stops(html), 3);
  assert.match(html, />37 more</);
});

test("an introduction leaves a gap before the role; knowing someone there does not", () => {
  assert.match(trailInner(job, [who("Dana", { company: "Globex", canIntroduce: ["Acme"] })], TODAY), /class="gap"/);
  assert.doesNotMatch(trailInner(job, [who("Dana")], TODAY), /class="gap"/);
});

test("what people typed is shown as text, never as markup", () => {
  const bad = `<img src=x onerror="1">`;
  const html = trailInner({ ...job, company: bad, role: bad, contacts: bad }, [who("x", { name: bad, title: bad, company: bad })], TODAY);
  assert.doesNotMatch(html, /<img/);
});

test("the old contacts note is kept, and offered as a person until one was made from it", () => {
  const j = { ...job, contacts: "Kim in HR" };
  assert.match(trailInner(j, [], TODAY), /Kim in HR[\s\S]*Make this a person/);
  const after = trailInner(j, [who("Kim", { roles: ["r1"], notes: "Kim in HR" })], TODAY);
  assert.match(after, /Kim in HR/);
  assert.doesNotMatch(after, /Make this a person/);
});

test("the map's star is for someone you have met at that company", () => {
  assert.equal(knowsSomeone(job, [who("a")]), true);
  assert.equal(knowsSomeone(job, [who("a", { warmth: "stranger" })]), false);
  assert.equal(knowsSomeone({ ...job, company: "—" }, [who("a", { company: "" })]), false);
  const draw = known => mapHTML({ list: [job], read: () => ({ spots: [{ name: "Omaha, NE", x: 400, y: 250 }], remote: false }), width: 975, pick: "", score: () => 80, known, today: TODAY });
  assert.match(draw(() => true), /★[\s\S]*You know someone at a company here/);
  assert.doesNotMatch(draw(() => false), /★/);
});
