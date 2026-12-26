// The settings the app reads and writes directly: the review lane's decision
// log and corrections (review.js), the profile (profile.js) and first-run
// onboarding (onboarding.js). All of them go through api.js now.
// Run: node --test "apps/web-test/data-*.test.mjs"
import { test, mock, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The onboarding module starts two timers when it loads; keep them from firing.
mock.timers.enable({ apis: ["setTimeout"] });

// ---------- browser stand-ins ----------
const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => ls.set(k, String(v)),
  removeItem: k => ls.delete(k),
  clear: () => ls.clear()
};
function el(id = "") {
  const classes = new Set();
  return {
    id, innerHTML: "", textContent: "", className: "", hidden: false, disabled: false, value: "",
    dataset: {}, style: {}, listeners: {}, after: "",
    classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c), toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) },
    addEventListener(t, f) { (this.listeners[t] ||= []).push(f); },
    fire(t, e = {}) { for (const f of this.listeners[t] || []) f(e); },
    querySelector: () => el(), querySelectorAll: () => [],
    insertAdjacentHTML(_where, html) { this.after += html; },
    closest: () => null, focus() {}, remove() {}, setAttribute() {}
  };
}
const els = new Map();
const $ = id => { if (!els.has(id)) els.set(id, el(id)); return els.get(id); };
globalThis.document = { getElementById: $, addEventListener: () => {}, hidden: false, querySelector: () => null, querySelectorAll: () => [] };
globalThis.MutationObserver = class { observe() {} disconnect() {} };

// ---------- a fake Job Hound: the settings routes, with the store's rules ----------
// (apps/server/src/http/routes/data.mjs and core/store.mjs) A save with no
// stamp always lands, stamped just after what is stored. A stamped save lands
// only when its stamp is strictly newer; a stamp more than a day ahead is
// replaced by now first. A save that doesn't land answers with the stored row.
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const DAY = 24 * 60 * 60 * 1000;
let rows, calls, mode, beforePut;
beforeEach(() => {
  rows = {}; calls = []; mode = "ok"; beforePut = null;
  els.clear();
});
globalThis.fetch = async (url, init = {}) => {
  const method = init.method || "GET";
  const body = init.body ? JSON.parse(init.body) : undefined;
  calls.push({ url, method, body });
  if (mode === "down") throw new TypeError("Failed to fetch");
  if (mode === "broken" && method === "GET") return reply(500, { ok: false, error: "Job Hound could not read its settings." });
  const key = decodeURIComponent(String(url).replace(/^\/api\/settings\//, ""));
  if (method === "GET") return reply(200, { ok: true, row: rows[key] || null });
  if (method === "PUT") {
    if (beforePut) await beforePut(key, body);   // Job Hound writing the same row meanwhile
    const stored = rows[key];
    const now = new Date().toISOString();
    if (body.updated_at === undefined || body.updated_at === null || body.updated_at === "") {
      const stamp = !stored || stored.updated_at < now ? now : new Date(Date.parse(stored.updated_at) + 1).toISOString();
      rows[key] = { key, payload: body.payload, updated_at: stamp };
      return reply(200, { ok: true, applied: true, row: rows[key] });
    }
    let stamp = new Date(Date.parse(body.updated_at)).toISOString();
    if (Date.parse(stamp) > Date.now() + DAY) stamp = now;
    if (stored && !(stamp > stored.updated_at)) return reply(200, { ok: true, applied: false, row: stored });
    rows[key] = { key, payload: body.payload, updated_at: stamp };
    return reply(200, { ok: true, applied: true, row: rows[key] });
  }
  return reply(405, { ok: false, error: "no" });
};
const puts = () => calls.filter(c => c.method === "PUT");
const settle = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };

const st = await import("../web/js/state.js");
st.loadState();                         // app.js does this before onboarding.js runs
const review = await import("../web/js/review.js");
const profile = await import("../web/js/profile.js");
const onboarding = await import("../web/js/onboarding.js");

// ---------- review.js ----------
test("withDecision / withAmendment / withCorrection keep everything else in the row (Job Hound's proposals, resolutions)", () => {
  const cur = { items: [{ id: "old", decision: "accepted" }], proposals: [{ id: "p1", observation: "x" }] };
  const d = review.withDecision(cur, { id: "new", decision: "dismissed" });
  assert.deepEqual(d.items.map(x => x.id), ["new", "old"]);
  assert.deepEqual(d.proposals, cur.proposals);
  assert.equal(review.withDecision({ items: Array.from({ length: 80 }, (_, i) => ({ id: i })) }, { id: "x" }).items.length, 60);
  assert.deepEqual(review.withDecision(null, { id: "a" }), { items: [{ id: "a" }] });

  const a = review.withAmendment(cur, "old", { tags: ["pay-ok"] });
  assert.deepEqual(a.items[0], { id: "old", decision: "accepted", tags: ["pay-ok"] });
  assert.deepEqual(a.proposals, cur.proposals);
  assert.deepEqual(review.withAmendment({}, "none", { note: "n" }).items, [{ id: "none", note: "n" }]);

  const c = review.withCorrection({ items: [{ id: "j0", applied: "2026-12-01", resolution: "fixed" }], note: "kept" }, { id: "j1", field: "salary" });
  assert.deepEqual(c.items.map(x => x.id), ["j1", "j0"]);
  assert.equal(c.items[1].resolution, "fixed");
  assert.equal(c.note, "kept");
});

test("logDecision reads the log as it is now and saves it with the entry on top, stamped just after what it read", async () => {
  rows.decisions = { key: "decisions", payload: { items: [{ id: "old" }], proposals: [{ id: "p1" }] }, updated_at: "2026-12-09T00:00:00.000Z" };
  await review.logDecision({ id: "j1", decision: "accepted", link: "https://example.test/j1" });
  assert.deepEqual(calls.map(c => `${c.method} ${c.url}`), ["GET /api/settings/decisions", "PUT /api/settings/decisions"]);
  assert.deepEqual(puts()[0].body, {
    payload: { items: [{ id: "j1", decision: "accepted", link: "https://example.test/j1" }, { id: "old" }], proposals: [{ id: "p1" }] },
    updated_at: "2026-12-09T00:00:00.001Z"
  });
});

// ---------- api.js updateSetting: compare-and-swap ----------
test("updateSetting saves with the stamp it read plus one millisecond, so it lands only if nothing changed in between", async () => {
  const { updateSetting } = await import("../web/js/api.js");
  rows.decisions = { key: "decisions", payload: { items: [{ id: "old" }] }, updated_at: "2026-12-09T00:00:00.000Z" };
  const out = await updateSetting("decisions", cur => ({ ...cur, items: [{ id: "new" }, ...cur.items] }));
  assert.deepEqual(puts().map(p => p.body), [{ payload: { items: [{ id: "new" }, { id: "old" }] }, updated_at: "2026-12-09T00:00:00.001Z" }]);
  assert.deepEqual(out, { items: [{ id: "new" }, { id: "old" }] });
  assert.equal(rows.decisions.updated_at, "2026-12-09T00:00:00.001Z");
});

test("a write Job Hound made between the read and the save is kept: the change is made again on the row it answered with", async () => {
  const { updateSetting } = await import("../web/js/api.js");
  rows.decisions = { key: "decisions", payload: { items: [{ id: "old" }] }, updated_at: "2026-12-09T00:00:00.000Z" };
  // The search files a proposal just as this window saves.
  let raced = false;
  beforePut = key => {
    if (raced || key !== "decisions") return;
    raced = true;
    rows.decisions = { key, payload: { items: [{ id: "old" }], proposals: [{ id: "p9" }] }, updated_at: "2026-12-09T00:00:00.050Z" };
  };
  const seen = [];
  const out = await updateSetting("decisions", cur => { seen.push(cur); return { ...cur, items: [{ id: "mine" }, ...cur.items] }; });
  assert.deepEqual(rows.decisions.payload, { items: [{ id: "mine" }, { id: "old" }], proposals: [{ id: "p9" }] }, "Job Hound's proposal is not wiped");
  assert.deepEqual(out, rows.decisions.payload);
  assert.equal(seen.length, 2, "change() ran again, on Job Hound's row");
  assert.deepEqual(puts().map(p => p.body.updated_at), ["2026-12-09T00:00:00.001Z", "2026-12-09T00:00:00.051Z"]);
  assert.equal(calls.filter(c => c.method === "GET").length, 1, "the refusal carries the row: no second read");
});

test("updateSetting tries again up to 3 times, then says the change wasn't saved and writes nothing over Job Hound's", async () => {
  const { updateSetting } = await import("../web/js/api.js");
  rows.agent = { key: "agent", payload: { enabled: true }, updated_at: "2026-12-09T00:00:00.000Z" };
  let n = 0;
  beforePut = key => {
    n++;
    rows.agent = { key, payload: { enabled: true, last_run: `run ${n}` }, updated_at: new Date(Date.parse(rows.agent.updated_at) + 10).toISOString() };
  };
  await assert.rejects(updateSetting("agent", cur => ({ ...cur, cadence: "daily" })),
    e => e.status === 409 && /wasn't saved/.test(e.message) && !/server|api/i.test(e.message));
  assert.equal(puts().length, 4, "the first save and 3 more");
  assert.deepEqual(rows.agent.payload, { enabled: true, last_run: "run 4" });
});

test("with nothing stored yet updateSetting saves with no stamp (it always lands); change() returning undefined writes nothing", async () => {
  const { updateSetting } = await import("../web/js/api.js");
  const out = await updateSetting("corrections", cur => ({ items: [{ id: "x" }], was: cur }));
  assert.deepEqual(puts().map(p => p.body), [{ payload: { items: [{ id: "x" }], was: null } }]);
  assert.deepEqual(out, { items: [{ id: "x" }], was: null });
  calls = [];
  assert.deepEqual(await updateSetting("corrections", () => undefined), { items: [{ id: "x" }], was: null });
  assert.equal(puts().length, 0);
});

test("a stored stamp more than a day ahead (Job Hound replaces ours with its own clock) still saves, with no stamp", async () => {
  const { updateSetting } = await import("../web/js/api.js");
  const far = new Date(Date.now() + 3 * DAY).toISOString();
  rows.profile = { key: "profile", payload: { notes: "a" }, updated_at: far };
  const out = await updateSetting("profile", cur => ({ ...cur, notes: "b" }));
  assert.deepEqual(out, { notes: "b" });
  assert.deepEqual(rows.profile.payload, { notes: "b" });
  const sent = puts().map(p => p.body.updated_at);
  assert.equal(sent.length, 2, "one refused stamped save (nobody wrote meanwhile), then one without a stamp");
  assert.ok(sent[0]);
  assert.equal(sent[1], undefined);
});

test("decisions written from this window one right after another all land (each reads the row the last one wrote)", async () => {
  rows.decisions = { key: "decisions", payload: { items: [{ id: "old" }] }, updated_at: "2026-12-09T00:00:00.000Z" };
  await Promise.all([
    review.logDecision({ id: "a", decision: "accepted" }),
    review.logDecision({ id: "b", decision: "dismissed" }),
    review.amendDecision("a", { tags: ["pay-ok"] })
  ]);
  const items = rows.decisions.payload.items;
  assert.deepEqual(items.map(x => x.id), ["b", "a", "old"]);
  assert.deepEqual(items[1].tags, ["pay-ok"], "the amendment found the entry it amends");

  // Cleanup archives several roles at once and logs each without waiting.
  const ids = Array.from({ length: 8 }, (_, i) => `c${i}`);
  ids.forEach(id => { review.logDecision({ id, decision: "dismissed", link: `https://example.test/${id}` }); });
  await settle(200);
  assert.deepEqual(rows.decisions.payload.items.slice(0, 8).map(x => x.id), [...ids].reverse());
});

test("inTurn runs work of one name in order; a failure is passed back and does not hold up the next", async () => {
  const { inTurn } = await import("../web/js/util.js");
  const order = [];
  const slow = () => new Promise(r => setImmediate(r));
  const a = inTurn("x", async () => { await slow(); await slow(); order.push("a"); return 1; });
  const b = inTurn("x", async () => { order.push("b"); throw new Error("b failed"); });
  const c = inTurn("x", async () => { order.push("c"); return 3; });
  const other = inTurn("y", async () => { order.push("y"); });
  assert.equal(await a, 1);
  await assert.rejects(b, /b failed/);
  assert.equal(await c, 3);
  await other;
  assert.deepEqual(order, ["y", "a", "b", "c"]);
});

test("when the log can't be read, nothing is written over it", async () => {
  const warn = mock.method(console, "warn", () => {});
  try {
    for (const m of ["down", "broken"]) {
      mode = m; calls = [];
      await review.logDecision({ id: "j1", decision: "accepted" });
      await review.amendDecision("j1", { tags: ["x"] });
      assert.equal(puts().length, 0, `no write when the read failed (${m})`);
    }
  } finally { warn.mock.restore(); }
});

globalThis.CSS ||= { escape: s => String(s) };
test("Keep it: the feedback dialog still says why the agent hesitated, and the log gets the reasons and the link", async () => {
  const j = st.addJob({
    company: "Acme", role: "Engineer", link: "https://jobs.example.test/acme/9", listing: "review",
    scores: { rolefit: 5 }, review: { reasons: [{ code: "below-fit", detail: "5/10" }, { code: "location-outside", detail: "Reno" }], since: "2026-12-01" }
  });
  review.initReview();
  const wrap = $("reviewwrap");
  const btn = { dataset: { action: "rev-accept" } };
  const row = { dataset: { id: j.id } };
  wrap.fire("click", { target: { closest: sel => (sel === "[data-action]" ? btn : sel === ".revrow" ? row : null) } });
  await settle();
  assert.deepEqual(st.getJob(j.id).review.reasons, [], "the decision cleared the reasons on the job");
  const html = $("modalbox").innerHTML;
  assert.match(html, /Why it asked: Scored just under your match threshold; Location isn&#39;t one you listed</);
  const logged = puts().find(c => c.url === "/api/settings/decisions").body.payload.items[0];
  assert.equal(logged.link, "https://jobs.example.test/acme/9");
  assert.deepEqual(logged.reasons, ["below-fit", "location-outside"]);
});

test("Flag a field: the correction is added to what is stored now; a failure shows Job Hound's sentence and writes nothing", async () => {
  rows.corrections = { key: "corrections", payload: { items: [{ id: "j0", applied: "2026-12-02", resolution: "fixed" }] }, updated_at: "2026-12-09T00:00:00.000Z" };
  const job = { id: "j5", company: "Acme", role: "R" };
  review.flagFieldModal(job);
  $("flagField").value = "salary";
  $("flagNote").value = "posting says $90K";
  $("flagSend").fire("click");
  await settle();
  const items = rows.corrections.payload.items;
  assert.equal(items.length, 2);
  assert.equal(items[0].id, "j5");
  assert.equal(items[0].field, "salary");
  assert.equal(items[1].resolution, "fixed", "Job Hound's resolution stays");

  els.clear(); calls = []; mode = "down";
  review.flagFieldModal(job);
  $("flagNote").value = "again";
  $("flagSend").fire("click");
  await settle();
  assert.equal(puts().length, 0);
  assert.match($("flagNote").after, /Not sent: Can&#39;t reach Job Hound\. Check that it is running on your computer\./);
  assert.doesNotMatch($("flagNote").after, /sign in/i);
});

// ---------- profile.js ----------
test("getProfile reads the profile, and is null when there is none or Job Hound can't be reached", async () => {
  assert.equal(await profile.getProfile(), null);
  rows.profile = { key: "profile", payload: { target_titles: ["engineer"] }, updated_at: "2026-12-09T00:00:00.000Z" };
  assert.deepEqual(await profile.getProfile(), { target_titles: ["engineer"] });
  mode = "down";
  assert.equal(await profile.getProfile(), null);
});

test("the profile editor opens with no sign-in; when the profile can't be read it says so and offers no form to save", async () => {
  mode = "broken";
  await profile.openProfileModal();
  const html = $("modalbox").innerHTML;
  assert.match(html, /Couldn't load your profile: Job Hound could not read its settings\./);
  assert.doesNotMatch(html, /pfSave/);
  assert.equal(puts().length, 0);

  els.clear(); mode = "ok";
  rows.profile = { key: "profile", payload: { target_titles: ["engineer"], notes: "hi" }, updated_at: "2026-12-09T00:00:00.000Z" };
  await profile.openProfileModal();
  assert.match($("modalbox").innerHTML, /id="pfSave"/);
});

test("a profile closed while it loads stays closed, and doesn't take the place of a dialog opened meanwhile", async () => {
  const { modal, closeModal } = await import("../web/js/modals.js");
  for (const m of ["ok", "broken"]) {
    els.clear(); mode = m;
    const opening = profile.openProfileModal();
    assert.match($("modalbox").innerHTML, /Loading/);
    closeModal();
    await opening;
    assert.equal($("overlay").classList.contains("open"), false, `${m}: the dialog came back`);
    assert.equal($("modalbox").innerHTML, "");

    const again = profile.openProfileModal();
    modal("<h2>Another dialog</h2>");
    await again;
    assert.match($("modalbox").innerHTML, /Another dialog/, `${m}: the profile replaced it`);
  }
});

test("the profile form's examples name no real place, and every field has a label", async () => {
  rows.profile = { key: "profile", payload: { target_titles: ["analyst"] }, updated_at: "2026-12-09T00:00:00.000Z" };
  await profile.openProfileModal();
  const html = $("modalbox").innerHTML;
  const placeholder = id => (new RegExp(`id="${id}"[^>]*placeholder="([^"]*)"`).exec(html) || [])[1];
  for (const id of ["pfLocs", "pfHome"]) {
    const p = placeholder(id);
    assert.ok(p !== undefined, `#${id} has a placeholder`);
    // A place name is a capitalised word; these say what to type instead.
    assert.doesNotMatch(p, /\b[A-Z][a-z]+/, `#${id} names a place: ${p}`);
  }
  for (const id of ["pfTitles", "pfSkills", "pfInd", "pfLocs", "pfHome", "pfLocNote", "pfAvoid", "pfNotes"]) {
    assert.match(html, new RegExp(`<label[^>]*for="${id}"`), `#${id} has a label`);
  }
});

test("the profile form asks about citizenship and clearance; nothing is assumed, and “rather not say” stores nothing", async () => {
  assert.equal(profile.clearanceChoice({}), "");
  assert.equal(profile.clearanceChoice({ clearance: { us_person: true, itar_eligible: false } }), "yes");
  assert.equal(profile.clearanceChoice({ clearance: { us_person: false } }), "no");
  assert.deepEqual(profile.withClearance({ a: 1 }, "yes"), { a: 1, clearance: { us_person: true, itar_eligible: true } });
  assert.deepEqual(profile.withClearance({ clearance: { note: "n" } }, "no"), { clearance: { note: "n", us_person: false, itar_eligible: false } });
  assert.deepEqual(profile.withClearance({ a: 1, clearance: { us_person: true, itar_eligible: false, note: "" } }, ""), { a: 1 });
  assert.deepEqual(profile.withClearance({ clearance: { us_person: false, note: "ask me" } }, ""), { clearance: { note: "ask me" } });
  // The same answer as stored changes nothing (an older profile's flags stay as they were).
  const old = { clearance: { us_person: true, itar_eligible: false, note: "" } };
  assert.equal(profile.withClearance(old, "yes"), old);
  assert.equal(profile.withClearance(old, undefined), old, "not asked: unchanged");

  rows.profile = { key: "profile", payload: { target_titles: ["analyst"], clearance: { us_person: true, itar_eligible: false, note: "" }, notes: "x" }, updated_at: "2026-12-09T00:00:00.000Z" };
  await profile.openProfileModal();
  let html = $("modalbox").innerHTML;
  assert.match(html, /<input type="radio" name="pfClear" id="pfClearYes" value="yes" checked>/);
  assert.match(html, /id="pfClearNo" value="no">/);
  assert.match(html, /id="pfClearSkip" value="">/);
  assert.match(html, /Rather not say/);
  $("pfTitles").value = "analyst";
  $("pfClearSkip").checked = true;
  $("pfSave").fire("click");
  await settle();
  assert.equal("clearance" in rows.profile.payload, false, "rather not say: no clearance stored");

  els.clear();
  rows.profile = { key: "profile", payload: { target_titles: ["analyst"] }, updated_at: "2026-12-09T00:00:00.000Z" };
  await profile.openProfileModal();
  html = $("modalbox").innerHTML;
  assert.match(html, /id="pfClearSkip" value="" checked>/, "nothing stored: rather not say is chosen, not yes");
  $("pfTitles").value = "analyst";
  $("pfSave").fire("click");
  await settle();
  assert.equal("clearance" in rows.profile.payload, false, "saving without answering stores nothing");

  els.clear();
  await profile.openProfileModal();
  $("pfTitles").value = "analyst";
  $("pfClearNo").checked = true;
  $("pfSave").fire("click");
  await settle();
  assert.deepEqual(rows.profile.payload.clearance, { us_person: false, itar_eligible: false });
});

test("a city and its state stay one place in the list of places", async () => {
  assert.deepEqual(profile.splitPlaces("Omaha, NE; Tulsa, OK"), ["Omaha, NE", "Tulsa, OK"]);
  assert.deepEqual(profile.splitPlaces("Omaha, NE, Tulsa, OK, remote"), ["Omaha, NE", "Tulsa, OK", "remote"]);
  assert.deepEqual(profile.splitPlaces("Omaha\nthe coast, NE"), ["Omaha", "the coast, NE"]);
  assert.deepEqual(profile.splitPlaces("NE, Omaha"), ["NE", "Omaha"], "a state with nothing before it stays as it is");
  assert.equal(profile.joinPlaces(["Omaha, NE", "Tulsa, OK"]), "Omaha, NE; Tulsa, OK");

  rows.profile = { key: "profile", payload: { target_titles: ["analyst"], locations: { preferred: ["Omaha, NE"] } }, updated_at: "2026-12-09T00:00:00.000Z" };
  await profile.openProfileModal();
  assert.match($("modalbox").innerHTML, /id="pfLocs"[^>]*>Omaha, NE<\/textarea>/);
  $("pfTitles").value = "analyst";
  $("pfLocs").value = "Omaha, NE, Tulsa, OK, remote";
  $("pfLocNote").value = "";
  $("pfSave").fire("click");
  await settle();
  assert.deepEqual(rows.profile.payload.locations.preferred, ["Omaha, NE", "Tulsa, OK"]);
  assert.equal(rows.profile.payload.locations.constraints, "remote OK");
});

test("the profile form keeps the home city (the cost-of-living baseline) and whether the user would move", async () => {
  rows.profile = { key: "profile", payload: { target_titles: ["analyst"], based_in: "Richmond, VA", open_to_relocation: true }, updated_at: "2026-12-09T00:00:00.000Z" };
  await profile.openProfileModal();
  const html = $("modalbox").innerHTML;
  assert.match(html, /id="pfHome" value="Richmond, VA"/);
  assert.match(html, /id="pfMove" checked/);
  $("pfTitles").value = "analyst";
  $("pfHome").value = "  Omaha, NE ";
  $("pfMove").checked = false;
  $("pfSave").fire("click");
  await settle();
  assert.equal(rows.profile.payload.based_in, "Omaha, NE");
  assert.equal(rows.profile.payload.open_to_relocation, false);
});

test("withProposalDecided marks one proposal and keeps the rest of the row", () => {
  const d = { items: [{ id: "i" }], proposals: [{ id: "p1" }, { id: "p2" }] };
  const out = profile.withProposalDecided(d, "p2", "accepted", "2026-12-09");
  assert.deepEqual(out.proposals[1], { id: "p2", decision: "accepted", decidedAt: "2026-12-09" });
  assert.deepEqual(out.items, d.items);
  assert.equal(profile.withProposalDecided(d, "gone", "accepted", "2026-12-09"), null);
});

// ---------- onboarding.js ----------
// The four-question wizard is now the eight-step walk-through: who sees it,
// each step's save, Finish later and the phone are in data-walkthrough.test.mjs.
// What stays here is how its last step writes `agent`.
test("Done switches the search on (weekly), keeping what Job Hound wrote into `agent`", async () => {
  rows.agent = { key: "agent", payload: { last_run: "2026-12-08T07:00:00.000Z", enabled: false }, updated_at: "2026-12-09T00:00:00.000Z" };
  await onboarding.switchSearchOn();
  assert.deepEqual(rows.agent.payload, { last_run: "2026-12-08T07:00:00.000Z", enabled: true, cadence: "weekly" });
  assert.deepEqual(puts().map(p => p.body.updated_at), ["2026-12-09T00:00:00.001Z"], "agent is changed as stored (just after the stamp read)");

  rows = {}; calls = [];
  await onboarding.switchSearchOn();
  assert.deepEqual(rows.agent.payload, { enabled: true, cadence: "weekly" });
  for (const p of puts()) assert.equal(p.body.updated_at, undefined, "nothing stored yet: no stamp, the save always lands");
});

test("the walk-through's last step says the first search starts once an AI provider is connected", () => {
  assert.match(onboarding.DONE_TEXT, /as soon as an AI provider is connected/);
  assert.match(onboarding.DONE_TEXT, /see AI providers & models in Agent/);
  assert.doesNotMatch(onboarding.DONE_TEXT, /this week/);
});

test("pay as typed in the walk-through: a range, a floor, or nothing", () => {
  assert.deepEqual(onboarding.parsePay("$70-90k"), { min: 70000, target: 80000, max: 90000 });
  assert.deepEqual(onboarding.parsePay("at least 60K"), { min: 60000, target: 60000, max: 60000 });
  assert.deepEqual(onboarding.parsePay("a lot"), { min: 0, target: 0, max: 0 });
  assert.equal(onboarding.payText({ min: 70000, target: 80000, max: 90000 }), "$70K–$90K");
  assert.equal(onboarding.payText({ min: 60000, max: 60000 }), "$60K");
  assert.equal(onboarding.payText(undefined), "");
});

test("onboarding.js loads with no browser at all (no document, no stored state yet)", async () => {
  const { execFileSync } = await import("node:child_process");
  const url = new URL("../web/js/onboarding.js", import.meta.url).href;
  const code = `delete globalThis.fetch; await import(${JSON.stringify(url)}); console.log("loaded"); process.exit(0);`;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8" });
  assert.match(out, /loaded/);
});

// ---------- wording ----------
test("no sign-in, account or old-host wording is left in these modules", () => {
  for (const f of ["review.js", "profile.js", "onboarding.js", "kv.js", "state.js", "render.js"]) {
    const src = readFileSync(new URL(`../web/js/${f}`, import.meta.url), "utf8");
    for (const gone of [/sign in/i, /signed in/i, /your account/i, /supabase/i, /syncClient|syncSession/, /\bbridge\b/i]) {
      assert.doesNotMatch(src, gone, `${f} still says ${gone}`);
    }
  }
});

test("nothing personal: no email address in the files this layer owns", () => {
  const files = ["local-client.js", "sync.js", "kv.js", "state.js", "onboarding.js", "profile.js", "review.js", "render.js", "scoring.js", "glossary.js", "util.js"];
  for (const f of files) {
    const src = readFileSync(new URL(`../web/js/${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i, f);
  }
});
