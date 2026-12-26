// People: the rules (js/people.js), their settings row (js/kv.js), and what
// happens to them on export, import and when two copies of a role become one.
// Run: node --test "apps/web-test/people-*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";

const store = new Map();
globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
globalThis.document = { getElementById: () => null, addEventListener: () => {}, hidden: false };

const { companyKey, mergePeople, normalizePerson, turnOf, turnLine, routesTo, nextStep } = await import("../web/js/people.js");
const kv = await import("../web/js/kv.js");
const st = await import("../web/js/state.js");
const server = await import("../server/src/pipelines/enrich.mjs");
st.loadState();

const TODAY = "2026-03-20";
const at = day => new Date(`${day}T12:00:00`).toISOString();
const e = (id, day, dir) => ({ id, at: at(day), dir, via: "", text: "" });
const who = (id, more = {}) => normalizePerson({ id, name: id, company: "Acme", warmth: "met", ...more });
const job = { id: "r1", company: "Acme, Inc.", role: "Planner" };

test("a company is matched exactly as the server matches employers", () => {
  for (const n of ["Acme, Inc.", "ACME", "The Acme Co., Ltd.", "Acme Foods", "Café & Sons LLC", "Co", "The", "—", "", null, undefined, 7, "  a \n b  ", "x".repeat(300)]) {
    assert.equal(companyKey(n), server.companyKey(n), String(n));
  }
});

test("two devices logging on one person keep both entries, whichever way round they are merged", () => {
  const base = { id: "p", name: "Dana", log: [e("1", "2026-03-01", "out")], updatedAt: "2026-03-01" };
  const a = { p: { ...base, log: [...base.log, e("2", "2026-03-02", "in")], updatedAt: "2026-03-02" } };
  const b = { p: { ...base, title: "Lead", log: [...base.log, e("3", "2026-03-03", "met")], updatedAt: "2026-03-03" } };
  const ab = mergePeople(a, b);
  assert.deepEqual(ab.p.log.map(x => x.id), ["1", "2", "3"]);
  assert.equal(ab.p.title, "Lead", "other fields come from the newer copy");
  assert.equal(JSON.stringify(ab), JSON.stringify(mergePeople(b, a)));
  assert.equal(JSON.stringify(mergePeople(ab, a)), JSON.stringify(ab), "merging again changes nothing");
});

test("a removed log entry and a deleted person stay gone after a later edit elsewhere", () => {
  const live = { id: "p", name: "Dana", notes: "private", log: [e("1", "2026-03-01", "out")], updatedAt: "2026-03-09" };
  const cut = { ...live, log: [{ id: "1", gone: true }], updatedAt: "2026-03-02" };
  assert.deepEqual(mergePeople({ p: live }, { p: cut }).p.log, [{ id: "1", gone: true }]);
  const dead = { id: "p", deleted: true, updatedAt: "2026-03-02" };
  assert.deepEqual(mergePeople({ p: dead }, { p: live }), { p: { id: "p", deleted: true, updatedAt: "2026-03-09" } }, "nothing about them is left");
  assert.deepEqual(mergePeople({ p: live }, { p: dead }), mergePeople({ p: dead }, { p: live }));
});

test("a record with odd or missing fields is still safe to show", () => {
  const p = normalizePerson({ id: "p", name: 7, links: [{ url: "javascript:alert(1)" }, { url: "https://example.test/x" }, null], log: [null, { id: "1" }, { id: "2", gone: true }, e("3", "2026-03-01", "in")], warmth: "toString", roles: "r1", canIntroduce: [1, "Globex"], next: { date: "soon", what: "x" } });
  assert.deepEqual([p.name, p.warmth, p.roles, p.canIntroduce, p.next], ["", "stranger", [], ["Globex"], null]);
  assert.deepEqual(p.links.map(l => l.url), ["https://example.test/x"]);
  assert.deepEqual(p.log.map(x => x.id), ["3"]);
});

test("whose turn it is follows the newest entry", () => {
  const t = (...log) => turnOf(who("Dana", { log }), TODAY).state;
  assert.equal(t(), "none");
  assert.equal(t(e("1", "2026-03-01", "out"), e("2", "2026-03-20", "in")), "yours");
  assert.equal(t(e("1", "2026-03-14", "out")), "waiting", "day 6");
  assert.equal(t(e("1", "2026-03-13", "out")), "quiet", "day 7");
  assert.equal(t(e("1", "2026-03-01", "out"), e("2", "2026-03-08", "out")), "stop", "never suggests a third message");
  assert.equal(t(e("1", "2026-03-01", "out"), e("2", "2026-03-19", "out")), "waiting", "the second still has its week");
  assert.equal(t(e("1", "2026-02-01", "out"), e("2", "2026-02-08", "in"), e("3", "2026-03-10", "out")), "quiet", "an answer starts the count again");
  assert.equal(t(e("1", "2026-03-18", "met")), "thank");
  assert.equal(t(e("1", "2026-03-10", "met")), "talked");
  assert.match(turnLine(who("Dana", { log: [e("1", "2026-03-12", "out")] }), TODAY), /No answer in 8 days\. One follow-up is normal/);
});

test("routes: best known first, one who never answers last, unrelated people not at all", () => {
  const people = [
    who("stranger", { warmth: "stranger" }), who("met"), who("well", { warmth: "well" }),
    who("intro", { company: "Globex", canIntroduce: ["ACME"], warmth: "well" }),
    who("recruiter", { company: "Hiring Partners", roles: ["r1"], warmth: "stranger" }),
    who("silent", { warmth: "well", log: [e("1", "2026-02-01", "out"), e("2", "2026-02-10", "out")] }),
    who("other", { company: "Acme Foods" }), who("nowhere", { company: "" })
  ];
  const r = routesTo(job, people, TODAY);
  assert.deepEqual(r.map(x => x.person.id), ["well", "intro", "met", "recruiter", "stranger", "silent"]);
  assert.deepEqual(r.map(x => x.kind), ["here", "intro", "here", "linked", "here", "here"]);
  assert.equal(routesTo(job, [who("both", { company: "Globex", canIntroduce: ["Acme"], roles: ["r1"] })], TODAY)[0].kind, "intro", "an introduction says more than a plain link");
  assert.deepEqual(routesTo({ id: "x", company: "—" }, [who("nowhere", { company: "" }), who("dash", { company: "—" })], TODAY), [], "no company matches no company");
});

test("the next step says who and what, and never pushes a third message", () => {
  const step = (more, kind = "here") => nextStep({ person: who("Dana", more), kind }, job, TODAY);
  assert.equal(step({ warmth: "well" }), "Ask Dana about the role and the team.");
  assert.equal(step({ company: "Globex" }, "intro"), "Ask Dana to introduce you at Acme, Inc.");
  assert.equal(step({ log: [e("1", "2026-03-19", "in")] }), "Dana replied yesterday. Your turn.");
  assert.match(step({ log: [e("1", "2026-03-18", "out")] }), /You wrote to Dana 2 days ago\. Give it a week/);
  assert.match(step({ log: [e("1", "2026-02-01", "out"), e("2", "2026-02-10", "out")] }), /hasn't answered 2 messages\. Try someone else/);
});

test("people are saved, logged, linked, and deleted down to the id", () => {
  const p = kv.putPerson(null, { name: "Dana Reyes", company: "Acme", warmth: "stranger", notes: "met at the fair" });
  kv.logPerson(p.id, { dir: "met", text: "coffee" });
  assert.equal(kv.getPerson(p.id).warmth, "met", "someone you talked with is no longer a stranger");
  kv.unlogPerson(p.id, kv.getPerson(p.id).log[0].id);
  assert.equal(kv.getPerson(p.id).log.length, 0);
  kv.removePerson(p.id);
  assert.equal(kv.getPerson(p.id), null);
  assert.deepEqual(Object.keys(kv.kvGet("people").items[p.id]).sort(), ["deleted", "id", "updatedAt"]);
  assert.equal(kv.logPerson(p.id, { dir: "in" }), null, "logging on a person deleted elsewhere does not bring them back");
  assert.equal(kv.putPerson(p.id, { name: "Dana" }), null);
  assert.equal(kv.allPeople().length, 0);
});

test("a link to a duplicate role moves to the role that is kept", () => {
  const keep = st.addJob({ company: "Acme", role: "Planner", link: "https://example.test/1", source: "agent" });
  const dup = st.addJob({ company: "Acme", role: "Planner", link: "https://example.test/1" });
  const p = kv.putPerson(null, { name: "Kim", roles: [dup.id] });
  assert.equal(st.dedupeJobs(), 1);
  assert.deepEqual(kv.getPerson(p.id).roles, [keep.id]);
});

test("export then import gives the same people; a deleted one comes back under a new id", () => {
  kv.kvSet("people", { items: {} });
  const a = kv.putPerson(null, { name: "Ana", company: "Acme" }), b = kv.putPerson(null, { name: "Bo", company: "Globex" });
  kv.logPerson(a.id, { dir: "out" });
  const file = JSON.parse(st.exportBlob());
  assert.equal(file.people.length, 2);
  const was = kv.getPerson(a.id);
  kv.logPerson(a.id, { dir: "in" });
  kv.removePerson(b.id);
  st.restoreOriginals();
  assert.equal(kv.allPeople().length, 1, "deleting all roles leaves people");
  st.applyImport(file); st.applyImport(file);
  const names = kv.allPeople().map(p => p.name).sort();
  assert.deepEqual(names, ["Ana", "Bo"], "importing twice adds nobody twice");
  assert.equal(kv.getPerson(b.id), null);
  assert.equal(kv.getPerson(a.id).log.length, was.log.length + 1, "an entry made since the export is kept");
  assert.doesNotThrow(() => st.applyImport({ jobs: [], people: [null, 7, {}, { name: "" }] }));
  assert.equal(kv.allPeople().length, 2);
});
