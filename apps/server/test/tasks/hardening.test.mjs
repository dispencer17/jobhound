// The awkward cases: pipelines that misbehave, cancels at every moment, rows
// and file names nobody meant to write, and what is left behind on shutdown.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { LIMITS, TaskCancelled, mimeOf } from "../../src/tasks/engine.mjs";
import { setup, settle, until, blocker, T0 } from "./helpers.mjs";

const ENDED = new Set(["done", "failed", "cancelled"]);

describe("limits, measured from inside the pipelines", () => {
  // The state of a task says what the engine THINKS is running. This counts
  // what really is: how many pipeline functions are between their first and
  // last line at the same moment, through a whole backlog that ends in every
  // possible way.
  test("no kind ever has more pipelines in flight than its limit", async () => {
    for (const [kind, limit] of Object.entries(LIMITS)) {
      const s = setup();
      try {
        let active = 0;
        let peak = 0;
        const gates = [];
        const fn = async () => {
          active++;
          peak = Math.max(peak, active);
          const gate = Promise.withResolvers();
          gates.push(gate);
          try { return await gate.promise; } finally { active--; }
        };
        const total = limit + 2;
        const tasks = Array.from({ length: total }, () => s.engine.start(kind, {}, fn));
        await settle();
        assert.equal(active, limit, `${kind}: in flight at the start`);

        for (let ended = 0; ended < total; ended++) {
          const gate = gates[ended];
          // Three ways out, in turn: a result, an error, a cancel.
          if (ended % 3 === 0) gate.resolve({ n: ended });
          else if (ended % 3 === 1) gate.reject(new Error("failed on purpose"));
          else { tasks[ended].cancel(); gate.reject(new TaskCancelled()); }
          await until(() => ENDED.has(tasks[ended].state), `${kind}: task ${ended} to end`);
          await settle();
          assert.equal(active, Math.min(limit, total - ended - 1), `${kind}: in flight after ${ended + 1} ended`);
        }
        assert.equal(peak, limit, `${kind}: the most that ever ran at once`);
        assert.equal(gates.length, total, `${kind}: every task ran exactly once`);
        assert.deepEqual(s.engine.counts(), { running: 0, waiting: 0 });
      } finally { s.close(); }
    }
  });

  // The SSE hub is a listener, and so is anything the app wires up later. One
  // that starts or cancels tasks from inside the event re-enters the scheduler
  // while it is half-way through the queue.
  test("a listener that starts and cancels tasks from inside the event does not break the limit", async () => {
    const s = setup();
    try {
      const b = blocker();
      const extra = [];
      let cancelled = null;
      s.engine.on("task", summary => {
        if (summary.kind !== "apply") return;
        if (summary.state === "running" && extra.length < 2) extra.push(s.engine.start("apply", { job: { id: `extra-${extra.length}` } }, b.fn));
        if (summary.state === "queued" && !cancelled && summary.job.id === "second") { cancelled = s.engine.get(summary.id); cancelled.cancel(); }
      });
      const first = s.engine.start("apply", { job: { id: "first" } }, b.fn);
      const second = s.engine.start("apply", { job: { id: "second" } }, b.fn);
      const third = s.engine.start("apply", { job: { id: "third" } }, b.fn);
      await settle();
      assert.equal(cancelled, second);
      assert.equal(second.state, "cancelled");
      // The listener keeps adding to `extra`, so the full set is asked for each time.
      const all = () => [first, second, third, ...extra];
      assert.equal(all().filter(t => t.state === "running").length, 1);
      assert.equal(b.calls.length, 1);

      // Drain the queue: one at a time, each exactly once, the cancelled one never.
      for (let i = 0; i < 8 && all().some(t => !ENDED.has(t.state)); i++) {
        await until(() => b.calls.some(c => !c.settled), "the next apply to start");
        assert.equal(all().filter(t => t.state === "running").length, 1);
        assert.equal(b.calls.filter(c => !c.settled).length, 1, "one pipeline in flight");
        b.release();
        await settle();
      }
      assert.equal(extra.length, 2);
      assert.ok(all().every(t => ENDED.has(t.state)));
      const ran = b.calls.map(c => c.task.job.id);
      assert.equal(new Set(ran).size, ran.length, "nothing ran twice");
      assert.equal(ran.includes("second"), false);
      assert.deepEqual(ran, ["first", "extra-0", "third", "extra-1"]);
    } finally { s.close(); }
  });
});

describe("cancelling, at every moment", () => {
  test("queued: never runs, holds no slot, and is not counted as running", async () => {
    const s = setup();
    try {
      const b = blocker();
      const running = s.engine.start("search", {}, b.fn);
      const queued = s.engine.start("search", {}, b.fn);
      const behind = s.engine.start("search", {}, b.fn);
      await settle();
      assert.deepEqual(s.engine.counts(), { running: 3, waiting: 0 });
      queued.cancel();
      queued.cancel();                                   // twice is the same as once
      assert.deepEqual(s.engine.counts(), { running: 2, waiting: 0 });
      assert.equal(s.row(queued.id).state, "cancelled");
      b.release();
      await until(() => behind.state === "running", "the task behind it to start");
      assert.equal(queued.state, "cancelled");
      assert.equal(b.calls.some(c => c.task === queued), false);
      assert.equal(running.state, "done");
    } finally { s.close(); }
  });

  // Cancel only asks. A pipeline that had already done the work and returns
  // its result anyway is reported as done WITH that result: if an application
  // went out a moment before the cancel, the app must be told so.
  test("running: a pipeline that returns its result after the cancel ends done, with the result", async () => {
    const s = setup();
    try {
      const b = blocker();
      const task = s.engine.start("apply", {}, b.fn);
      const next = s.engine.start("apply", {}, b.fn);
      await settle();
      task.cancel();
      assert.equal(task.state, "running", "cancel alone does not end a running pipeline");
      assert.equal(next.state, "queued", "and its slot is not free until it has stopped");
      b.release({ outcome: "submitted" }, 0);
      await until(() => ENDED.has(task.state), "the task to end");
      assert.equal(task.state, "done");
      assert.deepEqual(task.result, { outcome: "submitted" });
      assert.equal(s.row(task.id).state, "done");
      await until(() => next.state === "running", "the next apply to start");
    } finally { s.close(); }
  });

  test("running: whatever a pipeline throws after the cancel — an error, text, nothing — it ends cancelled", async () => {
    const s = setup();
    try {
      const thrown = [new Error("socket hang up"), "plain text", undefined, null, new TaskCancelled()];
      for (const value of thrown) {
        const b = blocker();
        const task = s.engine.start("tailor", {}, b.fn);
        await settle();
        task.cancel();
        b.fail(value);
        await until(() => ENDED.has(task.state), "the task to end");
        assert.equal(task.state, "cancelled", `threw ${String(value)}`);
        assert.equal(task.error, "");
        assert.equal(task.result, null);
      }
    } finally { s.close(); }
  });

  test("running: a pipeline that throws synchronously after an early cancel still ends cancelled and frees its slot", async () => {
    const s = setup();
    try {
      const b = blocker();
      const task = s.engine.start("apply", {}, t => { if (t.signal.aborted) throw new Error("not starting"); return {}; });
      const next = s.engine.start("apply", {}, b.fn);
      // Cancelled after it got its slot but before its first line ran.
      assert.equal(task.state, "running");
      task.cancel();
      await until(() => ENDED.has(task.state), "the task to end");
      assert.equal(task.state, "cancelled");
      await until(() => next.state === "running", "the next apply to start");
    } finally { s.close(); }
  });

  test("waiting: the pipeline may catch the cancel and return a result of its own", async () => {
    const s = setup();
    try {
      const task = s.engine.start("apply", {}, async t => {
        try { return await t.wait("review", {}); }
        catch (err) { if (!err.cancelled) throw err; return { outcome: "cancelled", tidied: true }; }
      });
      await until(() => task.state === "waiting", "the task to ask");
      task.cancel();
      assert.throws(() => task.provide({ type: "review" }), /isn't waiting for input/);
      await until(() => ENDED.has(task.state), "the task to end");
      assert.equal(task.state, "done");
      assert.deepEqual(task.result, { outcome: "cancelled", tidied: true });
      assert.equal(task.waiting, null);
      assert.deepEqual(s.engine.counts(), { running: 0, waiting: 0 });
    } finally { s.close(); }
  });

  test("finished, failed and cancelled tasks stay as they are", async () => {
    const s = setup();
    try {
      const done = s.engine.start("cleanup", {}, async () => ({ ok: true }));
      const failed = s.engine.start("tailor", {}, async () => { throw new Error("no"); });
      await until(() => done.state === "done" && failed.state === "failed", "both to end");
      const before = [done, failed].map(t => JSON.stringify(t));
      done.cancel();
      failed.cancel();
      await settle();
      assert.deepEqual([done, failed].map(t => JSON.stringify(t)), before);
      assert.equal(s.row(failed.id).state, "failed");
      assert.equal(s.row(failed.id).json.error, "no");
    } finally { s.close(); }
  });
});

describe("pipelines that misbehave", () => {
  // The app shows task.error as a sentence. Whatever was thrown, it must be
  // text — and working it out must never throw in turn, or the task would be
  // left "running" for good with its slot taken.
  test("anything at all can be thrown and the task still fails, with text for an error", async () => {
    const s = setup();
    try {
      const unprintable = Object.create(null);
      const hostile = { toString() { throw new Error("no text for you"); } };
      const cases = [
        [undefined, /without saying why/i],
        [null, /without saying why/i],
        [unprintable, /without saying why/i],
        [hostile, /without saying why/i],
        [{ message: { nested: true } }, /./],
        [{ message: "" }, /./],
        [42, /^42$/],
        [new Error(""), /./]
      ];
      for (const [value, expected] of cases) {
        const task = s.engine.start("cleanup", {}, async () => { throw value; });
        await until(() => ENDED.has(task.state), "the task to end");
        assert.equal(task.state, "failed");
        assert.equal(typeof task.error, "string");
        assert.match(task.error, expected);
        assert.equal(s.row(task.id).state, "failed");
        assert.equal(typeof s.row(task.id).json.error, "string");
      }
      // And the kind is not jammed: its one slot came back every time.
      const after = s.engine.start("cleanup", {}, async () => ({ ok: true }));
      await until(() => after.state === "done", "a later cleanup to run");
    } finally { s.close(); }
  });

  test("a pipeline that returns nothing ends done with a null result, in memory and in the row alike", async () => {
    const s = setup();
    try {
      const task = s.engine.start("cleanup", {}, async () => {});
      await until(() => task.state === "done", "the task to finish");
      assert.equal(task.result, null);
      assert.equal(task.toJSON().result, null);
      assert.equal("result" in JSON.parse(JSON.stringify(task)), true);
      assert.equal(s.row(task.id).json.result, null);
    } finally { s.close(); }
  });

  // A result the database cannot store (a BigInt, an object that points back
  // at itself) must not leave the row saying "running": after a restart that
  // would be reported as a crash. The work is over, so the task fails with a
  // sentence instead, and GET /api/tasks/:id keeps working.
  test("a result that cannot be stored as JSON fails the task instead of leaving a stale row", async () => {
    const s = setup();
    try {
      const loop = { name: "loop" };
      loop.self = loop;
      for (const result of [loop, { n: 10n }]) {
        const task = s.engine.start("cleanup", {}, async () => result);
        await until(() => ENDED.has(task.state), "the task to end");
        assert.equal(task.state, "failed");
        assert.match(task.error, /result/i);
        assert.equal(task.result, null);
        assert.doesNotThrow(() => JSON.stringify(task));
        assert.equal(s.row(task.id).state, "failed");
      }
    } finally { s.close(); }
  });

  // A branch of a pipeline can outlive it (it raced two things, or one of
  // several parallel steps failed). When that straggler then asks the user
  // something, the finished task must not come back to life as "waiting".
  test("a question asked after the pipeline has ended is refused and changes nothing", async () => {
    const s = setup();
    try {
      const handles = {};
      const done = s.engine.start("apply", {}, async t => { handles.done = t; return { outcome: "submitted" }; });
      const failed = s.engine.start("tailor", {}, async t => { handles.failed = t; throw new Error("the model stopped"); });
      await until(() => done.state === "done" && failed.state === "failed", "both to end");
      for (const [task, state] of [[done, "done"], [failed, "failed"]]) {
        const events = s.events.length;
        await assert.rejects(task.wait("review", { late: true }), TaskCancelled);
        assert.equal(task.state, state);
        assert.equal(task.waiting, null);
        assert.throws(() => task.provide({}), /isn't waiting for input/);
        assert.equal(s.row(task.id).state, state);
        assert.equal(s.events.length, events, "and nothing is announced");
      }
      assert.deepEqual(s.engine.counts(), { running: 0, waiting: 0 });
    } finally { s.close(); }
  });

  // The apply agent can call two of its tools at once. With one waiter per
  // task, a second question used to replace the first without a word: the
  // first caller then waited for ever, and so did the task's slot.
  test("a second question while one is open is refused at once; the first stays open and answerable", async () => {
    const s = setup();
    try {
      let second = null;
      const task = s.engine.start("apply", {}, async t => {
        const first = t.wait("question", { question: "Notice period?" });
        second = await t.wait("user-action", { instruction: "Log in" }).then(() => "answered", err => err);
        return { first: await first };
      });
      await until(() => second !== null, "the second question to be refused");
      assert.ok(second instanceof Error);
      assert.equal(second.cancelled, undefined, "it is not a cancel: the pipeline may carry on");
      assert.match(second.message, /question/);
      assert.equal(task.state, "waiting");
      assert.equal(task.waiting.type, "question");
      assert.equal(task.waiting.question, "Notice period?");

      task.provide({ type: "question", since: task.waiting.since, answer: "two weeks" });
      await until(() => task.state === "done", "the task to finish");
      assert.equal(task.result.first.answer, "two weeks");
    } finally { s.close(); }
  });

  test("the question's type and time cannot be overwritten by what the pipeline puts in the payload", async () => {
    const s = setup();
    try {
      const task = s.engine.start("apply", {}, t => t.wait("handoff", { type: "something-else", since: "1999-01-01T00:00:00.000Z", outcome: "blocked" }));
      await until(() => task.state === "waiting", "the task to ask");
      assert.deepEqual(task.waiting, { type: "handoff", outcome: "blocked", since: T0 });
      assert.deepEqual(task.toJSON(false).waiting, { type: "handoff", since: T0 });
      task.provide({ type: "handoff", since: T0 });
      await until(() => task.state === "done", "the task to finish");
    } finally { s.close(); }
  });
});

describe("file names", () => {
  function parked(s) {
    return s.engine.start("tailor", {}, blocker().fn);
  }
  const inFolder = (task, meta) => path.dirname(path.resolve(task.filePath(meta.name))) === path.resolve(task.dir);

  // Windows routes these names to a device, with or without an extension:
  // bytes written to "NUL" are thrown away, and reading "CON" waits for the
  // keyboard. A company really can be called "Aux" or "Con".
  test("a name Windows reserves for a device is changed into an ordinary file name", () => {
    const s = setup();
    try {
      const task = parked(s);
      for (const name of ["NUL", "nul.txt", "CON.docx", "aux", "PRN.md", "COM1.txt", "lpt9", "con.tar.gz"]) {
        const meta = task.addFile({ name, kind: "notes", data: `bytes of ${name}` });
        assert.notEqual(meta.name.toLowerCase().split(".")[0], name.toLowerCase().split(".")[0], name);
        assert.ok(meta.name.toLowerCase().endsWith(name.toLowerCase()), `${name} is still recognisable in ${meta.name}`);
        assert.ok(inFolder(task, meta), name);
        assert.equal(fs.readFileSync(task.filePath(meta.name), "utf8"), `bytes of ${name}`, `${name} was really stored`);
      }
      assert.equal(fs.readdirSync(task.dir).length, 8);
      // A name that only CONTAINS such a word is left alone.
      assert.equal(task.addFile({ name: "Resume - Con.docx", kind: "resume", data: "x" }).name, "Resume - Con.docx");
      assert.equal(task.addFile({ name: "console.txt", kind: "notes", data: "x" }).name, "console.txt");
    } finally { s.close(); }
  });

  // Windows drops trailing dots and spaces when it stores a file, so the name
  // on record would not be the name on disk — and the documents store refuses
  // such a name, so the deliverable would never reach the user's documents.
  test("trailing dots and spaces are dropped, and the file is still mirrored", () => {
    const s = setup();
    try {
      const task = parked(s);
      task.outputFolder = "2026-12-08_acme_engineer";
      const meta = task.addFile({ name: "  Cover letter - Acme Inc. . ", kind: "cover", data: "x" });
      assert.equal(meta.name, "Cover letter - Acme Inc");
      assert.equal(meta.docPath, "tailored/2026-12-08_acme_engineer/Cover letter - Acme Inc");
      assert.deepEqual(fs.readdirSync(task.dir), ["Cover letter - Acme Inc"]);
      for (const bad of ["...", ". .", " . ", " .. ", ".\u00a0."]) {
        assert.throws(() => task.addFile({ name: bad, kind: "notes", data: "x" }), /file name/i, `name ${JSON.stringify(bad)}`);
      }
      assert.deepEqual(fs.readdirSync(task.dir), ["Cover letter - Acme Inc"]);
    } finally { s.close(); }
  });

  // File names are built from the applicant's name and the employer's. One
  // that is too long for the filesystem must not cost a finished tailoring run.
  test("a very long name is shortened and keeps its extension", () => {
    const s = setup();
    try {
      const task = parked(s);
      task.outputFolder = "2026-12-08_acme_engineer";
      const meta = task.addFile({ name: `${"Very Long Name ".repeat(40)}- Resume - Acme.docx`, kind: "resume", data: "x" });
      assert.ok(meta.name.length <= 150, `${meta.name.length} characters`);
      assert.ok(meta.name.endsWith(".docx"));
      assert.ok(meta.name.startsWith("Very Long Name Very Long Name"));
      assert.equal(meta.mime, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
      assert.ok(fs.existsSync(task.filePath(meta.name)));
      assert.ok(meta.docPath, "and it could be mirrored");
      // Cutting must not leave half an emoji (half a surrogate pair) at the cut.
      const emoji = task.addFile({ name: `${"😀".repeat(200)}.txt`, kind: "notes", data: "x" });
      assert.ok(emoji.name.isWellFormed());
      assert.ok(emoji.name.endsWith(".txt"));
      assert.ok(fs.existsSync(task.filePath(emoji.name)));
    } finally { s.close(); }
  });

  test("no name can reach outside the task folder, however it is spelled", () => {
    const s = setup();
    try {
      const task = parked(s);
      fs.writeFileSync(path.join(s.root, "victim.txt"), "untouched");
      const attempts = [
        "../victim.txt", "..\\victim.txt", "../../victim.txt", "/etc/passwd", "C:\\Windows\\win.ini", "C:victim.txt",
        "\\\\server\\share\\x.txt", "\\\\?\\C:\\x.txt", "a/../../victim.txt", "victim.txt::$DATA", "..%2fvictim.txt",
        "sub/dir/file.txt", ".. /victim.txt", "x\u0000.txt", "x\n.txt"
      ];
      for (const name of attempts) {
        const meta = task.addFile({ name, kind: "notes", data: "attack" });
        assert.doesNotMatch(meta.name, /[\\/:*?"<>|\u0000-\u001f]/, name);
        assert.ok(inFolder(task, meta), name);
        assert.ok(fs.existsSync(task.filePath(meta.name)), name);
      }
      assert.equal(fs.readFileSync(path.join(s.root, "victim.txt"), "utf8"), "untouched");
      assert.deepEqual(fs.readdirSync(s.paths.tasks), [task.id]);
      assert.ok(fs.readdirSync(task.dir).every(name => fs.statSync(path.join(task.dir, name)).isFile()), "no sub-folders were made");
      // filePath only ever answers for a file the task recorded.
      for (const name of ["../victim.txt", "..", "", ".", undefined, null, "nope"]) assert.equal(task.filePath(name), null);
    } finally { s.close(); }
  });

  test("mimeOf answers with text for any name, including ones that are also property names", () => {
    for (const name of ["constructor", "report.constructor", "a.__proto__", "__proto__", "a.toString", "hasownproperty", ""]) {
      assert.equal(mimeOf(name), "application/octet-stream", name);
    }
    assert.equal(mimeOf(undefined), "application/octet-stream");
  });

  // The files list comes back from the database after a restart, and
  // GET /api/tasks/:id/files/:name serves whatever filePath() answers. A row
  // that was damaged or edited by hand must not turn that into "any file".
  test("after a restart, a recorded file name that could leave the task folder is dropped", () => {
    const s = setup();
    try {
      fs.writeFileSync(path.join(s.root, "victim.txt"), "secret");
      const id = "tailor-old-1";
      fs.mkdirSync(path.join(s.paths.tasks, id));
      fs.writeFileSync(path.join(s.paths.tasks, id, "Resume.docx"), "resume");
      const files = [
        { name: "Resume.docx", kind: "resume", mime: "x", size: 6, label: "" },
        { name: "../../victim.txt", kind: "notes" }, { name: "..\\..\\victim.txt" }, { name: ".." }, { name: "C:\\Windows\\win.ini" },
        { name: "NUL" }, { name: 7 }, { kind: "no name" }, null, "text", ["list"]
      ];
      s.store.saveTask(id, { kind: "tailor", state: "done", created_at: T0, updated_at: T0,
        json: { id, kind: "tailor", state: "done", phase: "finished", createdAt: T0, updatedAt: T0, progress: [], files } });
      const engine = s.makeEngine();
      assert.equal(engine.load(), 1);
      const task = engine.get(id);
      assert.deepEqual(task.files.map(f => f.name), ["Resume.docx"]);
      assert.equal(task.filePath("Resume.docx"), path.join(s.paths.tasks, id, "Resume.docx"));
      for (const name of ["../../victim.txt", "..\\..\\victim.txt", "..", "C:\\Windows\\win.ini", "NUL"]) assert.equal(task.filePath(name), null, name);
      assert.doesNotThrow(() => JSON.stringify(engine.list().map(t => t.toJSON(false))));
    } finally { s.close(); }
  });
});

describe("what leaves the task", () => {
  const SECRET = "SECRET-BYTES-9f3a";

  // inputs.mjs fills the documents, profile, applicant and facts in on the
  // task's options AFTER it has started. They must stay as private as the
  // ones that arrived with the request — in every form the task is written.
  test("private options filled in while the task runs never reach JSON, events or the database", async () => {
    const s = setup();
    try {
      const task = s.engine.start("apply", { job: { id: "a", company: "Acme" }, options: { reviewApp: true } }, async t => {
        Object.assign(t.options, {
          docs: { resume: { name: "Resume.docx", b64: SECRET } }, profile: { name: SECRET }, applicant: { phone: SECRET },
          skillFacts: [{ topic: SECRET }], roles: [{ id: SECRET }]
        });
        t.log("filled in");
        await t.wait("review", {});
        return { ok: true };
      });
      await until(() => task.state === "waiting", "the task to ask");
      s.engine.flush();
      const written = () => [
        JSON.stringify(task), JSON.stringify([task]), JSON.stringify({ task }), JSON.stringify(task.toJSON()),
        JSON.stringify(task.toJSON(true)), JSON.stringify(task.toJSON(false)), JSON.stringify(s.events), JSON.stringify(s.rows()),
        JSON.stringify(s.engine.list()), s.logged.join("\n")
      ];
      for (const text of written()) assert.equal(text.includes(SECRET), false);
      task.provide({});
      await until(() => task.state === "done", "the task to finish");
      for (const text of written()) assert.equal(text.includes(SECRET), false);
      for (const key of ["docs", "profile", "applicant", "skillFacts", "roles"]) {
        assert.equal(key in task.toJSON().options, false, key);
        assert.equal(key in s.row(task.id).json.options, false, key);
      }
      assert.equal(task.toJSON().options.reviewApp, true);

      // And they do not come back with a restart.
      const engine = s.makeEngine();
      engine.load();
      assert.equal(JSON.stringify(engine.get(task.id)).includes(SECRET), false);
      assert.deepEqual(Object.keys(engine.get(task.id).options).sort(), ["job", "reviewApp"]);
    } finally { s.close(); }
  });

  // A task stays in memory until 59 newer ones exist. Once its pipeline is
  // over nothing reads the uploaded documents or the user's details again, so
  // they are let go rather than held for as long as the server runs.
  test("when a task ends — done, failed, cancelled or cancelled in the queue — it stops holding its private options", async () => {
    const s = setup();
    try {
      const options = () => ({
        mode: "cv", docs: { resume: { b64: SECRET } }, profile: { name: SECRET }, applicant: { phone: SECRET },
        skillFacts: [{ topic: SECRET }], roles: [{ id: SECRET }]
      });
      const seen = [];
      const b = blocker();
      const done = s.engine.start("tailor", { options: options() }, async t => { seen.push(t.options.docs.resume.b64); return {}; });
      const failed = s.engine.start("tailor", { options: options() }, async t => { seen.push(t.options.profile.name); throw new Error("no"); });
      const holder = s.engine.start("apply", { options: options() }, b.fn);
      const queued = s.engine.start("apply", { options: options() }, b.fn);
      await until(() => done.state === "done" && failed.state === "failed", "the first two to end");
      assert.deepEqual(seen, [SECRET, SECRET], "the pipelines themselves had everything");
      assert.equal(holder.options.docs.resume.b64, SECRET, "a running task still has them");
      queued.cancel();
      holder.cancel();
      b.fail(new TaskCancelled(), 0);
      await until(() => holder.state === "cancelled", "the running one to stop");
      for (const task of [done, failed, holder, queued]) {
        assert.deepEqual(Object.keys(task.options).sort(), ["job", "mode"], task.state);
      }
    } finally { s.close(); }
  });

  test("the JSON never carries the task's folder on disk or its internals", async () => {
    const s = setup();
    try {
      const task = s.engine.start("tailor", {}, t => t.wait("questions", {}));
      await until(() => task.state === "waiting", "the task to ask");
      task.addFile({ name: "a.txt", kind: "notes", data: "x" });
      for (const text of [JSON.stringify(task), JSON.stringify(task.toJSON(false)), JSON.stringify(s.events)]) {
        assert.equal(text.includes(JSON.stringify(s.root).slice(1, -1)), false, "no absolute path");
        for (const key of ["\"dir\"", "\"ac\"", "\"_waiter\"", "\"_saveT\"", "\"signal\""]) assert.equal(text.includes(key), false, key);
      }
    } finally { s.close(); }
  });
});

describe("restart", () => {
  test("a second engine on the same database: results and files survive, half-done work is failed, nothing is replayed", async () => {
    const s = setup();
    try {
      const b = blocker();
      const done = s.engine.start("tailor", { job: { id: "d" } }, async t => {
        t.outputFolder = "2026-12-08_acme_engineer";
        t.addFile({ name: "Resume.docx", kind: "resume", data: "resume bytes" });
        return { fit: 8 };
      });
      const asking = s.engine.start("apply", { job: { id: "w" } }, async t => {
        t.addFile({ name: "review.png", kind: "screenshot", data: Buffer.from([1, 2, 3]), mirror: false });
        return t.wait("review-application", { screenshot: "review.png" });
      });
      const queued = s.engine.start("apply", { job: { id: "q" } }, b.fn);
      await until(() => done.state === "done" && asking.state === "waiting", "the tasks to settle");
      // No flush: the process is killed. Only what was already written counts.
      const second = s.makeEngine();
      const events = [];
      second.on("task", e => events.push(e));
      assert.equal(second.load(), 3);

      assert.deepEqual(second.get(done.id).result, { fit: 8 });
      assert.equal(fs.readFileSync(second.get(done.id).filePath("Resume.docx"), "utf8"), "resume bytes");
      assert.equal(s.documents.get("tailored/2026-12-08_acme_engineer/Resume.docx").toString(), "resume bytes");

      for (const old of [asking, queued]) {
        const task = second.get(old.id);
        assert.equal(task.state, "failed");
        assert.match(task.error, /restarted while this was in progress/);
        assert.equal(task.waiting, null);
        assert.throws(() => task.provide({}), /isn't waiting for input/);
        await assert.rejects(task.wait("review", {}), TaskCancelled);
        task.cancel();                                   // harmless on a task nobody is running
        assert.equal(task.state, "failed");
      }
      assert.deepEqual(second.counts(), { running: 0, waiting: 0 });
      assert.equal(b.calls.length, 0, "the queued pipeline is not run by the new engine");

      // Loading twice changes nothing and fails nothing a second time.
      const stamp = s.row(asking.id).updated_at;
      s.clock.ms += 5000;
      assert.equal(second.load(), 0);
      assert.equal(s.row(asking.id).updated_at, stamp);

      // The new engine works normally afterwards.
      const fresh = second.start("apply", {}, async () => ({ ok: true }));
      await until(() => fresh.state === "done", "a new apply to run");
      assert.equal(s.row(fresh.id).state, "done");
    } finally { s.close(); }
  });

  // Deleting a pruned task's folder is best effort — on Windows it fails
  // while a file in it is open — and the row is gone by then, so nothing
  // would ever try again. Those folders hold copies of the user's resume.
  test("load removes task folders that no row knows about, and nothing else", () => {
    const s = setup();
    try {
      const orphan = path.join(s.paths.tasks, "apply-mb1x2c-a1b2c3");
      fs.mkdirSync(orphan);
      fs.writeFileSync(path.join(orphan, "Resume.docx"), "left behind");
      const known = path.join(s.paths.tasks, "tailor-old-1");
      fs.mkdirSync(known);
      fs.writeFileSync(path.join(known, "Resume.docx"), "kept");
      s.store.saveTask("tailor-old-1", { kind: "tailor", state: "done", created_at: T0, updated_at: T0,
        json: { id: "tailor-old-1", kind: "tailor", state: "done", createdAt: T0, updatedAt: T0 } });
      // A row the engine cannot use is still a row: its folder is not ours to delete.
      const unusable = path.join(s.paths.tasks, "tailor-odd-2");
      fs.mkdirSync(unusable);
      s.store.saveTask("tailor-odd-2", { kind: "tailor", state: "done", json: ["not a task"], created_at: T0, updated_at: T0 });
      // Not a folder, and not a name a task could have: left alone.
      fs.writeFileSync(path.join(s.paths.tasks, "notes.txt"), "a stray file");
      fs.mkdirSync(path.join(s.paths.tasks, "my folder (keep)"));
      const live = s.engine.start("apply", {}, blocker().fn);

      const engine = s.makeEngine();
      engine.load();
      assert.equal(fs.existsSync(orphan), false);
      assert.equal(fs.readFileSync(path.join(known, "Resume.docx"), "utf8"), "kept");
      assert.ok(fs.existsSync(unusable));
      assert.ok(fs.existsSync(path.join(s.paths.tasks, "notes.txt")));
      assert.ok(fs.existsSync(path.join(s.paths.tasks, "my folder (keep)")));
      assert.ok(fs.existsSync(live.dir), "a task another engine saved a moment ago keeps its folder");
    } finally { s.close(); }
  });

  test("load with no tasks folder at all is fine", () => {
    const s = setup();
    try {
      fs.rmSync(s.paths.tasks, { recursive: true, force: true });
      const engine = s.makeEngine();
      assert.equal(engine.load(), 0);
    } finally { s.close(); }
  });
});

describe("a save that fails", () => {
  // Writing "done" happens once, at the end. If that one write fails (the
  // database is busy with an import, say) and nothing tries again, the row
  // keeps saying "running" and the next start reports a finished task as
  // interrupted — its result gone.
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

  test("is tried again a little later, so a finished result still reaches the database", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    try {
      const { state, engine } = flaky(s);
      const b = blocker();
      const task = engine.start("tailor", {}, b.fn);
      await settle();
      state.failing = 2;
      b.release({ fit: 9 });
      await until(() => task.state === "done", "the task to finish");
      assert.equal(s.row(task.id).state, "running", "the write of the result failed");
      t.mock.timers.tick(1000);
      assert.equal(s.row(task.id).state, "running", "and so did the second try");
      t.mock.timers.tick(1000);
      assert.equal(s.row(task.id).state, "done");
      assert.deepEqual(s.row(task.id).json.result, { fit: 9 });
      assert.equal(state.failed, 2);
      assert.equal(s.logged.filter(l => l.includes(`couldn't save task ${task.id}`)).length, 2);

      // A restart now finds the finished task, not an interrupted one.
      const second = s.makeEngine();
      second.load();
      assert.equal(second.get(task.id).state, "done");
    } finally { s.close(); }
  });

  test("is not tried for ever when the database stays broken", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    try {
      const { state, engine } = flaky(s);
      const task = engine.start("cleanup", {}, async () => ({ ok: true }));
      state.failing = Infinity;
      await until(() => task.state === "done", "the task to finish");
      // Second by second: a mocked tick does not run timers that were set during it.
      for (let i = 0; i < 60; i++) t.mock.timers.tick(1000);
      const tries = state.failed;
      assert.ok(tries >= 2 && tries <= 5, `${tries} tries`);
      for (let i = 0; i < 600; i++) t.mock.timers.tick(1000);
      assert.equal(state.failed, tries, "it gave up");
      // Once the database is back, the next change is saved as usual.
      state.failing = 0;
      task.log("a late line");
      t.mock.timers.tick(250);
      assert.equal(s.row(task.id).state, "done");
    } finally { s.close(); }
  });

  test("flush gives a waiting retry its chance before the database closes", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    try {
      const { state, engine } = flaky(s);
      const b = blocker();
      const task = engine.start("tailor", {}, b.fn);
      await settle();
      state.failing = 1;
      b.release({ fit: 9 });
      await until(() => task.state === "done", "the task to finish");
      assert.equal(s.row(task.id).state, "running");
      engine.flush();
      assert.equal(s.row(task.id).state, "done");
    } finally { s.close(); }
  });
});

describe("shutdown", () => {
  test("flush can be called any number of times, with work still going on", () => {
    const s = setup();
    try {
      const task = s.engine.start("search", {}, blocker().fn);
      s.engine.flush();
      s.engine.flush();
      task.log("after the first flush");
      const events = s.events.length;
      s.engine.flush();
      assert.equal(s.row(task.id).json.progress.at(-1).line, "after the first flush");
      assert.ok(s.events.length >= events);
      s.engine.flush();
      assert.equal(s.rows().length, 1);
    } finally { s.close(); }
  });

  // After the database is closed a pipeline that is still running may log
  // once more. That must be a line in the log, never an exception inside the
  // pipeline or an unhandled error that takes the process down.
  test("a task that changes after the database is gone logs the failed save and carries on", async () => {
    const s = setup();
    const b = blocker();
    const task = s.engine.start("search", {}, b.fn);
    await settle();
    s.close();
    assert.doesNotThrow(() => { task.log("late"); task.setPhase("late"); });
    assert.doesNotThrow(() => s.engine.flush());
    b.release({ ok: true });
    await until(() => task.state === "done", "the task to finish");
    assert.ok(s.logged.some(l => l.includes(`couldn't save task ${task.id}`)));
  });

  // The real thing, in a process of its own: pipelines still running, one
  // parked on a question, saves and events pending — then flush and stop.
  test("after flush nothing of the engine's keeps the process alive", () => {
    const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "exit-after-flush.mjs");
    const started = Date.now();
    const run = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 30_000 });
    assert.equal(run.error, undefined, "the process ended on its own instead of being killed at the time limit");
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout.trim().split("\n").at(-1));
    assert.equal(report.flushed, true);
    assert.deepEqual(report.holding, [], "no timer is left holding the event loop");
    assert.deepEqual(report.states, ["running", "waiting", "running", "cancelled", "done"]);
    assert.equal(report.saved, 5);
    assert.ok(Date.now() - started < 20_000);
  });
});
