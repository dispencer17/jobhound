// apply.js — agent work on a role, against a fake Job Hound behind fetch.
//   · tasks name stored documents ({ path, name }); no base64 anywhere
//   · results Job Hound already saved (docPath) are recorded, not uploaded again;
//     a copy that can't be saved (409) is reported, and the tailoring still counts
//   · any window follows any task (no device gate), and finishing is the same
//     however many windows do it — proved with two separate module graphs
//   · a task Job Hound no longer has (404, or "restarted") leaves a record the
//     user can retry from, with a plain sentence
// Run: node --test "apps/web-test/agent-*.test.mjs"
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// ---------- browser stand-ins ----------
class MemStorage {
  constructor(from) { this.m = new Map(from ? from.m : []); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
  clear() { this.m.clear(); }
  key(i) { return [...this.m.keys()][i] ?? null; }
  get length() { return this.m.size; }
}
const mainStorage = new MemStorage();
globalThis.localStorage = mainStorage;
globalThis.document = { getElementById: () => null, addEventListener: () => {}, hidden: false, querySelectorAll: () => [] };
// The loops schedule themselves with setTimeout; the tests drive pump() by hand.
mock.timers.enable({ apis: ["setTimeout"] });

// ---------- a fake Job Hound ----------
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const IN_USE = "That document is open in another program or is read-only, so it could not be saved. Close it there and try again.";
const RESTARTED = "Job Hound restarted while this was in progress. Nothing was submitted after that point — start it again from the app.";
const server = {
  reachable: true, paired: true, docsStatus: 0,
  docs: new Map(),          // path → text
  locked: new Set(),        // paths that answer 409
  tasks: new Map(),         // id → full task JSON
  files: new Map(),         // `${taskId}/${name}` → text
  settings: new Map(),      // key → { key, payload, updated_at }: what the windows' sync has saved
  posted: [], puts: [], inputs: [], cancels: [], log: [], n: 0,
  reset() {
    Object.assign(this, { reachable: true, paired: true, docsStatus: 0, posted: [], puts: [], inputs: [], cancels: [], log: [], n: 0, onPost: null,
      sendsAlready: false, beforePost: null, cancelDown: false, slowCancel: false });
    this.docs.clear(); this.locked.clear(); this.tasks.clear(); this.files.clear(); this.settings.clear();
  }
};
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  const method = init.method || "GET";
  server.log.push(`${method} ${url}`);
  if (!server.reachable) throw new TypeError("Failed to fetch");
  const u = new URL(url, "http://localhost");
  const p = u.pathname;
  if (p === "/api/health") {
    return json(200, server.paired
      ? { ok: true, version: "0.1.0", capabilities: ["data", "documents", "tasks", "tailor", "apply", "addrole", "cleanup", "search"], tasks: { running: 0, waiting: 0 }, models: null, trusted: true }
      : { ok: true, needsPairing: true });
  }
  if (!server.paired) return json(401, { ok: false, error: "This device is not paired with Job Hound yet.", needsPairing: true });
  const sm = /^\/api\/settings\/([\w-]+)$/.exec(p);
  if (sm && method === "GET") return json(200, { ok: true, row: server.settings.get(sm[1]) || null });
  if (p === "/api/documents" && method === "GET") {
    if (server.docsStatus) return json(server.docsStatus, { ok: false, error: "Job Hound is closing on the computer it runs on." });
    const files = [...server.docs.keys()].filter(k => !k.includes("/")).reverse()
      .map(name => ({ name, path: name, size: server.docs.get(name).length, updated_at: "2026-12-01T00:00:00Z", isDir: false }));
    return json(200, { ok: true, files });
  }
  if (p.startsWith("/api/documents/")) {
    const path = p.slice("/api/documents/".length).split("/").map(decodeURIComponent).join("/");
    if (method === "PUT") {
      server.puts.push(path);
      if (server.locked.has(path)) return json(409, { ok: false, error: IN_USE });
      server.docs.set(path, await new Response(init.body).text());
      return json(200, { ok: true, path, size: server.docs.get(path).length });
    }
    if (method === "GET") return server.docs.has(path) ? new Response(server.docs.get(path)) : json(404, { ok: false, error: "That document does not exist." });
  }
  if (p === "/api/tasks" && method === "GET") {
    return json(200, { ok: true, tasks: [...server.tasks.values()].map(({ id, kind, job, state, createdAt, updatedAt, cancelRequested }) =>
      ({ id, kind, job, state, createdAt, updatedAt, ...(cancelRequested ? { cancelRequested } : {}) })) });
  }
  if (p === "/api/tasks" && method === "POST") {
    const body = JSON.parse(init.body);
    server.posted.push({ raw: init.body, body });
    server.beforePost?.(body);   // another window, at the same moment
    // With sendsAlready, a second start of the same kind on the same role is
    // answered with the task under way, as Job Hound's tasks route does.
    if (server.sendsAlready && body.job?.id) {
      const same = [...server.tasks.values()].find(t => t.kind === body.kind && t.job?.id === body.job.id && ["queued", "running", "waiting"].includes(t.state));
      if (same) return json(200, { ok: true, task: same, already: true });
    }
    const id = `${body.kind}-${++server.n}`;
    const task = { id, kind: body.kind, job: { id: body.job?.id || "", company: body.job?.company || "", role: body.job?.role || "", link: body.job?.link || "" },
      state: "queued", phase: "queued", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), error: "", waiting: null, files: [], outputFolder: "", progress: [] };
    server.tasks.set(id, task);
    server.onPost?.(task);   // something the user does while the task is being handed over
    return json(202, { ok: true, task });
  }
  const m = /^\/api\/tasks\/([\w-]+)(?:\/(files|input|cancel)(?:\/(.*))?)?$/.exec(p);
  const task = m && server.tasks.get(m[1]);
  if (!task) return json(404, { ok: false, error: "no such task" });
  if (!m[2]) return json(200, { ok: true, task });
  if (m[2] === "files") {
    const key = `${task.id}/${decodeURIComponent(m[3])}`;
    return server.files.has(key) ? new Response(server.files.get(key)) : json(404, { ok: false, error: "no such file" });
  }
  if (m[2] === "input") {
    const answer = JSON.parse(init.body);
    if (task.state !== "waiting") return json(409, { ok: false, error: "this task isn't waiting for input", task });
    if (answer.since !== task.waiting?.since) return json(409, { ok: false, error: "that answer was for an earlier question — this one is still open", task });
    server.inputs.push(answer);
    Object.assign(task, { state: "running", waiting: null });
    return json(200, { ok: true, task });
  }
  if (m[2] === "cancel") {
    if (server.cancelDown) throw new TypeError("Failed to fetch");
    server.cancels.push(task.id);
    // slowCancel: the pipeline takes a while to stop, as a real one does;
    // until then the task runs on, marked as cancelled by the user.
    if (server.slowCancel) task.cancelRequested = true; else task.state = "cancelled";
    return json(200, { ok: true, task });
  }
  return json(405, { ok: false, error: "method not allowed" });
};

// A finished task, as GET /api/tasks/:id returns it.
function doneTask(id, kind, { files = [], result = {}, folder = "2026-12-09_acme_engineer", jobId = "" } = {}) {
  const t = { id, kind, job: { id: jobId, company: "Acme", role: "Engineer", link: "https://example.test/1" }, state: "done", phase: "finished",
    createdAt: "2026-12-09T15:00:00.000Z", updatedAt: "2026-12-09T15:04:05.000Z", error: "", waiting: null,
    files, outputFolder: folder, progress: [{ t: "x", line: "finished" }], result };
  server.tasks.set(id, t);
  for (const f of files) server.files.set(`${id}/${f.name}`, `bytes of ${f.name}`);
  return t;
}

// ---------- the app's modules ----------
const state = await import("../web/js/state.js");
const kv = await import("../web/js/kv.js");
const apply = await import("../web/js/apply.js");
const bridge = await import("../web/js/bridge.js");
state.loadState();

// A clean fake Job Hound, and the app's 15-second health answer asked again.
async function fresh() {
  globalThis.localStorage = mainStorage;
  server.reset();
  await bridge.bridgeHealth(true);
}

let jobN = 0;
function freshJob(extra = {}) {
  return state.addJob({ id: `job${++jobN}`, company: "Acme", role: "Engineer", link: `https://example.test/${jobN}`, notes: "Spoke to the recruiter.", ...extra });
}

test("tailoring names the stored originals by reference — no bytes, no base64, no profile", async () => {
  await fresh();
  server.docs.set("Resume.docx", "resume bytes");
  server.docs.set("My CV.pdf", "cv bytes");
  const job = freshJob();
  apply.startWork(job.id, "tailor", { docs: "tailored", cover: true, cv: true, reviewDocs: true, reviewApp: true });
  await apply.pump();
  assert.equal(server.posted.length, 1);
  const { raw, body } = server.posted[0];
  assert.equal(body.kind, "tailor");
  assert.deepEqual(body.docs, { resume: { path: "Resume.docx", name: "Resume.docx" }, cv: { path: "My CV.pdf", name: "My CV.pdf" } });
  assert.doesNotMatch(raw, /b64|base64/);
  assert.equal("profile" in body, false, "Job Hound reads the saved profile itself");
  assert.deepEqual(body.want, { resume: true, cv: true, cover: true });
  const r = kv.getApplication(job.id);
  assert.equal(r.stage, "working");
  assert.equal(r.taskId, "tailor-1");
  assert.equal("taskDevice" in r, false);
});

test("applying sends the approved tailored set by reference, old account-prefixed paths cleaned, and the browser choice", async () => {
  await fresh();
  server.docs.set("Resume.docx", "resume bytes");
  const job = freshJob();
  const uid = "0b5c3f1e-1234-4abc-9def-0123456789ab";
  kv.putApplication(job.id, {
    intent: "apply", stage: "queued", next: "apply", startedAt: new Date().toISOString(),
    choices: { docs: "tailored", cover: true, cv: false, reviewDocs: true, reviewApp: true },
    docs: { status: "approved", folder: "2026-10-01_acme", coverText: "Dear Acme",
      files: [{ kind: "resume", name: "Resume - Acme.docx", path: `${uid}/tailored/2026-10-01_acme/Resume - Acme.docx` },
              { kind: "cover", name: "Cover letter - Acme.docx", path: "tailored/2026-10-01_acme/Cover letter - Acme.docx" }] }
  });
  kv.setPrefs({ browser: "msedge" });
  await apply.pump();
  const sent = server.posted.find(x => x.body.job?.id === job.id);
  const { raw, body } = sent;
  assert.equal(body.kind, "apply");
  assert.deepEqual(body.docs, {
    resume: { path: "tailored/2026-10-01_acme/Resume - Acme.docx", name: "Resume - Acme.docx" },
    cover: { path: "tailored/2026-10-01_acme/Cover letter - Acme.docx", name: "Cover letter - Acme.docx" }
  });
  assert.equal(body.browser, "msedge");
  assert.equal(body.coverLetterText, "Dear Acme");
  assert.doesNotMatch(raw, /b64|base64|0b5c3f1e/);
  kv.setPrefs({ browser: "something odd" });
  assert.equal(apply.browserChoice(), "chrome");
  kv.setPrefs({ browser: undefined });
  assert.equal(apply.browserChoice(), "chrome");
});

test("a task another window already started is followed, not started twice", async () => {
  await fresh();
  server.docs.set("Resume.docx", "resume bytes");
  const job = freshJob();
  kv.putApplication(job.id, { intent: "tailor", stage: "queued", next: "tailor", startedAt: new Date(Date.now() - 5000).toISOString(), choices: { docs: "tailored" } });
  server.tasks.set("tailor-other", { id: "tailor-other", kind: "tailor", job: { id: job.id }, state: "running", createdAt: new Date().toISOString(), progress: [] });
  // …but one left over from an earlier attempt is not adopted.
  server.tasks.set("tailor-old", { id: "tailor-old", kind: "tailor", job: { id: job.id }, state: "running", createdAt: "2026-01-01T00:00:00Z", progress: [] });
  await apply.pump();
  assert.equal(server.posted.filter(x => x.body.job?.id === job.id).length, 0);
  assert.equal(kv.getApplication(job.id).taskId, "tailor-other");
});

test("results Job Hound saved are recorded where they are; the rest are copied; a copy that fails is reported, not fatal", async () => {
  await fresh();
  const job = freshJob();
  const folder = "2026-12-09_acme_engineer";
  const t = doneTask("tailor-77", "tailor", { jobId: job.id, folder, files: [
    { name: "Resume - Acme.docx", kind: "resume", size: 10, docPath: `tailored/${folder}/Resume - Acme.docx` },
    { name: "Cover letter - Acme.docx", kind: "cover", size: 9, docPath: `tailored/${folder}/Cover letter - Acme.docx` },
    { name: "resume-preview.html", kind: "resume-preview", size: 5 },
    { name: "cover-preview.html", kind: "cover-preview", size: 5 },
    { name: "changes.json", kind: "changes", size: 2 },
    { name: "notes.txt", kind: "log", size: 2 }
  ], result: { outcome: "tailored", strategy: "Lead with process work", coverText: "Dear Acme", changes: { resume: [{}, {}], cv: [] }, softened: [{}], dropped: [], newFacts: [{ topic: "EDM", answer: "yes" }] } });
  server.locked.add(`tailored/${folder}/cover-preview.html`);
  kv.putApplication(job.id, { intent: "tailor", stage: "working", taskKind: "tailor", taskId: t.id, choices: { docs: "tailored", reviewDocs: true, cover: true } });
  await apply.pump();
  assert.deepEqual(server.puts.sort(), [`tailored/${folder}/changes.json`, `tailored/${folder}/cover-preview.html`, `tailored/${folder}/resume-preview.html`].sort(),
    "only the files without a docPath are uploaded");
  const r = kv.getApplication(job.id);
  assert.equal(r.stage, "review-docs", "the tailoring counts even though one copy failed");
  assert.ok(!r.error);
  const byKind = Object.fromEntries(r.docs.files.map(f => [f.kind, f.path]));
  assert.equal(byKind.resume, `tailored/${folder}/Resume - Acme.docx`);
  assert.equal(byKind["resume-preview"], `tailored/${folder}/resume-preview.html`);
  assert.equal(byKind.changes, `tailored/${folder}/changes.json`);
  assert.equal(byKind["cover-preview"], undefined);
  assert.equal(byKind.log, undefined);
  assert.deepEqual(r.docs.notSaved, [{ kind: "cover-preview", name: "cover-preview.html", error: IN_USE }]);
  assert.equal(r.docs.createdAt, t.updatedAt, "the time comes from the task, so every window writes the same");
  assert.equal(r.docs.taskId, t.id);
  assert.equal(r.docs.counts.changes, 2);
  assert.ok(kv.allFacts().some(f => f.topic === "EDM"));
});

test("a tailored resume that never reached the documents stops the application with a sentence, rather than sending the original", async () => {
  await fresh();
  server.docs.set("Resume.docx", "resume bytes");
  const job = freshJob();
  kv.putApplication(job.id, { intent: "apply", stage: "queued", next: "apply", startedAt: new Date().toISOString(),
    choices: { docs: "tailored", reviewApp: true },
    docs: { status: "approved", folder: "f", files: [{ kind: "changes", name: "changes.json", path: "tailored/f/changes.json" }],
      notSaved: [{ kind: "resume", name: "Resume - Acme.docx", error: IN_USE }] } });
  await apply.pump();
  assert.equal(server.posted.filter(x => x.body.job?.id === job.id).length, 0);
  const r = kv.getApplication(job.id);
  assert.equal(r.stage, "failed");
  assert.match(r.error, /never saved to your documents/);
});

function applyTask(id, jobId) {
  return doneTask(id, "apply", { jobId, files: [
    { name: "Application record.md", kind: "record", size: 4, docPath: "tailored/2026-12-09_acme_engineer/Application record.md" },
    { name: "confirmation.png", kind: "screenshot", size: 4, docPath: "tailored/2026-12-09_acme_engineer/confirmation.png" },
    { name: "review.png", kind: "screenshot", size: 4 }
  ], result: { outcome: "submitted", at: "2026-12-09T15:03:00.000Z", summary: "Submitted.", confirmation: "Thanks for applying", fields: [{ label: "Name", value: "A" }], documents: ["Resume.docx"] } });
}
const appliedLines = notes => notes.split("\n").filter(l => /^Applied \d{4}-\d{2}-\d{2} — /.test(l)).length;

test("finishing twice in one window changes nothing the second time", async () => {
  await fresh();
  const job = freshJob();
  const t = applyTask("apply-5", job.id);
  kv.putApplication(job.id, { intent: "apply", stage: "working", taskKind: "apply", taskId: t.id, choices: { docs: "original", reviewApp: true } });
  const stale = structuredClone(kv.getApplication(job.id));
  await apply.finish(stale, t);
  const once = structuredClone(kv.getApplication(job.id));
  const jobOnce = structuredClone(state.getJob(job.id));
  assert.equal(once.stage, "submitted");
  assert.equal(once.applied.taskId, t.id);
  assert.equal(once.applied.at, "2026-12-09T15:03:00.000Z");
  assert.equal(appliedLines(jobOnce.notes), 1);
  assert.equal(jobOnce.status, "Applied");
  await apply.finish(stale, t);   // the same stale view again, as a second pass would have it
  assert.deepEqual(kv.getApplication(job.id), once);
  assert.deepEqual(state.getJob(job.id), jobOnce, "not even the role's timestamp moves");
  // and markApplied itself never adds a second line
  apply.markApplied(job.id, "submitted by your agent", once.applied.at);
  assert.equal(appliedLines(state.getJob(job.id).notes), 1);
});

test("two passes that both saw the task done before either wrote give one result", async () => {
  await fresh();
  const job = freshJob();
  const t = applyTask("apply-6", job.id);
  kv.putApplication(job.id, { intent: "apply", stage: "working", taskKind: "apply", taskId: t.id, choices: { docs: "original" } });
  const stale = structuredClone(kv.getApplication(job.id));
  await Promise.all([apply.finish(stale, t), apply.finish(stale, t)]);
  assert.equal(appliedLines(state.getJob(job.id).notes), 1);
  assert.equal(kv.getApplication(job.id).stage, "submitted");
});

// ---------- two windows: two separate copies of the app ----------
// Each window is its own module graph (?window=A / ?window=B on every app
// module) with its own localStorage, as the computer's browser and a phone
// are. They share only Job Hound.
const WEB_JS = new URL("../web/js/", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const r = nextResolve(specifier, context);
    const w = context.parentURL && /[?&]window=([\w-]+)/.exec(context.parentURL);
    if (w && r.url.startsWith(WEB_JS) && !r.url.includes("?")) return { ...r, url: `${r.url}?window=${w[1]}` };
    return r;
  }
});
async function openWindow(name, storage) {
  globalThis.localStorage = storage;
  const q = `?window=${name}`;
  const w = {
    storage,
    state: await import(new URL(`../web/js/state.js${q}`, import.meta.url)),
    kv: await import(new URL(`../web/js/kv.js${q}`, import.meta.url)),
    apply: await import(new URL(`../web/js/apply.js${q}`, import.meta.url))
  };
  w.state.loadState();
  return w;
}
const inWindow = async (w, fn) => { globalThis.localStorage = w.storage; return fn(); };

test("two windows finishing the same task write the same record and the same notes", async () => {
  await fresh();
  try {
    const t = applyTask("apply-w", "jobW");
    const A = await openWindow("A", new MemStorage());
    await inWindow(A, () => {
      A.state.addJob({ id: "jobW", company: "Acme", role: "Engineer", link: "https://example.test/w", notes: "Spoke to the recruiter." });
      A.kv.putApplication("jobW", { intent: "apply", stage: "working", taskKind: "apply", taskId: t.id, choices: { docs: "original", reviewApp: true }, taskDevice: "d-someone-else" });
    });
    // The phone starts from the same synced job and record, then neither sees the other's writes.
    const B = await openWindow("B", new MemStorage(A.storage));
    assert.notEqual(A.apply, B.apply, "two separate copies of the module");
    const staleB = structuredClone(await inWindow(B, () => B.kv.getApplication("jobW")));

    await inWindow(A, () => A.apply.pump());
    await inWindow(B, () => B.apply.pump());

    const recA = await inWindow(A, () => A.kv.getApplication("jobW"));
    const recB = await inWindow(B, () => B.kv.getApplication("jobW"));
    const { updatedAt: _a, ...a } = recA;
    const { updatedAt: _b, ...b } = recB;
    assert.equal(a.stage, "submitted", "the device gate is gone: a record started elsewhere is followed and finished");
    assert.deepEqual(a, b, "the same record from both windows");
    const notesA = await inWindow(A, () => A.state.getJob("jobW").notes);
    const notesB = await inWindow(B, () => B.state.getJob("jobW").notes);
    assert.equal(notesA, notesB);
    assert.equal(appliedLines(notesA), 1);
    assert.match(notesA, /^Spoke to the recruiter\.\nApplied 2026-12-\d\d — submitted by your agent\.$/);

    // Once A's record and role reach B, B finishing again (from its old view) changes nothing.
    await inWindow(B, () => {
      B.kv.applyRemoteKv({ key: "applications", updated_at: new Date(Date.now() + 1000).toISOString(), payload: A.kv.kvGet("applications") });
      const jobA = A.state.getJob("jobW");
      B.state.applyRemoteJob({ id: "jobW", payload: jobA, updated_at: new Date(Date.now() + 1000).toISOString() });
    });
    const before = structuredClone(await inWindow(B, () => B.kv.getApplication("jobW")));
    await inWindow(B, () => B.apply.finish(staleB, t));
    assert.deepEqual(await inWindow(B, () => B.kv.getApplication("jobW")), before);
    assert.equal(appliedLines(await inWindow(B, () => B.state.getJob("jobW").notes)), 1);
  } finally {
    globalThis.localStorage = mainStorage;
  }
});

test("a task Job Hound no longer has leaves a record the user can retry, with a plain sentence", async () => {
  await fresh();
  const job = freshJob();
  kv.putApplication(job.id, { intent: "apply", stage: "waiting", taskKind: "apply", taskId: "apply-gone", waiting: { type: "question", since: "s1" } });
  await apply.pump();
  const r = kv.getApplication(job.id);
  assert.equal(r.stage, "failed");
  assert.equal(r.error, apply.LOST_TASK);
  assert.equal(r.waiting, null);
  assert.doesNotMatch(r.error, /bridge|server|API/i);

  const job2 = freshJob();
  server.tasks.set("tailor-r", { id: "tailor-r", kind: "tailor", job: { id: job2.id }, state: "failed", error: RESTARTED, progress: [], files: [] });
  kv.putApplication(job2.id, { intent: "tailor", stage: "working", taskKind: "tailor", taskId: "tailor-r" });
  await apply.pump();
  const r2 = kv.getApplication(job2.id);
  assert.equal(r2.stage, "failed");
  assert.equal(r2.error, RESTARTED, "Job Hound's own sentence, as it is");

  // Try again starts afresh from that record.
  server.docs.set("Resume.docx", "resume bytes");
  apply.startWork(job2.id, "tailor", { docs: "tailored", reviewDocs: true });
  await apply.pump();
  assert.equal(kv.getApplication(job2.id).stage, "working");
  assert.equal(server.posted.filter(x => x.body.job?.id === job2.id).length, 1);
});

test("a phone that isn't paired starts nothing; a computer that stops answering puts the work back in the queue", async () => {
  await fresh();
  server.docs.set("Resume.docx", "resume bytes");
  server.paired = false;
  await bridge.bridgeHealth(true);
  const job = freshJob();
  apply.startWork(job.id, "tailor", { docs: "tailored" });
  await apply.pump();
  assert.ok(!server.log.some(l => l.startsWith("POST")), "nothing was started");
  assert.ok(!server.log.some(l => l.includes("/api/tasks")), "nothing was even asked about tasks");
  assert.equal(kv.getApplication(job.id).stage, "queued");

  server.paired = true;
  await bridge.bridgeHealth(true);
  server.docsStatus = 503;   // Job Hound closing part-way through starting it
  await apply.pump();
  const r = kv.getApplication(job.id);
  assert.equal(r.stage, "queued");
  assert.equal(r.error, "");
  server.docsStatus = 0;
  await apply.pump();
  assert.equal(kv.getApplication(job.id).stage, "working");
});

test("an answer goes straight to the task from any window; a 409 shows Job Hound's sentence; unreachable parks it", async () => {
  await fresh();
  const job = freshJob();
  server.tasks.set("apply-q", { id: "apply-q", kind: "apply", job: { id: job.id }, state: "waiting", waiting: { type: "question", since: "q1" }, progress: [], files: [] });
  kv.putApplication(job.id, { intent: "apply", stage: "waiting", taskKind: "apply", taskId: "apply-q", waiting: { type: "question", since: "q1" }, taskDevice: "d-elsewhere" });
  await apply.respond(job.id, { type: "question", answer: "Yes" });
  assert.deepEqual(server.inputs, [{ type: "question", answer: "Yes", since: "q1" }]);
  assert.equal(kv.getApplication(job.id).stage, "working");

  kv.putApplication(job.id, { stage: "waiting", waiting: { type: "question", since: "q0" } });
  const err = await apply.respond(job.id, { type: "question", answer: "No" }).catch(e => e);
  assert.equal(err.message, "this task isn't waiting for input");

  server.tasks.get("apply-q").state = "waiting";
  server.tasks.get("apply-q").waiting = { type: "question", since: "q2" };
  kv.putApplication(job.id, { stage: "waiting", waiting: { type: "question", since: "q2" } });
  server.reachable = false;
  await apply.respond(job.id, { type: "question", answer: "Maybe" });
  assert.deepEqual(kv.getApplication(job.id).pendingInput, { type: "question", answer: "Maybe", since: "q2" });
  server.reachable = true;
  await apply.pump();   // the first window that reaches Job Hound delivers it
  assert.deepEqual(server.inputs.at(-1), { type: "question", answer: "Maybe", since: "q2" });
  assert.equal(kv.getApplication(job.id).pendingInput, null);

  // An answer to a task Job Hound no longer has: a sentence, not "no such task".
  kv.putApplication(job.id, { stage: "waiting", taskId: "apply-gone", waiting: { type: "question", since: "q3" } });
  const lost = await apply.respond(job.id, { type: "question", answer: "Yes" }).catch(e => e);
  assert.equal(lost.message, apply.LOST_TASK);
});

test("an answer is tied to the question its dialog showed: once the record has moved on, it is refused and nothing is sent", async () => {
  await fresh();
  const job = freshJob();
  const review = since => ({ type: "review-application", since });
  server.tasks.set("apply-t2", { id: "apply-t2", kind: "apply", job: { id: job.id }, state: "waiting", waiting: review("S2"), progress: [], files: [] });
  kv.putApplication(job.id, { intent: "apply", stage: "waiting", taskKind: "apply", taskId: "apply-t2", waiting: review("S2") });
  const approve = { type: "review-application", decision: "approve" };
  const changed = e => e.message === apply.CHANGED;
  // A dialog opened on an earlier task's review, or on an earlier review of this task.
  await assert.rejects(apply.respond(job.id, approve, { taskId: "apply-t1", since: "S1" }), changed);
  await assert.rejects(apply.respond(job.id, approve, { taskId: "apply-t2", since: "S1" }), changed);
  assert.deepEqual(server.inputs, []);
  assert.equal(kv.getApplication(job.id).stage, "waiting");
  // Answered in another window a moment ago (the record shows no question): refused,
  // and nothing is parked for later either.
  kv.putApplication(job.id, { stage: "working", waiting: null });
  await assert.rejects(apply.respond(job.id, approve, { taskId: "apply-t2", since: "S2" }), changed);
  server.reachable = false;
  await assert.rejects(apply.respond(job.id, approve, { taskId: "apply-t2", since: "S2" }), changed);
  assert.equal(kv.getApplication(job.id).pendingInput ?? null, null);
  server.reachable = true;
  assert.deepEqual(server.inputs, []);
  // The question the dialog showed, still open: sent to that task, naming that question.
  kv.putApplication(job.id, { stage: "waiting", waiting: review("S2") });
  await apply.respond(job.id, { ...approve, since: "anything" }, { taskId: "apply-t2", since: "S2" });
  assert.deepEqual(server.inputs, [{ ...approve, since: "S2" }]);
  assert.ok(server.log.includes("POST /api/tasks/apply-t2/input"));
  kv.putApplication(job.id, { stage: "cancelled", hidden: true });   // out of the way of the tests below
});

test("approving, revising or discarding tailored documents acts only on the set the dialog showed", async () => {
  await fresh();
  const job = freshJob();
  const set = n => ({ taskId: `tailor-${n}`, createdAt: `2026-12-09T15:0${n}:00.000Z`, status: "draft", folder: "f", files: [] });
  const shown = { taskId: "tailor-1", createdAt: set(1).createdAt };
  kv.putApplication(job.id, { intent: "apply", stage: "review-docs", taskId: "tailor-2", docs: set(2), choices: { docs: "tailored", reviewDocs: true } });
  const before = structuredClone(kv.getApplication(job.id));
  const changed = e => e.message === apply.CHANGED;
  // Another window revised them: this dialog showed the first set.
  assert.throws(() => apply.approveDocs(job.id, shown), changed);
  assert.throws(() => apply.reviseDocs(job.id, "shorter", shown), changed);
  assert.throws(() => apply.discardDocs(job.id, { applyWithOriginals: true, shown }), changed);
  assert.deepEqual(kv.getApplication(job.id), before, "nothing changed");
  // The set it showed, but no longer up for review (being revised elsewhere).
  kv.putApplication(job.id, { stage: "queued", next: "tailor", revise: true });
  assert.throws(() => apply.approveDocs(job.id, { taskId: "tailor-2", createdAt: set(2).createdAt }), changed);
  // The set it showed, still up for review: approved.
  kv.putApplication(job.id, { stage: "review-docs", next: "", revise: false });
  apply.approveDocs(job.id, { taskId: "tailor-2", createdAt: set(2).createdAt });
  const r = kv.getApplication(job.id);
  assert.equal(r.docs.status, "approved");
  assert.equal(r.docs.taskId, "tailor-2");
  assert.equal(r.stage, "queued");
  assert.equal(r.next, "apply");
  kv.putApplication(job.id, { stage: "cancelled", hidden: true });   // not started by the tests below
});

test("one application from start to finish: queued → running → a question → answered → running → submitted", async () => {
  await fresh();
  server.docs.set("Resume.docx", "resume bytes");
  const job = freshJob();
  apply.startWork(job.id, "apply", { docs: "original", reviewDocs: false, reviewApp: true, cover: false, cv: false });
  assert.equal(kv.getApplication(job.id).stage, "queued");
  await apply.pump();
  const id = kv.getApplication(job.id).taskId;
  assert.equal(id, "apply-1");
  assert.equal(kv.getApplication(job.id).stage, "working");
  assert.equal(server.posted[0].body.browser, "chrome");
  const t = server.tasks.get(id);

  Object.assign(t, { state: "running", progress: [{ t: "1", line: "Opening the posting" }, { t: "2", line: "Filling in the form" }] });
  await apply.pump();
  assert.equal(kv.getApplication(job.id).stage, "working");
  assert.equal(apply.progressOf(job.id).lines.at(-1).line, "Filling in the form", "progress lines come from the task");

  Object.assign(t, { state: "waiting", waiting: { type: "question", question: "Expected salary?", field: "Salary", since: "2026-12-09T15:01:00.000Z" } });
  await apply.pump();
  let r = kv.getApplication(job.id);
  assert.equal(r.stage, "waiting");
  assert.deepEqual(r.waiting, t.waiting, "the question is mirrored into the synced record, for every window");
  await apply.pump();
  assert.equal(kv.getApplication(job.id).updatedAt, r.updatedAt, "an unchanged question is not written again");

  await apply.respond(job.id, { type: "question", answer: "$85,000" });
  assert.deepEqual(server.inputs, [{ type: "question", answer: "$85,000", since: "2026-12-09T15:01:00.000Z" }]);
  assert.equal(kv.getApplication(job.id).stage, "working");
  assert.equal(kv.getApplication(job.id).waiting, null);

  Object.assign(t, { state: "done", updatedAt: "2026-12-09T15:04:05.000Z", outputFolder: "2026-12-09_acme_engineer",
    files: [{ name: "confirmation.png", kind: "screenshot", size: 4, docPath: "tailored/2026-12-09_acme_engineer/confirmation.png" }],
    result: { outcome: "submitted", at: "2026-12-09T15:03:00.000Z", summary: "Submitted.", confirmation: "Thanks!", fields: [], documents: ["Resume.docx"] } });
  await apply.pump();
  r = kv.getApplication(job.id);
  assert.equal(r.stage, "submitted");
  assert.equal(r.doneTaskId, id);
  assert.deepEqual(r.applied.files.map(f => f.path), ["tailored/2026-12-09_acme_engineer/confirmation.png"]);
  assert.deepEqual(server.puts, [], "nothing uploaded: Job Hound saved the confirmation itself");
  assert.equal(state.getJob(job.id).status, "Applied");
  assert.equal(apply.progressOf(job.id), null);
});

test("a submit Job Hound marks as never approved here is recorded as such, and the role's note says to check the employer's site", async () => {
  await fresh();
  const job = freshJob();
  const t = doneTask("apply-na", "apply", { jobId: job.id, result: { outcome: "submitted", notApprovedInJobHound: true, at: "2026-12-09T15:03:00.000Z",
    summary: "Submitted.", confirmation: "", fields: [], documents: ["Resume.docx"] } });
  kv.putApplication(job.id, { intent: "apply", stage: "working", taskKind: "apply", taskId: t.id, choices: { docs: "original", reviewApp: true } });
  await apply.pump();
  const r = kv.getApplication(job.id);
  assert.equal(r.stage, "submitted", "what the agent reports is kept");
  assert.equal(r.applied.notApproved, true, "…and marked: the user never approved it in Job Hound");
  const notes = state.getJob(job.id).notes;
  assert.match(notes, /\nApplied 2026-12-\d\d — submitted without your approval in Job Hound; check the employer's site for what was sent\.$/);
  assert.doesNotMatch(notes, /submitted by your agent\./, "not the line of an ordinary, approved submit");

  // An ordinary submit carries no such mark.
  const job2 = freshJob();
  const t2 = applyTask("apply-ok", job2.id);
  kv.putApplication(job2.id, { intent: "apply", stage: "working", taskKind: "apply", taskId: t2.id, choices: { docs: "original", reviewApp: true } });
  await apply.pump();
  assert.equal("notApproved" in kv.getApplication(job2.id).applied, false);
  assert.match(state.getJob(job2.id).notes, /— submitted by your agent\.$/);
});

// What another window recorded, as Job Hound holds it (the sync's copy).
function savedOnServer(jobId, rec) {
  server.settings.set("applications", { key: "applications", updated_at: rec.updatedAt, payload: { items: { [jobId]: { jobId, ...rec } } } });
}
const later = () => new Date(Date.now() + 60000).toISOString();

test("a window that wasn't listening doesn't undo what another window recorded since", async () => {
  await fresh();
  const job = freshJob();
  // This window (a phone that slept) last saw the tailoring running…
  const t = doneTask("tailor-9", "tailor", { jobId: job.id, files: [{ name: "resume-preview.html", kind: "resume-preview", size: 5 }],
    result: { outcome: "tailored", strategy: "s" } });
  kv.putApplication(job.id, { intent: "apply", stage: "working", taskKind: "tailor", taskId: t.id, choices: { docs: "tailored", reviewDocs: false, reviewApp: true } });
  // …while the computer finished it, applied, and recorded the submission.
  const theirs = { intent: "apply", stage: "submitted", taskKind: "apply", taskId: "apply-9", doneTaskId: "apply-9",
    docs: { taskId: t.id, createdAt: t.updatedAt, files: [], status: "approved" },
    applied: { taskId: "apply-9", at: "2026-12-09T15:30:00.000Z", outcome: "submitted" }, updatedAt: later() };
  savedOnServer(job.id, theirs);
  server.tasks.set("apply-9", { id: "apply-9", kind: "apply", job: { id: job.id }, state: "done", createdAt: "2026-12-09T15:10:00.000Z" });
  await apply.pump();
  assert.deepEqual(kv.getApplication(job.id), { jobId: job.id, ...theirs }, "the newer record stands");
  assert.deepEqual(server.posted, [], "no second application");
  assert.deepEqual(server.puts, [], "nothing copied again");

  // A stale "failed" is not written over a record that has moved on to a new try.
  const job2 = freshJob();
  server.tasks.set("tailor-x", { id: "tailor-x", kind: "tailor", job: { id: job2.id }, state: "failed", error: "The posting could not be read.", files: [], progress: [] });
  server.tasks.set("tailor-y", { id: "tailor-y", kind: "tailor", job: { id: job2.id }, state: "running", files: [], progress: [] });
  kv.putApplication(job2.id, { intent: "tailor", stage: "working", taskKind: "tailor", taskId: "tailor-x" });
  savedOnServer(job2.id, { intent: "tailor", stage: "working", taskKind: "tailor", taskId: "tailor-y", updatedAt: later() });
  await apply.pump();
  assert.equal(kv.getApplication(job2.id).taskId, "tailor-y");
  assert.equal(kv.getApplication(job2.id).stage, "working");
  assert.equal(kv.getApplication(job2.id).error || "", "");

  // A stale "queued" starts nothing when Job Hound's copy shows it was taken.
  const job3 = freshJob();
  server.docs.set("Resume.docx", "resume bytes");
  kv.putApplication(job3.id, { intent: "tailor", stage: "queued", next: "tailor", startedAt: "2026-12-09T15:00:00.000Z", choices: { docs: "tailored" } });
  server.tasks.set("tailor-z", { id: "tailor-z", kind: "tailor", job: { id: job3.id }, state: "done", createdAt: "2026-12-09T15:00:01.000Z", files: [], progress: [], result: { outcome: "stopped" } });
  savedOnServer(job3.id, { intent: "tailor", stage: "stopped", taskKind: "tailor", taskId: "tailor-z", doneTaskId: "tailor-z", updatedAt: later() });
  server.posted.length = 0;
  await apply.pump();
  assert.deepEqual(server.posted, []);
  assert.equal(kv.getApplication(job3.id).stage, "stopped");
});

test("without Job Hound's copy of the records, a finished task is recorded on a later pass, not blind", async () => {
  await fresh();
  const job = freshJob();
  const t = applyTask("apply-blind", job.id);
  kv.putApplication(job.id, { intent: "apply", stage: "working", taskKind: "apply", taskId: t.id, choices: { docs: "original" } });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => (String(url).startsWith("/api/settings/") ? Promise.reject(new TypeError("Failed to fetch")) : realFetch(url, init));
  try { await apply.pump(); } finally { globalThis.fetch = realFetch; }
  assert.equal(kv.getApplication(job.id).stage, "working");
  await apply.pump();
  assert.equal(kv.getApplication(job.id).stage, "submitted");
});

test("a cancel that can't reach Job Hound is kept and sent by the next window that can", async () => {
  await fresh();
  const job = freshJob();
  server.tasks.set("apply-c", { id: "apply-c", kind: "apply", job: { id: job.id }, state: "running", createdAt: new Date().toISOString(), files: [], progress: [] });
  kv.putApplication(job.id, { intent: "apply", stage: "working", taskKind: "apply", taskId: "apply-c", startedAt: new Date().toISOString(), choices: { docs: "original" } });
  server.reachable = false;
  assert.equal(await apply.cancelWork(job.id), false, "the dialog is told the stop hasn't reached Job Hound yet");
  let r = kv.getApplication(job.id);
  assert.equal(r.stage, "cancelled");
  assert.equal(r.cancelTaskId, "apply-c", "the cancel waits on the record");
  // The user tries again straight away; the old task must not be adopted.
  server.docs.set("Resume.docx", "resume bytes");
  apply.startWork(job.id, "apply", { docs: "original", reviewApp: true });
  server.reachable = true;
  await bridge.bridgeHealth(true);
  await apply.pump();
  assert.deepEqual(server.cancels, ["apply-c"]);
  r = kv.getApplication(job.id);
  assert.equal(r.cancelTaskId, "");
  assert.notEqual(r.taskId, "apply-c");
  assert.equal(server.posted.filter(x => x.body.job?.id === job.id).length, 1);

  // A cancel that does reach it is sent at once.
  assert.equal(await apply.cancelWork(job.id), true);
  assert.deepEqual(server.cancels, ["apply-c", r.taskId]);
  assert.equal(kv.getApplication(job.id).cancelTaskId, "");
});

test("cancelled while the task was being handed over: the new task is stopped too", async () => {
  await fresh();
  server.docs.set("Resume.docx", "resume bytes");
  const job = freshJob();
  apply.startWork(job.id, "tailor", { docs: "tailored", reviewDocs: true });
  server.onPost = () => kv.putApplication(job.id, { stage: "cancelled", waiting: null });   // the user pressed Cancel meanwhile
  await apply.pump();
  const r = kv.getApplication(job.id);
  assert.equal(r.stage, "cancelled");
  assert.equal(r.taskId, "", "the record doesn't pick the task up again");
  assert.deepEqual(server.cancels, ["tailor-1"]);
});

// ---------- Job Hound's `already` answer for a second start of the same step ----------
test("a second start of the same step answered with `already` follows that task, in either order the windows hear of it", async () => {
  // a) The other window's task appeared after this window read the list, and
  //    its hand-over has not reached this window yet: this window adopts it.
  await fresh();
  server.docs.set("Resume.docx", "resume bytes");
  server.sendsAlready = true;
  const a = freshJob();
  apply.startWork(a.id, "tailor", { docs: "tailored", reviewDocs: true });
  server.beforePost = () => server.tasks.set("tailor-phone", { id: "tailor-phone", kind: "tailor", job: { id: a.id }, state: "running", createdAt: new Date().toISOString(), files: [], progress: [] });
  await apply.pump();
  let r = kv.getApplication(a.id);
  assert.deepEqual([r.stage, r.taskId], ["working", "tailor-phone"]);
  assert.deepEqual(server.cancels, []);

  // b) The other window's hand-over reached this window (the feed) while this
  //    window's start was on its way: the record already follows the task
  //    Job Hound answers with. That is the shared task, not a stray one to stop.
  await fresh();
  server.docs.set("Resume.docx", "resume bytes");
  server.sendsAlready = true;
  const b = freshJob();
  apply.startWork(b.id, "tailor", { docs: "tailored", reviewDocs: true });
  server.beforePost = () => {
    server.tasks.set("tailor-other", { id: "tailor-other", kind: "tailor", job: { id: b.id }, state: "running", createdAt: new Date().toISOString(), files: [], progress: [] });
    kv.putApplication(b.id, { taskId: "tailor-other" });
  };
  await apply.pump();
  r = kv.getApplication(b.id);
  assert.deepEqual(server.cancels, [], "the task both windows follow is not stopped");
  assert.deepEqual([r.stage, r.taskId], ["working", "tailor-other"]);
  assert.equal(server.tasks.get("tailor-other").state, "running");
});

test("`already` naming the task whose stop is still on its way is not adopted; the step waits for the stop, then starts afresh", async () => {
  await fresh();
  server.docs.set("Resume.docx", "resume bytes");
  server.sendsAlready = true;
  const job = freshJob();
  server.tasks.set("apply-c", { id: "apply-c", kind: "apply", job: { id: job.id }, state: "running", createdAt: new Date().toISOString(), files: [], progress: [] });
  kv.putApplication(job.id, { intent: "apply", stage: "working", taskKind: "apply", taskId: "apply-c", startedAt: new Date().toISOString(), choices: { docs: "original" } });
  server.cancelDown = true;                       // the stop can't get through…
  assert.equal(await apply.cancelWork(job.id), false);
  apply.startWork(job.id, "apply", { docs: "original", reviewApp: true });   // …and the user starts again at once
  await apply.pump();
  let r = kv.getApplication(job.id);
  assert.notEqual(r.taskId, "apply-c", "never the task the user stopped");
  assert.equal(r.stage, "queued", "back in the queue until the stop has landed");
  assert.equal(r.cancelTaskId, "apply-c");

  server.cancelDown = false;
  await apply.pump();
  r = kv.getApplication(job.id);
  assert.deepEqual(server.cancels, ["apply-c"]);
  assert.equal(r.cancelTaskId, "");
  assert.equal(r.stage, "working");
  assert.match(r.taskId, /^apply-\d+$/);
  assert.notEqual(r.taskId, "apply-c");
});

test("with no `already` from Job Hound, a duplicate started at the same moment is still stopped (older servers)", async () => {
  await fresh();
  server.docs.set("Resume.docx", "resume bytes");
  const job = freshJob();
  apply.startWork(job.id, "tailor", { docs: "tailored", reviewDocs: true });
  server.beforePost = () => {
    server.tasks.set("tailor-other", { id: "tailor-other", kind: "tailor", job: { id: job.id }, state: "running", createdAt: new Date().toISOString(), files: [], progress: [] });
    kv.putApplication(job.id, { taskId: "tailor-other" });
  };
  await apply.pump();
  const r = kv.getApplication(job.id);
  assert.equal(r.taskId, "tailor-other");
  assert.deepEqual(server.cancels, ["tailor-1"], "the second task is the stray one");
});

test("restarted straight after a cancel that got through: the task still winding down is not adopted, a new one starts", async () => {
  await fresh();
  server.docs.set("Resume.docx", "resume bytes");
  server.slowCancel = true;
  const job = freshJob();
  apply.startWork(job.id, "apply", { docs: "original", reviewApp: true });
  await apply.pump();
  const first = kv.getApplication(job.id).taskId;
  assert.equal(server.tasks.get(first).state, "queued");
  server.tasks.get(first).state = "running";
  assert.equal(await apply.cancelWork(job.id), true, "the stop reached Job Hound");
  assert.equal(kv.getApplication(job.id).cancelTaskId, "", "so nothing is kept to send again");
  assert.equal(server.tasks.get(first).state, "running", "…but the task is still winding down");
  // The user starts the step again within the minute.
  apply.startWork(job.id, "apply", { docs: "original", reviewApp: true });
  await apply.pump();
  const r = kv.getApplication(job.id);
  assert.notEqual(r.taskId, first, "never the task the user stopped");
  assert.equal(r.stage, "working");
  assert.equal(server.posted.filter(x => x.body.job?.id === job.id).length, 2, "a fresh task was started");
  kv.putApplication(job.id, { stage: "cancelled", hidden: true });
});

test("a stored document comes as a Blob fetched with this window's page token, never as an address for the browser to load", async () => {
  await fresh();
  // A frame, a link or a new window would load the address without the page
  // token, and Job Hound would refuse it: there is no such address any more.
  assert.equal(apply.docUrl, undefined);
  server.docs.set("tailored/2026-12-09 Acme/Resume.docx", "tailored bytes");
  const token = `1.2f438455.1797508800.${"6a".repeat(32)}`;
  const sent = [];
  const plain = globalThis.fetch;
  globalThis.fetch = (url, init = {}) => { sent.push({ url: String(url), headers: init.headers }); return plain(url, init); };
  localStorage.setItem("jh-page", token);
  try {
    const blob = await apply.docBlob("tailored/2026-12-09 Acme/Resume.docx");
    assert.equal(await blob.text(), "tailored bytes");
    // A record saved before the move names the path after an account id; it still finds the file.
    assert.equal(await (await apply.docBlob("0b5c3f1e-1234-4abc-9def-0123456789ab/tailored/2026-12-09 Acme/Resume.docx")).text(), "tailored bytes");
    assert.equal(await apply.docTextAt("tailored/2026-12-09 Acme/Resume.docx"), "tailored bytes");
  } finally { globalThis.fetch = plain; localStorage.removeItem("jh-page"); }
  assert.deepEqual(sent.map(s => s.url), [
    "/api/documents/tailored/2026-12-09%20Acme/Resume.docx",
    "/api/documents/tailored/2026-12-09%20Acme/Resume.docx",
    "/api/documents/tailored/2026-12-09%20Acme/Resume.docx"
  ]);
  for (const s of sent) assert.equal(s.headers["X-Job-Hound-Page"], token);
});
