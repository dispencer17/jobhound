// agent.js — the Agent panel's logic, without a browser:
//   · Run now joins the search already running instead of starting a second
//   · the agent setting is merged into the freshest row (the search stamps
//     last_run meanwhile); no row means OFF, and a row made here starts OFF
//   · cadence is daily / weekly / every two weeks, with no day or time
//   · the status line comes from the health answer; an unpaired phone is told to pair
//   · the two sections other modules own can fail without taking the panel down
// Run: node --test "apps/web-test/agent-*.test.mjs"
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

class MemStorage {
  constructor() { this.m = new Map(); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
  clear() { this.m.clear(); }
  key(i) { return [...this.m.keys()][i] ?? null; }
  get length() { return this.m.size; }
}
globalThis.localStorage = new MemStorage();
globalThis.document = { getElementById: () => null, addEventListener: () => {}, hidden: false, querySelectorAll: () => [] };
mock.timers.enable({ apis: ["setTimeout"] });

// ---- a fake Job Hound: health, settings and tasks ----
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const server = { settings: new Map(), tasks: [], posts: [], puts: [], health: null, healthCalls: 0 };
const ACTIVE = new Set(["queued", "running", "waiting"]);
const after = stamp => { const now = new Date().toISOString(); return !stamp || stamp < now ? now : new Date(Date.parse(stamp) + 1).toISOString(); };
// Job Hound's answer to a search while one is under way (routes/tasks.mjs): the
// one running or waiting, newest first, else the oldest queued; never one whose
// cancel was asked (`cancelling` here: the task list's summary doesn't show it).
const activeSearch = () => {
  const active = server.tasks.filter(t => t.kind === "search" && ACTIVE.has(t.state) && !t.cancelling)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return active.find(t => t.state !== "queued") || active.at(-1) || null;
};
globalThis.fetch = async (url, init = {}) => {
  const method = init.method || "GET";
  const p = new URL(String(url), "http://localhost").pathname;
  if (p === "/api/health") { server.healthCalls++; return json(200, server.health || { ok: true, version: "0.1.0", trusted: true, models: null }); }
  const sm = /^\/api\/settings\/([\w-]+)$/.exec(p);
  if (sm && method === "GET") return json(200, { ok: true, row: server.settings.get(sm[1]) || null });
  if (sm && method === "PUT") {
    const body = JSON.parse(init.body);
    server.puts.push({ key: sm[1], body });
    // Job Hound's rule: a stamped save lands only when strictly newer; one
    // with no stamp always lands, stamped just after what is stored.
    const stored = server.settings.get(sm[1]);
    if (body.updated_at && stored && !(Date.parse(body.updated_at) > Date.parse(stored.updated_at))) return json(200, { ok: true, row: stored, applied: false });
    const row = { key: sm[1], payload: body.payload, updated_at: body.updated_at || after(stored?.updated_at) };
    server.settings.set(sm[1], row);
    return json(200, { ok: true, row, applied: true });
  }
  if (p === "/api/tasks" && method === "GET") return json(200, { ok: true, tasks: server.tasks });
  if (p === "/api/tasks" && method === "POST") {
    const body = JSON.parse(init.body);
    server.posts.push(body);
    const under = body.kind === "search" ? activeSearch() : null;
    if (under) return json(200, { ok: true, task: under, already: true });
    const task = { id: `search-${server.posts.length}`, kind: body.kind, job: {}, state: "queued", createdAt: new Date().toISOString(), progress: [] };
    return json(202, { ok: true, task });
  }
  return json(404, { ok: false, error: "There is nothing at that address." });
};
const settle = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };

const agent = await import("../web/js/agent.js");

test("no agent row shows OFF; an existing row without 'enabled' is ON (as the server reads it)", () => {
  assert.equal(agent.normAgent(null).enabled, false);
  assert.equal(agent.normAgent(undefined).exists, false);
  assert.equal(agent.normAgent({}).enabled, true);
  assert.equal(agent.normAgent({ enabled: false }).enabled, false);
  assert.equal(agent.normAgent({ cadence: "daily" }).cadence, "daily");
  assert.equal(agent.normAgent({ cadence: "monthly" }).cadence, "weekly");
  assert.equal("day_of_week" in agent.normAgent({ day_of_week: 3 }), false);
  assert.equal("next_run" in agent.normAgent({ next_run: "x" }), false);
});

test("cadence is daily / weekly / every two weeks, and the next search is due by the server's hours", () => {
  assert.deepEqual(agent.CADENCES.map(([v]) => v), ["daily", "weekly", "biweekly"]);
  assert.deepEqual(agent.CADENCES.map(([, l]) => l), ["Daily", "Weekly", "Every two weeks"]);
  const now = Date.parse("2026-12-09T12:00:00Z");
  const a = o => agent.normAgent({ enabled: true, ...o });
  assert.equal(agent.nextDueLabel(agent.normAgent(null), now), "only when you press Run now");
  assert.equal(agent.nextDueLabel(a({}), now), "now", "never run: due now");
  assert.equal(agent.nextDueLabel(a({ cadence: "daily", last_run: "2026-12-08T15:00:00Z" }), now), "now", "21 hours after a daily search");
  assert.notEqual(agent.nextDueLabel(a({ cadence: "daily", last_run: "2026-12-09T06:00:00Z" }), now), "now");
  assert.match(agent.nextDueLabel(a({ cadence: "weekly", last_run: "2026-12-08T12:00:00Z" }), now), /Dec 1[34], 2026/);
  assert.equal(agent.nextDueLabel(a({ last_run: "2026-12-08T12:00:00Z", run_requested: "2026-12-09T00:00:00Z" }), now), "now");
});

test("saving the switch or the cadence merges into the freshest row, never a copy from when the panel opened", async () => {
  server.settings.set("agent", { key: "agent", payload: { enabled: true, cadence: "weekly", last_run: "2026-12-09T11:00:00Z" }, updated_at: "2026-12-09T11:00:00Z" });
  server.puts.length = 0;
  const saved = await agent.saveAgent({ cadence: "daily" });
  assert.deepEqual(saved, { enabled: true, cadence: "daily", last_run: "2026-12-09T11:00:00Z" });
  assert.equal(server.puts.length, 1);
  const put = server.puts[0];
  assert.equal(put.key, "agent");
  assert.equal(put.body.updated_at, "2026-12-09T11:00:00.001Z", "just after the row read: it lands only if the search didn't write in between");
  assert.equal("next_run" in put.body.payload, false);

  // The search stamps last_run between the read and the save: the save is
  // made again on that row, and the new last_run stays.
  server.settings.set("agent", { key: "agent", payload: { enabled: true, cadence: "daily", last_run: "2026-12-09T11:00:00Z" }, updated_at: "2026-12-09T12:00:00.000Z" });
  const plain = globalThis.fetch;
  let raced = false;
  globalThis.fetch = async (url, init = {}) => {
    if (!raced && init.method === "PUT" && String(url) === "/api/settings/agent") {
      raced = true;
      server.settings.set("agent", { key: "agent", payload: { enabled: true, cadence: "daily", last_run: "2026-12-09T12:00:05.000Z" }, updated_at: "2026-12-09T12:00:05.000Z" });
    }
    return plain(url, init);
  };
  try { assert.deepEqual(await agent.saveAgent({ enabled: false }), { enabled: false, cadence: "daily", last_run: "2026-12-09T12:00:05.000Z" }); }
  finally { globalThis.fetch = plain; }

  server.settings.delete("agent");
  const created = await agent.saveAgent({ cadence: "biweekly" });
  assert.deepEqual(created, { enabled: false, cadence: "biweekly" }, "a row made here starts OFF, as the switch showed");
  assert.deepEqual(Object.keys(server.puts.at(-1).body), ["payload"], "nothing stored yet: no stamp, so the save lands");
  assert.equal((await agent.saveAgent({ enabled: true })).enabled, true);
});

test("Run now asks Job Hound, which answers with the search already under way; otherwise it starts one", async () => {
  server.posts.length = 0;
  server.tasks = [{ id: "search-old", kind: "search", state: "done", createdAt: "2026-12-09T01:00:00Z", job: {} },
    { id: "search-live", kind: "search", state: "running", createdAt: "2026-12-09T02:00:00Z", job: {} }];
  let r = await agent.startSearch();
  assert.deepEqual(server.posts, [{ kind: "search", job: {} }], "Job Hound decides, in the same step as the start, so two presses can't race");
  assert.equal(r.task.id, "search-live");
  assert.equal(r.already, true);

  server.posts.length = 0;
  server.tasks = [];
  r = await agent.startSearch();
  assert.deepEqual(server.posts, [{ kind: "search", job: {} }]);
  assert.equal(r.already, false);
  assert.equal(r.task.state, "queued");
});

test("Run now follows Job Hound's choice, not the task list's: a search being cancelled is not joined, a queued one is not preferred", async () => {
  // Cancel was just pressed: the list's summary still says running, but Job
  // Hound knows the run is stopping and starts a new one.
  server.posts.length = 0;
  server.tasks = [{ id: "search-stopping", kind: "search", state: "running", createdAt: "2026-12-09T04:00:00Z", job: {}, cancelling: true }];
  let r = await agent.startSearch();
  assert.equal(server.posts.length, 1);
  assert.equal(r.already, false);
  assert.notEqual(r.task.id, "search-stopping");

  // The schedule queued one behind the running one: the running one is the answer.
  server.tasks = [{ id: "search-q", kind: "search", state: "queued", createdAt: "2026-12-09T06:00:00Z", job: {} },
    { id: "search-run", kind: "search", state: "running", createdAt: "2026-12-09T05:00:00Z", job: {} }];
  r = await agent.startSearch();
  assert.deepEqual([r.task.id, r.already], ["search-run", true]);
});

test("the status line is drawn again when the AI providers & models change, while the panel is open", async () => {
  const { emit } = await import("../web/js/util.js");
  const status = { innerHTML: "" };
  const before = globalThis.document.getElementById;
  try {
    globalThis.document.getElementById = id => (id === "agStatus" ? status : null);
    server.health = { ok: true, version: "0.1.0", trusted: true, models: { primary: { provider: "claude", model: "sonnet" }, stages: {} } };
    emit("providers", { changed: "models" });
    await settle();
    assert.match(status.innerHTML, /AI model for every step: claude · sonnet/);
    server.health = { ...server.health, models: { primary: { provider: "codex", model: "gpt" }, stages: {} } };
    emit("providers", { changed: "models" });
    await settle();
    assert.match(status.innerHTML, /AI model for every step: codex · gpt/);
  } finally { globalThis.document.getElementById = before; server.health = null; }
  // With the panel closed nothing is drawn and nothing is asked.
  const calls = server.healthCalls;
  emit("providers", { changed: "models" });
  await settle();
  assert.equal(server.healthCalls, calls);
});

test("Run now with no agent row starts the search and writes no setting (the switch stays OFF)", async () => {
  server.settings.delete("agent");
  server.tasks = [];
  server.posts.length = 0;
  const putsBefore = server.puts.length;
  const r = await agent.startSearch();
  assert.equal(r.already, false);
  assert.deepEqual(server.posts, [{ kind: "search", job: {} }]);
  assert.equal(server.puts.length, putsBefore, "no run_requested, no row made");
  assert.equal(agent.normAgent(null).enabled, false);
});

test("a search the panel can't read any more is explained in a sentence", async () => {
  const { ApiError } = await import("../web/js/api.js");
  assert.equal(agent.searchTroubleText(new ApiError("no such task", { status: 404 })),
    "Job Hound on your computer no longer has this search. Reopen this panel to see it in Recent runs.");
  assert.match(agent.searchTroubleText(new ApiError("x", { status: 0 })), /^Lost contact with Job Hound on your computer/);
  assert.match(agent.searchTroubleText(new ApiError("x", { status: 401, needsPairing: true })), /^Lost contact/);
  assert.equal(agent.searchTroubleText(new ApiError("Job Hound could not read that.", { status: 500 })), "Job Hound could not read that.");
});

test("the search's progress, outcome and failure read from the task", () => {
  const running = agent.searchView({ state: "running", progress: [{ line: "Reading boards" }, { line: "Scoring 4 roles" }] });
  assert.deepEqual(running.lines, ["Reading boards", "Scoring 4 roles"]);
  assert.equal(running.active, true);
  assert.equal(agent.searchView({ state: "queued" }).active, true);
  const done = agent.searchView({ state: "done", result: { ok: true, message: "Search finished: 2 roles added." } });
  assert.equal(done.active, false);
  assert.match(done.html, /Search finished: 2 roles added\./);
  assert.match(agent.searchView({ state: "done", result: { ok: false, skipped: true, message: "Add target titles first." } }).html, /skipped.*Add target titles first/s);
  const failed = agent.searchView({ state: "failed", error: "Your plan's usage limit was reached <today>." });
  assert.match(failed.html, /usage limit was reached &lt;today&gt;\./, "the server's sentence, escaped");
});

test("the status line: version, models, data folder — or a sentence about pairing or reaching the computer", () => {
  const ok = agent.statusHTML({ ok: true, health: { version: "0.1.0", tasks: { running: 1, waiting: 0 }, models: null, dataDir: "C:\\Users\\x\\Job Hound <data>" } });
  assert.match(ok, /v0\.1\.0/);
  assert.match(ok, /1 working, 0 waiting on you/);
  assert.match(ok, /AI model: chosen for you — the first AI program that is ready does the work \(change it below\)\./,
    "no primary choice is “Choose for me”, not “nothing works”");
  assert.match(agent.modelsText({ primary: null, stages: { tailor: { provider: "codex", model: "gpt" } } }),
    /^AI model — Tailoring: codex · gpt; every other step: chosen for you/);
  assert.match(ok, /Job Hound &lt;data&gt;/);
  const phone = agent.statusHTML({ ok: true, health: { version: "0.1.0", models: { primary: { provider: "claude", model: "sonnet", effort: "high" }, stages: {} } } });
  assert.doesNotMatch(phone, /kept on this computer/, "no data folder on a phone");
  assert.match(phone, /AI model for every step: claude · sonnet \(high\)/);
  assert.match(agent.modelsText({ primary: { provider: "claude", model: "sonnet" }, stages: { discover: { provider: "claude", model: "sonnet" }, tailor: { provider: "codex", model: "gpt", effort: "low" } } }),
    /^AI model: claude · sonnet · Tailoring: codex · gpt \(low\)$/);
  const unpaired = agent.statusHTML({ ok: false, reason: "unpaired" });
  assert.match(unpaired, /isn't paired/);
  assert.match(unpaired, /href="\/pair"/);
  assert.match(agent.statusHTML({ ok: false, reason: "unreachable" }), /Can't reach Job Hound on your computer/);
  // A window on the computer that Job Hound did not let in: open it again, no pairing link.
  const locked = agent.statusHTML({ ok: false, reason: "locked" });
  assert.match(locked, /This window isn't let in to Job Hound any more\. Tap “This window isn't let in” at the top to open it again, or open Job Hound with npm run open, then try again\./);
  assert.doesNotMatch(locked, /href=/);
});

test("a panel that couldn't load says why: a phone is offered the pairing link, a window that isn't let in is told to open Job Hound again", () => {
  const LOCKED = "Job Hound on this computer only answers browsers and programs it let in. Open it from the Job Hound app, or run npm run open where it was started.";
  const locked = agent.loadFailedHTML(Object.assign(new Error(LOCKED), { status: 401, locked: true }));
  assert.match(locked, /Couldn't load agent settings\./);
  assert.match(locked, /This window isn't let in to Job Hound any more\. Tap “This window isn't let in” at the top to open it again, or open Job Hound with npm run open, then try again\./);
  assert.doesNotMatch(locked, /href=|Pair this device/);
  const unpaired = agent.loadFailedHTML(Object.assign(new Error("This device is not paired with Job Hound yet."), { status: 401, needsPairing: true }));
  assert.match(unpaired, /This device is not paired with Job Hound yet\./);
  assert.match(unpaired, /<a href="\/pair">Pair this device<\/a>/);
  const other = agent.loadFailedHTML(new Error("Something <broke>."));
  assert.match(other, /Something &lt;broke&gt;\./);
  assert.doesNotMatch(other, /href=/);
});

test("the status line says so, in the server's words, while a scheduled search waits for an AI model", () => {
  const reason = "No AI program is ready <yet>. The search is due and starts by itself as soon as a model can be reached.";
  const held = agent.statusHTML({ ok: true, health: { version: "0.1.0", models: null, schedule: { needsModel: true, reason, started: false, checkedAt: "" } } });
  assert.match(held, /<p class="hint warn">No AI program is ready &lt;yet&gt;\. The search is due/);
  // Any other outcome of the scheduler's check is not news for this line.
  for (const schedule of [{ needsModel: false, reason: "The search is not due yet." }, { needsModel: true, reason: "" }, null, "x"]) {
    assert.doesNotMatch(agent.statusHTML({ ok: true, health: { version: "0.1.0", schedule } }), /hint warn/, JSON.stringify(schedule));
  }
});

test("the status line is drawn again when a task changes state, not on every progress line", async () => {
  const { emit } = await import("../web/js/util.js");
  const status = { innerHTML: "" };
  const before = globalThis.document.getElementById;
  try {
    globalThis.document.getElementById = id => (id === "agStatus" ? status : null);
    server.health = { ok: true, version: "0.1.0", trusted: true, models: null, schedule: { needsModel: true, reason: "No AI program is ready yet." } };
    emit("task", { id: "t-sched-1", kind: "search", state: "queued" });
    await settle();
    assert.match(status.innerHTML, /No AI program is ready yet\./);
    // The scheduler started the search once a provider came: the line follows.
    server.health = { ...server.health, schedule: { needsModel: false, reason: "The search was due." } };
    const calls = server.healthCalls;
    emit("task", { id: "t-sched-1", kind: "search", state: "running" });
    await settle();
    assert.doesNotMatch(status.innerHTML, /hint warn/);
    assert.equal(server.healthCalls, calls + 1);
    emit("task", { id: "t-sched-1", kind: "search", state: "running", progress: [{ line: "Reading boards" }] });
    await settle();
    assert.equal(server.healthCalls, calls + 1, "the same state again asks nothing");
  } finally { globalThis.document.getElementById = before; server.health = null; }
});

test("a section that fails to load, build or wire costs one sentence, not the panel", async () => {
  const sections = await agent.loadSections(async file => {
    if (file === "./providers.js") throw new SyntaxError("Unexpected token");
    return { phoneSection: () => ({ html: `<div class="agsection" id="ph-x">Phone</div>`, wire: () => { throw new Error("no element"); } }) };
  });
  assert.equal(sections.length, 2);
  const prov = sections.find(s => s.key === "providers");
  assert.match(prov.html, /AI providers &amp; models/);
  assert.match(prov.html, /couldn't be shown/);
  const phone = sections.find(s => s.key === "phone");
  assert.match(phone.html, /id="ph-x"/);
  const slot = { innerHTML: phone.html };
  agent.wireSections(sections, { querySelector: sel => (sel === '[data-agsec="phone"]' ? slot : null) });
  assert.match(slot.innerHTML, /Phones and other computers/);
  assert.match(slot.innerHTML, /couldn't be shown/);
  // the real files, when their owner has written them, are mounted the same way
  const real = await agent.loadSections();
  assert.equal(real.length, 2);
});

test("the panel: new sections in their places, the browser choice, no day or time, and recent runs with the new counters", () => {
  const sections = [
    { key: "providers", title: "AI providers & models", html: "<div id=\"pv-root\">P</div>", wire: null },
    { key: "phone", title: "Phones and other computers", html: "<div id=\"ph-root\">F</div>", wire: null }
  ];
  const html = agent.panelHTML({}, true, agent.normAgent(null), { runs: [{ date: "2026-12-08", added: 2, deprecated: 1, verified: 5, to_review: 1, resurrected: 3, review_deferred: 4, notes: "n" }] },
    [{ name: "Resume.docx", path: "Resume.docx", size: 20480 }], sections);
  assert.match(html, /id="agEnabled" aria-label="Scheduled search" >/, "off until switched on");
  assert.doesNotMatch(html, /id="agDay"|id="agTime"|type="time"|Save schedule/);
  assert.match(html, /<option value="biweekly" >Every two weeks<\/option>/);
  assert.match(html, /A search starts when one is due and Job Hound is running on your computer\./);
  assert.match(html, /id="pfBrowser"/);
  assert.match(html, /<option value="msedge" >Microsoft Edge<\/option>/);
  assert.match(html, /3 restored/);
  assert.match(html, /4 held back/);
  assert.match(html, /20 KB/);
  const iRuns = html.indexOf("Recent runs"), iProv = html.indexOf('id="pv-root"'), iAdv = html.indexOf("agadv"), iPhone = html.indexOf('id="ph-root"');
  assert.ok(iRuns < iProv && iProv < iAdv && iAdv < iPhone, "Providers after the search, Phones and other computers last");
  assert.doesNotMatch(html, /bridge|npm|sign in|Claude plan|Supabase/i);
});

test("the panel opens Setup, right under the status line; the starter profile assumes no citizenship or clearance", () => {
  const html = agent.panelHTML({}, true, agent.normAgent(null), { runs: [] }, [], []);
  assert.match(html, /<h3>Setup<\/h3>/);
  assert.match(html, /<button class="btn" id="agSetup" type="button">Open setup<\/button>/);
  const iStatus = html.indexOf('id="agStatus"'), iSetup = html.indexOf('id="agSetup"'), iApply = html.indexOf("<h3>Applying</h3>");
  assert.ok(iStatus < iSetup && iSetup < iApply, "Setup sits between the status line and Applying");
  assert.doesNotMatch(html, /us_person|itar_eligible|clearance/, "the starter template shown for an empty profile asks nothing it hasn't asked");
});

test("an upload is marked as the resume (or CV) when its name says so and none is marked yet", async () => {
  const kv = await import("../web/js/kv.js");
  const sent = [];
  const plain = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith("/api/documents/") && init.method === "PUT") { sent.push(decodeURIComponent(String(url))); return json(200, { ok: true }); }
    return plain(url, init);
  };
  try {
    kv.setPrefs({ sources: { resume: "", cv: "" } });
    assert.equal(await agent.uploadDocument({ name: "My Resume 2026.docx" }), "resume");
    assert.equal(kv.getPrefs().sources.resume, "My Resume 2026.docx");
    assert.equal(await agent.uploadDocument({ name: "Resume v2.docx" }), "", "one is marked already: left to the user");
    assert.equal(kv.getPrefs().sources.resume, "My Resume 2026.docx");
    assert.equal(await agent.uploadDocument({ name: "cv.pdf" }), "cv");
    assert.equal(await agent.uploadDocument({ name: "cover letter.docx" }), "");
    assert.deepEqual(sent, ["/api/documents/My Resume 2026.docx", "/api/documents/Resume v2.docx", "/api/documents/cv.pdf", "/api/documents/cover letter.docx"]);
  } finally { globalThis.fetch = plain; }
});

test("no 'bridge', 'npm start', sign-in or Supabase wording, and no base64, left in the agent files", () => {
  const files = ["bridge", "apply", "applyui", "addrole", "cleanup", "agent", "engage"];
  const banned = /agent bridge|the bridge|bridge (?:isn't|is) running|npm start|npm install|npx claude|sign in|signed in|Supabase|Claude plan|127\.0\.0\.1|8787|syncClient|syncSession|toBase64|\bb64\b|config\.js|run-agent|run-status/i;
  for (const f of files) {
    const src = fs.readFileSync(new URL(`../web/js/${f}.js`, import.meta.url), "utf8");
    const hit = src.split("\n").findIndex(l => banned.test(l));
    assert.equal(hit, -1, `${f}.js line ${hit + 1}: ${src.split("\n")[hit]}`);
  }
});
