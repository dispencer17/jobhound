// The Task surface: progress, pausing for the user, produced files, and the
// JSON the app sees.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { TaskCancelled } from "../../src/tasks/engine.mjs";
import { setup, settle, until, blocker, T0 } from "./helpers.mjs";

// A task whose pipeline is parked, so the test can drive the task by hand.
function parked(s, kind = "tailor", given = {}) {
  const b = blocker();
  const task = s.engine.start(kind, given, b.fn);
  return { task, b };
}

describe("progress", () => {
  test("log stamps each line with the injected clock and passes it to the log function", () => {
    const s = setup();
    try {
      const { task } = parked(s);
      s.clock.ms += 5000;
      task.log("reading the posting");
      assert.deepEqual(task.progress.at(-1), { t: "2026-12-08T10:00:05.000Z", line: "reading the posting" });
      assert.equal(task.updatedAt, "2026-12-08T10:00:05.000Z");
      assert.ok(s.logged.some(l => l.includes(task.id) && l.includes("reading the posting")));
    } finally { s.close(); }
  });

  test("with taskLines off, progress is kept with the task but never written to the log (the desktop app's server.log)", () => {
    const s = setup();
    try {
      const quiet = s.makeEngine({ taskLines: false });
      const b = blocker();
      const task = quiet.start("tailor", {}, b.fn);
      const before = s.logged.length;
      task.log("Filling in the contact section with a name and an e-mail address");
      assert.equal(task.progress.at(-1).line, "Filling in the contact section with a name and an e-mail address");
      assert.deepEqual(s.logged.slice(before), [], "nothing about the task reached the log");
    } finally { s.close(); }
  });

  test("a line is cut at 300 characters and only the last 200 lines are kept", () => {
    const s = setup();
    try {
      const { task } = parked(s);
      task.log("x".repeat(1000));
      assert.equal(task.progress.at(-1).line.length, 300);
      task.log(12345);
      assert.equal(task.progress.at(-1).line, "12345");
      for (let i = 0; i < 300; i++) task.log(`line ${i}`);
      assert.equal(task.progress.length, 200);
      assert.equal(task.progress.at(-1).line, "line 299");
      assert.equal(task.progress[0].line, "line 100");
    } finally { s.close(); }
  });

  test("setPhase changes the phase, with or without a line", () => {
    const s = setup();
    try {
      const { task } = parked(s);
      const before = task.progress.length;
      task.setPhase("analysing");
      assert.equal(task.phase, "analysing");
      assert.equal(task.progress.length, before);
      task.setPhase("writing", "writing the resume");
      assert.equal(task.phase, "writing");
      assert.equal(task.progress.at(-1).line, "writing the resume");
    } finally { s.close(); }
  });
});

describe("wait and provide", () => {
  test("wait pauses the task and provide resumes the pipeline with the answer", async () => {
    const s = setup();
    try {
      const questions = [{ id: "q1", text: "Have you used Python?" }];
      const task = s.engine.start("tailor", {}, async t => ({ got: await t.wait("questions", { questions, fit: 6 }) }));
      await until(() => task.state === "waiting", "the task to ask");
      assert.deepEqual(task.waiting, { type: "questions", questions, fit: 6, since: T0 });
      assert.equal(task.progress.at(-1).line, "waiting for you: questions");

      const answer = { type: "questions", since: task.waiting.since, answers: { q1: "yes" } };
      task.provide(answer);
      assert.equal(task.state, "running");
      assert.equal(task.waiting, null);
      assert.equal(task.progress.at(-1).line, "got your questions");
      await until(() => task.state === "done", "the task to finish");
      assert.deepEqual(task.result, { got: answer });
    } finally { s.close(); }
  });

  test("an answer with no body resolves with an empty object", async () => {
    const s = setup();
    try {
      const task = s.engine.start("apply", {}, async t => ({ got: await t.wait("review", {}) }));
      await until(() => task.state === "waiting", "the task to ask");
      task.provide();
      await until(() => task.state === "done", "the task to finish");
      assert.deepEqual(task.result, { got: {} });
    } finally { s.close(); }
  });

  test("provide is refused when the task is not waiting", async () => {
    const s = setup();
    try {
      const { task } = parked(s);
      await settle();
      assert.throws(() => task.provide({ type: "questions" }), /isn't waiting for input/);
      assert.equal(task.state, "running");
    } finally { s.close(); }
  });

  test("an answer of the wrong type is refused and the question stays open", async () => {
    const s = setup();
    try {
      const task = s.engine.start("tailor", {}, async t => ({ got: await t.wait("low-fit", { fit: 3 }) }));
      await until(() => task.state === "waiting", "the task to ask");
      assert.throws(() => task.provide({ type: "questions", answers: {} }), /waiting for low-fit, not questions/);
      assert.equal(task.state, "waiting");
      assert.equal(task.waiting.type, "low-fit");
      // The right one still lands afterwards.
      task.provide({ type: "low-fit", proceed: true });
      await until(() => task.state === "done", "the task to finish");
      assert.equal(task.result.got.proceed, true);
    } finally { s.close(); }
  });

  // The app shows question 1, the user answers, the pipeline asks question 2
  // of the same type — and a retried or double-tapped POST of answer 1 arrives.
  // It names question 1 (its `since`), so it must not be taken as answer 2.
  test("an answer to an earlier question does not land on the current one", async () => {
    const s = setup();
    try {
      const task = s.engine.start("tailor", {}, async t => {
        const first = await t.wait("low-fit", { fit: 3 });
        const second = await t.wait("low-fit", { fit: 3, again: true });
        return { first, second };
      });
      await until(() => task.state === "waiting", "the first question");
      const firstSince = task.waiting.since;
      s.clock.ms += 60_000;
      task.provide({ type: "low-fit", since: firstSince, proceed: false });
      await until(() => task.state === "waiting", "the second question");
      assert.notEqual(task.waiting.since, firstSince);
      assert.equal(task.waiting.again, true);

      assert.throws(() => task.provide({ type: "low-fit", since: firstSince, proceed: true }), /earlier question/);
      assert.equal(task.state, "waiting");
      assert.equal(task.waiting.again, true);

      task.provide({ type: "low-fit", since: task.waiting.since, proceed: true });
      await until(() => task.state === "done", "the task to finish");
      assert.equal(task.result.first.proceed, false);
      assert.equal(task.result.second.proceed, true);
    } finally { s.close(); }
  });

  // A pipeline that asks again straight after an answer does so in the same
  // millisecond. If both questions carried the same `since`, the check above
  // could not tell them apart — so `since` never repeats within a task.
  test("two questions asked in the same instant still get different `since` values", async () => {
    const s = setup();
    try {
      const task = s.engine.start("tailor", {}, async t => {
        await t.wait("low-fit", {});
        return t.wait("low-fit", { again: true });
      });
      await until(() => task.state === "waiting", "the first question");
      const firstSince = task.waiting.since;
      task.provide({ type: "low-fit", since: firstSince });          // the clock has not moved
      await until(() => task.state === "waiting", "the second question");
      assert.notEqual(task.waiting.since, firstSince);
      assert.ok(task.waiting.since > firstSince, "still ordered as text");
      assert.match(task.waiting.since, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      assert.throws(() => task.provide({ type: "low-fit", since: firstSince }), /earlier question/);
    } finally { s.close(); }
  });

  test("an answer without `since` or `type` is accepted (older clients, timeouts)", async () => {
    const s = setup();
    try {
      const task = s.engine.start("apply", {}, async t => ({ got: await t.wait("review", {}) }));
      await until(() => task.state === "waiting", "the task to ask");
      task.provide({ timedOut: true });
      await until(() => task.state === "done", "the task to finish");
      assert.deepEqual(task.result.got, { timedOut: true });
    } finally { s.close(); }
  });

  test("cancel rejects a pending wait with TaskCancelled and the task ends cancelled", async () => {
    const s = setup();
    try {
      let caught = null;
      const task = s.engine.start("apply", {}, async t => {
        try { return await t.wait("review", { screenshot: "review.png" }); }
        catch (err) { caught = err; throw err; }
      });
      await until(() => task.state === "waiting", "the task to ask");
      task.cancel();
      await until(() => task.state === "cancelled", "the task to be cancelled");
      assert.ok(caught instanceof TaskCancelled);
      assert.equal(caught.cancelled, true);
      assert.equal(task.waiting, null);
      assert.equal(task.phase, "cancelled");
      assert.equal(task.error, "");
      assert.throws(() => task.provide({ type: "review" }), /isn't waiting for input/);
    } finally { s.close(); }
  });

  // A pipeline can end while a question is still open (it raced the question
  // against a time limit, or failed on another branch). A late answer must not
  // flip a finished task back to "running".
  test("a question left open when the pipeline ends is closed with it", async () => {
    const s = setup();
    try {
      const done = s.engine.start("apply", {}, async t => { t.wait("review", {}).catch(() => {}); return { outcome: "submitted" }; });
      const failed = s.engine.start("tailor", {}, async t => { t.wait("questions", {}).catch(() => {}); throw new Error("the model stopped"); });
      await until(() => done.state === "done" && failed.state === "failed", "both to end");
      for (const task of [done, failed]) {
        assert.equal(task.waiting, null);
        assert.throws(() => task.provide({}), /isn't waiting for input/);
      }
      assert.equal(done.state, "done");
      assert.equal(failed.state, "failed");
      assert.equal(s.row(done.id).state, "done");
    } finally { s.close(); }
  });

  test("wait on an already cancelled task rejects at once and never shows a question", async () => {
    const s = setup();
    try {
      const { task } = parked(s);
      await settle();
      task.cancel();
      await assert.rejects(task.wait("review", {}), TaskCancelled);
      assert.equal(task.waiting, null);
      assert.notEqual(task.state, "waiting");
    } finally { s.close(); }
  });
});

describe("files", () => {
  test("addFile writes into the task folder and records the file", () => {
    const s = setup();
    try {
      const { task } = parked(s);
      const data = Buffer.from("PK fake docx bytes");
      const meta = task.addFile({ name: "Resume - Acme.docx", kind: "resume", data, label: "Tailored resume" });
      assert.deepEqual(meta, {
        name: "Resume - Acme.docx", kind: "resume",
        mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        size: data.length, label: "Tailored resume"
      });
      assert.deepEqual(task.files, [meta]);
      assert.equal(task.filePath("Resume - Acme.docx"), path.join(task.dir, "Resume - Acme.docx"));
      assert.deepEqual(fs.readFileSync(task.filePath("Resume - Acme.docx")), data);
      assert.equal(task.filePath("nope.docx"), null);
    } finally { s.close(); }
  });

  test("characters a file name cannot hold are replaced, so a name can never leave the task folder", () => {
    const s = setup();
    try {
      const { task } = parked(s);
      const meta = task.addFile({ name: "..\\..\\a/b:c*?.txt", kind: "notes", data: "hello" });
      assert.equal(meta.name, "..-..-a-b-c-.txt");
      assert.ok(fs.existsSync(path.join(task.dir, "..-..-a-b-c-.txt")));
      assert.deepEqual(fs.readdirSync(s.paths.tasks), [task.id]);
      for (const bad of ["..", ".", "", "   "]) {
        assert.throws(() => task.addFile({ name: bad, kind: "notes", data: "x" }), /file name/i, `name ${JSON.stringify(bad)}`);
      }
      assert.throws(() => task.addFile({ kind: "notes", data: "x" }), /file name/i);
      assert.deepEqual(fs.readdirSync(s.paths.tasks), [task.id]);
    } finally { s.close(); }
  });

  test("the size is in bytes, also for text", () => {
    const s = setup();
    try {
      const { task } = parked(s);
      const meta = task.addFile({ name: "summary.html", kind: "summary", data: "<p>café — ✓</p>" });
      assert.equal(meta.size, Buffer.byteLength("<p>café — ✓</p>", "utf8"));
      assert.equal(meta.size, fs.statSync(task.filePath("summary.html")).size);
      assert.equal(meta.label, "");
    } finally { s.close(); }
  });

  test("adding a file with the same name replaces the earlier entry", () => {
    const s = setup();
    try {
      const { task } = parked(s);
      task.addFile({ name: "a.txt", kind: "notes", data: "one" });
      task.addFile({ name: "b.txt", kind: "notes", data: "two" });
      task.addFile({ name: "a.txt", kind: "notes", data: "three!" });
      assert.deepEqual(task.files.map(f => [f.name, f.size]), [["b.txt", 3], ["a.txt", 6]]);
      assert.equal(fs.readFileSync(task.filePath("a.txt"), "utf8"), "three!");
    } finally { s.close(); }
  });

  test("a deliverable is mirrored into the documents store under tailored/<outputFolder>/", () => {
    const s = setup();
    try {
      const { task } = parked(s);
      task.outputFolder = "2026-12-08_acme_engineer";
      const data = Buffer.from("resume bytes");
      const meta = task.addFile({ name: "Resume.docx", kind: "resume", data });
      assert.equal(meta.docPath, "tailored/2026-12-08_acme_engineer/Resume.docx");
      assert.equal(task.files[0].docPath, "tailored/2026-12-08_acme_engineer/Resume.docx");
      assert.deepEqual(s.documents.get(meta.docPath), data);
      assert.deepEqual(s.documents.list("tailored/2026-12-08_acme_engineer").map(f => f.name), ["Resume.docx"]);
      // Still in the task folder too: /api/tasks/:id/files/:name serves from there.
      assert.deepEqual(fs.readFileSync(task.filePath("Resume.docx")), data);
    } finally { s.close(); }
  });

  test("nothing is mirrored without an output folder, or with mirror: false", () => {
    const s = setup();
    try {
      const { task } = parked(s);
      const early = task.addFile({ name: "analysis.json", kind: "analysis", data: "{}" });
      assert.equal("docPath" in early, false);
      task.outputFolder = "2026-12-08_acme_engineer";
      const shot = task.addFile({ name: "review.png", kind: "screenshot", data: Buffer.from([1, 2, 3]), mirror: false });
      assert.equal("docPath" in shot, false);
      assert.deepEqual(s.documents.list("tailored"), []);
      assert.equal(task.files.length, 2);
    } finally { s.close(); }
  });

  test("a mirror the documents store refuses is logged on the task, never thrown", () => {
    const s = setup();
    try {
      const { task } = parked(s);
      // A folder name from the request body; the documents store is the boundary that refuses it.
      task.outputFolder = "../../outside";
      const meta = task.addFile({ name: "Resume.docx", kind: "resume", data: Buffer.from("bytes") });
      assert.equal("docPath" in meta, false);
      assert.equal(task.files.length, 1);
      assert.ok(fs.existsSync(task.filePath("Resume.docx")), "the task's own copy was still written");
      assert.match(task.progress.at(-1).line, /couldn't copy Resume\.docx to your documents/);
      assert.equal(fs.existsSync(path.join(s.root, "outside")), false);
      assert.equal(fs.existsSync(path.join(s.paths.documents, "..", "..", "outside")), false);
      assert.equal(task.state, "running");
    } finally { s.close(); }
  });

  test("a disk error while mirroring is logged on the task, never thrown", () => {
    const documents = { put() { throw new Error("Could not save that document (ENOSPC)."); } };
    const s = setup({ documents });
    try {
      const { task } = parked(s);
      task.outputFolder = "2026-12-08_acme_engineer";
      const meta = task.addFile({ name: "Resume.docx", kind: "resume", data: Buffer.from("bytes") });
      assert.equal("docPath" in meta, false);
      assert.match(task.progress.at(-1).line, /couldn't copy Resume\.docx to your documents: Could not save that document \(ENOSPC\)\./);
      assert.ok(fs.existsSync(task.filePath("Resume.docx")));
    } finally { s.close(); }
  });

  test("an engine without a documents store simply does not mirror", () => {
    const s = setup();
    try {
      const engine = s.makeEngine({ documents: undefined });
      const task = engine.start("tailor", {}, blocker().fn);
      task.outputFolder = "2026-12-08_acme_engineer";
      const meta = task.addFile({ name: "Resume.docx", kind: "resume", data: Buffer.from("bytes") });
      assert.equal("docPath" in meta, false);
      assert.equal(task.progress.some(p => /couldn't copy/.test(p.line)), false);
    } finally { s.close(); }
  });
});

describe("toJSON", () => {
  test("the summary has the fields the list shows and nothing heavy", async () => {
    const s = setup();
    try {
      const task = s.engine.start("tailor", { job: { id: "a", company: "Acme", role: "Engineer", link: "L" }, options: { mode: "cv" } },
        async t => t.wait("questions", { questions: [{ id: "q1" }], fit: 6 }));
      await until(() => task.state === "waiting", "the task to ask");
      task.outputFolder = "2026-12-08_acme_engineer";
      task.addFile({ name: "a.txt", kind: "notes", data: "x" });
      assert.deepEqual(task.toJSON(false), {
        id: task.id, kind: "tailor", job: { id: "a", company: "Acme", role: "Engineer", link: "L" },
        state: "waiting", phase: "starting", createdAt: T0, updatedAt: T0, error: "",
        waiting: { type: "questions", since: T0 },
        files: [{ name: "a.txt", kind: "notes", mime: "text/plain; charset=utf-8", size: 1, label: "", docPath: "tailored/2026-12-08_acme_engineer/a.txt" }],
        outputFolder: "2026-12-08_acme_engineer", costUsd: 0
      });
    } finally { s.close(); }
  });

  test("the full form adds options, the whole question, the result and recent progress", async () => {
    const s = setup();
    try {
      const task = s.engine.start("tailor", { job: { id: "a" }, options: { mode: "cv" } },
        async t => t.wait("questions", { questions: [{ id: "q1" }], fit: 6 }));
      await until(() => task.state === "waiting", "the task to ask");
      const full = task.toJSON();
      assert.deepEqual(full.waiting, { type: "questions", questions: [{ id: "q1" }], fit: 6, since: T0 });
      assert.deepEqual(full.options, { mode: "cv", job: { id: "a" } });
      assert.equal(full.result, null);
      assert.deepEqual(full.progress.map(p => p.line), ["started (tailor)", "waiting for you: questions"]);
      assert.deepEqual(task.toJSON(true), full);
      for (let i = 0; i < 100; i++) task.log(`line ${i}`);
      assert.equal(task.toJSON().progress.length, 60);
      assert.equal(task.toJSON().progress.at(-1).line, "line 99");
    } finally { s.close(); }
  });

  // The uploaded documents and the user's own details ride in on the options.
  // They must never be echoed to the app, sent over SSE, or stored in the row.
  test("document bytes, profile, applicant, skill facts and roles never leave the task", async () => {
    const s = setup();
    try {
      const secret = "SECRET-RESUME-BYTES";
      const options = {
        mode: "cv", model: "provider:model",
        docs: [{ name: "Resume.docx", data: secret }], profile: { name: secret }, applicant: { phone: secret },
        skillFacts: [{ topic: secret }], roles: [{ id: secret }]
      };
      const task = s.engine.start("tailor", { job: { id: "a" }, options }, async t => { t.log("working"); return { ok: true }; });
      // The pipeline itself still gets everything.
      assert.equal(task.options.docs[0].data, secret);
      assert.equal(task.options.profile.name, secret);
      await until(() => task.state === "done", "the task to finish");

      assert.deepEqual(task.toJSON().options, { mode: "cv", model: "provider:model", job: { id: "a" } });
      assert.equal("options" in task.toJSON(false), false);
      assert.equal(JSON.stringify(task.toJSON()).includes(secret), false);
      assert.equal(JSON.stringify(s.events).includes(secret), false);
      assert.equal(JSON.stringify(s.rows()).includes(secret), false);
    } finally { s.close(); }
  });

  test("the apply preferences, the letter's text and the recent searches stay private too", async () => {
    // Every viewer of a task sees its options, paired phones included. The
    // preferences name the user's files, the letter is the user's own text and
    // the searches are what they typed; the app reads none of them back.
    const s = setup();
    try {
      const secret = "PRIVATE-DETAIL";
      const options = {
        mode: "apply", reviewApp: true,
        prefs: { sources: { resume: `${secret}.docx` }, browser: "chrome" },
        coverLetterText: `Dear team, ${secret}`, searches: [secret]
      };
      const task = s.engine.start("apply", { job: { id: "a" }, options }, async t => {
        // The pipeline itself still gets everything, while it runs.
        assert.equal(t.options.prefs.sources.resume, `${secret}.docx`);
        assert.ok(!JSON.stringify(t.toJSON()).includes(secret), "not while it runs either");
        return { ok: true };
      });
      await until(() => task.state === "done", "the task to finish");
      assert.deepEqual(task.toJSON().options, { mode: "apply", reviewApp: true, job: { id: "a" } });
      assert.equal(JSON.stringify(task.toJSON()).includes(secret), false);
      assert.equal(JSON.stringify(s.events).includes(secret), false);
      assert.equal(JSON.stringify(s.rows()).includes(secret), false);
    } finally { s.close(); }
  });
});

describe("cost", () => {
  test("costUsd adds up and is rounded to a tenth of a cent in the JSON", () => {
    const s = setup();
    try {
      const { task } = parked(s);
      task.costUsd += 0.0114;
      task.costUsd += 0.0023;
      assert.equal(task.toJSON(false).costUsd, 0.014);
      assert.ok(Math.abs(task.costUsd - 0.0137) < 1e-12, "the task itself keeps the exact total");
    } finally { s.close(); }
  });

  // Subscription providers may report no cost at all. `total += undefined` is
  // NaN, and NaN would then swallow every real amount added after it.
  test("a missing cost from a provider does not wipe out the running total", () => {
    const s = setup();
    try {
      const { task } = parked(s);
      task.costUsd += 0.25;
      task.costUsd += undefined;
      task.costUsd += Number("not a number");
      task.costUsd += 0.5;
      assert.equal(task.costUsd, 0.75);
      assert.equal(task.toJSON(false).costUsd, 0.75);
    } finally { s.close(); }
  });
});
