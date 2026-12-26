// Installing, updating and signing in to an AI program for the user: one job
// per program, from the press of a button to its end.
//
// The runtime does the work (runtime.startSetup); this keeps what the app
// shows meanwhile: what is under way, the address of the sign-in page, and why
// it failed, in words for someone who has never opened a terminal.
//
// IN MEMORY ONLY. Nothing about a job is stored, so a Job Hound that was
// stopped half-way never starts again with "Installing…" on the screen.
// Nothing about one is logged either: what a program printed, the sign-in
// address and the pasted code are for the person at this computer, and the
// feed only says that something changed.
//
// A SUCCESS IS NOT TAKEN ON THE PROGRAM'S WORD. When it says it is done, the
// provider is looked at afresh, and the job is over only when the program is
// found (install, update) or says it is signed in.
import fs from "node:fs";
import { isoNow } from "./clock.mjs";

const ACTIONS = new Set(["install", "update", "signin"]);
const MAX_TEXT = 4096;          // a sign-in address, a pasted code
const MAX_DETAIL = 2000;
// A look at a provider that the list is read from afterwards. A program that
// was only just installed can be slow to answer.
const FULL_LOOK = Object.freeze({ refresh: true, probeTimeoutMs: 30000 });
const STOP_WAIT_MS = 5000;

const CONTROL = /\p{Cc}/u;
const CLOSING = "Job Hound is closing on the computer it runs on. Start it again there, then try once more.";
const NO_CODE = "Nothing is waiting for a code right now. Start signing in again.";
const SWITCHED_OFF = "That AI program is switched off in Job Hound. Switch it on first.";
const CANNOT = { install: "install", update: "update", signin: "sign in to" };

const STOPPED = { install: "The installer stopped before it was done.", signin: "Signing in didn't finish. Try again." };
// Why a job failed, by the reason the runtime gives (`from`: where the program comes from).
const FAILED = new Map([
  ["offline", ({ from }) => `Job Hound couldn't reach ${from}. Check the internet connection and try again.`],
  ["certificate", ({ from }) => "This computer or its network is checking secure connections in a way Job Hound doesn't trust, " +
    `so it couldn't download safely from ${from}. Whoever looks after this computer can help, or use the command below.`],
  ["download", ({ from }) => `The download from ${from} didn't work. Try again in a few minutes.`],
  ["blocked", () => "This computer's security settings stopped the installer. Whoever looks after this computer may need to allow it."],
  ["timeout", () => "It took too long, so Job Hound stopped it. Try again."],
  ["start", () => "Job Hound couldn't start it. Try again."]
]);
const NOT_FOUND = "The installer finished, but Job Hound can't find the program yet. Restart Job Hound, then look again.";
// chosen: the user said where the program is, and only there is looked. Else
// the one found first (PATH, then the usual folders) hides the new one. The
// path is for the computer itself: no other device is shown a job.
const STILL_OLD = (file, chosen) => (!file ? "The update finished, but the program Job Hound finds is still the old one."
  : chosen ? `The program at ${file} is still the old one. Choose the new one under “Program location”, or empty that field so that Job Hound looks for it.`
    : `Job Hound found an older copy at ${file}. Remove that copy, or choose the new one under “Program location”.`);
const NOT_SIGNED_IN = name => `The sign-in ended, but ${name} still says it isn't signed in. Try again.`;

// An error a route answers with: a status and a sentence.
const refuse = (status, message) => Object.assign(new Error(message), { status });

const textOf = v => (typeof v === "string" ? v : "");

// The address a program printed, or "" when it is not one to show as a link.
function pageAddress(url) {
  if (typeof url !== "string" || url.length > MAX_TEXT || /\s/.test(url) || CONTROL.test(url)) return "";
  try { return new URL(url).protocol === "https:" ? url : ""; }
  catch { return ""; }
}

// Waits for a promise that never rejects, but no longer than `ms`.
async function atMost(promise, ms) {
  let timer;
  await Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, ms); })]);
  clearTimeout(timer);
}

/**
 * @param {object} parts
 * @param {object} parts.runtime  the AI runtime: startSetup(id, action, { signal, onUrl }) and
 *   registry.inspectProvider(). One without startSetup can set nothing up; that is a 400, not a crash.
 * @param {{ publish(type: string, data: object): * }} parts.events  the live feed: hears
 *   providers { changed: "setup", id } at each change, and { changed: "catalog" } after a job that worked
 * @param {string} [parts.scriptDir]  a folder of its own for the installers' scripts, one only this user can
 *   write to (inside the data folder): a script must not be swapped before it runs. Emptied here: what is
 *   in it was left by a Job Hound that was killed while one ran. Without it the runtime's own default is used.
 * @param {() => Date} [parts.now]
 * @param {number} [parts.stopWaitMs]  how long a stopped program is waited for (tests)
 */
export function createProviderSetup({ runtime, events, scriptDir, now, stopWaitMs = STOP_WAIT_MS }) {
  if (scriptDir) {
    try { fs.rmSync(scriptDir, { recursive: true, force: true }); }
    catch { /* a small file stays; the next one gets a folder of its own */ }
  }
  // id → the job under way, or the one that failed. A job that is over any
  // other way is not here.
  const jobs = new Map();
  let closing = null;

  const registry = runtime?.registry;
  const changed = id => { events.publish("providers", { changed: "setup", id }); };
  const configOf = id => (typeof registry?.getConfig === "function" && registry.getConfig(id)) || {};
  const isCurrent = job => jobs.get(job.id) === job;

  // What the app is shown of a job.
  const view = ({ action, state, startedAt, url, takesCode, message, detail }) =>
    ({ action, state, startedAt, url, takesCode, message, detail });

  function drop(job) {
    if (!isCurrent(job)) return;        // given up on earlier, and another may have taken its place
    jobs.delete(job.id);
    changed(job.id);
  }

  function fail(job, message, detail) {
    if (!isCurrent(job)) return;
    Object.assign(job, { state: "failed", url: "", takesCode: false, message, detail: textOf(detail).slice(-MAX_DETAIL) });
    changed(job.id);
  }

  // The provider's catalog entry, or null when it cannot be had.
  async function look(id, opts) {
    try { return await registry.inspectProvider(id, opts) ?? null; }
    catch { return null; }
  }

  // What the provider looks like after a program said it was done:
  // "" as it should be, a sentence when it is not, null when that cannot be told.
  function judge(job, entry) {
    if (!entry) return null;
    if (job.action === "signin") {
      if (entry.authenticated === true) return "";
      // The look failed or ran out of time: no reason to call the sign-in a
      // failure. The list shows what the provider says of itself.
      return entry.timedOut === true || entry.status === "error" ? null : NOT_SIGNED_IN(job.name);
    }
    if (job.action === "update" && entry.needsUpdate === true) return STILL_OLD(textOf(entry.binaryPath), !!textOf(configOf(job.id).binaryPath));
    return entry.status === "not_installed" ? NOT_FOUND : "";
  }

  async function check(job) {
    const found = judge(job, await look(job.id, FULL_LOOK));
    // The registry shares one look between everyone who asks, so this one may
    // have begun before the program was done. Bad news is asked for twice.
    return found ? judge(job, await look(job.id, FULL_LOOK)) : found;
  }

  // The runtime would not do it. Mostly because it was done already, outside
  // Job Hound: the list the user pressed a button in can be a minute old. The
  // look here is also what the list is read from next.
  // → "" when there is nothing left to do, else the sentence that says why not.
  async function whyNot(job) {
    const entry = await look(job.id, FULL_LOOK);
    if (job.action === "signin" ? entry?.authenticated === true : entry?.installed === true && entry.needsUpdate !== true) return "";
    if (!entry || entry.status === "error") return `Job Hound couldn't check ${job.name} just now. Try again in a moment.`;
    if (entry.status === "disabled") return SWITCHED_OFF;
    if (job.action !== "install" && entry.status === "not_installed" && entry.needsUpdate !== true) {
      return `Job Hound can't find ${job.name} on this computer. Install it first.`;
    }
    return `Job Hound can't ${CANNOT[job.action]} ${job.name} by itself on this computer right now. Use its command instead.`;
  }

  // Up to the runtime's answer. → false when there is nothing to wait for:
  // not possible, or stopped before it began.
  async function begin(job) {
    const entry = await look(job.id, { probeModels: false });
    job.name = textOf(entry?.displayName) || job.id;
    job.from = textOf(entry?.installFrom) || "the internet";
    if (job.stopping) return false;
    try {
      job.handle = await runtime.startSetup(job.id, job.action, {
        signal: job.control.signal, scriptDir,
        onUrl(url) {
          if (job.url || job.state !== "running" || job.stopping || !isCurrent(job)) return;
          job.url = pageAddress(url);
          if (job.url && job.handle) changed(job.id);     // before that, the start itself is announced below
        }
      });
    } catch (err) {
      const why = textOf(err?.message).split("\n")[0];
      job.handle = { done: Promise.resolve({ ok: false, reason: "start", detail: why }) };
    }
    if (!job.handle) {
      if (!job.stopping) job.refusal = await whyNot(job);
      return false;
    }
    job.takesCode = job.handle.takesCode === true;
    changed(job.id);
    return true;
  }

  // From there to its end.
  async function follow(job) {
    let out;
    try { out = await job.handle.done; } catch { out = null; }
    job.handle = null;                  // nothing reads a code any more
    if (job.stopping || out?.reason === "cancelled") return drop(job);
    if (out?.ok !== true) {
      const say = FAILED.get(out?.reason);
      return fail(job, say ? say(job) : job.action === "signin" ? STOPPED.signin : STOPPED.install, out?.detail);
    }
    // A stop does not wait for the look: the program itself has ended.
    const stopped = new Promise(resolve => { job.control.signal.addEventListener("abort", resolve, { once: true }); });
    const problem = await Promise.race([check(job), stopped]);
    if (job.stopping) return drop(job);
    if (problem) return fail(job, problem, out.detail);
    drop(job);
    // The scheduler hears this one: a search may have been waiting for a provider.
    events.publish("providers", { changed: "catalog" });
  }

  /**
   * Start a job. → the job, or null when there is none: it was stopped before
   * it began, or what it was for is so already.
   * Rejects with a status and a sentence: 400 an unknown action, or not
   * possible for this program now; 409 one is already under way; 503 closing.
   */
  async function start(id, action) {
    if (!ACTIONS.has(action)) throw refuse(400, "Say what to do with the program: \"install\", \"update\" or \"signin\".");
    if (closing) throw refuse(503, CLOSING);
    const earlier = jobs.get(id);
    if (earlier?.state === "running") throw refuse(409, `Job Hound is already busy with ${earlier.name}. Wait for it to finish, or cancel it first.`);
    if (configOf(id).enabled === false) throw refuse(400, SWITCHED_OFF);
    if (typeof runtime?.startSetup !== "function") throw refuse(400, `Job Hound can't ${CANNOT[action]} this program by itself. Use its command instead.`);

    // The slot is taken here, before the first await: a second request, even
    // in the same moment, finds it.
    const job = {
      id, action, state: "running", startedAt: isoNow(now), url: "", takesCode: false, message: "", detail: "",
      name: "this program", from: "", control: new AbortController(), handle: null, refusal: "", stopping: false, over: null
    };
    jobs.set(id, job);
    const begun = begin(job);
    // Settles when the job is over: failed, dropped, or never begun.
    job.over = begun.then(ok => (ok ? follow(job) : drop(job)));
    const went = await begun;
    if (job.stopping) return null;
    if (went) return view(job);
    events.publish("providers", { changed: "catalog" });
    if (job.refusal) throw refuse(400, job.refusal);
    return null;
  }

  /**
   * Stop a running job, or drop a failed one. Resolves (it never rejects) once
   * the program has ended, so that a new start cannot run beside an old one;
   * one that will not end is given up on after a few seconds.
   */
  async function cancel(id) {
    const job = jobs.get(id);
    if (!job) return;
    if (job.state === "running") {
      job.stopping = true;
      job.control.abort();
      await atMost(job.over, stopWaitMs);
    }
    drop(job);
  }

  /** Hand a pasted code to the program that waits for it. Throws 400 (not a code) or 409 (nothing waits for one). */
  function sendCode(id, text) {
    const code = textOf(text).trim();
    if (!code || text.length > MAX_TEXT || CONTROL.test(text)) {
      throw refuse(400, "That is not a code. Copy it from the sign-in page once more, in one piece.");
    }
    const job = jobs.get(id);
    let taken = false;
    if (job?.takesCode && !job.stopping) {
      try { taken = job.handle?.sendCode(code) === true; } catch { /* the program is gone */ }
    }
    if (!taken) throw refuse(409, NO_CODE);
  }

  /** Every job there is: { [id]: { action, state, startedAt, url, takesCode, message, detail } }. */
  const all = () => Object.fromEntries([...jobs.values()].map(job => [job.id, view(job)]));

  /** Job Hound is closing: stop every job and wait for its program to end. Nothing new begins after this. */
  function close() {
    closing ??= Promise.all([...jobs.keys()].map(cancel)).then(() => {});
    return closing;
  }

  return { start, cancel, sendCode, all, close };
}
