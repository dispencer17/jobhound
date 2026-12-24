// Persistence: rows in the tasks table, what survives a restart, and pruning.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { createEngine } from "../../src/tasks/engine.mjs";
import { setup, settle, until, blocker, T0 } from "./helpers.mjs";

const RESTARTED = "Job Hound restarted while this was in progress. Nothing was submitted after that point — start it again from the app.";

describe("saving", () => {
  test("a started task has a row straight away, with its columns filled in", () => {
    const s = setup();
    try {
      const b = blocker();
      const task = s.engine.start("tailor", { job: { id: "acme-1", company: "Acme", role: "Engineer" }, options: { mode: "cv" } }, b.fn);
      const row = s.row(task.id);
      assert.equal(row.kind, "tailor");
      assert.equal(row.state, "running");
      assert.equal(row.job_id, "acme-1");
      assert.equal(row.created_at, T0);
      assert.equal(row.updated_at, T0);
      assert.equal(row.json.id, task.id);
      assert.deepEqual(row.json.job, task.job);
      assert.deepEqual(row.json.options, { mode: "cv", job: { id: "acme-1", company: "Acme", role: "Engineer" } });

      const queued = s.engine.start("apply", {}, b.fn);
      const waiting = s.engine.start("apply", {}, b.fn);
      assert.equal(s.row(queued.id).state, "running");
      assert.equal(s.row(waiting.id).state, "queued");
      assert.equal(s.row(waiting.id).job_id, null);
    } finally { s.close(); }
  });

  test("progress is saved 250 ms after the first unsaved change, not on every line", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    try {
      const task = s.engine.start("search", {}, blocker().fn);
      t.mock.timers.tick(250);                                   // the save from "started"
      const saved = () => s.row(task.id).json.progress.map(p => p.line);
      assert.deepEqual(saved(), ["started (search)"]);

      task.log("polling boards");
      assert.deepEqual(saved(), ["started (search)"]);
      t.mock.timers.tick(200);
      task.log("checking 12 postings");
      assert.deepEqual(saved(), ["started (search)"]);
      // A pipeline that logs more often than every 250 ms must still be saved:
      // the timer runs from the FIRST unsaved change and is not pushed back.
      t.mock.timers.tick(50);
      assert.deepEqual(saved(), ["started (search)", "polling boards", "checking 12 postings"]);

      t.mock.timers.tick(1000);
      task.setPhase("scoring");
      t.mock.timers.tick(249);
      assert.equal(s.row(task.id).json.phase, "starting");
      t.mock.timers.tick(1);
      assert.equal(s.row(task.id).json.phase, "scoring");
    } finally { s.close(); }
  });

  test("finishing saves at once, with the result", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    try {
      const task = s.engine.start("cleanup", {}, async tk => { tk.log("thinking"); return { removed: ["a", "b"] }; });
      await until(() => task.state === "done", "the task to finish");
      const row = s.row(task.id);                                // no timer has been ticked
      assert.equal(row.state, "done");
      assert.equal(row.json.phase, "finished");
      assert.deepEqual(row.json.result, { removed: ["a", "b"] });
      assert.deepEqual(row.json.progress.map(p => p.line), ["started (cleanup)", "thinking", "finished"]);
    } finally { s.close(); }
  });

  test("failing saves at once, with the error", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    try {
      const task = s.engine.start("cleanup", {}, async () => { throw new Error("no model connected"); });
      await until(() => task.state === "failed", "the task to fail");
      const row = s.row(task.id);
      assert.equal(row.state, "failed");
      assert.equal(row.json.error, "no model connected");
    } finally { s.close(); }
  });

  test("flush writes whatever is still waiting for its timer", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    try {
      const task = s.engine.start("search", {}, blocker().fn);
      task.setPhase("polling", "polling boards");
      s.clock.ms += 1000;
      task.log("found 3");
      assert.equal(s.row(task.id).json.phase, "starting");
      s.engine.flush();
      const row = s.row(task.id);
      assert.equal(row.json.phase, "polling");
      assert.equal(row.updated_at, "2026-12-08T10:00:01.000Z");
      assert.deepEqual(row.json.progress.map(p => p.line), ["started (search)", "polling boards", "found 3"]);
    } finally { s.close(); }
  });

  test("the row keeps all the progress, not just the last 60 lines", () => {
    const s = setup();
    try {
      const task = s.engine.start("search", {}, blocker().fn);
      for (let i = 0; i < 100; i++) task.log(`line ${i}`);
      s.engine.flush();
      assert.equal(s.row(task.id).json.progress.length, 101);
    } finally { s.close(); }
  });

  test("a save that fails is logged and never reaches the pipeline", async () => {
    const s = setup();
    try {
      const logged = [];
      const store = { saveTask() { throw new Error("database is locked"); }, loadTasks: () => [], deleteTask: () => false };
      const engine = createEngine({ store, documents: s.documents, paths: s.paths, now: s.now, log: l => logged.push(l) });
      const task = engine.start("cleanup", {}, async tk => { tk.log("working"); return { ok: true }; });
      await until(() => task.state === "done", "the task to finish");
      assert.deepEqual(task.result, { ok: true });
      assert.ok(logged.some(l => l.includes(`couldn't save task ${task.id}: database is locked`)));
    } finally { s.close(); }
  });

  // An unref()'d timer does not keep the process alive. Without it, a test (or
  // a CLI command) that started one task would hang for the length of the timer.
  test("every timer the engine sets is unref()'d", async () => {
    const s = setup();
    const real = globalThis.setTimeout;
    const made = [];
    globalThis.setTimeout = (...args) => { const timer = real(...args); made.push(timer); return timer; };
    try {
      const task = s.engine.start("tailor", {}, async t => { t.log("a"); t.setPhase("b"); return t.wait("questions", {}); });
      await until(() => task.state === "waiting", "the task to ask");
      task.log("still here");
      task.provide({});
      await until(() => task.state === "done", "the task to finish");
      assert.ok(made.length > 0, "the engine set at least one timer");
      assert.deepEqual(made.map(timer => timer.hasRef()), made.map(() => false));
    } finally {
      globalThis.setTimeout = real;
      s.close();
    }
  });
});

describe("load after a restart", () => {
  test("a finished task comes back whole, files included", async () => {
    const s = setup();
    try {
      const first = s.engine.start("tailor", { job: { id: "acme-1", company: "Acme", role: "Engineer", link: "L" }, options: { mode: "cv" } }, async t => {
        t.outputFolder = "2026-12-08_acme_engineer";
        t.costUsd += 0.0123;
        t.addFile({ name: "Resume.docx", kind: "resume", data: Buffer.from("resume bytes"), label: "Resume" });
        return { fit: 8 };
      });
      await until(() => first.state === "done", "the task to finish");
      const before = first.toJSON();

      const engine = s.makeEngine();
      assert.equal(engine.load(), 1);
      const task = engine.get(first.id);
      assert.notEqual(task, first);
      assert.deepEqual(task.toJSON(), before);
      assert.equal(task.state, "done");
      assert.deepEqual(task.result, { fit: 8 });
      assert.equal(task.dir, first.dir);
      assert.equal(fs.readFileSync(task.filePath("Resume.docx"), "utf8"), "resume bytes");
      assert.equal(task.files[0].docPath, "tailored/2026-12-08_acme_engineer/Resume.docx");
      assert.deepEqual(engine.list().map(t => t.id), [first.id]);
      assert.deepEqual(engine.counts(), { running: 0, waiting: 0 });
    } finally { s.close(); }
  });

  // Half an application is not something to replay blind: whatever was in
  // flight when the process died is reported as failed, never resumed.
  test("tasks that were running, waiting or queued become failed with the restart sentence", async () => {
    const s = setup();
    try {
      const b = blocker();
      const running = s.engine.start("apply", { job: { id: "r" } }, b.fn);
      const queued = s.engine.start("apply", { job: { id: "q" } }, b.fn);
      const waiting = s.engine.start("tailor", { job: { id: "w" } }, t => t.wait("questions", { questions: [] }));
      const done = s.engine.start("cleanup", {}, async () => ({ ok: true }));
      await until(() => waiting.state === "waiting" && done.state === "done", "the tasks to settle");
      s.engine.flush();                                          // the process "dies" here
      assert.deepEqual([running, queued, waiting].map(t => s.row(t.id).state), ["running", "queued", "waiting"]);

      s.clock.ms += 60_000;
      const engine = s.makeEngine();
      const b2 = blocker();
      assert.equal(engine.load(), 4);
      for (const old of [running, queued, waiting]) {
        const task = engine.get(old.id);
        assert.equal(task.state, "failed", old.job.id);
        assert.equal(task.error, RESTARTED);
        assert.equal(task.waiting, null);
        const row = s.row(old.id);
        assert.equal(row.state, "failed");
        assert.equal(row.json.error, RESTARTED);
        assert.equal(row.json.waiting, null);
        assert.equal(row.created_at, T0);
        assert.equal(row.updated_at, "2026-12-08T10:01:00.000Z", "the change is stamped, so the app sees it as news");
      }
      assert.equal(engine.get(done.id).state, "done");
      assert.equal(engine.get(done.id).error, "");
      assert.deepEqual(engine.counts(), { running: 0, waiting: 0 });
      assert.throws(() => engine.get(waiting.id).provide({ type: "questions" }), /isn't waiting for input/);

      // Nothing loaded holds a slot: a new apply runs at once.
      const fresh = engine.start("apply", {}, b2.fn);
      await settle();
      assert.equal(fresh.state, "running");
      assert.equal(b2.calls.length, 1);
      assert.equal(b.calls.length, 1, "the old queued pipeline was never run by the new engine");
    } finally { s.close(); }
  });

  test("the restart sentence names no program but Job Hound", () => {
    assert.match(RESTARTED, /^Job Hound restarted/);
    assert.doesNotMatch(RESTARTED, /bridge/i);
  });

  test("an empty database loads nothing", () => {
    const s = setup();
    try {
      assert.equal(s.engine.load(), 0);
      assert.deepEqual(s.engine.list(), []);
    } finally { s.close(); }
  });

  test("loading again does not replace tasks that are already in memory", async () => {
    const s = setup();
    try {
      const b = blocker();
      const live = s.engine.start("apply", {}, b.fn);
      await settle();
      assert.equal(s.engine.load(), 0);
      assert.equal(s.engine.get(live.id), live);
      assert.equal(live.state, "running", "a live task is not mistaken for one a crash left behind");
      assert.equal(s.row(live.id).state, "running");
    } finally { s.close(); }
  });

  // A task's folder is <tasks>/<id>, and pruning deletes that folder. An id
  // from a damaged or hand-edited row must never point anywhere else.
  test("a row whose id could not be a task folder name is skipped, and so is a row that is not a task", () => {
    const s = setup();
    try {
      const keep = path.join(s.root, "keep");
      fs.mkdirSync(keep);
      fs.writeFileSync(path.join(keep, "precious.txt"), "do not delete");
      const json = { id: "../keep", kind: "tailor", state: "done", phase: "finished", createdAt: T0, updatedAt: T0, progress: [], files: [] };
      s.store.saveTask("../keep", { kind: "tailor", state: "done", json, created_at: T0, updated_at: T0 });
      s.store.saveTask("..", { kind: "tailor", state: "done", json: { ...json, id: ".." }, created_at: T0, updated_at: T0 });
      s.store.saveTask("not-a-task", { kind: "tailor", state: "done", json: ["a list"], created_at: T0, updated_at: T0 });
      s.store.saveTask("tailor-ok-1", { kind: "tailor", state: "done", json: { ...json, id: "tailor-ok-1" }, created_at: T0, updated_at: T0 });

      const engine = s.makeEngine();
      assert.equal(engine.load(), 1);
      assert.deepEqual(engine.list().map(t => t.id), ["tailor-ok-1"]);
      assert.equal(engine.get("../keep"), null);
      assert.equal(fs.readFileSync(path.join(keep, "precious.txt"), "utf8"), "do not delete");
      assert.ok(s.logged.some(l => /skipped/.test(l) && l.includes("../keep")));
    } finally { s.close(); }
  });

  test("a sparse row from an older version loads with safe defaults", () => {
    const s = setup();
    try {
      s.store.saveTask("tailor-old-1", { kind: "tailor", state: "done", job_id: "j", json: { result: { fit: 7 } }, created_at: T0, updated_at: T0 });
      const engine = s.makeEngine();
      assert.equal(engine.load(), 1);
      const task = engine.get("tailor-old-1");
      assert.equal(task.kind, "tailor");
      assert.equal(task.state, "done");
      assert.equal(task.createdAt, T0);
      assert.deepEqual(task.progress, []);
      assert.deepEqual(task.files, []);
      assert.deepEqual(task.job, { id: "", company: "", role: "", link: "" });
      assert.deepEqual(task.result, { fit: 7 });
      assert.equal(task.costUsd, 0);
      assert.doesNotThrow(() => task.toJSON());
      assert.doesNotThrow(() => engine.list());
    } finally { s.close(); }
  });
});

describe("pruning", () => {
  async function runQuick(s, engine, n, kind = "cleanup") {
    const made = [];
    for (let i = 0; i < n; i++) {
      s.clock.ms += 1000;
      const task = engine.start(kind, {}, async t => { t.addFile({ name: "out.txt", kind: "notes", data: `#${i}` }); return { i }; });
      made.push(task);
      await until(() => task.state === "done", `task ${i} to finish`);
    }
    return made;
  }

  test("only the 60 newest tasks are kept; older finished ones lose their folder and their row", async () => {
    const s = setup();
    try {
      const made = await runQuick(s, s.engine, 63);
      await settle();
      const gone = made.slice(0, 3);
      const kept = made.slice(3);
      assert.equal(s.engine.list().length, 60);
      assert.deepEqual(s.engine.list().map(t => t.id), kept.map(t => t.id).reverse());
      for (const task of gone) {
        assert.equal(s.engine.get(task.id), null);
        assert.equal(s.row(task.id), null);
        assert.equal(fs.existsSync(task.dir), false);
      }
      for (const task of kept) assert.ok(fs.existsSync(path.join(task.dir, "out.txt")));
      assert.equal(s.rows().length, 60);
      assert.equal(fs.readdirSync(s.paths.tasks).length, 60);
    } finally { s.close(); }
  });

  test("a task still in progress is never pruned, however old", async () => {
    const s = setup();
    try {
      const b = blocker();
      const old = s.engine.start("apply", {}, b.fn);
      const asking = s.engine.start("tailor", {}, t => t.wait("questions", {}));
      const queued = s.engine.start("apply", {}, b.fn);
      await runQuick(s, s.engine, 62);
      await settle();
      assert.equal(s.engine.get(old.id), old);
      assert.equal(s.engine.get(asking.id), asking);
      assert.equal(s.engine.get(queued.id), queued);
      assert.ok(fs.existsSync(old.dir));
      assert.ok(s.row(old.id));
      // 60 newest of the 62 quick ones, plus the three that are still active.
      assert.equal(s.engine.list().length, 63);
    } finally { s.close(); }
  });

  test("load prunes too", async () => {
    const s = setup();
    try {
      const made = [];
      for (let i = 0; i < 64; i++) {
        const id = `cleanup-old-${String(i).padStart(2, "0")}`;
        const at = new Date(Date.parse(T0) + i * 1000).toISOString();
        fs.mkdirSync(path.join(s.paths.tasks, id));
        fs.writeFileSync(path.join(s.paths.tasks, id, "out.txt"), "x");
        s.store.saveTask(id, {
          kind: "cleanup", state: "done", created_at: at, updated_at: at,
          json: { id, kind: "cleanup", state: "done", phase: "finished", createdAt: at, updatedAt: at, progress: [], files: [] }
        });
        made.push(id);
      }
      const engine = s.makeEngine();
      engine.load();
      assert.equal(engine.list().length, 60);
      assert.deepEqual(s.rows().map(r => r.id), made.slice(4));
      for (const id of made.slice(0, 4)) assert.equal(fs.existsSync(path.join(s.paths.tasks, id)), false);
      assert.ok(fs.existsSync(path.join(s.paths.tasks, made[4], "out.txt")));
    } finally { s.close(); }
  });

  test("a pruned task's late timers do not bring its row back", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    try {
      const made = await runQuick(s, s.engine, 61);
      await settle();
      assert.equal(s.row(made[0].id), null);
      made[0].log("a straggler line after the end");
      t.mock.timers.tick(5000);
      s.engine.flush();
      assert.equal(s.row(made[0].id), null);
      assert.equal(s.rows().length, 60);
    } finally { s.close(); }
  });
});
