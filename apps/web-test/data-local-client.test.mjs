// local-client.js: the same-origin stand-in the sync loop talks to.
// Run: node --test "apps/web-test/data-*.test.mjs"
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// Nothing may be looked up at import time: import with every browser global missing.
delete globalThis.EventSource;
const savedFetch = globalThis.fetch;
globalThis.fetch = undefined;
const { createLocalClient } = await import("../web/js/local-client.js");
globalThis.fetch = savedFetch;

// ---------- fakes ----------
const reply = (status, body, { json = true } = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => { if (!json) throw new SyntaxError("not json"); return body; }
});

function fakeFetch(route) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const call = { url, method: init.method || "GET", body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers };
    calls.push(call);
    return route(call);
  };
  fn.calls = calls;
  return fn;
}

class FakeES {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static all = [];
  constructor(url) {
    this.url = url;
    this.readyState = FakeES.CONNECTING;
    this.listeners = {};
    this.closed = false;
    FakeES.all.push(this);
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  send(type, data) {
    if (type === "hello") this.readyState = FakeES.OPEN;
    for (const fn of this.listeners[type] || []) fn({ type, data: data === undefined ? "" : JSON.stringify(data) });
  }
  fail({ closed = false } = {}) {
    this.readyState = closed ? FakeES.CLOSED : FakeES.CONNECTING;
    for (const fn of this.listeners.error || []) fn({ type: "error" });
  }
  close() { this.closed = true; this.readyState = FakeES.CLOSED; }
}

// ---------- tables ----------
test("select('*') on jobs and settings are thenables that resolve { data: rows, error: null }", async () => {
  const jobs = [{ id: "a", payload: { company: "Acme" }, updated_at: "2026-12-09T10:00:00.000Z", deleted: false }];
  const settings = [{ key: "weights", payload: { weights: {} }, updated_at: "2026-12-09T10:00:00.000Z" }];
  const fetch = fakeFetch(c => reply(200, c.url === "/api/jobs" ? { ok: true, rows: jobs } : { ok: true, rows: settings }));
  const sb = createLocalClient({ fetch });
  const [j, s] = await Promise.all([sb.from("jobs").select("*"), sb.from("settings").select("*")]);
  assert.deepEqual(j, { data: jobs, error: null });
  assert.deepEqual(s, { data: settings, error: null });
  assert.deepEqual(fetch.calls.map(c => `${c.method} ${c.url}`).sort(), ["GET /api/jobs", "GET /api/settings"]);
});

test("settings .eq('key', k).maybeSingle() reads that one setting; a missing one is data: null", async () => {
  const fetch = fakeFetch(c => reply(200, c.url.endsWith("/decisions")
    ? { ok: true, row: { key: "decisions", payload: { items: [1] }, updated_at: "2026-12-09T10:00:00.000Z" } }
    : { ok: true, row: null }));
  const sb = createLocalClient({ fetch });
  const hit = await sb.from("settings").select("payload").eq("key", "decisions").maybeSingle();
  assert.deepEqual(hit.data.payload, { items: [1] });
  assert.equal(hit.data.updated_at, "2026-12-09T10:00:00.000Z");
  assert.equal(hit.error, null);
  const miss = await sb.from("settings").select("*").eq("key", "a b/c").maybeSingle();
  assert.deepEqual(miss, { data: null, error: null });
  assert.equal(fetch.calls[1].url, "/api/settings/a%20b%2Fc");
});

test("a job upsert POSTs { rows: [row] } and carries what the server stored", async () => {
  const sent = { id: "a", payload: { company: "Acme" }, updated_at: "2099-01-01T00:00:00.000Z", deleted: false };
  const stored = { ...sent, updated_at: "2026-12-09T10:00:00.000Z" };
  const fetch = fakeFetch(() => reply(200, { ok: true, applied: [stored], skipped: [] }));
  const sb = createLocalClient({ fetch });
  const r = await sb.from("jobs").upsert(sent, { onConflict: "user_id,id" });
  assert.equal(r.error, null);
  assert.equal(r.applied, true);
  assert.deepEqual(r.row, stored);
  assert.deepEqual(fetch.calls[0], { url: "/api/jobs", method: "POST", body: { rows: [sent] }, headers: { "Content-Type": "application/json" } });
});

test("a job the server skips (it holds one as new) is success, not an error", async () => {
  const fetch = fakeFetch(() => reply(200, { ok: true, applied: [], skipped: ["a"] }));
  const r = await createLocalClient({ fetch }).from("jobs").upsert({ id: "a", payload: {}, updated_at: "2026-01-01T00:00:00.000Z" });
  assert.equal(r.error, null);
  assert.equal(r.applied, false);
  assert.equal(r.row, null);
  assert.deepEqual(r.skipped, ["a"]);
});

test("a settings upsert PUTs { payload, updated_at }; applied: false is success and returns the stored row", async () => {
  const stored = { key: "weights", payload: { weights: { comp: 9 } }, updated_at: "2026-12-09T11:00:00.000Z" };
  const fetch = fakeFetch(() => reply(200, { ok: true, applied: false, row: stored }));
  const sb = createLocalClient({ fetch });
  const r = await sb.from("settings").upsert({ key: "weights", payload: { weights: { comp: 3 } }, updated_at: "2026-12-09T10:00:00.000Z" }, { onConflict: "user_id,key" });
  assert.equal(r.error, null);
  assert.equal(r.applied, false);
  assert.deepEqual(r.row, stored);
  assert.equal(fetch.calls[0].method, "PUT");
  assert.equal(fetch.calls[0].url, "/api/settings/weights");
  assert.deepEqual(fetch.calls[0].body, { payload: { weights: { comp: 3 } }, updated_at: "2026-12-09T10:00:00.000Z" });
});

const LOCKED = "Job Hound on this computer only answers browsers and programs it let in. Open it from the Job Hound app, or run npm run open where it was started.";

test("failures resolve { data: null, error: { message, status, needsPairing, locked } } and never reject", async () => {
  const cases = [
    [() => reply(400, { ok: false, error: "Job row 1 has an updated_at that is not a timestamp." }),
      { message: "Job row 1 has an updated_at that is not a timestamp.", status: 400, needsPairing: false, locked: false }],
    [() => reply(401, { ok: false, error: "This device is not paired with Job Hound yet.", needsPairing: true }),
      { message: "This device is not paired with Job Hound yet.", status: 401, needsPairing: true, locked: false }],
    [() => reply(401, { ok: false, error: LOCKED, locked: true }),
      { message: LOCKED, status: 401, needsPairing: false, locked: true }],
    [() => reply(500, null, { json: false }),
      { message: "Job Hound answered with an error (500).", status: 500, needsPairing: false, locked: false }],
    [() => { throw new TypeError("Failed to fetch"); },
      { message: "Can't reach Job Hound. Check that it is running on your computer.", status: 0, needsPairing: false, locked: false }]
  ];
  for (const [route, error] of cases) {
    const sb = createLocalClient({ fetch: fakeFetch(route) });
    assert.deepEqual(await sb.from("jobs").select("*"), { data: null, error });
    assert.deepEqual(await sb.from("settings").select("payload").eq("key", "k").maybeSingle(), { data: null, error });
    const up = await sb.from("jobs").upsert({ id: "a", payload: {} });
    assert.deepEqual(up.error, error);
    assert.equal(up.applied, false);
    const ups = await sb.from("settings").upsert({ key: "k", payload: 1 });
    assert.deepEqual(ups.error, error);
  }
});

test("a success status whose body isn't Job Hound's data (a proxy's page) is an error, never an empty success", async () => {
  const sb = createLocalClient({ fetch: fakeFetch(() => reply(200, null, { json: false })) });
  const list = await sb.from("jobs").select("*");
  assert.equal(list.data, null);
  assert.equal(list.error.status, 200);
  assert.match(list.error.message, /couldn't read/);
  const up = await sb.from("jobs").upsert({ id: "a", payload: {} });
  assert.ok(up.error, "a save that may not have happened is not reported as done");
  assert.ok((await sb.from("settings").upsert({ key: "k", payload: 1, updated_at: "2026-12-09T10:00:00.000Z" })).error);
});

test("a fetch that is missing entirely is 'unreachable', not a crash", async () => {
  const saved = globalThis.fetch;
  globalThis.fetch = undefined;
  try {
    const r = await createLocalClient().from("jobs").select("*");
    assert.equal(r.error.status, 0);
  } finally { globalThis.fetch = saved; }
});

test("the browser's fetch is looked up when a request is made, not when the client is created", async () => {
  const saved = globalThis.fetch;
  const sb = createLocalClient();
  const fetch = fakeFetch(() => reply(200, { ok: true, rows: [] }));
  globalThis.fetch = fetch;
  try {
    assert.deepEqual(await sb.from("jobs").select("*"), { data: [], error: null });
    assert.equal(fetch.calls.length, 1);
  } finally { globalThis.fetch = saved; }
});

test("health(): a phone that is not paired gets an error with needsPairing even on a 200", async () => {
  const sb = createLocalClient({ fetch: fakeFetch(() => reply(200, { ok: true, needsPairing: true })) });
  const r = await sb.health();
  assert.equal(r.error.needsPairing, true);
  assert.equal(r.error.locked, false);
  const ok = await createLocalClient({ fetch: fakeFetch(() => reply(200, { ok: true, version: "x" })) }).health();
  assert.equal(ok.error, null);
});

test("health(): a window on this computer that Job Hound did not let in gets an error with locked, even on a 200", async () => {
  const sb = createLocalClient({ fetch: fakeFetch(() => reply(200, { ok: true, app: "job-hound", api: 2, locked: true })) });
  const r = await sb.health();
  assert.equal(r.data, null);
  assert.equal(r.error.locked, true);
  assert.equal(r.error.needsPairing, false);
  assert.equal(r.error.status, 200);
  assert.match(r.error.message, /let in/);
});

// ---------- the page token ----------
// The open page (GET /open/<ticket>) keeps the browser's page token in this
// origin's storage under "jh-page"; the app sends it as it is.
const TOKEN_A = `1.2f438455.1797508800.${"6a".repeat(32)}`;
const TOKEN_B = `1.9c0ffee1.1797512400.${"b7".repeat(32)}`;
function withStorage(fn) {
  const store = new Map();
  globalThis.localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
  const done = () => { delete globalThis.localStorage; };
  try {
    const out = fn(store);
    if (out && typeof out.then === "function") return out.finally(done);
    done();
    return out;
  } catch (err) { done(); throw err; }
}

test("every request carries the stored page token as X-Job-Hound-Page, read when it is sent; none goes when none is stored", () => withStorage(async store => {
  const fetch = fakeFetch(c => reply(200, c.url === "/api/health" ? { ok: true, version: "x" } : { ok: true, rows: [], row: null, applied: [] }));
  const sb = createLocalClient({ fetch });
  await sb.from("jobs").select("*");
  assert.deepEqual(fetch.calls[0].headers, {}, "nothing stored: no header");

  store.set("jh-page", `${TOKEN_A} ${TOKEN_B}`);
  await sb.from("jobs").select("*");
  await sb.from("settings").select("*").eq("key", "weights").maybeSingle();
  await sb.from("jobs").upsert({ id: "a", payload: {}, updated_at: "2026-12-09T10:00:00.000Z" });
  await sb.from("settings").upsert({ key: "weights", payload: {} });
  await sb.health();
  for (const call of fetch.calls.slice(1)) {
    assert.equal(call.headers["X-Job-Hound-Page"], `${TOKEN_A} ${TOKEN_B}`, `${call.method} ${call.url}`);
  }
  assert.deepEqual(fetch.calls[3].headers, { "X-Job-Hound-Page": `${TOKEN_A} ${TOKEN_B}`, "Content-Type": "application/json" });

  // Opened again through Job Hound: the next request sends what is stored now.
  store.set("jh-page", TOKEN_B);
  await sb.from("jobs").select("*");
  assert.equal(fetch.calls.at(-1).headers["X-Job-Hound-Page"], TOKEN_B);
}));

test("the feed carries the token as its one `page` value, and every reopen sends what is stored then", () => withStorage(store => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    store.set("jh-page", TOKEN_A);
    const { sb } = feedClient();
    assert.equal(FakeES.all[0].url, `/api/events?page=${encodeURIComponent(TOKEN_A)}`);

    // The browser was opened again through Job Hound (a new token first), and
    // the browser gave up on the old connection: the reopen sends the new list.
    store.set("jh-page", `${TOKEN_B} ${TOKEN_A}`);
    FakeES.all[0].fail({ closed: true });
    mock.timers.tick(2000);
    assert.equal(FakeES.all[1].url, `/api/events?page=${encodeURIComponent(`${TOKEN_B} ${TOKEN_A}`)}`);

    // A tap on the chip reopens at once, with what is stored at that moment.
    store.delete("jh-page");
    FakeES.all[1].fail({ closed: true });
    sb.reconnect();
    assert.equal(FakeES.all[2].url, "/api/events", "no token stored: the bare address");
    sb.close();
  } finally { mock.timers.reset(); }
}));

test("storage the browser refuses to read is no token, not a failed request", async () => {
  globalThis.localStorage = { getItem() { throw new Error("SecurityError: access denied"); } };
  try {
    const fetch = fakeFetch(() => reply(200, { ok: true, rows: [] }));
    assert.deepEqual(await createLocalClient({ fetch }).from("jobs").select("*"), { data: [], error: null });
    assert.deepEqual(fetch.calls[0].headers, {});
  } finally { delete globalThis.localStorage; }
});

test("auth: getSession resolves a local session and never rejects; onAuthStateChange is a no-op subscription", async () => {
  const sb = createLocalClient({ fetch: () => { throw new Error("no network"); } });
  const { data, error } = await sb.auth.getSession();
  assert.equal(error, null);
  assert.deepEqual(data.session, { user: { id: "local", email: "" } });
  const sub = sb.auth.onAuthStateChange(() => assert.fail("never called"));
  assert.equal(typeof sub.data.subscription.unsubscribe, "function");
  sub.data.subscription.unsubscribe();
});

test("an unknown table resolves an error instead of throwing", async () => {
  const sb = createLocalClient({ fetch: fakeFetch(() => assert.fail("no request")) });
  assert.match((await sb.from("nope").select("*")).error.message, /no "nope" table/);
  assert.ok((await sb.from("nope").upsert({})).error);
});

// ---------- the live feed ----------
function feedClient() {
  FakeES.all.length = 0;
  const sb = createLocalClient({ fetch: fakeFetch(() => reply(200, { ok: true })), EventSource: FakeES });
  const seen = { jobs: [], settings: [], status: [] };
  sb.channel("db-changes")
    .on("postgres_changes", { event: "*", schema: "public", table: "jobs", filter: "ignored" }, p => seen.jobs.push(p))
    .on("postgres_changes", { event: "*", schema: "public", table: "settings" }, p => seen.settings.push(p))
    .subscribe(s => seen.status.push(s));
  return { sb, seen };
}

test("one EventSource on /api/events carries both tables; every hello is SUBSCRIBED", () => {
  const { sb, seen } = feedClient();
  assert.equal(FakeES.all.length, 1);
  const es = FakeES.all[0];
  assert.equal(es.url, "/api/events");
  es.send("hello", { reconnect: false, lastEventId: null, latest: 0 });
  const job = { id: "a", payload: { role: "X" }, updated_at: "2026-12-09T10:00:00.000Z", deleted: false };
  const setting = { key: "weights", payload: { weights: {} }, updated_at: "2026-12-09T10:00:00.000Z" };
  es.send("job", job);
  es.send("setting", setting);
  es.send("task", { id: "t1", state: "running" });
  es.send("providers", { changed: "models" });
  es.send("hello", { reconnect: true, lastEventId: "3", latest: 3 });
  assert.deepEqual(seen.status, ["SUBSCRIBED", "SUBSCRIBED"]);
  assert.deepEqual(seen.jobs.map(p => p.new), [job]);
  assert.deepEqual(seen.settings.map(p => p.new), [setting]);
  assert.equal(FakeES.all.length, 1, "still one connection");
  sb.close();
});

test("onFeed(type) hears the feed's other events (task, providers) on the same connection, across reopens", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { sb } = feedClient();
    const got = [];
    const quiet = mock.method(console, "error", () => {});
    try {
      sb.onFeed("providers", d => got.push(["providers", d]));
      sb.onFeed("task", () => { throw new Error("boom"); });       // must not stop the next one
      const off = sb.onFeed("task", d => got.push(["task", d]));
      FakeES.all[0].send("providers", { changed: "models" });
      FakeES.all[0].send("task", { id: "t1", state: "running" });
      FakeES.all[0].fail({ closed: true });
      mock.timers.tick(2000);
      assert.equal(FakeES.all.length, 2);
      FakeES.all[0].send("task", { id: "stale" });                // the old connection is ignored
      FakeES.all[1].send("task", { id: "t2", state: "done" });
      off();
      FakeES.all[1].send("task", { id: "t3" });
      assert.deepEqual(got, [["providers", { changed: "models" }], ["task", { id: "t1", state: "running" }], ["task", { id: "t2", state: "done" }]]);
      assert.equal(FakeES.all.length, 2, "still one connection at a time");
    } finally { quiet.mock.restore(); }
    sb.close();
  } finally { mock.timers.reset(); }
});

test("an error is CHANNEL_ERROR; while the browser retries by itself nothing is reopened", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { sb, seen } = feedClient();
    FakeES.all[0].fail({ closed: false });
    assert.deepEqual(seen.status, ["CHANNEL_ERROR"]);
    mock.timers.tick(60000);
    assert.equal(FakeES.all.length, 1);
    sb.close();
  } finally { mock.timers.reset(); }
});

test("when the browser gives up (CLOSED) the feed is reopened: 2 s doubling to 30 s, reset by a hello", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { sb, seen } = feedClient();
    const waits = [];
    for (let i = 0; i < 6; i++) {
      const es = FakeES.all.at(-1);
      es.fail({ closed: true });
      assert.equal(es.closed, true, "the dead one is closed");
      let waited = 0;
      while (FakeES.all.at(-1) === es) { mock.timers.tick(1000); waited += 1000; assert.ok(waited <= 30000, "reopened within 30 s"); }
      waits.push(waited);
    }
    assert.deepEqual(waits, [2000, 4000, 8000, 16000, 30000, 30000]);
    // A good connect starts the backoff over.
    FakeES.all.at(-1).send("hello", {});
    FakeES.all.at(-1).fail({ closed: true });
    const before = FakeES.all.length;
    mock.timers.tick(2000);
    assert.equal(FakeES.all.length, before + 1);
    assert.equal(seen.status.filter(s => s === "SUBSCRIBED").length, 1);
    sb.close();
  } finally { mock.timers.reset(); }
});

test("events from a connection that was replaced are ignored", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { sb, seen } = feedClient();
    const old = FakeES.all[0];
    old.fail({ closed: true });
    mock.timers.tick(2000);
    old.send("job", { id: "late" });
    old.send("hello", {});
    assert.equal(seen.jobs.length, 0);
    assert.deepEqual(seen.status, ["CHANNEL_ERROR"]);
    sb.close();
  } finally { mock.timers.reset(); }
});

test("close() closes the connection and stops reopening; reconnect() skips the wait", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { sb } = feedClient();
    FakeES.all[0].fail({ closed: true });
    sb.reconnect();
    assert.equal(FakeES.all.length, 2, "reconnect opens at once");
    sb.close();
    assert.equal(FakeES.all[1].closed, true);
    mock.timers.tick(120000);
    assert.equal(FakeES.all.length, 2, "nothing reopens after close()");
  } finally { mock.timers.reset(); }
});

test("a listener that throws does not stop the feed or the other listeners", () => {
  FakeES.all.length = 0;
  const sb = createLocalClient({ fetch: fakeFetch(() => reply(200, {})), EventSource: FakeES });
  const got = [];
  const quiet = mock.method(console, "error", () => {});
  try {
    sb.channel("x")
      .on("postgres_changes", { table: "jobs" }, () => { throw new Error("boom"); })
      .on("postgres_changes", { table: "jobs" }, p => got.push(p.new.id))
      .subscribe(() => {});
    FakeES.all[0].send("job", { id: "a" });
    FakeES.all[0].send("job", "not json {");
    assert.deepEqual(got, ["a"]);
  } finally { quiet.mock.restore(); sb.close(); }
});

test("with no EventSource at all the channel reports CHANNEL_ERROR once and does not loop", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const statuses = [];
    const sb = createLocalClient({ fetch: fakeFetch(() => reply(200, {})) });
    sb.channel("x").subscribe(s => statuses.push(s));
    mock.timers.tick(120000);
    assert.deepEqual(statuses, ["CHANNEL_ERROR"]);
    sb.close();
  } finally { mock.timers.reset(); }
});
