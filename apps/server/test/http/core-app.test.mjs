// app.mjs: createApp builds ctx out of the parts, wires the live feed, follows
// the providers setting, restores tasks, and starts and stops in an order that
// loses nothing. Every part another agent owns is injected as a fake here, so
// none of their files is loaded.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { AgentRuntime } from "@job-hound/agent-runtime";
import { createApp, portFrom, webRootFrom, BUNDLED_WEB_ROOT, DEFAULT_PORT } from "../../src/app.mjs";
import { fakeAuth, fakeRuntime, request, openFeed, until, tempDir } from "./core-helpers.mjs";
import { withSetup, setupProviders } from "../domain/provider-setup-fakes.mjs";
import { sendOk } from "../../src/http/util.mjs";
import { openDb, closeDb } from "../../src/core/db.mjs";
import { createStore } from "../../src/core/store.mjs";
import { headerValueFor, isLocalKey, KEY_FILE, readKeyFile } from "../../src/core/local-key.mjs";
import { openTicketFor, runIdFor } from "../../src/core/runfile.mjs";

// Every app and folder a test makes is closed and removed at the end, even
// when the test fails half-way.
const apps = [];
const dirs = [];
after(async () => {
  for (const app of apps) await app.stop().catch(() => {});
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function newDir() {
  const dir = tempDir();
  dirs.push(dir);
  return dir;
}

/** The fakes for every part app.mjs would otherwise load, each recording what happened to it. */
function parts(overrides = {}) {
  const happened = [];
  const scheduler = { start() { happened.push("scheduler.start"); }, stop() { happened.push("scheduler.stop"); } };
  const remote = {
    async apply() { happened.push("remote.apply"); },
    async close() { happened.push("remote.close"); },
    status: () => ({ enabled: false, bind: "tailscale", listening: [] }),
    addresses: () => []
  };
  const remoteRoutes = async (req, res, url, who) => {
    if (url.pathname !== "/api/remote") return false;
    sendOk(res, { from: "remote routes", who });
    return true;
  };
  const logged = [];
  return {
    happened, logged,
    opts: {
      port: 0, env: {}, stopGraceMs: 200,
      runtime: fakeRuntime(),
      llm: { describe: () => ({ primary: null, stages: {} }) },
      pipelines: {},
      auth: fakeAuth(),
      importLegacy: async () => ({ jobs: 0, settings: 0 }),
      remote, remoteRoutes, scheduler,
      fetch: async () => { throw new Error("the network is not available in tests"); },
      log: line => logged.push(String(line)),
      ...overrides
    }
  };
}

async function make(overrides = {}, dataDir = newDir()) {
  const p = parts(overrides);
  const app = await createApp({ dataDir, ...p.opts });
  apps.push(app);
  return { app, dataDir, ...p };
}

// A pipeline that stays running until the test lets it go, and ignores cancel.
function held() {
  const calls = [];
  const fn = (task, ctx) => {
    const gate = Promise.withResolvers();
    calls.push({ task, ctx, gate });
    return gate.promise;
  };
  return { fn, calls };
}

describe("createApp", () => {
  test("ctx carries every part, and the server answers once started", async () => {
    const { app, dataDir, opts } = await make();
    const { ctx } = app;
    for (const key of ["paths", "store", "documents", "events", "engine", "runtime", "llm", "log", "now", "fetch", "internal"]) {
      assert.ok(ctx[key], `ctx.${key}`);
    }
    for (const fn of ["tokenFor", "registerTool", "setApproved", "isApproved", "release", "handle"]) {
      assert.equal(typeof ctx.internal[fn], "function", `ctx.internal.${fn}`);
    }
    assert.equal(ctx.paths.root, path.resolve(dataDir));
    assert.ok(fs.existsSync(ctx.paths.db), "the database file is in the data folder");
    for (const folder of ["documents", "tasks", "browserProfile", "tmp"]) assert.ok(fs.statSync(ctx.paths[folder]).isDirectory(), folder);
    assert.ok(ctx.now() instanceof Date);
    assert.equal(typeof app.handler, "function");

    // What was handed in is what is used.
    assert.equal(ctx.runtime, opts.runtime);
    assert.equal(ctx.llm, opts.llm);
    assert.equal(ctx.pipelines, opts.pipelines);
    assert.equal(ctx.importLegacy, opts.importLegacy);
    assert.equal(ctx.auth, opts.auth);
    assert.equal(ctx.remote, opts.remote);
    assert.equal(ctx.fetch, opts.fetch);

    const { port } = await app.start();
    assert.ok(Number.isInteger(port) && port > 0);
    assert.equal(ctx.internal.port, port, "the helpers are told the real port");
    const health = await request(port, "GET", "/api/health");
    assert.equal(health.status, 200);
    assert.equal(health.json.dataDir, ctx.paths.root);
    assert.match(health.json.version, /^\d+\.\d+\.\d+/, "the version comes from the package");
    assert.equal((await request(port, "GET", "/api/remote")).json.from, "remote routes");
    await app.stop();
  });

  test("start() opens phone access and the scheduler; stop() closes them", async () => {
    const { app, happened } = await make();
    assert.deepEqual(happened, [], "nothing runs before start()");
    await app.start();
    assert.deepEqual(happened, ["remote.apply", "scheduler.start"]);
    await app.stop();
    assert.deepEqual(happened, ["remote.apply", "scheduler.start", "scheduler.stop", "remote.close"]);
  });

  test("the scheduler may be a factory, which is handed ctx", async () => {
    let given = null;
    const { app } = await make({ scheduler: ctx => { given = ctx; return { start() {}, stop() {} }; } });
    assert.equal(given, app.ctx);
  });

  test("scheduler: false and remote: false leave those parts out", async () => {
    // remote: false alone also leaves out the phone-access routes, which would
    // have no ctx.remote to read (and are not loaded from disk).
    for (const remoteRoutes of [false, undefined]) {
      const { app } = await make({ scheduler: false, remote: false, remoteRoutes });
      assert.equal(app.ctx.remote, null);
      const { port } = await app.start();
      assert.equal((await request(port, "GET", "/api/remote")).status, 404, String(remoteRoutes));
      assert.equal((await request(port, "POST", "/api/pair/start")).status, 404, String(remoteRoutes));
      await app.stop();
    }
  });

  test("a scheduler or phone access that fails to start is logged, not fatal", async () => {
    const { app, logged } = await make({
      scheduler: { start() { throw new Error("clock broke"); }, stop() {} },
      remote: { async apply() { throw new Error("no network"); }, async close() {} }
    });
    const { port } = await app.start();
    assert.equal((await request(port, "GET", "/api/health")).status, 200);
    assert.ok(logged.some(l => /scheduler: could not start: clock broke/.test(l)), logged.join("\n"));
    assert.ok(logged.some(l => /access from phones and other computers could not be set up: no network/.test(l)));
    await app.stop();
  });

  test("store and task changes reach the live feed", async () => {
    const tailor = held();
    const { app } = await make({ pipelines: { tailor: tailor.fn } });
    const { port } = await app.start();
    const feed = await openFeed(port);
    try {
      await feed.next("hello");
      app.ctx.store.upsertJobs([{ id: "j1", company: "Acme" }]);
      const job = await feed.next("job");
      assert.equal(job.data.id, "j1");
      assert.deepEqual(job.data.payload, { company: "Acme" });

      app.ctx.store.setSetting("profile", { titles: ["Engineer"] });
      const setting = await feed.next("setting");
      assert.equal(setting.data.key, "profile");
      assert.deepEqual(setting.data.payload, { titles: ["Engineer"] });

      // A write through the API is announced the same way.
      await request(port, "POST", "/api/jobs", { json: { rows: [{ id: "j2", payload: { company: "Globex" } }] } });
      assert.equal((await feed.next("job")).data.id, "j2");

      const started = await request(port, "POST", "/api/tasks", { json: { kind: "tailor", job: { id: "j1" } } });
      const task = await feed.next("task");
      assert.equal(task.data.id, started.json.task.id);
      assert.equal(task.data.state, "running");
      assert.equal(task.data.options, undefined, "the feed carries summaries only");
      tailor.calls[0].gate.resolve({ ok: 1 });
      let done;
      while ((done = await feed.next("task")).data.state !== "done") { /* phase changes on the way */ }
      assert.equal(done.data.id, started.json.task.id);
    } finally { feed.close(); }
    await app.stop();
  });

  test("pipelines are called with ctx", async () => {
    const tailor = held();
    const { app } = await make({ pipelines: { tailor: tailor.fn } });
    const { port } = await app.start();
    await request(port, "POST", "/api/tasks", { json: { kind: "tailor", job: {} } });
    await until(() => tailor.calls.length === 1, "the pipeline to start");
    assert.equal(tailor.calls[0].ctx, app.ctx);
    tailor.calls[0].gate.resolve({});
    await app.stop();
  });

  test("a task's helper token stops working when the task ends", async () => {
    const apply = held();
    const { app } = await make({ pipelines: { apply: apply.fn } });
    const { port } = await app.start();
    const id = (await request(port, "POST", "/api/tasks", { json: { kind: "apply", job: {} } })).json.task.id;
    await until(() => apply.calls.length === 1, "the pipeline to start");
    const token = app.ctx.internal.tokenFor(id);
    const ask = () => request(port, "GET", `/internal/tasks/${id}/approved`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal((await ask()).status, 200);
    app.ctx.internal.setApproved(id, true);
    apply.calls[0].gate.resolve({ submitted: false });
    await until(() => app.ctx.engine.get(id).state === "done", "the task to finish");
    const res = await ask();
    assert.equal(res.status, 404);
    assert.equal(app.ctx.internal.isApproved(id), false);
    assert.notEqual(app.ctx.internal.tokenFor(id), token, "a new token, never the old one");
    await app.stop();
  });

  test("start() twice gives the same port; a stopped app cannot be started again", async () => {
    const { app } = await make();
    const first = await app.start();
    assert.deepEqual(await app.start(), first);
    await app.stop();
    await assert.rejects(app.start(), /has been stopped/);
  });

  test("stop() before start() is fine, and stop() twice is the same stop", async () => {
    const { app } = await make();
    const a = app.stop();
    assert.equal(app.stop(), a);
    await a;
  });

  test("two start() calls at once open one listener, and stop() closes it", async () => {
    const { app } = await make({ remote: false, scheduler: false });
    const [a, b] = await Promise.all([app.start(), app.start()]);
    assert.deepEqual(a, b);
    assert.equal(app.start(), app.start(), "every caller shares the one start");
    await app.stop();
    await assert.rejects(request(a.port, "GET", "/api/health"), err => ["ECONNREFUSED", "ECONNRESET"].includes(err.code));
  });

  test("stop() called while start() is still opening closes everything start() opened", async () => {
    const { app, happened } = await make();
    const started = app.start();
    const stopped = app.stop();
    const { port } = await started;
    await stopped;
    // Started, then stopped — never started after the stop.
    assert.deepEqual(happened, ["remote.apply", "scheduler.start", "scheduler.stop", "remote.close"]);
    await assert.rejects(request(port, "GET", "/api/health"), err => ["ECONNREFUSED", "ECONNRESET"].includes(err.code));
  });

  test("a start that failed may be tried again", async () => {
    const blocker = http.createServer();
    await new Promise(resolve => blocker.listen({ host: "127.0.0.1", port: 0 }, resolve));
    const taken = blocker.address().port;
    const { app } = await make({ port: taken, remote: false, scheduler: false });
    await assert.rejects(app.start(), /already in use/);
    await new Promise(resolve => blocker.close(resolve));
    assert.equal((await app.start()).port, taken);
    await app.stop();
  });
});

describe("while stopping", () => {
  test("new requests are refused with 503 and start nothing; tasks started meanwhile are cancelled too", async () => {
    const stuck = held();
    const polite = async task => {
      await new Promise((_, reject) => task.signal.addEventListener("abort", () => reject(Object.assign(new Error("cancelled"), { cancelled: true }))));
    };
    const { app } = await make({ pipelines: { tailor: stuck.fn, cleanup: polite }, stopGraceMs: 400, remote: false, scheduler: false });
    const { port } = await app.start();
    const first = (await request(port, "POST", "/api/tasks", { json: { kind: "tailor", job: {} } })).json.task.id;
    await until(() => stuck.calls.length === 1, "the pipeline to start");
    app.ctx.internal.setApproved(first, true);

    const stopped = app.stop();
    // The stuck pipeline keeps the grace period running; the listener is still open.
    const refused = await request(port, "POST", "/api/tasks", { json: { kind: "cleanup", job: {} } });
    assert.equal(refused.status, 503);
    assert.match(refused.json.error, /closing/);
    assert.equal(app.ctx.engine.list().length, 1, "the refused request started nothing");
    assert.equal(app.ctx.internal.isApproved(first), false, "the application gate was shut at once");

    // A request that was already under way when stop() began can still start a task.
    const late = app.ctx.engine.start("cleanup", { job: {}, options: {} }, polite);
    await stopped;
    assert.equal(late.state, "cancelled", "it was cancelled within the grace period");
    assert.equal(app.ctx.engine.get(first).state, "running", "the stuck one is left for the next start to report");
    stuck.calls[0].gate.resolve({});
  });
});

describe("a providers setting the runtime cannot take", () => {
  test("is logged, and Job Hound still starts", async () => {
    const dataDir = newDir();
    const first = await make({}, dataDir);
    first.app.ctx.store.setSetting("providers", { alpha: { enabled: false } });
    await first.app.stop();

    const runtime = fakeRuntime();
    runtime.registry.configure = () => { throw new Error("That program cannot be used."); };
    const second = await make({ runtime }, dataDir);
    assert.ok(second.logged.some(l => /saved provider settings could not be applied: That program cannot be used/.test(l)), second.logged.join("\n"));
    const { port } = await second.app.start();
    assert.equal((await request(port, "GET", "/api/health")).status, 200);
    await second.app.stop();
  });
});

describe("the providers setting", () => {
  test("is applied to the runtime at start and whenever it changes", async () => {
    const dataDir = newDir();
    const first = await make({}, dataDir);
    const registry = first.opts.runtime.registry;
    assert.deepEqual(first.opts.runtime.configured, [], "nothing stored: the runtime is left as it is");

    // However the setting changes — here as an import or a restore would — the runtime follows.
    first.app.ctx.store.setSetting("providers", { alpha: { enabled: false }, beta: { binaryPath: "/opt/beta" } });
    assert.equal(registry.getConfig("alpha").enabled, false);
    assert.equal(registry.getConfig("beta").binaryPath, "/opt/beta");
    first.app.ctx.store.setSetting("providers", { beta: { binaryPath: "/opt/beta" } });
    assert.equal(registry.getConfig("alpha").enabled, true, "a removed entry goes back to on");
    // Another setting does not touch it.
    const count = first.opts.runtime.configured.length;
    first.app.ctx.store.setSetting("profile", { alpha: { enabled: false } });
    assert.equal(first.opts.runtime.configured.length, count);
    await first.app.stop();

    // The next start begins with it in force.
    const second = await make({}, dataDir);
    assert.deepEqual(second.opts.runtime.configured, [{ id: "beta", patch: { enabled: true, binaryPath: "/opt/beta" } }]);
    await second.app.stop();
  });

  test("a change made through the providers route reaches the runtime once", async () => {
    const { app, opts } = await make();
    const { port } = await app.start();
    const res = await request(port, "PUT", "/api/providers/alpha", { json: { enabled: false } });
    assert.equal(res.status, 200);
    assert.deepEqual(opts.runtime.configured, [{ id: "alpha", patch: { enabled: false, binaryPath: "" } }]);
    await app.stop();
  });
});

describe("an install or sign-in under way", () => {
  const settingUp = () => { const providers = setupProviders(); return withSetup(fakeRuntime(providers), providers); };
  const begin = (port, id, action) => request(port, "POST", `/api/providers/${id}/setup`, { json: { action } });

  test("stop() stops it and waits for its program to end; the next start knows nothing of it", async () => {
    const dataDir = newDir();
    const runtime = settingUp();
    const first = await make({ runtime }, dataDir);
    const { port } = await first.app.start();
    assert.equal((await begin(port, "alpha", "install")).status, 202);
    const [call] = runtime.setups;
    call.deaf = true;
    let stopped = false;
    const stopping = first.app.stop().then(() => { stopped = true; });
    await until(() => call.signal.aborted, "the job to be stopped");
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(stopped, false, "its program is still ending");
    call.finish({ reason: "cancelled" });
    await stopping;
    assert.deepEqual(first.logged.filter(l => /alpha|setup|did not close/i.test(l)), []);

    const second = await make({ runtime: settingUp() }, dataDir);
    const again = await second.app.start();
    assert.deepEqual((await request(again.port, "GET", "/api/providers")).json.setup, {});
    await second.app.stop();
  });

  test("a providers setting that changes any other way (an import, a restore) stops it too", async () => {
    const runtime = settingUp();
    const { app } = await make({ runtime });
    const { port } = await app.start();
    await begin(port, "alpha", "install");
    await begin(port, "beta", "signin");
    app.ctx.store.setSetting("providers", { alpha: { enabled: false } });
    assert.deepEqual(runtime.setups.map(c => c.signal.aborted), [true, false]);
    await app.stop();
    assert.equal(runtime.setups[1].signal.aborted, true);
  });
});

describe("tasks across a restart", () => {
  test("a task stopped mid-way is reported as interrupted by the next start", async () => {
    const dataDir = newDir();
    const stuck = held();
    const first = await make({ pipelines: { tailor: stuck.fn }, stopGraceMs: 30 }, dataDir);
    const { port } = await first.app.start();
    const id = (await request(port, "POST", "/api/tasks", { json: { kind: "tailor", job: { company: "Acme", role: "Engineer" } } })).json.task.id;
    await until(() => stuck.calls.length === 1, "the pipeline to start");
    // This pipeline ignores the cancel, so stop() gives up on it after the grace period.
    await first.app.stop();
    assert.equal(first.app.ctx.engine.get(id).state, "running");

    const second = await make({}, dataDir);
    const task = second.app.ctx.engine.get(id);
    assert.equal(task.state, "failed");
    assert.match(task.error, /restarted while this was in progress/);
    assert.ok(second.logged.some(l => /1 earlier task restored/.test(l)), second.logged.join("\n"));
    await second.app.stop();
  });

  test("stop() cancels running tasks and says why", async () => {
    const dataDir = newDir();
    const polite = async task => {
      await new Promise((_, reject) => task.signal.addEventListener("abort", () => reject(Object.assign(new Error("cancelled"), { cancelled: true }))));
    };
    const first = await make({ pipelines: { cleanup: polite } }, dataDir);
    const { port } = await first.app.start();
    const id = (await request(port, "POST", "/api/tasks", { json: { kind: "cleanup", job: {} } })).json.task.id;
    await until(() => first.app.ctx.engine.get(id).state === "running", "the task to run");
    const t0 = Date.now();
    await first.app.stop();
    assert.ok(Date.now() - t0 < 2000, "it did not wait the whole grace period");
    assert.equal(first.app.ctx.engine.get(id).state, "cancelled");

    const second = await make({}, dataDir);
    const task = second.app.ctx.engine.get(id);
    assert.equal(task.state, "cancelled");
    assert.ok(task.progress.some(p => /Job Hound is closing, so this was stopped/.test(p.line)), JSON.stringify(task.progress));
    await second.app.stop();
  });
});

describe("the data folder's key", () => {
  const SECRET = "3a3b3c3d3e3f404142434445464748494a4b4c4d4e4f50515253545556575859";
  // The real auth: these tests leave opts.auth out, as index.mjs does.
  const real = (overrides = {}, dataDir) => make({ auth: undefined, ...overrides }, dataDir);
  const LINE = /paired device\(s\) must be paired again: Job Hound made a new key for this data folder\./;

  function addDevice(dataDir, id) {
    const db = openDb(path.join(dataDir, "job-hound.db"));
    try { createStore(db).addDevice({ id, name: `Phone ${id}`, token_hash: id.padEnd(64, "0") }); }
    finally { closeDb(db); }
  }
  function devicesOf(dataDir) {
    const db = openDb(path.join(dataDir, "job-hound.db"));
    try { return createStore(db).listDevices({ includeRevoked: true }).map(d => ({ id: d.id, revoked: d.revoked })); }
    finally { closeDb(db); }
  }

  test("is made in the data folder and is the one ctx and the real auth use; opts.localKey is ignored", async () => {
    const stand = { cookieOk: () => true, tokenOk: () => true, headerOk: () => true, made: "read" };
    const { app, dataDir } = await real({ localKey: stand });
    assert.ok(fs.statSync(path.join(dataDir, KEY_FILE)).isFile());
    assert.ok(isLocalKey(app.ctx.localKey));
    assert.notEqual(app.ctx.localKey, stand);
    assert.equal(app.ctx.localKey.made, "new");
    const { port } = await app.start();
    // Nothing proved: locked, whatever the stand-in would have said.
    const locked = await request(port, "GET", "/api/jobs");
    assert.equal(locked.status, 401);
    assert.equal(locked.json.locked, true);
    await app.stop();
  });

  test("the program header works with the run id handed in, on the computer's own clock, whatever the app's clock says", async () => {
    const { app, dataDir } = await real({ runId: runIdFor(SECRET), now: () => new Date("2001-01-01T00:00:00Z") });
    const { port } = await app.start();
    const key = readKeyFile(dataDir);
    const header = run => ({ "x-job-hound-local": headerValueFor(key, port, Math.floor(Date.now() / 1000), run) });
    const ok = await request(port, "GET", "/api/jobs", { headers: header(runIdFor(SECRET)) });
    assert.equal(ok.status, 200);
    const health = await request(port, "GET", "/api/health", { headers: header(runIdFor(SECRET)) });
    assert.equal(health.json.trusted, true);
    assert.equal(health.json.dataDir, app.ctx.paths.root);
    // Made for another run: not this server's.
    assert.equal((await request(port, "GET", "/api/jobs", { headers: header(runIdFor("00".repeat(32))) })).status, 401);
    await app.stop();
  });

  test("without a run id no program header is accepted", async () => {
    const { app, dataDir } = await real();
    const { port } = await app.start();
    const value = headerValueFor(readKeyFile(dataDir), port, Math.floor(Date.now() / 1000), runIdFor(SECRET));
    assert.equal((await request(port, "GET", "/api/jobs", { headers: { "x-job-hound-local": value } })).status, 401);
    await app.stop();
  });

  test("tickets are only good with the run file's mac, which builds the ticket book", async () => {
    const mac = (expires, nonce) => openTicketFor(SECRET, expires, nonce)?.split(".")[3] ?? null;
    const none = await real();
    assert.equal(none.app.ctx.tickets, null);
    const { app } = await real({ openMac: mac });
    const ticket = openTicketFor(SECRET, Date.now() + 60_000, "ab".repeat(16));
    assert.deepEqual(app.ctx.tickets.redeem(ticket), { ok: true });
    assert.deepEqual(app.ctx.tickets.redeem(ticket), { ok: false, why: "used" });
  });

  test("a new key file removes every paired phone, with one line; a key that was read changes nothing", async () => {
    const dataDir = newDir();
    // A database from before the key: one phone, one already removed.
    addDevice(dataDir, "dev-a");
    addDevice(dataDir, "dev-b");
    {
      const db = openDb(path.join(dataDir, "job-hound.db"));
      try { createStore(db).revokeDevice("dev-b"); } finally { closeDb(db); }
    }
    const first = await real({}, dataDir);
    assert.equal(first.app.ctx.localKey.made, "new");
    assert.deepEqual(first.logged.filter(l => LINE.test(l)), ["1 paired device(s) must be paired again: Job Hound made a new key for this data folder."]);
    await first.app.stop();
    assert.deepEqual(devicesOf(dataDir), [{ id: "dev-a", revoked: true }, { id: "dev-b", revoked: true }]);

    // Paired since; the key file is read this time.
    addDevice(dataDir, "dev-c");
    const second = await real({}, dataDir);
    assert.equal(second.app.ctx.localKey.made, "read");
    assert.equal(second.logged.filter(l => LINE.test(l)).length, 0);
    await second.app.stop();
    assert.equal(devicesOf(dataDir).find(d => d.id === "dev-c").revoked, false);

    // The owner deletes the key file: every browser and phone starts again.
    fs.rmSync(path.join(dataDir, KEY_FILE));
    const third = await real({}, dataDir);
    assert.ok(third.logged.some(l => l === "1 paired device(s) must be paired again: Job Hound made a new key for this data folder."), third.logged.join("\n"));
    await third.app.stop();
    assert.equal(devicesOf(dataDir).find(d => d.id === "dev-c").revoked, true);
  });

  test("a new data folder has no phones, and says nothing about them", async () => {
    const { logged } = await real();
    assert.equal(logged.filter(l => LINE.test(l)).length, 0);
  });

  test("a key file that cannot be read stops createApp with a sentence, before the database is opened", async () => {
    const dataDir = newDir();
    fs.mkdirSync(path.join(dataDir, KEY_FILE));
    const p = parts({ auth: undefined });
    await assert.rejects(createApp({ dataDir, ...p.opts }), /Job Hound could not read its key file .*local-key\.json \(EISDIR\)\. A folder has that name: move it out of the data folder, and Job Hound makes a new key\./);
    assert.equal(fs.existsSync(path.join(dataDir, "job-hound.db")), false);
  });

  test("on Windows, a data folder outside the user's folder is warned about", { skip: process.platform !== "win32" && "the warning is for Windows" }, async () => {
    const elsewhere = newDir();
    const { logged, dataDir } = await real({ env: { USERPROFILE: path.join(elsewhere, "someone") } });
    assert.ok(logged.some(l => l.includes(`The data folder ${path.resolve(dataDir)} is outside your user folder.`)), logged.join("\n"));
    const inside = await real({ env: { USERPROFILE: path.dirname(newDir()) } });
    assert.ok(!inside.logged.some(l => /outside your user folder/.test(l)));
  });
});

describe("stopping", () => {
  test("closes the listener, the live feed and the database, so the data folder can be removed", async () => {
    const { app, dataDir } = await make();
    const { port } = await app.start();
    const feed = await openFeed(port);
    await feed.next("hello");
    const ended = new Promise(resolve => {
      const check = setInterval(() => { if (app.ctx.events.count() === 0) { clearInterval(check); resolve(); } }, 5);
      check.unref();
    });
    // A keep-alive connection left idle must not hold the listener open either.
    const agent = new http.Agent({ keepAlive: true });
    await new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/api/health", agent }, res => { res.resume(); res.on("end", resolve); }).on("error", reject);
    });

    await app.stop();
    await ended;
    agent.destroy();
    feed.close();
    await assert.rejects(request(port, "GET", "/api/health"), err => ["ECONNREFUSED", "ECONNRESET"].includes(err.code));
    assert.throws(() => app.ctx.store.listJobRows(), "the database is closed");
    // Windows refuses to delete a file that is still open.
    fs.rmSync(dataDir, { recursive: true });
    assert.equal(fs.existsSync(dataDir), false);
  });
});

describe("options and the environment", () => {
  test("the data folder, port and web folder come from the environment when not given", async () => {
    const dataDir = newDir();
    const web = newDir();
    fs.writeFileSync(path.join(web, "index.html"), "<!doctype html><title>from env</title>");
    const p = parts({ env: { JOB_HOUND_DATA_DIR: dataDir, JOB_HOUND_PORT: "0", JOB_HOUND_WEB_ROOT: web } });
    const app = await createApp(p.opts);
    apps.push(app);
    assert.equal(app.ctx.paths.root, path.resolve(dataDir));
    const { port } = await app.start();
    assert.equal((await request(port, "GET", "/")).text, "<!doctype html><title>from env</title>");
    await app.stop();
  });

  test("an option wins over the environment", async () => {
    const fromEnv = newDir();
    const given = newDir();
    const web = newDir();
    fs.writeFileSync(path.join(web, "index.html"), "given");
    const p = parts({ env: { JOB_HOUND_DATA_DIR: fromEnv, JOB_HOUND_PORT: "not a port", JOB_HOUND_WEB_ROOT: fromEnv } });
    const app = await createApp({ ...p.opts, dataDir: given, port: 0, webRoot: web });
    apps.push(app);
    assert.equal(app.ctx.paths.root, path.resolve(given));
    assert.equal(fs.existsSync(path.join(fromEnv, "job-hound.db")), false);
    const { port } = await app.start();
    assert.equal((await request(port, "GET", "/")).text, "given");
    await app.stop();
  });

  test("with no web folder given anywhere, the app that comes with Job Hound (apps/web) is served", async () => {
    const bundled = fileURLToPath(new URL("../../../web/", import.meta.url));
    assert.equal(path.resolve(BUNDLED_WEB_ROOT), path.resolve(bundled), "apps/web, found from the server's own files");
    const index = path.join(bundled, "index.html");
    assert.ok(fs.existsSync(index), "apps/web/index.html is part of this repo");
    // Started from some other folder: the working directory plays no part.
    const was = process.cwd();
    process.chdir(newDir());
    let app;
    try {
      app = await createApp({ ...parts().opts, dataDir: newDir() });
      apps.push(app);
    } finally { process.chdir(was); }
    const { port } = await app.start();
    const res = await request(port, "GET", "/");
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-type"], "text/html; charset=utf-8");
    assert.equal(res.text, fs.readFileSync(index, "utf8"));
    await app.stop();
  });

  test("webRoot: false means no web folder at all: \"/\" is the status page even though apps/web is there", async () => {
    const web = newDir();
    fs.writeFileSync(path.join(web, "index.html"), "from env");
    // Not even one named in the environment.
    const app = await createApp({ ...parts({ env: { JOB_HOUND_WEB_ROOT: web } }).opts, dataDir: newDir(), webRoot: false });
    apps.push(app);
    const { port } = await app.start();
    const res = await request(port, "GET", "/");
    assert.equal(res.status, 200);
    assert.match(res.text, /is running/);
    assert.match(res.text, /without a web folder/);
    assert.equal((await request(port, "GET", "/js/app.js")).status, 404);
    await app.stop();
  });

  test("webRootFrom: an option, then the environment, then the bundled app when it has an index.html, else none", () => {
    const bundled = newDir();
    const empty = newDir();
    fs.writeFileSync(path.join(bundled, "index.html"), "x");
    fs.mkdirSync(path.join(empty, "index.html"));   // a folder by that name is not a page
    assert.equal(webRootFrom("D:/given", { JOB_HOUND_WEB_ROOT: "E:/env" }, bundled), "D:/given");
    assert.equal(webRootFrom("  ", { JOB_HOUND_WEB_ROOT: " E:/env " }, bundled), "E:/env");
    assert.equal(webRootFrom(undefined, {}, bundled), bundled);
    assert.equal(webRootFrom(undefined, { JOB_HOUND_WEB_ROOT: "  " }, bundled), bundled, "a blank variable is not set");
    assert.equal(webRootFrom(undefined, {}, empty), "", "no index.html: the status page, as before");
    assert.equal(webRootFrom(undefined, {}, path.join(empty, "not-there")), "");
    assert.equal(webRootFrom(false, { JOB_HOUND_WEB_ROOT: "E:/env" }, bundled), "", "false: none, whatever else is set");
  });

  test("a port that is not a number is refused with a sentence before anything is opened", async () => {
    const dataDir = newDir();
    const p = parts({ port: "eighty" });
    await assert.rejects(createApp({ ...p.opts, dataDir }), /"eighty" is not a port number/);
    assert.equal(fs.existsSync(path.join(dataDir, "job-hound.db")), false);
  });

  test("portFrom reads numbers, digits in text, and falls back when nothing was given", () => {
    assert.equal(DEFAULT_PORT, 8787);
    assert.equal(portFrom(undefined), 8787);
    assert.equal(portFrom(null), 8787);
    assert.equal(portFrom(""), 8787);
    assert.equal(portFrom(undefined, 9000), 9000);
    assert.equal(portFrom(0), 0);
    assert.equal(portFrom("8080"), 8080);
    assert.equal(portFrom(" 8080 "), 8080);
    assert.equal(portFrom(65535), 65535);
    for (const bad of ["-1", "65536", 65536, -1, "80.5", 80.5, "0x50", "1e3", "abc", NaN, {}]) {
      assert.throws(() => portFrom(bad), /is not a port number/, String(bad));
    }
  });
});

describe("when the port is taken", () => {
  test("start() says so in a sentence, and the app can still be stopped cleanly", async () => {
    const blocker = http.createServer();
    await new Promise(resolve => blocker.listen({ host: "127.0.0.1", port: 0 }, resolve));
    const taken = blocker.address().port;
    try {
      const { app, dataDir } = await make({ port: taken });
      const err = await app.start().then(() => null, e => e);
      assert.ok(err, "start() failed");
      assert.equal(err.code, "EADDRINUSE");
      assert.equal(err.message, `Port ${taken} is already in use, most likely by another copy of Job Hound. Close that one, or start this one on a different port with --port.`);
      await app.stop();
      fs.rmSync(dataDir, { recursive: true });
    } finally {
      await new Promise(resolve => blocker.close(resolve));
    }
  });
});

describe("when a part cannot be built", () => {
  test("createApp fails with that part's error and leaves no open database behind", async () => {
    const dataDir = newDir();
    const p = parts({ scheduler: () => { throw new Error("The scheduler could not be made."); } });
    await assert.rejects(createApp({ ...p.opts, dataDir }), /The scheduler could not be made\./);
    // The database file is not held open: it can be removed, and the folder used again.
    fs.rmSync(path.join(dataDir, "job-hound.db"));
    const again = await make({}, dataDir);
    await again.app.stop();
  });
});

describe("the default runtime", () => {
  test("is the shared AgentRuntime, made without asking any provider anything", async () => {
    const { app } = await make({ runtime: undefined });
    assert.ok(app.ctx.runtime instanceof AgentRuntime);
    assert.deepEqual(app.ctx.runtime.registry.cachedProviders({ probed: false, stale: true }), [], "no provider was looked for");
    await app.stop();
  });
});
