// Scheduling: limits per kind, queueing, cancelling, how a pipeline is called
// and how its outcome becomes the task's state.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";

import { createEngine, LIMITS, TaskCancelled, slug, localDay, mimeOf } from "../../src/tasks/engine.mjs";
import { setup, settle, until, blocker, T0 } from "./helpers.mjs";

const states = tasks => tasks.map(t => t.state);

describe("limits per kind", () => {
  // THE REGRESSION. Counters once existed for apply, tailor and
  // cleanup only. For "addrole" the counter was undefined, `undefined++` is
  // NaN, and `NaN >= 3` is false — so the limit of 3 never applied and every
  // addrole task ran at once.
  test("addrole stops at its limit of 3 and queues the fourth", async () => {
    const s = setup();
    try {
      const b = blocker();
      const tasks = [1, 2, 3, 4].map(n => s.engine.start("addrole", { job: { id: `j${n}` } }, b.fn));
      await settle();
      assert.deepEqual(states(tasks), ["running", "running", "running", "queued"]);
      assert.equal(b.calls.length, 3);

      b.release({ ok: 1 }, 0);
      await until(() => tasks[3].state === "running", "the queued addrole to start");
      assert.equal(tasks[0].state, "done");
      assert.equal(b.calls.length, 4);
    } finally { s.close(); }
  });

  test("the default limits", () => {
    assert.deepEqual({ ...LIMITS }, { apply: 1, tailor: 2, cleanup: 1, addrole: 3, search: 1, people: 2, signals: 2 });
  });

  test("every kind in LIMITS has a working counter", async () => {
    for (const [kind, limit] of Object.entries(LIMITS)) {
      const s = setup();
      try {
        const b = blocker();
        const tasks = Array.from({ length: limit + 2 }, () => s.engine.start(kind, {}, b.fn));
        await settle();
        assert.equal(tasks.filter(t => t.state === "running").length, limit, `${kind} running`);
        assert.equal(tasks.filter(t => t.state === "queued").length, 2, `${kind} queued`);
        // The counter must come back down too, or the kind would jam after `limit` tasks.
        for (let i = 0; i < limit; i++) b.release();
        const next = Math.min(2, limit);
        await until(() => tasks.filter(t => t.state === "done").length === limit, `${kind}: the first tasks to finish`);
        await settle();
        assert.equal(tasks.filter(t => t.state === "running").length, next, `${kind} running after the first batch`);
        assert.equal(tasks.filter(t => t.state === "queued").length, 2 - next);
      } finally { s.close(); }
    }
  });

  test("a failing pipeline frees its slot", async () => {
    const s = setup();
    try {
      const b = blocker();
      const first = s.engine.start("apply", {}, b.fn);
      const second = s.engine.start("apply", {}, b.fn);
      await settle();
      assert.deepEqual(states([first, second]), ["running", "queued"]);
      b.fail(new Error("the browser closed"));
      await until(() => second.state === "running", "the second apply to start");
      assert.equal(first.state, "failed");
    } finally { s.close(); }
  });

  test("one kind's queue does not hold up another kind", async () => {
    const s = setup();
    try {
      const b = blocker();
      const a1 = s.engine.start("apply", {}, b.fn);
      const a2 = s.engine.start("apply", {}, b.fn);
      const t1 = s.engine.start("tailor", {}, b.fn);
      await settle();
      assert.deepEqual(states([a1, a2, t1]), ["running", "queued", "running"]);
    } finally { s.close(); }
  });

  test("queued tasks start in the order they were asked for", async () => {
    const s = setup();
    try {
      const b = blocker();
      const tasks = ["a", "b", "c"].map(id => s.engine.start("search", { job: { id } }, b.fn));
      await settle();
      b.release();
      await until(() => tasks[1].state === "running", "b to start");
      assert.equal(tasks[2].state, "queued");
      b.release();
      await until(() => tasks[2].state === "running", "c to start");
      assert.deepEqual(b.calls.map(c => c.task.job.id), ["a", "b", "c"]);
    } finally { s.close(); }
  });

  test("the limits option overrides a kind and keeps the others", async () => {
    const s = setup({ limits: { tailor: 1, digest: 2 } });
    try {
      const b = blocker();
      const tailors = [1, 2].map(() => s.engine.start("tailor", {}, b.fn));
      const digests = [1, 2, 3].map(() => s.engine.start("digest", {}, b.fn));
      const adds = [1, 2, 3, 4].map(() => s.engine.start("addrole", {}, b.fn));
      await settle();
      assert.deepEqual(states(tailors), ["running", "queued"]);
      assert.deepEqual(states(digests), ["running", "running", "queued"]);
      assert.deepEqual(states(adds), ["running", "running", "running", "queued"]);
      assert.equal(s.engine.limits.tailor, 1);
      assert.equal(s.engine.limits.apply, 1);
    } finally { s.close(); }
  });

  test("a limit that is not a positive whole number is refused when the engine is built", () => {
    const s = setup();
    try {
      for (const bad of [0, -1, 1.5, NaN, "2", null]) {
        assert.throws(() => s.makeEngine({ limits: { tailor: bad } }), /limit/i, `limit ${String(bad)}`);
      }
    } finally { s.close(); }
  });
});

describe("unknown kinds", () => {
  test("are rejected with a clear error and leave nothing behind", () => {
    const s = setup();
    try {
      // "constructor" and "__proto__" exist on every plain object: a lookup
      // with `in` or `limits[kind]` would let them through.
      for (const kind of ["research", "", "constructor", "__proto__", "toString", undefined, null, 7]) {
        assert.throws(() => s.engine.start(kind, {}, async () => ({})),
          err => /unknown task kind/i.test(err.message) && err.status === 400, `kind ${String(kind)}`);
      }
      assert.throws(() => s.engine.start("research", {}, async () => ({})), /"research"/);
      assert.deepEqual(s.engine.list(), []);
      assert.deepEqual(s.rows(), []);
      assert.deepEqual(fs.readdirSync(s.paths.tasks), []);
      assert.deepEqual(s.events, []);
    } finally { s.close(); }
  });

  test("a known kind without a pipeline function is refused", () => {
    const s = setup();
    try {
      assert.throws(() => s.engine.start("tailor", {}), /pipeline/i);
      assert.deepEqual(s.engine.list(), []);
    } finally { s.close(); }
  });
});

describe("createEngine", () => {
  test("is an EventEmitter with the engine methods", () => {
    const s = setup();
    try {
      assert.ok(s.engine instanceof EventEmitter);
      for (const m of ["start", "get", "list", "counts", "load", "flush", "setContext"]) {
        assert.equal(typeof s.engine[m], "function", m);
      }
    } finally { s.close(); }
  });

  test("needs a store and a tasks folder", () => {
    const s = setup();
    try {
      assert.throws(() => createEngine({ paths: s.paths }), /store/i);
      assert.throws(() => createEngine({ store: s.store }), /paths\.tasks|tasks folder/i);
    } finally { s.close(); }
  });

  test("two engines share nothing", async () => {
    const a = setup();
    const b = setup();
    try {
      const block = blocker();
      a.engine.start("apply", {}, block.fn);
      const other = b.engine.start("apply", {}, block.fn);
      await settle();
      // With module-level counters the second engine's apply would queue behind the first's.
      assert.equal(other.state, "running");
      assert.equal(a.engine.list().length, 1);
      assert.equal(b.engine.list().length, 1);
    } finally { a.close(); b.close(); }
  });
});

describe("starting a task", () => {
  test("the task has the surface the pipelines rely on", async () => {
    const s = setup();
    try {
      const b = blocker();
      const job = { id: "acme-1", company: "Acme", role: "Engineer", link: "https://acme.example/jobs/1", notes: "extra" };
      const task = s.engine.start("tailor", { job, options: { mode: "resume", folder: "f" } }, b.fn);

      assert.match(task.id, /^tailor-[0-9a-z]+-[0-9a-f]{6}$/);
      assert.equal(task.kind, "tailor");
      assert.deepEqual(task.job, { id: "acme-1", company: "Acme", role: "Engineer", link: "https://acme.example/jobs/1" });
      assert.equal(task.options.mode, "resume");
      assert.equal(task.state, "running");
      assert.equal(task.phase, "starting");
      assert.equal(task.waiting, null);
      assert.equal(task.result, null);
      assert.equal(task.error, "");
      assert.deepEqual(task.files, []);
      assert.equal(task.outputFolder, "");
      assert.equal(task.costUsd, 0);
      assert.equal(task.createdAt, T0);
      assert.equal(task.dir, path.join(s.paths.tasks, task.id));
      assert.ok(fs.statSync(task.dir).isDirectory(), "the task folder exists before the pipeline runs");
      assert.ok(task.signal instanceof AbortSignal);
      assert.equal(task.signal.aborted, false);
      assert.deepEqual(task.progress.map(p => p.line), ["started (tailor)"]);
      assert.equal(task.progress[0].t, T0);
      for (const m of ["log", "setPhase", "wait", "provide", "addFile", "filePath", "cancel", "toJSON"]) {
        assert.equal(typeof task[m], "function", m);
      }
      assert.equal(s.engine.get(task.id), task);
      assert.equal(s.engine.get("nope"), null);
    } finally { s.close(); }
  });

  // Callers put the job into options too, and the pipelines
  // read task.options.job (it carries more than the four fields on task.job).
  test("options.job is the job as it was given, unless the caller set its own", () => {
    const s = setup();
    try {
      const b = blocker();
      const job = { id: "a", company: "Acme", role: "Engineer", link: "", notes: "extra" };
      const filled = s.engine.start("tailor", { job, options: { mode: "cv" } }, b.fn);
      assert.deepEqual(filled.options.job, job);
      const own = s.engine.start("tailor", { job, options: { job: { id: "other" } } }, b.fn);
      assert.deepEqual(own.options.job, { id: "other" });
      const none = s.engine.start("search", undefined, b.fn);
      assert.deepEqual(none.options.job, {});
      assert.deepEqual(none.job, { id: "", company: "", role: "", link: "" });
    } finally { s.close(); }
  });

  test("the caller's options object is not changed", () => {
    const s = setup();
    try {
      const options = { mode: "cv" };
      s.engine.start("tailor", { job: { id: "a" }, options }, blocker().fn);
      assert.deepEqual(options, { mode: "cv" });
    } finally { s.close(); }
  });

  test("the pipeline is called with the task and the context given to setContext", async () => {
    const s = setup();
    try {
      const ctx = { store: s.store, marker: "ctx" };
      s.engine.setContext(ctx);
      const b = blocker();
      const task = s.engine.start("cleanup", {}, b.fn);
      // Deferred: start() returns before the pipeline's first line runs.
      assert.equal(b.calls.length, 0);
      await settle();
      assert.equal(b.calls.length, 1);
      assert.equal(b.calls[0].task, task);
      assert.equal(b.calls[0].ctx, ctx);
    } finally { s.close(); }
  });

  test("what the pipeline returns becomes the result of a done task", async () => {
    const s = setup();
    try {
      const task = s.engine.start("cleanup", {}, async t => { t.setPhase("thinking", "looking at the list"); return { removed: 2 }; });
      await until(() => task.state === "done", "the task to finish");
      assert.equal(task.phase, "finished");
      assert.deepEqual(task.result, { removed: 2 });
      assert.equal(task.error, "");
      assert.deepEqual(task.progress.map(p => p.line), ["started (cleanup)", "looking at the list", "finished"]);
    } finally { s.close(); }
  });

  test("a pipeline that throws fails the task with the error's message", async () => {
    const s = setup();
    try {
      const task = s.engine.start("cleanup", {}, async () => { throw new Error("The model is not connected."); });
      await until(() => task.state === "failed", "the task to fail");
      assert.equal(task.error, "The model is not connected.");
      assert.equal(task.result, null);
      assert.equal(task.progress.at(-1).line, "failed: The model is not connected.");
    } finally { s.close(); }
  });

  test("a pipeline that throws synchronously, or throws a non-error, still fails cleanly", async () => {
    const s = setup();
    try {
      const sync = s.engine.start("tailor", {}, () => { throw new Error("boom"); });
      const text = s.engine.start("tailor", {}, async () => { throw "plain text"; });   // eslint-disable-line no-throw-literal
      await until(() => sync.state === "failed" && text.state === "failed", "both to fail");
      assert.equal(sync.error, "boom");
      assert.equal(text.error, "plain text");
    } finally { s.close(); }
  });
});

describe("cancelling", () => {
  test("a queued task is cancelled at once and never runs", async () => {
    const s = setup();
    try {
      const b = blocker();
      const first = s.engine.start("apply", {}, b.fn);
      const second = s.engine.start("apply", {}, b.fn);
      const third = s.engine.start("apply", {}, b.fn);
      await settle();
      second.cancel();
      assert.equal(second.state, "cancelled");
      assert.equal(second.phase, "cancelled");
      assert.equal(second.signal.aborted, true);
      // Flushed synchronously: the row says cancelled without waiting for a timer.
      assert.equal(s.row(second.id).state, "cancelled");

      b.release();
      await until(() => third.state === "running", "the third apply to start");
      assert.equal(first.state, "done");
      assert.equal(second.state, "cancelled");
      assert.deepEqual(b.calls.map(c => c.task.id), [first.id, third.id]);
    } finally { s.close(); }
  });

  test("a running task ends cancelled when its pipeline stops on the signal", async () => {
    const s = setup();
    try {
      const task = s.engine.start("search", {}, t => new Promise((_, reject) => {
        t.signal.addEventListener("abort", () => reject(new Error("The operation was aborted")));
      }));
      await settle();
      task.cancel();
      assert.equal(task.signal.aborted, true);
      await until(() => task.state === "cancelled", "the task to be cancelled");
      assert.equal(task.phase, "cancelled");
      // Whatever the pipeline threw on the way out, a cancel is not a failure.
      assert.equal(task.error, "");
      assert.equal(task.progress.at(-1).line, "cancelled");
      assert.equal(s.row(task.id).state, "cancelled");
    } finally { s.close(); }
  });

  test("a cancelled task frees its slot for the next one", async () => {
    const s = setup();
    try {
      const b = blocker();
      const first = s.engine.start("apply", {}, t => new Promise((_, reject) => {
        t.signal.addEventListener("abort", () => reject(new TaskCancelled()));
      }));
      const second = s.engine.start("apply", {}, b.fn);
      await settle();
      first.cancel();
      await until(() => second.state === "running", "the second apply to start");
      assert.equal(first.state, "cancelled");
    } finally { s.close(); }
  });

  test("cancelling a finished task changes nothing", async () => {
    const s = setup();
    try {
      const task = s.engine.start("cleanup", {}, async () => ({ ok: true }));
      await until(() => task.state === "done", "the task to finish");
      task.cancel();
      await settle();
      assert.equal(task.state, "done");
      assert.equal(s.row(task.id).state, "done");
    } finally { s.close(); }
  });
});

describe("list and counts", () => {
  test("list is newest first, also when two tasks share a timestamp", () => {
    const s = setup();
    try {
      const b = blocker();
      const a = s.engine.start("tailor", {}, b.fn);
      const sameMoment = s.engine.start("tailor", {}, b.fn);
      s.clock.ms += 1000;
      const later = s.engine.start("addrole", {}, b.fn);
      assert.deepEqual(s.engine.list().map(t => t.id), [later.id, sameMoment.id, a.id]);
    } finally { s.close(); }
  });

  test("counts running-or-queued and waiting, for the health check", async () => {
    const s = setup();
    try {
      assert.deepEqual(s.engine.counts(), { running: 0, waiting: 0 });
      const b = blocker();
      s.engine.start("apply", {}, b.fn);
      s.engine.start("apply", {}, b.fn);                                  // queued
      const asking = s.engine.start("tailor", {}, t => t.wait("questions", {}));
      await until(() => asking.state === "waiting", "the tailor task to ask");
      assert.deepEqual(s.engine.counts(), { running: 2, waiting: 1 });
      asking.provide({});
      b.release();
      await until(() => b.calls.length === 2, "the queued apply to start");
      b.release();
      await until(() => s.engine.list().every(t => t.state === "done"), "everything to finish");
      assert.deepEqual(s.engine.counts(), { running: 0, waiting: 0 });
    } finally { s.close(); }
  });
});

describe("helpers the pipelines import", () => {
  test("slug", () => {
    assert.equal(slug("Acme Corp."), "acme-corp");
    assert.equal(slug("  Señor Engineer — R&D  "), "senor-engineer-r-d");
    assert.equal(slug(""), "x");
    assert.equal(slug(null), "x");
    assert.equal(slug("!!!"), "x");
    assert.equal(slug("a".repeat(60)).length, 40);
  });

  test("localDay is the local calendar day, zero padded", () => {
    assert.equal(localDay(new Date(2026, 0, 5, 23, 59)), "2026-01-05");
    assert.equal(localDay(new Date(2026, 11, 8, 0, 0)), "2026-12-08");
    assert.match(localDay(), /^\d{4}-\d{2}-\d{2}$/);
  });

  test("mimeOf", () => {
    assert.equal(mimeOf("Resume.DOCX"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    assert.equal(mimeOf("review.png"), "image/png");
    assert.equal(mimeOf("a.b.html"), "text/html; charset=utf-8");
    assert.equal(mimeOf("notes.md"), "text/markdown; charset=utf-8");
    assert.equal(mimeOf("x.pdf"), "application/pdf");
    assert.equal(mimeOf("x.jpg"), "image/jpeg");
    assert.equal(mimeOf("x.json"), "application/json");
    assert.equal(mimeOf("x.txt"), "text/plain; charset=utf-8");
    assert.equal(mimeOf("mystery"), "application/octet-stream");
    assert.equal(mimeOf("archive.zip"), "application/octet-stream");
  });

  test("TaskCancelled", () => {
    const err = new TaskCancelled();
    assert.ok(err instanceof Error);
    assert.equal(err.message, "cancelled");
    assert.equal(err.cancelled, true);
  });
});
