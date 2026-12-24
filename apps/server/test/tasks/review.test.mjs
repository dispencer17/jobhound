// Harder cases for the engine. Each one
// names the way it used to go wrong (or the way it must never go wrong).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { LIMITS, TaskCancelled, safeFileName } from "../../src/tasks/engine.mjs";
import { setup, settle, until, blocker, T0 } from "./helpers.mjs";

const ENDED = new Set(["done", "failed", "cancelled"]);
const PRIVATE = ["docs", "profile", "applicant", "skillFacts", "roles"];

// Sixty quick tasks, one second apart, each finished before the next starts.
async function runQuick(s, engine, n, kind = "cleanup") {
  const made = [];
  for (let i = 0; i < n; i++) {
    s.clock.ms += 1000;
    const task = engine.start(kind, {}, async () => ({ i }));
    made.push(task);
    await until(() => task.state === "done", `quick task ${i} to finish`);
  }
  await settle();
  return made;
}

describe("which finished tasks are kept", () => {
  // Keeping "the 60 newest tasks by the time they were STARTED" went wrong. An application that waited an hour for its review while 60
  // other tasks came and went was therefore the oldest task at the moment it
  // finished — and was deleted, result, files and row, in the same tick. The
  // app heard "done" and then got "no such task".
  test("a long-running task is not thrown away the moment it finishes, however many newer tasks there are", async () => {
    const s = setup();
    try {
      const b = blocker();
      const long = s.engine.start("apply", { job: { id: "long" } }, async t => {
        t.addFile({ name: "confirmation.png", kind: "screenshot", data: Buffer.from([1, 2, 3]), mirror: false });
        return b.fn(t);
      });
      await settle();
      const quick = await runQuick(s, s.engine, 60);
      s.clock.ms += 1000;
      b.release({ outcome: "submitted" });
      await until(() => long.state === "done", "the long task to finish");
      await settle();

      assert.equal(s.engine.get(long.id), long, "still known to the engine");
      assert.deepEqual(long.result, { outcome: "submitted" });
      assert.equal(s.row(long.id)?.state, "done");
      assert.deepEqual(s.row(long.id).json.result, { outcome: "submitted" });
      assert.ok(fs.existsSync(long.filePath("confirmation.png")), "its files are still there to download");
      // Room was made by letting go of the task that finished longest ago.
      assert.equal(s.engine.get(quick[0].id), null);
      assert.equal(s.row(quick[0].id), null);
      assert.equal(s.engine.list().length, 60);
      assert.equal(s.rows().length, 60);
    } finally { s.close(); }
  });

  // Adding 70 roles at once: three run, the rest queue. The first ones to
  // finish are also the first ones created, so "newest 60 by start time"
  // deleted every early result while the app was still collecting it.
  test("a backlog longer than 60: the results that finish first are kept until 60 newer results exist", async () => {
    const s = setup();
    try {
      const b = blocker();
      const tasks = Array.from({ length: 70 }, (_, i) => s.engine.start("addrole", { job: { id: `role-${i}` } }, b.fn));
      await settle();
      for (let i = 0; i < 5; i++) {
        s.clock.ms += 1000;
        b.release({ n: i });
        await until(() => tasks[i].state === "done", `role ${i} to finish`);
        await settle();
      }
      for (let i = 0; i < 5; i++) {
        assert.equal(s.engine.get(tasks[i].id), tasks[i], `role ${i} is still there to collect`);
        assert.deepEqual(s.row(tasks[i].id).json.result, { n: i });
      }
      assert.equal(s.engine.list().length, 70);
      assert.equal(tasks.filter(t => t.state === "running").length, LIMITS.addrole);
    } finally { s.close(); }
  });

  test("the finished tasks that go first are the ones that ended longest ago, not the ones that started first", async () => {
    const s = setup();
    try {
      const b = blocker();
      // Started first, finished last.
      const early = s.engine.start("tailor", { job: { id: "early" } }, b.fn);
      await settle();
      const quick = await runQuick(s, s.engine, 59);
      s.clock.ms += 1000;
      b.release({ fit: 7 });
      await until(() => early.state === "done", "the early task to finish");
      await settle();
      assert.equal(s.engine.list().length, 60, "exactly 60 finished: nothing has to go yet");

      s.clock.ms += 1000;
      const extra = s.engine.start("cleanup", {}, async () => ({ ok: true }));
      await until(() => extra.state === "done", "one more to finish");
      await settle();
      assert.equal(s.engine.list().length, 60);
      assert.equal(s.engine.get(quick[0].id), null, "the one that ended longest ago went");
      assert.equal(s.engine.get(early.id), early, "the one that ended a moment ago stayed");
    } finally { s.close(); }
  });

  test("tasks in progress do not count against the 60", async () => {
    const s = setup();
    try {
      const b = blocker();
      const active = [
        s.engine.start("apply", {}, b.fn), s.engine.start("apply", {}, b.fn),
        s.engine.start("search", {}, t => t.wait("anything", {}))
      ];
      await settle();
      const quick = await runQuick(s, s.engine, 60);
      assert.equal(s.engine.list().length, 63);
      for (const task of quick) assert.equal(s.engine.get(task.id), task);
      for (const task of active) assert.equal(s.engine.get(task.id), task);
    } finally { s.close(); }
  });
});

describe("the order of events", () => {
  // A listener may answer or cancel a task from inside the event (the code
  // says so itself). The change it causes used to be delivered to the OTHER
  // listeners first, and the event that caused it second: the SSE hub's last
  // word on the task was then "waiting", for a task that was running again.
  test("a listener that answers from inside the event does not make the other listeners see the states out of order", async () => {
    const s = setup();
    try {
      const engine = s.makeEngine();
      const hub = [];
      engine.on("task", e => { if (e.state === "waiting") engine.get(e.id).provide({ auto: true }); });
      engine.on("task", e => hub.push(e.state));
      const task = engine.start("tailor", {}, async t => ({ got: await t.wait("questions", {}) }));
      await until(() => task.state === "done", "the task to finish");
      assert.deepEqual(task.result, { got: { auto: true } });
      assert.deepEqual(hub, ["running", "waiting", "running", "done"]);
    } finally { s.close(); }
  });

  test("a listener that cancels a queued task from inside the event: every listener hears queued, then cancelled", () => {
    const s = setup();
    try {
      const engine = s.makeEngine();
      const hub = [];
      engine.on("task", e => { if (e.state === "queued") engine.get(e.id).cancel(); });
      engine.on("task", e => hub.push(`${e.job.id}:${e.state}`));
      const b = blocker();
      engine.start("apply", { job: { id: "a" } }, b.fn);
      const second = engine.start("apply", { job: { id: "b" } }, b.fn);
      assert.equal(second.state, "cancelled");
      assert.deepEqual(hub, ["a:running", "b:queued", "b:cancelled"]);
    } finally { s.close(); }
  });

  test("a listener that throws while another event is waiting its turn does not lose that event", async () => {
    const s = setup();
    try {
      const engine = s.makeEngine();
      const hub = [];
      engine.on("task", e => {
        if (e.state !== "waiting") return;
        engine.get(e.id).provide({});
        throw new Error("listener fell over");
      });
      engine.on("task", e => hub.push(e.state));
      const task = engine.start("tailor", {}, async t => { await t.wait("questions", {}); return {}; });
      await until(() => task.state === "done", "the task to finish");
      assert.deepEqual(hub, ["running", "waiting", "running", "done"]);
      // And the engine still delivers events afterwards.
      const next = engine.start("tailor", {}, async () => ({}));
      await until(() => next.state === "done", "the next task to finish");
      assert.deepEqual(hub.slice(4), ["running", "done"]);
    } finally { s.close(); }
  });
});

describe("the pipeline's context", () => {
  test("can be given when the engine is built, and replaced later with setContext", async () => {
    const s = setup();
    try {
      const ctx = { marker: "built-in" };
      const engine = s.makeEngine({ ctx });
      const seen = [];
      const first = engine.start("cleanup", {}, async (t, c) => { seen.push(c); return {}; });
      await until(() => first.state === "done", "the first to finish");
      const later = { marker: "later" };
      engine.setContext(later);
      const second = engine.start("cleanup", {}, async (t, c) => { seen.push(c); return {}; });
      await until(() => second.state === "done", "the second to finish");
      assert.equal(seen[0], ctx);
      assert.equal(seen[1], later);
    } finally { s.close(); }
  });

  // app.mjs builds ctx first and the engine second, then puts the engine on
  // ctx. The pipeline must see the finished ctx, not a copy made too early.
  test("is the same object the caller holds, so what is added to it later is there", async () => {
    const s = setup();
    try {
      const ctx = {};
      const engine = s.makeEngine({ ctx });
      ctx.engine = engine;
      let got = null;
      const task = engine.start("cleanup", {}, async (t, c) => { got = c; return {}; });
      await until(() => task.state === "done", "the task to finish");
      assert.equal(got, ctx);
      assert.equal(got.engine, engine);
    } finally { s.close(); }
  });
});

describe("limits, with questions and cancels in the mix", () => {
  test("for every kind: a task parked on a question keeps its slot, and a cancel gives it back", async () => {
    for (const [kind, limit] of Object.entries(LIMITS)) {
      const s = setup();
      try {
        let inFlight = 0;
        let peak = 0;
        const fn = async t => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          try { return await t.wait("question", {}); } finally { inFlight--; }
        };
        const tasks = Array.from({ length: limit + 2 }, () => s.engine.start(kind, {}, fn));
        await settle();
        assert.equal(tasks.filter(t => t.state === "waiting").length, limit, `${kind}: asking`);
        assert.equal(tasks.filter(t => t.state === "queued").length, 2, `${kind}: queued`);
        assert.deepEqual(s.engine.counts(), { running: 2, waiting: limit });

        // Cancel one that is asking: exactly one queued task takes its place.
        tasks[0].cancel();
        await until(() => tasks[0].state === "cancelled", `${kind}: the cancelled one to stop`);
        await settle();
        assert.equal(tasks.filter(t => t.state === "waiting").length, limit, `${kind}: asking after the cancel`);
        assert.equal(tasks.filter(t => t.state === "queued").length, 1, `${kind}: queued after the cancel`);

        // Answer the rest one by one; never more than the limit in flight.
        for (let guard = 0; guard < 20 && tasks.some(t => !ENDED.has(t.state)); guard++) {
          const asking = tasks.find(t => t.state === "waiting");
          assert.ok(asking, `${kind}: something is asking`);
          asking.provide({});
          await until(() => asking.state === "done", `${kind}: the answered one to finish`);
          await settle();
          assert.ok(inFlight <= limit, `${kind}: ${inFlight} in flight`);
        }
        assert.equal(peak, limit, `${kind}: the most that ever ran at once`);
        assert.deepEqual(s.engine.counts(), { running: 0, waiting: 0 });
      } finally { s.close(); }
    }
  });

  // A pipeline that ignores the signal cannot be stopped from outside. Its
  // slot must stay taken (the browser really is still in use) — but the tasks
  // behind it must start the moment it does end.
  test("a cancelled pipeline that takes its time holds its slot until it has really stopped", async () => {
    const s = setup();
    try {
      const b = blocker();
      const slow = s.engine.start("apply", {}, b.fn);
      const next = s.engine.start("apply", {}, b.fn);
      await settle();
      slow.cancel();
      await settle();
      assert.equal(slow.state, "running");
      assert.equal(next.state, "queued");
      assert.equal(b.calls.length, 1);
      b.fail(new Error("stopped at last"), 0);
      await until(() => next.state === "running", "the next one to start");
      assert.equal(slow.state, "cancelled");
    } finally { s.close(); }
  });
});

describe("what leaves the task, in every state", () => {
  const SECRET = "SECRET-7c1e-BYTES";
  const loaded = () => ({
    mode: "cv",
    docs: [{ name: "Resume.docx", base64: SECRET }], profile: { name: SECRET }, applicant: { phone: SECRET },
    skillFacts: [{ topic: SECRET }], roles: [{ id: SECRET }]
  });
  const everything = (s, engine, task) => [
    JSON.stringify(task), JSON.stringify(task.toJSON()), JSON.stringify(task.toJSON(true)), JSON.stringify(task.toJSON(false)),
    JSON.stringify(engine.list()), JSON.stringify(engine.list().map(t => t.toJSON(false))),
    JSON.stringify(s.rows()), JSON.stringify(s.events), s.logged.join("\n")
  ];

  test("queued, running, waiting, done, failed and cancelled: no form of the task carries the private options", async () => {
    const s = setup();
    try {
      const b = blocker();
      const running = s.engine.start("apply", { job: { id: "r" }, options: loaded() }, b.fn);
      const queued = s.engine.start("apply", { job: { id: "q" }, options: loaded() }, b.fn);
      const waiting = s.engine.start("tailor", { job: { id: "w" }, options: loaded() }, t => t.wait("questions", {}));
      const done = s.engine.start("cleanup", { options: loaded() }, async () => ({ ok: true }));
      const failed = s.engine.start("search", { options: loaded() }, async () => { throw new Error("no"); });
      const cancelled = s.engine.start("apply", { options: loaded() }, b.fn);
      await until(() => waiting.state === "waiting" && done.state === "done" && failed.state === "failed", "the tasks to settle");
      cancelled.cancel();
      s.engine.flush();
      const all = [running, queued, waiting, done, failed, cancelled];
      assert.deepEqual(all.map(t => t.state), ["running", "queued", "waiting", "done", "failed", "cancelled"]);
      for (const task of all) {
        for (const text of everything(s, s.engine, task)) assert.equal(text.includes(SECRET), false, task.state);
        for (const form of [task.toJSON(), task.toJSON(true), s.row(task.id).json]) {
          for (const key of PRIVATE) assert.equal(key in form.options, false, `${task.state}: ${key}`);
          assert.equal(form.options.mode, "cv");
        }
        assert.equal("options" in task.toJSON(false), false);
      }
      // The pipelines that are still going still have what they need.
      assert.equal(running.options.docs[0].base64, SECRET);
      assert.equal(waiting.options.profile.name, SECRET);
      // A queued task has not run yet: it must still have them when it starts.
      assert.equal(queued.options.applicant.phone, SECRET);
    } finally { s.close(); }
  });

  test("a restart brings back none of them, and the interrupted tasks carry none either", async () => {
    const s = setup();
    try {
      const b = blocker();
      const running = s.engine.start("apply", { options: loaded() }, b.fn);
      const done = s.engine.start("cleanup", { options: loaded() }, async () => ({ ok: true }));
      await until(() => done.state === "done", "one to finish");
      const second = s.makeEngine();
      second.load();
      for (const old of [running, done]) {
        const task = second.get(old.id);
        assert.equal(JSON.stringify(task).includes(SECRET), false);
        for (const key of PRIVATE) assert.equal(key in task.options, false, key);
      }
      assert.equal(JSON.stringify(s.rows()).includes(SECRET), false);
    } finally { s.close(); }
  });

  // A row edited by hand, or written by an older version, may carry them.
  test("private options found in a stored row are not served after a restart", () => {
    const s = setup();
    try {
      const id = "tailor-old-9";
      s.store.saveTask(id, { kind: "tailor", state: "done", created_at: T0, updated_at: T0,
        json: { id, kind: "tailor", state: "done", createdAt: T0, updatedAt: T0, options: loaded() } });
      const engine = s.makeEngine();
      engine.load();
      const task = engine.get(id);
      assert.equal(JSON.stringify(task).includes(SECRET), false);
      assert.equal(JSON.stringify(task.toJSON(false)).includes(SECRET), false);
      assert.equal(JSON.stringify(task.options).includes(SECRET), false, "and the task does not hold them in memory");
      assert.equal(task.options.mode, "cv");
    } finally { s.close(); }
  });
});

describe("restart, harder cases", () => {
  // The tasks folder is the engine's own, but a recursive delete should still
  // only ever hit a folder the engine itself could have made: an id is
  // <kind>-<time>-<six hex digits>.
  test("load leaves alone any folder whose name is not shaped like a task id", () => {
    const s = setup();
    try {
      for (const name of ["backup", "old", "keep-me", "2026-12-08", "apply", "notes_v2"]) {
        fs.mkdirSync(path.join(s.paths.tasks, name));
        fs.writeFileSync(path.join(s.paths.tasks, name, "precious.txt"), "do not delete");
      }
      const orphan = path.join(s.paths.tasks, "tailor-mb1x2c-0a1b2c");
      fs.mkdirSync(orphan);
      fs.writeFileSync(path.join(orphan, "Resume.docx"), "left behind");
      const engine = s.makeEngine();
      engine.load();
      for (const name of ["backup", "old", "keep-me", "2026-12-08", "apply", "notes_v2"]) {
        assert.equal(fs.readFileSync(path.join(s.paths.tasks, name, "precious.txt"), "utf8"), "do not delete", name);
      }
      assert.equal(fs.existsSync(orphan), false, "a real leftover task folder still goes");
    } finally { s.close(); }
  });

  test("a task the first engine finished is exactly the same task for the second, in every field the app reads", async () => {
    const s = setup();
    try {
      const task = s.engine.start("apply", { job: { id: "j", company: "Acme", role: "Engineer", link: "L" }, options: { reviewApp: true } }, async t => {
        t.outputFolder = "2026-12-08_acme_engineer";
        t.setPhase("filling", "filling the form");
        t.costUsd += 0.5;
        t.addFile({ name: "confirmation.png", kind: "screenshot", data: Buffer.from([9, 9]), label: "Confirmation" });
        const input = await t.wait("review-application", { screenshot: "review.png" });
        return { outcome: "submitted", approved: input.approved };
      });
      await until(() => task.state === "waiting", "the task to ask");
      task.provide({ approved: true });
      await until(() => task.state === "done", "the task to finish");
      const second = s.makeEngine();
      assert.equal(second.load(), 1);
      const back = second.get(task.id);
      assert.deepEqual(back.toJSON(), task.toJSON());
      assert.deepEqual(back.toJSON(false), task.toJSON(false));
      assert.deepEqual(back.progress, task.progress);
      assert.equal(back.costUsd, 0.5);
      assert.deepEqual(fs.readFileSync(back.filePath("confirmation.png")), Buffer.from([9, 9]));
      assert.equal(back.signal.aborted, false);
    } finally { s.close(); }
  });

  test("a task that was cancelled but had not stopped when the process died comes back failed, not running", async () => {
    const s = setup();
    try {
      const b = blocker();
      const task = s.engine.start("apply", {}, b.fn);
      await settle();
      task.cancel();
      s.engine.flush();
      assert.equal(s.row(task.id).state, "running");
      const second = s.makeEngine();
      second.load();
      assert.equal(second.get(task.id).state, "failed");
      assert.match(second.get(task.id).error, /restarted/);
      assert.deepEqual(second.counts(), { running: 0, waiting: 0 });
    } finally { s.close(); }
  });
});

describe("a save that fails, harder cases", () => {
  function flaky(s) {
    const state = { failing: 0, failed: 0 };
    const store = {
      saveTask(...args) {
        if (state.failing > 0) { state.failing--; state.failed++; throw new Error("database is locked"); }
        return s.store.saveTask(...args);
      },
      loadTasks: () => s.store.loadTasks(),
      deleteTask: id => s.store.deleteTask(id)
    };
    return { state, engine: s.makeEngine({ store }) };
  }

  // After its tries are used up a task has no timer pending. flush() used to
  // look only at pending timers, so the one last chance to write "done" before
  // the database closes was not taken — and the next start reported a finished
  // task as interrupted.
  test("flush tries once more for a task whose save had been given up on", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    try {
      const { state, engine } = flaky(s);
      const b = blocker();
      const task = engine.start("tailor", {}, b.fn);
      await settle();
      state.failing = Infinity;
      b.release({ fit: 9 });
      await until(() => task.state === "done", "the task to finish");
      for (let i = 0; i < 30; i++) t.mock.timers.tick(1000);
      const tries = state.failed;
      for (let i = 0; i < 30; i++) t.mock.timers.tick(1000);
      assert.equal(state.failed, tries, "it has given up");
      assert.equal(s.row(task.id).state, "running");

      state.failing = 0;                                   // the database is back
      engine.flush();
      assert.equal(s.row(task.id).state, "done");
      assert.deepEqual(s.row(task.id).json.result, { fit: 9 });
      // Nothing left to write: another flush does not write again.
      const before = state.failed;
      state.failing = Infinity;
      engine.flush();
      assert.equal(state.failed, before);
    } finally { s.close(); }
  });

  // The tries are counted per run of failures. A task that had used them up
  // on progress lines must still get its second and third try for the one
  // write that matters: the end.
  test("the final state gets its own tries, even when earlier saves had been given up on", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    try {
      const { state, engine } = flaky(s);
      const b = blocker();
      const task = engine.start("tailor", {}, b.fn);
      await settle();
      state.failing = Infinity;
      task.log("a line that cannot be saved");
      for (let i = 0; i < 30; i++) t.mock.timers.tick(1000);
      const tries = state.failed;
      assert.ok(tries >= 2);
      for (let i = 0; i < 30; i++) t.mock.timers.tick(1000);
      assert.equal(state.failed, tries, "it has given up on the progress line");

      state.failing = 1;                                   // one more bad moment, exactly at the end
      b.release({ fit: 9 });
      await until(() => task.state === "done", "the task to finish");
      assert.equal(s.row(task.id).state, "running");
      t.mock.timers.tick(1000);
      assert.equal(s.row(task.id).state, "done", "the end was tried again");
    } finally { s.close(); }
  });
});

describe("file names, harder cases", () => {
  test("safeFileName never returns a name with a separator, a drive, a trailing dot or space, or a device name", () => {
    const hostile = [
      "..", "../..", "..\\..", "a/b", "a\\b", "C:\\x", "C:x", "\\\\?\\C:\\x", "//server/share", "x.", "x ", " x", "x. . .", "NUL", "nul.", "NUL .txt",
      "con.txt.", "COM1", "LPT\u00b9.txt", "a\u0000b", "a\tb", "a\u007fb", "\ud800", "x\udfff.txt", "a:b:c", "x::$DATA", "?*<>|\"", ".", " ", "",
      "\u202e\u202d", "~", "%2e%2e%2f", "....//", "./x", "x/.", "x/..", "\u2026", "a".repeat(5000), `${"a".repeat(300)}.docx`, `.${"b".repeat(300)}`
    ];
    for (const name of hostile) {
      const safe = safeFileName(name);
      if (safe === "") continue;                         // refused outright: addFile throws
      assert.doesNotMatch(safe, /[\\/:*?"<>|\u0000-\u001f\u007f]/, JSON.stringify(name));
      assert.doesNotMatch(safe, /[. ]$/, JSON.stringify(name));
      assert.notEqual(safe, "..");
      assert.notEqual(safe, ".");
      assert.ok(safe.length <= 120, `${safe.length} characters`);
      assert.ok(safe.isWellFormed(), JSON.stringify(name));
      assert.equal(path.basename(safe), safe);
      assert.equal(path.win32.basename(safe), safe);
      assert.equal(path.posix.basename(safe), safe);
      assert.equal(path.win32.isAbsolute(safe), false);
      assert.doesNotMatch(safe.split(".")[0].trim(), /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])$/i, JSON.stringify(name));
      // Sanitising twice changes nothing: load() relies on that to recognise its own names.
      assert.equal(safeFileName(safe), safe, JSON.stringify(name));
    }
    for (const refused of ["..", ".", "", " ", "x/..".split("/")[1]]) assert.equal(safeFileName(refused), "");
    for (const odd of [undefined, null]) assert.equal(safeFileName(odd), "");
    assert.equal(safeFileName(42), "42");
  });

  // After a restart, load() keeps a recorded file only if its name is one
  // addFile could have produced — that is, if sanitising it again changes
  // nothing. A long name that also needed the "_" in front of a device name
  // came out one character over the limit, so the second pass cut it
  // differently and the file vanished from the task after a restart.
  test("a long name that starts with a device name is still listed after a restart", async () => {
    const s = setup();
    try {
      const names = [`nul.${"a".repeat(300)}`, `Aux. ${"Very Long Name ".repeat(20)}- Resume.docx`, `con${" ".repeat(130)}x.txt`, `COM1${" ".repeat(200)}.txt`];
      for (const name of names) {
        const safe = safeFileName(name);
        assert.ok(safe.length <= 120, `${safe.length} characters`);
        assert.equal(safeFileName(safe), safe, JSON.stringify(name));
        assert.doesNotMatch(safe.split(".")[0].trim(), /^(con|prn|aux|nul|com\d|lpt\d)$/i, JSON.stringify(name));
      }
      const task = s.engine.start("tailor", {}, async t => { for (const name of names) t.addFile({ name, kind: "notes", data: name }); return {}; });
      await until(() => task.state === "done", "the task to finish");
      assert.equal(task.files.length, names.length);
      const second = s.makeEngine();
      second.load();
      const back = second.get(task.id);
      assert.deepEqual(back.files, task.files);
      for (const [i, f] of back.files.entries()) assert.equal(fs.readFileSync(back.filePath(f.name), "utf8"), names[i]);
    } finally { s.close(); }
  });

  test("the output folder cannot take a mirrored file out of tailored/, whatever the request put in it", () => {
    const s = setup();
    try {
      const task = s.engine.start("tailor", {}, blocker().fn);
      s.documents.put("Resume v2.3.docx", "the original");
      const folders = ["..", "../..", "..\\..", "/", "\\", "C:\\Users", "C:", "a/../..", "x/..", ".", "", "tailored/../..", "%2e%2e", "a\u0000b", "nul", "x.", " "];
      for (const folder of folders) {
        task.outputFolder = folder;
        const meta = task.addFile({ name: "Resume v2.3.docx", kind: "resume", data: "tailored" });
        if (meta.docPath !== undefined) {
          assert.ok(meta.docPath.startsWith("tailored/"), JSON.stringify(folder));
          assert.equal(meta.docPath.split("/").includes(".."), false, JSON.stringify(folder));
        }
      }
      assert.equal(s.documents.get("Resume v2.3.docx").toString(), "the original");
      // Nothing was written beside or above the documents folder.
      assert.deepEqual(fs.readdirSync(s.root).sort(), fs.readdirSync(s.root).filter(n => !/resume/i.test(n)).sort());
      assert.deepEqual(s.documents.list("").filter(f => !f.isDir).map(f => f.name), ["Resume v2.3.docx"]);
    } finally { s.close(); }
  });
});

describe("cancelling, harder cases", () => {
  test("a cancel that arrives while the task is asking: the question is gone for good and a late answer is refused", async () => {
    const s = setup();
    try {
      const gate = Promise.withResolvers();
      // The pipeline catches the cancel and takes its time to tidy up.
      const task = s.engine.start("apply", {}, async t => {
        try { await t.wait("review", {}); } catch (err) { if (!err.cancelled) throw err; }
        await gate.promise;
        throw new TaskCancelled();
      });
      await until(() => task.state === "waiting", "the task to ask");
      task.cancel();
      await settle();
      assert.throws(() => task.provide({ type: "review" }), /isn't waiting for input/);
      await assert.rejects(task.wait("review", {}), TaskCancelled);
      gate.resolve();
      await until(() => task.state === "cancelled", "the task to stop");
      assert.equal(task.waiting, null);
      assert.equal(s.row(task.id).state, "cancelled");
      assert.equal(s.row(task.id).json.waiting, null);
    } finally { s.close(); }
  });

  test("cancelling the same task many times, from several places, ends it once", async () => {
    const s = setup();
    try {
      const task = s.engine.start("apply", {}, t => t.wait("review", {}));
      await until(() => task.state === "waiting", "the task to ask");
      s.engine.on("task", e => { if (e.id === task.id) task.cancel(); });
      task.cancel();
      task.cancel();
      await until(() => task.state === "cancelled", "the task to stop");
      await settle();
      assert.equal(s.events.filter(e => e.id === task.id && e.state === "cancelled").length, 1);
      assert.equal(task.progress.filter(p => p.line === "cancelled").length, 1);
    } finally { s.close(); }
  });
});

describe("the scheduler under a long random run", () => {
  // A fixed sequence (same seed every time) of starts, cancels, answers,
  // results and failures across every kind. After each step: no kind has more
  // pipelines in flight than its limit, and no task waits in the queue while
  // its kind has a free slot.
  test("never exceeds a limit, never leaves a free slot unused, and drains completely", async () => {
    const s = setup();
    try {
      let seed = 20261208;
      // The low bits of this generator repeat in short cycles, so the high ones are used.
      const rnd = n => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 12) % n; };
      const kinds = Object.keys(LIMITS);
      const flights = new Map(kinds.map(k => [k, new Set()]));     // kind → pipelines between first and last line
      const all = [];
      const pipeline = async task => {
        const flight = { task, gate: Promise.withResolvers() };
        flights.get(task.kind).add(flight);
        task.flight = flight;
        try {
          if (rnd(3) === 0) await task.wait("question", {});
          return await flight.gate.promise;
        } finally { flights.get(task.kind).delete(flight); task.flight = null; }
      };
      const check = step => {
        for (const kind of kinds) {
          const inFlight = flights.get(kind).size;
          const queued = all.filter(t => t.kind === kind && t.state === "queued").length;
          const holding = all.filter(t => t.kind === kind && (t.state === "running" || t.state === "waiting")).length;
          assert.ok(inFlight <= LIMITS[kind], `step ${step}: ${inFlight} ${kind} pipelines in flight`);
          assert.equal(holding, inFlight, `step ${step}: ${kind} tasks holding a slot`);
          if (queued > 0) assert.equal(inFlight, LIMITS[kind], `step ${step}: ${queued} ${kind} queued beside a free slot`);
        }
      };
      const pick = states => { const pool = all.filter(t => states.includes(t.state)); return pool.length ? pool[rnd(pool.length)] : null; };

      for (let step = 0; step < 400; step++) {
        const action = rnd(10);
        if (action < 4) all.push(s.engine.start(kinds[rnd(kinds.length)], { job: { id: `j${step}` } }, pipeline));
        else if (action < 6) pick(["queued", "running", "waiting"])?.cancel();
        else if (action < 7) { const t = pick(["waiting"]); if (t?.waiting && t._waiter) t.provide({}); }
        else if (action < 9) pick(["running"])?.flight?.gate.resolve({ step });
        else pick(["running"])?.flight?.gate.reject(new Error(`failed at step ${step}`));
        await settle(3);
        check(step);
      }

      // Drain: answer every question and let every pipeline go, until nothing is left.
      for (let round = 0; round < 500 && all.some(t => !ENDED.has(t.state)); round++) {
        for (const t of all) {
          if (t.state === "waiting" && t._waiter) t.provide({});
          else if (t.state === "running" || t.state === "waiting") t.flight?.gate.resolve({ drained: true });
        }
        await settle(3);
        check(`drain ${round}`);
      }
      assert.ok(all.length > 100, `${all.length} tasks were started`);
      assert.ok(all.every(t => ENDED.has(t.state)), "every task ended");
      assert.deepEqual(s.engine.counts(), { running: 0, waiting: 0 });
      for (const kind of kinds) assert.equal(flights.get(kind).size, 0);
      // Every state the run produced is one a task can really end in, and the rows agree.
      assert.deepEqual([...new Set(all.map(t => t.state))].sort(), ["cancelled", "done", "failed"], "every way of ending occurred");
      for (const t of s.engine.list()) assert.equal(s.row(t.id).state, t.state, t.id);
      assert.ok(s.engine.list().length <= 60);
      assert.equal(s.rows().length, s.engine.list().length);
      assert.equal(fs.readdirSync(s.paths.tasks).length, s.engine.list().length, "one folder per task that is kept");
    } finally { s.close(); }
  });
});
