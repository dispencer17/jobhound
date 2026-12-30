// The task engine: every long-running piece of work (search, addrole, tailor,
// apply, cleanup) runs as a task here.
//
// A task is a pipeline that may PAUSE for the user — "which of these skills
// do you have?", "here's the filled application, OK to submit?". The app
// shows whatever the task is waiting on and answers with
// POST /api/tasks/:id/input. The pipeline code just awaits task.wait(...), so
// a pause costs nothing but a pending promise.
//
// WHERE STATE LIVES
// The task itself is a row in the `tasks` table (so a finished result
// survives a restart and the app can still collect it); the files it produced
// are in <data>/tasks/<id>/. Deliverables are also copied into the documents
// store under tailored/<outputFolder>/, which is where the app lists them.
//
// A task that was in flight when the process died is marked failed, not
// silently resumed: half an application is not something to replay blind.
//
// NO MODULE STATE
// Nothing here is created at import time. createEngine() builds one engine
// with its own tasks, queue and counters from what it is given, so tests (and
// two engines in one process) never share anything.
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { runInTask } from "./scope.mjs";

// How many tasks of each kind may run at once. apply is 1 because there is
// one browser; search is 1 because two runs would add the same roles twice.
export const LIMITS = Object.freeze({ apply: 1, tailor: 2, cleanup: 1, addrole: 3, search: 1, people: 2, signals: 2 });

const KEEP = 60;            // tasks kept (in memory, in the table and on disk)
const SAVE_MS = 250;        // a changed task is written at most this long after the change
const RETRY_MS = 1000;      // a save that failed is tried again after this long…
const SAVE_RETRIES = 3;     // …at most this many times in a row
const EMIT_MS = 200;        // at most one "task" event per task per this long (state changes excepted)
const ACTIVE = new Set(["queued", "running", "waiting"]);

// A task id is also a folder name (<data>/tasks/<id>) and a URL segment.
const SAFE_ID = /^[\w-]+$/;
const KIND_NAME = /^[a-z][a-z0-9_-]*$/i;
// The shape of an id this engine makes itself: <kind>-<time>-<six hex digits>.
// Only a folder with such a name is ever deleted as "a leftover task folder".
const MADE_ID = /^[a-z][a-z0-9_-]*-[0-9a-z]+-[0-9a-f]{6}$/i;

const RESTARTED = "Job Hound restarted while this was in progress. Nothing was submitted after that point — start it again from the app.";

const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);

// Local calendar date (YYYY-MM-DD) — folder names a person reads should match
// the day they made the request, not the UTC day.
export const localDay = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export const slug = s => String(s || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
  .replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase().slice(0, 40) || "x";

const MIME = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  html: "text/html; charset=utf-8", json: "application/json", md: "text/markdown; charset=utf-8",
  png: "image/png", jpeg: "image/jpeg", jpg: "image/jpeg", pdf: "application/pdf", txt: "text/plain; charset=utf-8"
};
// Own keys only: a file called "constructor" must get a media type, not the
// function every object carries under that name.
export const mimeOf = name => {
  const ext = String(name).split(".").pop().toLowerCase();
  return Object.hasOwn(MIME, ext) ? MIME[ext] : "application/octet-stream";
};

export class TaskCancelled extends Error { constructor() { super("cancelled"); this.cancelled = true; } }

// Names Windows routes to a device instead of a file, with or without an
// extension: bytes written to "NUL.txt" are thrown away and reading "CON"
// waits for the keyboard. (The same list the documents store refuses.)
const RESERVED_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)$/i;
// Long enough for "First Last - Cover letter - Some Company Name.docx", short
// enough that the full path stays usable by other programs on Windows.
const MAX_FILE_NAME = 120;

/**
 * A name from a pipeline (often built from a person's or a company's name) →
 * a name that is one ordinary file directly inside a folder, on every
 * platform. → "" when nothing usable is left.
 */
export function safeFileName(name) {
  // Separators, the characters Windows cannot store and control characters
  // become "-". Windows also drops trailing dots and spaces by itself, so the
  // name on record would not be the name on disk — they go here instead.
  let safe = String(name ?? "").toWellFormed()
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, "-")
    .replace(/^\s+|[\s.]+$/g, "");
  safe = shortened(safe);
  // Checked after the cut, which can itself leave a device name ("con", 130
  // spaces, "x.txt" → "con.txt"). And cut once more with the "_" in front:
  // the result must come out of this function unchanged when it is put in
  // again, because that is how load() recognises a name addFile recorded — a
  // name one character over the limit would be cut differently the second
  // time, and the file would vanish from its task after a restart.
  if (RESERVED_NAME.test(safe.split(".")[0].replace(/[\s.]+$/, ""))) safe = shortened(`_${safe}`);
  return safe;
}

// At most MAX_FILE_NAME characters, keeping the extension.
function shortened(name) {
  if (name.length <= MAX_FILE_NAME) return name;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : "";
  let stem = name.slice(0, MAX_FILE_NAME - ext.length);
  if (/[\ud800-\udbff]$/.test(stem)) stem = stem.slice(0, -1);      // not half an emoji at the cut
  return stem.replace(/[\s.]+$/, "") + ext;
}

// What the app shows as task.error must be a sentence, whatever was thrown —
// and working it out must never throw in turn: that would leave the task
// "running" for good, with its slot taken.
function reasonOf(err) {
  try {
    if (typeof err === "string" && err.trim()) return err;
    const message = err?.message;
    if (typeof message === "string" && message.trim()) return message;
    if (err !== null && err !== undefined && typeof err !== "object" && typeof err !== "function") return String(err);
  } catch { /* an object that will not even describe itself */ }
  return "The task failed without saying why.";
}

// Options as echoed back to the app, sent over SSE and stored in the row —
// never the uploaded document bytes, never the user's own details. Every
// viewer of a task sees these, paired phones included, so the apply
// preferences (they name the user's files), the cover letter's text and the
// recent searches and posts the user typed or pasted stay out too: the app never reads them back.
function publicOptions(o) {
  const { docs, profile, applicant, skillFacts, roles, prefs, coverLetterText, searches, pasted, ...rest } = isObject(o) ? o : {};
  return rest;
}

/**
 * One task. Created by engine.start() (or engine.load()), never directly: it
 * needs the engine's `host` to save itself and announce its changes.
 */
export class Task {
  #host;
  #cost = 0;
  #lastSince = 0;
  #retries = 0;             // failed saves in a row (see save)

  constructor({ id, kind, job, options = {} }, host) {
    this.#host = host;
    const born = host.now();
    this.id = id || `${kind}-${born.getTime().toString(36)}-${randomBytes(3).toString("hex")}`;
    this.kind = kind;
    const j = isObject(job) ? job : {};
    this.job = { id: j.id || "", company: j.company || "", role: j.role || "", link: j.link || "" };
    this.options = options;
    this.state = "queued";
    this.phase = "queued";
    this.createdAt = born.toISOString();
    this.updatedAt = this.createdAt;
    this.progress = [];
    this.waiting = null;      // { type, ...payload, since }
    this.result = null;       // pipeline-specific
    this.error = "";
    this.files = [];          // [{name, kind, mime, size, label, docPath?}]
    this.outputFolder = "";   // folder name under tailored/ in the documents store
    this.dir = path.join(host.tasksDir, this.id);
    this.ac = new AbortController();
    this._waiter = null;
    this._saveT = null;
    this._unsaved = false;    // the last try to write the row failed (see save and engine.flush)
  }

  get signal() { return this.ac.signal; }

  // Pipelines write `task.costUsd += r.costUsd`. A provider on a subscription
  // may report no cost at all, and `total += undefined` is NaN — which would
  // then swallow every real amount added after it. Anything that is not a
  // number is ignored, so the total stays what was actually reported.
  get costUsd() { return this.#cost; }
  set costUsd(value) { if (typeof value === "number" && Number.isFinite(value)) this.#cost = value; }

  #stamp() { return this.#host.now().toISOString(); }

  // Add a progress line without announcing it; the caller announces once.
  #record(line) {
    const entry = { t: this.#stamp(), line: String(line).slice(0, 300) };
    this.progress.push(entry);
    if (this.progress.length > 200) this.progress.splice(0, this.progress.length - 200);
    this.#host.log(`   [${this.id}] ${entry.line}`);
  }

  // For the moments the app must not miss or see late (finished, failed,
  // cancelled): written to the database now, then announced now.
  #commit() {
    this.updatedAt = this.#stamp();
    // Its own set of tries: a task that used them up on progress lines while
    // the database was busy must not go without for the one write that
    // decides what a restart will say about it.
    this.#retries = 0;
    this.save();
    this.#host.notify(this, true);
  }

  log(line) { this.#record(line); this.touch(); }

  setPhase(phase, line) { this.phase = phase; if (line) this.#record(line); this.touch(); }

  /**
   * Something changed: save soon and tell the listeners (soon, or now when
   * the STATE changed).
   *
   * The save timer runs from the first unsaved change and is not pushed back
   * by later ones. Restarted on every line, a pipeline that logged more
   * often than every 250 ms would not be saved until it went quiet.
   */
  touch(stateChanged = false) {
    this.updatedAt = this.#stamp();
    if (!this._saveT) {
      this._saveT = setTimeout(() => this.save(), SAVE_MS);
      this._saveT.unref?.();        // a pending save must not keep the process alive
    }
    this.#host.notify(this, stateChanged);
  }

  /**
   * Pause until the user answers. `type` names what's being asked; the app
   * renders it. Resolves with the user's input object.
   */
  wait(type, payload = {}) {
    // A branch of a pipeline can outlive it (it raced two things, or one of
    // several parallel steps failed). Its question must not bring a finished
    // task back to life as "waiting": nobody would ever collect the answer.
    if (this.ac.signal.aborted || !ACTIVE.has(this.state)) return Promise.reject(new TaskCancelled());
    // One question at a time. The apply agent can call two of its tools at
    // once; a second waiter used to replace the first without a word, and the
    // first caller — and the task's slot — then waited for ever. The second
    // caller is told instead, and can ask again.
    if (this._waiter) {
      return Promise.reject(new Error(`The user is still answering an earlier question (${this._waiter.type}). Ask again once that one is answered.`));
    }
    // `since` is the question's name (see provide). A pipeline that asks again
    // straight after an answer does so within the same millisecond, and two
    // questions with one name could not be told apart — so it never repeats.
    const ms = Math.max(this.#host.now().getTime(), this.#lastSince + 1);
    this.#lastSince = ms;
    // The waiter is in place BEFORE the question is announced, so a listener
    // that answers from inside the event finds something to answer.
    const answer = new Promise((resolve, reject) => { this._waiter = { type, resolve, reject }; });
    this.state = "waiting";
    // type and since last: a payload that happens to carry a field of the same
    // name must not rename the question the answer is checked against.
    this.waiting = { ...payload, type, since: new Date(ms).toISOString() };
    this.#record(`waiting for you: ${type}`);
    this.touch(true);
    return answer;
  }

  /** Called by POST /api/tasks/:id/input. */
  provide(input) {
    if (!this._waiter) throw new Error("this task isn't waiting for input");
    if (input?.type && input.type !== this._waiter.type) throw new Error(`task is waiting for ${this._waiter.type}, not ${input.type}`);
    // An answer names the question it answers (its `since`); one meant for an
    // earlier question must never be applied to the current one.
    if (input?.since && this.waiting?.since && input.since !== this.waiting.since)
      throw new Error("that answer was for an earlier question — this one is still open");
    const w = this._waiter;
    this._waiter = null;
    this.waiting = null;
    this.state = "running";
    this.#record(`got your ${w.type}`);
    this.touch(true);
    w.resolve(input || {});
  }

  /**
   * Save a produced file into the task folder, and mirror deliverables into
   * the documents store at tailored/<outputFolder>/<name>.
   */
  addFile({ name, kind, data, label = "", mirror = true } = {}) {
    // Whatever the name was built from, it can only ever be one ordinary file
    // directly inside this task's folder (see safeFileName).
    const safe = safeFileName(name);
    if (!safe) throw new Error("A task file needs a file name.");
    let bytes;
    if (typeof data === "string") bytes = Buffer.from(data, "utf8");
    else if (data instanceof Uint8Array) bytes = data;
    else throw new TypeError(`addFile needs the bytes of ${safe} (a Buffer, a Uint8Array or a string).`);

    fs.writeFileSync(path.join(this.dir, safe), bytes);
    const meta = { name: safe, kind, mime: mimeOf(safe), size: bytes.length, label };
    if (mirror && this.outputFolder && this.#host.documents) {
      const docPath = `tailored/${this.outputFolder}/${safe}`;
      // The task's own copy is already written and is what the app downloads.
      // A copy that could not be made (a folder name the documents store
      // refuses, a full disk, the old copy open in Word) is worth a line on
      // the task, not a failed tailoring run.
      try {
        this.#host.documents.put(docPath, bytes);
        meta.docPath = docPath;
      } catch (e) { this.#record(`couldn't copy ${safe} to your documents: ${e?.message || e}`); }
    }
    this.files = [...this.files.filter(f => f.name !== safe), meta];
    this.touch();
    return meta;
  }

  filePath(name) {
    const f = this.files.find(x => x.name === name);
    return f ? path.join(this.dir, f.name) : null;
  }

  /** Engine use: a slot is free and the pipeline is about to run. */
  begin() {
    this.state = "running";
    this.phase = "starting";
    this.#record(`started (${this.kind})`);
    this.touch(true);
  }

  /** Engine use: the pipeline returned. */
  finish(result) {
    // The result goes into the row and to the app as JSON. One that cannot be
    // written (a BigInt, an object that points back at itself) would leave
    // the row saying "running" — reported as a crash after the next restart —
    // and break every GET of the task. The work is over either way, so the
    // task fails with a sentence instead. "Nothing" is stored as null.
    let text;
    try { text = JSON.stringify(result); }
    catch (e) { return this.fail(new Error(`The work finished, but its result could not be saved (${reasonOf(e)}).`)); }
    this.result = text === undefined ? null : result;
    this.state = "done";
    this.phase = "finished";
    this.#close();
    this.#record("finished");
    this.#commit();
  }

  /** Engine use: the pipeline threw (which is also how a cancel ends it). */
  fail(err) {
    if (err?.cancelled || this.ac.signal.aborted) { this.state = "cancelled"; this.phase = "cancelled"; this.#record("cancelled"); }
    else { this.state = "failed"; this.error = reasonOf(err); this.#record("failed: " + this.error); }
    this.#close();
    this.#commit();
  }

  // The pipeline is over, so nobody is listening for an answer any more. A
  // question it left open (it raced the question against a time limit, or
  // failed on another branch) is closed with it — otherwise a late answer
  // would flip a finished task back to "running".
  //
  // The private options go too. Only the pipeline ever read them, and the
  // task stays in memory until 59 newer ones exist: without this, every
  // finished task would keep its uploaded documents (megabytes of them) and
  // the user's details around for as long as the server runs.
  #close() {
    this.waiting = null;
    this._waiter = null;
    this.options = publicOptions(this.options);
  }

  /** Engine use: a task that was in flight when the process died. */
  interrupted() {
    this.state = "failed";
    this.error = RESTARTED;
    this.#close();
    this.updatedAt = this.#stamp();
    this.save();
  }

  cancel() {
    this.ac.abort();
    if (this._waiter) { const w = this._waiter; this._waiter = null; w.reject(new TaskCancelled()); }
    // A running pipeline ends itself on the signal (or on the rejected wait)
    // and fail() records the cancel. A queued one has no pipeline to do that.
    if (this.state === "queued") { this.state = "cancelled"; this.phase = "cancelled"; this.#close(); this.#commit(); }
  }

  /**
   * `toJSON(false)` is the summary (lists, SSE); anything else is the full
   * task. Only an explicit false gives the summary, so JSON.stringify — which
   * calls toJSON with the property name — always writes the full form.
   */
  toJSON(full = true) {
    const base = {
      id: this.id, kind: this.kind, job: this.job, state: this.state, phase: this.phase,
      createdAt: this.createdAt, updatedAt: this.updatedAt, error: this.error,
      waiting: this.waiting ? { type: this.waiting.type, since: this.waiting.since } : null,
      files: this.files, outputFolder: this.outputFolder, costUsd: Math.round(this.costUsd * 1000) / 1000,
      // The user cancelled it and the pipeline is still winding down. Only
      // then is the field there: the app never adopts such a task as the one
      // to follow, as POST /api/tasks never answers with it.
      ...(this.ac.signal.aborted && ACTIVE.has(this.state) ? { cancelRequested: true } : {})
    };
    if (full === false) return base;
    return { ...base, options: publicOptions(this.options), waiting: this.waiting, result: this.result, progress: this.progress.slice(-60) };
  }

  /**
   * Write the row now (and drop the pending timer).
   *
   * A write that fails (the database is busy, the disk is full) is tried
   * again a few times. "done" is written exactly once, at the end: without a
   * second try, one bad moment would leave the row saying "running" and the
   * next start would report a finished task as interrupted, its result gone.
   * The tries are limited so a database that stays broken is not hammered.
   */
  save() {
    clearTimeout(this._saveT);
    this._saveT = null;
    const saved = this.#host.persist(this);
    if (saved !== false) { this.#retries = 0; this._unsaved = false; return; }
    this._unsaved = true;
    if (this.#retries >= SAVE_RETRIES) return;      // given up, until a later change (or flush) saves again
    this.#retries++;
    this._saveT = setTimeout(() => this.save(), RETRY_MS);
    this._saveT.unref?.();
  }
}

/**
 * @param {object} deps
 * @param {object} deps.store       core/store.mjs (saveTask / loadTasks / deleteTask)
 * @param {object} [deps.documents] core/documents.mjs; without it nothing is mirrored
 * @param {{tasks: string}} deps.paths  core/paths.mjs result
 * @param {() => Date} [deps.now]
 * @param {(line: string) => void} [deps.log]
 * @param {boolean} [deps.taskLines]  false: a task's progress lines are kept with the task only, never
 *                                  written to `log` (the desktop app keeps the server's output in a log
 *                                  file, which must hold diagnostics, not a copy of the job search)
 * @param {Record<string, number>} [deps.limits]  per-kind overrides / extra kinds, merged over LIMITS
 * @param {object} [deps.ctx]       what every pipeline gets as its second argument; the object itself is
 *                                  kept (not a copy), so app.mjs can finish filling it in afterwards.
 *                                  setContext() does the same later.
 * @returns {EventEmitter & {start, get, list, counts, load, flush, setContext, limits}}
 */
export function createEngine({ store, documents, paths, now = () => new Date(), log = line => console.log(line), taskLines = true, limits, ctx } = {}) {
  if (!store || typeof store.saveTask !== "function" || typeof store.loadTasks !== "function" || typeof store.deleteTask !== "function") {
    throw new TypeError("createEngine needs the store (saveTask, loadTasks, deleteTask).");
  }
  if (typeof paths?.tasks !== "string" || !paths.tasks) throw new TypeError("createEngine needs paths.tasks, the tasks folder.");
  if (limits !== undefined && limits !== null && !isObject(limits)) throw new TypeError("createEngine's limits must be an object of { kind: number }.");

  const caps = Object.freeze({ ...LIMITS, ...limits });
  for (const [kind, limit] of Object.entries(caps)) {
    if (!KIND_NAME.test(kind)) throw new TypeError(`"${kind}" cannot be a task kind: the limit names must be plain words.`);
    if (!Number.isInteger(limit) || limit < 1) throw new TypeError(`The limit for "${kind}" tasks must be a whole number of 1 or more.`);
  }
  // Own keys only: "constructor" and "__proto__" are `in` every object.
  const isKind = kind => typeof kind === "string" && Object.hasOwn(caps, kind);

  const engine = new EventEmitter();
  const tasks = new Map();          // id → Task, in the order they were added
  const queue = [];                 // [{ task, pipeline }] waiting for a slot
  const feeds = new Map();          // id → { timer, dirty }: the event window per task
  // One counter per kind, built from the limits themselves. A list of kinds
  // written by hand once missed "addrole", so its counter was undefined,
  // `undefined++` made it NaN, `NaN >= 3` is false, and the limit never applied.
  const running = new Map(Object.keys(caps).map(kind => [kind, 0]));
  let context = ctx;

  // Progress goes to the log on every line a pipeline writes; a log function
  // that throws must not take the pipeline down with it.
  const say = line => { try { log(line); } catch { /* nothing useful to do */ } };

  // ── Saving ───────────────────────────────────────────────────────────────
  // → true when the row was written, false when writing failed (the task
  // tries again, see Task.save), nothing when the task is no longer ours.
  function persist(task) {
    // A pruned task can still have a timer pending, or a pipeline that logs a
    // last line; saving it would bring its row back with no folder behind it.
    if (tasks.get(task.id) !== task) return undefined;
    try {
      store.saveTask(task.id, {
        kind: task.kind, state: task.state, job_id: task.job.id || null,
        // The full progress, not just the 60 lines toJSON shows.
        json: { ...task.toJSON(true), progress: task.progress },
        created_at: task.createdAt, updated_at: task.updatedAt
      });
      return true;
    } catch (e) {
      say(`couldn't save task ${task.id}: ${e?.message || e}`);
      return false;
    }
  }

  // ── Events ───────────────────────────────────────────────────────────────
  // A listener may change a task from inside the event (answer its question,
  // cancel it), which announces again. Sent straight away, that second event
  // would reach the remaining listeners BEFORE the first one — the SSE hub
  // would hear "running" and then a stale "waiting", and every open app would
  // show a question nobody can answer. So an event raised during delivery
  // waits its turn: every listener hears every event, in the order it happened.
  const outbox = [];
  let delivering = false;

  function announce(task) {
    outbox.push(task.toJSON(false));
    if (delivering) return;
    delivering = true;
    try {
      while (outbox.length) {
        const summary = outbox.shift();
        // One by one rather than emit(): a listener that throws (a broken SSE
        // connection) must not surface inside a pipeline's task.log(), and
        // must not stop the listeners after it.
        for (const listener of engine.rawListeners("task")) {
          try { listener.call(engine, summary); }
          catch (err) { say(`tasks: a "task" listener failed: ${err?.message || err}`); }
        }
      }
    } finally { delivering = false; }
  }

  // The apply agent logs every tool call; unthrottled, each line would be an
  // SSE frame to every open tab and phone. So after an event a task has a
  // quiet window: changes inside it are folded into ONE event when it ends.
  // A state change is the exception — a question for the user, or "done",
  // goes out at once (and starts a fresh window).
  function notify(task, immediate) {
    if (tasks.get(task.id) !== task) return;
    let feed = feeds.get(task.id);
    if (feed && !immediate) { feed.dirty = true; return; }
    if (feed) clearTimeout(feed.timer);
    else feeds.set(task.id, feed = { timer: null, dirty: false });
    const mine = feed;
    mine.dirty = false;
    mine.timer = setTimeout(() => {
      feeds.delete(task.id);
      if (mine.dirty) notify(task, false);
    }, EMIT_MS);
    mine.timer.unref?.();
    announce(task);
  }

  const host = { tasksDir: paths.tasks, documents, now: () => new Date(now()), log: taskLines === false ? () => {} : say, persist, notify };

  // ── Scheduling ───────────────────────────────────────────────────────────
  function list() {
    // Newest first. Reversed before the (stable) sort so that two tasks
    // created in the same millisecond still come out newest first.
    return [...tasks.values()].reverse().sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  }

  function forget(task) {
    tasks.delete(task.id);
    clearTimeout(task._saveT);
    task._saveT = null;
    const feed = feeds.get(task.id);
    if (feed) { clearTimeout(feed.timer); feeds.delete(task.id); }
    try { fs.rmSync(task.dir, { recursive: true, force: true }); } catch { /* best effort: a file in it may be open */ }
    try { store.deleteTask(task.id); } catch (e) { say(`couldn't remove old task ${task.id}: ${e?.message || e}`); }
  }

  // Keep every task still in progress, and the KEEP that ENDED most recently;
  // the rest go — folder and row.
  //
  // Keeping the newest by the time they STARTED went wrong. An application
  // that waited an hour for its review while 60 other tasks came and went was
  // then the oldest task at the moment it finished, and was deleted in the
  // same tick: the app heard "done" and got "no such task" when it asked for
  // the result. The same happened to the first results of any backlog longer
  // than KEEP. A finished task's updatedAt is when it ended (or was last
  // touched by a straggler), so that is what decides.
  function prune() {
    const ended = [...tasks.values()].filter(task => !ACTIVE.has(task.state));
    if (ended.length <= KEEP) return;
    // Reversed before the (stable) sort: of two that ended in the same
    // millisecond, the one added later is kept.
    ended.reverse().sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
    for (const task of ended.slice(KEEP)) forget(task);
  }

  function pump() {
    for (let i = 0; i < queue.length; i++) {
      const { task, pipeline } = queue[i];
      if (task.state === "cancelled") { queue.splice(i--, 1); continue; }
      const kind = task.kind;
      if (running.get(kind) >= caps[kind]) continue;
      queue.splice(i--, 1);
      running.set(kind, running.get(kind) + 1);
      task.begin();
      Promise.resolve()
        .then(() => runInTask(task, () => pipeline(task, context)))
        // A pipeline that returns its result after a cancel ends "done" with
        // that result, on purpose: cancel only asks, and if the work (an
        // application, say) went through anyway the app has to be told.
        .then(res => { if (task.state !== "cancelled") task.finish(res); })
        .catch(err => task.fail(err))
        .finally(() => { running.set(kind, running.get(kind) - 1); prune(); pump(); })
        // Nothing above should throw. If it ever does, it is a line in the
        // log, not an unhandled rejection that takes the whole server down.
        .catch(err => say(`tasks: ${task.id} did not end cleanly: ${reasonOf(err)}`));
    }
  }

  /**
   * Register a task and run `pipeline(task, ctx)` when a slot for its kind is
   * free. The pipeline returns the result object (or throws). → the Task
   */
  engine.start = (kind, given, pipeline) => {
    if (!isKind(kind)) {
      const err = new Error(`unknown task kind "${kind}" (the kinds are ${Object.keys(caps).join(", ")})`);
      err.code = "UNKNOWN_TASK_KIND";
      err.status = 400;
      throw err;
    }
    if (typeof pipeline !== "function") throw new TypeError(`Starting a "${kind}" task needs its pipeline function.`);
    const { job, options } = isObject(given) ? given : {};
    // A copy, so the caller's object is not changed. The pipelines read the
    // job from task.options.job (it carries more than the four fields kept on
    // task.job), so it is put there when the caller left it out.
    const opts = { ...(isObject(options) ? options : {}) };
    if (opts.job === undefined) opts.job = isObject(job) ? job : {};

    const task = new Task({ kind, job, options: opts }, host);
    // Before anything else knows the task: if the folder cannot be made, the
    // caller gets the error and no half-registered task is left behind.
    fs.mkdirSync(task.dir, { recursive: true });
    tasks.set(task.id, task);
    queue.push({ task, pipeline });
    pump();
    task.save();
    // begin() announced it if it got a slot; a task left in the queue is announced here.
    if (task.state === "queued") notify(task, true);
    return task;
  };

  /** What every pipeline receives as its second argument (the app's ctx). */
  engine.setContext = ctx => { context = ctx; };

  engine.get = id => tasks.get(id) || null;

  engine.list = list;

  engine.counts = () => {
    const all = [...tasks.values()];
    return {
      running: all.filter(t => t.state === "running" || t.state === "queued").length,
      waiting: all.filter(t => t.state === "waiting").length
    };
  };

  /**
   * Read the tasks table at startup; mark anything that was mid-flight as
   * failed. → how many tasks were loaded
   */
  engine.load = () => {
    let n = 0;
    const rows = store.loadTasks();
    for (const row of rows) {
      try {
        if (tasks.has(row.id)) continue;       // already live in this process
        // The id becomes a folder name that pruning deletes. A damaged or
        // hand-edited row must never make that folder "..".
        if (typeof row.id !== "string" || !SAFE_ID.test(row.id)) { say(`tasks: skipped the task row "${row.id}" — that is not a task id`); continue; }
        const j = row.json;
        if (!isObject(j)) { say(`tasks: skipped the task row "${row.id}" — it does not hold a task`); continue; }
        const text = (...values) => values.find(v => typeof v === "string" && v) || "";
        // publicOptions: a row written by hand or by an older version may
        // carry the private options; a finished task has no use for them.
        const task = new Task({ id: row.id, kind: text(j.kind, row.kind), job: j.job, options: publicOptions(j.options) }, host);
        Object.assign(task, {
          state: text(j.state, row.state), phase: text(j.phase),
          createdAt: text(j.createdAt, row.created_at) || task.createdAt,
          updatedAt: text(j.updatedAt, row.updated_at) || task.updatedAt,
          progress: Array.isArray(j.progress) ? j.progress : [], result: j.result ?? null, error: text(j.error),
          // GET /api/tasks/:id/files/:name serves whatever filePath() answers
          // from this list. A name that addFile could not have produced (a
          // damaged or hand-edited row) is dropped, so it can never point
          // outside the task's folder.
          files: (Array.isArray(j.files) ? j.files : []).filter(f => isObject(f) && typeof f.name === "string" && safeFileName(f.name) === f.name),
          outputFolder: text(j.outputFolder), costUsd: Number(j.costUsd) || 0
        });
        tasks.set(task.id, task);
        if (ACTIVE.has(task.state)) task.interrupted();
        n++;
      } catch (e) { say(`tasks: skipped the task row "${row?.id}" — ${e?.message || e}`); }
    }
    prune();
    sweep(rows);
    return n;
  };

  // Deleting a pruned task's folder is best effort — Windows refuses while a
  // file in it is open — and its row is gone by then, so nothing would ever
  // try again. These folders hold copies of the user's resume, so at startup
  // every task folder that no row knows about is removed. A folder that has a
  // row is never touched, even a row this engine could not use; neither is
  // anything whose name is not shaped like an id this engine makes (MADE_ID) —
  // a recursive delete must never land on a folder somebody else put here.
  function sweep(rows) {
    const known = new Set(rows.map(row => String(row.id).toLowerCase()));
    let entries;
    try { entries = fs.readdirSync(paths.tasks, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || !MADE_ID.test(entry.name)) continue;
      if (tasks.has(entry.name) || known.has(entry.name.toLowerCase())) continue;
      try {
        fs.rmSync(path.join(paths.tasks, entry.name), { recursive: true, force: true });
        say(`tasks: removed the leftover folder of ${entry.name}`);
      } catch { /* still open somewhere: the next start tries again */ }
    }
  }

  /**
   * Write every task that is waiting for its save timer — or whose last save
   * failed, tries used up or not: this is its last chance before a restart
   * reads the row — and send every event that is waiting for its window. For
   * shutdown, before the database closes.
   */
  engine.flush = () => {
    for (const task of tasks.values()) if (task._saveT || task._unsaved) task.save();
    for (const [id, feed] of feeds) {
      clearTimeout(feed.timer);
      feeds.delete(id);
      const task = tasks.get(id);
      if (feed.dirty && task) announce(task);
    }
  };

  engine.limits = caps;

  return engine;
}
