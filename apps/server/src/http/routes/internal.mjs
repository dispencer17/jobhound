// The internal routes: how this server's OWN child processes talk back to it.
//
// While the apply agent drives the browser, two helpers run beside it as
// separate programs: the human-in-the-loop tool server (it has to ask the user
// things and wait for the answer) and the browser gate proxy (it has to know
// whether the user has approved the application before it lets a submit
// through). Both reach the task they belong to through these two addresses:
//
//   POST /internal/tasks/:id/tool      { name, args }  →  { ok: true, text }
//   GET  /internal/tasks/:id/approved                  →  { ok: true, approved }
//
// WHO MAY CALL
// Only a program on this computer (the socket is loopback AND the request
// names this machine, so traffic a tunnel forwards from a phone never counts),
// and only with the bearer token minted for that one task. The model never
// sees the token: it is handed to the helper programs in their environment.
//
// Every refusal is the same 404. A caller without the token must not be able
// to tell a task that exists from one that does not, or a wrong token from a
// missing one.
//
// SELF-CONTAINED
// This file checks its own callers and writes its own errors, so it gives the
// same answers whether the server's router calls it or a test does.
import { randomBytes } from "node:crypto";
import { HttpError, sendOk, sendError, readJson, isLoopbackAddress, isLoopbackHost, safeEqual, bearerOf } from "../util.mjs";

// A task id is also a folder name and a URL segment (see tasks/engine.mjs).
const TASK_ID = /^[\w-]+$/;
const ROUTE = /^\/internal\/tasks\/([\w-]+)\/(tool|approved)$/;
// A tool call carries a question or a short report, never a document.
const MAX_TOOL_BODY = 4 * 1024 * 1024;
const NOTHING_HERE = "There is nothing at that address.";

const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);

// A sentence for whatever a tool handler threw. The helper program hands it to
// the agent as the tool's error text, so it must always be text.
function reasonOf(err) {
  try {
    if (typeof err === "string" && err.trim()) return err.trim();
    if (typeof err?.message === "string" && err.message.trim()) return err.message.split("\n")[0].trim();
  } catch { /* an error that will not describe itself */ }
  return "That step failed without saying why.";
}

export function createInternal() {
  const tokens = new Map();       // task id → bearer token
  const tools = new Map();        // task id → fn(name, args) → Promise<string>
  const approved = new Set();     // task ids the user has approved for submitting
  // Compared against when a task has no token, so an unknown task takes the
  // same path (and the same time) through the check as a wrong token does.
  const decoy = randomBytes(32).toString("hex");

  const checkId = taskId => {
    if (typeof taskId !== "string" || !TASK_ID.test(taskId)) throw new TypeError("An internal route needs the id of a task.");
    return taskId;
  };

  /** The token for one task. Minted on the first call, the same on every later one. */
  function tokenFor(taskId) {
    checkId(taskId);
    let token = tokens.get(taskId);
    if (!token) {
      token = randomBytes(32).toString("hex");
      tokens.set(taskId, token);
    }
    return token;
  }

  /**
   * `fn(name, args, signal)` answers the task's tool calls with the text the
   * agent should read. `signal` fires if the caller hangs up before the answer.
   */
  function registerTool(taskId, fn) {
    checkId(taskId);
    if (typeof fn !== "function") throw new TypeError("registerTool needs the function that answers the task's tool calls.");
    tools.set(taskId, fn);
  }

  // Only a real `true` approves. Anything else — undefined, "yes", 1 — withdraws
  // it, so a slip in a caller can never read as the user's go-ahead.
  function setApproved(taskId, value) {
    checkId(taskId);
    if (value === true) approved.add(taskId);
    else approved.delete(taskId);
  }

  const isApproved = taskId => approved.has(taskId);

  /** The task is over: its token stops working and nothing about it is kept. */
  function release(taskId) {
    tokens.delete(taskId);
    tools.delete(taskId);
    approved.delete(taskId);
  }

  function authorised(req, taskId) {
    const expected = tokens.get(taskId);
    const given = bearerOf(req);
    // Both comparisons always run; the order of the checks says nothing about which one failed.
    const matches = safeEqual(given, expected || decoy);
    return Boolean(expected) && Boolean(given) && matches;
  }

  async function answer(req, res, pathname) {
    // The socket must be this computer talking to itself, and the request must
    // say so too: a tunnel that forwards a phone's traffic also arrives from
    // loopback, but under the tunnel's host name.
    if (!isLoopbackAddress(req.socket?.remoteAddress) || !isLoopbackHost(req.headers?.host)) throw new HttpError(404, NOTHING_HERE);
    const m = ROUTE.exec(pathname);
    if (!m || !authorised(req, m[1])) throw new HttpError(404, NOTHING_HERE);
    const [, taskId, action] = m;

    if (action === "approved") {
      if (req.method !== "GET") throw new HttpError(405, "That address only answers GET requests.");
      sendOk(res, { approved: approved.has(taskId) });
      return;
    }

    if (req.method !== "POST") throw new HttpError(405, "That address only answers POST requests.");
    const fn = tools.get(taskId);
    // The token is good but nothing is listening: the task has not set its
    // tools up yet, or has already finished with them.
    if (!fn) throw new HttpError(409, "That task is not taking tool calls right now.");

    const body = await readJson(req, MAX_TOOL_BODY);
    if (!isObject(body) || typeof body.name !== "string" || !body.name.trim()) {
      throw new HttpError(400, "A tool call needs the tool's name.");
    }
    if (body.args !== undefined && body.args !== null && !isObject(body.args)) {
      throw new HttpError(400, "A tool call's arguments must be an object.");
    }

    // The answer may be hours away: "ask the user" waits for a person. Nothing
    // on this request is allowed to give up on a timer in the meantime.
    req.setTimeout?.(0);
    res.setTimeout?.(0);
    req.socket?.setTimeout?.(0);
    // A helper that died without closing the socket is noticed by the
    // operating system's keep-alive instead of being waited on for ever.
    req.socket?.setKeepAlive?.(true, 60000);

    // The handler is told when this caller gives up: the helper hung up (its
    // agent stopped waiting, or it died) before the answer was written. An
    // approval that arrives after that must not open anything for a call
    // nobody is waiting on any more; the handler decides what that means, and
    // a retry that joins the same open question comes with a signal of its
    // own. A connection closing AFTER the answer is not giving up.
    const gaveUp = new AbortController();
    const onClose = () => { if (!res.writableEnded) gaveUp.abort(); };
    res.on?.("close", onClose);

    let text;
    try { text = await fn(body.name.trim(), body.args || {}, gaveUp.signal); }
    finally { res.off?.("close", onClose); }
    // The helper may have gone away while the user was thinking.
    if (res.destroyed || res.writableEnded) return;
    sendOk(res, { text: typeof text === "string" ? text : text === undefined || text === null ? "" : String(text) });
  }

  /** → true when the request was for an internal address (and has been answered). */
  async function handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== "/internal" && !pathname.startsWith("/internal/")) return false;
    try {
      await answer(req, res, pathname);
    } catch (err) {
      if (res.headersSent || res.destroyed) { res.destroy?.(); return true; }
      const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
      sendError(res, status, reasonOf(err));
    }
    return true;
  }

  // `port` is filled in by app.mjs once the loopback listener is up; the apply
  // pipeline reads it to build the two addresses above. `url` (and its other
  // name, `baseUrl`) is the listener's own address ("http://127.0.0.1:8787",
  // or "http://[::1]:8787" for a listener on IPv6 only), filled in beside it:
  // the pipeline uses it when it is set and builds 127.0.0.1:<port> when not.
  return { port: 0, url: "", baseUrl: "", tokenFor, registerTool, setApproved, isApproved, release, handle };
}
