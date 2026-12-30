// The search — one local run for the one user. Pipeline, not agent.
//
// One run:
//   1. loads the profile, the tracked roles and the decision history;
//   2. settles the corrections the user filed (pipelines/enrich.mjs);
//   3. reads the employers' job boards (pure code, no model);
//   4. re-checks every tracked posting with TWO signals — the board index and
//      the posting itself — including the ones already deprecated, so a wrong
//      deprecation can heal itself (domain/lanes.mjs explains why);
//   5. finds new postings: the boards through a keyword filter, plus an
//      open-web search for employers nobody listed (pipelines/discover.mjs);
//   6. reads each new posting (facts) and scores it against the profile (fit);
//   7. routes each to a LANE — active, review ("needs your call"), or nothing
//      at all — never a guess written as fact;
//   8. researches the roles being added (enrich.mjs: culture, location), and
//      again the tracked roles whose research has gone stale or names a city
//      or an employer they no longer do;
//   9. runs the gate checks over everything about to be written;
//  10. writes it all in one step, files (never applies) profile proposals, and
//      leaves a run summary in `agent_log`. `agent.last_run` is the time the
//      run STARTED, so a "Run now" pressed while it ran is still standing
//      when it ends.
//
// Cost scales with NEW postings. Nothing is written until step 10, so a run
// that is cancelled or dies half-way leaves the tracker as it was. The
// exceptions are finished steps in their own right: resolved corrections,
// employer boards the web search proved readable, and what enrich.mjs learned
// about an employer or a city (its own caches, kept for the next run).
//
// Three choices, and why:
//   * Facts and fit are direct calls, never a batch, at most three in flight,
//     ONE POSTING PER CALL — batching postings into one prompt is how one
//     posting's salary ends up on another (Gate D). A posting whose call fails
//     is counted and skipped; it is found again on the next run.
//   * "Is it still on the board?" is asked by req id (boards.mjs
//     boardPresenceOf), and an employer whose tracked roles nearly all go
//     absent in one run is not believed (lanes.mjs applyAbsenceGuard). Both
//     are there because a complete board read has reported live reqs as
//     absent when ids were compared wrongly.
//   * The final write is merged onto what is stored AT THAT MOMENT. A run
//     takes minutes; a note the user typed meanwhile must not be overwritten
//     with the copy this run read at the start, and a role they deleted or
//     dismissed meanwhile must not come back.
import {
  pollBoards, prefilter, checkLiveness, coveredCompanies, indexPostings, boardPresenceOf, isWorkdayLink, workdayPacer,
  existingKeys, boardByName, livenessReadsPage, postingIdentity, reqKey
} from "../domain/boards.mjs";
import {
  resolveLane, httpStateOf, laneForNewRole, withReviewReason, shouldRecheck,
  answeredByUser, applyAbsenceGuard, capNewRoles, STRIKE_GAP_HOURS
} from "../domain/lanes.mjs";
import { buildProposals, dismissedKeys, isDismissed } from "../domain/proposals.mjs";
import { moneyNums, salaryFields } from "../domain/comp.mjs";
import { gateErrors } from "../domain/validate-jobs.mjs";
import { readConfig, BOARDS, rosterFor } from "../domain/config.mjs";
import { readSetup, SETUP_KEY } from "../domain/setup.mjs";
import {
  EXTRACT_SYSTEM, EXTRACT_SCHEMA, SCORE_SYSTEM, FIT_SCHEMA, LIVENESS_SYSTEM, LIVENESS_SCHEMA,
  buildFactsPrompt, buildScorePrompt, buildLivenessPrompt, feedbackDigest, jobIdFor, SEARCH_STAGES
} from "../domain/search-prompts.mjs";
import { utcDay, isoNow } from "../domain/clock.mjs";
import { TaskCancelled } from "../tasks/engine.mjs";
import { discover, searchTermsFor, checkBlocked, readDiscoveredBoards, isWebUrl, BLOCKED_STATUS } from "./discover.mjs";

/** Model calls in flight at once. */
export const MODEL_CALLS_AT_ONCE = 3;
// Tracked postings whose page (or ATS record) is fetched in one run, when the
// configuration gives no usable number (domain/config.mjs MAX_PAGE_CHECKS).
// Roles the board lists whose page needn't be read don't count.
const MAX_PAGE_CHECKS = 60;
// Tracked roles whose location research is redone in one run, likewise
// (config MAX_LOCATION_REFRESH).
const MAX_LOCATION_REFRESH = 10;
// Said by a search run with no setup row (data from before setups existed).
const NO_SETUP_YET = "Your setup was never reviewed, so this search used the defaults (3-bedroom housing, no employer packs, none of your own places) " +
  "and left the location figures on the roles you track as they are. Review your setup in Agent → Setup, or import your setup file, before the weekly search runs.";
const CHECK_PAUSE_MS = 300;       // between two liveness fetches — serial, spaced
const KEEP_RUNS = 10;             // run summaries kept in `agent_log`
const KEEP_HISTORY = 40;          // dataHistory entries kept per job
const SEEN_OPEN = "seen open (web search)";
// The fewest "gone" checks in a row that may deprecate a role its board can't
// vouch for. One 410 is a rumour (domain/config.mjs: a live req can answer
// 410 once), so no setting can bring this below two.
const MIN_DEAD_STRIKES = 2;

// A failure that will repeat for every posting after it: the provider isn't
// installed, isn't signed in, has cut us off, or doesn't offer the model the
// settings name for this step. Asking again thirty times only produces thirty
// copies of the same sentence.
const STOPPERS = new Set(["auth", "not_installed", "rate_limit", "model"]);

const reasonOf = e => String(e?.message || e || "unknown problem").replace(/\s+/g, " ").trim().slice(0, 200);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
// How often the board poll's progress line may be written (the last one always is).
const PROGRESS_EVERY_MS = 15000;
const isObject = v => !!v && typeof v === "object" && !Array.isArray(v);
const isBoard = b => isObject(b) && typeof b.type === "string" && !!b.type;
// A list out of a settings row, read as it is rather than as it should be: one
// string where a list belongs is a list of one (domain/boards.mjs prefilter
// reads it the same way), never "map is not a function" at the end of a run
// that has already spent its model calls.
const listOf = v => (Array.isArray(v) ? v : v ? [v] : []).filter(x => typeof x === "string" && x.trim());

// A count from the tuning values: a whole number of 0 or more, or the fallback
// when it is missing or unreadable (NaN would quietly switch a limit off).
const countFrom = (v, fallback) => {
  if (v === null || v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
};

// A number from profile.run, a form the user fills in: 6, or "6" — and a field
// cleared to blanks, or anything that isn't a number, is the default. Number("  ")
// and Number(true) are 0 and 1, and a threshold of 0 would add every role found.
const numberOr = (v, fallback) => {
  if (typeof v === "number") return Number.isFinite(v) ? v : fallback;
  if (typeof v !== "string" || !v.trim()) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

// A fit score as a number, or NaN for anything that isn't one. Number(null),
// Number("") and Number(true) are 0, 0 and 1: a missing score must not pass for
// a real, low one — it is a failed answer, and counted as one.
const scoreOf = v => (typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN);

// The job as the store keeps its payload (the row's own columns left out), in
// key order, so "is this what is already stored?" does not depend on the order
// two modules happened to build the object in.
const payloadText = job => {
  const { id, updated_at, deleted, ...rest } = job || {};
  return JSON.stringify(rest, (key, v) => (isObject(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : v));
};

// ---------- small helpers: stopping, waiting, bounded concurrency ----------

/** Settle with `promise` — or reject with TaskCancelled the moment the signal fires. */
function untilCancelled(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {});   // whatever it does now is nobody's business
    return Promise.reject(new TaskCancelled());
  }
  return new Promise((resolve, reject) => {
    const stop = () => reject(new TaskCancelled());
    signal.addEventListener("abort", stop, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** A pause that ends at once, with TaskCancelled, when the task is cancelled. */
function sleepFor(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new TaskCancelled());
    const stop = () => { clearTimeout(timer); reject(new TaskCancelled()); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/**
 * Run `fn` over `items`, at most `limit` at a time, keeping the results in
 * order. The first error stops new work from starting and is rethrown once
 * the calls already in flight have settled; a cancelled signal does the same
 * with TaskCancelled. (Callers that want one bad item skipped catch inside
 * `fn` — see readPosting.)
 */
export async function mapLimit(items, limit, fn, signal) {
  const out = new Array(items.length);
  let next = 0;
  let failure = null;
  const worker = async () => {
    while (!failure && next < items.length) {
      if (signal?.aborted) { failure = new TaskCancelled(); return; }
      const i = next++;
      try { out[i] = await fn(items[i], i); } catch (e) { failure ||= e; }
    }
  };
  const workers = Math.max(1, Math.min(Math.floor(Number(limit)) || 1, items.length));
  await Promise.all(Array.from({ length: workers }, worker));
  if (failure) throw failure;
  return out;
}

// ---------- the model, watched ----------
// Every model call of the run — this file's, discover.mjs's and enrich.mjs's —
// goes through this wrapper around ctx.llm, so three things hold in one place:
// a cancel ends the wait at once; the run log can say which models were
// actually used; and a provider that is signed out is asked once, not thirty
// times.
function watchLlm(llm, signal) {
  const used = new Map();      // stage → Set of model names that answered
  const down = new Map();      // stage → the error that will keep repeating
  const structured = async args => {
    const stage = args?.stage || "";
    if (down.has(stage)) throw down.get(stage);
    try {
      const r = await untilCancelled(Promise.resolve().then(() => llm.structured(args)), signal);
      const name = r?.model || r?.provider;
      if (name) used.set(stage, (used.get(stage) || new Set()).add(String(name)));
      return r;
    } catch (e) {
      if (signal?.aborted) throw new TaskCancelled();
      if (STOPPERS.has(e?.kind)) down.set(stage, e);
      throw e;
    }
  };
  // Object.create, not a spread: llm may keep its other methods on a prototype.
  return { llm: Object.create(llm, { structured: { value: structured, enumerable: true } }), used, down };
}

// "search <model>, ranking <model>" — what answered this run where anything
// did, and otherwise what the settings resolve to (ctx.llm.describe()).
async function modelsLine(llm, used) {
  let described = null;
  try { described = await llm.describe?.(); } catch { /* the line below says so */ }
  const nameOf = sel => (typeof sel === "string" ? sel : sel?.model || sel?.provider || "");
  // Nothing chosen in settings means the runtime picks its own default when a
  // step runs (pipelines/llm.mjs) — so that is what the line says, not "none".
  const forStage = stage => {
    const seen = [...(used.get(stage) || [])];
    return seen.length ? seen.join(" + ") : nameOf(described?.stages?.[stage]) || nameOf(described?.primary) || "default model";
  };
  return `search ${forStage("discover")}, ranking ${forStage("score")}`;
}

// ---------- gate checks, in plain words ----------
const GATE_NAMES = {
  A: "whether the posting is still open",
  B: "where the pay figure came from",
  B2: "how the pay figure is written",
  C: "whether the pay figure is the employer's own",
  E: "the job title",
  G: "the location figures",
  lane: "which list the role belongs in"
};
const gateName = gate => GATE_NAMES[gate] || "the role's details";

/** A hard-gate failure as a review-lane reason the user can act on. */
function gateReason(job, errors, { payDropped = false } = {}) {
  const about = [...new Set(errors.map(f => gateName(f.gate)))].join(" and ");
  return {
    code: "ambiguous-field",
    detail: `couldn't confirm ${about}${payDropped ? ", so the pay figure was left off" : ""} — ${errors.map(f => f.msg).join("; ")}`.slice(0, 300),
    src: job.link || ""
  };
}

// Gate B, B2 and C are all about the pay figure: where it came from, how it is
// written, whether it is the employer's own.
const PAY_GATES = new Set(["B", "B2", "C"]);

/** The job without its pay figure, and without the score and note worked out from it. */
function withoutPay(job) {
  const { salary, salaryQuote, salarySource, ...rest } = job;
  const scores = isObject(job.scores) ? { ...job.scores } : job.scores;
  const why = isObject(job.why) ? { ...job.why } : job.why;
  if (isObject(scores)) delete scores.comp;
  if (isObject(why)) delete why.comp;
  return { ...rest, ...(scores === undefined ? {} : { scores }), ...(why === undefined ? {} : { why }) };
}

// The hard failures a write would ADD to a role that is already stored. A role
// carrying an old failure of its own (imported data has some) must still be
// re-checked and deprecated like any other — refusing its liveness update
// would leave a closed posting showing as open, which is the worse error.
// `gate` is the run's { now, setup, home } (run.gate): the location checks ask
// for what the user's setup asks for, and compare with their home city.
function newGateErrors(before, after, gate) {
  const had = new Set(gateErrors(before, gate).map(f => `${f.gate}|${f.msg}`));
  return gateErrors(after, gate).filter(f => !had.has(`${f.gate}|${f.msg}`));
}

// ---------- pay: verbatim means verbatim ----------
// The model is told to copy the pay range VERBATIM or give none. This is that
// rule in code it cannot talk its way past: a quote that does not appear in
// the text the posting was read from is dropped. It matters most for boards
// that list a req with no body text at all (Workday, SmartRecruiters), where
// the only place a figure could have come from is the model's memory.
const flat = s => String(s || "").toLowerCase().replace(/[‐-―−]/g, "-").replace(/[\s ]+/g, " ").trim();
function verbatimQuote(quote, posting) {
  const q = flat(quote);
  if (!q) return null;
  return flat(`${posting.title} ${posting.location} ${posting.content}`).includes(q) ? String(quote) : null;
}

// ---------- lane application ----------
// Resolve one tracked job's lane and stage the change. Every path — the board
// alone, the fetch, the web check, the excerpt verdict — goes through here, so
// all of them follow exactly the same rules.
// `web` — a verdict from checkBlocked() for a page that blocks scripts: where
// it was seen open (kept as a source) or closed (kept in dataHistory).
//
// What is staged is a CHANGE, not a finished job: the plain fields to set, the
// history entries to add, the source to note and the question to raise. It is
// applied at the write (applyChange) to the job as it is stored THEN, so a
// note the user typed on the question, feedback they attached, or a history
// entry written meanwhile is kept — not replaced by the copy read at the start.
function stageLane(run, j, boardPresence, httpState, status, web = null) {
  const today = run.today();
  // The run's clock, so a strike is only counted when the last one is old
  // enough (lanes.mjs STRIKE_GAP_HOURS): searches run many times a day now,
  // and a short outage must not reach "gone twice" within the hour.
  let r = resolveLane(boardPresence, httpState, j, { deadStrikesRequired: run.deadStrikesRequired, now: run.clock });
  const wasDeprecated = j.listing === "deprecated";

  // Deprecated, and still deprecated: there is nothing to tell. Writing it
  // anyway would re-count the same role as "deprecated" every run and refresh
  // its updated_at, so the 60 days a deprecated role is re-checked for
  // (lanes.mjs shouldRecheck) would never run out.
  if (wasDeprecated && r.listing === "deprecated") return;
  // The same holds for a removed role with no sign of life: not listed, and
  // its page did not load. The re-check exists so a WRONG removal can heal,
  // and only a live signal can show one was wrong. Without this,
  // one 500 from a req's API brought a role the user had once kept straight
  // back as active ("posting is reachable again"), and a removed role with no
  // strikes on record was re-asked as "gone once", and "the page still
  // loads" was raised for a page that had not loaded at all.
  if (wasDeprecated && boardPresence !== "listed" && httpState !== "ok") return;

  // The user already answered this exact question with "Keep it". Asking
  // again is nagging, not asking (lanes.mjs answeredByUser).
  if (r.review && answeredByUser(j, r.review.code)) {
    r = { ...r, listing: j.listing === "review" ? "review" : "active", review: null };
  }

  const fields = {
    listing: r.listing || "active",
    boardPresence,
    deadStrikes: r.deadStrikes,
    unreadableStrikes: r.unreadableStrikes,
    verifiedAt: today, lastVerified: today,
    httpStatus: status
  };
  if (r.lastStrikeAt !== undefined) fields.lastStrikeAt = r.lastStrikeAt;
  if (r.strikeSkipped) run.strikesHeld++;
  const change = { fields, history: [], seenOpen: "", reason: null };
  let outcome;
  if (web?.verdict === "live" && web.url) change.seenOpen = web.url;
  if (web?.verdict === "dead") {
    change.history.push({ date: today, field: "listing", from: j.listing, to: fields.listing,
      reason: `page blocks scripts; web check: ${web.evidence || "listed as closed"}` });
  }
  if (r.listing === "deprecated") {
    fields.deprecatedReason = r.reason || "no longer available";
    outcome = "deprecated";
  } else if (r.review) {
    if (!run.reviewOk) return;                    // pre-review-lane app data: leave it alone
    change.reason = r.review;
    outcome = "review";
  } else if (wasDeprecated) {
    // A wrong deprecation heals itself — and says so, in the job's own history.
    fields.deprecatedReason = "";
    change.history.push({
      date: today, field: "listing", from: "deprecated", to: fields.listing,
      reason: boardPresence === "listed"
        ? "still listed on the employer's own job board — the earlier removal was wrong"
        : "posting is reachable again"
    });
    outcome = "resurrected";
  } else if (boardPresence === "listed" || httpState === "ok") {
    outcome = "verified";
  } else {
    // Left in its lane with a strike against it (an unread page on an unread
    // board, or a kept role whose page failed): still written, so the strikes
    // and the check date stick, but never counted as "confirmed still open".
    outcome = "unconfirmed";
  }
  run.staged.set(j.id, { base: j, change, outcome });
}

/** A staged change, applied to the job as it is stored now. */
function applyChange(job, change, today) {
  const next = { ...job, ...change.fields };
  if (change.seenOpen) {
    next.sources = [...(Array.isArray(job.sources) ? job.sources : []).filter(x => x?.name !== SEEN_OPEN),
      { name: SEEN_OPEN, url: change.seenOpen }];
  }
  if (change.history.length) {
    next.dataHistory = [...(Array.isArray(job.dataHistory) ? job.dataHistory : []), ...change.history].slice(-KEEP_HISTORY);
  }
  // withReviewReason keeps the feedback the user filed on a question that is
  // still open (the app's "Tell agent"); a decided one's stays in `decisions`.
  if (change.reason) next.review = withReviewReason(job, change.reason, today);
  return next;
}

// ---------- research on tracked roles ----------
// What enrichJob() changed on a tracked role: the fields it set (a field it
// removed is set to undefined) and the history entries it added. null when
// it changed nothing.
function researchOf(base, out) {
  const same = (a, b) => payloadText({ v: a }) === payloadText({ v: b });
  const fields = {};
  for (const k of new Set([...Object.keys(base), ...Object.keys(out)])) {
    if (k === "id" || k === "updated_at" || k === "deleted" || k === "dataHistory") continue;
    if (!same(base[k], out[k])) fields[k] = out[k];
  }
  // enrich.mjs keeps the last 40 entries, so the old ones may not all be
  // there: what is new is whatever the role did not already hold.
  const had = new Map();
  for (const e of Array.isArray(base.dataHistory) ? base.dataHistory : []) {
    const t = payloadText({ v: e });
    had.set(t, (had.get(t) || 0) + 1);
  }
  const history = [];
  for (const e of Array.isArray(out.dataHistory) ? out.dataHistory : []) {
    const t = payloadText({ v: e });
    if (had.get(t)) had.set(t, had.get(t) - 1); else history.push(e);
  }
  return Object.keys(fields).length || history.length ? { base, fields, history } : null;
}

// The fields research is made from. Research for a role whose employer or
// place changed meanwhile describes another role.
const RESEARCH_INPUTS = ["company", "loc", "remote"];

/**
 * Fresh research, applied to the role as it is stored now — or null when it
 * no longer fits: the user changed the employer or the place, or edited one
 * of the researched fields, while the search ran (the next search redoes it
 * from their version), or the result would break a data check.
 */
function withResearch(run, current, { base, fields, history }) {
  const same = (a, b) => payloadText({ v: a }) === payloadText({ v: b });
  const inputs = [...RESEARCH_INPUTS, ...Object.keys(fields)];
  if (!inputs.every(k => same(current[k], base[k]))) return null;
  const next = { ...current, ...fields };
  if (history.length) {
    next.dataHistory = [...(Array.isArray(current.dataHistory) ? current.dataHistory : []), ...history].slice(-KEEP_HISTORY);
  }
  const broke = newGateErrors(current, next, run.gate);
  if (broke.length) {
    run.task.log(`The new research on ${base.company} — ${base.role} was not saved: it would have broken a data check (${broke.map(f => f.msg).join("; ").slice(0, 200)}).`);
    return null;
  }
  return next;
}

/** Will this role be in the review lane, undecided, once its staged change lands? */
function openAfter(job, staged) {
  if (!staged) return job.listing === "review" && !job.review?.decision;
  return staged.change.fields.listing === "review" && (!!staged.change.reason || !job.review?.decision);
}

// ---------- step 4: two-signal liveness for tracked roles ----------
async function recheckTracked(run, { postings, health, allBoards }) {
  const { task, ctx, cfg } = run;
  const index = indexPostings(postings);
  const covered = coveredCompanies(health);
  const eligible = run.jobs.filter(j => shouldRecheck(j, run.clock));
  if (!eligible.length) { task.log("There are no tracked roles to re-check yet."); return; }
  task.setPhase("checking", `Checking ${plural(eligible.length, "tracked role")}…`);

  // First signal for every role, then the plausibility guard, and only then
  // any verdict. An employer whose tracked roles nearly all read "absent" in
  // one run is a matching problem far more often than a hiring freeze; its
  // board is treated as unknown for this run, and the run says so.
  const guarded = applyAbsenceGuard(eligible.map(j => ({
    job: j, company: j.company, listing: j.listing, boardPresence: boardPresenceOf(j, index, covered)
  })));
  for (const s of guarded.suspects) {
    run.doubted.push(s);
    task.log(`${s.detail[0].toUpperCase()}${s.detail.slice(1)}. ${s.company}'s board is being treated as unread for this search.`);
  }

  // A role the board lists needs no fetch — the board already answered —
  // unless its page is one that could say "this role is closed" (Gate A's
  // "listed, but the page says closed" row can only fire if someone reads it).
  const toFetch = [];
  for (const c of guarded.checks) {
    const board = boardByName(c.job.company, allBoards);
    if (c.boardPresence === "listed" && !livenessReadsPage(c.job.link, board)) stageLane(run, c.job, "listed", "ok", 200);
    else toFetch.push({ ...c, board });
  }
  // Roles the board does not list come first: their page is the only other
  // evidence there is. A listed role's page is read only to catch the rare
  // "closed" notice. Within each, longest-unchecked first, so a tracker with
  // more roles than one run reads still gets round to all of them.
  const lastSeen = j => String(j.lastVerified || j.verifiedAt || "");
  const listedLast = c => (c.boardPresence === "listed" ? 1 : 0);
  toFetch.sort((a, b) => listedLast(a) - listedLast(b) || lastSeen(a.job).localeCompare(lastSeen(b.job)));
  const maxPages = countFrom(cfg.MAX_PAGE_CHECKS, MAX_PAGE_CHECKS);
  // Over the limit, the board still settles a role it lists; only the page
  // read is skipped. The rest are not written at all and wait for next time.
  const over = toFetch.slice(maxPages);
  for (const c of over) if (c.boardPresence === "listed") stageLane(run, c.job, "listed", "ok", 200);
  const waiting = over.filter(c => c.boardPresence !== "listed").length;
  if (waiting) {
    task.log(`${plural(waiting, "tracked role")} ${waiting === 1 ? "was" : "were"} left for the next search — ` +
      `${plural(maxPages, "posting")} ${maxPages === 1 ? "is" : "are"} read per run, longest-unchecked first.`);
  }

  const needsModel = [];
  let blockedChecks = 0;
  // A site that asked us to slow down said nothing about the req: the role is
  // not written at all (no strike, no question) and waits for the next search.
  // Once Workday has asked — in the board poll or in a check here — no more
  // Workday links are asked about this search.
  let workdayLimited = health.some(h => h?.limited);
  let leftLimited = 0;
  for (const c of toFetch.slice(0, maxPages)) {
    run.alive();
    const j = c.job;
    if (workdayLimited && c.boardPresence !== "listed" && isWorkdayLink(j.link)) { leftLimited++; continue; }
    const live = await run.guard(checkLiveness(j.link, { fetch: ctx.fetch, board: c.board, signal: task.signal, workdayPacer: run.workday }));
    await run.pause(CHECK_PAUSE_MS);
    const httpState = httpStateOf(live);

    if (c.boardPresence === "listed") {
      // The board wins over a failed fetch; only the employer's own "closed"
      // on the page is worth a question (lanes.mjs resolveLane). The status
      // recorded is the one the page really gave — the board settles the lane,
      // not what the fetch answered.
      if (httpState === "closed") stageLane(run, j, "listed", "closed", live.status);
      else stageLane(run, j, "listed", "ok", live.status > 0 ? live.status : 200);
      continue;
    }

    if (live.limited && isWorkdayLink(j.link)) workdayLimited = true;
    // An ATS's own API asking us to slow down: nothing a web lookup can add.
    if (live.limited && live.via) { leftLimited++; continue; }

    // A page that blocks scripts (an employer's own site answering 403) says
    // nothing about the req. Look it up on the web instead of counting another
    // "couldn't read" — three of those used to park the role in Needs your
    // input every time.
    if (httpState === "ambiguous" && c.boardPresence === "unknown" && BLOCKED_STATUS.has(live.status) &&
        blockedChecks < cfg.MAX_BLOCKED_CHECKS) {
      blockedChecks++;
      needsModel.push({ kind: "blocked", job: j, presence: c.boardPresence, live });
      continue;
    }
    // A second opinion only when the board can't settle it and there is a
    // page excerpt to judge.
    if (httpState === "ambiguous" && c.boardPresence === "unknown" && live.excerpt) {
      needsModel.push({ kind: "excerpt", job: j, presence: c.boardPresence, live });
      continue;
    }
    // Asked to slow down, past the web lookups this run makes: no strike.
    if (live.limited) { leftLimited++; continue; }
    stageLane(run, j, c.boardPresence, httpState, live.status);
  }
  if (leftLimited) {
    task.log(`${plural(leftLimited, "tracked role")} ${leftLimited === 1 ? "was" : "were"} left for the next search: ` +
      `the site asked Job Hound to slow down, so ${leftLimited === 1 ? "its posting was" : "their postings were"} not read. Nothing was counted against ${leftLimited === 1 ? "it" : "them"}.`);
  }

  if (needsModel.length) task.log(`${plural(needsModel.length, "posting")} couldn't be judged from the page alone — asking for a second opinion…`);
  await mapLimit(needsModel, MODEL_CALLS_AT_ONCE, async w => {
    const j = w.job;
    const name = `${j.company} — ${j.role}`;
    if (w.kind === "blocked") {
      const v = await checkBlocked({ ctx, task, job: j });
      if (v.error) {
        // A blocked page is looked up on the web BEFORE a strike counts. A lookup
        // that failed was never made, so nothing is counted and the role is
        // not written: it waits for the next search, as the message says.
        noteFailure(run, `the web check for ${name}`, v.error, run.downFor("discover"),
          "The failed check was not counted against it, and the role will be checked again on the next search.");
        return;
      }
      const said = v.verdict === "live" ? "it is still open" : v.verdict === "dead" ? "it has closed" : "it couldn't tell";
      task.log(`${name}: the page blocks automated reading (HTTP ${w.live.status}); a web check says ${said}.`);
      stageLane(run, j, w.presence, v.verdict === "live" ? "ok" : v.verdict === "dead" ? "gone" : "ambiguous", w.live.status, v);
      return;
    }
    let verdict = "unclear";
    try {
      const r = await run.ask({
        stage: "discover", step: "open", system: LIVENESS_SYSTEM, schema: LIVENESS_SCHEMA,
        prompt: buildLivenessPrompt({ job: j, excerpt: w.live.excerpt, reason: w.live.reason })
      });
      verdict = r?.data?.verdict;
    } catch (e) {
      if (task.signal?.aborted || e?.cancelled) throw new TaskCancelled();
      noteFailure(run, name, reasonOf(e), e);
    }
    // No usable verdict is "unclear" — never a guessed "dead".
    stageLane(run, j, w.presence, verdict === "dead" ? "gone" : verdict === "live" ? "ok" : "ambiguous", w.live.status);
  }, task.signal);

  if (run.strikesHeld) {
    const n = run.strikesHeld;
    task.log(`${plural(n, "tracked role")} couldn't be confirmed this time, but ${n === 1 ? "its" : "their"} last failed check was ` +
      `less than ${STRIKE_GAP_HOURS} hours ago, so ${n === 1 ? "it was" : "they were"} not counted again yet.`);
  }
}

// ---------- step 8b: tracked roles whose research has gone stale ----------
// A tracked role whose location figures are older than the
// metro research is kept, or were read for a city it is no longer in (its
// location was edited in the app), is researched again — and so is one whose
// culture research names another employer than it now does. Nothing is
// written here: the result lands at the write, on the role as it is stored
// then (withResearch). enrich.mjs caches per metro and per employer, so the
// second role in a city costs nothing.
async function refreshTracked(run, enrich) {
  const { task, cfg } = run;
  if (typeof enrich?.enrichJob !== "function") return;
  // With no setup row (data from before setups) the setup in use is the
  // defaults, not the user's: its bedroom count and places would rewrite the
  // figures their own setup researched, to be researched again once it
  // arrives. The location figures wait for it; the run said why.
  const asks = (fn, job) => typeof fn === "function" && !!fn.call(enrich, job, { now: run.clock, setup: run.setup });
  const stale = job => {
    try {
      return (run.setupStored && asks(enrich.locationStale, job)) || asks(enrich.cultureStale, job);
    } catch { return false; }   // a question about one role must not stop the search
  };
  const due = run.jobs.filter(j => isObject(j) && j.listing !== "deprecated" &&
    j.review?.decision !== "dismissed" &&                         // set aside by the user
    run.staged.get(j.id)?.outcome !== "deprecated" &&             // closing this run: nothing to research
    stale(j));
  if (!due.length) return;
  // Only so many per run, and some roles are due on every run (a figure no
  // page has: their research changes nothing, so nothing about them moves).
  // Taken in rowid order, the same few would be picked every time and the
  // rest would wait for ever, a role the user moved to another city among
  // them. So: moved roles first (their figures are for the wrong place), then
  // the roles tried longest ago (enrich.mjs stamps `locResearch.tried`), never
  // tried before any. Array sort is stable: ties keep the stored order.
  const moved = job => {
    try { return asks(enrich.locationMoved, job) || asks(enrich.cultureStale, job); } catch { return false; }
  };
  const tried = job => (typeof job.locResearch?.tried === "string" ? job.locResearch.tried : "");
  const order = due.map(job => ({ job, moved: moved(job), tried: tried(job) }));
  order.sort((a, b) => (b.moved - a.moved) || (a.tried < b.tried ? -1 : a.tried > b.tried ? 1 : 0));
  const max = countFrom(cfg.MAX_LOCATION_REFRESH, MAX_LOCATION_REFRESH);
  const now = order.slice(0, max).map(o => o.job);
  task.setPhase("researching", `Bringing the research on ${plural(now.length, "tracked role")} up to date…`);
  for (const job of now) {
    run.alive();
    try {
      const out = await run.guard(enrich.enrichJob(job, { ctx: run.ctx, task, profile: run.profile, setup: run.setup }));
      if (!isObject(out) || out === job || out.id !== job.id) continue;
      const research = researchOf(job, out);
      if (research) run.refreshed.set(job.id, research);
    } catch (e) {
      if (task.signal?.aborted || e?.cancelled) throw new TaskCancelled();
      task.log(`Couldn't bring the research on ${job.company} — ${job.role} up to date (${reasonOf(e)}). It will be tried again on the next search.`);
    }
  }
  const left = due.length - now.length;
  if (left) {
    task.log(`${plural(left, "more tracked role")} ${left === 1 ? "is" : "are"} due fresh research and will get it on a later search — ` +
      `${plural(max, "role")} ${max === 1 ? "is" : "are"} brought up to date per run.`);
  }
}

// One model failure: counted, said once in plain words, and the run goes on.
// `then` — what happens next, when the plain "tried again" says too little.
function noteFailure(run, what, why, err, then = "It will be tried again on the next search.") {
  run.failed++;
  run.firstProblem ||= why;
  if (STOPPERS.has(err?.kind)) {
    if (run.saidStopped) return;
    run.saidStopped = true;
    run.task.log(`The AI model can't be used right now: ${why} Whatever still needed it was left for the next search.`);
    return;
  }
  run.task.log(`Couldn't finish ${what} this time (${why}). ${then}`);
}

// ---------- step 6: read one posting, then score it ----------
// One posting per call, facts first and fit second. Wrapped so a posting the
// model can't process is counted and skipped rather than failing the run.
async function readPosting(run, p) {
  try {
    const facts = await run.ask({
      stage: "discover", step: "reading", system: EXTRACT_SYSTEM, schema: EXTRACT_SCHEMA, prompt: buildFactsPrompt({ posting: p })
    });
    const ex = facts?.data;
    if (!isObject(ex)) throw new Error("the posting's details came back unreadable");
    const fit = await run.ask({
      stage: "score", step: "scoring", system: SCORE_SYSTEM, schema: FIT_SCHEMA,
      prompt: buildScorePrompt({ profile: run.profile, feedback: run.feedback, extract: ex, posting: p })
    });
    const s = fit?.data;
    if (!isObject(s) || !Number.isFinite(scoreOf(s.rolefit))) throw new Error("the fit score came back unreadable");
    return { posting: p, extract: ex, score: s };
  } catch (e) {
    if (run.task.signal?.aborted || e?.cancelled) throw new TaskCancelled();
    noteFailure(run, `${p.title} at ${p.company}`, reasonOf(e), e);
    return null;
  }
}

// ---------- step 7: one scored posting → a job in its lane, or nothing ----------
function assemble(run, { posting: p, extract: ex, score: s }) {
  const { profile, settings, task } = run;
  const today = run.today();
  const band = isObject(profile.target_total_comp_usd) ? profile.target_total_comp_usd : {};
  const rolefit = Math.max(1, Math.min(10, Math.round(scoreOf(s.rolefit))));
  const title = String(ex.title || p.title || "").trim();
  const flags = (Array.isArray(s.flags) ? s.flags : []).filter(f => typeof f === "string" && f.trim());

  const quote = verbatimQuote(ex.salaryQuote, p);
  if (ex.salaryQuote && !quote) {
    task.log(`${title} at ${p.company}: the pay figure the model gave isn't in the posting's text, so no salary was recorded.`);
  }
  const nums = moneyNums(quote);
  const ceiling = nums.length ? Math.max(...nums) : 0;
  const compBelowFloor = (band.min > 0 && ceiling > 0 && ceiling < band.min)
    ? `tops out at $${Math.round(ceiling / 1000)}K, under your $${Math.round(band.min / 1000)}K floor` : "";
  const prefs = listOf(profile.locations?.preferred).map(x => x.toLowerCase());
  const locStr = String(ex.location || p.location || "");
  const locationOutside = (prefs.length && locStr && !prefs.some(pl => locStr.toLowerCase().includes(pl)))
    ? `${locStr} isn't on your locations list` : "";
  const avoidHit = listOf(profile.avoid).find(a =>
    a.length > 3 && `${title} ${p.company}`.toLowerCase().includes(a.toLowerCase())) || "";

  const lane = laneForNewRole({
    rolefit, minFit: settings.min_fit_to_add, bubble: settings.bubble_band,
    compBelowFloor, hardRequirements: flags, locationOutside, avoidHit
  });
  if (!lane) return null;                                    // far below threshold — genuinely not a fit
  if (lane.listing === "review" && !run.reviewOk) return null; // pre-review-lane app data

  // Gate C at write time: "posted" only when the quote was read off the
  // employer's own page or ATS. A copy — a job board, or a search snippet
  // for a page that blocks scripts — is written as an estimate.
  const pay = salaryFields(quote, { url: p.url, read: !p.unread, band });
  const scores = { rolefit };
  if (pay?.comp) scores.comp = pay.comp;
  const why = { rolefit: { note: String(s.note || ""), src: p.url } };
  if (pay?.whyComp) why.comp = pay.whyComp;

  const job = {
    id: jobIdFor(p.url), company: p.company, role: title,
    loc: locStr || (ex.remote ? "Remote" : "—"),
    link: p.url,
    level: ex.level || "", tech: (Array.isArray(ex.tech) ? ex.tech : []).slice(0, 8),
    fit: ex.summary || "", scores, why,
    flags: flags.slice(0, 3),
    status: "Not applied", source: "agent", listing: lane.listing,
    foundDate: today, verifiedAt: today, lastVerified: today, httpStatus: 200,
    boardPresence: "listed", deadStrikes: 0, unreadableStrikes: 0,
    sources: [{ name: "posting", url: p.url }],
    deleted: false
  };
  // Gate B: a salary is only ever written together with its provenance.
  if (pay) {
    job.salary = pay.salary;
    job.salaryQuote = pay.salaryQuote;
    job.salarySource = pay.salarySource;
  }
  if (lane.listing === "review") {
    job.review = {
      reasons: lane.reasons.map(r => ({ ...r, src: p.url })),
      since: today, decision: null, decidedAt: "", decidedBy: "", note: ""
    };
  }
  return job;
}

// ---------- step 9: gate checks on the roles being added ----------
// A new role that fails a hard gate is not written as fact: it goes to the
// review lane with the failure spelled out, for the user to settle.
function gateNewRole(run, job) {
  const errors = gateErrors(job, run.gate);
  if (!errors.length) return job;
  // A pay figure that fails its gates is not stored at all — not even on a
  // role that is only waiting for the user's call. Gate B's rule is that a
  // salary never exists without its verbatim quote and its source; the review
  // lane is for the question, not for keeping the unsourced figure.
  const payDropped = errors.some(f => PAY_GATES.has(f.gate)) && (job.salary !== undefined || job.salaryQuote !== undefined || job.salarySource !== undefined);
  const reason = gateReason(job, errors, { payDropped });
  if (payDropped) job = withoutPay(job);
  if (!run.reviewOk) {
    run.task.log(`${job.role} at ${job.company} was not added: ${reason.detail}.`);
    return null;
  }
  run.task.log(`${job.role} at ${job.company} needs your call: ${reason.detail}.`);
  const earlier = (job.review?.reasons || []).filter(r => r.code !== reason.code);
  return {
    ...job,
    listing: "review",
    review: {
      reasons: [reason, ...earlier].slice(0, 6),
      since: job.review?.since || run.today(), decision: null, decidedAt: "", decidedBy: "", note: ""
    }
  };
}

// ---------- step 10: the one write ----------
// Synchronous from the first read to the last write, inside one transaction:
// either the whole run lands or none of it does, and nothing the user did in
// the meantime is overwritten with this run's older copy.
function commit(run, adds, { candidates, capped, discovered, models }) {
  const { store, task, profile } = run;
  return store.transaction(() => {
    const rows = store.listJobRows({ includeDeleted: true });
    const stored = new Map(rows.map(r => [r.id, r]));
    // Every req the tracker holds NOW, however its link is written — for a role
    // the user added by hand while the search ran (prefilter() already turned
    // away everything that was there when it started).
    const held = existingKeys(rows.map(r => ({ link: r.payload?.link })));
    const counts = { added: 0, deprecated: 0, verified: 0, unconfirmed: 0, resurrected: 0, toReview: 0, refreshed: 0 };
    const writes = [];
    const today = run.today();

    // A tracked role may have a lane change, fresh research, or both.
    for (const id of new Set([...run.staged.keys(), ...run.refreshed.keys()])) {
      const row = stored.get(id);
      if (!row || row.deleted) continue;                         // deleted while the search ran — it stays deleted
      let current = { ...row.payload, id: row.id };
      let changed = false;

      const research = run.refreshed.get(id);
      const researched = research ? withResearch(run, current, research) : null;
      if (researched) { current = researched; changed = true; counts.refreshed++; }

      const staged = run.staged.get(id);
      if (staged) {
        const { base, change, outcome } = staged;
        // The user moved it or answered its question meanwhile. Their decision
        // is newer than this run's evidence; the next run starts from it.
        const moved = (current.listing || "active") !== (base.listing || "active") ||
          (current.review?.decision || null) !== (base.review?.decision || null);
        const next = moved ? null : applyChange(current, change, today);
        const broke = next ? newGateErrors(current, next, run.gate) : [];
        if (broke.length) {
          task.log(`${base.company} — ${base.role} was left as it was: the update would have broken a data check (${broke.map(f => f.msg).join("; ").slice(0, 200)}).`);
        } else if (next) {
          current = next;
          changed = true;
          if (outcome === "deprecated") counts.deprecated++;
          else if (outcome === "review") counts.toReview++;
          else if (outcome === "unconfirmed") counts.unconfirmed++;
          else { counts.verified++; if (outcome === "resurrected") counts.resurrected++; }
        }
      }
      if (changed) writes.push(current);
    }
    for (const job of adds) {
      if (stored.has(job.id)) continue;                          // added (or deleted) by the user while the search ran
      const key = reqKey(job.link);
      if (held.has(postingIdentity(job.link)) || (key && held.has(key))) continue;   // …under another form of its link
      writes.push(job);
      if (job.listing === "review") counts.toReview++; else counts.added++;
    }
    if (writes.length) store.upsertJobs(writes);

    // Propose — never apply — profile changes implied by the decision history.
    let proposed = 0;
    if (run.reviewOk) {
      const decisions = store.getSetting("decisions", null) || { items: [], proposals: [] };
      const fresh = buildProposals(decisions, profile, run.clock);
      if (fresh.length) {
        store.updateSetting("decisions", d => ({
          ...(isObject(d) ? d : {}),
          proposals: [...fresh, ...((isObject(d) && Array.isArray(d.proposals)) ? d.proposals : [])].slice(0, 10)
        }), { items: [], proposals: [] });
        proposed = fresh.length;
      }
    }

    const at = isoNow(run.clock);
    const reviewOpen = store.listJobs().filter(j => j.listing === "review" && !j.review?.decision).length;
    const unreadable = run.unreadable;
    const entry = {
      date: at,
      added: counts.added,
      deprecated: counts.deprecated,
      verified: counts.verified,
      unconfirmed: counts.unconfirmed,
      resurrected: counts.resurrected,
      to_review: counts.toReview,
      proposals_filed: proposed,
      boards_unreadable: unreadable,
      boards_doubted: run.doubted.map(s => s.company),
      review_open: reviewOpen,
      review_deferred: capped.reviewDeferred,
      notes: `search run · ${candidates} candidates screened` +
        (counts.resurrected ? ` · ${counts.resurrected} wrongly-deprecated role(s) restored` : "") +
        // The notes name any ambiguous listings left active.
        (counts.unconfirmed ? ` · ${counts.unconfirmed} role(s) left as they were though their posting couldn't be read` : "") +
        (counts.refreshed ? ` · ${counts.refreshed} tracked role(s) brought up to date` : "") +
        (unreadable.length ? ` · ${unreadable.length} board(s) unreadable` : "") +
        run.doubted.map(s => ` · not believed: ${s.detail}`).join("") +
        (discovered.found ? ` · ${discovered.found} found by web search` : "") +
        (discovered.newBoards ? ` · ${discovered.newBoards} new employer board(s) now watched` : "") +
        (run.webSearchProblem ? ` · the web search didn't work (${run.webSearchProblem})` : "") +
        (capped.note ? ` · ${capped.note}` : "") +
        (run.failed ? ` · ${run.failed} posting(s) the model couldn't process this run (first problem: ${run.firstProblem})` : "") +
        ` · ${models}`
    };
    store.updateSetting("agent_log", log => ({
      runs: [entry, ...((isObject(log) && Array.isArray(log.runs)) ? log.runs : [])].slice(0, KEEP_RUNS)
    }), { runs: [] });
    // last_run is when this run STARTED reading, not when it ended: a "Run
    // now" pressed while it ran is newer than anything it saw, so it stays
    // standing and the scheduler starts the follow-up as soon as this ends.
    // With no agent setting yet (a Run now before the scheduled search was
    // ever set up) the row made here says the schedule is off: the app shows
    // it off, and the scheduler reads a row without `enabled` as on.
    store.updateSetting("agent", agent => ({
      ...(isObject(agent) ? {} : { enabled: false }),
      ...answeredBy(agent, run.startedAt), last_run: run.startedAt
    }), null);
    return { entry, counts };
  });
}

/**
 * The agent setting once a run that started at `startedAt` has answered it:
 * a request made before the run began is cleared; one made after it is kept.
 */
function answeredBy(agent, startedAt) {
  const base = isObject(agent) ? agent : {};
  const asked = Date.parse(typeof base.run_requested === "string" ? base.run_requested : "");
  const later = Number.isFinite(asked) && asked > Date.parse(startedAt);
  return { ...base, run_requested: later ? base.run_requested : null };
}

// ---------- the pipeline ----------
/**
 * @param {object} task  tasks/engine.mjs Task (signal, options, log, setPhase, costUsd)
 * @param {object} ctx   the server's context (app.mjs). Used: store, llm, fetch, now, log. Optional, for tests and tuning:
 *        ctx.enrich  { resolveCorrections, enrichJob } in place of ./enrich.mjs
 *        ctx.search  { boards, sleep, env, config, random } — the roster (in place of the setup's packs), the pause between requests,
 *                    the environment readConfig() reads, overrides for its values, and where Workday's terms and tenants start (0 to 1)
 * @returns {Promise<object>} the run summary (the `agent_log` entry) plus `counts` and `message`
 */
export async function searchPipeline(task, ctx) {
  const opts = ctx.search || {};
  const store = ctx.store;
  const signal = task.signal;
  const clock = () => (typeof ctx.now === "function" ? ctx.now() : new Date());
  const cfg = { ...readConfig(opts.env || process.env), ...(opts.config || {}) };

  const alive = () => { if (signal?.aborted) throw new TaskCancelled(); };
  // Await something of the domain's or another module's; if the task was
  // cancelled meanwhile, whatever it threw (or returned) becomes TaskCancelled.
  const guard = async promise => {
    try { const value = await untilCancelled(Promise.resolve(promise), signal); alive(); return value; }
    catch (e) { if (signal?.aborted || e?.cancelled) throw new TaskCancelled(); throw e; }
  };
  const pause = ms => (opts.sleep ? guard(opts.sleep(ms)) : sleepFor(ms, signal));

  // ----- 1. what the run works from -----
  // Everything below is read after this moment, so a request made before it
  // is answered by this run (answeredBy).
  const startedAt = isoNow(clock);
  const savedProfile = store.getSetting("profile", null);
  const profile = isObject(savedProfile) ? savedProfile : {};
  // The user's setup, read once beside the profile and handed to every step
  // that needs it, so one run never mixes two setups. readSetup never throws:
  // a damaged or missing row reads as the defaults. The built-in roster is the
  // packs it chose (none at first: the open-web search finds employers for
  // any field); a caller that hands in its own roster (the tests) keeps it.
  const storedSetup = store.getSetting(SETUP_KEY, null);
  const setup = readSetup(storedSetup);
  // No row at all is data from before setups existed (the walk-through writes
  // one at its first step): the defaults above are not the user's choice.
  const setupStored = storedSetup != null;
  const roster = (opts.boards || rosterFor(setup, BOARDS)).filter(isBoard);
  const titles = listOf(profile.target_titles);
  if (!titles.length) {
    const message = "Your profile has no target job titles yet, so there is nothing to search for. Add the titles you are looking for under Profile, then run the search again.";
    task.setPhase("done", message);
    // The request was answered (with this message); left standing it would
    // start the same search again every hour.
    if (store.getSetting("agent", null)?.run_requested) {
      store.updateSetting("agent", agent => answeredBy(agent, startedAt), {});
    }
    return { ok: false, skipped: true, message };
  }

  // ----- 1b. a model to ask -----
  // With no AI provider ready (none installed or signed in, every one turned
  // off, or the model chosen for a step no longer offered), every posting's
  // reading and scoring fails. Until December 2026 the run went on anyway:
  // it read the boards, re-checked the tracked roles, failed every model
  // call, and then RECORDED the run — stamped agent.last_run — so the next
  // scheduled search was not due for another day or week, even if a provider
  // was connected a minute later. So the search stops here instead, before
  // any work and before any model is asked: no run is recorded, last_run
  // stays where it was, and the task's result says `noModel`, which the
  // scheduler does not count as a search that ran (scheduler.mjs). A request
  // made before this run is answered, as with no titles above.
  if (typeof ctx.llm?.usable === "function") {
    let ready = null;
    try { ready = await guard(ctx.llm.usable(SEARCH_STAGES, task.options?.model)); }
    catch (e) {
      if (e instanceof TaskCancelled) throw e;
      ready = null;      // the check itself failed: the steps below find out for themselves
    }
    if (ready && ready.ok === false) {
      const agent = store.getSetting("agent", null);
      const scheduled = isObject(agent) && agent.enabled !== false;
      const reason = typeof ready.reason === "string" && ready.reason ? ready.reason : "No AI model can be reached right now.";
      const message = `${reason} The search needs an AI model to read and score postings, so it stopped before starting. ` +
        (scheduled
          ? "Your scheduled search starts by itself as soon as a model can be reached — see AI providers & models in Agent."
          : "Fix this under AI providers & models in Agent, then run the search again.");
      task.setPhase("done", message);
      if (agent?.run_requested) store.updateSetting("agent", a => answeredBy(a, startedAt), {});
      return { ok: false, skipped: true, noModel: true, stage: ready.stage || "", message };
    }
  }

  // The scheduler starts no search until there is a setup (scheduler.mjs);
  // one asked for still runs, and says what it did without one.
  if (!setupStored) task.log(NO_SETUP_YET);

  const watched = watchLlm(ctx.llm, signal);
  // Workday limits how fast it is asked, so one pacer spaces every request
  // this search sends it: the board poll, the checks of tracked Workday links
  // and the postings the web search reads (boards.mjs workdayPacer). Every
  // step below fetches through wctx.fetch.
  const workday = workdayPacer({ sleep: pause, signal });
  const wctx = { ...ctx, llm: watched.llm, fetch: workday.wrap(ctx.fetch) };

  // The review lane arrived with payload schema 3. Data written by an older
  // app bundle (an import that says so) keeps the old two-lane behaviour; a
  // local install that has never said is current.
  const schemaVersion = Number(store.getSetting("schema_version", null)?.version) || cfg.SCHEMA_VERSION;
  const run = {
    task, ctx: wctx, store, cfg, profile, setup, setupStored, clock, alive, guard, pause, startedAt, workday,
    // What every data check a write passes is asked with (newGateErrors,
    // gateNewRole): the same setup and home city the research was done for.
    gate: { now: clock, setup, home: profile.based_in },
    today: () => utcDay(clock),
    reviewOk: schemaVersion >= cfg.SCHEMA_VERSION,
    deadStrikesRequired: Math.max(MIN_DEAD_STRIKES, countFrom(cfg.DEAD_STRIKES_REQUIRED, MIN_DEAD_STRIKES)),
    jobs: store.listJobs(),
    staged: new Map(),            // job id → { base, change, outcome } (stageLane, applied by applyChange)
    refreshed: new Map(),         // job id → { base, fields, history } (refreshTracked, applied by withResearch)
    doubted: [],                  // employers the plausibility guard did not believe
    unreadable: [],
    strikesHeld: 0,               // strikes not counted because the last one is too recent (stageLane)
    failed: 0, firstProblem: "", saidStopped: false, webSearchProblem: "",
    downFor: stage => watched.down.get(stage) || null,
    feedback: [],
    settings: null,
    ask: async args => {
      const r = await wctx.llm.structured({ ...args, signal, override: task.options?.model });
      if (Number.isFinite(r?.costUsd)) task.costUsd = (Number(task.costUsd) || 0) + r.costUsd;
      return r;
    }
  };
  if (!run.reviewOk) task.log("Your data is from an older version of the app, so roles that need a decision are left out until it has been updated.");
  const tuned = isObject(profile.run) ? profile.run : {};
  run.settings = {
    min_fit_to_add: numberOr(tuned.min_fit_to_add, 6),
    bubble_band: numberOr(tuned.bubble_band, cfg.BUBBLE_BAND),
    max_new_roles_per_run: numberOr(tuned.max_new_roles_per_run, cfg.MAX_NEW)
  };
  const decisions = store.getSetting("decisions", null) || { items: [], proposals: [] };
  const engagement = store.getSetting("engagement", null) || {};
  run.feedback = feedbackDigest(decisions);

  // ----- 2. corrections the user filed -----
  let enrich = ctx.enrich || null;
  if (!enrich) {
    try { enrich = await import("./enrich.mjs"); }
    catch (e) { task.log(`The research step couldn't be loaded (${reasonOf(e)}), so roles are added without culture and location details this time.`); }
  }
  if (typeof enrich?.resolveCorrections === "function") {
    // What each correction is judged against. enrich.mjs puts every corrected
    // job into the list it is handed (so a caller working from that list can't
    // write the old value back), which makes that list no record of "before".
    const before = new Map(run.jobs.map(j => [j.id, j]));
    try {
      const fixed = await guard(enrich.resolveCorrections({ ctx: wctx, task, jobs: [...run.jobs], setup }));
      const changed = (Array.isArray(fixed?.changed) ? fixed.changed : []).filter(j => isObject(j) && j.id != null);
      // Saved now: a settled correction is a finished step, and everything
      // after this must build on the corrected job, not the stale copy.
      // enrich.mjs saves each one itself as it goes; only what is not yet
      // stored exactly so is written here, and never over a deleted role.
      const toSave = [];
      for (const j of changed) {
        const was = before.get(j.id);
        const row = store.getJobRow(j.id);
        if (!was || !row || row.deleted) continue;
        if (payloadText(row.payload) === payloadText(j)) continue;
        const broke = newGateErrors(was, j, run.gate);
        if (broke.length) {
          task.log(`A correction to ${was.company} — ${was.role} was not saved: it would have broken a data check (${broke.map(f => f.msg).join("; ").slice(0, 200)}).`);
          continue;
        }
        toSave.push(j);
      }
      if (toSave.length) store.upsertJobs(toSave);
      // Whatever was saved, here or by enrich.mjs, is what the run builds on.
      run.jobs = store.listJobs();
      if (Number(fixed?.resolved) > 0) task.log(`Settled ${plural(Number(fixed.resolved), "correction")} you filed.`);
    } catch (e) {
      if (signal?.aborted || e?.cancelled) throw new TaskCancelled();
      task.log(`Your corrections couldn't be worked through this time (${reasonOf(e)}). They stay filed for the next search.`);
    }
  }
  alive();

  // ----- 3. the boards -----
  const discoveredBoards = readDiscoveredBoards(store);
  const extraBoards = [...(Array.isArray(profile.watch_boards) ? profile.watch_boards : []), ...discoveredBoards].filter(isBoard);
  const allBoards = [...roster, ...extraBoards];
  task.setPhase("boards", "Reading the employers' job boards…");
  // Big Workday employers are searched by the profile's target titles rather
  // than skimmed for their newest 200 reqs (boards.mjs).
  // Workday's requests are spaced and capped (cfg.MAX_WORKDAY_REQUESTS), so a
  // poll with many Workday employers takes minutes: a progress line now and
  // then shows it is moving.
  let lastProgress = 0;
  const progress = ({ done, total, workdayAsked, workdayBudget }) => {
    const nowMs = Date.now();
    if (done < total && nowMs - lastProgress < PROGRESS_EVERY_MS) return;
    lastProgress = nowMs;
    task.setPhase("boards", `Reading job boards: ${done} of ${total}…` +
      (workdayBudget ? ` (Workday: ${Math.min(workdayAsked, workdayBudget)} of at most ${workdayBudget} requests)` : ""));
  };
  const { postings, health } = await guard(pollBoards(extraBoards, line => ctx.log?.(`search:${line}`), {
    searchTerms: searchTermsFor([{ profile: { target_titles: titles } }]), boards: roster, fetch: wctx.fetch, sleep: pause, signal,
    workdayPacer: workday, workdayBudget: cfg.MAX_WORKDAY_REQUESTS, random: opts.random, progress
  }));
  run.unreadable = health.filter(h => !h.ok).map(h => h.name || h.board);
  const limitedBoards = health.filter(h => h.limited).length;
  if (limitedBoards) {
    task.log(`Workday is limiting requests right now, so ${plural(limitedBoards, "Workday board")} ${limitedBoards === 1 ? "was" : "were"} not read in full. The next search tries again.`);
  }
  const leftForLater = health.filter(h => h.skipped).length;
  if (leftForLater) {
    task.log(`${plural(leftForLater, "Workday board")} ${leftForLater === 1 ? "was" : "were"} left for the next search: a search asks Workday at most ${cfg.MAX_WORKDAY_REQUESTS} times, and each search picks at random which to ask first.`);
  }
  const readable = health.length - run.unreadable.length;
  task.log(`Read ${plural(readable, "job board")} and found ${plural(postings.length, "open posting")}.` +
    (run.unreadable.length ? ` ${run.unreadable.length} couldn't be read this time: ${run.unreadable.slice(0, 8).join(", ")}${run.unreadable.length > 8 ? "…" : ""}.` : ""));

  // ----- 4. tracked roles -----
  await recheckTracked(run, { postings, health, allBoards });
  alive();

  // ----- 5. candidates -----
  // Everything the tracker has ever held counts as "already tracked" —
  // including what the user deleted. A deleted role is not a new find.
  const everRows = store.listJobRows({ includeDeleted: true });
  const existing = existingKeys(everRows.map(r => ({ link: r.payload?.link })));
  // Never re-ask about a "not for me" — by id, or by the req behind its link,
  // whichever form the link comes back in (proposals.mjs isDismissed).
  const dismissed = dismissedKeys(decisions, everRows);
  const candidates = [];
  const seen = new Set();
  const take = p => {
    // A link that isn't a public web page is not a posting, whoever supplied
    // it: a javascript: link would be stored as the role's link and opened
    // from the app; a private address would be fetched every week.
    if (!p || !isWebUrl(p.url)) return;
    // One req, one candidate: the board and the web search often write the
    // same req's URL differently (job-boards. vs boards.greenhouse.io, a
    // ?gh_jid= tail), and both would otherwise be read, scored and added.
    const id = jobIdFor(p.url);
    const keys = [id, postingIdentity(p.url), p.reqKey || reqKey(p.url)].filter(Boolean);
    if (isDismissed(dismissed, p.url) || keys.some(k => seen.has(k))) return;
    keys.forEach(k => seen.add(k));
    candidates.push(p);
  };
  prefilter(postings, profile, existing, cfg.MAX_EXTRACT).forEach(take);

  // Beyond the boards: an open-web search for employers nobody listed
  // (discover.mjs). Its finds go through the same extraction, gates, lanes
  // and fit scoring as everything else.
  let discovered = { found: 0, newBoards: 0 };
  if (cfg.DISCOVER && tuned.discover !== false) {
    task.setPhase("searching", "Searching the web for employers beyond your list…");
    const d = await discover({
      ctx: wctx, task, profile, jobs: run.jobs, engagement,
      covered: [...new Set(health.filter(h => h.ok && h.count > 0).map(h => h.name))],
      known: extraBoards, existing, dismissed, boards: roster, limits: cfg, sleep: pause
    });
    run.webSearchProblem = d.error || "";   // discover() has already told the user
    const before = candidates.length;
    d.postings.forEach(take);
    discovered = { found: candidates.length - before, newBoards: d.newBoards };
  }
  alive();

  // ----- 6. read and score, one posting per call -----
  task.setPhase("reading", candidates.length
    ? `Found ${plural(candidates.length, "new posting")} worth reading…`
    : "No new postings matched your profile this time.");
  const read = (await mapLimit(candidates, MODEL_CALLS_AT_ONCE, p => readPosting(run, p), signal)).filter(Boolean);
  alive();

  // ----- 7. lanes, pay provenance, the cap -----
  const found = [];
  let notAFit = 0;
  for (const r of read) {
    const job = assemble(run, r);
    if (job) found.push(job); else notAFit++;
  }
  // Undecided review-lane roles once this run's re-checks have landed.
  const reviewOpen = run.jobs.filter(j => openAfter(j, run.staged.get(j.id))).length;
  const capped = capNewRoles(found, { maxNew: run.settings.max_new_roles_per_run, reviewOpen });
  let adds = capped.adds;
  if (read.length) {
    task.log(`${plural(read.length, "posting")} read: ${adds.length} worth adding, ${notAFit} not a fit` +
      (capped.deferred.length ? `, ${capped.deferred.length} held back for the next search` : "") + ".");
  }

  // ----- 8. culture and location, for the roles being added -----
  // One role at a time: enrich.mjs makes its own model calls and caches per
  // employer and per metro, so the second role at a company costs nothing.
  if (adds.length && typeof enrich?.enrichJob === "function") {
    task.setPhase("researching", `Researching the ${plural(adds.length, "role")} being added…`);
    const enriched = [];
    for (const job of adds) {
      alive();
      try {
        const out = await guard(enrich.enrichJob(job, { ctx: wctx, task, profile, setup }));
        enriched.push(isObject(out) && out.id === job.id ? out : job);
      } catch (e) {
        if (signal?.aborted || e?.cancelled) throw new TaskCancelled();
        task.log(`Couldn't research ${job.company} any further (${reasonOf(e)}), so ${job.role} is added without those details.`);
        enriched.push(job);
      }
    }
    adds = enriched;
  }
  // …and for tracked roles whose research has gone stale.
  await refreshTracked(run, enrich);
  alive();

  // ----- 9. gate checks -----
  adds = adds.map(job => gateNewRole(run, job)).filter(Boolean);

  // ----- 10. write -----
  const models = await guard(modelsLine(ctx.llm, watched.used));
  task.setPhase("saving", "Saving the results…");
  alive();
  const { entry, counts } = commit(run, adds, { candidates: candidates.length, capped, discovered, models });

  const message = `Search finished: ${plural(counts.added, "role")} added, ${counts.toReview} for you to decide on, ` +
    `${counts.deprecated} no longer open, ${counts.verified} confirmed still open` +
    (counts.resurrected ? ` (${counts.resurrected} restored after a wrong removal)` : "") +
    (counts.unconfirmed ? `, ${counts.unconfirmed} couldn't be checked this time` : "") + ".";
  task.setPhase("done", message);
  return {
    ok: true,
    ...entry,
    counts: {
      ...counts,
      candidates: candidates.length,
      read: read.length,
      notAFit,
      heldBack: capped.deferred.length,
      failed: run.failed,
      discovered: discovered.found,
      newBoards: discovered.newBoards,
      proposals: entry.proposals_filed
    },
    message
  };
}

export { searchPipeline as search };
export default searchPipeline;
