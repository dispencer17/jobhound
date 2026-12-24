// http/routes/tasks.mjs: the task API at /api/tasks — its status codes, its
// bodies and its short error texts.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { boot, until } from "./core-helpers.mjs";

// A pipeline that stays running until the test lets it go.
function held() {
  const calls = [];
  const fn = (task, ctx) => {
    const gate = Promise.withResolvers();
    calls.push({ task, ctx, gate, options: task.options });
    return gate.promise;
  };
  return { fn, calls, last: () => calls.at(-1) };
}

describe("/api/tasks", () => {
  let app;
  const tailor = held();
  const cleanup = held();

  const pipelines = {
    tailor: tailor.fn,
    cleanup: cleanup.fn,
    // Asks the user one question and returns the answer.
    addrole: async task => {
      const answer = await task.wait("skills", { question: "Which of these do you have?", choices: ["a", "b"] });
      return { answer };
    },
    // Produces files, then waits to be cancelled.
    apply: async task => {
      task.addFile({ name: "resume-preview.html", kind: "resume-preview", data: "<p>preview</p>", label: "Preview", mirror: false });
      task.addFile({ name: "Jane Doe - Resume.docx", kind: "resume", data: Buffer.from([1, 2, 3, 4]), mirror: false });
      task.addFile({ name: "shot.png", kind: "screenshot", data: Buffer.from([0x89, 0x50]), mirror: false });
      await new Promise((_, reject) => task.signal.addEventListener("abort", () => reject(Object.assign(new Error("cancelled"), { cancelled: true }))));
    },
    // A kind the pipelines know but the engine has no limit for.
    mystery: async () => ({}),
    notAFunction: "tailor"
  };

  before(async () => { app = await boot({ pipelines }); });
  after(() => app.close());

  const start = (body, headers) => app.request("POST", "/api/tasks", { json: body, headers });

  test("with nothing started the list is empty", async () => {
    const res = await app.request("GET", "/api/tasks");
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, tasks: [] });
  });

  test("an unknown kind is a 400 and starts nothing", async () => {
    for (const [body, said] of [
      [{ kind: "nonsense", job: {} }, "unknown task kind \"nonsense\""],
      [{ job: { id: "j1" } }, "unknown task kind \"\""],
      [{}, "unknown task kind \"\""],
      [{ kind: "constructor" }, "unknown task kind \"constructor\""],
      [{ kind: "__proto__" }, "unknown task kind \"__proto__\""],
      [{ kind: "toString" }, "unknown task kind \"toString\""],
      [{ kind: "notAFunction" }, "unknown task kind \"notAFunction\""],
      // String(["tailor"]) is "tailor": only text may name a kind.
      [{ kind: ["tailor"] }, "unknown task kind \"tailor\""],
      [{ kind: { toString: "tailor" } }, "unknown task kind \"\""],
      [{ kind: { name: "tailor" } }, "unknown task kind \"[object Object]\""],
      [{ kind: 5 }, "unknown task kind \"5\""]
    ]) {
      const res = await start(body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.deepEqual(res.json, { ok: false, error: said });
    }
    const array = await start([{ kind: "tailor" }]);
    assert.equal(array.status, 400);
    const broken = await app.request("POST", "/api/tasks", { body: "{kind:", headers: { "content-type": "application/json" } });
    assert.equal(broken.status, 400);
    assert.equal(app.engine.list().length, 0);
  });

  test("a kind the engine has no limit for is refused with the engine's own 400", async () => {
    const res = await start({ kind: "mystery", job: {} });
    assert.equal(res.status, 400);
    assert.equal(res.json.ok, false);
    assert.match(res.json.error, /unknown task kind "mystery"/);
    assert.equal(app.engine.list().length, 0);
  });

  test("POST starts the task and answers 202 with the full task", async () => {
    const res = await start({
      kind: "tailor",
      job: { id: "j1", company: "Acme", role: "Engineer", link: "https://example.test/j1", salaryText: "$155K", extra: true },
      which: "resume", folder: "2026-12-08_acme_engineer",
      docs: [{ name: "Resume.docx", base64: Buffer.from("resume bytes").toString("base64") }],
      profile: { titles: ["Engineer"] }, applicant: { email: "me@example.test" }, skillFacts: [{ topic: "x" }], roles: [{ id: "r" }]
    });
    assert.equal(res.status, 202);
    assert.equal(res.json.ok, true);
    const task = res.json.task;
    assert.match(task.id, /^tailor-[\w-]+$/);
    assert.equal(task.kind, "tailor");
    assert.deepEqual(task.job, { id: "j1", company: "Acme", role: "Engineer", link: "https://example.test/j1" });
    assert.equal(task.state, "running");
    assert.equal(task.waiting, null);
    assert.equal(task.result, null);
    assert.ok(Array.isArray(task.progress) && task.progress.length > 0);
    assert.deepEqual(task.files, []);
    // What the caller sent beyond kind and job are the task's options…
    assert.equal(task.options.which, "resume");
    assert.equal(task.options.folder, "2026-12-08_acme_engineer");
    assert.equal(task.options.job.salaryText, "$155K", "the whole job rides in options.job");
    assert.equal(task.options.kind, undefined);
    // …but the document bytes and the user's own details are never echoed back.
    for (const key of ["docs", "profile", "applicant", "skillFacts", "roles"]) assert.equal(key in task.options, false, key);
    assert.ok(!res.text.includes(Buffer.from("resume bytes").toString("base64")));
    assert.ok(!res.text.includes("me@example.test"));

    // The pipeline got the task, the app's ctx, and everything that was sent.
    await until(() => tailor.calls.length === 1, "the pipeline to start");
    const call = tailor.last();
    assert.equal(call.task.id, task.id);
    assert.equal(call.ctx, app.ctx);
    assert.deepEqual(call.options.docs, [{ name: "Resume.docx", base64: Buffer.from("resume bytes").toString("base64") }]);
    assert.deepEqual(call.options.profile, { titles: ["Engineer"] });
    assert.deepEqual(call.options.applicant, { email: "me@example.test" });
    assert.ok(app.logged.some(line => line.includes(`task ${task.id}: tailor "Engineer" at Acme`)));
  });

  test("a task can be started with no job at all", async () => {
    const res = await start({ kind: "cleanup" });
    assert.equal(res.status, 202);
    assert.deepEqual(res.json.task.job, { id: "", company: "", role: "", link: "" });
    assert.deepEqual(res.json.task.options.job, {});
    const odd = await start({ kind: "cleanup", job: "not an object" });
    assert.equal(odd.status, 202);
    assert.deepEqual(odd.json.task.options.job, {});
  });

  test("the list holds summaries, newest first", async () => {
    app.clock.ms += 1000;
    const newest = (await start({ kind: "tailor", job: { id: "j2", company: "Globex", role: "Analyst" } })).json.task;
    const res = await app.request("GET", "/api/tasks");
    assert.equal(res.status, 200);
    assert.equal(res.json.tasks[0].id, newest.id);
    assert.equal(res.json.tasks.length, 4);
    for (const summary of res.json.tasks) {
      assert.deepEqual(Object.keys(summary).sort(), ["costUsd", "createdAt", "error", "files", "id", "job", "kind", "outputFolder", "phase", "state", "updatedAt", "waiting"]);
    }
  });

  test("GET /api/tasks/:id is the full task, and a finished one carries its result", async () => {
    const id = tailor.calls[0].task.id;
    const running = await app.request("GET", `/api/tasks/${id}`);
    assert.equal(running.status, 200);
    assert.equal(running.json.ok, true);
    assert.equal(running.json.task.id, id);
    assert.ok("options" in running.json.task && "progress" in running.json.task && "result" in running.json.task);

    tailor.calls[0].gate.resolve({ files: 2, summary: "Tailored." });
    await until(() => app.engine.get(id).state === "done", "the task to finish");
    const done = await app.request("GET", `/api/tasks/${id}`);
    assert.equal(done.json.task.state, "done");
    assert.deepEqual(done.json.task.result, { files: 2, summary: "Tailored." });
  });

  test("an unknown task is 404 \"no such task\" — the words the app looks for", async () => {
    for (const [method, target] of [
      ["GET", "/api/tasks/tailor-nope-000000"],
      ["POST", "/api/tasks/tailor-nope-000000/input"],
      ["POST", "/api/tasks/tailor-nope-000000/cancel"],
      ["GET", "/api/tasks/tailor-nope-000000/files/a.docx"],
      ["GET", "/api/tasks/"],
      ["GET", "/api/tasks/has%20space"],
      ["DELETE", "/api/tasks"],
      ["PUT", "/api/tasks"]
    ]) {
      const res = await app.request(method, target, { json: method === "GET" ? undefined : {} });
      assert.equal(res.status, 404, `${method} ${target}`);
      assert.deepEqual(res.json, { ok: false, error: "no such task" });
    }
    // A real task, but not one of its addresses.
    const id = tailor.calls[0].task.id;
    const res = await app.request("GET", `/api/tasks/${id}/nothing`);
    assert.equal(res.status, 404);
    assert.deepEqual(res.json, { ok: false, error: "no such task" });
  });

  test("a wrong method on a real task is 405", async () => {
    const id = tailor.calls[0].task.id;
    for (const [method, target] of [["DELETE", `/api/tasks/${id}`], ["POST", `/api/tasks/${id}`], ["GET", `/api/tasks/${id}/input`], ["GET", `/api/tasks/${id}/cancel`], ["POST", `/api/tasks/${id}/files/a.docx`]]) {
      const res = await app.request(method, target, { json: method === "GET" ? undefined : {} });
      assert.equal(res.status, 405, `${method} ${target}`);
      assert.deepEqual(res.json, { ok: false, error: "method not allowed" });
    }
  });

  test("a question is shown in full, and the answer resumes the task", async () => {
    const started = (await start({ kind: "addrole", job: { link: "https://example.test/role" } })).json.task;
    await until(() => app.engine.get(started.id).state === "waiting", "the task to ask");

    const asked = (await app.request("GET", `/api/tasks/${started.id}`)).json.task;
    assert.equal(asked.state, "waiting");
    assert.equal(asked.waiting.type, "skills");
    assert.equal(asked.waiting.question, "Which of these do you have?");
    assert.deepEqual(asked.waiting.choices, ["a", "b"]);
    assert.match(asked.waiting.since, /^\d{4}-/);
    // The list only says THAT it is waiting, not the question.
    const summary = (await app.request("GET", "/api/tasks")).json.tasks.find(t => t.id === started.id);
    assert.deepEqual(summary.waiting, { type: "skills", since: asked.waiting.since });

    // An answer for the wrong question, or an earlier one, is a 409 that
    // returns the task as it stands.
    const wrongType = await app.request("POST", `/api/tasks/${started.id}/input`, { json: { type: "review", ok: true } });
    assert.equal(wrongType.status, 409);
    assert.equal(wrongType.json.ok, false);
    assert.equal(wrongType.json.error, "task is waiting for skills, not review");
    assert.equal(wrongType.json.task.state, "waiting");
    const stale = await app.request("POST", `/api/tasks/${started.id}/input`, { json: { type: "skills", since: "2020-01-01T00:00:00.000Z", picked: ["a"] } });
    assert.equal(stale.status, 409);
    assert.match(stale.json.error, /earlier question/);
    assert.equal(stale.json.task.waiting.type, "skills");

    const answered = await app.request("POST", `/api/tasks/${started.id}/input`, { json: { type: "skills", since: asked.waiting.since, picked: ["a"] } });
    assert.equal(answered.status, 200);
    assert.equal(answered.json.ok, true);
    assert.equal(answered.json.task.state, "running");
    assert.equal(answered.json.task.waiting, null);

    await until(() => app.engine.get(started.id).state === "done", "the task to finish");
    const done = (await app.request("GET", `/api/tasks/${started.id}`)).json.task;
    assert.deepEqual(done.result, { answer: { type: "skills", since: asked.waiting.since, picked: ["a"] } });
  });

  test("input for a task that is not waiting is 409 with the task", async () => {
    const id = tailor.calls[1].task.id;
    const res = await app.request("POST", `/api/tasks/${id}/input`, { json: { anything: 1 } });
    assert.equal(res.status, 409);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.error, "this task isn't waiting for input");
    assert.equal(res.json.task.id, id);
    assert.equal(res.json.task.state, "running");
    // An empty body is the same refusal, not a parse error.
    const empty = await app.request("POST", `/api/tasks/${id}/input`);
    assert.equal(empty.status, 409);
  });

  describe("files", () => {
    let id;
    before(async () => {
      id = (await start({ kind: "apply", job: { id: "j9", company: "Acme", role: "Engineer" } })).json.task.id;
      await until(() => app.engine.get(id).files.length === 3, "the task to write its files");
    });

    test("a task's file is served with its type", async () => {
      const docx = await app.request("GET", `/api/tasks/${id}/files/${encodeURIComponent("Jane Doe - Resume.docx")}`);
      assert.equal(docx.status, 200);
      assert.ok(docx.buffer.equals(Buffer.from([1, 2, 3, 4])));
      assert.equal(docx.headers["content-type"], "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
      assert.equal(docx.headers["content-length"], "4");
      assert.equal(docx.headers["cache-control"], "no-store");
      assert.match(docx.headers["content-disposition"], /^attachment; .*filename\*=UTF-8''Jane%20Doe%20-%20Resume\.docx$/);
      assert.equal(docx.headers["content-security-policy"], undefined);
    });

    test("previews and screenshots are shown in the browser, the page sandboxed", async () => {
      const page = await app.request("GET", `/api/tasks/${id}/files/resume-preview.html`);
      assert.equal(page.status, 200);
      assert.equal(page.text, "<p>preview</p>");
      assert.equal(page.headers["content-type"], "text/html; charset=utf-8");
      assert.match(page.headers["content-disposition"], /^inline; /);
      assert.equal(page.headers["content-security-policy"], "sandbox");
      const shot = await app.request("GET", `/api/tasks/${id}/files/shot.png`);
      assert.equal(shot.headers["content-type"], "image/png");
      assert.match(shot.headers["content-disposition"], /^inline; /);
    });

    test("the task JSON lists the files", async () => {
      const task = (await app.request("GET", `/api/tasks/${id}`)).json.task;
      assert.deepEqual(task.files.map(f => f.name), ["resume-preview.html", "Jane Doe - Resume.docx", "shot.png"]);
    });

    test("a file the task did not record is 404 \"no such file\", whatever the name tries", async () => {
      fs.writeFileSync(`${app.paths.tasks}/outside.txt`, "TOP SECRET");
      for (const name of ["nope.docx", "..%2Foutside.txt", "..%2F..%2Fjob-hound.db", "%2e%2e%2foutside.txt", "..%5Coutside.txt", "%00", "%E0%A4%A", ""]) {
        const res = await app.request("GET", `/api/tasks/${id}/files/${name}`);
        assert.equal(res.status, 404, name);
        assert.deepEqual(res.json, { ok: false, error: "no such file" });
        assert.ok(!res.text.includes("TOP SECRET"));
      }
    });

    test("an empty file is an empty answer, and a file that changed size is never sent past its length", async () => {
      const task = app.engine.get(id);
      task.addFile({ name: "empty.txt", kind: "note", data: "", mirror: false });
      const empty = await app.request("GET", `/api/tasks/${id}/files/empty.txt`);
      assert.equal(empty.status, 200);
      assert.equal(empty.headers["content-length"], "0");
      assert.equal(empty.text, "");
      // Grown on disk after it was recorded: what is sent is one whole, honest answer.
      fs.appendFileSync(`${task.dir}/Jane Doe - Resume.docx`, Buffer.from([5, 6]));
      const grown = await app.request("GET", `/api/tasks/${id}/files/${encodeURIComponent("Jane Doe - Resume.docx")}`);
      assert.equal(grown.status, 200);
      assert.equal(Number(grown.headers["content-length"]), grown.buffer.length);
    });

    test("a recorded file that has since left the disk is a 404, not a server error", async () => {
      fs.rmSync(`${app.engine.get(id).dir}/shot.png`);
      const res = await app.request("GET", `/api/tasks/${id}/files/shot.png`);
      assert.equal(res.status, 404);
      assert.deepEqual(res.json, { ok: false, error: "no such file" });
    });

    test("cancel answers with the task and the task ends cancelled", async () => {
      const res = await app.request("POST", `/api/tasks/${id}/cancel`);
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      assert.equal(res.json.task.id, id);
      await until(() => app.engine.get(id).state === "cancelled", "the task to stop");
      const after = (await app.request("GET", `/api/tasks/${id}`)).json.task;
      assert.equal(after.state, "cancelled");
      // Cancelling again is harmless.
      assert.equal((await app.request("POST", `/api/tasks/${id}/cancel`)).status, 200);
    });
  });

  test("cancelling shuts the browser gate at once, before the pipeline has stopped", async () => {
    // tailor's pipeline here ignores the cancel, like an agent that takes a while to wind down.
    const id = (await start({ kind: "tailor", job: {} })).json.task.id;
    await until(() => tailor.calls.some(c => c.task.id === id), "the pipeline to start");
    app.internal.setApproved(id, true);
    const res = await app.request("POST", `/api/tasks/${id}/cancel`);
    assert.equal(res.status, 200);
    assert.equal(app.engine.get(id).state, "running", "still winding down");
    assert.equal(app.internal.isApproved(id), false, "but nothing more can be submitted");
    tailor.calls.find(c => c.task.id === id).gate.resolve({});
    await until(() => app.engine.get(id).state !== "running", "the task to end");
  });

  test("a paired phone can follow tasks; an unpaired device cannot start one", async () => {
    const list = await app.request("GET", "/api/tasks", { headers: { "x-who": "paired" } });
    assert.equal(list.status, 200);
    const before = app.engine.list().length;
    const res = await start({ kind: "tailor", job: {} }, { "x-who": "stranger" });
    assert.equal(res.status, 401);
    assert.equal(app.engine.list().length, before);
  });
});

// "Run now" pressed twice, or on the computer and the phone at once, is one
// search: the second press is answered with the search already under way.
describe("POST /api/tasks for a search while one is already under way", () => {
  let app;
  const search = held();
  const tailor = held();
  // The search may ask the user something; this one does when told to.
  const asking = { on: false };
  const searchFn = async (task, ctx) => {
    if (asking.on) return task.wait("question", { question: "Carry on?" });
    return search.fn(task, ctx);
  };

  before(async () => { app = await boot({ pipelines: { search: searchFn, tailor: tailor.fn } }); });
  after(() => app.close());

  const start = (body, headers) => app.request("POST", "/api/tasks", { json: body, headers });
  const searches = () => app.engine.list().filter(t => t.kind === "search");

  test("the first one starts as usual (202)", async () => {
    const res = await start({ kind: "search", job: {} });
    assert.equal(res.status, 202);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.already, undefined);
    assert.equal(res.json.task.kind, "search");
    await until(() => search.calls.length === 1, "the search to start");
  });

  test("a second one while it runs is answered 200 with that search, marked already, and nothing new starts", async () => {
    const running = searches()[0];
    for (const headers of [undefined, { "x-who": "paired" }]) {
      const res = await start({ kind: "search", job: {} }, headers);
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      assert.equal(res.json.already, true);
      assert.equal(res.json.task.id, running.id);
      assert.equal(res.json.task.state, "running");
      assert.ok(Array.isArray(res.json.task.progress), "the full task, so the app can show its progress at once");
    }
    assert.equal(searches().length, 1, "no second search, not even a queued one");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(search.calls.length, 1);
  });

  test("other kinds are not affected: a tailor starts beside the search, and two tailors are two tasks", async () => {
    const a = await start({ kind: "tailor", job: {} });
    const b = await start({ kind: "tailor", job: {} });
    assert.equal(a.status, 202);
    assert.equal(b.status, 202);
    assert.notEqual(a.json.task.id, b.json.task.id);
    assert.equal(a.json.already, undefined);
    for (const call of tailor.calls) call.gate.resolve({});
  });

  test("with a search running and another queued behind it (the scheduler's), the running one is the answer", async () => {
    const running = searches()[0];
    const queued = app.engine.start("search", { job: {}, options: { trigger: "schedule" } }, searchFn);
    assert.equal(queued.state, "queued");
    const res = await start({ kind: "search", job: {} });
    assert.equal(res.status, 200);
    assert.equal(res.json.task.id, running.id);
    assert.equal(searches().length, 2);

    // Once the running one ends, the queued one runs, and it is the answer.
    search.calls[0].gate.resolve({ ok: true, message: "done" });
    await until(() => app.engine.get(running.id).state === "done" && app.engine.get(queued.id).state === "running", "the queue to move on");
    const next = await start({ kind: "search", job: {} });
    assert.equal(next.status, 200);
    assert.equal(next.json.already, true);
    assert.equal(next.json.task.id, queued.id);
    search.calls.find(c => c.task.id === queued.id).gate.resolve({ ok: true, message: "done" });
    await until(() => app.engine.get(queued.id).state === "done", "the second search to end");
  });

  test("a search waiting on the user counts as under way too", async () => {
    asking.on = true;
    const first = await start({ kind: "search", job: {} });
    assert.equal(first.status, 202, "nothing was under way, so this one starts");
    const id = first.json.task.id;
    await until(() => app.engine.get(id).state === "waiting", "the search to ask");
    const again = await start({ kind: "search", job: {} });
    assert.equal(again.status, 200);
    assert.equal(again.json.already, true);
    assert.equal(again.json.task.id, id);
    assert.equal(again.json.task.state, "waiting");
    asking.on = false;
    app.engine.get(id).cancel();
    await until(() => app.engine.get(id).state === "cancelled", "the search to stop");
  });

  test("once every search has ended, Run now starts a new one", async () => {
    assert.ok(searches().every(t => ["done", "failed", "cancelled"].includes(t.state)));
    const before = searches().length;
    const res = await start({ kind: "search", job: {} });
    assert.equal(res.status, 202);
    assert.equal(res.json.already, undefined);
    assert.equal(searches().length, before + 1);
    search.last().gate.resolve({ ok: true, message: "done" });
    await until(() => app.engine.get(res.json.task.id).state === "done", "the search to end");
  });

  // Run now pressed right after Cancel means "a new run". The cancelled one
  // can take a moment to stop (here it never notices the cancel until it is
  // let go), and it must not be handed back as the search to follow.
  test("a search the user cancelled, still winding down, is not the answer: a new one is queued behind it", async () => {
    const first = await start({ kind: "search", job: {} });
    assert.equal(first.status, 202);
    const old = first.json.task.id;
    await until(() => search.calls.some(c => c.task.id === old), "the search to start");
    const cancel = await app.request("POST", `/api/tasks/${old}/cancel`);
    assert.equal(cancel.status, 200);
    assert.equal(app.engine.get(old).state, "running", "still winding down");

    const again = await start({ kind: "search", job: {} });
    assert.equal(again.status, 202);
    assert.equal(again.json.already, undefined);
    assert.notEqual(again.json.task.id, old);
    assert.equal(again.json.task.state, "queued", "it starts once the cancelled one has stopped");
    // A third press follows the new run, not the cancelled one.
    const third = await start({ kind: "search", job: {} });
    assert.equal(third.status, 200);
    assert.equal(third.json.already, true);
    assert.equal(third.json.task.id, again.json.task.id);

    search.calls.find(c => c.task.id === old).gate.resolve({ ok: true, message: "done" });
    await until(() => search.calls.some(c => c.task.id === again.json.task.id), "the new search to start");
    search.calls.find(c => c.task.id === again.json.task.id).gate.resolve({ ok: true, message: "done" });
    await until(() => app.engine.get(again.json.task.id).state === "done", "the new search to end");
  });

  test("an unpaired device is still refused, not told about the search", async () => {
    const res = await start({ kind: "search", job: {} }, { "x-who": "stranger" });
    assert.equal(res.status, 401);
    assert.equal(res.json.task, undefined);
  });
});

// Tailor, Apply and Add role are per job. The computer and the phone can both
// press the same button within a second; the second press gets the first
// task back, as a search does, instead of a second run on the same role.
describe("POST /api/tasks for tailor, apply or addrole on a job that already has one under way", () => {
  let app;
  const tailor = held();
  const apply = held();
  const addrole = held();
  // Add role may ask the user something; this one does when told to.
  const asking = { on: false };
  const addroleFn = async (task, ctx) => {
    if (asking.on) return task.wait("skills", { question: "Which of these do you have?", choices: ["a"] });
    return addrole.fn(task, ctx);
  };

  before(async () => { app = await boot({ pipelines: { tailor: tailor.fn, apply: apply.fn, addrole: addroleFn } }); });
  after(async () => {
    for (const t of app.engine.list()) t.cancel();
    for (const h of [tailor, apply, addrole]) for (const call of h.calls) call.gate.resolve({});
    await app.close();
  });

  const start = (body, headers) => app.request("POST", "/api/tasks", { json: body, headers });
  const ofKind = kind => app.engine.list().filter(t => t.kind === kind);
  const release = (h, id) => h.calls.find(c => c.task.id === id)?.gate.resolve({ ok: true });

  for (const [kind, h] of [["tailor", tailor], ["apply", apply]]) {
    test(`${kind}: a second press for the same job is answered 200 with the first task, marked already, and nothing new starts`, async () => {
      const job = { id: `${kind}-j1`, company: "Acme", role: "Engineer", link: "https://example.test/j1" };
      const first = await start({ kind, job });
      assert.equal(first.status, 202);
      assert.equal(first.json.already, undefined);
      const id = first.json.task.id;
      await until(() => h.calls.some(c => c.task.id === id), `the ${kind} to start`);
      const before = ofKind(kind).length;

      for (const headers of [undefined, { "x-who": "paired" }]) {
        const again = await start({ kind, job: { ...job, company: "Acme Inc" } }, headers);
        assert.equal(again.status, 200);
        assert.equal(again.json.ok, true);
        assert.equal(again.json.already, true);
        assert.equal(again.json.task.id, id);
        assert.ok(Array.isArray(again.json.task.progress), "the full task, as a start answers");
      }
      assert.equal(ofKind(kind).length, before, "no second task, not even a queued one");
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(h.calls.filter(c => c.task.job.id === job.id).length, 1);

      release(h, id);
      await until(() => app.engine.get(id).state === "done", `the ${kind} to end`);
      // Once it has ended, the button starts a new one.
      const next = await start({ kind, job });
      assert.equal(next.status, 202);
      assert.notEqual(next.json.task.id, id);
      await until(() => h.calls.some(c => c.task.id === next.json.task.id), `the new ${kind} to start`);
      release(h, next.json.task.id);
      await until(() => app.engine.get(next.json.task.id).state === "done", `the new ${kind} to end`);
    });
  }

  test("addrole: a second press for the same job is the first task", async () => {
    const job = { id: "add-j1", link: "https://example.test/add" };
    const first = await start({ kind: "addrole", job, url: job.link });
    assert.equal(first.status, 202);
    const again = await start({ kind: "addrole", job, url: job.link });
    assert.equal(again.status, 200);
    assert.equal(again.json.already, true);
    assert.equal(again.json.task.id, first.json.task.id);
    assert.equal(ofKind("addrole").filter(t => t.job.id === job.id).length, 1);
    await until(() => addrole.calls.some(c => c.task.id === first.json.task.id), "the addrole to start");
    release(addrole, first.json.task.id);
    await until(() => app.engine.get(first.json.task.id).state === "done", "the addrole to end");
  });

  test("two presses at the same moment (computer and phone) start one task between them", async () => {
    const job = { id: "same-moment", company: "Acme", role: "Engineer" };
    const answers = await Promise.all([start({ kind: "tailor", job }), start({ kind: "tailor", job }), start({ kind: "tailor", job })]);
    const started = answers.filter(r => r.status === 202);
    const joined = answers.filter(r => r.status === 200);
    assert.equal(started.length, 1, answers.map(r => r.status).join(","));
    assert.equal(joined.length, 2);
    for (const r of joined) {
      assert.equal(r.json.already, true);
      assert.equal(r.json.task.id, started[0].json.task.id);
    }
    assert.equal(ofKind("tailor").filter(t => t.job.id === job.id).length, 1);
    const id = started[0].json.task.id;
    await until(() => tailor.calls.some(c => c.task.id === id), "the tailor to start");
    release(tailor, id);
    await until(() => app.engine.get(id).state === "done", "the tailor to end");
  });

  test("another job, or the other kind on the same job, starts its own task", async () => {
    const a = await start({ kind: "tailor", job: { id: "pair-1" } });
    const b = await start({ kind: "tailor", job: { id: "pair-2" } });
    const c = await start({ kind: "apply", job: { id: "pair-1" } });
    for (const r of [a, b, c]) {
      assert.equal(r.status, 202);
      assert.equal(r.json.already, undefined);
    }
    assert.equal(new Set([a, b, c].map(r => r.json.task.id)).size, 3);
    for (const r of [a, b]) await until(() => tailor.calls.some(x => x.task.id === r.json.task.id), "the tailors to start");
    for (const r of [a, b]) release(tailor, r.json.task.id);
    await until(() => apply.calls.some(x => x.task.id === c.json.task.id), "the apply to start");
    release(apply, c.json.task.id);
    for (const r of [a, b, c]) await until(() => app.engine.get(r.json.task.id).state === "done", "the tasks to end");
  });

  test("a task with no job id is never matched: two are two tasks", async () => {
    const a = await start({ kind: "tailor", job: {} });
    const b = await start({ kind: "tailor", job: { company: "Acme" } });
    assert.equal(a.status, 202);
    assert.equal(b.status, 202);
    assert.notEqual(a.json.task.id, b.json.task.id);
    for (const r of [a, b]) await until(() => tailor.calls.some(x => x.task.id === r.json.task.id), "the tailors to start");
    for (const r of [a, b]) release(tailor, r.json.task.id);
    for (const r of [a, b]) await until(() => app.engine.get(r.json.task.id).state === "done", "the tailors to end");
  });

  test("one queued behind the limit counts as under way; a running one is preferred to it", async () => {
    // apply runs one at a time: the first holds the slot, the second queues.
    const holder = await start({ kind: "apply", job: { id: "slot-holder" } });
    await until(() => apply.calls.some(c => c.task.id === holder.json.task.id), "the first apply to start");
    const queued = await start({ kind: "apply", job: { id: "in-queue" } });
    assert.equal(queued.status, 202);
    assert.equal(queued.json.task.state, "queued");
    const again = await start({ kind: "apply", job: { id: "in-queue" } });
    assert.equal(again.status, 200);
    assert.equal(again.json.already, true);
    assert.equal(again.json.task.id, queued.json.task.id);
    assert.equal(again.json.task.state, "queued");

    release(apply, holder.json.task.id);
    await until(() => apply.calls.some(c => c.task.id === queued.json.task.id), "the queued apply to start");
    release(apply, queued.json.task.id);
    await until(() => app.engine.get(queued.json.task.id).state === "done", "the second apply to end");
  });

  test("one waiting on the user counts as under way", async () => {
    asking.on = true;
    const job = { id: "asks", link: "https://example.test/asks" };
    const first = await start({ kind: "addrole", job, url: job.link });
    const id = first.json.task.id;
    await until(() => app.engine.get(id).state === "waiting", "the addrole to ask");
    const again = await start({ kind: "addrole", job, url: job.link });
    assert.equal(again.status, 200);
    assert.equal(again.json.task.id, id);
    assert.equal(again.json.task.state, "waiting");
    asking.on = false;
    app.engine.get(id).cancel();
    await until(() => app.engine.get(id).state === "cancelled", "the addrole to stop");
  });

  test("one the user cancelled, still winding down, is not the answer: a new one starts", async () => {
    const job = { id: "cancelled-one" };
    const first = await start({ kind: "tailor", job });
    const old = first.json.task.id;
    await until(() => tailor.calls.some(c => c.task.id === old), "the tailor to start");
    assert.equal((await app.request("POST", `/api/tasks/${old}/cancel`)).status, 200);
    assert.equal(app.engine.get(old).state, "running", "still winding down");
    // The app sees that too (its own check before starting a step), in the
    // list and in the task itself.
    const listed = (await app.request("GET", "/api/tasks")).json.tasks.find(t => t.id === old);
    assert.equal(listed.state, "running");
    assert.equal(listed.cancelRequested, true);
    assert.equal((await app.request("GET", `/api/tasks/${old}`)).json.task.cancelRequested, true);
    const again = await start({ kind: "tailor", job });
    assert.equal(again.status, 202);
    assert.equal(again.json.already, undefined);
    assert.notEqual(again.json.task.id, old);
    assert.equal("cancelRequested" in again.json.task, false, "a task nobody stopped carries no such flag");
    // A third press follows the new one.
    const third = await start({ kind: "tailor", job });
    assert.equal(third.status, 200);
    assert.equal(third.json.task.id, again.json.task.id);
    release(tailor, old);
    await until(() => !["queued", "running", "waiting"].includes(app.engine.get(old).state), "the old tailor to stop");
    assert.equal("cancelRequested" in (await app.request("GET", `/api/tasks/${old}`)).json.task, false, "once it has stopped, its state says so");
    await until(() => tailor.calls.some(c => c.task.id === again.json.task.id), "the new tailor to start");
    release(tailor, again.json.task.id);
    await until(() => app.engine.get(again.json.task.id).state === "done", "the new tailor to end");
  });

  test("an unpaired device is still refused, not told about the task", async () => {
    const job = { id: "private" };
    const first = await start({ kind: "tailor", job });
    assert.equal(first.status, 202);
    const res = await start({ kind: "tailor", job }, { "x-who": "stranger" });
    assert.equal(res.status, 401);
    assert.equal(res.json.task, undefined);
    await until(() => tailor.calls.some(c => c.task.id === first.json.task.id), "the tailor to start");
    release(tailor, first.json.task.id);
    await until(() => app.engine.get(first.json.task.id).state === "done", "the tailor to end");
  });
});

// The review before an application is submitted is the one answer that opens
// the browser gate. An approval must name the review it approves (its
// `since`): one that names none could have been meant for any form, so it is
// refused and the task keeps waiting.
describe("POST /api/tasks/:id/input for the review before submitting", () => {
  let app;
  const apply = async task => ({ answer: await task.wait("review-application", { fields: [{ label: "Salary", value: "$85,000" }] }) });
  before(async () => { app = await boot({ pipelines: { apply } }); });
  after(async () => {
    for (const t of app.engine.list()) t.cancel();
    await app.close();
  });

  test("an answer that names no review is a 409 and the task keeps waiting; one that names it goes through", async () => {
    const id = (await app.request("POST", "/api/tasks", { json: { kind: "apply", job: { id: "rev-1" } } })).json.task.id;
    await until(() => app.engine.get(id).state === "waiting", "the apply to ask for review");
    const since = app.engine.get(id).waiting.since;
    for (const body of [{ type: "review-application", decision: "approve" }, { type: "review-application", decision: "approve", since: "" },
      { decision: "approve" }, { type: "review-application", decision: "approve", since: 5 }]) {
      const res = await app.request("POST", `/api/tasks/${id}/input`, { json: body });
      assert.equal(res.status, 409, JSON.stringify(body));
      assert.equal(res.json.ok, false);
      assert.match(res.json.error, /doesn't say which review/);
      assert.equal(res.json.task.state, "waiting");
      assert.equal(app.engine.get(id).state, "waiting", "nothing was approved");
    }
    const ok = await app.request("POST", `/api/tasks/${id}/input`, { json: { type: "review-application", decision: "approve", since } });
    assert.equal(ok.status, 200);
    await until(() => app.engine.get(id).state === "done", "the apply to finish");
    assert.equal(app.engine.get(id).result.answer.decision, "approve");
  });
});
