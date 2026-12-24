// bridge.js over api.js: same-origin /api paths, an unpaired phone is
// "unavailable" (and told to pair), and no base64 helper is left.
// Run: node --test "apps/web-test/agent-*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

// ---- a fake server behind fetch ----
const calls = [];
let routes = [];
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const fakeFetch = async (url, init = {}) => {
  const method = init.method || "GET";
  calls.push({ url: String(url), method, body: init.body });
  for (const [m, re, fn] of routes) if (m === method && re.test(String(url))) return fn(String(url), init);
  return json(404, { ok: false, error: "There is nothing at that address." });
};
globalThis.fetch = fakeFetch;
const serve = list => { routes = list; calls.length = 0; };

const bridge = await import("../web/js/bridge.js");

test("health and capabilities come from /api/health on the same origin", async () => {
  serve([["GET", /^\/api\/health$/, () => json(200, { ok: true, version: "0.1.0", capabilities: ["tasks", "tailor", "apply"], tasks: { running: 0, waiting: 0 }, trusted: true })]]);
  const h = await bridge.bridgeHealth(true);
  assert.equal(h.version, "0.1.0");
  assert.equal(calls[0].url, "/api/health");
  assert.equal(await bridge.bridgeCan("tailor"), true);
  assert.equal(await bridge.bridgeCan("addrole"), false);
  const av = await bridge.agentAvailability();
  assert.deepEqual([av.ok, av.reason], [true, "ok"]);
});

test("an unpaired phone is unavailable, and the sentence says to pair, not to start anything", async () => {
  serve([["GET", /^\/api\/health$/, () => json(200, { ok: true, needsPairing: true })]]);
  assert.equal(await bridge.bridgeHealth(true), null);
  assert.equal(await bridge.bridgeCan("tasks"), false);
  const av = await bridge.agentAvailability();
  assert.deepEqual([av.ok, av.reason], [false, "unpaired"]);
  const s = bridge.unavailableSentence(av.reason);
  assert.match(s, /isn't paired/);
  assert.match(s, /href="\/pair"/);
  assert.doesNotMatch(s, /npm|bridge|server|start it/i);
});

test("a window on the computer that Job Hound did not let in is 'locked': open Job Hound again, never the pairing link", async () => {
  const LOCKED = "Job Hound on this computer only answers browsers and programs it let in. Open it from the Job Hound app, or run npm run open where it was started.";
  serve([
    ["GET", /^\/api\/health$/, () => json(200, { ok: true, app: "job-hound", api: 2, locked: true })],
    ["GET", /^\/api\/tasks$/, () => json(401, { ok: false, error: LOCKED, locked: true })]
  ]);
  assert.equal(await bridge.bridgeHealth(true), null);
  const av = await bridge.agentAvailability();
  assert.deepEqual([av.ok, av.reason], [false, "locked"]);
  const s = bridge.unavailableSentence("locked");
  assert.equal(s, "This window isn't let in to Job Hound any more. Tap “This window isn't let in” at the top to open it again, or open Job Hound with npm run open, then try again.");
  assert.equal(bridge.unavailableSentence("locked", { queued: true }), s);
  assert.doesNotMatch(s, /href|\/pair|npm start|127\.0\.0\.1|8787|localhost/);
  const err = await bridge.listTasks().catch(e => e);
  assert.equal(err.locked, true);
  assert.equal(bridge.isConnectionError(err), true, "worth trying again once the window is let in, not a failure of the work");
  assert.equal(bridge.isConnectionError({ status: 401, locked: false }), false);
});

test("a computer that can't be reached is 'unreachable', worded for the user", async () => {
  serve([]);
  globalThis.fetch = async () => { throw new TypeError("Failed to fetch"); };
  try {
    assert.equal(await bridge.bridgeHealth(true), null);
    const av = await bridge.agentAvailability();
    assert.equal(av.reason, "unreachable");
    assert.match(bridge.unavailableSentence("unreachable", { queued: true }), /Can't reach Job Hound on your computer\. This waits in the queue/);
  } finally {
    globalThis.fetch = fakeFetch;
  }
});

test("task calls use /api/tasks with JSON bodies and read j.task", async () => {
  const task = { id: "tailor-1-abc123", kind: "tailor", state: "queued", job: { id: "j1" } };
  serve([
    ["POST", /^\/api\/tasks$/, () => json(202, { ok: true, task })],
    ["GET", /^\/api\/tasks\/tailor-1-abc123$/, () => json(200, { ok: true, task: { ...task, state: "running" } })],
    ["POST", /^\/api\/tasks\/tailor-1-abc123\/input$/, () => json(200, { ok: true, task: { ...task, state: "running" } })],
    ["POST", /^\/api\/tasks\/tailor-1-abc123\/cancel$/, () => json(200, { ok: true, task: { ...task, state: "cancelled" } })],
    ["GET", /^\/api\/tasks\/tailor-1-abc123\/files\/Resume%20-%20Acme\.docx$/, () => new Response(new Blob(["docx bytes"]), { status: 200 })],
    ["GET", /^\/api\/tasks$/, () => json(200, { ok: true, tasks: [
      { id: "search-old", kind: "search", state: "done", createdAt: "2026-12-09T01:00:00Z", job: {} },
      { id: "search-now", kind: "search", state: "running", createdAt: "2026-12-09T02:00:00Z", job: {} },
      { id: "apply-x", kind: "apply", state: "waiting", createdAt: "2026-12-09T03:00:00Z", job: { id: "j7" } }
    ] })]
  ]);
  const t = await bridge.createTask({ kind: "tailor", job: { id: "j1" } });
  assert.equal(t.id, task.id);
  assert.equal(calls[0].url, "/api/tasks");
  assert.equal(calls[0].method, "POST");
  assert.deepEqual(JSON.parse(calls[0].body), { kind: "tailor", job: { id: "j1" } });
  assert.equal(bridge.startTask, bridge.createTask);
  assert.equal((await bridge.getTask(task.id)).state, "running");
  await bridge.sendInput(task.id, { type: "question", answer: "Yes", since: "x" });
  assert.deepEqual(JSON.parse(calls.at(-1).body), { type: "question", answer: "Yes", since: "x" });
  assert.equal((await bridge.cancelTask(task.id)).state, "cancelled");
  assert.equal(calls.at(-1).method, "POST");
  const blob = await bridge.fetchTaskFile(task.id, "Resume - Acme.docx");
  assert.equal(await blob.text(), "docx bytes");
  // A task's file is only ever fetched (with this window's page token): an
  // address the browser loaded by itself would go without it.
  assert.equal(bridge.taskFileUrl, undefined);
  assert.equal((await bridge.findActiveTask("search")).id, "search-now");
  assert.equal((await bridge.findActiveTask("apply", "j7")).id, "apply-x");
  assert.equal(await bridge.findActiveTask("apply", "j8"), null);
});

test("findActiveTask prefers the run under way (newest first) over a queued one (oldest first), as the server does", async () => {
  const list = tasks => serve([["GET", /^\/api\/tasks$/, () => json(200, { ok: true, tasks })]]);
  const at = h => `2026-12-09T0${h}:00:00Z`;
  // The scheduler queued a search behind the running one: follow the running one.
  list([
    { id: "s-queued", kind: "search", state: "queued", createdAt: at(3), job: {} },
    { id: "s-running", kind: "search", state: "running", createdAt: at(2), job: {} },
  ]);
  assert.equal((await bridge.findActiveTask("search")).id, "s-running");
  // Waiting on the user counts as under way; the newest of those wins.
  list([
    { id: "s-q", kind: "search", state: "queued", createdAt: at(5), job: {} },
    { id: "s-old-run", kind: "search", state: "running", createdAt: at(1), job: {} },
    { id: "s-waiting", kind: "search", state: "waiting", createdAt: at(4), job: {} },
  ]);
  assert.equal((await bridge.findActiveTask("search")).id, "s-waiting");
  // Only queued ones: the oldest starts first, so that is the one to follow.
  list([
    { id: "s-q2", kind: "search", state: "queued", createdAt: at(4), job: {} },
    { id: "s-q1", kind: "search", state: "queued", createdAt: at(3), job: {} },
    { id: "s-done", kind: "search", state: "done", createdAt: at(5), job: {} },
  ]);
  assert.equal((await bridge.findActiveTask("search")).id, "s-q1");
  // The same rule per job.
  list([
    { id: "a-queued", kind: "apply", state: "queued", createdAt: at(6), job: { id: "j1" } },
    { id: "a-running", kind: "apply", state: "running", createdAt: at(5), job: { id: "j1" } },
    { id: "a-other", kind: "apply", state: "running", createdAt: at(7), job: { id: "j2" } },
  ]);
  assert.equal((await bridge.findActiveTask("apply", "j1")).id, "a-running");
  list([]);
  assert.equal(await bridge.findActiveTask("search"), null);
  // One the user cancelled, still winding down (Job Hound marks it), is never
  // the answer — as Job Hound's own start answers.
  list([
    { id: "a-stopping", kind: "apply", state: "running", cancelRequested: true, createdAt: at(8), job: { id: "j1" } },
    { id: "a-next", kind: "apply", state: "queued", createdAt: at(9), job: { id: "j1" } },
  ]);
  assert.equal((await bridge.findActiveTask("apply", "j1")).id, "a-next");
  list([{ id: "s-stopping", kind: "search", state: "waiting", cancelRequested: true, createdAt: at(8), job: {} }]);
  assert.equal(await bridge.findActiveTask("search"), null);
});

test("a start Job Hound answers with the task already under way (`already`, 200) is that task, not an error; no flag means a new one", async () => {
  const under = { id: "apply-7", kind: "apply", state: "running", job: { id: "j7" } };
  serve([["POST", /^\/api\/tasks$/, () => json(200, { ok: true, task: under, already: true })]]);
  assert.deepEqual(await bridge.startTaskReply({ kind: "apply", job: { id: "j7" } }), { task: under, already: true });
  assert.deepEqual(await bridge.createTask({ kind: "apply", job: { id: "j7" } }), under);
  const fresh = { id: "apply-8", kind: "apply", state: "queued", job: { id: "j7" } };
  serve([["POST", /^\/api\/tasks$/, () => json(202, { ok: true, task: fresh })]]);
  assert.deepEqual(await bridge.startTaskReply({ kind: "apply", job: { id: "j7" } }), { task: fresh, already: false });
  // An answer that names no task is a plain sentence, not "undefined".
  serve([["POST", /^\/api\/tasks$/, () => json(200, { ok: true, already: true })]]);
  await assert.rejects(bridge.createTask({ kind: "apply", job: { id: "j7" } }), /didn't say which task it started/);
});

test("a lost task is recognised by its 404, a restart by the server's sentence", async () => {
  serve([["GET", /^\/api\/tasks\/gone$/, () => json(404, { ok: false, error: "no such task" })]]);
  const err = await bridge.getTask("gone").catch(e => e);
  assert.equal(err.status, 404);
  assert.equal(bridge.isLostTask(err), true);
  assert.equal(bridge.isConnectionError(err), false);
  assert.equal(bridge.wasInterrupted({ state: "failed", error: "Job Hound restarted while this was in progress. Nothing was submitted after that point — start it again from the app." }), true);
  assert.equal(bridge.wasInterrupted({ state: "failed", error: "The posting could not be read." }), false);
});

test("the module carries no base64 helper, no fixed address and no bridge wording for the user", () => {
  assert.equal(bridge.toBase64, undefined);
  assert.equal(bridge.BRIDGE, undefined);
  const src = fs.readFileSync(new URL("../web/js/bridge.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /127\.0\.0\.1|8787|btoa|b64/);
});
