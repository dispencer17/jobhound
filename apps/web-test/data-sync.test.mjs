// sync.js: the sync loop against Job Hound on this computer (a fake one here).
// Run: node --test "apps/web-test/data-*.test.mjs"
import { test, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

// ---------- browser stand-ins (before any app module loads) ----------
const ls = new Map();
globalThis.localStorage = {
  getItem: k => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => ls.set(k, String(v)),
  removeItem: k => ls.delete(k),
  clear: () => ls.clear()
};
const chip = {
  dataset: {}, textContent: "", title: "", listeners: {},
  addEventListener(t, f) { this.listeners[t] = f; },
  removeEventListener(t) { delete this.listeners[t]; },
  click() { this.listeners.click?.(); }
};
globalThis.document = {
  getElementById: id => (id === "syncchip" ? chip : null),
  addEventListener: () => {}, hidden: false, querySelectorAll: () => []
};
const assigned = [];
globalThis.location = { assign: url => assigned.push(url) };

const sync = await import("../web/js/sync.js");
const st = await import("../web/js/state.js");
const { NEVER_EDITED_ISO } = await import("../web/js/seed.js");
const { on } = await import("../web/js/util.js");
const { api, connectionState, serverHealth, pageHeaders, feedUrl } = await import("../web/js/api.js");

// ---------- a fake Job Hound: the data routes, with the store's rules ----------
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const DAY = 24 * 60 * 60 * 1000;
// What Job Hound answers a window on the computer it did not let in.
const LOCKED = "Job Hound on this computer only answers browsers and programs it let in. Open it from the Job Hound app, or run npm run open where it was started.";
// A page token as the open page stores it (two data folders' tokens, newest first).
const TOKENS = `1.2f438455.1797508800.${"6a".repeat(32)} 1.9c0ffee1.1797512400.${"b7".repeat(32)}`;

function fakeServer() {
  const srv = { jobs: new Map(), settings: new Map(), calls: [], mode: "ok", refuse: new Set(), beforeReply: null };
  // The store: a stamp more than a day ahead becomes "now"; strictly newer wins.
  const stampOf = s => (!s || Date.parse(s) > Date.now() + DAY ? new Date().toISOString() : s);
  srv.fetch = async (url, init = {}) => {
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    srv.calls.push({ url, method, body, headers: init.headers });
    if (srv.mode === "down") throw new TypeError("Failed to fetch");
    if (url === "/api/health") {
      return reply(200, srv.mode === "unpaired" ? { ok: true, needsPairing: true }
        : srv.mode === "locked" ? { ok: true, app: "job-hound", api: 2, locked: true } : { ok: true, version: "test" });
    }
    if (srv.mode === "unpaired") return reply(401, { ok: false, error: "This device is not paired with Job Hound yet.", needsPairing: true });
    if (srv.mode === "locked") return reply(401, { ok: false, error: LOCKED, locked: true });
    if (srv.mode === "broken") return reply(500, { ok: false, error: "Something broke inside Job Hound." });
    if (srv.beforeReply) await srv.beforeReply({ url, method, body });
    if (url === "/api/jobs" && method === "GET") return reply(200, { ok: true, rows: [...srv.jobs.values()] });
    if (url === "/api/jobs" && method === "POST") {
      const applied = [], skipped = [];
      for (const r of body.rows) {
        if (srv.refuse.has(r.id)) return reply(400, { ok: false, error: `Job row "${r.id}" has an updated_at that is not a timestamp.` });
        const stamp = stampOf(r.updated_at);
        const stored = srv.jobs.get(r.id);
        if (stored && !(stamp > stored.updated_at)) { skipped.push(r.id); continue; }
        const row = { id: r.id, payload: r.payload, updated_at: stamp, deleted: !!r.deleted };
        srv.jobs.set(r.id, row);
        applied.push(row);
      }
      return reply(200, { ok: true, applied, skipped });
    }
    if (url === "/api/settings") return reply(200, { ok: true, rows: [...srv.settings.values()] });
    if (url.startsWith("/api/settings/")) {
      const key = decodeURIComponent(url.slice("/api/settings/".length));
      if (method === "GET") return reply(200, { ok: true, row: srv.settings.get(key) || null });
      const stamp = stampOf(body.updated_at);
      const stored = srv.settings.get(key);
      if (stored && !(stamp > stored.updated_at)) return reply(200, { ok: true, applied: false, row: stored });
      const row = { key, payload: body.payload, updated_at: stamp };
      srv.settings.set(key, row);
      return reply(200, { ok: true, applied: true, row });
    }
    return reply(404, { ok: false, error: "no such route" });
  };
  srv.posts = () => srv.calls.filter(c => c.method !== "GET");
  return srv;
}

class FakeES {
  static CLOSED = 2;
  static all = [];
  constructor(url) { this.url = url; this.readyState = 0; this.listeners = {}; FakeES.all.push(this); }
  addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
  send(t, data = {}) { if (t === "hello") this.readyState = 1; for (const fn of this.listeners[t] || []) fn({ type: t, data: JSON.stringify(data) }); }
  fail() { this.readyState = FakeES.CLOSED; for (const fn of this.listeners.error || []) fn({ type: "error" }); }
  close() { this.readyState = FakeES.CLOSED; }
}

// Let every pending promise and immediate callback run (the fake answers at once).
const settle = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };

let srv;
beforeEach(() => {
  ls.clear();
  st.loadState();
  FakeES.all.length = 0;
  assigned.length = 0;
  srv = fakeServer();
});
afterEach(() => sync.stopSync());

async function connect() {
  await sync.initSync({ fetch: srv.fetch, EventSource: FakeES });
  FakeES.all.at(-1).send("hello", { reconnect: false, lastEventId: null, latest: 0 });
  await settle();
}

// ---------- tests ----------
test("before Job Hound answers there is no session; the first hello pulls, emits 'session' once and applies the server's rows", async () => {
  srv.jobs.set("r1", { id: "r1", payload: { company: "Remote Co", role: "Engineer" }, updated_at: "2026-12-09T10:00:00.000Z", deleted: false });
  let sessions = 0;
  on("session", () => sessions++);
  await sync.initSync({ fetch: srv.fetch, EventSource: FakeES });
  assert.equal(sync.syncSession(), null);
  assert.equal(chip.textContent, "Connecting…");
  assert.equal(FakeES.all.length, 1);
  assert.equal(FakeES.all[0].url, "/api/events");

  FakeES.all[0].send("hello", {});
  await settle();
  assert.deepEqual(sync.syncSession(), { user: { id: "local", email: "" } });
  assert.equal(sessions, 1);
  assert.equal(st.getJob("r1")?.company, "Remote Co");
  assert.ok(srv.calls.some(c => c.method === "GET" && c.url === "/api/jobs"));
  assert.ok(srv.calls.some(c => c.method === "GET" && c.url === "/api/settings"));
  // A new install has no weights until the user chooses: every factor weighs
  // the same, and nothing is pushed on the first load.
  assert.ok(!srv.settings.has("weights"), "no weights are pushed to an empty Job Hound");
  assert.equal(chip.textContent, "✓ Saved");
  assert.equal(chip.dataset.kind, "synced");

  FakeES.all[0].send("hello", { reconnect: true });
  await settle();
  assert.equal(sessions, 1, "'session' is emitted once, not on every reconnect");
  assert.equal(srv.calls.filter(c => c.url === "/api/jobs" && c.method === "GET").length, 2, "every hello re-pulls");
});

// An older version of the app filled in default weights and
// saved them with the never-edited stamp. In data brought over from it, that row
// is what the user has been ranking by; a new browser takes it (and the
// walk-through offers to keep it), and pushes nothing back.
test("weights an older version saved with the never-edited stamp are taken by a new browser, and not pushed back", async () => {
  srv.settings.set("weights", { key: "weights", payload: { weights: { comp: 9, schools: 3 } }, updated_at: NEVER_EDITED_ISO });
  assert.equal(st.weightsChosen(), false);
  await connect();
  assert.deepEqual(st.state.weights, { comp: 9, schools: 3 });
  assert.equal(st.weightsChosen(), true, "they count as the user's");
  assert.ok(!srv.posts().some(c => c.url === "/api/settings/weights"), "nothing is pushed");
  st.loadState();
  assert.deepEqual(st.state.weights, { comp: 9, schools: 3 }, "kept when the page loads again");
});

test("weights chosen in this browser are not replaced by a row with the never-edited stamp", async () => {
  st.setWeights({ comp: 2 });
  srv.settings.set("weights", { key: "weights", payload: { weights: { comp: 9 } }, updated_at: NEVER_EDITED_ISO });
  await connect();
  assert.equal(st.state.weights.comp, 2);
});

test("changes on the live feed are applied: a job, the weights, a kv row", async () => {
  await connect();
  const es = FakeES.all[0];
  let remote = 0;
  on("remote-change", () => remote++);
  es.send("job", { id: "f1", payload: { company: "Feed Co", role: "R" }, updated_at: "2026-12-09T12:00:00.000Z", deleted: false });
  es.send("setting", { key: "weights", payload: { weights: { comp: 2 } }, updated_at: "2099-01-01T00:00:00.000Z" });
  es.send("setting", { key: "apply_prefs", payload: { docs: "tailored" }, updated_at: "2099-01-01T00:00:00.000Z" });
  assert.equal(st.getJob("f1")?.company, "Feed Co");
  assert.equal(st.state.weights.comp, 2);
  assert.ok(remote >= 2);
  const { kvGet } = await import("../web/js/kv.js");
  assert.equal(kvGet("apply_prefs").docs, "tailored");
});

test("the feed's providers and task events are passed on to the rest of the app (no second connection)", async () => {
  await connect();
  const seen = [];
  on("providers", e => seen.push(["providers", e.detail]));
  on("task", e => seen.push(["task", e.detail]));
  FakeES.all[0].send("providers", { changed: "catalog" });
  FakeES.all[0].send("task", { id: "t9", kind: "search", state: "running" });
  assert.deepEqual(seen, [["providers", { changed: "catalog" }], ["task", { id: "t9", kind: "search", state: "running" }]]);
  assert.equal(FakeES.all.length, 1);
});

test("a change to phone access on the feed goes on the bus as 'remote-setting' with its payload, so an open Phone access section updates at once", async () => {
  await connect();
  const seen = [];
  on("remote-setting", e => seen.push(e.detail));
  FakeES.all[0].send("setting", { key: "remote", payload: { enabled: true, bind: "lan" }, updated_at: "2026-12-09T12:00:00.000Z" });
  FakeES.all[0].send("setting", { key: "agent", payload: { enabled: true }, updated_at: "2026-12-09T12:00:01.000Z" });
  FakeES.all[0].send("setting", { key: "remote", payload: { enabled: false, bind: "tailscale" }, updated_at: "2026-12-09T12:00:02.000Z" });
  assert.deepEqual(seen, [{ enabled: true, bind: "lan" }, { enabled: false, bind: "tailscale" }]);
  assert.equal(FakeES.all.length, 1, "no second connection");
});

test("a job Job Hound refuses with a 400 leaves the queue with a console line and does not block the rows behind it", async () => {
  const bad = st.addJob({ company: "Bad Co", role: "A", link: "https://example.test/a" });
  const good = st.addJob({ company: "Good Co", role: "B", link: "https://example.test/b" });
  st.setWeight("comp", 6);
  srv.refuse.add(bad.id);
  const warn = mock.method(console, "warn", () => {});
  try {
    await connect();
  } finally { warn.mock.restore(); }
  assert.ok(srv.jobs.has(good.id), "the row behind it was saved");
  assert.ok(!srv.jobs.has(bad.id));
  assert.equal(st.getDirty().jobs[bad.id], undefined, "out of the queue");
  assert.equal(st.getDirty().jobs[good.id], undefined);
  assert.ok(srv.settings.has("weights"), "the settings behind it were saved too");
  const line = warn.mock.calls.map(c => c.arguments.join(" ")).join("\n");
  assert.match(line, /updated_at that is not a timestamp/);
  assert.match(line, new RegExp(bad.id));
  assert.equal(chip.textContent, "✓ Saved");
});

test("when Job Hound stores a job under another stamp, that stamp is adopted (no re-push on the next connect)", async () => {
  const j = st.addJob({ company: "Clock Co", role: "Skewed", link: "https://example.test/c" });
  j.updated_at = "2099-06-01T00:00:00.000Z";            // a device clock far ahead
  st.saveLocal(false);
  await connect();
  const stored = srv.jobs.get(j.id);
  assert.ok(stored, "saved");
  assert.notEqual(stored.updated_at, "2099-06-01T00:00:00.000Z");
  assert.equal(st.getJob(j.id).updated_at, stored.updated_at);
  assert.equal(st.getDirty().jobs[j.id], undefined);
  const posts = srv.posts().length;
  FakeES.all[0].send("hello", { reconnect: true });
  await settle();
  assert.equal(srv.posts().length, posts, "nothing pushed again");
});

test("an edit made while its save is on the way stays queued and goes out next", async () => {
  await connect();
  const j = st.addJob({ company: "Busy Co", role: "R", link: "https://example.test/busy" });
  let once = true;
  srv.beforeReply = ({ url, method }) => {
    if (once && url === "/api/jobs" && method === "POST") { once = false; st.updateJob(j.id, { notes: "typed meanwhile" }); }
  };
  await sync.flush();
  await settle();
  await sync.flush();
  await settle();
  assert.equal(srv.jobs.get(j.id)?.payload.notes, "typed meanwhile");
  assert.equal(st.getDirty().jobs[j.id], undefined);
});

test("a pull that lands while a push is on its way: everything ends saved, nothing left queued, no error", async () => {
  await connect();
  const { putApplication, kvHasDirty } = await import("../web/js/kv.js");
  const j = st.addJob({ company: "Race Co", role: "R", link: "https://example.test/race" });
  putApplication(j.id, { stage: "queued" });
  let release;
  const gate = new Promise(r => { release = r; });
  srv.beforeReply = async ({ url, method }) => { if (url === "/api/jobs" && method === "POST") await gate; };
  const pushing = sync.flush();
  await settle();
  FakeES.all[0].send("hello", { reconnect: true });     // the feed reconnects meanwhile: a full pull
  await settle();
  release();
  await pushing;
  await settle();
  srv.beforeReply = null;
  await sync.flush();
  await settle();
  assert.ok(srv.jobs.has(j.id));
  assert.ok(srv.settings.get("applications")?.payload.items[j.id]);
  assert.deepEqual(st.getDirty().jobs, {});
  assert.equal(kvHasDirty(), false);
  assert.equal(chip.textContent, "✓ Saved");
});

test("pushing does not wait on navigator.onLine: Job Hound is on this machine", async () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { onLine: false }, configurable: true, writable: true });
  try {
    await connect();
    const j = st.addJob({ company: "Offline Co", role: "R", link: "https://example.test/off" });
    await sync.flush();
    await settle();
    assert.ok(srv.jobs.has(j.id));
  } finally {
    if (saved) Object.defineProperty(globalThis, "navigator", saved); else delete globalThis.navigator;
  }
});

test("a weights save Job Hound skips (it holds newer weights) takes the stored row", async () => {
  await sync.initSync({ fetch: srv.fetch, EventSource: FakeES });
  srv.settings.set("weights", { key: "weights", payload: { weights: { comp: 9 } }, updated_at: "2026-12-09T12:00:00.000Z" });
  st.state.weights.comp = 1;
  st.state.weightsUpdatedAt = "2026-12-09T11:00:00.000Z";
  st.markWeightsDirty();
  await sync.flush();
  assert.equal(st.state.weights.comp, 9);
  assert.equal(st.state.weightsUpdatedAt, "2026-12-09T12:00:00.000Z");
  assert.equal(st.getDirty().weights, false);
});

test("the chip: can't reach Job Hound, then a phone that isn't paired (a tap opens /pair), then back to saved", async () => {
  srv.mode = "down";
  await sync.initSync({ fetch: srv.fetch, EventSource: FakeES });
  FakeES.all[0].fail();                       // the browser gave up on the feed
  await settle();
  assert.equal(chip.textContent, "Can't reach Job Hound — retrying");
  assert.equal(chip.dataset.kind, "offline");
  assert.equal(sync.syncSession(), null);

  srv.mode = "unpaired";
  chip.click();                               // not paired-yet: a tap only tries again
  await settle();
  assert.equal(chip.textContent, "This phone isn't paired — tap to pair");
  assert.equal(chip.dataset.kind, "unpaired");
  assert.deepEqual(assigned, []);
  chip.click();
  assert.deepEqual(assigned, ["/pair"]);

  srv.mode = "ok";
  FakeES.all.at(-1).send("hello", {});
  await settle();
  assert.equal(chip.textContent, "✓ Saved");
  assert.deepEqual(sync.syncSession(), { user: { id: "local", email: "" } });
});

test("the chip follows api.js too: another part of the app finding the phone unpaired shows on it", async () => {
  await connect();
  assert.equal(chip.textContent, "✓ Saved");
  const saved = globalThis.fetch;
  globalThis.fetch = async () => reply(401, { ok: false, error: "This device is not paired with Job Hound yet.", needsPairing: true });
  try { await api("/api/settings/profile").catch(() => {}); } finally { globalThis.fetch = saved; }
  assert.equal(chip.textContent, "This phone isn't paired — tap to pair");
  globalThis.fetch = async () => reply(200, { ok: true, row: null });
  try { await api("/api/settings/profile"); } finally { globalThis.fetch = saved; }
  assert.equal(chip.textContent, "✓ Saved");
});

test("the page token the open page stored goes with every request api() makes, and none when none is stored", async () => {
  const seen = [];
  const saved = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => { seen.push({ url, headers: init.headers }); return reply(200, { ok: true, row: null }); };
  try {
    await api("/api/settings/profile");
    ls.set("jh-page", TOKENS);
    await api("/api/settings/profile");
    await api("/api/tasks", { body: { kind: "search" } });
    await api("/api/documents/Resume.docx", { method: "PUT", raw: "bytes" });
    await api("/api/documents/Resume.docx", { blob: true }).catch(() => {});
  } finally { globalThis.fetch = saved; }
  assert.deepEqual(seen[0].headers, {}, "nothing stored: no header");
  assert.deepEqual(seen[1].headers, { "X-Job-Hound-Page": TOKENS });
  assert.deepEqual(seen[2].headers, { "X-Job-Hound-Page": TOKENS, "Content-Type": "application/json" });
  assert.equal(seen[3].headers["X-Job-Hound-Page"], TOKENS);
  assert.equal(seen[4].headers["X-Job-Hound-Page"], TOKENS, "a document fetched as a Blob carries it too");
  assert.deepEqual(pageHeaders(), { "X-Job-Hound-Page": TOKENS });
  assert.equal(feedUrl(), `/api/events?page=${encodeURIComponent(TOKENS)}`);
  ls.delete("jh-page");
  assert.deepEqual(pageHeaders(), {});
  assert.equal(feedUrl(), "/api/events");
});

test("the sync loop's own requests and its feed carry the token", async () => {
  ls.set("jh-page", TOKENS);
  await connect();
  assert.equal(FakeES.all[0].url, `/api/events?page=${encodeURIComponent(TOKENS)}`);
  assert.ok(srv.calls.length >= 2);
  for (const c of srv.calls) assert.equal(c.headers?.["X-Job-Hound-Page"], TOKENS, `${c.method} ${c.url}`);
});

test("api.js: a locked answer is an ApiError with locked, the connection is 'locked', and health that says locked is no health", async () => {
  await connect();
  srv.mode = "locked";
  const saved = globalThis.fetch;
  globalThis.fetch = srv.fetch;
  try {
    await assert.rejects(api("/api/jobs"), e => e.status === 401 && e.locked === true && e.needsPairing === false && e.message === LOCKED);
    assert.equal(connectionState(), "locked");
    assert.equal(chip.dataset.kind, "locked");
    srv.mode = "ok";
    await api("/api/settings/profile");
    assert.equal(connectionState(), "ok");
    srv.mode = "locked";
    assert.equal(await serverHealth(true), null);
    assert.equal(connectionState(), "locked", "health that says locked reports it too");
  } finally { globalThis.fetch = saved; }
});

test("a window Job Hound did not let in: the chip says so, a tap goes to /open, and an edit waits queued until it is let in again", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await connect();
    const j = st.addJob({ company: "Locked Co", role: "R", link: "https://example.test/locked" });
    srv.mode = "locked";
    const err = mock.method(console, "error", () => {});
    try { await sync.flush(); } finally { err.mock.restore(); }
    assert.equal(err.mock.callCount(), 0, "not reported as a failure to save");
    assert.equal(chip.dataset.kind, "locked");
    assert.equal(chip.textContent, "This window isn't let in — tap to try again");
    assert.equal(chip.title, "Job Hound only answers windows it opened itself. If this stays, open Job Hound again from its app or with npm run open.");
    assert.equal(st.getDirty().jobs[j.id], true, "the edit is kept, queued");
    assert.equal(srv.jobs.has(j.id), false);

    // The feed is refused too (the browser gives up on it), and the check
    // that follows finds the same.
    FakeES.all.at(-1).fail();
    await settle();
    assert.equal(chip.dataset.kind, "locked");

    chip.click();
    assert.deepEqual(assigned, ["/open"], "a tap asks Job Hound to open this window again");

    // Let in again (the shell's fresh ticket, or the browser opened again):
    // the feed's reopen gets through, and the full pull that follows saves
    // what waited.
    srv.mode = "ok";
    const before = FakeES.all.length;
    mock.timers.tick(2000);
    assert.equal(FakeES.all.length, before + 1, "the feed was opened again");
    FakeES.all.at(-1).send("hello", {});
    await settle();
    assert.equal(chip.textContent, "✓ Saved");
    assert.ok(srv.jobs.has(j.id), "the waiting edit reached Job Hound");
    assert.deepEqual(st.getDirty().jobs, {});
  } finally { mock.timers.reset(); }
});

test("a one-off 'can't reach' from elsewhere in the app is checked again, so the chip doesn't stay wrong", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await connect();
    const saved = globalThis.fetch;
    globalThis.fetch = async () => { throw new TypeError("Failed to fetch"); };
    try { await api("/api/health").catch(() => {}); } finally { globalThis.fetch = saved; }
    assert.equal(chip.textContent, "Can't reach Job Hound — retrying");
    mock.timers.tick(5000);                       // Job Hound answered all along (the feed never dropped)
    await settle();
    assert.equal(chip.textContent, "✓ Saved");
    assert.ok(srv.calls.some(c => c.url === "/api/health"));
  } finally { mock.timers.reset(); }
});

test("Job Hound answering with an error shows 'Couldn't save — retrying' with its sentence, and keeps the edit queued", async () => {
  await connect();
  const j = st.addJob({ company: "Err Co", role: "R", link: "https://example.test/err" });
  srv.mode = "broken";
  const err = mock.method(console, "error", () => {});
  try { await sync.flush(); } finally { err.mock.restore(); }
  assert.equal(chip.textContent, "Couldn't save — retrying");
  assert.equal(chip.dataset.kind, "error");
  assert.match(chip.title, /Something broke inside Job Hound\./);
  assert.equal(st.getDirty().jobs[j.id], true);
});

test("sync.js loads nothing from another host and has no sign-in, account or online gate left in it", () => {
  const src = readFileSync(new URL("../web/js/sync.js", import.meta.url), "utf8");
  const code = src.split("\n").filter(l => !l.trim().startsWith("//")).join("\n");
  for (const gone of ["https://", "cdn.", "config.js", "createClient", "login", "adoptUser", "navigator.onLine", "signOut", "user_id"]) {
    assert.ok(!code.includes(gone), `sync.js still has "${gone}"`);
  }
});

test("every name another module imports from ./sync.js is still exported", () => {
  const dir = new URL("../web/js/", import.meta.url);
  const missing = [];
  for (const f of readdirSync(dir).filter(f => f.endsWith(".js"))) {
    const src = readFileSync(new URL(f, dir), "utf8");
    for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']\.\/sync\.js["']/g)) {
      for (const name of m[1].split(",").map(s => s.trim().split(/\s+as\s+/)[0]).filter(Boolean)) {
        if (typeof sync[name] !== "function") missing.push(`${f}: ${name}`);
      }
    }
  }
  assert.deepEqual(missing, []);
});

test("config.js is gone and nothing in my layer imports it", () => {
  const dir = new URL("../web/js/", import.meta.url);
  assert.ok(!readdirSync(dir).includes("config.js"));
  for (const f of ["sync.js", "kv.js", "state.js", "onboarding.js", "profile.js", "review.js", "render.js", "local-client.js"]) {
    assert.ok(!readFileSync(new URL(f, dir), "utf8").includes("config.js"), f);
  }
});

// ---------- a window let in again while its feed stayed up ----------
// The feed of a browser that was let in can stay connected after the pass it
// opened with stopped working (its cookie was cleared, say), so no reconnect
// tells the chip anything. These are the other ways the chip learns it.

// The feed reports an error but the browser is retrying it by itself: it is
// not closed, so no reopen is scheduled.
function feedHiccup() {
  const es = FakeES.all.at(-1);
  for (const fn of es.listeners.error || []) fn({ type: "error" });
}

test("locked while the feed stays up: Job Hound is asked again every few seconds, and the chip comes back once the window is let in", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await connect();
    const feeds = FakeES.all.length;
    srv.mode = "locked";
    feedHiccup();
    await settle();
    assert.equal(chip.dataset.kind, "locked");
    const healthChecks = () => srv.calls.filter(c => c.url === "/api/health").length;
    let seen = healthChecks();

    for (let round = 0; round < 2; round++) {    // still not let in: asked, and asked again later
      mock.timers.tick(10000);
      await settle();
      assert.ok(healthChecks() > seen, `asked again (round ${round + 1})`);
      assert.equal(chip.dataset.kind, "locked");
      seen = healthChecks();
    }

    srv.mode = "ok";                             // let in again, from another tab or the app
    mock.timers.tick(10000);
    await settle();
    assert.ok(healthChecks() > seen);
    assert.equal(chip.textContent, "✓ Saved");
    assert.equal(FakeES.all.length, feeds, "the feed that stayed up is kept");
    seen = healthChecks();

    mock.timers.tick(60000);                     // back in: no more asking
    await settle();
    assert.equal(healthChecks(), seen);
  } finally { mock.timers.reset(); }
});

test("locked: a new page token stored by another tab tries again at once", async () => {
  const page = new EventTarget();
  globalThis.window = page;
  try {
    await connect();
    srv.mode = "locked";
    feedHiccup();
    await settle();
    assert.equal(chip.dataset.kind, "locked");
    const j = st.addJob({ company: "Waiting Co", role: "R", link: "https://example.test/waiting" });
    await sync.flush();
    assert.equal(st.getDirty().jobs[j.id], true);

    // Another tab of this browser went through Job Hound's open page.
    srv.mode = "ok";
    ls.set("jh-page", TOKENS);
    page.dispatchEvent(Object.assign(new Event("storage"), { key: "jh-page", oldValue: null, newValue: TOKENS }));
    await settle();
    assert.equal(chip.textContent, "✓ Saved");
    assert.ok(srv.jobs.has(j.id), "what waited was saved");
    assert.equal(srv.calls.at(-1).headers?.["X-Job-Hound-Page"], TOKENS, "with the new token");
  } finally {
    sync.stopSync();
    delete globalThis.window;
  }
});

test("locked, with nothing left to push (another tab saved it): a save asks Job Hound again, so the chip doesn't stay wrong", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await connect();
    const j = st.addJob({ company: "Shared Co", role: "R", link: "https://example.test/shared" });
    srv.mode = "locked";
    await sync.flush();
    assert.equal(chip.dataset.kind, "locked");

    // Another tab, let in again, saved the same edit from the shared queue.
    srv.mode = "ok";
    const row = st.getJob(j.id);
    srv.jobs.set(j.id, { id: j.id, payload: {}, updated_at: row.updated_at, deleted: false });
    st.clearDirtyJob(j.id, row.updated_at);

    await sync.flush();
    await settle();
    assert.equal(chip.textContent, "✓ Saved");
  } finally { mock.timers.reset(); }
});

test("locked in a tab still on the old localhost address: the chip's title says so, and that what was not saved stays in that page", async () => {
  globalThis.location.hostname = "localhost";
  try {
    await connect();
    srv.mode = "locked";
    feedHiccup();
    await settle();
    assert.equal(chip.dataset.kind, "locked");
    assert.equal(chip.title, "This page is on an old address (localhost) that Job Hound no longer answers. Tap to open Job Hound at its new address. An edit made here that was not saved yet stays in this page only.");
    globalThis.location.hostname = "127.0.0.1";
    sync.stopSync();
    await connect();
    srv.mode = "locked";
    feedHiccup();
    await settle();
    assert.match(chip.title, /^Job Hound only answers windows it opened itself\./, "at the address Job Hound uses, the usual words");
  } finally { delete globalThis.location.hostname; }
});
