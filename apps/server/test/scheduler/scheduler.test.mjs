// The local scheduler: when it starts a search and when it leaves well alone.
// A real store on an in-memory database, a clock moved by hand, an engine that
// only records what it was asked to start, and timers the test fires itself.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createScheduler } from "../../src/scheduler.mjs";
import { openDb, closeDb } from "../../src/core/db.mjs";
import { createStore } from "../../src/core/store.mjs";
import { resolvePaths, ensurePaths } from "../../src/core/paths.mjs";
import { createEngine } from "../../src/tasks/engine.mjs";

const T0 = "2026-12-08T10:00:00.000Z";
const HOUR = 3600000;
const DAY = 24 * HOUR;
const ago = ms => new Date(Date.parse(T0) - ms).toISOString();

/** An engine that keeps a list of tasks and records every start. Like the real one, it announces "task" events. */
function fakeEngine(clock) {
  const tasks = [];
  const started = [];
  return Object.assign(new EventEmitter(), {
    tasks, started,
    // A task reaching a new state, announced the way the real engine does.
    settle(task, state) {
      task.state = state;
      this.emit("task", { id: task.id, kind: task.kind, state, createdAt: task.createdAt });
    },
    list: () => [...tasks].reverse(),             // newest first, like the real one
    start(kind, given, pipeline) {
      const task = { id: `t${tasks.length + 1}`, kind, state: "running", createdAt: new Date(clock.ms).toISOString(), options: given?.options };
      tasks.push(task);
      started.push({ kind, given, pipeline, task });
      return task;
    },
    // A task that is already there (from before, or started by someone else).
    add(kind, state, createdAt) {
      const task = { id: `x${tasks.length + 1}`, kind, state, createdAt };
      tasks.push(task);
      return task;
    }
  });
}

/** Timers that only run when the test says so. */
function fakeTimers() {
  const pending = [];
  let seq = 0;
  const make = (kind, fn, ms) => {
    const handle = { id: ++seq, kind, fn, ms, unrefed: false, unref() { this.unrefed = true; return this; } };
    pending.push(handle);
    return handle;
  };
  const drop = handle => { const i = pending.indexOf(handle); if (i >= 0) pending.splice(i, 1); };
  return {
    pending,
    setTimeout: (fn, ms) => make("timeout", fn, ms),
    setInterval: (fn, ms) => make("interval", fn, ms),
    clearTimeout: drop,
    clearInterval: drop,
    // Fire every timer of a kind once (a timeout is used up, an interval stays).
    async fire(kind) {
      for (const handle of pending.filter(h => h.kind === kind)) {
        if (kind === "timeout") drop(handle);
        await handle.fn();
      }
    }
  };
}

const settle = async (turns = 6) => { for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve)); };

/**
 * A model picker that only answers usable() (pipelines/llm.mjs): `answer`, a
 * value or a function, which the test can change at any time. Counts the asks.
 */
function fakeModels(answer = { ok: true, checked: true }) {
  const m = {
    answer, asked: [],
    async usable(stages) {
      m.asked.push(stages);
      return typeof m.answer === "function" ? m.answer() : m.answer;
    }
  };
  return m;
}
const NO_PROVIDER = { ok: false, stage: "discover", reason: "No AI provider is ready yet (Alpha: not signed in)." };

/** The live feed's listen()/publish() (core/events.mjs), and how many listen. */
function fakeFeed() {
  const listeners = new Set();
  return {
    listen(fn) { const entry = (t, d) => fn(t, d); listeners.add(entry); return () => listeners.delete(entry); },
    publish(type, data) { for (const fn of [...listeners]) fn(type, data); },
    get listening() { return listeners.size; }
  };
}

// profile: null leaves the profile out altogether; so does setupRow: null for
// the setup (a reviewed one is stored by default, as the walk-through stores
// it). llm / events: put on ctx when given.
function setup({ agent, pipelines, opts, profile = { target_titles: ["Process Engineer"] }, setupRow = { v: 1, done: true }, llm, events } = {}) {
  const db = openDb(":memory:");
  const clock = { ms: Date.parse(T0) };
  const now = () => new Date(clock.ms);
  const logged = [];
  const log = line => logged.push(String(line));
  const store = createStore(db, { now, log });
  if (profile !== null) store.setSetting("profile", profile);
  if (setupRow !== null) store.setSetting("setup", setupRow);
  if (agent !== undefined) store.setSetting("agent", agent);
  const engine = fakeEngine(clock);
  const search = async () => ({ ok: true });
  const ctx = { store, engine, now, log, pipelines: pipelines === undefined ? { search } : pipelines };
  if (llm) ctx.llm = llm;
  if (events) ctx.events = events;
  const timers = fakeTimers();
  const scheduler = createScheduler(ctx, { timers, ...opts });
  return { db, clock, store, engine, ctx, logged, search, timers, scheduler, close() { scheduler.stop(); closeDb(db); } };
}

describe("scheduler.tick: when a search is started", () => {
  test("enabled and never run: a search starts, marked as a scheduled one", async () => {
    const t = setup({ agent: { enabled: true, cadence: "weekly", last_run: null } });
    try {
      const out = await t.scheduler.tick();
      assert.equal(out.started, true);
      assert.equal(t.engine.started.length, 1);
      const call = t.engine.started[0];
      assert.equal(call.kind, "search");
      assert.deepEqual(call.given, { job: {}, options: { trigger: "schedule" } });
      assert.equal(call.pipeline, t.search, "the search pipeline from ctx.pipelines is what runs");
    } finally { t.close(); }
  });

  test("the weekly search is due from six days after the last run, not before", async () => {
    const t = setup({ agent: { enabled: true, cadence: "weekly", last_run: ago(6 * DAY - HOUR) } });
    try {
      assert.equal((await t.scheduler.tick()).started, false);
      assert.equal(t.engine.started.length, 0);
      t.clock.ms += HOUR;
      assert.equal((await t.scheduler.tick()).started, true);
      assert.equal(t.engine.started[0].given.options.trigger, "schedule");
    } finally { t.close(); }
  });

  test("daily means twenty hours after the last run, not a full day", async () => {
    // A search that started at 7:05 one morning is due again by the next
    // morning's check, wherever in the hour that falls.
    const t = setup({ agent: { enabled: true, cadence: "daily", last_run: ago(20 * HOUR - 60000) } });
    try {
      assert.equal((await t.scheduler.tick()).started, false);
      assert.equal(t.engine.started.length, 0);
      t.clock.ms += 60000;
      const out = await t.scheduler.tick();
      assert.equal(out.started, true);
      assert.equal(t.engine.started[0].given.options.trigger, "schedule");
    } finally { t.close(); }
  });

  test("every two weeks means thirteen days", async () => {
    const t = setup({ agent: { enabled: true, cadence: "biweekly", last_run: ago(7 * DAY) } });
    try {
      assert.equal((await t.scheduler.tick()).started, false);
      t.clock.ms += 6 * DAY;
      assert.equal((await t.scheduler.tick()).started, true);
    } finally { t.close(); }
  });

  test("a run the user asked for starts at once, however recent the last one, and is marked as requested", async () => {
    const t = setup({ agent: { enabled: true, cadence: "weekly", last_run: ago(2 * HOUR), run_requested: ago(HOUR) } });
    try {
      const out = await t.scheduler.tick();
      assert.equal(out.started, true);
      assert.deepEqual(t.engine.started[0].given, { job: {}, options: { trigger: "requested" } });
    } finally { t.close(); }
  });

  test("a request older than the last run was already served", async () => {
    const t = setup({ agent: { enabled: true, cadence: "weekly", last_run: ago(HOUR), run_requested: ago(2 * HOUR) } });
    try {
      assert.equal((await t.scheduler.tick()).started, false);
      assert.equal(t.engine.started.length, 0);
    } finally { t.close(); }
  });

  test("a setting saved without an enabled flag counts as switched on, as the app shows it", async () => {
    const t = setup({ agent: { cadence: "weekly" } });
    try {
      assert.equal((await t.scheduler.tick()).started, true);
    } finally { t.close(); }
  });
});

describe("scheduler.tick: when it leaves things alone", () => {
  test("switched off: nothing starts, even when a run was asked for", async () => {
    const t = setup({ agent: { enabled: false, cadence: "weekly", last_run: null, run_requested: ago(HOUR) } });
    try {
      const out = await t.scheduler.tick();
      assert.equal(out.started, false);
      assert.equal(t.engine.started.length, 0);
    } finally { t.close(); }
  });

  test("no agent setting at all: the search has never been set up, so nothing starts", async () => {
    const t = setup();
    try {
      assert.equal((await t.scheduler.tick()).started, false);
      assert.equal(t.engine.started.length, 0);
    } finally { t.close(); }
  });

  for (const state of ["queued", "running", "waiting"]) {
    test(`a search that is ${state} is not joined by a second one`, async () => {
      const t = setup({ agent: { enabled: true, last_run: null, run_requested: ago(HOUR) } });
      try {
        t.engine.add("search", state, ago(DAY));
        assert.equal((await t.scheduler.tick()).started, false);
        assert.equal(t.engine.started.length, 0);
      } finally { t.close(); }
    });
  }

  test("other kinds of task in progress, and searches that have ended, do not hold a search back", async () => {
    const t = setup({ agent: { enabled: true, last_run: null } });
    try {
      t.engine.add("tailor", "running", ago(HOUR));
      t.engine.add("apply", "waiting", ago(HOUR));
      t.engine.add("search", "done", ago(30 * DAY));
      t.engine.add("search", "failed", ago(20 * DAY));
      t.engine.add("search", "cancelled", ago(10 * DAY));
      assert.equal((await t.scheduler.tick()).started, true);
    } finally { t.close(); }
  });

  test("a scheduled search that ended without finishing is not retried every hour", async () => {
    // It failed before it could record a run, so by the calendar it is still due.
    const t = setup({ agent: { enabled: true, last_run: null } });
    try {
      assert.equal((await t.scheduler.tick()).started, true);
      t.engine.tasks[0].state = "failed";

      t.clock.ms += HOUR;
      assert.equal((await t.scheduler.tick()).started, false, "an hour later: too soon to spend another search on it");
      t.clock.ms += 4 * HOUR;
      assert.equal((await t.scheduler.tick()).started, false);
      t.clock.ms += HOUR + 1;
      assert.equal((await t.scheduler.tick()).started, true, "six hours on, it gets another go");
      assert.equal(t.engine.started.length, 2);
    } finally { t.close(); }
  });

  test("the wait after a failed search does not hold back a run the user asks for", async () => {
    const t = setup({ agent: { enabled: true, last_run: null } });
    try {
      await t.scheduler.tick();
      t.engine.tasks[0].state = "failed";
      t.clock.ms += 10 * 60000;
      t.store.updateSetting("agent", a => ({ ...a, run_requested: new Date(t.clock.ms).toISOString() }));
      const out = await t.scheduler.tick();
      assert.equal(out.started, true);
      assert.equal(t.engine.started[1].given.options.trigger, "requested");
    } finally { t.close(); }
  });

  test("one request starts one search: if that search fails, the same request is not served again", async () => {
    const t = setup({ agent: { enabled: true, last_run: ago(HOUR), run_requested: ago(60000) } });
    try {
      assert.equal((await t.scheduler.tick()).started, true);
      t.engine.tasks[0].state = "failed";       // it never stamped last_run or cleared the request

      t.clock.ms += DAY;
      assert.equal((await t.scheduler.tick()).started, false, "the user has not asked again");
      assert.equal(t.engine.started.length, 1);

      // Pressing Run now again is a new request.
      t.store.updateSetting("agent", a => ({ ...a, run_requested: new Date(t.clock.ms).toISOString() }));
      assert.equal((await t.scheduler.tick()).started, true);
      assert.equal(t.engine.started.length, 2);
    } finally { t.close(); }
  });
});

describe("scheduler.tick: a profile with nothing to search for", () => {
  for (const [what, profile] of [["no profile at all", null], ["an empty list of titles", { target_titles: [] }],
    ["titles that are only blanks", { target_titles: ["  ", ""] }]]) {
    test(`${what}: no scheduled search, but one the user asks for still starts (it tells them what is missing)`, async () => {
      const t = setup({ agent: { enabled: true, last_run: null }, profile });
      try {
        const out = await t.scheduler.tick();
        assert.equal(out.started, false);
        assert.match(out.reason, /target job titles/);
        t.store.updateSetting("agent", a => ({ ...a, run_requested: new Date(t.clock.ms).toISOString() }));
        const asked = await t.scheduler.tick();
        assert.equal(asked.started, true);
        assert.equal(t.engine.started[0].given.options.trigger, "requested");
      } finally { t.close(); }
    });
  }

  test("a single title saved as text counts, as it does for the search", async () => {
    const t = setup({ agent: { enabled: true, last_run: null }, profile: { target_titles: "Process Engineer" } });
    try {
      assert.equal((await t.scheduler.tick()).started, true);
    } finally { t.close(); }
  });
});

// Data from before setups existed (titles in the profile, no setup row) would
// be searched with the defaults: three bedrooms, no packs, no places. The
// first search after an upgrade must wait for the user's setup.
describe("scheduler.tick: titles but no setup yet", () => {
  test("no scheduled search until there is a setup, and the status says what to do", async () => {
    const t = setup({ agent: { enabled: true, last_run: null }, setupRow: null });
    try {
      const out = await t.scheduler.tick();
      assert.equal(out.started, false);
      assert.match(out.reason, /Review your setup in Agent → Setup, or import your setup file, before the weekly search runs\./);
      assert.equal(t.scheduler.status().reason, out.reason);
      assert.equal(t.engine.started.length, 0);
    } finally { t.close(); }
  });

  test("the setup arriving (saved in the app, or imported) starts the due search at once", async () => {
    const t = setup({ agent: { enabled: true, last_run: null }, setupRow: null });
    try {
      t.scheduler.start();
      await t.timers.fire("timeout");
      assert.equal(t.engine.started.length, 0);
      t.store.setSetting("setup", { v: 1, done: true });
      await settle();
      assert.equal(t.engine.started.length, 1);
      assert.equal(t.engine.started[0].given.options.trigger, "schedule");
    } finally { t.close(); }
  });

  test("a search the user asks for still starts (the search itself says the setup was never reviewed)", async () => {
    const t = setup({ agent: { enabled: true, last_run: null }, setupRow: null });
    try {
      t.store.updateSetting("agent", a => ({ ...a, run_requested: new Date(t.clock.ms).toISOString() }));
      const asked = await t.scheduler.tick();
      assert.equal(asked.started, true);
      assert.equal(t.engine.started[0].given.options.trigger, "requested");
    } finally { t.close(); }
  });
});

describe("scheduler: when a search ends", () => {
  test("Run now pressed while a search was running starts as soon as that search ends, not an hour later", async () => {
    const t = setup({ agent: { enabled: true, last_run: ago(HOUR) } });
    try {
      t.scheduler.start();
      const running = t.engine.add("search", "running", ago(10 * 60000));
      t.store.updateSetting("agent", a => ({ ...a, run_requested: T0 }));
      await settle();
      assert.equal(t.engine.started.length, 0, "a search is in progress");

      t.engine.settle(running, "done");
      await settle();
      assert.equal(t.engine.started.length, 1);
      assert.equal(t.engine.started[0].given.options.trigger, "requested");
    } finally { t.close(); }
  });

  test("a scheduled search that fails is not started again by its own ending", async () => {
    const t = setup({ agent: { enabled: true, last_run: null } });
    try {
      t.scheduler.start();
      await t.timers.fire("timeout");
      assert.equal(t.engine.started.length, 1);
      t.engine.settle(t.engine.tasks[0], "failed");
      await settle();
      assert.equal(t.engine.started.length, 1);
    } finally { t.close(); }
  });

  test("other tasks, and searches that are still going, cause no check", async () => {
    const t = setup({ agent: { enabled: true, last_run: ago(HOUR) } });
    try {
      let checks = 0;
      const getSetting = t.store.getSetting;
      t.store.getSetting = (...args) => { if (args[0] === "agent") checks++; return getSetting(...args); };
      t.scheduler.start();
      t.engine.settle(t.engine.add("tailor", "running", ago(HOUR)), "done");
      t.engine.settle(t.engine.add("search", "queued", ago(HOUR)), "running");
      await settle();
      assert.equal(checks, 0);
    } finally { t.close(); }
  });
});

describe("scheduler with the real task engine", () => {
  test("one search at a time, Run now during it is absorbed by its finish, and nothing more starts", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jh-"));
    const db = openDb(":memory:");
    const clock = { ms: Date.parse(T0) };
    const now = () => new Date(clock.ms);
    const logged = [];
    const log = line => logged.push(String(line));
    const store = createStore(db, { now, log });
    const engine = createEngine({ store, paths: ensurePaths(resolvePaths(root)), now, log });
    let finish;
    let runs = 0;
    // A search that waits to be told to finish, then records the run the way pipelines/search.mjs does.
    const search = async () => {
      runs++;
      await new Promise(resolve => { finish = resolve; });
      store.updateSetting("agent", a => ({ ...a, last_run: new Date(clock.ms).toISOString(), run_requested: null }));
      return { ok: true };
    };
    const ctx = { store, engine, now, log, pipelines: { search } };
    engine.setContext(ctx);
    const timers = fakeTimers();
    const scheduler = createScheduler(ctx, { timers });
    try {
      store.setSetting("profile", { target_titles: ["Process Engineer"] });
      store.setSetting("setup", { v: 1, done: true });
      store.setSetting("agent", { enabled: true, cadence: "weekly", last_run: null });
      scheduler.start();
      await timers.fire("timeout");
      await settle();
      assert.equal(runs, 1);
      assert.deepEqual(engine.list().map(t => [t.kind, t.state]), [["search", "running"]]);

      // The hourly check and the app's Run now, while it runs: nothing new.
      clock.ms += HOUR;
      assert.equal((await scheduler.tick()).started, false);
      store.updateSetting("agent", a => ({ ...a, run_requested: new Date(clock.ms).toISOString() }));
      await settle();
      assert.equal(engine.list().length, 1);

      // It finishes: last_run is stamped and the request cleared, so its end starts nothing.
      clock.ms += 60000;
      finish();
      await settle(12);
      assert.deepEqual(engine.list().map(t => [t.kind, t.state]), [["search", "done"]]);
      assert.equal(runs, 1);
      await timers.fire("interval");
      assert.equal(engine.list().length, 1, "and the next hourly check finds it not due");
    } finally {
      scheduler.stop();
      engine.flush();
      closeDb(db);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("scheduler.tick never throws", () => {
  test("an engine that refuses to start is a line in the log", async () => {
    const t = setup({ agent: { enabled: true, last_run: null } });
    try {
      t.engine.start = () => { throw new Error("no room"); };
      const out = await t.scheduler.tick();
      assert.equal(out.started, false);
      assert.ok(t.logged.some(line => /no room/.test(line)));
    } finally { t.close(); }
  });

  test("a check that fails tells the app a plain sentence; the details (a folder, the user's name in it) stay in the log", async () => {
    const t = setup({ agent: { enabled: true, last_run: null } });
    try {
      const where = "C:\\Users\\someone\\AppData\\Roaming\\job-hound\\tasks\\abc";
      t.engine.start = () => {
        throw Object.assign(new Error(`ENOSPC: no space left on device, mkdir '${where}'`), { code: "ENOSPC", syscall: "mkdir", path: where });
      };
      const out = await t.scheduler.tick();
      assert.equal(out.started, false);
      const status = t.scheduler.status();
      assert.equal(status.started, false);
      assert.equal(status.needsModel, false);
      assert.equal(status.reason, "Job Hound couldn't check whether a search is due. The Job Hound window on the computer says why.");
      assert.equal(out.reason, status.reason);
      assert.doesNotMatch(JSON.stringify(status), /someone|Users|ENOSPC/);
      assert.ok(t.logged.some(line => line.includes(where)), "the computer's log keeps the detail");
    } finally { t.close(); }
  });

  test("a store that cannot be read is a line in the log", async () => {
    const t = setup({ agent: { enabled: true, last_run: null } });
    try {
      t.ctx.store = { getSetting() { throw new Error("database is closed"); }, on() {}, off() {} };
      const scheduler = createScheduler(t.ctx, { timers: t.timers });
      const out = await scheduler.tick();
      assert.equal(out.started, false);
      assert.ok(t.logged.some(line => /database is closed/.test(line)));
    } finally { t.close(); }
  });

  test("no search pipeline to run: nothing starts, and it says so once", async () => {
    const t = setup({ agent: { enabled: true, last_run: null }, pipelines: {} });
    try {
      assert.equal((await t.scheduler.tick()).started, false);
      assert.equal((await t.scheduler.tick()).started, false);
      assert.equal(t.engine.started.length, 0);
      assert.equal(t.logged.filter(line => /search/i.test(line)).length, 1);
    } finally { t.close(); }
  });

  test("the pipeline is looked up when the tick runs, so it may be added to ctx after the scheduler is made", async () => {
    const t = setup({ agent: { enabled: true, last_run: null }, pipelines: null });
    try {
      const late = async () => ({});
      t.ctx.pipelines = { search: late };
      assert.equal((await t.scheduler.tick()).started, true);
      assert.equal(t.engine.started[0].pipeline, late);
    } finally { t.close(); }
  });

  test("a damaged agent setting, a log that throws, a clock that is not one: still no exception", async () => {
    for (const agent of ["yes", 7, [], { enabled: true, last_run: "not a date" }, { enabled: true, last_run: 12345, run_requested: {} }]) {
      const t = setup({ agent });
      try {
        t.ctx.log = () => { throw new Error("log is broken"); };
        t.ctx.now = () => "whenever";
        const out = await createScheduler(t.ctx, { timers: t.timers }).tick();
        assert.equal(typeof out.started, "boolean");
        assert.equal(typeof out.reason, "string");
      } finally { t.close(); }
    }
  });

  test("it needs a store and an engine to be made at all", () => {
    assert.throws(() => createScheduler({}), TypeError);
    assert.throws(() => createScheduler(), TypeError);
  });
});

describe("scheduler.start and stop", () => {
  test("start checks shortly after boot and then every hour, on timers that never keep the process alive", async () => {
    const t = setup({ agent: { enabled: true, last_run: null } });
    try {
      t.scheduler.start();
      assert.equal(t.engine.started.length, 0, "not during start itself: the server is still coming up");
      const boot = t.timers.pending.find(h => h.kind === "timeout");
      const hourly = t.timers.pending.find(h => h.kind === "interval");
      assert.ok(boot && boot.ms > 0 && boot.ms <= 60000, "the first check comes within a minute of boot");
      assert.equal(hourly.ms, HOUR);
      assert.ok(t.timers.pending.every(h => h.unrefed), "every timer is unref'd");

      await t.timers.fire("timeout");
      assert.equal(t.engine.started.length, 1);

      // The run finishes and stamps itself; six days of hourly checks later it is due again.
      t.engine.tasks[0].state = "done";
      t.store.setSetting("agent", { enabled: true, last_run: new Date(t.clock.ms).toISOString() });
      await settle();
      await t.timers.fire("interval");
      assert.equal(t.engine.started.length, 1);
      t.clock.ms += 6 * DAY;
      await t.timers.fire("interval");
      assert.equal(t.engine.started.length, 2);
    } finally { t.close(); }
  });

  test("Run now in the app (run_requested written to the agent setting) starts a search without waiting for the hour", async () => {
    const t = setup({ agent: { enabled: true, last_run: ago(HOUR) } });
    try {
      t.scheduler.start();
      // Exactly what the app writes: the row, with a client-side stamp.
      t.store.putSettingRow({ key: "agent", payload: { enabled: true, last_run: ago(HOUR), run_requested: T0 }, updated_at: "2026-12-08T10:00:00.500Z" });
      assert.equal(t.engine.started.length, 0, "the write itself returns first; the check follows it");
      await settle();
      assert.equal(t.engine.started.length, 1);
      assert.equal(t.engine.started[0].given.options.trigger, "requested");
    } finally { t.close(); }
  });

  test("several changes in a row cause one check, and other settings cause none", async () => {
    const t = setup({ agent: { enabled: true, last_run: ago(HOUR) } });
    try {
      let ticks = 0;
      const getSetting = t.store.getSetting;
      t.store.getSetting = (...args) => { if (args[0] === "agent") ticks++; return getSetting(...args); };
      t.scheduler.start();

      t.store.setSetting("profile", { target_titles: ["x"] });
      t.store.setSetting("weights", { weights: {} });
      await settle();
      assert.equal(ticks, 0);

      t.store.setSetting("agent", { enabled: true, last_run: ago(HOUR), cadence: "biweekly" });
      t.store.setSetting("agent", { enabled: true, last_run: ago(HOUR), cadence: "weekly" });
      t.store.setSetting("agent", { enabled: false, last_run: ago(HOUR), cadence: "weekly" });
      await settle();
      assert.equal(ticks, 1);
      assert.equal(t.engine.started.length, 0);
    } finally { t.close(); }
  });

  test("the search's own write to the agent setting does not start a second search", async () => {
    const t = setup({ agent: { enabled: true, last_run: null } });
    try {
      t.scheduler.start();
      await t.timers.fire("timeout");
      assert.equal(t.engine.started.length, 1);
      // Still running, it stamps the run and clears the request.
      t.store.updateSetting("agent", a => ({ ...a, last_run: new Date(t.clock.ms).toISOString(), run_requested: null }));
      await settle();
      assert.equal(t.engine.started.length, 1);
    } finally { t.close(); }
  });

  test("stop cancels the timers and stops listening; start twice is the same as once", async () => {
    const t = setup({ agent: { enabled: true, last_run: ago(HOUR) } });
    try {
      t.scheduler.start();
      t.scheduler.start();
      assert.equal(t.timers.pending.length, 2, "one boot timer and one hourly timer, not two of each");
      assert.equal(t.store.listenerCount("setting"), 1);
      assert.equal(t.engine.listenerCount("task"), 1);

      t.scheduler.stop();
      assert.equal(t.timers.pending.length, 0);
      assert.equal(t.store.listenerCount("setting"), 0);
      assert.equal(t.engine.listenerCount("task"), 0);

      t.store.setSetting("agent", { enabled: true, last_run: ago(HOUR), run_requested: T0 });
      await settle();
      assert.equal(t.engine.started.length, 0, "a stopped scheduler starts nothing");
      t.scheduler.stop();      // twice is fine
    } finally { t.close(); }
  });

  test("a change that arrives just before stop does not run a check after it", async () => {
    const t = setup({ agent: { enabled: true, last_run: ago(HOUR) } });
    try {
      t.scheduler.start();
      t.store.setSetting("agent", { enabled: true, last_run: ago(HOUR), run_requested: T0 });
      t.scheduler.stop();
      await settle();
      assert.equal(t.engine.started.length, 0);
    } finally { t.close(); }
  });

  test("a store that cannot announce changes still gets its hourly check", async () => {
    const t = setup({ agent: { enabled: true, last_run: null } });
    try {
      const plain = { getSetting: (...args) => t.store.getSetting(...args) };      // no on / off
      const scheduler = createScheduler({ ...t.ctx, store: plain }, { timers: t.timers });
      scheduler.start();
      await t.timers.fire("timeout");
      assert.equal(t.engine.started.length, 1);
      scheduler.stop();
      assert.equal(t.timers.pending.length, 0);
    } finally { t.close(); }
  });

  test("with real timers, a started scheduler does not keep the process from exiting", () => {
    // No stop() on purpose: if a timer here were not unref'd, this test file
    // would hang instead of finishing.
    const db = openDb(":memory:");
    const store = createStore(db, { log: () => {} });
    const scheduler = createScheduler({ store, engine: fakeEngine({ ms: 0 }), now: () => new Date(), log: () => {}, pipelines: {} });
    scheduler.start();
    assert.equal(typeof scheduler.tick, "function");
  });
});

// The setup wizard switches the search on before any AI provider may be
// connected and says the first search "starts as soon as an AI provider is
// connected". Before this, a search with no provider ran anyway, recorded an
// empty run and moved last_run, so the next one was not due for a week.
describe("scheduler: no AI model yet", () => {
  test("with no provider, a due search is held back hour after hour, the model check is the only cost, and the status says why", async () => {
    const llm = fakeModels(NO_PROVIDER);
    const t = setup({ agent: { enabled: true, cadence: "weekly", last_run: null }, llm });
    try {
      t.scheduler.start();
      await t.timers.fire("timeout");
      for (let hour = 0; hour < 72; hour++) {
        t.clock.ms += HOUR;
        await t.timers.fire("interval");
      }
      assert.equal(t.engine.started.length, 0, "three days of hourly checks started nothing");
      assert.equal(llm.asked.length, 73, "one look at the providers per check, no more");
      assert.deepEqual(llm.asked[0], ["discover", "score"], "the stages a search asks");
      const status = t.scheduler.status();
      assert.equal(status.started, false);
      assert.equal(status.needsModel, true);
      assert.equal(status.reason, "No AI provider is ready yet (Alpha: not signed in). The search is due and starts by itself as soon as a model can be reached.");
      assert.equal(status.checkedAt, new Date(t.clock.ms).toISOString());
      assert.equal(t.logged.filter(line => /waits for an AI model/.test(line)).length, 1, "said once, not every hour");
    } finally { t.close(); }
  });

  test("tick() answers the same", async () => {
    const t = setup({ agent: { enabled: true, last_run: null }, llm: fakeModels(NO_PROVIDER) });
    try {
      const out = await t.scheduler.tick();
      assert.deepEqual([out.started, out.needsModel], [false, true]);
      assert.match(out.reason, /^No AI provider is ready yet/);
    } finally { t.close(); }
  });

  for (const [what, change] of [
    ["a provider is switched on (the providers setting)", t => t.store.setSetting("providers", { alpha: { enabled: true } })],
    ["a model is chosen (the models setting)", t => t.store.setSetting("models", { primary: { provider: "alpha", model: "alpha-1", effort: "" }, stages: {} })],
    ["the provider list is read and a provider is found signed in (the feed's providers event)", t => t.ctx.events.publish("providers", { changed: "catalog" })]
  ]) {
    test(`${what}: the search starts at once, not at the next hourly check`, async () => {
      const llm = fakeModels(NO_PROVIDER);
      const t = setup({ agent: { enabled: true, last_run: null }, llm, events: fakeFeed() });
      try {
        t.scheduler.start();
        await t.timers.fire("timeout");
        assert.equal(t.engine.started.length, 0);

        t.clock.ms += 5 * 60000;
        llm.answer = { ok: true, checked: true };
        change(t);
        assert.equal(t.engine.started.length, 0, "the change itself returns first; the check follows it");
        await settle();
        assert.equal(t.engine.started.length, 1);
        assert.equal(t.engine.started[0].given.options.trigger, "schedule");
        assert.equal(t.scheduler.status().started, true);
        assert.equal(t.scheduler.status().needsModel, false);
      } finally { t.close(); }
    });
  }

  test("other events on the feed cause no check, and stop() stops listening to it", async () => {
    const llm = fakeModels(NO_PROVIDER);
    const events = fakeFeed();
    const t = setup({ agent: { enabled: true, last_run: null }, llm, events });
    try {
      t.scheduler.start();
      assert.equal(events.listening, 1);
      events.publish("job", { id: "x" });
      events.publish("task", { kind: "tailor", state: "done" });
      await settle();
      assert.equal(llm.asked.length, 0);
      t.scheduler.stop();
      assert.equal(events.listening, 0);
      llm.answer = { ok: true, checked: true };
      events.publish("providers", { changed: "models" });
      await settle();
      assert.equal(t.engine.started.length, 0, "a stopped scheduler starts nothing");
    } finally { t.close(); }
  });

  test("an install or sign-in under way causes no check; the list changing at its end does", async () => {
    const llm = fakeModels(NO_PROVIDER);
    const events = fakeFeed();
    const t = setup({ agent: { enabled: true, last_run: null }, llm, events });
    try {
      t.scheduler.start();
      for (let i = 0; i < 3; i++) {
        events.publish("providers", { changed: "setup", id: "alpha" });
        await settle();
      }
      assert.equal(llm.asked.length, 0, "the providers are not looked at in the middle of it");
      llm.answer = { ok: true, checked: true };
      events.publish("providers", { changed: "setup", id: "alpha" });
      events.publish("providers", { changed: "catalog" });
      await settle();
      assert.equal(llm.asked.length, 1);
      assert.equal(t.engine.started.length, 1);
    } finally { t.close(); }
  });

  test("a search that stopped before any model was asked is no reason to wait: the next check after a provider appears starts one", async () => {
    const llm = fakeModels();
    const t = setup({ agent: { enabled: true, last_run: null }, llm });
    try {
      // Ten minutes ago a search stopped at once: no provider (its result says noModel).
      const stopped = t.engine.add("search", "done", ago(10 * 60000));
      stopped.result = { ok: false, skipped: true, noModel: true, message: "No AI provider is ready yet." };
      const out = await t.scheduler.tick();
      assert.equal(out.started, true);
      assert.equal(t.engine.started[0].given.options.trigger, "schedule");
    } finally { t.close(); }
  });

  test("a search that reached a model and then failed still holds the next one back for the retry gap", async () => {
    const t = setup({ agent: { enabled: true, last_run: null }, llm: fakeModels() });
    try {
      const failed = t.engine.add("search", "failed", ago(10 * 60000));
      failed.result = null;
      t.engine.add("search", "done", ago(20 * 60000)).result = { ok: true, noModel: false };
      const out = await t.scheduler.tick();
      assert.equal(out.started, false);
      assert.match(out.reason, /short while ago/);
      t.clock.ms += 6 * HOUR;
      assert.equal((await t.scheduler.tick()).started, true);
    } finally { t.close(); }
  });

  test("no loop: a scheduled search that stops for want of a model is not followed by another until a provider appears", async () => {
    // The providers can change between the scheduler's look and the search's
    // own: the search then stops with noModel. Its ending is a check, which
    // finds no model and starts nothing — and so does every hour after.
    const llm = fakeModels();
    const t = setup({ agent: { enabled: true, last_run: null }, llm, events: fakeFeed() });
    try {
      t.scheduler.start();
      await t.timers.fire("timeout");
      assert.equal(t.engine.started.length, 1);
      llm.answer = NO_PROVIDER;
      const first = t.engine.tasks[0];
      first.result = { ok: false, skipped: true, noModel: true, message: NO_PROVIDER.reason };
      t.engine.settle(first, "done");
      await settle();
      assert.equal(t.engine.started.length, 1, "its ending found no model, so nothing new");
      for (let hour = 0; hour < 24; hour++) {
        t.clock.ms += HOUR;
        await t.timers.fire("interval");
      }
      assert.equal(t.engine.started.length, 1, "nor in the day after");

      llm.answer = { ok: true, checked: true };
      t.ctx.events.publish("providers", { changed: "providers", id: "alpha" });
      await settle();
      assert.equal(t.engine.started.length, 2, "and the provider's arrival starts one at once");
    } finally { t.close(); }
  });

  test("Run now through the agent setting is not held back: like Run now it starts, and the search says what is missing", async () => {
    const llm = fakeModels(NO_PROVIDER);
    const t = setup({ agent: { enabled: true, last_run: ago(HOUR), run_requested: T0 }, llm });
    try {
      const out = await t.scheduler.tick();
      assert.equal(out.started, true);
      assert.equal(t.engine.started[0].given.options.trigger, "requested");
      assert.equal(llm.asked.length, 0, "no need to look");
    } finally { t.close(); }
  });

  test("the providers are only looked at when a scheduled search would otherwise start", async () => {
    for (const agent of [{ enabled: false, last_run: null }, { enabled: true, last_run: ago(HOUR) }]) {
      const llm = fakeModels(NO_PROVIDER);
      const t = setup({ agent, llm });
      try {
        await t.scheduler.tick();
        assert.equal(llm.asked.length, 0, JSON.stringify(agent));
        assert.equal(t.scheduler.status().needsModel, false);
      } finally { t.close(); }
    }
    const noTitles = setup({ agent: { enabled: true, last_run: null }, profile: null, llm: fakeModels(NO_PROVIDER) });
    try {
      const out = await noTitles.scheduler.tick();
      assert.match(out.reason, /target job titles/, "nothing to search for is said first");
      assert.equal(noTitles.ctx.llm.asked.length, 0);
    } finally { noTitles.close(); }
  });

  test("whatever changes while the providers are being read is decided again before a search starts", async () => {
    const gate = Promise.withResolvers();
    const llm = fakeModels(() => gate.promise);
    const t = setup({ agent: { enabled: true, last_run: null }, llm });
    try {
      const pending = t.scheduler.tick();
      await settle(2);
      assert.equal(llm.asked.length, 1);
      // Run now in the app started a search meanwhile.
      t.engine.add("search", "running", new Date(t.clock.ms).toISOString());
      gate.resolve({ ok: true, checked: true });
      const out = await pending;
      assert.equal(out.started, false);
      assert.equal(out.reason, "A search is already in progress.");
      assert.equal(t.engine.started.length, 0);

      // The switch turned off meanwhile.
      const gate2 = Promise.withResolvers();
      llm.answer = () => gate2.promise;
      t.engine.tasks.at(-1).state = "done";
      t.clock.ms += 7 * HOUR;
      const again = t.scheduler.tick();
      await settle(2);
      t.store.updateSetting("agent", a => ({ ...a, enabled: false }));
      gate2.resolve({ ok: true });
      assert.equal((await again).started, false);
      assert.equal(t.engine.started.length, 0);
    } finally { t.close(); }
  });

  test("a model picker that cannot answer is not a reason to hold the search back: the search finds out itself", async () => {
    for (const llm of [{ usable: async () => { throw new Error("catalog broke"); } }, { usable: async () => undefined }, { usable: "no" }, {}]) {
      const t = setup({ agent: { enabled: true, last_run: null }, llm });
      try {
        assert.equal((await t.scheduler.tick()).started, true);
      } finally { t.close(); }
    }
  });
});

describe("scheduler with the real task engine, model picker and search", () => {
  test("no provider: nothing starts and nothing is recorded; the provider signs in and is switched on: the search starts at once and records its run", async () => {
    const { AgentRuntime, ProviderRegistry } = await import("@job-hound/agent-runtime");
    const { createLlm } = await import("../../src/pipelines/llm.mjs");
    const { searchPipeline } = await import("../../src/pipelines/search.mjs");
    const { createEvents } = await import("../../src/core/events.mjs");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jh-"));
    const db = openDb(":memory:");
    const clock = { ms: Date.parse(T0) };
    const now = () => new Date(clock.ms);
    const logged = [];
    const log = line => logged.push(String(line));
    const store = createStore(db, { now, log });
    const engine = createEngine({ store, paths: ensurePaths(resolvePaths(root)), now, log });
    const events = createEvents({ log });
    // One provider, installed but not signed in. Its catalog entry is looked
    // at afresh every time (no minute's reuse), so signing in shows at once.
    const alpha = { signedIn: false, calls: 0 };
    const driver = {
      id: "alpha", displayName: "Alpha", protocol: "mock",
      inspect: () => ({ id: "alpha", displayName: "Alpha", protocol: "mock", installed: true, binaryPath: "/bin/alpha" }),
      create: () => ({
        listModels: async () => ({ authenticated: alpha.signedIn, models: alpha.signedIn ? [{ id: "alpha-1", provider: "alpha", displayName: "Alpha 1", efforts: [], isDefault: true }] : [] }),
        structured: async () => { alpha.calls++; throw new Error("no model call is expected: the board lists nothing"); },
        runAgent: async () => { throw new Error("not used"); }
      })
    };
    const runtime = new AgentRuntime({ registry: new ProviderRegistry({ drivers: [driver], catalogTtlMs: 0 }) });
    const llm = createLlm({ runtime, store });
    const emptyBoard = url => (url.startsWith("https://boards-api.greenhouse.io/v1/boards/acme/jobs")
      ? { ok: true, status: 200, url, headers: new Map([["content-type", "application/json"]]), json: async () => ({ jobs: [] }), text: async () => "{\"jobs\":[]}" }
      : undefined);
    const ctx = {
      store, engine, events, llm, now, log, pipelines: { search: searchPipeline },
      fetch: async url => emptyBoard(String(url)) || { ok: false, status: 404, url: String(url), headers: new Map(), json: async () => ({}), text: async () => "" },
      enrich: { resolveCorrections: async () => ({ changed: [], resolved: 0 }), enrichJob: async job => job },
      search: { boards: [{ type: "greenhouse", token: "acme", name: "Acme", expectMin: 0 }], sleep: async () => {}, env: {}, config: {} }
    };
    engine.setContext(ctx);
    const timers = fakeTimers();
    const scheduler = createScheduler(ctx, { timers });
    const waitFor = async (check, what) => {
      for (let i = 0; i < 400; i++) { if (check()) return; await new Promise(resolve => setImmediate(resolve)); }
      throw new Error(`timed out waiting for ${what}`);
    };
    try {
      store.setSetting("profile", { target_titles: ["Process Engineer"], run: { discover: false } });
      store.setSetting("setup", { v: 1, done: true });
      // What the setup wizard does: the search on, never run.
      store.setSetting("agent", { enabled: true, cadence: "weekly", last_run: null });
      scheduler.start();
      await timers.fire("timeout");
      for (let hour = 0; hour < 5; hour++) { clock.ms += HOUR; await timers.fire("interval"); }
      assert.equal(engine.list().length, 0, "no search task at all");
      assert.equal(store.getSetting("agent").last_run, null);
      assert.equal(scheduler.status().needsModel, true);
      assert.match(scheduler.status().reason, /^No AI provider is ready yet \(Alpha: not signed in\)\./);

      // The user signs in to the provider's program and switches it on in the app.
      alpha.signedIn = true;
      store.setSetting("providers", { alpha: { enabled: true } });
      await waitFor(() => engine.list().some(t => t.state === "done"), "the search to run and finish");
      const [task] = engine.list();
      assert.equal(task.options.trigger, "schedule");
      assert.equal(task.result.ok, true, task.result.message);
      assert.equal(store.getSetting("agent").last_run, new Date(clock.ms).toISOString(), "this run is recorded");
      assert.equal(store.getSetting("agent_log").runs.length, 1);
      assert.equal(alpha.calls, 0);
    } finally {
      scheduler.stop();
      engine.flush();
      events.close();
      closeDb(db);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
