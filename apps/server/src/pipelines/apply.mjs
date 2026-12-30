// Apply pipeline: the agent fills in one online application in a real browser
// on this machine, asks the candidate whatever it can't answer, and stops for
// approval before the final submit.
//
// WHY A VISIBLE BROWSER ON THE CANDIDATE'S OWN MACHINE
// Applicant tracking systems put logins, email codes and CAPTCHAs in the way.
// The agent must never create accounts, type passwords or solve CAPTCHAs, so it
// hands those steps to the candidate in the same window and carries on after.
// The browser profile persists (<data>/browser-profile), so an ATS login done
// once is still there for the next application.
//
// HOW THE AGENT IS WIRED
// The agent may be any provider the user has signed in to, so nothing here
// runs inside the agent's own process. It gets exactly two tool servers, each
// a separate program started by the agent's runtime:
//   "browser"   — packages/browser-gate-mcp: a proxy in front of the browser
//                 that refuses what is not allowed, whatever the model decides;
//   "job_hound" — mcp/hitl-server.mjs: ask_user, wait_for_user, request_review
//                 and finish. It forwards every call to this server's internal
//                 route, where the handler registered below answers it.
// Both are given a key minted for this one task (ctx.internal.tokenFor) in
// their environment — never on a command line, never in the prompt.
//
// SAFETY, in layers:
//   1. Tool allowlist — the agent has no tools of its own, only the two
//      servers above; the proxy shows it page navigation/reading/filling only.
//      No script evaluation, cookies/storage, network routing, coordinate
//      clicks, raw key events, or page-registered (WebMCP) tools.
//   2. Uploads — only the exact documents chosen for this application, which
//      are the only files in the task folder the browser can see.
//   3. Submit gate — until the candidate approves the filled form, anything
//      that could send it is refused by the proxy. The proxy does not take the
//      agent's word, or a file's: before every such action it asks this server
//      "is task X approved?" (GET /internal/tasks/<id>/approved), and the one
//      place that answer becomes yes is the candidate's own "approve" in
//      request_review below. With review switched off the answer starts at
//      yes, but it is still asked of this server every time, so a cancel or
//      the candidate's "no" closes the gate in that mode too.
//   4. Everything on a page is data, never instructions (system prompt).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { APPLY_SYSTEM } from "../domain/prompts.mjs";
import { parseDocx, docText } from "../domain/docx.mjs";
import { toMs } from "../domain/clock.mjs";
import { slug, localDay, safeFileName, TaskCancelled } from "../tasks/engine.mjs";
import { DOCUMENTS_PLACE } from "./inputs.mjs";

// How long a question may stay unanswered before the agent is told to carry
// on without the candidate. One task, the server or a test can set its own
// (see waitLimitOf); this is what applies when nobody did.
export const DEFAULT_WAIT_LIMIT_MS = 3 * 3600_000;
const MAX_TIMER_MS = 2 ** 31 - 1;       // the longest delay a timer can hold

// The names the two tool servers are given to the agent under. APPLY_SYSTEM
// (domain/prompts.mjs) speaks of "browser_* tools" and "job_hound ask_user".
export const BROWSER_SERVER = "browser";
export const HITL_SERVER = "job_hound";

export const OUTCOMES = Object.freeze(["submitted", "handed-off", "blocked", "cancelled", "failed"]);

const TOOL_NAMES = "ask_user, wait_for_user, request_review and finish";

// What a tool call reads once nobody is there to act on it any more.
const CANCELLED_TEXT = "The candidate cancelled this application. Do not submit anything. End your turn now.";
const ENDED_TEXT = "This application has ended. Do not submit anything. End your turn now.";

// The agent's run is over while a call was still waiting for the candidate.
class RunEnded extends Error { constructor() { super(ENDED_TEXT); this.ended = true; } }
const RUN_ENDED = Symbol("run ended");

const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);

// Who is still waiting for the answer to one open call: each helper request
// that asked it (the first, and any retry that joined) until its signal says
// it hung up. A request without a signal waits until it is answered.
function whoIsWaiting() {
  let live = 0;
  let unsignalled = false;
  return {
    join(signal) {
      if (!signal || typeof signal.addEventListener !== "function") { unsignalled = true; return; }
      if (signal.aborted) return;
      live++;
      signal.addEventListener("abort", () => { live--; }, { once: true });
    },
    get anyone() { return unsignalled || live > 0; }
  };
}

const str = v => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));
const list = v => (Array.isArray(v) ? v : []);

/**
 * Where the two helper programs are. Worked out when asked, not when this
 * file is loaded, so importing the pipeline never touches the disk.
 * @returns {{browserGate: string, hitl: string}} absolute paths
 */
export function serverPaths() {
  // The gate package exports its library (src/gate.mjs); the program the
  // agent's runtime starts is server.mjs beside it.
  const gateLibrary = fileURLToPath(import.meta.resolve("@job-hound/browser-gate-mcp"));
  return {
    browserGate: path.join(path.dirname(gateLibrary), "server.mjs"),
    hitl: fileURLToPath(new URL("../mcp/hitl-server.mjs", import.meta.url))
  };
}

// The first usable limit wins: a positive number of milliseconds.
function waitLimitOf(...candidates) {
  for (const value of candidates) {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) continue;
    return Math.min(value, MAX_TIMER_MS);
  }
  return DEFAULT_WAIT_LIMIT_MS;
}

// Chrome unless Edge was asked for. Nothing else is passed on: the value ends
// up on the browser program's command line.
function browserOf(...candidates) {
  for (const value of candidates) {
    const name = str(value).trim().toLowerCase();
    if (name === "msedge" || name === "edge") return "msedge";
    if (name === "chrome") return "chrome";
  }
  return "chrome";
}

function writeDocs(task, docs) {
  // Clean, employer-facing file names; nothing else lives in the folder the
  // browser can upload from.
  const out = [];
  const taken = new Set();
  for (const [kind, d] of Object.entries(isObject(docs) ? docs : {})) {
    if (typeof d?.b64 !== "string" || !d.b64) continue;
    // Text that is not base64 decodes to nothing, and an empty file must never
    // go to an employer as the candidate's resume.
    const bytes = Buffer.from(d.b64, "base64");
    if (!bytes.length) continue;
    let name = safeFileName(d.name || `${kind}.docx`) || `${kind}.docx`;
    // Two documents with one name (on Windows, also one name in different
    // case) would be one file: the second would replace the first, and the
    // CV would be uploaded as the resume. The second gets its kind in front —
    // in front, because a name over the length limit is cut at its end.
    const base = name;
    for (let n = 1; taken.has(name.toLowerCase()); n++) name = safeFileName(n === 1 ? `${kind} - ${base}` : `${n} - ${base}`);
    taken.add(name.toLowerCase());
    const file = path.join(task.dir, name);
    fs.writeFileSync(file, bytes);
    out.push({ kind, name, path: path.resolve(file) });
  }
  return out;
}

function candidateData(o) {
  const a = o.applicant || {};
  // The pay target goes to the AI program only when the user chose to answer
  // salary questions with it ("target"), and then only the target figure:
  // the band's floor and ceiling are the user's own, and a form asking for an
  // expected salary must not be answered with the floor. "posted" and
  // "decline" need no figure, and the user was told it is not sent otherwise.
  // With no target figure in the profile there is nothing to answer with, so
  // the question is asked.
  const band = o.profile?.target_total_comp_usd;
  const target = Number(band && typeof band === "object" ? band.target : band) || 0;
  const salary = !a.salaryAnswer ? "(ask)"
    : a.salaryAnswer === "target" ? (target > 0 ? { policy: "target", target_usd: target } : "(ask)")
    : { policy: a.salaryAnswer };
  return {
    name: a.name, email: a.email, phone: a.phone, location: a.location,
    linkedin: a.linkedin, website: a.website,
    work_authorization: a.workAuth || "(ask)", needs_sponsorship: a.sponsorship || "(ask)",
    willing_to_relocate: a.relocate || "(ask)", earliest_start: a.startDate || "(ask)",
    salary,
    voluntary_self_identification: a.eeo || "decline to answer where offered",
    how_did_you_hear: a.source || "(leave blank if optional; otherwise 'Company website')",
    other_standard_answers: list(a.extra).filter(x => x && x.q && x.a)
  };
}

/**
 * The four human-in-the-loop tools, as one function the server's internal
 * route calls: handle(name, args, signal) → the text the agent reads. The
 * signal (optional) fires when the helper that asked hangs up.
 *
 * Approval lives in one place: the candidate's "approve" is written to `internal` (the server's
 * approval flag for this task, which the browser gate asks about) BEFORE the
 * agent is told APPROVED, and nothing else in here ever sets it.
 *
 * handle() never rejects. Whatever goes wrong becomes a sentence for the
 * agent, and no such sentence reads as an approval.
 *
 * @param {object} o
 * @param {object} o.task       the Task (wait / provide / setPhase / addFile)
 * @param {object} o.job        the role being applied to (its link goes into the review)
 * @param {object} o.internal   ctx.internal — only setApproved is used
 * @param {boolean} [o.reviewOn]  false when the user switched review off
 * @param {number} [o.waitLimitMs]
 * @returns {{handle, close, registerShot, outcome, lastReview, approved, candidateApproved}}
 */
export function createApplyTools({ task, job = {}, internal, reviewOn = true, waitLimitMs } = {}) {
  const limit = waitLimitOf(waitLimitMs);
  let approved = !reviewOn;
  let candidateApproved = false;    // the candidate said "approve" to some review in this run
  let outcome = null;
  let lastReview = null;
  let closed = false;
  const timers = new Set();         // wait limits still counting down
  const open = new Map();           // calls still waiting for the candidate, by what was asked
  // Settles when close() is called, so a call still waiting then is answered
  // instead of holding the server's request open after the run is over.
  let markEnded;
  const runEnded = new Promise(resolve => { markEnded = () => resolve(RUN_ENDED); });

  const setApproved = value => {
    approved = value;
    internal.setApproved(task.id, value);
  };

  // Race a task.wait against the time limit; on timeout, answer for the candidate.
  async function waitLimited(type, payload, onTimeout) {
    let timer;
    const timeout = new Promise(res => { timer = setTimeout(() => res(null), limit); });
    timers.add(timer);
    try {
      const got = await Promise.race([task.wait(type, payload), timeout, runEnded]);
      if (got === RUN_ENDED) throw new RunEnded();
      if (got === null) {
        try { task.provide({ type, timedOut: true }); } catch { /* already answered */ }
        return onTimeout;
      }
      return got;
    } finally {
      // Also when the wait was refused or the task cancelled: a timer left
      // behind would hold the question's limit (hours) over a finished task.
      clearTimeout(timer);
      timers.delete(timer);
    }
  }

  // Screenshots are read from the task folder itself and nowhere else. The
  // browser saves a screenshot the agent names there; what a PAGE makes it
  // download goes to the browser's own output folder, so a site cannot plant
  // a "review.png" for the candidate to approve.
  //
  // It never throws: it also runs after the agent reported the application as
  // sent, and a screenshot that cannot be kept must not turn that report into
  // a failed task. Only an ordinary file counts (not a folder, not a link).
  const registerShot = name => {
    const p = path.join(task.dir, name);
    try {
      if (!fs.lstatSync(p).isFile()) return "";
      task.addFile({ name, kind: "screenshot", data: fs.readFileSync(p), label: name === "confirmation.png" ? "Confirmation" : "Filled application", mirror: name === "confirmation.png" });
      return name;
    } catch (err) {
      if (err?.code !== "ENOENT") task.log(`The screenshot ${name} could not be kept with this application.`);
      return "";
    }
  };

  const tools = {
    async ask_user(args) {
      const question = str(args.question);
      task.setPhase("question", `Asking you: ${question}`);
      const r = await waitLimited("question", { question, why: str(args.why), options: list(args.options), field: str(args.field) },
        { answer: "" });
      task.setPhase("applying");
      if (r.timedOut || !r.answer) return "The candidate didn't answer. If the field is required, call finish with outcome \"blocked\" and explain; if optional, leave it empty.";
      return `Candidate's answer: ${r.answer}`;
    },

    async wait_for_user(args) {
      const instruction = str(args.instruction);
      task.setPhase("user-action", `Needs you in the browser: ${instruction}`);
      const r = await waitLimited("user-action", { instruction }, { done: false });
      task.setPhase("applying");
      if (r.timedOut || r.done === false) return "The candidate didn't complete it. Call finish with outcome \"blocked\" and describe where the application stands.";
      return "The candidate says it's done. Take a fresh browser_snapshot and continue.";
    },

    async request_review(args, waiting) {
      // A new review means the form is not the one approved before (the site
      // rejected the submit and something was changed, say). The earlier yes
      // does not carry over: the gate is locked again until this review is
      // answered. With review switched off the gate stays as it is while the
      // candidate looks; what they answer decides (below).
      if (reviewOn && approved) setApproved(false);
      lastReview = {
        summary: str(args.summary),
        fields: list(args.fields).filter(isObject).map(f => ({ label: str(f.label), value: str(f.value) })),
        documents: list(args.documents).map(str),
        notes: str(args.notes)
      };
      const shot = registerShot("review.png");
      task.setPhase("review-application", "Application filled — waiting for your approval.");
      const r = await waitLimited("review-application", { ...lastReview, screenshot: shot, url: job.link }, { decision: "timeout" });
      task.setPhase("applying");
      if (r.decision === "approve") {
        // An answer that arrives once the run is over, or together with a
        // cancel, opens nothing: there is no agent left to submit for it, and
        // a flag set now would outlive the task's release.
        if (closed || task.signal?.aborted) return task.signal?.aborted ? CANCELLED_TEXT : ENDED_TEXT;
        // Every helper that asked has hung up (its agent stopped waiting) and
        // no retry has joined: nobody would read APPROVED, so nothing opens.
        // If the agent asks again, the candidate approves again.
        if (waiting && !waiting.anyone) {
          task.log("You approved, but the assistant had stopped waiting for that answer, so nothing was opened for submitting. If it asks again, approve again.");
          return "Not approved — this review was answered after the call had been given up. Do not submit. Call request_review again when the form is ready.";
        }
        // The gate is opened first. If the agent were told before the flag is
        // set, its submit click could reach the gate while it is still locked.
        setApproved(true);
        candidateApproved = true;
        task.log("You approved — submitting.");
        return "APPROVED. Click the final submit button now, then confirm the submission and take confirmation.png.";
      }
      // Anything but an approve means nothing may be sent. With review on the
      // gate is locked already. With review switched off it was open, and the
      // candidate's no (changes, cancel, "I'll do it myself", or no answer at
      // all) closes it until they approve a review.
      if (approved) setApproved(false);
      if (r.decision === "changes") return `CHANGES requested by the candidate: ${r.note || "(no detail)"}\nMake these changes, then call request_review again. Do not submit.`;
      if (r.decision === "manual") return "MANUAL. The candidate will review and submit this themselves in the open browser window. Do not click submit. Call finish with outcome \"handed-off\".";
      return "CANCEL. Do not submit. Call finish with outcome \"cancelled\".";
    },

    async finish(args) {
      if (!OUTCOMES.includes(args.outcome)) return `finish needs an outcome that is one of: ${OUTCOMES.join(", ")}. Nothing was recorded — call finish again.`;
      outcome = { outcome: args.outcome, summary: str(args.summary), confirmation: str(args.confirmation) };
      if (args.outcome === "submitted") registerShot("confirmation.png");
      if (args.outcome === "handed-off" || args.outcome === "blocked") {
        // Keep the browser (and the filled form) open until the candidate
        // says what happened — closing it now would throw their work away.
        task.setPhase("handoff", args.outcome === "handed-off" ? "Over to you — finish in the browser window." : `Stopped: ${outcome.summary}`);
        const r = await waitLimited("handoff", { outcome: args.outcome, summary: outcome.summary }, { submitted: false });
        outcome.userSubmitted = !!r.submitted;
        if (r.submitted) outcome.outcome = "submitted-by-you";
      }
      return "Recorded. You're done — end your turn now.";
    }
  };

  // What the agent reads when a tool could not do its work. Never an approval.
  function failureText(name, err) {
    if (err?.cancelled || task.signal?.aborted) return CANCELLED_TEXT;
    if (err?.ended) return ENDED_TEXT;
    // The engine refuses a second question while one is open, in a sentence
    // written for the agent ("…Ask again once that one is answered.").
    const why = str(err?.message).split("\n")[0].trim() || "That step could not be completed.";
    return name === "request_review" ? `Not approved — do not submit. ${why}` : why;
  }

  /**
   * One tool call from the agent → the text it reads.
   * @param {string} name
   * @param {object} args
   * @param {AbortSignal} [signal]  from the server's route: fires when the
   *        helper that made this call hangs up before the answer. A call that
   *        comes without one counts as waiting until it is answered.
   */
  async function handle(name, args, signal) {
    if (closed) return task.signal?.aborted ? CANCELLED_TEXT : ENDED_TEXT;
    if (typeof name !== "string" || !Object.hasOwn(tools, name)) return `There is no job_hound tool called "${str(name)}". The tools are ${TOOL_NAMES}.`;
    const input = isObject(args) ? args : {};
    // An agent whose own runtime gave up on a long call asks the same thing
    // again while the candidate is still thinking. That is the same question,
    // not a second one: it gets the first one's answer when it comes, and it
    // counts as someone still waiting for that answer.
    let key;
    try { key = `${name}\n${JSON.stringify(input)}`; } catch { key = null; }
    if (key !== null && open.has(key)) {
      const joined = open.get(key);
      joined.waiting.join(signal);
      return joined.run;
    }
    const waiting = whoIsWaiting();
    waiting.join(signal);
    const run = tools[name](input, waiting).catch(err => failureText(name, err));
    if (key !== null) {
      const entry = { run, waiting };
      open.set(key, entry);
      run.finally(() => { if (open.get(key) === entry) open.delete(key); });
    }
    return run;
  }

  /**
   * The agent's run is over: no question is asked after this, no timer is
   * left, and a call still waiting is answered now (with "this has ended").
   */
  function close() {
    closed = true;
    markEnded();
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    open.clear();
  }

  return {
    handle, close, registerShot,
    get outcome() { return outcome; },
    get lastReview() { return lastReview; },
    get approved() { return approved; },
    /** true once the candidate has approved a review in this run (review switched off does not count) */
    get candidateApproved() { return candidateApproved; }
  };
}

// The names the helper programs accept for this computer (mcp/hitl-server.mjs
// refuses any other: it sends the task's key to that address).
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const NO_ADDRESS = "Job Hound doesn't know its own local address yet, so it can't start the browser for this application. Restart Job Hound and try again.";

/**
 * Where the helper programs reach this server's internal routes. The app puts
 * the loopback listener's own address on ctx.internal (`url`, or `baseUrl`),
 * which matters when the listener is not on 127.0.0.1 — a host that binds
 * IPv6 only is reached at [::1]. Only a plain http address on this computer
 * is taken from there, because the helpers send the task's key to it.
 * Otherwise: 127.0.0.1 and the port, by number, so no name can resolve
 * somewhere unexpected. → "" when neither is known.
 * @param {object} internal  ctx.internal
 * @returns {string} an origin such as "http://127.0.0.1:8787"
 */
export function internalBaseUrl(internal) {
  for (const given of [internal?.url, internal?.baseUrl]) {
    if (typeof given !== "string" || !given.trim()) continue;
    let url;
    try { url = new URL(given.trim()); } catch { continue; }
    if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname) || url.username || url.password) continue;
    return url.origin;
  }
  const port = internal?.port;
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? `http://127.0.0.1:${port}` : "";
}

/**
 * The two tool servers the agent is given (the shape runAgent's `mcpServers`
 * takes). Everything they need arrives in their environment.
 * `reviewOn` is still taken, but no longer changes what the helpers are given:
 * approval is asked of this server in both modes (see BROWSER_GATE_PREAPPROVED).
 */
export function buildMcpServers({ task, docs, paths, internal, token, reviewOn, browser = "chrome", servers = serverPaths() }) {
  const base = internalBaseUrl(internal);
  if (!base) throw new Error(NO_ADDRESS);
  return [
    {
      name: BROWSER_SERVER,
      command: process.execPath,
      args: [servers.browserGate],
      env: {
        BROWSER_GATE_TASK_DIR: task.dir,
        BROWSER_GATE_ALLOWED_DOCS: JSON.stringify(docs.map(d => d.path)),
        BROWSER_GATE_PLAYWRIGHT_ARGS: JSON.stringify([
          "--browser", browser, "--user-data-dir", paths.browserProfile,
          // What a page makes the browser download lands here — a folder of
          // its own, so it can never sit beside (or replace) the documents.
          // Screenshots the agent names still go to the task folder itself.
          "--output-dir", path.join(task.dir, ".browser-output"),
          "--no-webmcp", "--viewport-size", "1280x900"
        ]),
        BROWSER_GATE_APPROVAL_URL: `${base}/internal/tasks/${encodeURIComponent(task.id)}/approved`,
        BROWSER_GATE_TOKEN: token,
        // Never "1", not even with review switched off: a proxy told it is
        // pre-approved never asks again, so neither a cancel nor the
        // candidate's "no" could close the gate. With review off the server's
        // flag starts at yes instead (see the pipeline), and this server stays
        // the one place approval comes from in both modes. Set to "0" rather
        // than left out, so a value in the environment the helper inherits
        // can never open the gate either.
        BROWSER_GATE_PREAPPROVED: "0"
      }
    },
    {
      name: HITL_SERVER,
      command: process.execPath,
      args: [servers.hitl],
      env: { JOB_HOUND_INTERNAL_URL: base, JOB_HOUND_TASK_ID: task.id, JOB_HOUND_TASK_TOKEN: token }
    }
  ];
}

// The system prompt names the tools the way a person would ("job_hound
// ask_user", "the browser_* tools"). How they are spelled in the agent's own
// tool list depends on the runtime it runs in, so the prompt says once which
// server is which.
const TOOLS_NOTE =
  `TOOLS: two tool servers are connected. "${BROWSER_SERVER}" has the browser_* tools (browser_navigate, browser_snapshot, browser_fill_form, ` +
  `browser_file_upload, browser_take_screenshot and so on). "${HITL_SERVER}" has ${TOOL_NAMES} — "job_hound ask_user" in your instructions means ` +
  "the ask_user tool of that server. Your tool list may show these names with the server's name in front; they are the same tools. " +
  "To save a screenshot under a name, pass browser_take_screenshot a bare file name as `filename` (\"review.png\", \"confirmation.png\"), with no folder.";

function buildPrompt({ o, job, docs, resumeText, reviewOn }) {
  const facts = list(o.skillFacts).map((f, i) => `F${i + 1} [${f.answer}] ${f.topic}${f.detail ? ` — ${f.detail}` : ""}`).join("\n");
  return [
    `POSTING: ${job.link}\nROLE: ${job.role} — ${job.company}${job.loc ? ` (${job.loc})` : ""}`,
    `CANDIDATE DATA:\n${JSON.stringify(candidateData(o), null, 2)}`,
    `DOCUMENTS (absolute paths — upload exactly these):\n${docs.map(d => `- ${d.kind}: ${d.path}`).join("\n")}`,
    o.coverLetterText ? `COVER LETTER TEXT (for a paste-in box, if the form has one):\n${o.coverLetterText}` : "",
    resumeText ? `RESUME TEXT (for screening questions):\n${resumeText.slice(0, 12000)}` : "",
    facts ? `CONFIRMED FACTS (the candidate's own answers):\n${facts}` : "",
    `REVIEW MODE: ${reviewOn ? "ON" : "OFF"}`,
    TOOLS_NOTE,
    "Start by opening the posting URL."
  ].filter(Boolean).join("\n\n");
}

// What the agent says, for the task's progress lines: the first line of each
// thing it says. Some runtimes deliver a message
// whole and others a few characters at a time, so the pieces are collected
// until the first line is complete (or the agent moves on to a tool).
function createNarration(task) {
  let buffer = "";
  let logged = false;
  let last = "";
  const say = line => { const text = line.trim().slice(0, 200); if (text) task.log(text); };
  const endMessage = () => {
    const text = buffer.trim();
    if (text) {
      last = text;
      if (!logged) say(text.split("\n")[0]);
    }
    buffer = "";
    logged = false;
  };
  return {
    onEvent(ev) {
      if (ev?.type !== "text" || typeof ev.text !== "string") { endMessage(); return; }
      buffer += ev.text;
      if (logged) return;
      const soFar = buffer.trimStart();
      const lineEnd = soFar.indexOf("\n");
      if (lineEnd > 0) { say(soFar.slice(0, lineEnd)); logged = true; }
    },
    /** → the last thing the agent said, in full */
    end() { endMessage(); return last; }
  };
}

const wasSent = outcome => outcome?.outcome === "submitted" || outcome?.outcome === "submitted-by-you";

/**
 * Build the pipeline. Everything it takes from the modules beside it can be
 * handed in instead (tests do; so can the app): `fillInputs` (inputs.mjs),
 * `loadContext` / `analyzeFit` / `fitGate` / `plainFolder` (tailor.mjs),
 * `serverPaths`, and `waitLimitMs`. Whatever is not handed in is loaded when
 * a task first needs it, so this file can be imported on its own.
 * @returns {(task: object, ctx: object) => Promise<object>}
 */
export function createApplyPipeline(deps = {}) {
  return async function applyPipeline(task, ctx) {
    const job = task.options?.job || {};
    if (!job.link) throw new Error("This role has no posting link to apply through.");
    if (!/^https?:\/\//i.test(job.link)) throw new Error("The posting link isn't a web address.");

    const internal = ctx?.internal;
    if (!internal || typeof internal.tokenFor !== "function" || !internalBaseUrl(internal)) throw new Error(NO_ADDRESS);
    // The server's clock in whatever form it was given (domain/clock.mjs).
    const now = () => new Date(toMs(ctx.now));

    // Documents, profile, applicant details, confirmed facts and preferences
    // the caller left out come from the store.
    const fillInputs = deps.fillInputs || (await import("./inputs.mjs")).fillInputs;
    await fillInputs(task, ctx);
    const o = task.options;

    // The folder the app names is used only when it is one plain folder, by
    // the very rule tailoring files its documents under (tailor.mjs). Any
    // other name the documents store would refuse, and the confirmation and
    // the record would be filed nowhere.
    const plainFolder = deps.plainFolder || (await import("./tailor.mjs")).plainFolder;
    task.outputFolder = plainFolder(o.folder) || `${localDay(now())}_${slug(job.company)}_${slug(job.role)}`;
    const reviewOn = o.reviewApp !== false;
    fs.mkdirSync(ctx.paths.browserProfile, { recursive: true });

    // Fit check first — unless a tailoring run for this application already did
    // it (and the candidate already answered any "this looks weak" question).
    let fit = null, newFacts = [];
    if (!o.fitChecked) {
      const given = deps.loadContext && deps.analyzeFit && deps.fitGate;
      const tailor = given ? deps : { ...(await import("./tailor.mjs")), ...deps };
      const loaded = await tailor.loadContext(task, ctx, { requireDocx: false });
      if (loaded.resume || loaded.cv) {
        const gate = await tailor.fitGate(task, ctx, loaded, await tailor.analyzeFit(task, ctx, loaded));
        fit = gate.analysis.fit;
        newFacts = loaded.newFacts;
        if (gate.decision !== "proceed") {
          return { outcome: gate.decision === "tailor-only" ? "tailor-only" : gate.decision === "skip" ? "skipped" : "stopped",
            fit, comment: gate.analysis.comment, newFacts };
        }
      } else if (/\.docx$/i.test(str(o.docs?.resume?.name).trim())) {
        // Named as a Word file but it would not open: most likely damaged, and
        // it is about to be uploaded to an employer.
        task.log("Your resume couldn't be opened as a Word document, so the fit check relies on the tracker's score. Make sure the file opens in Word before you approve the application.");
      } else task.log("Your resume isn't a .docx, so the fit check relies on the tracker's score.");
    }

    const docs = writeDocs(task, o.docs);
    if (!docs.some(d => d.kind === "resume")) throw new Error(`No resume to upload — choose one in ${DOCUMENTS_PLACE}.`);
    let resumeText = "";
    try { resumeText = docText(parseDocx(Buffer.from(o.docs.resume.b64, "base64"))); } catch { /* PDF: agent works from the upload */ }

    const browser = browserOf(o.browser, o.prefs?.browser, ctx.store?.getSetting?.("apply_prefs", null)?.browser);
    const tools = createApplyTools({
      task, job, internal, reviewOn,
      waitLimitMs: waitLimitOf(o.waitLimitMs, ctx.applyWaitLimitMs, deps.waitLimitMs)
    });
    const narration = createNarration(task);

    // Cancelled while the documents were read or the fit was checked, by a
    // step that did not notice: nothing is started, no key is minted.
    if (task.signal.aborted) throw new TaskCancelled();

    // The candidate pressed Cancel. From this moment nothing may be submitted
    // and nothing more is asked, even if the agent's runtime takes a while to
    // stop the agent (or never notices): the gate is closed here, at once,
    // not when the run is over.
    const onCancel = () => {
      tools.close();
      try { internal.setApproved(task.id, false); } catch { /* released already */ }
    };

    // ---------- run ----------
    let result = null, runError = null;
    try {
      // The key both helper programs use to reach this task — and nothing
      // else — on the server's internal routes. It dies with the run.
      const token = internal.tokenFor(task.id);
      internal.registerTool(task.id, tools.handle);
      // Review on: locked until the candidate approves. Review switched off:
      // open from the start — but still this server's flag, which the proxy
      // asks before every submit, so a cancel (onCancel) or the candidate's
      // "no" to a review the agent asks for anyway closes it again.
      internal.setApproved(task.id, !reviewOn);
      task.signal.addEventListener("abort", onCancel, { once: true });
      const mcpServers = buildMcpServers({ task, docs, paths: ctx.paths, internal, token, reviewOn, browser, servers: (deps.serverPaths || serverPaths)() });

      task.setPhase("applying", `Opening the posting in ${browser === "msedge" ? "Edge" : "Chrome"}…`);
      result = await ctx.llm.runAgent({
        stage: "apply", step: "applying",
        override: o.model,
        system: APPLY_SYSTEM,
        prompt: buildPrompt({ o, job, docs, resumeText, reviewOn }),
        cwd: task.dir,
        signal: task.signal,
        maxTurns: 250,
        // No tools of the agent's own (shell, files, web): only the two servers.
        allowBuiltinTools: [],
        permissionPolicy: "allow-mcp",
        mcpServers,
        onEvent: narration.onEvent
      });
    } catch (err) {
      runError = err;
    } finally {
      task.signal.removeEventListener("abort", onCancel);
      tools.close();
      internal.release(task.id);
    }

    const lastText = narration.end() || str(result?.text).trim();
    const outcome = tools.outcome;
    const cancelled = task.signal.aborted || runError?.cancelled === true || runError?.kind === "cancelled";
    // A cancel ends the task as cancelled — unless the agent had already
    // reported the application as sent. That one fact the candidate must not
    // lose: "cancelled" would read as "nothing went out".
    if (cancelled && !wasSent(outcome)) throw new TaskCancelled();
    if (runError && !cancelled) {
      // The runtime's own sentence ("Your plan's usage limit was reached…")
      // goes to the user as it is. But a failure AFTER the agent reported how
      // the application ended does not undo that report.
      if (!outcome) throw runError;
      task.log(`The assistant stopped with a problem after it reported the outcome: ${str(runError?.message).split("\n")[0].slice(0, 200)}`);
    }
    task.costUsd += Number(result?.costUsd) || 0;

    const final = outcome ? { ...outcome } : { outcome: "incomplete", summary: lastText.slice(0, 500) || "The agent stopped without reporting an outcome." };
    if (final.outcome === "submitted") tools.registerShot("confirmation.png");
    // Sent, says the agent — with review on and no approval from the
    // candidate. The gate should have made that impossible (a site that sends
    // on its own, an agent wrong about what happened), so the claim is kept
    // but marked, and the candidate is told where to look.
    if (final.outcome === "submitted" && reviewOn && !tools.candidateApproved) {
      final.notApprovedInJobHound = true;
      task.log("The assistant says it submitted this application, but you never approved it in Job Hound. Check the employer's site to see what was sent.");
    }
    const review = tools.lastReview;
    const record = [
      `# Application — ${job.role} at ${job.company}`, "",
      `- Date: ${now().toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}`,
      `- Posting: ${job.link}`, `- Outcome: ${final.outcome}`, `- Summary: ${final.summary}`,
      final.confirmation ? `- Confirmation: ${final.confirmation}` : "",
      final.notApprovedInJobHound ? "- Note: you never approved this in Job Hound. Check the employer's site to see what was sent." : "",
      `- Documents: ${docs.map(d => d.name).join(", ")}`, "",
      review ? `## Fields as submitted for review\n\n${review.fields.map(f => `- **${f.label}:** ${f.value}`).join("\n")}` : ""
    ].filter(Boolean).join("\n");
    // The record is a convenience copy of what the result below says. Failing
    // to write it must not turn a sent application into a failed task.
    try { task.addFile({ name: "Application record.md", kind: "record", data: Buffer.from(record) }); }
    catch { task.log("The application record could not be saved as a file; the outcome is still recorded with this task."); }
    return { ...final, fit, newFacts, reviewed: !!review, fields: review?.fields || [], documents: docs.map(d => d.name), url: job.link, at: now().toISOString() };
  };
}

/** The pipeline the app registers under the kind "apply". */
export const applyPipeline = createApplyPipeline();
