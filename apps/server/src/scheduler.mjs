// The local scheduler: starts the search when it is due.
//
// Searches used to run once a week in the cloud, for every user. There is
// one user and one machine here, so "who is due?" becomes "is it time?": shortly after the server
// starts, once an hour after that, whenever the `agent` setting changes (the
// switch, the cadence, or an agent.run_requested, which is how an earlier
// version of the app asked for "Run now"; the app's Run now today starts a search through POST /api/tasks, which
// hands back the search already under way), whenever the AI providers or the
// model choices change (see below), and when a search ends, it asks —
//   * is the search switched on (the `agent` setting exists, enabled !== false)?
//   * is a run due (domain/search-prompts.mjs isDue: asked for since the last
//     run, never run, or 20 hours / 6 days / 13 days since the last one for a
//     daily / weekly / every-two-weeks cadence)?
//   * is no search already queued, running or waiting on the user?
//   * for a scheduled search: can the search's steps reach an AI model?
// — and if so starts one search task. The search itself stamps agent.last_run
// and clears run_requested when it finishes (pipelines/search.mjs).
//
// TWO GUARDS AGAINST A SEARCH THAT KEEPS FAILING
// A search that stops before it can record the run leaves the calendar saying
// "still due". Left at that, the hourly check would start it again every hour,
// each time spending the user's own AI subscription on the same failure. So:
//   * a scheduled search is not started within RETRY_GAP of the last search
//     task, whatever became of that one — unless that one stopped before any
//     model was asked (below);
//   * one request starts one search. If it fails, pressing Run now again is a
//     new request (a new run_requested time) and starts another.
//
// NOTHING TO SEARCH FOR, NO SCHEDULED SEARCH
// With no target job titles in the profile the search stops at once without
// recording a run, so the calendar would keep saying "due" and a search task
// would be started every RETRY_GAP for nothing — four a day, each pushing an
// older tailor or apply result out of the engine's short history. The old
// weekly run skipped such accounts the same way. A search the user asks for
// still starts: it is the one that tells them what is missing.
//
// NO AI MODEL YET, NO SCHEDULED SEARCH — AND ONE AS SOON AS THERE IS
// The setup wizard switches the search on before any AI provider may be
// connected, and tells the user the first search "starts as soon as an AI
// provider is connected". Three things make that true:
//   * Before it starts a scheduled search, the scheduler asks the model picker
//     whether the search's steps (SEARCH_STAGES) can reach a model right now
//     (pipelines/llm.mjs usable(): read from the providers' catalog, no model
//     is called). While they cannot, no scheduled search starts at all — so
//     with no provider the hourly check starts nothing, hour after hour — and
//     status() says why, for the app (GET /api/health `schedule`).
//   * It looks again soon after the `providers` or `models` setting changes
//     (a provider switched on, a model chosen; the store's "setting" event,
//     like the agent setting) and after the providers route tells the open
//     windows the provider list changed (the feed's "providers" event: a
//     provider found signed in on a fresh look, or "Check again").
//   * A search that stopped before any model was asked (its result says
//     `noModel`: pipelines/search.mjs checks the same thing before it starts
//     work) recorded no run and moved no last_run, and it does not count
//     toward RETRY_GAP: the first check after a provider appears can start a
//     search at once. A search that did reach a model and then failed counts,
//     as before. This cannot loop: a scheduled search only starts after the
//     same check said a model could be reached, so one that then stops with
//     `noModel` means the providers changed in between — and the check after
//     it finds them as they now are.
// A search the user asks for (run_requested) is not held back: like Run now
// it starts, and tells them what is missing.
//
// NO SETUP YET, NO SCHEDULED SEARCH
// Data from before setups existed has target titles in the profile and no
// `setup` row (the walk-through writes one at its first step, so a new install
// has one before it has titles). Searched as it stands, such an install gets
// the defaults: three-bedroom housing, no employer packs, none of the user's
// own places. The upgraded server would start that search 20 seconds after
// it boots, before the user could import their setup file, and it would read
// none of the employers' boards and rewrite every tracked role's housing
// figures for the wrong size, to be researched (and paid for) again once the
// setup arrives. So a scheduled search waits for a setup row, status() says
// why, and the row arriving (saved in the app, or written by an import) is a
// reason to look again. Run now still starts one; the search logs the same
// warning and leaves the tracked roles' location figures alone
// (pipelines/search.mjs).
//
// A tick never throws: it runs on a timer, where an exception has nowhere to
// go but the top of the process.
import { isDue, SEARCH_STAGES } from "./domain/search-prompts.mjs";
import { toMs } from "./domain/clock.mjs";

const HOUR = 60 * 60 * 1000;
const BOOT_DELAY = 20 * 1000;   // let the server finish starting, and a laptop that just woke find its network
const RETRY_GAP = 6 * HOUR;
const ACTIVE = new Set(["queued", "running", "waiting"]);
const ENDED = new Set(["done", "failed", "cancelled"]);

const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
// The same reading of target_titles the search makes (pipelines/search.mjs).
const titlesOf = profile => {
  const v = isObject(profile) ? profile.target_titles : null;
  return (Array.isArray(v) ? v : v ? [v] : []).filter(x => typeof x === "string" && x.trim());
};
// A search that stopped before any model was asked (pipelines/search.mjs, its
// result's `noModel`). It recorded no run, so it is no reason to wait.
const reachedNoModel = t => t?.result?.noModel === true;
// The settings whose change can make a search due, or make one possible.
const WATCHED = new Set(["agent", "providers", "models", "setup"]);
// What status() says while titles wait for a setup (see NO SETUP YET above).
export const SETUP_FIRST = "Your setup was never reviewed. Review your setup in Agent → Setup, or import your setup file, before the weekly search runs.";
// What status() says when a check itself failed (see tick()).
const CHECK_FAILED = "Job Hound couldn't check whether a search is due. The Job Hound window on the computer says why.";

/**
 * @param {object} ctx  the server's ctx (app.mjs). Used: store (getSetting; "setting" events
 *   when it has on/off), engine (list, start; "task" events when it has on/off), events (the
 *   live feed; its "providers" events when it has listen()), llm (usable(), when it has one),
 *   now, log, and pipelines.search — read when a tick runs, so it may be put on ctx after this call.
 * @param {object} [opts]  for tests
 * @param {number} [opts.intervalMs]   how often to check (an hour)
 * @param {number} [opts.bootDelayMs]  how long after start() the first check runs
 * @param {number} [opts.retryGapMs]   how long after any search before a scheduled one may start
 * @param {{setTimeout, clearTimeout, setInterval, clearInterval}} [opts.timers]
 * @returns {{start(): void, stop(): void, tick(): Promise<{started: boolean, reason: string, needsModel?: true, task?: object}>,
 *   status(): {checkedAt: string, started: boolean, reason: string, needsModel: boolean} | null}}
 */
export function createScheduler(ctx, { intervalMs = HOUR, bootDelayMs = BOOT_DELAY, retryGapMs = RETRY_GAP, timers = globalThis } = {}) {
  if (!ctx || typeof ctx.store?.getSetting !== "function") throw new TypeError("createScheduler needs ctx.store.");
  if (typeof ctx.engine?.start !== "function" || typeof ctx.engine?.list !== "function") throw new TypeError("createScheduler needs ctx.engine.");

  // ctx.log may be missing in a test, and a log that throws must not turn a
  // quiet "nothing to do" into a crash.
  const say = line => { try { ctx.log?.(`scheduler: ${line}`); } catch { /* nowhere left to report it */ } };

  let servedRequest = null;     // the run_requested value the last "requested" search was started for
  let saidNoPipeline = false;
  let saidNoModel = "";         // the last "no model" reason written to the log, so it is said once, not hourly
  let last = null;              // what the last check found, for status()

  // Everything a check decides without waiting on anything, so it can be
  // decided again in one go after the model check below has been waited for.
  // → { result } to stop with, or { trigger, agent, search } to start.
  function decide() {
    const agent = ctx.store.getSetting("agent");
    // No setting at all means the search was never set up. The old weekly run
    // skipped such accounts too (it listed users BY their agent row).
    if (!isObject(agent)) return { result: { started: false, reason: "The search has not been set up yet." } };
    if (agent.enabled === false) return { result: { started: false, reason: "The search is switched off." } };

    const searches = ctx.engine.list().filter(t => t?.kind === "search");
    if (searches.some(t => ACTIVE.has(t.state))) return { result: { started: false, reason: "A search is already in progress." } };

    // The same test isDue makes first: asked for, and not yet answered by a run.
    const asked = typeof agent.run_requested === "string" && agent.run_requested !== "" &&
      (!agent.last_run || agent.run_requested > agent.last_run);
    let trigger;
    if (asked && agent.run_requested !== servedRequest) {
      trigger = "requested";
    } else {
      // The calendar alone, with the request left out: either there is none,
      // or it is one this scheduler already started a search for.
      if (!isDue({ ...agent, run_requested: null }, ctx.now)) {
        return { result: { started: false, reason: asked ? "The search you asked for already ran; it is not due again yet." : "The search is not due yet." } };
      }
      if (!titlesOf(ctx.store.getSetting("profile")).length) {
        return { result: { started: false, reason: "The profile has no target job titles yet, so there is nothing to search for." } };
      }
      if (ctx.store.getSetting("setup") == null) return { result: { started: false, reason: SETUP_FIRST } };
      const nowMs = toMs(ctx.now);
      // The engine keeps finished tasks (and reloads them after a restart),
      // so this holds across restarts too. A search that stopped before any
      // model was asked is left out: it did no work worth waiting after.
      const lastStart = Math.max(-Infinity, ...searches.filter(t => !reachedNoModel(t)).map(t => Date.parse(t.createdAt)).filter(Number.isFinite));
      if (nowMs - lastStart < retryGapMs) {
        return { result: { started: false, reason: "A search ran a short while ago without recording a finished run; waiting before trying again." } };
      }
      trigger = "schedule";
    }

    const search = ctx.pipelines?.search;
    if (typeof search !== "function") {
      if (!saidNoPipeline) say("a search is due, but this server has no search to run (ctx.pipelines.search is missing).");
      saidNoPipeline = true;
      return { result: { started: false, reason: "This server has no search to run." } };
    }
    return { trigger, agent, search };
  }

  // Can the search's steps reach a model? → null when they can (or when the
  // model picker cannot say: the search then finds out for itself, as it did
  // before this check existed), or the reason they cannot.
  async function noModelReason() {
    if (typeof ctx.llm?.usable !== "function") return null;
    let ready;
    try { ready = await ctx.llm.usable(SEARCH_STAGES); }
    catch (err) {
      say(`could not check the AI providers: ${err?.message || err}`);
      return null;
    }
    if (!isObject(ready) || ready.ok !== false) return null;
    return typeof ready.reason === "string" && ready.reason ? ready.reason : "No AI model can be reached right now.";
  }

  async function check() {
    let plan = decide();
    if (plan.result) return plan.result;

    if (plan.trigger === "schedule") {
      const why = await noModelReason();
      if (why) {
        if (why !== saidNoModel) say(`a search is due, but it waits for an AI model: ${why}`);
        saidNoModel = why;
        return { started: false, needsModel: true, reason: `${why} The search is due and starts by itself as soon as a model can be reached.` };
      }
      saidNoModel = "";
      // The catalog can take a few seconds to read. Whatever changed in that
      // time (Run now started a search, the switch went off) is decided again.
      plan = decide();
      if (plan.result) return plan.result;
    }

    const { trigger, agent, search } = plan;
    const task = ctx.engine.start("search", { job: {}, options: { trigger } }, search);
    if (trigger === "requested") servedRequest = agent.run_requested;
    say(trigger === "requested" ? "starting the search you asked for." : "starting the search — it is due.");
    return { started: true, reason: trigger === "requested" ? "You asked for a search." : "The search was due.", task };
  }

  /** Look once, and start a search if one is due. Never throws, never rejects. */
  async function tick() {
    let out;
    try {
      out = await check();
    } catch (err) {
      const why = typeof err?.message === "string" && err.message ? err.message : "an unknown error";
      // The detail is for the computer's own log. It can name the data
      // folder (an operating-system error from making a task's folder), and
      // with it the user's name, so the app — a paired phone too — gets a
      // plain sentence instead (GET /api/health `schedule.reason`).
      say(`could not check whether a search is due: ${why}`);
      out = { started: false, reason: CHECK_FAILED };
    }
    let checkedAt = "";
    try { checkedAt = new Date(toMs(ctx.now)).toISOString(); } catch { /* a clock that is not one */ }
    last = { checkedAt, started: out.started === true, reason: out.reason, needsModel: out.needsModel === true };
    return out;
  }

  /**
   * What the last check found, for the app (GET /api/health `schedule`):
   * whether it started a search, and why or why not in a sentence. null
   * before the first check. `needsModel` is true while a scheduled search is
   * due but held back because no AI model can be reached.
   */
  function status() {
    return last ? { ...last } : null;
  }

  // ── Timers and the three feeds ────────────────────────────────────────────
  let started = false;
  let bootTimer = null;
  let hourly = null;
  let soon = false;             // a check is already on its way
  let unlisten = null;          // stops the live feed's events reaching onFeed

  // The store and the engine announce a change from inside the call that
  // made it. The check is put off to the next turn of the event loop, so that
  // call returns first, and a burst of changes (an import, the app saving
  // twice, a task's last few events) becomes one check instead of several.
  function checkSoon() {
    if (soon) return;
    soon = true;
    setImmediate(() => {
      soon = false;
      if (started) tick();
    });
  }

  // The app's Run now, switching the search on, a new cadence; a provider
  // switched on or off, a model chosen (from the app, an import, a restore).
  function onSetting(row) {
    if (WATCHED.has(row?.key)) checkSoon();
  }

  // The providers route tells the open windows that the provider list or the
  // model choices changed (http/routes/providers.mjs): that includes a fresh
  // look that found a provider newly signed in, which changes no setting.
  // Not the steps of an install or sign-in under way ("setup"): no provider
  // became ready by one, and a check could start its program in the middle of
  // it. One that worked is followed by "catalog".
  function onFeed(type, data) {
    if (type === "providers" && data?.changed !== "setup") checkSoon();
  }

  // A search that just ended. Run now pressed while it was running finds
  // "already in progress"; this is the moment to look again, instead of up to
  // an hour later. (A failed search is not simply restarted: the two guards
  // above still apply.)
  function onTask(summary) {
    if (summary?.kind === "search" && ENDED.has(summary.state)) checkSoon();
  }

  function start() {
    if (started) return;
    started = true;
    // unref: neither timer may keep the process alive once everything else is done.
    bootTimer = timers.setTimeout(() => { bootTimer = null; return tick(); }, bootDelayMs);
    bootTimer?.unref?.();
    hourly = timers.setInterval(() => tick(), intervalMs);
    hourly?.unref?.();
    // A store or engine that cannot announce changes still gets the hourly
    // check; Run now then waits for it instead of making start() fail.
    if (typeof ctx.store.on === "function") ctx.store.on("setting", onSetting);
    if (typeof ctx.engine.on === "function") ctx.engine.on("task", onTask);
    if (typeof ctx.events?.listen === "function") {
      try {
        const off = ctx.events.listen(onFeed);
        unlisten = typeof off === "function" ? off : null;
      } catch (err) { say(`could not follow the live feed (${err?.message || err}); the providers are looked at hourly instead.`); }
    }
  }

  function stop() {
    if (!started) return;
    started = false;
    if (bootTimer) timers.clearTimeout(bootTimer);
    if (hourly) timers.clearInterval(hourly);
    bootTimer = null;
    hourly = null;
    if (typeof ctx.store.off === "function") ctx.store.off("setting", onSetting);
    if (typeof ctx.engine.off === "function") ctx.engine.off("task", onTask);
    try { unlisten?.(); } catch { /* the feed is closing anyway */ }
    unlisten = null;
  }

  return { start, stop, tick, status };
}
