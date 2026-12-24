// state.js and render.js: the review-lane fix, the fields Job Hound writes on
// a job, scores the user sets, the "Last checked" labels, and storage keys.
// Run: node --test "apps/web-test/data-*.test.mjs"
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => ls.set(k, String(v)),
  removeItem: k => ls.delete(k),
  clear: () => ls.clear()
};
const els = new Map();
const el = id => ({ id, innerHTML: "", textContent: "", hidden: false, dataset: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, addEventListener() {} });
globalThis.document = {
  getElementById: id => { if (!els.has(id)) els.set(id, el(id)); return els.get(id); },
  addEventListener: () => {}, hidden: false, querySelector: () => null, querySelectorAll: () => []
};

const st = await import("../web/js/state.js");

beforeEach(() => { ls.clear(); st.loadState(); });

const inReview = (extra = {}) => st.addJob({
  company: "Acme", role: "Process Engineer", loc: "Columbus, OH", link: "https://jobs.example.test/acme/123",
  salary: "$100K", scores: { rolefit: 5 }, listing: "review",
  review: { reasons: [{ code: "below-fit", detail: "scored 5/10" }, { code: "dead-1", detail: "gone once", src: "https://jobs.example.test/acme/123" }], since: "2026-12-01" },
  ...extra
});

// ---------- the review lane ----------
test("Keep it: the job's reasons are cleared, the codes are kept as `answered`, and the decision entry still carries them", () => {
  const j = inReview();
  const entry = st.decideReview(j.id, "accepted");
  const after = st.getJob(j.id);
  assert.equal(after.listing, "active");
  assert.deepEqual(after.review.reasons, []);
  assert.deepEqual(after.review.answered, ["below-fit", "dead-1"]);
  assert.equal(after.review.decision, "accepted");
  assert.equal(after.review.decidedBy, "user");
  assert.deepEqual(entry.reasons, ["below-fit", "dead-1"], "the log records why the agent had asked");
  assert.equal(entry.decision, "accepted");
});

test("Not for me: reasons cleared too, the role is deprecated with the user's reason", () => {
  const j = inReview();
  const entry = st.decideReview(j.id, "dismissed");
  const after = st.getJob(j.id);
  assert.equal(after.listing, "deprecated");
  assert.equal(after.deprecatedReason, "you dismissed it from review");
  assert.deepEqual(after.review.reasons, []);
  assert.deepEqual(entry.reasons, ["below-fit", "dead-1"]);
});

test("the cleared reasons and the answered codes survive a reload through normalizeJob", () => {
  const j = inReview();
  st.decideReview(j.id, "accepted");
  const again = st.normalizeJob(JSON.parse(JSON.stringify(st.getJob(j.id))));
  assert.deepEqual(again.review.reasons, []);
  assert.deepEqual(again.review.answered, ["below-fit", "dead-1"]);
  assert.deepEqual(st.normalizeJob({}).review.answered, []);
  assert.deepEqual(st.normalizeJob({ review: { answered: ["a", 3, "", null, "b"] } }).review.answered, ["a", "b"]);
});

test("a decision entry carries the posting's link (how a search recognises a dismissed role)", () => {
  const j = inReview();
  assert.equal(st.decideReview(j.id, "dismissed").link, "https://jobs.example.test/acme/123");
  const k = inReview({ link: "", company: "NoLink Co" });
  assert.equal(st.decideReview(k.id, "accepted").link, "");
  const m = inReview({ company: "Feedback Co", link: "https://jobs.example.test/fb/1" });
  assert.equal(st.setReviewFeedback(m.id, { tags: ["more-like-this"], note: "" }).link, "https://jobs.example.test/fb/1");
});

test("decideReview on a role that is not in review does nothing", () => {
  const j = st.addJob({ company: "Active Co", role: "R" });
  assert.equal(st.decideReview(j.id, "accepted"), null);
});

// ---------- fields Job Hound writes on a job ----------
test("normalizeJob keeps lastStrikeAt (an ISO time) and drops anything else", () => {
  assert.equal(st.normalizeJob({ lastStrikeAt: "2026-12-09T08:15:00.000Z" }).lastStrikeAt, "2026-12-09T08:15:00.000Z");
  assert.equal(st.normalizeJob({ lastStrikeAt: "" }).lastStrikeAt, "");
  assert.equal(st.normalizeJob({}).lastStrikeAt, "");
  assert.equal(st.normalizeJob({ lastStrikeAt: "yesterday" }).lastStrikeAt, "");
  assert.equal(st.normalizeJob({ lastStrikeAt: 12345 }).lastStrikeAt, "");
});

test("every field Job Hound's search, add-role and research steps write on a job survives normalizeJob", () => {
  // The shapes written by apps/server/src/pipelines/search.mjs (assemble, stageLane),
  // addrole.mjs and enrich.mjs (scores, why, loc_, sources, dataHistory).
  const server = {
    id: "srv-1", company: "Acme", role: "Process Engineer", loc: "Columbus, OH",
    link: "https://jobs.example.test/acme/1", level: "Senior", tech: ["SQL", "Tableau"], fit: "Strong match.",
    scores: { rolefit: 7, comp: 6, wlb: 5, mobility: 6 },
    why: { rolefit: { note: "fits", src: "https://jobs.example.test/acme/1" }, comp: { note: "posted", src: "https://jobs.example.test/acme/1" } },
    flags: ["The posting says it's closed"], status: "Not applied", source: "agent", listing: "review",
    foundDate: "2026-12-01", verifiedAt: "2026-12-09", lastVerified: "2026-12-09", httpStatus: 200,
    boardPresence: "listed", deadStrikes: 1, unreadableStrikes: 2, lastStrikeAt: "2026-12-09T07:00:00.000Z",
    deprecatedReason: "", deadline: "2026-12-31",
    sources: [{ name: "posting", url: "https://jobs.example.test/acme/1" }, { name: "seen open", url: "https://example.test/seen" }],
    salary: "$120K–$145K", salaryQuote: "$120,000 - $145,000", salarySource: "posted",
    review: {
      reasons: [{ code: "dead-1", detail: "gone once", src: "https://jobs.example.test/acme/1" }],
      since: "2026-12-09", decision: null, decidedAt: "", decidedBy: "", note: "",
      feedback: { tags: ["need-info"], note: "check the shift pattern", at: "2026-12-08" }
    },
    loc_: { gym: "Summit Walls, 2 mi / 6 min", schools: "A-", col: "COL 98.1", rent: "$1,800", buy: "$420K", airport: "12 mi", ls: { gym: 8, schools: 7, affordability: 6, airport: 7 } },
    dataHistory: [{ date: "2026-12-09", field: "listing", from: "active", to: "review", reason: "board said gone" }],
    updated_at: "2026-12-09T09:00:00.000Z", deleted: false
  };
  const kept = st.normalizeJob(JSON.parse(JSON.stringify(server)));
  const lost = [];
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  for (const [k, v] of Object.entries(server)) {
    if (k === "scores" || k === "loc_" || k === "review") continue;   // checked below, field by field
    if (!same(kept[k], v)) lost.push(k);
  }
  for (const [k, v] of Object.entries(server.scores)) if (kept.scores[k] !== v) lost.push(`scores.${k}`);
  for (const k of ["gym", "schools", "col", "rent", "buy", "airport"]) if (kept.loc_[k] !== server.loc_[k]) lost.push(`loc_.${k}`);
  for (const [k, v] of Object.entries(server.loc_.ls)) if (kept.loc_.ls[k] !== v) lost.push(`loc_.ls.${k}`);
  for (const k of ["reasons", "since", "decision", "decidedAt", "decidedBy", "note", "feedback"]) {
    if (!same(kept.review[k], server.review[k])) lost.push(`review.${k}`);
  }
  assert.deepEqual(lost, [], "fields normalizeJob would erase from Job Hound on the next edit");
});

// ---------- a score the user sets ----------
test("setting a score by hand clears that factor's research source (and keeps its note)", () => {
  const j = st.addJob({
    company: "Score Co", role: "R",
    scores: { rolefit: 6 }, loc_: { ls: { schools: 5 } },
    why: { rolefit: { note: "model said so", src: "https://example.test/a" }, schools: { note: "Niche A-", src: "https://example.test/b" }, comp: { note: "x", src: "https://example.test/c" } }
  });
  st.setJobScore(j.id, "rolefit", 9);
  st.setJobScore(j.id, "schools", 8);
  const after = st.getJob(j.id);
  assert.equal(after.scores.rolefit, 9);
  assert.equal(after.loc_.ls.schools, 8);
  assert.deepEqual(after.why.rolefit, { note: "model said so", src: "" });
  assert.deepEqual(after.why.schools, { note: "Niche A-", src: "" });
  assert.equal(after.why.comp.src, "https://example.test/c", "other factors keep their sources");
  // A factor with no reasoning on record gets none invented.
  st.setJobScore(j.id, "mobility", 4);
  assert.equal(st.getJob(j.id).why.mobility, undefined);
});

// ---------- stamps ----------
test("an edit always moves the job's stamp forward, even within the same millisecond", () => {
  const j = st.addJob({ company: "Fast Co", role: "R" });
  const stamps = [j.updated_at];
  for (let i = 0; i < 5; i++) { st.updateJob(j.id, { notes: String(i) }); stamps.push(st.getJob(j.id).updated_at); }
  for (let i = 1; i < stamps.length; i++) assert.ok(stamps[i] > stamps[i - 1], `${stamps[i]} > ${stamps[i - 1]}`);
});

test("removing roles in bulk stamps each one after the stamp it had (a clock a few seconds behind Job Hound's still wins)", () => {
  // Job Hound stamped these with its own clock, a little ahead of this one.
  const ahead = new Date(Date.now() + 5000).toISOString();
  const gone = st.addJob({ company: "Old Co", role: "Closed", link: "https://example.test/closed", listing: "deprecated" });
  gone.updated_at = ahead;
  const keep = st.addJob({ company: "Dup Co", role: "R", link: "https://example.test/dup", status: "Applied" });
  const dup = st.addJob({ company: "Dup Co", role: "R", link: "https://example.test/dup/" });
  keep.updated_at = ahead; dup.updated_at = ahead;
  st.saveLocal(false);

  assert.ok(st.clearDeprecated() >= 1);
  assert.equal(gone.deleted, true);
  assert.ok(gone.updated_at > ahead, `${gone.updated_at} > ${ahead}`);

  assert.ok(st.dedupeJobs() >= 1);
  const loser = [keep, dup].find(j => j.deleted);
  assert.ok(loser && loser.updated_at > ahead, `${loser?.updated_at} > ${ahead}`);

  const other = st.addJob({ company: "Mine Co", role: "R", link: "https://example.test/mine" });
  other.updated_at = ahead;
  st.restoreOriginals();
  assert.equal(other.deleted, true);
  assert.ok(other.updated_at > ahead, `${other.updated_at} > ${ahead}`);
});

test("adoptJobStamp takes the stamp Job Hound stored, unless the job changed again since it was sent", () => {
  const j = st.addJob({ company: "Stamp Co", role: "R" });
  const sent = "2099-01-01T00:00:00.000Z";        // sent from a clock far ahead; Job Hound stored "now"
  j.updated_at = sent;
  assert.equal(st.adoptJobStamp(j.id, sent, "2026-12-09T00:00:00.000Z"), true);
  assert.equal(st.getJob(j.id).updated_at, "2026-12-09T00:00:00.000Z");
  st.updateJob(j.id, { notes: "again" });
  const now = st.getJob(j.id).updated_at;
  assert.equal(st.adoptJobStamp(j.id, sent, "2026-12-01T00:00:00.000Z"), false);
  assert.equal(st.getJob(j.id).updated_at, now);
});

test("adoptWeightsRow / adoptPresetsRow take the server's row as it is", () => {
  assert.equal(st.adoptWeightsRow({ key: "weights", payload: { weights: { comp: 10 } }, updated_at: "2026-12-09T01:00:00.000Z" }), true);
  assert.equal(st.state.weights.comp, 10);
  assert.equal(st.state.weightsUpdatedAt, "2026-12-09T01:00:00.000Z");
  assert.equal(st.adoptPresetsRow({ key: "weight_presets", payload: { presets: [{ id: "p1", name: "Mine", weights: { comp: 3 } }] }, updated_at: "2026-12-09T02:00:00.000Z" }), true);
  assert.equal(st.listPresets()[0].name, "Mine");
  assert.equal(st.adoptWeightsRow(null), false);
});

// ---------- storage ----------
test("local storage keys carry no account suffix, and there is no account switching left", () => {
  ls.set("jobdash_last_uid", "00000000-0000-0000-0000-000000000000");
  st.loadState();
  st.addJob({ company: "Key Co", role: "R" });
  assert.ok(ls.has("jobdash_v2"));
  assert.ok(ls.has("jobdash_dirty_v1"));
  assert.ok(![...ls.keys()].some(k => k.includes("00000000-")), "no key built from an account id");
  assert.equal(st.adoptUser, undefined);
});

// ---------- the dirty queue, shared by every tab of one browser ----------
test("a queued row remembers the edit it stands for; a save of an older copy doesn't take it out", () => {
  const j = st.addJob({ company: "Queue Co", role: "R" });
  for (const id of Object.keys(st.getDirty().jobs)) st.clearDirtyJob(id);
  const before = j.updated_at;
  st.updateJob(j.id, { notes: "edited" });
  const edited = st.getJob(j.id).updated_at;
  assert.ok(edited > before);
  assert.deepEqual(st.getDirty().jobs, { [j.id]: true }, "the queue still answers ids");
  assert.equal(JSON.parse(ls.get("jobdash_dirty_v1")).jobs[j.id], edited, "…and keeps the edit's stamp");
  assert.equal(st.clearDirtyJob(j.id, before), false, "another tab's older copy was saved: the edit still waits");
  assert.equal(st.getDirty().jobs[j.id], true);
  assert.equal(st.clearDirtyJob(j.id, edited), true);
  assert.deepEqual(st.getDirty().jobs, {});
  // A mark with no stamp (a queue written before this change) is taken out by any save.
  ls.set("jobdash_dirty_v1", JSON.stringify({ jobs: { [j.id]: true }, weights: true, presets: false }));
  assert.equal(st.clearDirtyJob(j.id, before), true);
  assert.equal(st.clearDirtyWeights("2020-01-01T00:00:00.000Z"), true);
  // Weights and presets the same way.
  st.setWeight("comp", 4);
  const w = st.state.weightsUpdatedAt;
  assert.equal(st.clearDirtyWeights("2020-01-01T00:00:00.000Z"), false);
  assert.equal(st.getDirty().weights, true);
  assert.equal(st.clearDirtyWeights(w), true);
  assert.equal(st.getDirty().weights, false);
});

test("another tab's saved copy is taken where it is newer, and only there", () => {
  const mine = st.addJob({ company: "Mine Co", role: "R", notes: "mine" });
  const theirs = st.addJob({ company: "Theirs Co", role: "R", notes: "old" });
  const other = JSON.parse(ls.get("jobdash_v2"));
  const later = new Date(Date.parse(theirs.updated_at) + 1000).toISOString();
  other.jobs = other.jobs.map(j => j.id === theirs.id ? { ...j, notes: "edited in the other tab", updated_at: later }
    : j.id === mine.id ? { ...j, notes: "an older copy", updated_at: "2020-01-01T00:00:00.000Z" } : j);
  other.jobs.push({ ...other.jobs.find(j => j.id === theirs.id), id: "new-in-other-tab", company: "New Co" });
  other.weights = { ...other.weights, comp: 1 };
  other.weightsUpdatedAt = new Date(Date.parse(st.state.weightsUpdatedAt) + 1000).toISOString();
  assert.equal(st.mergeFromOtherTab("jobdash_v2", JSON.stringify(other)), true);
  assert.equal(st.getJob(theirs.id).notes, "edited in the other tab");
  assert.equal(st.getJob(mine.id).notes, "mine", "an older copy never replaces this tab's");
  assert.equal(st.getJob("new-in-other-tab").company, "New Co");
  assert.equal(st.state.weights.comp, 1);
  assert.equal(JSON.parse(ls.get("jobdash_v2")).jobs.find(j => j.id === theirs.id).notes, "edited in the other tab", "and saved here");
  // The same text again, another key, or nonsense: nothing changes.
  assert.equal(st.mergeFromOtherTab("jobdash_v2", JSON.stringify(other)), false);
  assert.equal(st.mergeFromOtherTab("jobdash_ui_v1", JSON.stringify(other)), false);
  assert.equal(st.mergeFromOtherTab("jobdash_v2", "{not json"), false);
});

// ---------- render.js labels ----------
test("a role's sources say 'Last checked', and a removed role says 'last checked'", async () => {
  const { cardBody, renderDeprecated } = await import("../web/js/render.js");
  const j = st.normalizeJob({
    id: "lc1", company: "Label Co", role: "R", link: "https://jobs.example.test/l/1",
    verifiedAt: "2026-12-08", httpStatus: 200, sources: [{ name: "posting", url: "https://jobs.example.test/l/1" }]
  });
  const html = cardBody(j);
  assert.match(html, /Last checked: Dec 8, 2026 \(HTTP 200\)\./);
  assert.doesNotMatch(html, /verified live/i);

  st.addJob({ company: "Gone Co", role: "R", listing: "deprecated", lastVerified: "2026-11-30", deprecatedReason: "posting gone on 2 consecutive checks" });
  renderDeprecated();
  const dep = document.getElementById("deprecatedwrap").innerHTML;
  assert.match(dep, /posting gone on 2 consecutive checks · last checked Nov 30, 2026/);
  assert.doesNotMatch(dep, /last live/);
});
