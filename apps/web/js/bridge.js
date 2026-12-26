// Agent tasks on Job Hound's own server — the computer the app was loaded
// from. The server is the agent's hands: it tailors documents, fills in
// applications in a real browser on that computer, reads postings and runs
// the search. Any open window (the computer's browser, or a paired phone) can
// start a task and follow it; the task belongs to the server, not to the
// window that started it.
//
// This module keeps the names the rest of the app already uses (bridgeHealth,
// bridgeCan, createTask, getTask, …) over js/api.js, which does the talking.
// Nothing here runs at import time.
import { api, serverHealth, serverCan, connectionState, NOT_LET_IN_HERE } from "./api.js";

const enc = encodeURIComponent;
const ACTIVE = new Set(["queued", "running", "waiting"]);

/** What the server says about itself, or null when it can't be reached, this
 *  phone isn't paired, or this window on the computer isn't let in (api.js
 *  treats `{ needsPairing }` and `{ locked }` as unavailable).
 *  Cached for 15 s; pass true to ask again now. */
export function bridgeHealth(force = false) { return serverHealth(force); }

/** True when the server is reachable, this device may use it, and it offers
 *  `cap` (a task kind such as "tailor", or "tasks"). */
export function bridgeCan(cap = "tasks", force = false) { return serverCan(cap, force); }

/**
 * Whether agent work can start from this window, and if not, why:
 *   { ok: true, health }                      — go ahead
 *   { ok: false, reason: "unpaired" }         — this phone has to be paired first
 *   { ok: false, reason: "locked" }           — this window on the computer isn't let in (any more)
 *   { ok: false, reason: "closing" }          — Job Hound is shutting down
 *   { ok: false, reason: "unreachable" }      — the computer can't be reached
 */
export async function agentAvailability(force = false) {
  const health = await serverHealth(force);
  if (health) return { ok: true, health, reason: "ok" };
  const s = connectionState();
  const reason = s === "unpaired" || s === "locked" || s === "closing" ? s : "unreachable";
  return { ok: false, health: null, reason };
}

/** Where a device that isn't paired goes to pair. */
export const PAIR_URL = "/pair";

/** One plain sentence (HTML, nothing from outside in it) for a window that
 *  can't reach the agent right now. `queued` says the work waits meanwhile. */
export function unavailableSentence(reason, { queued = false } = {}) {
  if (reason === "unpaired") {
    return `This device isn't paired with Job Hound yet. <a href="${PAIR_URL}">Pair this device</a> with the code shown on the computer Job Hound runs on (Agent → Phones and other computers → Pair a device), then try again.`;
  }
  // A window on the computer that Job Hound did not let in, or no longer does
  // (its pass ran out or was lost): only Job Hound itself can open it again.
  if (reason === "locked") return NOT_LET_IN_HERE;
  if (reason === "closing") {
    return `Job Hound is closing on your computer.${queued ? " This waits in the queue and starts when it is running again." : " Start it again there, then try again."}`;
  }
  return `Can't reach Job Hound on your computer.${queued ? " This waits in the queue and starts as soon as it is running there again." : " Check that it is running there, then try again."}`;
}

// ---------- tasks ----------
/**
 * Start a task: { task, already }. Job Hound starts nothing when one of the
 * same kind is already under way — a search, or a tailor, apply or add-role
 * step on the same role — and answers with that task and `already: true`
 * (200, not 202). That is not an error: follow the task it names, as every
 * other window does. A server that doesn't send the flag starts a new task,
 * and `already` is simply false.
 */
export async function startTaskReply(body) {
  const j = await api("/api/tasks", { body });
  if (!j?.task?.id) throw new Error("Job Hound didn't say which task it started. Try again.");
  return { task: j.task, already: j.already === true };
}
/** The task only, started or already under way (see startTaskReply). */
export const createTask = body => startTaskReply(body).then(r => r.task);
/** The same as createTask, under a second name. */
export const startTask = createTask;
export const getTask = id => api(`/api/tasks/${enc(id)}`).then(j => j.task);
export const listTasks = () => api("/api/tasks").then(j => (Array.isArray(j.tasks) ? j.tasks : []));
export const sendInput = (id, input) => api(`/api/tasks/${enc(id)}/input`, { body: input }).then(j => j.task);
export const cancelTask = id => api(`/api/tasks/${enc(id)}/cancel`, { method: "POST" }).then(j => j.task);

/** A file the task produced, as a Blob. To show one, hand the browser a blob:
 *  address made from it: the browser loading the /api address by itself would
 *  go without this window's page token, and Job Hound would refuse it. */
export function fetchTaskFile(id, name) {
  return api(`/api/tasks/${enc(id)}/files/${enc(name)}`, { blob: true });
}

export const isActiveTask = t => !!t && ACTIVE.has(t.state);

/** The task of this kind (for `jobId` when given) that is under way, or null.
 *  The same rule as the server's answer to a second start: one that is
 *  running or waiting on the user, newest first; failing that, the oldest
 *  queued one, which is the next to start. A search the scheduler queued
 *  behind a running one is not the run the user is waiting for. A task the
 *  user cancelled that is still winding down (`cancelRequested`) is never
 *  the answer: a restart right after a cancel starts afresh. */
export async function findActiveTask(kind, jobId = "") {
  const list = await listTasks();
  const stamp = t => String(t.createdAt || "");
  const active = list.filter(t => t && t.kind === kind && ACTIVE.has(t.state) && t.cancelRequested !== true && (!jobId || t.job?.id === jobId));
  const underWay = active.filter(t => t.state !== "queued").sort((a, b) => stamp(b).localeCompare(stamp(a)));
  const queued = active.filter(t => t.state === "queued").sort((a, b) => stamp(a).localeCompare(stamp(b)));
  return underWay[0] || queued[0] || null;
}

/** The server no longer has this task (it answered 404 "no such task"). */
export function isLostTask(err) {
  return !!err && (err.status === 404 || /no such task/i.test(String(err.message || "")));
}

/** The request never got an answer about the work (Job Hound not running,
 *  closing, this phone not paired, or this window not let in): worth trying
 *  again later, not a failure of the work. */
export function isConnectionError(err) {
  return !!err && (err.status === 0 || err.status === 503 || !!err.needsPairing || !!err.locked);
}

/** The task was in progress when Job Hound restarted; the server says so in
 *  its own sentence, which is shown as it is. */
export function wasInterrupted(t) {
  return !!t && t.state === "failed" && /restarted/i.test(String(t.error || ""));
}
