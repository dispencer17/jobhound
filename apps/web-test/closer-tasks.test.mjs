// Agent tasks, from the app's own modules to the REAL server and its real
// pipelines (only the AI model is a script, and the internet a stub):
//   · each kind — search, addrole, tailor, apply, cleanup — started with the
//     exact body the app sends, and accepted
//   · a second start of the same kind for the same role (another window, at
//     the same moment) comes back `already: true`, and that window follows
//     the first task; a window opened later finds the running one and follows it
//   · finishing in every window that follows a task changes the role once
//   · the apply approval: the app sees the waiting review, and its approve and
//     cancel reach the pipeline in the shape it reads
// Each pipeline is the real one, held at its start while a test closes its
// gate (closer-helpers.mjs gatedPipelines), so a race can be set up on purpose.
// Run: node --test "apps/web-test/closer-*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  startServer, openWindow, appWindow, closeWindows, gatedPipelines, appTimers, lastRequest,
  fakeRuntime, stubFetch, until, request
} from "./closer-helpers.mjs";
import { page, postingPage, resumeDocx } from "../server/test/integration/helpers.mjs";
import { ANALYZE_SYSTEM, PLAN_SYSTEM, AUDIT_SYSTEM } from "../server/src/domain/prompts.mjs";
import { FACTS_SCHEMA, FIT_SCHEMA } from "../server/src/domain/search-prompts.mjs";

const LINK = "https://careers.globex.example/jobs/77";
const LINK2 = "https://careers.globex.example/jobs/78";

// The candidate's resume, paragraph ids R0, R1, … in this order. The edit
// below rewrites R6; the honesty check passes it only because its figures
// (25%, five) and its acronym (CIP) are all in these lines already.
const RESUME = [
  ["Alex Q. Sample", true],                                                       // R0
  ["Quality Engineer · Food and Drink", false],                                   // R1
  ["SUMMARY", true],                                                              // R2
  ["Quality engineer with five years of HACCP plans and CIP validation.", false], // R3
  ["EXPERIENCE", true],                                                           // R4
  ["Quality Engineer — Acme Foods", true],                                        // R5
  ["Cut filling-line rejects by 25% across five lines.", false],                 // R6
  ["Ran a 12-run trial on pasteurization time and temperature.", false]           // R7
];
const NEW_LINE = "Cut filling-line rejects by 25% across five lines after CIP changes.";

// ---------- the scripted model ----------
const analysis = {
  fit: { score: 8, verdict: "strong", summary: "HACCP and CIP line up.", strengths: ["Filling lines [R6]"], gaps: [], dealbreakers: [] },
  requirements: [{ text: "HACCP plans", kind: "must", met: "yes", evidence: ["R3"] }],
  questions: [], keywords: ["HACCP"], comment: "A good match."
};
const plan = {
  strategy: "Lead with filling-line results.",
  resume: { edits: [{ op: "rewrite", p: "R6", after: "", like: "", ps: [], section: "", before: "", text: NEW_LINE, why: "names the cleaning work", evidence: ["R6", "R3"] }] },
  cv: { edits: [] },
  cover: { greeting: "", closing: "", paragraphs: [] }
};
const facts = {
  found: true, closed: false, company: "Globex", title: "Quality Engineer", location: "Columbus, OH", remote: false,
  salaryQuote: "", level: "Mid", tech: ["HACCP", "CIP"], summary: "Owns the HACCP plans.", deadline: ""
};
const scripted = extra => call => {
  if (call.system === ANALYZE_SYSTEM) return analysis;
  if (String(call.system).startsWith(PLAN_SYSTEM)) return plan;
  if (call.system === AUDIT_SYSTEM) return { items: [{ ref: "resume#0", ok: true, issue: "", fix: "" }] };
  if (call.schema === FACTS_SCHEMA) return facts;
  if (call.schema === FIT_SCHEMA) return { rolefit: 8, note: "HACCP and CIP match.", flags: [] };
  if (extra) return extra(call);
  throw new Error("not scripted");
};

/**
 * The apply agent, as a script that behaves like one: it reaches this
 * server's internal tool route with the key the pipeline gave its helper,
 * asks for the review, and finishes the way the answer says.
 */
function scriptedApplyAgent(seen) {
  return async args => {
    const env = args.mcpServers.find(s => s.name === "job_hound").env;
    const port = Number(new URL(env.JOB_HOUND_INTERNAL_URL).port);
    const tool = async (name, toolArgs) => {
      const r = await request(port, "POST", `/internal/tasks/${env.JOB_HOUND_TASK_ID}/tool`, {
        headers: { authorization: `Bearer ${env.JOB_HOUND_TASK_TOKEN}` }, json: { name, args: toolArgs }
      });
      return String(r.json?.text ?? `(refused: ${r.status})`);
    };
    const answer = await tool("request_review", {
      summary: "Everything is filled in.", fields: [{ label: "Notice period", value: "Two weeks" }], documents: ["Resume.docx"], notes: ""
    });
    seen.push(answer);
    if (/^APPROVED\./.test(answer)) await tool("finish", { outcome: "submitted", summary: "Sent through the employer's form.", confirmation: "ABC-123" });
    else if (/^CANCEL\./.test(answer)) await tool("finish", { outcome: "cancelled", summary: "You cancelled it before it was sent." });
    return { text: "Done.", costUsd: 0 };
  };
}

const tasksOfKind = async (s, kind) => (await s.get("/api/tasks")).json.tasks.filter(t => t.kind === kind);
const startsOf = win => win.requests.filter(r => r.method === "POST" && r.path === "/api/tasks");

test("search: Run now in a second window joins the running search, a panel opened later follows it, and the end is shown", async t => {
  const gates = gatedPipelines();
  const s = await startServer({ pipelines: gates.pipelines });
  t.after(() => s.cleanup().finally(closeWindows));
  gates.close("search");

  // ---- the first window starts it, with the body the Run now button sends ----
  const A = openWindow("srA");
  const agentA = await A.load("agent.js");
  const first = await agentA.startSearch();
  assert.equal(first.already, false);
  const sent = lastRequest(A, "POST", "/api/tasks");
  assert.deepEqual(sent.body, { kind: "search", job: {} });
  assert.equal(sent.status, 202, "accepted: a new task");
  await until(() => gates.started.some(x => x.id === first.task.id), "the search to start");

  // ---- a panel opened later finds it and follows it ----
  const B = openWindow("srB", { permissive: true });
  const agentB = await B.load("agent.js");
  await agentB.openAgentPanel();
  const runStatus = B.document.getElementById("agRunStatus");
  await until(() => runStatus.textContent === "A search is running — following it.", "the panel to find the running search");

  // ---- Run now there joins it instead of starting another ----
  await B.document.getElementById("agRunNow").fire("click");
  const again = lastRequest(B, "POST", "/api/tasks");
  assert.deepEqual(again.body, { kind: "search", job: {} });
  assert.equal(again.status, 200);
  assert.equal(again.reply.already, true);
  assert.equal(again.reply.task.id, first.task.id);
  assert.equal(runStatus.textContent, "A search was already running — following it.");
  assert.equal((await tasksOfKind(s, "search")).length, 1, "one search on the server");

  // ---- it ends: no target titles, so it says it skipped, and why ----
  gates.open("search");
  const done = await s.taskUntil(first.task.id, x => x.state === "done");
  assert.equal(done.result.skipped, true);
  // The panel looks again when its own timer says so (held here: run it now).
  assert.ok(appTimers.count({ file: "agent.js", window: "srB" }) >= 1, "the panel waits to look again");
  appTimers.run({ file: "agent.js", window: "srB" });
  await until(() => /Search skipped\./.test(runStatus.innerHTML), "the panel to show the end");
  assert.match(runStatus.innerHTML, /no target job titles yet/);
  assert.equal(B.document.getElementById("agRunNow").disabled, false, "Run now can be pressed again");
});

test("tailor and apply: a second window's start joins the first task, finishing twice changes the role once, and the review is approved", async t => {
  const gates = gatedPipelines();
  const reviews = [];
  const runtime = fakeRuntime({ answer: scripted(), agent: scriptedApplyAgent(reviews) });
  const s = await startServer({ runtime, fetch: stubFetch(page(LINK, postingPage())), pipelines: gates.pipelines });
  t.after(() => s.cleanup().finally(closeWindows));
  const A = await appWindow("tlA");
  const B = await appWindow("tlB");
  t.after(() => { A.sync.stopSync(); B.sync.stopSync(); });
  const applyA = await A.win.load("apply.js");
  const applyB = await B.win.load("apply.js");

  await A.api.putDocument("Resume.docx", new Blob([resumeDocx(RESUME)]));
  A.kv.setApplicant({ name: "A. Tester", email: "tester@example.com" });
  const job = A.st.addJob({ company: "Globex", role: "Quality Engineer", loc: "Columbus, OH", link: LINK });
  await A.sync.flush();
  await until(() => B.st.getJob(job.id), "the role to reach the second window");

  // ---- the user asks for tailoring; both windows try to start it at once ----
  gates.close("tailor");
  applyA.startWork(job.id, "tailor", { docs: "tailored", reviewDocs: false, reviewApp: true, cover: false, cv: false });
  await A.sync.flush();
  await until(() => B.kv.getApplication(job.id)?.stage === "queued", "the queued record to reach the second window");

  // B gets as far as sending its start, and is held there…
  const held = B.win.holdNext(r => r.method === "POST" && r.path === "/api/tasks");
  const bPass = applyB.pump();
  await until(() => held.reached, "the second window's start");
  // …while A starts it.
  await applyA.pump();
  const aStart = lastRequest(A.win, "POST", "/api/tasks");
  assert.equal(aStart.status, 202);
  assert.equal(aStart.body.kind, "tailor");
  assert.equal(aStart.body.job.id, job.id);
  assert.equal(aStart.body.job.link, LINK);
  assert.deepEqual(aStart.body.docs, { resume: { path: "Resume.docx", name: "Resume.docx" } }, "documents go by reference");
  assert.deepEqual(aStart.body.want, { resume: true, cv: false, cover: false });
  assert.equal(aStart.body.applicant.email, "tester@example.com");
  assert.equal("profile" in aStart.body, false, "Job Hound reads the saved profile itself");
  const taskId = aStart.reply.task.id;
  assert.equal(A.kv.getApplication(job.id).taskId, taskId);

  held.release();
  await bPass;
  const bStart = lastRequest(B.win, "POST", "/api/tasks");
  assert.equal(bStart.status, 200);
  assert.equal(bStart.reply.already, true);
  assert.equal(bStart.reply.task.id, taskId);
  assert.equal(B.kv.getApplication(job.id).taskId, taskId, "the second window follows the first one's task");
  assert.equal(B.kv.getApplication(job.id).stage, "working");
  assert.equal((await tasksOfKind(s, "tailor")).length, 1, "one tailor task on the server");
  assert.deepEqual(gates.started.filter(x => x.kind === "tailor").map(x => x.id), [taskId]);
  await A.sync.flush();
  await B.sync.flush();

  // ---- it runs (the real tailor pipeline, on the real .docx) ----
  gates.open("tailor");
  const tailored = await s.taskUntil(taskId, x => x.state === "done" || x.state === "failed" || x.state === "waiting");
  assert.equal(tailored.state, "done", tailored.error || JSON.stringify(tailored.waiting));
  assert.equal(tailored.result.outcome, "tailored");

  // ---- both windows finish it: the first writes the result, the second changes nothing ----
  B.win.pauseFeed();
  const bStale = structuredClone(B.kv.getApplication(job.id));
  await applyA.pump();
  const rec = A.kv.getApplication(job.id);
  assert.equal(rec.stage, "tailored");
  assert.equal(rec.doneTaskId, taskId);
  const resumeFile = tailored.files.find(f => f.kind === "resume");
  assert.ok(resumeFile.docPath, "Job Hound saved the tailored resume into documents itself");
  assert.equal(rec.docs.files.find(f => f.kind === "resume").path, resumeFile.docPath, "recorded where it is, by path");
  const uploaded = A.win.requests.filter(r => r.method === "PUT" && r.path.startsWith("/api/documents/")).map(r => decodeURIComponent(r.path.slice("/api/documents/".length)));
  for (const f of tailored.files.filter(f => f.docPath)) assert.ok(!uploaded.includes(f.docPath), `${f.name} is not uploaded again`);
  // Every file the record names can be opened by its path.
  for (const f of rec.docs.files) assert.ok((await A.api.getDocument(f.path)).size > 0, f.path);
  await A.sync.flush();
  const appRow = (await s.get("/api/settings/applications")).json.row;

  const bPutsBefore = B.win.requests.filter(r => r.method === "PUT").length;
  await applyB.finish(bStale, tailored);
  await applyB.finish(bStale, tailored);
  await applyA.finish(rec, tailored);
  assert.equal(B.win.requests.filter(r => r.method === "PUT").length, bPutsBefore, "the second window wrote nothing");
  assert.equal(B.kv.getApplication(job.id).doneTaskId, taskId, "it took the first window's result instead");
  assert.equal(A.kv.kvHasDirty(), false);
  await B.sync.flush();
  assert.equal((await s.get("/api/settings/applications")).json.row.updated_at, appRow.updated_at, "the record changed once");
  B.win.resumeFeed();

  // ---- apply with the tailored documents; the review is approved from the other window ----
  applyA.startWork(job.id, "apply", { docs: "tailored", reviewDocs: false, reviewApp: true, cover: false, cv: false });
  await applyA.pump();
  const applyStart = lastRequest(A.win, "POST", "/api/tasks");
  assert.equal(applyStart.status, 202);
  const ab = applyStart.body;
  assert.equal(ab.kind, "apply");
  assert.deepEqual(ab.docs.resume, { path: resumeFile.docPath, name: resumeFile.name }, "the tailored resume, by path");
  assert.equal(ab.fitChecked, true, "the fit was checked while tailoring");
  assert.equal(ab.folder, rec.docs.folder);
  assert.equal(ab.browser, "chrome");
  assert.equal(ab.reviewApp, true);
  const applyId = applyStart.reply.task.id;

  const waiting = await s.taskUntil(applyId, x => x.state === "waiting" || x.state === "done" || x.state === "failed");
  assert.equal(waiting.state, "waiting", waiting.error);
  assert.equal(waiting.waiting.type, "review-application");
  await applyA.pump();
  const w = A.kv.getApplication(job.id);
  assert.equal(w.stage, "waiting", "the app shows it is waiting on the user");
  assert.equal(w.waiting.type, "review-application");
  assert.equal(w.waiting.summary, "Everything is filled in.");
  assert.deepEqual(w.waiting.fields, [{ label: "Notice period", value: "Two weeks" }]);
  await A.sync.flush();
  await until(() => B.kv.getApplication(job.id)?.stage === "waiting", "the other window to see the review");

  await applyB.respond(job.id, { type: "review-application", decision: "approve" });
  const answer = lastRequest(B.win, "POST", `/api/tasks/${applyId}/input`);
  assert.deepEqual(answer.body, { type: "review-application", decision: "approve", since: waiting.waiting.since });
  assert.equal(answer.status, 200);
  const applied = await s.taskUntil(applyId, x => x.state === "done" || x.state === "failed");
  assert.equal(applied.state, "done", applied.error);
  assert.match(reviews.at(-1), /^APPROVED\./, "the pipeline read the approve");
  assert.equal(applied.result.outcome, "submitted");

  // Both windows finish it before either hears from the other.
  B.win.pauseFeed();
  A.win.pauseFeed();
  await applyA.pump();
  await applyB.pump();
  for (const W of [A, B]) {
    const r = W.kv.getApplication(job.id);
    assert.equal(r.stage, "submitted", W.name);
    assert.equal(r.applied.confirmation, "ABC-123");
    assert.equal(W.st.getJob(job.id).status, "Applied");
  }
  await A.sync.flush();
  await B.sync.flush();
  A.win.resumeFeed();
  B.win.resumeFeed();
  const onServer = (await s.get("/api/jobs")).json.rows.find(r => r.id === job.id).payload;
  const lines = String(onServer.notes || "").split("\n").filter(l => /^Applied /.test(l));
  assert.equal(lines.length, 1, `one "Applied" line: ${JSON.stringify(onServer.notes)}`);
  assert.match(lines[0], /submitted by your agent\.$/);
  assert.equal(onServer.history.filter(h => h.status === "Applied").length, 1);
  await until(() => A.st.getJob(job.id).notes === onServer.notes && B.st.getJob(job.id).notes === onServer.notes, "both windows to agree");
});

test("apply: a review the user cancels reaches the pipeline as a cancel, and Cancel stops a waiting task", async t => {
  const reviews = [];
  const runtime = fakeRuntime({ answer: scripted(), agent: scriptedApplyAgent(reviews) });
  const s = await startServer({ runtime, fetch: stubFetch(page(LINK2, postingPage("Packaging Engineer"))) });
  t.after(() => s.cleanup().finally(closeWindows));
  const A = await appWindow("cxA");
  t.after(() => A.sync.stopSync());
  const applyA = await A.win.load("apply.js");
  await A.api.putDocument("Resume.docx", new Blob([resumeDocx(RESUME)]));
  const job = A.st.addJob({ company: "Globex", role: "Packaging Engineer", link: LINK2 });
  await A.sync.flush();

  const toReview = async () => {
    applyA.startWork(job.id, "apply", { docs: "original", reviewDocs: false, reviewApp: true, cover: false, cv: false });
    await applyA.pump();
    const start = lastRequest(A.win, "POST", "/api/tasks");
    assert.equal(start.status, 202);
    assert.equal(start.body.kind, "apply");
    assert.deepEqual(start.body.docs, { resume: { path: "Resume.docx", name: "Resume.docx" } });
    assert.equal(start.body.fitChecked, false, "nothing tailored: Job Hound checks the fit first");
    const id = start.reply.task.id;
    const x = await s.taskUntil(id, y => y.state === "waiting" || y.state === "done" || y.state === "failed");
    assert.equal(x.state, "waiting", x.error);
    await applyA.pump();
    assert.equal(A.kv.getApplication(job.id).stage, "waiting");
    return x;
  };

  // ---- "Cancel" in the review: the agent is told CANCEL, and finishes so ----
  const first = await toReview();
  await applyA.respond(job.id, { type: "review-application", decision: "cancel" });
  assert.deepEqual(lastRequest(A.win, "POST", `/api/tasks/${first.id}/input`).body, { type: "review-application", decision: "cancel", since: first.waiting.since });
  const ended = await s.taskUntil(first.id, y => y.state === "done" || y.state === "failed");
  assert.equal(ended.state, "done", ended.error);
  assert.match(reviews.at(-1), /^CANCEL\./);
  assert.equal(ended.result.outcome, "cancelled");
  await applyA.pump();
  assert.equal(A.kv.getApplication(job.id).stage, "cancelled");
  assert.notEqual(A.st.getJob(job.id).status, "Applied");

  // ---- the role's Cancel while it waits: the task is stopped on the server ----
  const second = await toReview();
  assert.equal(await applyA.cancelWork(job.id), true, "the stop reached Job Hound");
  const cancel = lastRequest(A.win, "POST", `/api/tasks/${second.id}/cancel`);
  assert.equal(cancel.status, 200);
  const stopped = await s.taskUntil(second.id, y => !["queued", "running", "waiting"].includes(y.state));
  assert.equal(stopped.state, "cancelled");
  const r = A.kv.getApplication(job.id);
  assert.equal(r.stage, "cancelled");
  assert.equal(r.cancelTaskId, "");
  await until(() => reviews.length === 2, "the agent's review call to return");
  assert.doesNotMatch(reviews[1], /^APPROVED/, "nothing was approved for the stopped task");
  assert.notEqual(A.st.getJob(job.id).status, "Applied");
});

test("addrole: two windows start the same lookup at once, one task runs, and the role is filled in once", async t => {
  const gates = gatedPipelines();
  const runtime = fakeRuntime({ answer: scripted() });
  const s = await startServer({ runtime, fetch: stubFetch(page(LINK, postingPage())), pipelines: gates.pipelines });
  t.after(() => s.cleanup().finally(closeWindows));
  await s.put("/api/settings/profile", { payload: { target_titles: ["Quality Engineer"] } });
  const A = await appWindow("arA");
  const B = await appWindow("arB");
  t.after(() => { A.sync.stopSync(); B.sync.stopSync(); });
  const addA = await A.win.load("addrole.js");
  const addB = await B.win.load("addrole.js");

  // What the Add button does with a pasted link (addrole.js add()).
  const job = A.st.addJob({ company: addA.companyFromUrl(LINK), role: "—", loc: "—", salary: "TBD", link: LINK, status: "Saved", fit: addA.PENDING_FIT });
  A.kv.putLookup(job.id, { url: LINK, stage: "queued", userFields: [], error: "" });
  await A.sync.flush();
  await until(() => B.kv.getLookup(job.id)?.stage === "queued" && B.st.getJob(job.id), "the lookup to reach the second window");

  gates.close("addrole");
  const held = B.win.holdNext(r => r.method === "POST" && r.path === "/api/tasks");
  const bPass = addB.pump();
  await until(() => held.reached, "the second window's start");
  await addA.pump();
  const aStart = lastRequest(A.win, "POST", "/api/tasks");
  assert.equal(aStart.status, 202);
  assert.deepEqual(aStart.body, { kind: "addrole", job: { id: job.id, link: LINK }, url: LINK });
  const taskId = aStart.reply.task.id;
  held.release();
  await bPass;
  const bStart = lastRequest(B.win, "POST", "/api/tasks");
  assert.equal(bStart.status, 200);
  assert.equal(bStart.reply.already, true);
  assert.equal(bStart.reply.task.id, taskId);
  assert.equal(B.kv.getLookup(job.id).taskId, taskId, "the second window follows the first one's lookup");
  assert.equal((await tasksOfKind(s, "addrole")).length, 1);

  gates.open("addrole");
  const done = await s.taskUntil(taskId, x => x.state === "done" || x.state === "failed");
  assert.equal(done.state, "done", done.error);

  B.win.pauseFeed();
  await addA.pump();
  const filled = A.st.getJob(job.id);
  assert.equal(filled.company, "Globex");
  assert.equal(filled.role, "Quality Engineer");
  assert.equal(filled.scores.rolefit, 8);
  assert.notEqual(filled.fit, addA.PENDING_FIT);
  assert.equal(A.kv.getLookup(job.id).stage, "done");
  const stamp = filled.updated_at;
  addA.finish(A.kv.getLookup(job.id), done);          // finishing again: nothing changes
  assert.equal(A.st.getJob(job.id).updated_at, stamp);
  await A.sync.flush();

  // The second window, not yet told, follows the same task to its end: it
  // takes Job Hound's copy first and leaves the role alone.
  const bJobsBefore = startsOf(B.win).length + B.win.requests.filter(r => r.path === "/api/jobs" && r.method === "POST").length;
  await addB.pump();
  assert.equal(B.win.requests.filter(r => r.path === "/api/jobs" && r.method === "POST").length + startsOf(B.win).length, bJobsBefore, "the second window wrote no role and started nothing");
  assert.equal(B.st.getDirty().jobs[job.id], undefined);
  B.win.resumeFeed();
  await until(() => B.st.getJob(job.id).role === "Quality Engineer", "the filled-in role to reach the second window");
  assert.equal((await s.get("/api/jobs")).json.rows.find(r => r.id === job.id).updated_at, stamp, "the role changed once");
});

test("cleanup: the dialog asks the agent with the roles it judged, and shows its answer", async t => {
  let staleId = "";
  const runtime = fakeRuntime({
    answer: scripted(call => {
      if (/prune the roles/.test(call.system)) return { summary: "One role looks stale.", suggestions: [{ id: staleId, action: "archive", reason: "never opened in a month", confidence: 0.9 }] };
      throw new Error("not scripted");
    })
  });
  const s = await startServer({ runtime });
  t.after(() => s.cleanup().finally(closeWindows));
  const A = openWindow("clA", { permissive: true });
  const st = await A.load("state.js");
  st.loadState();
  const kept = st.addJob({ company: "Acme Foods", role: "Quality Engineer", link: "https://jobs.example.com/acme/1" });
  const stale = st.addJob({ company: "Initech", role: "Process Engineer", link: "https://jobs.example.com/initech/2" });
  staleId = stale.id;
  const cleanup = await A.load("cleanup.js");

  await cleanup.openCleanup();
  await until(() => startsOf(A).length === 1 && startsOf(A)[0].status, "the dialog to ask the agent");
  const start = startsOf(A)[0];
  assert.equal(start.status, 202);
  assert.equal(start.body.kind, "cleanup");
  assert.deepEqual(start.body.job, {});
  assert.deepEqual(start.body.roles.map(r => r.id).sort(), [kept.id, stale.id].sort());
  assert.ok(start.body.roles.every(r => r.heuristic && typeof r.heuristic.action === "string"), "with the rule-based verdict for each");
  assert.equal("profile" in start.body, false, "Job Hound reads the saved profile itself");
  await s.taskUntil(start.reply.task.id, x => x.state === "done");

  // The dialog looks again after its own 2-second wait (held here: run it now).
  await until(() => appTimers.count({ file: "cleanup.js", window: "clA" }) >= 1, "the dialog to wait");
  appTimers.run({ file: "cleanup.js", window: "clA" });
  const agentNote = A.document.getElementById("clAgent");
  await until(() => /Your agent reviewed these/.test(agentNote.innerHTML), "the agent's answer to be shown");
  const list = A.document.getElementById("clList").innerHTML;
  assert.match(list, /🤖 never opened in a month/);
  assert.match(list, /One role looks stale\./);
});
