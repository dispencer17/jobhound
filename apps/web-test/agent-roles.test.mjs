// addrole.js, cleanup.js and applyui.js against a fake Job Hound and a tiny
// stand-in for the page:
//   · a lookup started anywhere is followed anywhere, finishes once, and a
//     task Job Hound lost is simply looked up again (three tries, then a sentence)
//   · neither the lookup nor the cleanup sends the profile (Job Hound reads its own)
//   · "dismissed" entries written from here carry the posting's link
//   · an unpaired phone is told to pair and nothing is queued; a window on the
//     computer that Job Hound did not let in is told to open it again instead
//   · documents are previewed and downloaded from blob: addresses, fetched
//     with this window's page token; the app opens no /api address itself
// Run: node --test "apps/web-test/agent-*.test.mjs"
import { test, mock } from "node:test";
import assert from "node:assert/strict";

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

// ---- just enough of a page: every id exists, and handlers can be fired ----
const els = new Map();
function makeEl(id = "") {
  const handlers = {};
  return {
    id, innerHTML: "", textContent: "", className: "", value: "", disabled: false, hidden: false, checked: false, dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, focus() {}, setAttribute() {}, removeAttribute() {}, appendChild() {},
    addEventListener(type, fn) { (handlers[type] ||= []).push(fn); },
    fire(type, ev = {}) { return Promise.all((handlers[type] || []).map(fn => fn({ target: this, ...ev }))); },
    querySelector: () => null, querySelectorAll: () => []
  };
}
const el = id => { if (!els.has(id)) els.set(id, makeEl(id)); return els.get(id); };
let checkboxes = [];
globalThis.document = {
  getElementById: el, addEventListener() {}, hidden: false, body: { appendChild() {} }, createElement: () => makeEl(),
  querySelectorAll: sel => (sel.startsWith("#clList input") ? checkboxes.filter(c => !sel.includes(":checked") || c.checked) : [])
};
mock.timers.enable({ apis: ["setTimeout"] });

// ---- a fake Job Hound ----
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const RESTARTED = "Job Hound restarted while this was in progress. Nothing was submitted after that point — start it again from the app.";
const LOCKED = "Job Hound on this computer only answers browsers and programs it let in. Open it from the Job Hound app, or run npm run open where it was started.";
const server = { paired: true, locked: false, tasks: new Map(), posts: [], inputs: [], settings: new Map(), docs: new Map(), seen: [], n: 0 };
globalThis.fetch = async (url, init = {}) => {
  const method = init.method || "GET";
  const p = new URL(String(url), "http://localhost").pathname;
  server.seen.push({ method, path: p, headers: { ...(init.headers || {}) } });
  if (p === "/api/health") {
    if (server.locked) return json(200, { ok: true, app: "job-hound", api: 2, locked: true });
    return json(200, server.paired ? { ok: true, version: "0.1.0", capabilities: ["tasks", "addrole", "cleanup", "tailor", "apply"], trusted: true } : { ok: true, needsPairing: true });
  }
  if (server.locked) return json(401, { ok: false, error: LOCKED, locked: true });
  if (!server.paired) return json(401, { ok: false, error: "This device is not paired with Job Hound yet.", needsPairing: true });
  if (p.startsWith("/api/documents/") && method === "GET") {
    const path = p.slice("/api/documents/".length).split("/").map(decodeURIComponent).join("/");
    if (!server.docs.has(path)) return json(404, { ok: false, error: "That document does not exist." });
    const type = path.endsWith(".html") ? "text/html; charset=utf-8" : "application/octet-stream";
    return new Response(server.docs.get(path), { status: 200, headers: { "Content-Type": type } });
  }
  const sm = /^\/api\/settings\/([\w-]+)$/.exec(p);
  if (sm && method === "GET") return json(200, { ok: true, row: server.settings.get(sm[1]) || null });
  if (sm && method === "PUT") {
    const row = { key: sm[1], payload: JSON.parse(init.body).payload, updated_at: new Date().toISOString() };
    server.settings.set(sm[1], row);
    return json(200, { ok: true, row });
  }
  if (p === "/api/tasks" && method === "GET") return json(200, { ok: true, tasks: [...server.tasks.values()] });
  if (p === "/api/tasks" && method === "POST") {
    const body = JSON.parse(init.body);
    server.posts.push(body);
    server.beforePost?.(body);   // another window, at the same moment
    // With sendsAlready, a second start of the same kind on the same role is
    // answered with the task under way, as Job Hound's tasks route does.
    if (server.sendsAlready && body.job?.id) {
      const same = [...server.tasks.values()].find(t => t.kind === body.kind && t.job?.id === body.job.id && ["queued", "running", "waiting"].includes(t.state));
      if (same) return json(200, { ok: true, task: same, already: true });
    }
    const id = `${body.kind}-${++server.n}`;
    const task = body.kind === "cleanup"
      ? { id, kind: "cleanup", job: {}, state: "done", result: { suggestions: [], summary: "Looks tidy." } }
      : { id, kind: body.kind, job: { id: body.job?.id || "" }, state: "queued", createdAt: new Date().toISOString() };
    server.tasks.set(id, task);
    return json(202, { ok: true, task });
  }
  const im = /^\/api\/tasks\/([\w-]+)\/input$/.exec(p);
  if (im && method === "POST") {
    const t = server.tasks.get(im[1]);
    if (!t) return json(404, { ok: false, error: "no such task" });
    server.inputs.push({ id: im[1], body: JSON.parse(init.body) });
    return json(200, { ok: true, task: { ...t, state: "running", waiting: null } });
  }
  const m = /^\/api\/tasks\/([\w-]+)$/.exec(p);
  if (m) return server.tasks.has(m[1]) ? json(200, { ok: true, task: server.tasks.get(m[1]) }) : json(404, { ok: false, error: "no such task" });
  return json(404, { ok: false, error: "There is nothing at that address." });
};

const state = await import("../web/js/state.js");
const kv = await import("../web/js/kv.js");
const bridge = await import("../web/js/bridge.js");
const addrole = await import("../web/js/addrole.js");
const cleanup = await import("../web/js/cleanup.js");
const applyui = await import("../web/js/applyui.js");
state.loadState();

const lookupTask = (id, jobId, result) => server.tasks.set(id, { id, kind: "addrole", job: { id: jobId }, state: "done", createdAt: new Date().toISOString(), result });

test("a lookup started on another device is followed here, and finishing it twice changes nothing", async () => {
  await bridge.bridgeHealth(true);
  const job = state.addJob({ id: "look1", company: "—", role: "—", link: "https://example.test/look1", fit: addrole.PENDING_FIT });
  lookupTask("addrole-x", job.id, { job: { company: "Initech", role: "Process Engineer", loc: "Columbus, OH", fit: "Good fit.", scores: { rolefit: 7 }, tech: ["Excel"] }, closed: false });
  kv.putLookup(job.id, { url: job.link, stage: "working", device: "d-another-device", taskId: "addrole-x", userFields: [] });
  const stale = structuredClone(kv.getLookup(job.id));
  await addrole.pump();
  const j = state.getJob(job.id);
  assert.equal(j.company, "Initech");
  assert.equal(j.role, "Process Engineer");
  assert.equal(j.scores.rolefit, 7);
  assert.equal(kv.getLookup(job.id).stage, "done");
  assert.equal(kv.getLookup(job.id).doneTaskId, "addrole-x");
  const after = structuredClone(state.getJob(job.id));
  const lookAfter = structuredClone(kv.getLookup(job.id));
  addrole.finish(stale, server.tasks.get("addrole-x"));
  assert.deepEqual(state.getJob(job.id), after);
  assert.deepEqual(kv.getLookup(job.id), lookAfter);
});

test("a lookup Job Hound lost is looked up again — three tries, then a plain sentence on the role", async () => {
  await bridge.bridgeHealth(true);
  server.posts.length = 0;
  const job = state.addJob({ id: "look2", company: "—", role: "—", link: "https://example.test/look2", fit: addrole.PENDING_FIT });
  kv.putLookup(job.id, { url: job.link, stage: "working", taskId: "addrole-gone", userFields: [] });
  await addrole.pump();
  assert.equal(kv.getLookup(job.id).stage, "queued");
  assert.equal(kv.getLookup(job.id).tries, 1);
  await addrole.pump();                                   // starts it again
  const sent = server.posts.at(-1);
  assert.deepEqual(sent, { kind: "addrole", job: { id: job.id, link: job.link }, url: job.link }, "no profile: Job Hound reads its own");
  const second = kv.getLookup(job.id).taskId;
  server.tasks.set(second, { id: second, kind: "addrole", job: { id: job.id }, state: "failed", error: RESTARTED });
  await addrole.pump();                                   // restarted → looked up again
  assert.equal(kv.getLookup(job.id).stage, "queued");
  assert.equal(kv.getLookup(job.id).tries, 2);
  await addrole.pump();
  server.tasks.delete(kv.getLookup(job.id).taskId);
  await addrole.pump();                                   // lost a third time → reported
  const lk = kv.getLookup(job.id);
  assert.equal(lk.stage, "failed");
  assert.match(state.getJob(job.id).fit, /^Your agent couldn't read this posting \(Job Hound on your computer lost track of it more than once\)\. You can fill in the details in its card\.$/);
});

test("a lookup another window already started is adopted, not started twice", async () => {
  await bridge.bridgeHealth(true);
  server.posts.length = 0;
  const job = state.addJob({ id: "look3", company: "—", role: "—", link: "https://example.test/look3" });
  server.tasks.set("addrole-phone", { id: "addrole-phone", kind: "addrole", job: { id: job.id }, state: "running", createdAt: new Date().toISOString() });
  kv.putLookup(job.id, { url: job.link, stage: "queued", userFields: [] });
  await addrole.pump();
  assert.equal(server.posts.length, 0);
  assert.equal(kv.getLookup(job.id).taskId, "addrole-phone");
});

test("a lookup Job Hound answers with `already` (another window started it a moment ago) is followed, not failed or started twice", async () => {
  await bridge.bridgeHealth(true);
  server.posts.length = 0;
  server.sendsAlready = true;
  const job = state.addJob({ id: "look6", company: "—", role: "—", link: "https://example.test/look6", fit: addrole.PENDING_FIT });
  kv.putLookup(job.id, { url: job.link, stage: "queued", userFields: [] });
  // The other window's task appears after this window read the list.
  server.beforePost = () => server.tasks.set("addrole-other", { id: "addrole-other", kind: "addrole", job: { id: job.id }, state: "running", createdAt: new Date().toISOString() });
  try {
    await addrole.pump();
    const lk = kv.getLookup(job.id);
    assert.deepEqual([lk.stage, lk.taskId, lk.error || ""], ["working", "addrole-other", ""]);
    assert.equal(server.posts.length, 1);
    assert.equal([...server.tasks.values()].filter(t => t.job?.id === job.id).length, 1, "one lookup on Job Hound");
    // …and it finishes like any other.
    lookupTask("addrole-other", job.id, { job: { company: "Initech", role: "Process Engineer", scores: { rolefit: 6 } } });
    await addrole.pump();
    assert.equal(kv.getLookup(job.id).stage, "done");
    assert.equal(state.getJob(job.id).company, "Initech");
  } finally { server.sendsAlready = false; server.beforePost = null; }
});

test("a start Job Hound answers without naming a task is reported in a sentence, not a crash", async () => {
  await bridge.bridgeHealth(true);
  const saved = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => (String(url) === "/api/tasks" && init.method === "POST" ? json(200, { ok: true }) : saved(url, init));
  try {
    const job = state.addJob({ id: "look7", company: "—", role: "—", link: "https://example.test/look7", fit: addrole.PENDING_FIT });
    kv.putLookup(job.id, { url: job.link, stage: "queued", userFields: [] });
    await addrole.pump();
    const lk = kv.getLookup(job.id);
    assert.equal(lk.stage, "failed");
    assert.equal(lk.error, "Job Hound didn't say which task it started. Try again.");
  } finally { globalThis.fetch = saved; }
});

test("a window that wasn't listening doesn't fill a role in again, or start a lookup another window took", async () => {
  await bridge.bridgeHealth(true);
  server.posts.length = 0;
  const later = new Date(Date.now() + 60000).toISOString();
  // The phone slept through the lookup; the computer recorded it (and the user has edited the role since).
  const job = state.addJob({ id: "look4", company: "—", role: "—", link: "https://example.test/look4", fit: addrole.PENDING_FIT });
  lookupTask("addrole-s", job.id, { job: { company: "Initech", role: "Engineer", scores: { rolefit: 6 } } });
  kv.putLookup(job.id, { url: job.link, stage: "working", taskId: "addrole-s", userFields: [] });
  const theirs = { jobId: job.id, url: job.link, stage: "done", taskId: "addrole-s", doneTaskId: "addrole-s", userFields: [], updatedAt: later };
  // A second role: queued on this phone's old copy, already taken by the computer.
  const job2 = state.addJob({ id: "look5", company: "—", role: "—", link: "https://example.test/look5" });
  kv.putLookup(job2.id, { url: job2.link, stage: "queued", userFields: [] });
  server.tasks.set("addrole-t", { id: "addrole-t", kind: "addrole", job: { id: job2.id }, state: "running", createdAt: "2026-01-01T00:00:00Z" });
  const theirs2 = { jobId: job2.id, url: job2.link, stage: "working", taskId: "addrole-t", userFields: [], updatedAt: later };
  server.settings.set("lookups", { key: "lookups", updated_at: later, payload: { items: { [job.id]: theirs, [job2.id]: theirs2 } } });
  const before = structuredClone(state.getJob(job.id));
  try {
    await addrole.pump();
    assert.deepEqual(kv.getLookup(job.id), theirs);
    assert.deepEqual(state.getJob(job.id), before, "the role isn't written from the old copy");
    assert.deepEqual(kv.getLookup(job2.id), theirs2);
    assert.deepEqual(server.posts, [], "no second lookup");
  } finally { server.settings.delete("lookups"); }
});

test("the add-a-role line: ready, unpaired (pair, with the link) or unreachable — never 'bridge' or 'npm'", () => {
  assert.match(addrole.statusLine({ ok: true }, true), /Your agent will fill in the details/);
  const unpaired = addrole.statusLine({ ok: false, reason: "unpaired" }, false);
  assert.match(unpaired, /isn't paired/);
  assert.match(unpaired, /href="\/pair"/);
  assert.match(addrole.statusLine({ ok: false, reason: "unreachable" }, false), /Can't reach Job Hound on your computer\./);
  for (const s of [unpaired, addrole.statusLine({ ok: false, reason: "unreachable" }, false), addrole.statusLine({ ok: true }, false)]) {
    assert.doesNotMatch(s, /bridge|npm|sign in/i);
  }
});

test("cleanup asks the agent without the profile, and archiving logs the posting's link", async () => {
  await bridge.bridgeHealth(true);
  server.posts.length = 0;
  server.settings.delete("decisions");
  const job = state.addJob({ id: "clean1", company: "Hooli", role: "Analyst", link: "https://example.test/clean1", status: "Rejected" });
  await cleanup.openCleanup();
  await Promise.resolve();
  for (let i = 0; i < 20 && !server.posts.some(b => b.kind === "cleanup"); i++) await new Promise(r => setImmediate(r));
  const asked = server.posts.find(b => b.kind === "cleanup");
  assert.ok(asked, "the cleanup task was started");
  assert.equal("profile" in asked, false);
  assert.ok(asked.roles.some(r => r.id === job.id));
  checkboxes = [{ checked: true, dataset: { id: job.id } }];
  await el("clGo").fire("click");
  for (let i = 0; i < 20 && !server.settings.get("decisions"); i++) await new Promise(r => setImmediate(r));
  const items = server.settings.get("decisions")?.payload?.items || [];
  const entry = (Array.isArray(items) ? items : Object.values(items)).find(d => d.id === job.id);
  assert.ok(entry, "the decision was logged");
  assert.equal(entry.decision, "dismissed");
  assert.equal(entry.link, "https://example.test/clean1");
  assert.equal(state.getJob(job.id).listing, "deprecated");
  assert.match(cleanup.judge({ status: "Not applied", match: 60, rolefit: 6, ageDays: 5, opens: 1, clicks: 0, idleDays: 20, notes: false, stars: 0, deadline: "", deadlinePassed: false, verifiedDaysAgo: 60, agentWork: "", tailored: false }, 3).reason,
    /^Posting not checked for 60 days/);
});

test("archiving from the low-fit dialog logs the link too", async () => {
  server.settings.delete("decisions");
  const job = state.addJob({ id: "arch1", company: "Vandelay", role: "Importer", link: "https://example.test/arch1" });
  applyui.archiveRole(job, "not a fit", ["low-fit"]);
  for (let i = 0; i < 20 && !server.settings.get("decisions"); i++) await new Promise(r => setImmediate(r));
  const items = server.settings.get("decisions")?.payload?.items || [];
  const entry = (Array.isArray(items) ? items : Object.values(items)).find(d => d.id === job.id);
  assert.equal(entry?.link, "https://example.test/arch1");
});

test("an unpaired phone is told to pair when it asks to apply or tailor, and nothing is queued", async () => {
  server.paired = false;
  await bridge.bridgeHealth(true);
  try {
    const job = state.addJob({ id: "pair1", company: "Acme", role: "Engineer", link: "https://example.test/pair1" });
    await applyui.openApplyDialog(job.id);
    assert.match(el("modalbox").innerHTML, /Pair this device first/);
    assert.match(el("modalbox").innerHTML, /href="\/pair"/);
    assert.equal(kv.getApplication(job.id), null);
    el("modalbox").innerHTML = "";
    await applyui.openTailorDialog(job.id);
    assert.match(el("modalbox").innerHTML, /Pair this device first/);
    assert.equal(kv.getApplication(job.id), null);
  } finally {
    server.paired = true;
    await bridge.bridgeHealth(true);
  }
});

test("a window Job Hound did not let in is told to open it again, never to pair, when it asks to apply, tailor, add a role or clean up; nothing is queued", async () => {
  server.locked = true;
  await bridge.bridgeHealth(true);
  const LET_IN = /This window isn't let in to Job Hound any more\. Tap “This window isn't let in” at the top to open it again, or open Job Hound with npm run open, then try again\./;
  try {
    const job = state.addJob({ id: "lock1", company: "Acme", role: "Engineer", link: "https://example.test/lock1", status: "Rejected" });
    el("modalbox").innerHTML = "";
    await applyui.openApplyDialog(job.id);
    assert.match(el("modalbox").innerHTML, LET_IN);
    assert.doesNotMatch(el("modalbox").innerHTML, /href="\/pair"|Pair this device/);
    assert.equal(kv.getApplication(job.id), null);
    el("modalbox").innerHTML = "";
    await applyui.openTailorDialog(job.id);
    assert.match(el("modalbox").innerHTML, LET_IN);
    assert.equal(kv.getApplication(job.id), null);

    const line = addrole.statusLine({ ok: false, reason: "locked" }, false);
    assert.match(line, LET_IN);
    assert.match(line, /The role is added now/);
    assert.doesNotMatch(line, /href=|paired|npm start|127\.0\.0\.1|8787/);
    assert.match(applyui.agentLine({ ok: false, reason: "locked" }), LET_IN);

    el("clAgent").innerHTML = "";
    await cleanup.openCleanup();
    for (let i = 0; i < 20 && !LET_IN.test(el("clAgent").innerHTML); i++) await new Promise(r => setImmediate(r));
    assert.match(el("clAgent").innerHTML, LET_IN);
    assert.equal(server.posts.some(b => b.kind === "cleanup" && b.roles?.some(r => r.id === job.id)), false, "nothing was asked of the agent");
  } finally {
    server.locked = false;
    await bridge.bridgeHealth(true);
  }
});

// Documents reach the page through api() (with this window's page token) and
// are shown or saved from blob: addresses. An /api address handed to the
// browser itself (a frame, a link, a new window) would go without the token.
const TOKEN = `1.2f438455.1797508800.${"6a".repeat(32)}`;
function fakeDoc() {
  const made = [];
  const doc = {
    made,
    body: { appendChild() {} },
    createElement(tag) {
      const e = { tag, attrs: {}, className: "", setAttribute(k, v) { this.attrs[k] = String(v); }, click() { this.clicked = true; }, remove() { this.removed = true; } };
      made.push(e);
      return e;
    }
  };
  return doc;
}
function fakeUrls() {
  const urls = { blobs: [], revoked: [] };
  urls.createObjectURL = b => { urls.blobs.push(b); return `blob:made-up/${urls.blobs.length}`; };
  urls.revokeObjectURL = u => { urls.revoked.push(u); };
  return urls;
}
const fakePane = () => ({ innerHTML: "<p>Loading…</p>", children: [], appendChild(c) { this.children.push(c); } });

test("a preview is a sandboxed frame on a blob: address fetched with the page token; the previous address is let go, and a late one is dropped", async () => {
  server.docs.set("tailored/2026-12-09 Acme/Resume.html", "<p>Resume preview</p>");
  localStorage.setItem("jh-page", TOKEN);
  server.seen.length = 0;
  try {
    const doc = fakeDoc(), urls = fakeUrls(), pane = fakePane();
    const preview = applyui.createPreview(pane, { doc, urls });
    assert.equal(await preview.show("tailored/2026-12-09 Acme/Resume.html", "Resume preview"), true);
    const frame = pane.children[0];
    assert.equal(frame.tag, "iframe");
    assert.equal(frame.attrs.sandbox, "", "no scripts, no forms, no navigation, an origin of its own");
    assert.equal(frame.attrs.title, "Resume preview");
    assert.equal(frame.src, "blob:made-up/1");
    assert.equal(pane.innerHTML, "", "the loading line made way for the frame");
    assert.equal(await urls.blobs[0].text(), "<p>Resume preview</p>");
    assert.deepEqual(server.seen.map(s => `${s.method} ${s.path}`), ["GET /api/documents/tailored/2026-12-09%20Acme/Resume.html"]);
    assert.equal(server.seen[0].headers["X-Job-Hound-Page"], TOKEN);

    // The preview changes: the address shown before is let go.
    await preview.show("tailored/2026-12-09 Acme/Resume.html", "Resume preview");
    assert.equal(pane.children.at(-1).src, "blob:made-up/2");
    assert.deepEqual(urls.revoked, ["blob:made-up/1"]);
    preview.clear();
    assert.deepEqual(urls.revoked, ["blob:made-up/1", "blob:made-up/2"]);

    // A preview still loading when another is chosen never lands.
    let finishSlow;
    const slow = new Promise(r => { finishSlow = r; });
    const pane2 = fakePane(), urls2 = fakeUrls();
    const p2 = applyui.createPreview(pane2, { doc, urls: urls2, get: path => (path === "slow" ? slow : Promise.resolve(new Blob(["fast"], { type: "text/html" }))) });
    const late = p2.show("slow", "CV preview");
    assert.equal(await p2.show("fast", "Resume preview"), true);
    finishSlow(new Blob(["slow"], { type: "text/html" }));
    assert.equal(await late, false);
    assert.equal(pane2.children.length, 1);
    assert.equal(urls2.blobs.length, 1, "the late one was never given an address");
    assert.equal(await urls2.blobs[0].text(), "fast");

    // One that cannot be fetched says so through the dialog (it throws) and
    // lets the old address go.
    const p3 = applyui.createPreview(fakePane(), { doc, urls: urls2 });
    await assert.rejects(p3.show("tailored/missing.html", "x"), e => e.status === 404);
  } finally { localStorage.removeItem("jh-page"); }
});

test("a download is fetched with the page token and saved from a blob: address under its name, through the browser's own download", async () => {
  server.docs.set("tailored/2026-12-09 Acme/Resume.docx", "docx bytes");
  localStorage.setItem("jh-page", TOKEN);
  server.seen.length = 0;
  try {
    const doc = fakeDoc(), urls = fakeUrls();
    await applyui.saveDocument("tailored/2026-12-09 Acme/Resume.docx", "Resume – Acme.docx", { doc, urls });
    const a = doc.made.at(-1);
    assert.equal(a.tag, "a");
    assert.equal(a.href, "blob:made-up/1");
    assert.equal(a.download, "Resume – Acme.docx");
    assert.equal(a.clicked, true);
    assert.equal(await urls.blobs[0].text(), "docx bytes");
    assert.equal(server.seen[0].path, "/api/documents/tailored/2026-12-09%20Acme/Resume.docx");
    assert.equal(server.seen[0].headers["X-Job-Hound-Page"], TOKEN);
    // A missing name falls back to the file's own.
    await applyui.saveDocument("tailored/2026-12-09 Acme/Resume.docx", "", { doc, urls });
    assert.equal(doc.made.at(-1).download, "Resume.docx");
  } finally { localStorage.removeItem("jh-page"); }
});

test("the tailored documents dialog previews and downloads through blob: addresses and opens no window", async () => {
  server.docs.set("tailored/2026-12-09 Acme/Resume.html", "<p>Resume preview</p>");
  server.docs.set("tailored/2026-12-09 Acme/Resume.docx", "docx bytes");
  const job = state.addJob({ id: "blob1", company: "Acme", role: "Engineer", link: "https://example.test/blob1" });
  kv.putApplication(job.id, { intent: "tailor", stage: "tailored", taskId: "tailor-b", docs: { status: "approved", taskId: "tailor-b", createdAt: "2026-12-09T15:00:00.000Z", folder: "f", files: [
    { kind: "resume", name: "Resume.docx", path: "tailored/2026-12-09 Acme/Resume.docx" },
    { kind: "resume-preview", name: "Resume.html", path: "tailored/2026-12-09 Acme/Resume.html" }
  ] } });
  const box = el("modalbox");
  const parts = {};
  box.querySelector = sel => (parts[sel] ||= makeEl());
  const appended = [];
  const pane = el("dvPane");
  pane.appendChild = c => appended.push(c);
  const doc = fakeDoc();
  const plainCreate = globalThis.document.createElement;
  globalThis.document.createElement = tag => doc.createElement(tag);
  const opened = [];
  globalThis.window = { open: (...args) => { opened.push(args); return null; } };
  localStorage.setItem("jh-page", TOKEN);
  server.seen.length = 0;
  try {
    await applyui.openAgentDialog(job.id);
    for (let i = 0; i < 20 && !appended.length; i++) await new Promise(r => setImmediate(r));
    const frame = appended[0];
    assert.ok(frame, "the preview frame was put in the pane");
    assert.equal(frame.tag, "iframe");
    assert.equal(frame.attrs.sandbox, "");
    assert.match(frame.src, /^blob:/);
    assert.doesNotMatch(box.innerHTML, /\/api\//, "no /api address in the dialog");

    await parts[".agdl"].fire("click", { target: { closest: () => ({ dataset: { dl: "tailored/2026-12-09 Acme/Resume.docx", name: "Resume.docx" } }) } });
    for (let i = 0; i < 20 && !doc.made.some(e => e.tag === "a" && e.clicked); i++) await new Promise(r => setImmediate(r));
    const a = doc.made.find(e => e.tag === "a" && e.clicked);
    assert.ok(a, "the download went through an anchor");
    assert.match(a.href, /^blob:/);
    assert.equal(a.download, "Resume.docx");
    assert.deepEqual(opened, [], "no window was opened");
    assert.ok(server.seen.length >= 2);
    for (const s of server.seen) assert.equal(s.headers["X-Job-Hound-Page"], TOKEN, `${s.method} ${s.path}`);
  } finally {
    box.querySelector = () => null;
    delete pane.appendChild;
    globalThis.document.createElement = plainCreate;
    delete globalThis.window;
    localStorage.removeItem("jh-page");
  }
});

test("a submit the user never approved in Job Hound is shown as a warning everywhere, not as 'Submitted'", async () => {
  const job = state.addJob({ id: "na1", company: "Acme", role: "Engineer", link: "https://example.test/na1" });
  const applied = { at: "2026-12-09T15:03:00.000Z", taskId: "apply-na", outcome: "submitted", notApproved: true, summary: "Submitted.", files: [], notSaved: [] };
  kv.putApplication(job.id, { intent: "apply", stage: "submitted", taskId: "apply-na", doneTaskId: "apply-na", applied, choices: { docs: "original", reviewApp: true } });
  const warn = /Submitted without your approval in Job Hound/;
  // the status dialog
  applyui.openAgentDialog(job.id);
  const dialog = el("modalbox").innerHTML;
  assert.match(dialog, warn);
  assert.match(dialog, /employer's site/);
  assert.doesNotMatch(dialog, /<p>Submitted · /, "never the plain line of an approved submit");
  // the documents dialog, which a submitted record with tailored documents opens instead
  kv.putApplication(job.id, { docs: { status: "approved", taskId: "tailor-na", createdAt: "2026-12-09T14:00:00.000Z", files: [] } });
  // (the stand-in page has no tab strip to wire, so the dialog stops after drawing itself)
  await Promise.resolve(applyui.openAgentDialog(job.id)).catch(() => {});
  assert.match(el("modalbox").innerHTML, /Tailored documents/);
  assert.match(el("modalbox").innerHTML, warn);
  // the role's own section
  assert.match(applyui.kitHTML(state.getJob(job.id)), warn);
  // "Needs your input", until the user clears it
  const row = applyui.agentInboxItems().find(x => x.r.jobId === job.id);
  assert.ok(row, "listed in Needs your input");
  assert.match(applyui.agentInboxRow(row), /never approved in Job Hound/);
  assert.match(applyui.agentInboxRow(row), /data-ag="dismiss"/);
  // and a toast, once
  el("agtoast").innerHTML = "";
  applyui.noticeWaiting();
  assert.match(el("agtoast").innerHTML, /never approved in Job Hound/);
  el("agtoast").innerHTML = "";
  applyui.noticeWaiting();
  assert.doesNotMatch(el("agtoast").innerHTML, /never approved/, "said once per browser session");

  // An ordinary submit: none of that.
  const ok = state.addJob({ id: "na2", company: "Acme", role: "Engineer", link: "https://example.test/na2" });
  kv.putApplication(ok.id, { intent: "apply", stage: "submitted", taskId: "apply-ok", applied: { ...applied, taskId: "apply-ok", notApproved: undefined } });
  applyui.openAgentDialog(ok.id);
  assert.match(el("modalbox").innerHTML, /<p>Submitted · /);
  assert.doesNotMatch(el("modalbox").innerHTML, warn);
  assert.equal(applyui.agentInboxItems().some(x => x.r.jobId === ok.id), false);
  kv.putApplication(job.id, { hidden: true });
  assert.equal(applyui.agentInboxItems().some(x => x.r.jobId === job.id), false, "Dismiss clears it from the inbox");
});

// A dialog's buttons are new elements each time it opens, as on a page: the
// old dialog's handlers must not fire with the new one's.
async function openDialog(jobId) {
  for (const id of [...els.keys()]) if (!["modalbox", "overlay", "agtoast"].includes(id)) els.delete(id);
  await applyui.openAgentDialog(jobId);
}

test("a dialog left open answers only the question it showed: after the record moved on, its button is refused with a sentence", async () => {
  await bridge.bridgeHealth(true);
  server.inputs.length = 0;
  const job = state.addJob({ id: "stale1", company: "Acme", role: "Engineer", link: "https://example.test/stale1" });
  const review = (since, salary) => ({ type: "review-application", since, summary: "Filled in.", fields: [{ label: "Salary", value: salary }] });
  server.tasks.set("apply-T1", { id: "apply-T1", kind: "apply", job: { id: job.id }, state: "waiting", waiting: review("S1", "$85,000") });
  kv.putApplication(job.id, { intent: "apply", stage: "waiting", taskKind: "apply", taskId: "apply-T1", waiting: review("S1", "$85,000"), choices: { reviewApp: true } });
  await openDialog(job.id);
  assert.match(el("modalbox").innerHTML, /\$85,000/);
  // Meanwhile, elsewhere: Apply was started again, and the new form waits for review.
  server.tasks.set("apply-T2", { id: "apply-T2", kind: "apply", job: { id: job.id }, state: "waiting", waiting: review("S2", "$95,000") });
  kv.putApplication(job.id, { stage: "waiting", taskId: "apply-T2", waiting: review("S2", "$95,000") });
  await el("arApprove").fire("click");
  assert.deepEqual(server.inputs, [], "no approval reached either task");
  assert.match(el("modalbox").innerHTML, /changed in another window/);
  // The same for a question the dialog showed that was answered elsewhere.
  kv.putApplication(job.id, { stage: "waiting", waiting: { type: "question", question: "Notice period?", since: "Q1" } });
  await openDialog(job.id);
  kv.putApplication(job.id, { stage: "working", waiting: null });
  el("aqAnswer").value = "Two weeks";
  await el("aqSend").fire("click");
  assert.deepEqual(server.inputs, []);
  assert.match(el("modalbox").innerHTML, /changed in another window/);
  // Opened afresh, the current review is answered, to its own task.
  kv.putApplication(job.id, { stage: "waiting", taskId: "apply-T2", waiting: review("S2", "$95,000") });
  await openDialog(job.id);
  assert.match(el("modalbox").innerHTML, /\$95,000/);
  await el("arApprove").fire("click");
  assert.deepEqual(server.inputs, [{ id: "apply-T2", body: { type: "review-application", decision: "approve", since: "S2" } }]);
});

test("the tailored documents dialog approves only the set it showed", async () => {
  const job = state.addJob({ id: "stale2", company: "Acme", role: "Engineer", link: "https://example.test/stale2" });
  const set = n => ({ taskId: `tailor-${n}`, createdAt: `2026-12-09T15:0${n}:00.000Z`, status: "draft", folder: "f", files: [], strategy: `strategy ${n}` });
  kv.putApplication(job.id, { intent: "tailor", stage: "review-docs", taskId: "tailor-1", docs: set(1), choices: { docs: "tailored", reviewDocs: true } });
  const box = el("modalbox");
  box.querySelector = () => makeEl();          // the tabs and download strip, so the dialog wires its buttons
  try {
    await openDialog(job.id);
    assert.match(box.innerHTML, /strategy 1/);
    // Revised in another window: a new set waits for review.
    kv.putApplication(job.id, { taskId: "tailor-2", docs: set(2) });
    await el("dvApprove").fire("click");
    assert.equal(kv.getApplication(job.id).docs.status, "draft", "the set nobody looked at is not approved");
    assert.match(box.innerHTML, /changed in another window/);
    await openDialog(job.id);
    await el("dvApprove").fire("click");
    assert.equal(kv.getApplication(job.id).docs.status, "approved");
    assert.equal(kv.getApplication(job.id).stage, "tailored");
  } finally {
    box.querySelector = () => null;
  }
});

test("the apply dialog's line and the 'not saved' notice speak plainly and escape what Job Hound wrote", async () => {
  const ready = applyui.agentLine({ ok: true }, { applying: true });
  assert.match(ready, /Job Hound is ready\. The form opens in (Chrome|Edge) on your computer\./);
  assert.match(applyui.agentLine({ ok: false, reason: "unreachable" }), /Can't reach Job Hound on your computer\. This waits in the queue/);
  const note = applyui.notSavedHTML([{ name: "Cover <letter>.docx", error: "That document is open in another program…" }]);
  assert.match(note, /One file wasn't saved to your documents/);
  assert.match(note, /Cover &lt;letter&gt;\.docx — That document is open in another program…/);
  assert.equal(applyui.notSavedHTML([]), "");
  const job = state.addJob({ id: "ok1", company: "Acme", role: "Engineer", link: "https://example.test/ok1" });
  await applyui.openTailorDialog(job.id);
  assert.match(el("modalbox").innerHTML, /Job Hound is ready/);
  assert.doesNotMatch(el("modalbox").innerHTML.replace(/<[^>]*>/g, ""), /bridge|npm/i, "the words a user reads");
});
