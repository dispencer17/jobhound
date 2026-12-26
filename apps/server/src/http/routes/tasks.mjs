// The task API.
//
//   GET  /api/tasks                    → { tasks: [summary] }
//   POST /api/tasks                    → { task }   body: { kind, job, ...options }   (202)
//                                        a search while one is queued, running or waiting,
//                                        or a tailor / apply / addrole / people while one of that kind
//                                        is queued, running or waiting for the same job.id:
//                                        → { task: that task, already: true }      (200, nothing started)
//   GET  /api/tasks/:id                → { task }   (full, incl. what it is waiting on)
//   GET  /api/tasks/:id/files/:name    → the file
//   POST /api/tasks/:id/input          → { task }   body: the answer to task.waiting
//   POST /api/tasks/:id/cancel         → { task }
//
// Status codes, body shapes and the short error texts stay as they are: the
// app speaks this contract, and it recognises a
// lost task by the words "no such task".
import fs from "node:fs";
import { HttpError, sendJson, sendOk, sendError, readJson } from "../util.mjs";
import { mimeOf } from "../../tasks/engine.mjs";
import { contentDisposition } from "./documents.mjs";

// ".../files/" with no name is a missing
// file of a real task ("no such file"), not a missing task.
const ROUTE = /^\/api\/tasks\/([\w-]+)(?:\/(files|input|cancel)(?:\/(.*))?)?$/;
const INLINE = /\.(html|png|jpe?g)$/i;
const ACTIVE = new Set(["queued", "running", "waiting"]);
// The kinds that work on one role. A second press for the same role, from
// this window or another, joins the task already under way for it.
const PER_JOB = new Set(["tailor", "apply", "addrole", "people"]);

const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
// A job id as text, or "" when there is none to match on. The engine keeps
// whatever id it was given (tasks/engine.mjs Task: `j.id || ""`), so 7 and
// "7" are the same role; an id that is not a string or a number is no id.
const jobKey = id => (typeof id === "string" || (typeof id === "number" && Number.isFinite(id))) ? String(id) : "";
// A kind as text, for the error message. An object that cannot even
// be turned into text ({ toString: "x" }) must not turn a 400 into a 500.
const kindText = v => { try { return String(v ?? ""); } catch { return ""; } };

export function routes(ctx) {
  const { engine } = ctx;
  const log = typeof ctx.log === "function" ? ctx.log : () => {};
  // Read on every request, not once: the map belongs to ctx, and own keys only
  // — "constructor" is not a kind of task.
  const pipelineFor = kind => {
    const all = ctx.pipelines;
    return isObject(all) && Object.hasOwn(all, kind) && typeof all[kind] === "function" ? all[kind] : null;
  };

  // The task of this kind (for this job, when a job id is given) that is
  // queued, running or waiting on the user, or null. If the scheduler queued
  // a search behind a running one, the running one is the answer: that is the
  // run the user is waiting for. Otherwise the oldest. One the user has
  // cancelled is never the answer, even while it is still winding down: Run
  // now (or Tailor, Apply…) after Cancel asks for a new run, which waits in
  // the queue until the cancelled one has stopped.
  function activeTask(kind, jobId = "") {
    const active = engine.list().filter(t => t?.kind === kind && ACTIVE.has(t.state) && !t.signal?.aborted &&
      (!jobId || jobKey(t.job?.id) === jobId));   // newest first
    return active.find(t => t.state !== "queued") || active.at(-1) || null;
  }

  async function sendFile(res, task, encodedName) {
    let name;
    try { name = decodeURIComponent(encodedName || ""); }
    catch { throw new HttpError(404, "no such file"); }
    // filePath() answers only for a file the task itself recorded, so the
    // name can never point outside the task's folder.
    const file = task.filePath(name);
    if (!file) throw new HttpError(404, "no such file");
    let handle;
    try { handle = await fs.promises.open(file, "r"); }
    // Recorded, but its folder has been cleaned up since.
    catch { throw new HttpError(404, "no such file"); }
    try {
      const stat = await handle.stat();
      const mime = mimeOf(name);
      const headers = {
        "Content-Type": mime,
        "Content-Length": stat.size,
        "Content-Disposition": contentDisposition(INLINE.test(name) ? "inline" : "attachment", name),
        "Cache-Control": "no-store"
      };
      // A preview page is built from model output and shown on the app's own
      // address. Sandboxed, it cannot run scripts or call the API.
      if (mime.startsWith("text/html")) headers["Content-Security-Policy"] = "sandbox";
      res.writeHead(200, headers);
      if (stat.size === 0) { res.end(); return; }
      // Exactly the bytes Content-Length promised, even if the file changes
      // while it is sent. The stream closes the handle when it ends or is destroyed.
      const stream = handle.createReadStream({ start: 0, end: stat.size - 1 });
      handle = null;
      res.on("close", () => stream.destroy());
      stream.on("error", () => res.destroy());
      stream.pipe(res);
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  return async function taskRoutes(req, res, url) {
    const { pathname } = url;
    const { method } = req;
    if (pathname !== "/api/tasks" && !pathname.startsWith("/api/tasks/")) return false;

    if (pathname === "/api/tasks" && method === "GET") {
      sendOk(res, { tasks: engine.list().map(t => t.toJSON(false)) });
      return true;
    }
    if (pathname === "/api/tasks" && method === "POST") {
      // The body may carry the user's documents as bytes (docs: [{ name,
      // base64 }]) — hence the 40 MB limit.
      const body = await readJson(req);
      if (!isObject(body)) throw new HttpError(400, "body isn't valid JSON");
      // Only text names a kind. String(["apply"]) is "apply", and a list must
      // not start an application by accident.
      const kind = typeof body.kind === "string" ? body.kind : "";
      const pipeline = pipelineFor(kind);
      if (!pipeline) throw new HttpError(400, `unknown task kind "${kindText(body.kind)}"`);
      // There is one search. "Run now" pressed twice, or on the computer and a
      // phone at once, is answered with the search already under way, so
      // every window follows the same run instead
      // of queueing a second one behind it. The same holds for the kinds that
      // work on one role: a second Tailor, Apply or Add role for a job that
      // already has one under way gets that task back. A task with no job id
      // is never matched. The check and engine.start() below run in the same
      // turn (nothing is awaited between them), so of two requests that
      // arrive together the second always sees the first one's task.
      const jobId = PER_JOB.has(kind) && isObject(body.job) ? jobKey(body.job.id) : "";
      // Likewise one look for growing companies; a post the user pasted is its own.
      if (kind === "search" || (kind === "signals" && !body.pasted) || jobId) {
        const active = activeTask(kind, jobId);
        if (active) {
          sendOk(res, { task: active.toJSON(true), already: true });
          return true;
        }
      }
      const { kind: _kind, job, ...options } = body;
      // The engine copies the job into options.job, where the pipelines read
      // it, and refuses a kind it has no limit for with a 400 of its own.
      const task = engine.start(kind, { job: isObject(job) ? job : {}, options }, pipeline);
      log(`→ task ${task.id}: ${kind}${task.job.role ? ` "${task.job.role}" at ${task.job.company}` : ""}`);
      sendJson(res, 202, { ok: true, task: task.toJSON(true) });
      return true;
    }

    const m = ROUTE.exec(pathname);
    const task = m && engine.get(m[1]);
    if (!task) throw new HttpError(404, "no such task");
    const action = m[2];

    if (!action && method === "GET") {
      sendOk(res, { task: task.toJSON(true) });
      return true;
    }
    if (action === "files" && method === "GET") {
      await sendFile(res, task, m[3]);
      return true;
    }
    if (action === "input" && method === "POST") {
      const body = await readJson(req);
      try {
        // The review before submitting is the answer that lets the agent send
        // the application. It must name the review it answers (the `since` of
        // the form the user was shown): an approval that names none could be
        // a stale one, meant for a form filled in differently.
        if (task.waiting?.type === "review-application" && !(typeof body?.since === "string" && body.since)) {
          throw new Error("This answer doesn't say which review it is for. Open the application again and answer from there.");
        }
        task.provide(body);
      }
      catch (e) {
        // Not waiting, or the answer was for an earlier question. The task
        // comes back with the refusal so the app can show where things stand.
        sendError(res, 409, e.message, { task: task.toJSON(true) });
        return true;
      }
      sendOk(res, { task: task.toJSON(true) });
      return true;
    }
    if (action === "cancel" && method === "POST") {
      // The browser gate is shut before anything else: a running agent takes a
      // moment to stop, and an approval given earlier must not let it submit
      // in that moment, after the user said stop.
      if (ACTIVE.has(task.state)) {
        try { ctx.internal?.setApproved?.(task.id, false); } catch { /* not a task the helpers know */ }
      }
      task.cancel();
      sendOk(res, { task: task.toJSON(true) });
      return true;
    }
    throw new HttpError(405, "method not allowed");
  };
}
