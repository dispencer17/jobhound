// kv.js: pushing the agent-feature settings rows to Job Hound (kvFlush) with
// its rules — strictly newer wins, a malformed row is refused with a 400.
// Run: node --test "apps/web-test/data-*.test.mjs"
import { test, mock } from "node:test";
import assert from "node:assert/strict";

const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => ls.set(k, String(v)),
  removeItem: k => ls.delete(k)
};
ls.set("jobdash_last_uid", "00000000-0000-0000-0000-000000000000");   // a key an older version left: ignored now
globalThis.document = { getElementById: () => null, addEventListener: () => {}, hidden: false };

const kv = await import("../web/js/kv.js");

// A sync client stand-in with Job Hound's settings rules. `hook` can change
// what is stored before a save is judged (another device saving meanwhile).
function fakeSb(rows = {}) {
  const sb = { rows: { ...rows }, calls: [], hook: null, refuse: new Set() };
  sb.from = () => ({
    select: () => ({ eq: (_c, key) => ({ maybeSingle: async () => {
      sb.calls.push({ op: "get", key });
      return { data: sb.rows[key] || null, error: null };
    } }) }),
    upsert: async row => {
      sb.calls.push({ op: "put", key: row.key, row });
      if (sb.hook) await sb.hook(row);
      if (sb.refuse.has(row.key)) return { data: null, error: { message: `The "${row.key}" setting is not valid.`, status: 400, needsPairing: false }, applied: false, row: null };
      const stored = sb.rows[row.key];
      if (stored && !(row.updated_at > stored.updated_at)) return { data: stored, error: null, applied: false, row: stored };
      sb.rows[row.key] = { key: row.key, payload: row.payload, updated_at: row.updated_at };
      return { data: sb.rows[row.key], error: null, applied: true, row: sb.rows[row.key] };
    }
  });
  return sb;
}
const pushOnly = (sb, key) => { sb.calls.length = 0; return kv.kvFlush(sb).then(() => sb.calls.filter(c => c.key === key)); };

test("the kv cache key has no account suffix", () => {
  kv.putApplication("k0", { stage: "queued" });
  assert.ok(ls.has("jobdash_kv_v1"));
  assert.ok(![...ls.keys()].some(k => k.startsWith("jobdash_kv_v1_")));
});

test("a mergeable row is saved with a stamp after the stored one, even when this clock is behind", async () => {
  const sb = fakeSb({ applications: { key: "applications", payload: { items: { other: { jobId: "other", updatedAt: "2099-01-01T00:00:00.000Z" } } }, updated_at: "2099-01-01T00:00:00.000Z" } });
  kv.putApplication("a1", { stage: "working" });
  await kv.kvFlush(sb);
  const saved = sb.rows.applications;
  assert.ok(saved.updated_at > "2099-01-01T00:00:00.000Z", saved.updated_at);
  assert.ok(saved.payload.items.a1 && saved.payload.items.other, "both devices' records are in it");
  assert.equal(kv.getApplication("other")?.jobId, "other", "and the other device's record is now here too");
});

test("another device saving between our read and our save is folded in, and we save once more", async () => {
  const sb = fakeSb({ applications: { key: "applications", payload: { items: {} }, updated_at: "2026-01-01T00:00:00.000Z" } });
  let raced = false;
  sb.hook = row => {
    if (raced || row.key !== "applications") return;
    raced = true;
    const far = "2099-12-31T23:59:59.000Z";
    sb.rows.applications = { key: "applications", payload: { items: { theirs: { jobId: "theirs", updatedAt: far } } }, updated_at: far };
  };
  kv.putApplication("mine", { stage: "queued" });
  const puts = (await pushOnly(sb, "applications")).filter(c => c.op === "put");
  assert.equal(puts.length, 2, "saved once more after the skip");
  assert.ok(sb.rows.applications.payload.items.mine && sb.rows.applications.payload.items.theirs);
  assert.ok(kv.getApplication("theirs"));
});

test("a whole-row setting Job Hound skips takes the stored (newer) row", async () => {
  const stored = { key: "applicant", payload: { name: "Saved elsewhere" }, updated_at: "2099-01-01T00:00:00.000Z" };
  const sb = fakeSb({ applicant: stored });
  kv.setApplicant({ name: "Older here" });
  await kv.kvFlush(sb);
  assert.deepEqual(kv.getApplicant(), { name: "Saved elsewhere" });
  assert.equal((await pushOnly(sb, "applicant")).length, 0, "nothing left to push");
});

test("a row Job Hound refuses with a 400 leaves the queue with a console line; the rows after it still go", async () => {
  const sb = fakeSb();
  sb.refuse.add("lookups");
  kv.putLookup("l1", { url: "https://example.test/x", stage: "queued" });
  kv.addFacts([{ topic: "Python", answer: "yes" }]);
  const warn = mock.method(console, "warn", () => {});
  try { await kv.kvFlush(sb); } finally { warn.mock.restore(); }
  assert.match(warn.mock.calls[0].arguments.join(" "), /"lookups" setting is not valid/);
  assert.ok(sb.rows.skill_facts, "the row after it was saved");
  sb.refuse.clear();
  assert.equal((await pushOnly(sb, "lookups")).length, 0, "no longer queued");
});

test("an edit made while a save is on its way stays queued and goes on the next push", async () => {
  const sb = fakeSb();
  let once = true;
  sb.hook = row => { if (once && row.key === "applications") { once = false; kv.putApplication("late", { stage: "queued" }); } };
  kv.putApplication("early", { stage: "queued" });
  await kv.kvFlush(sb);
  assert.ok(kv.getApplication("late"), "the edit is still here");
  assert.ok(!sb.rows.applications.payload.items.late);
  await kv.kvFlush(sb);
  assert.ok(sb.rows.applications.payload.items.late, "and went out next time");
});

test("the live feed's echo of a save, arriving before the save's own answer, does not leave the row queued", async () => {
  // Job Hound announces a write on the feed before it answers the request, so
  // applyRemoteKv() often sees our own row first. That is not an edit.
  const sb = fakeSb({ applications: { key: "applications", payload: { items: { other: { jobId: "other", updatedAt: "2026-01-01T00:00:00.000Z" } } }, updated_at: "2026-01-01T00:00:00.000Z" } });
  const upsert = sb.from().upsert;
  sb.from = (orig => () => ({ ...orig(), upsert: async row => {
    const res = await upsert(row);
    if (res.applied) kv.applyRemoteKv(res.row);           // the echo comes first
    return res;
  } }))(sb.from);
  kv.putApplication("echoed", { stage: "queued" });
  kv.setApplicant({ name: "Echo" });
  await kv.kvFlush(sb);
  assert.deepEqual(kv.KV_KEYS.filter(k => JSON.parse(ls.get("jobdash_kv_v1"))[k]?.dirty), [], "nothing left to push");
  assert.ok(kv.getApplication("echoed") && kv.getApplication("other"));
  assert.deepEqual(kv.getApplicant(), { name: "Echo" });
  assert.equal((await pushOnly(sb, "applications")).length, 0);
});

test("errors that are worth retrying are thrown (the whole push is retried)", async () => {
  const sb = fakeSb();
  sb.from = () => ({
    select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { message: "Can't reach Job Hound.", status: 0 } }) }) }),
    upsert: async () => ({ data: null, error: { message: "Can't reach Job Hound.", status: 0 } })
  });
  kv.putApplication("retry", { stage: "queued" });
  await assert.rejects(kv.kvFlush(sb), e => e.status === 0);
  assert.ok(kv.kvHasDirty());
});

// FNV-1a (32 bit) of the lowercased, trimmed topic: what any window derives
// for a new fact, so two windows finishing one task write the same item.
const fnv1a = s => { let h = 2166136261; for (const ch of s) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; } return h; };
const factId = topic => "f-" + fnv1a(topic.toLowerCase().trim()).toString(36);
const factsAbout = topic => kv.allFacts().filter(f => f.topic.toLowerCase().trim() === topic.toLowerCase().trim());

test("a new fact's id comes from its topic, the same in every window", () => {
  kv.addFacts([{ topic: "  Kubernetes ", answer: "yes" }]);
  assert.equal(factsAbout("kubernetes")[0]?.id, factId("Kubernetes"));
  // Topics that a slug would merge stay apart.
  kv.addFacts([{ topic: "C++", answer: "yes" }, { topic: "C#", answer: "no" }, { topic: "C", answer: "yes" }]);
  const ids = ["C++", "C#", "C"].map(t => factsAbout(t)[0]?.id);
  assert.deepEqual(ids, ["C++", "C#", "C"].map(factId));
  assert.equal(new Set(ids).size, 3);
});

test("two windows finishing the same task record one fact, not two", () => {
  kv.addFacts([{ topic: "Terraform", answer: "yes", company: "Acme" }]);          // this window
  // The other window finished the same task a moment later and saved first:
  // its row reaches us on the feed with the item it wrote for the same topic.
  const mine = factsAbout("terraform")[0];
  const theirs = { ...mine, id: factId("Terraform"), answer: "yes", updatedAt: new Date(Date.parse(mine.updatedAt) + 5).toISOString() };
  const items = { ...kv.kvGet("skill_facts").items, [theirs.id]: theirs };
  kv.applyRemoteKv({ key: "skill_facts", payload: { items }, updated_at: "2099-01-01T00:00:00.000Z" });
  assert.equal(factsAbout("terraform").length, 1, JSON.stringify(factsAbout("terraform")));
});

test("a fact that already has an id keeps it when it is answered again", () => {
  const old = { id: "fabc1234", topic: "Go", answer: "no", updatedAt: "2026-01-01T00:00:00.000Z" };
  kv.applyRemoteKv({ key: "skill_facts", payload: { items: { ...kv.kvGet("skill_facts").items, [old.id]: old } }, updated_at: "2099-01-02T00:00:00.000Z" });
  kv.addFacts([{ topic: "go", answer: "yes" }]);
  const go = factsAbout("go");
  assert.equal(go.length, 1);
  assert.equal(go[0].id, "fabc1234");
  assert.equal(go[0].answer, "yes");
});

test("the apply preferences have a browser, Chrome unless chosen", () => {
  assert.equal(kv.DEFAULT_PREFS.browser, "chrome");
  assert.equal(kv.getPrefs().browser, "chrome");
});
