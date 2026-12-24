// The "task" event: what the SSE hub forwards to every open app.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { setup, settle, until, blocker } from "./helpers.mjs";

const of = (events, task) => events.filter(e => e.id === task.id);
const statesOf = (events, task) => of(events, task).map(e => e.state);

describe("the task event", () => {
  test("starting a task announces it once, in the state it is in", () => {
    const s = setup();
    try {
      const b = blocker();
      const first = s.engine.start("apply", { job: { id: "a" } }, b.fn);
      assert.deepEqual(statesOf(s.events, first), ["running"]);
      assert.deepEqual(s.events[0], first.toJSON(false));
      const second = s.engine.start("apply", { job: { id: "b" } }, b.fn);
      assert.deepEqual(statesOf(s.events, second), ["queued"]);
    } finally { s.close(); }
  });

  test("the payload is the summary: no options, no progress, no result, only the question's type", async () => {
    const s = setup();
    try {
      const task = s.engine.start("tailor", { options: { mode: "cv" } }, async t => {
        await t.wait("questions", { questions: [{ id: "q1", text: "long text" }] });
        return { big: "result" };
      });
      await until(() => task.state === "waiting", "the task to ask");
      const event = s.events.at(-1);
      assert.deepEqual(event.waiting, { type: "questions", since: task.waiting.since });
      for (const key of ["options", "progress", "result"]) assert.equal(key in event, false, key);
      task.provide({});
      await until(() => task.state === "done", "the task to finish");
      assert.equal("result" in s.events.at(-1), false);
    } finally { s.close(); }
  });

  test("every state change is announced, in order", async () => {
    const s = setup();
    try {
      const b = blocker();
      const first = s.engine.start("apply", {}, async t => { await t.wait("review", {}); return {}; });
      const second = s.engine.start("apply", {}, b.fn);
      await until(() => first.state === "waiting", "the first to ask");
      first.provide({});
      await until(() => second.state === "running", "the second to start");
      b.fail(new Error("nope"));
      await until(() => second.state === "failed", "the second to fail");
      assert.deepEqual(statesOf(s.events, first), ["running", "waiting", "running", "done"]);
      assert.deepEqual(statesOf(s.events, second), ["queued", "running", "failed"]);
      assert.equal(s.events.at(-1).error, "nope");
    } finally { s.close(); }
  });

  test("cancelling a queued task is announced at once", async () => {
    const s = setup();
    try {
      const b = blocker();
      s.engine.start("apply", {}, b.fn);
      const queued = s.engine.start("apply", {}, b.fn);
      queued.cancel();
      assert.deepEqual(statesOf(s.events, queued), ["queued", "cancelled"]);
      await settle();
      assert.deepEqual(statesOf(s.events, queued), ["queued", "cancelled"]);
    } finally { s.close(); }
  });

  test("a cancelled running task is announced when it has actually stopped", async () => {
    const s = setup();
    try {
      const task = s.engine.start("apply", {}, t => t.wait("review", {}));
      await until(() => task.state === "waiting", "the task to ask");
      task.cancel();
      await until(() => task.state === "cancelled", "the task to stop");
      assert.deepEqual(statesOf(s.events, task), ["running", "waiting", "cancelled"]);
    } finally { s.close(); }
  });
});

describe("throttling", () => {
  // The apply agent logs every tool call. Without a limit each line would be
  // one SSE frame to every open tab and phone.
  test("a chatty pipeline produces at most one event per 200 ms", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    try {
      const task = s.engine.start("search", {}, blocker().fn);
      assert.equal(of(s.events, task).length, 1);
      for (let i = 0; i < 50; i++) task.log(`line ${i}`);
      assert.equal(of(s.events, task).length, 1, "nothing more inside the window");
      t.mock.timers.tick(199);
      assert.equal(of(s.events, task).length, 1);
      t.mock.timers.tick(1);
      assert.equal(of(s.events, task).length, 2, "one event for all 50 lines");

      // Keep talking: still one per window, never more.
      for (let window = 0; window < 5; window++) {
        for (let i = 0; i < 10; i++) { task.log("more"); t.mock.timers.tick(20); }
      }
      assert.equal(of(s.events, task).length, 2 + 5);

      // And once it goes quiet, nothing further arrives.
      t.mock.timers.tick(200);
      const settled = of(s.events, task).length;
      t.mock.timers.tick(5000);
      assert.equal(of(s.events, task).length, settled);
    } finally { s.close(); }
  });

  test("the event sent after a burst carries the latest values", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    try {
      const task = s.engine.start("tailor", {}, blocker().fn);
      task.setPhase("analysing");
      s.clock.ms += 1000;
      task.setPhase("writing", "writing the resume");
      task.outputFolder = "2026-12-08_acme_engineer";
      task.addFile({ name: "Resume.docx", kind: "resume", data: Buffer.from("x") });
      t.mock.timers.tick(200);
      const last = of(s.events, task).at(-1);
      assert.equal(last.phase, "writing");
      assert.equal(last.updatedAt, "2026-12-08T10:00:01.000Z");
      assert.deepEqual(last.files.map(f => f.name), ["Resume.docx"]);
      assert.deepEqual(last, task.toJSON(false));
    } finally { s.close(); }
  });

  test("after a quiet spell the next change goes out immediately", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    try {
      const task = s.engine.start("search", {}, blocker().fn);
      t.mock.timers.tick(1000);
      assert.equal(of(s.events, task).length, 1);
      task.setPhase("polling");
      assert.equal(of(s.events, task).length, 2);
      assert.equal(s.events.at(-1).phase, "polling");
    } finally { s.close(); }
  });

  // A question for the user must reach the phone now, not after the window —
  // and it must not be dropped because a log line went out a moment earlier.
  test("a state change is always announced at once, even inside the window", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    try {
      const task = s.engine.start("tailor", {}, async tk => {
        for (let i = 0; i < 20; i++) tk.log(`line ${i}`);
        const input = await tk.wait("questions", {});
        for (let i = 0; i < 20; i++) tk.log(`after ${i}`);
        return input;
      });
      await until(() => task.state === "waiting", "the task to ask");
      assert.deepEqual(statesOf(s.events, task), ["running", "waiting"]);
      task.provide({});
      assert.deepEqual(statesOf(s.events, task), ["running", "waiting", "running"]);
      await until(() => task.state === "done", "the task to finish");
      // No timer was ticked: four events for four states, none for the 40 lines.
      assert.deepEqual(statesOf(s.events, task), ["running", "waiting", "running", "done"]);
      t.mock.timers.tick(5000);
      assert.deepEqual(statesOf(s.events, task), ["running", "waiting", "running", "done"], "no stale event trails the final one");
    } finally { s.close(); }
  });

  test("tasks are throttled separately", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    try {
      const b = blocker();
      const a = s.engine.start("tailor", {}, b.fn);
      t.mock.timers.tick(100);
      const other = s.engine.start("tailor", {}, b.fn);
      a.log("a1");
      other.log("o1");
      t.mock.timers.tick(100);                                   // a's window ends, other's has 100 ms left
      assert.equal(of(s.events, a).length, 2);
      assert.equal(of(s.events, other).length, 1);
      t.mock.timers.tick(100);
      assert.equal(of(s.events, other).length, 2);
    } finally { s.close(); }
  });

  test("flush sends an event that was still waiting for its window", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const s = setup();
    try {
      const task = s.engine.start("search", {}, blocker().fn);
      task.setPhase("polling");
      assert.equal(of(s.events, task).length, 1);
      s.engine.flush();
      assert.equal(of(s.events, task).length, 2);
      assert.equal(s.events.at(-1).phase, "polling");
      t.mock.timers.tick(5000);
      assert.equal(of(s.events, task).length, 2, "and it is not sent a second time");
    } finally { s.close(); }
  });
});

describe("listeners", () => {
  test("a listener that throws does not break the pipeline or the other listeners", async () => {
    const s = setup();
    try {
      const seen = [];
      const engine = s.makeEngine();
      engine.on("task", () => { throw new Error("SSE hub exploded"); });
      engine.on("task", e => seen.push(e.state));
      const task = engine.start("cleanup", {}, async t => { t.log("working"); return { ok: true }; });
      await until(() => task.state === "done", "the task to finish");
      assert.deepEqual(task.result, { ok: true });
      assert.deepEqual(seen, ["running", "done"]);
      assert.ok(s.logged.some(l => /listener/.test(l) && /SSE hub exploded/.test(l)));
    } finally { s.close(); }
  });

  test("no listener at all is fine", async () => {
    const s = setup();
    try {
      const engine = s.makeEngine();
      const task = engine.start("cleanup", {}, async () => ({ ok: true }));
      await until(() => task.state === "done", "the task to finish");
    } finally { s.close(); }
  });
});
