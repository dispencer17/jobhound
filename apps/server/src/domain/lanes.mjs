// Lane resolution — the two-signal liveness rule, isolated and pure.
//
// WHY THIS IS ITS OWN FILE
// Deciding whether a job is still open used to be one line of code:
// 404/410 → dead, else alive. That line gets it wrong in both directions:
//
//   * A live req can answer 410 once. Deprecated on that, it stayed dead for
//     good: nothing ever re-checked a deprecated job, so the mistake could
//     only be caught by a person.
//   * The converse case — an ATS leaving a pulled req's page reachable, so a 200
//     outlives the opening — is a documented ATS behaviour and is why
//     `absent + ok` routes to review rather than staying active.
//
// A search is not a board read. Asked whether a role was on a board, a
// search that looked for a slightly different title than the posting's own
// found nothing, and that was reported as an absence. Hence the rule enforced
// below: boardPresence is "absent" only when the board was fetched and the
// posting URL was not in it. A search that failed to match is "unknown".
//
// The lesson isn't "be less eager to deprecate". It's that an HTTP status
// describes whether a PAGE exists, not whether a REQ is open. So we require two
// signals: the fetch, and membership in the employer's own board index. When
// they disagree, nobody guesses — the job goes to the review lane with the
// disagreement written down.
//
// Later rules, each from a live req misjudged:
//   * a fourth httpState, "closed" — the page loaded and the employer's own
//     words on it say the req is closed. Gate A's table had no row for
//     "listed on the board, page says closed", and its literal reading (listed
//     + anything → active) set a req we could SEE was closed to active.
//   * implausibleAbsences() — the plausibility guard. Twice a complete board
//     read reported live reqs as absent because the ids were compared wrongly
//     (Workday's "-1" suffix; Greenhouse's "?gh_jid=" tail). A complete read
//     makes a matching bug MORE dangerous, not less: it removes the doubt that
//     would otherwise have stopped the write.
//   * capNewRoles() — when the review lane is full, the roles held back are
//     named in the run log instead of evaporating.
import { DEAD_STRIKES_REQUIRED, BUBBLE_BAND } from "./config.mjs";
import { toMs, isoNow } from "./clock.mjs";

export const UNREADABLE_STRIKES_REQUIRED = 3;
// The least time between two counted strikes against one role. The strike
// thresholds (DEAD_STRIKES_REQUIRED "gone" checks to deprecate on an unread
// board, three unreadable ones to ask) were set for a runner that checked once
// a week. This app can search many times a day, and one afternoon's outage
// would otherwise reach both thresholds. 20 hours, not 24, so a search at
// roughly the same time each day still counts.
export const STRIKE_GAP_HOURS = 20;
// profile.run.min_fit_to_add when the profile doesn't say.
export const DEFAULT_MIN_FIT = 6;

// A number out of a settings row: 10, or "10" (a form field), or — when the
// field is empty, missing or unreadable — the fallback. Never NaN: every rule
// here is a comparison, and NaN quietly answers "no" to all of them.
const settingNumber = (v, fallback) => {
  if (v === null || v === undefined || (typeof v === "string" && v.trim() === "")) return fallback;
  if (typeof v !== "number" && typeof v !== "string") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

/**
 * A liveness check (boards.mjs checkLiveness) as Gate A's second signal.
 *   ok        the posting answered and looks open
 *   gone      404 / 410 — the page (or the ATS's own record of the req) is gone
 *   closed    the page loaded and SAYS the req is closed
 *   ambiguous anything else: blocked, redirected, timed out, an API error
 * @returns {"ok"|"gone"|"closed"|"ambiguous"}
 */
export function httpStateOf(live) {
  if (live?.state === "live") return "ok";
  if (live?.state === "dead") return live.closed ? "closed" : "gone";
  return "ambiguous";
}

/**
 * @param {"listed"|"absent"|"unknown"} boardPresence
 * @param {"ok"|"gone"|"closed"|"ambiguous"} httpState
 * @param {object} job  current stored job (for its strike counters, the time
 *        of its last counted strike `lastStrikeAt`, and its lane)
 * @param {{deadStrikesRequired?: number, now?: Date|number|(() => Date), strikeGapMs?: number}} [opts]
 *        deadStrikesRequired defaults to config's DEAD_STRIKES_REQUIRED;
 *        now is the clock (the wall clock when not given);
 *        strikeGapMs is the least time between two counted strikes (STRIKE_GAP_HOURS)
 * @returns {{listing, deadStrikes, unreadableStrikes, reason, review, lastStrikeAt?, strikeSkipped?}}
 *          `review` is a reason object when the job belongs in the review lane.
 *          `lastStrikeAt` is what to store on the job: the time of this strike
 *          when one was counted, the job's own when one was not, "" when the
 *          strikes were cleared, absent when there is nothing to store.
 *          `strikeSkipped` is true when the check would have been a strike but
 *          the last one is too recent to count another: nothing about the job
 *          changes.
 */
export function resolveLane(boardPresence, httpState, job, opts = {}) {
  const dead = Number(job.deadStrikes) || 0;
  const unread = Number(job.unreadableStrikes) || 0;
  const strikesRequired = Number(opts.deadStrikesRequired) || DEAD_STRIKES_REQUIRED;
  // Cleared strikes clear the time of the last one too (only stored when there was one).
  const cleared = job.lastStrikeAt ? { lastStrikeAt: "" } : {};
  const keep = { listing: job.listing === "review" ? "review" : "active", deadStrikes: 0, unreadableStrikes: 0, reason: "", review: null, ...cleared };

  // Does a strike found now count? Only when the last counted one is at least
  // the gap old. A stamp nobody can read is no stamp. One far in the future
  // was written by a clock that was wrong, and would otherwise hold every
  // strike back until that date came round.
  const nowMs = toMs(opts.now);
  const gap = Number.isFinite(Number(opts.strikeGapMs)) && opts.strikeGapMs !== null && opts.strikeGapMs !== ""
    ? Number(opts.strikeGapMs) : STRIKE_GAP_HOURS * 3600000;
  const age = nowMs - Date.parse(job.lastStrikeAt || "");
  const strikeCounts = !Number.isFinite(age) || age >= gap || age < -gap;
  const struck = isoNow(nowMs);
  const tooSoon = { listing: job.listing, deadStrikes: dead, unreadableStrikes: unread, reason: "", review: null, lastStrikeAt: job.lastStrikeAt, strikeSkipped: true };

  if (boardPresence === "listed") {
    // The one exception to "the board wins". The rule below exists because a
    // FAILED fetch must not kill a listed req — but a page that loads and
    // carries the employer's own "this role is closed" is not a failed fetch.
    // The board card may simply be stale (a card can still show Apply Now
    // while the posting's own page says closed). We can't tell which is
    // right, so nobody guesses: one click settles it.
    if (httpState === "closed") {
      return { listing: "review", deadStrikes: 0, unreadableStrikes: 0, reason: "", ...cleared,
        review: { code: "ambiguous-field",
          detail: "the employer's board still lists this role, but its own page says it is closed — the board may be out of date",
          src: job.link || "" } };
    }
    // The board is authoritative. If the employer still lists it, it's open —
    // even if our fetch of the posting URL failed or 404'd.
    return keep;
  }

  // Off the board (or board unreadable), a page that says "closed" carries the
  // same weight as a page that is gone.
  if (httpState === "closed") httpState = "gone";

  if (boardPresence === "absent") {
    // Both signals agree. That is a verdict, not a strike waiting on another.
    if (httpState === "gone") {
      return { listing: "deprecated", deadStrikes: dead + 1, unreadableStrikes: 0,
        reason: "removed from the employer's board and the posting is gone", review: null };
    }
    // Page loads (or is unreadable) but the employer no longer lists it.
    // Never silently keep OR silently kill — ask. And say
    // which it was: "the page still loads" of a page that did not load sends
    // the user to check the wrong thing.
    return { listing: "review", deadStrikes: 0, unreadableStrikes: 0, reason: "", ...cleared,
      review: { code: "orphaned-posting",
        detail: httpState === "ok"
          ? "the page still loads, but this role is no longer on the employer's job board — it may have been filled"
          : "couldn't read the page, and this role is no longer on the employer's job board — it may have been filled",
        src: job.link || "" } };
  }

  // boardPresence === "unknown": we couldn't read this employer's board, so
  // absence proves nothing and the HTTP status is all we have.
  if (httpState === "gone") {
    if (!strikeCounts) return tooSoon;
    const n = dead + 1;
    if (n >= strikesRequired) {
      return { listing: "deprecated", deadStrikes: n, unreadableStrikes: 0, lastStrikeAt: struck,
        reason: `posting gone on ${n} consecutive checks`, review: null };
    }
    return { listing: "review", deadStrikes: n, unreadableStrikes: 0, reason: "", lastStrikeAt: struck,
      review: { code: "dead-1",
        detail: `the posting returned "gone" once — confirming on a search at least ${STRIKE_GAP_HOURS} hours from now before removing it`,
        src: job.link || "" } };
  }

  if (httpState === "ambiguous") {
    if (!strikeCounts) return tooSoon;
    const n = unread + 1;
    if (n >= UNREADABLE_STRIKES_REQUIRED) {
      return { listing: "review", deadStrikes: 0, unreadableStrikes: n, reason: "", lastStrikeAt: struck,
        review: { code: "unverified-link",
          detail: `couldn't read this posting on ${n} checks in a row, at least ${STRIKE_GAP_HOURS} hours apart — worth opening yourself`,
          src: job.link || "" } };
    }
    // Transient. Leave the lane alone and try again next run.
    return { listing: job.listing, deadStrikes: dead, unreadableStrikes: n, reason: "", review: null, lastStrikeAt: struck };
  }

  return keep; // httpState === "ok"
}

/**
 * Where does a newly discovered role go?
 * Above the threshold → straight into the active list.
 * Within `bubble` points below it → the review lane, with the reason spelled
 * out. This is the half of the design that stops good near-misses evaporating
 * into a chat summary: before, anything under the threshold was simply dropped,
 * and the next run rediscovered and re-dropped it forever.
 */
export function laneForNewRole({ rolefit, minFit, bubble, compBelowFloor, hardRequirements, locationOutside, avoidHit }) {
  // A score nobody can read as a number is not a fit. NaN compares false
  // against everything, so "is it under the threshold?" was answered "no" and
  // an unscored role would have gone straight into the active list.
  rolefit = settingNumber(rolefit, NaN);
  if (!Number.isFinite(rolefit)) return null;
  // The threshold and the band come from profile.run, a settings row: a
  // cleared field is null or "". Against a missing threshold every score
  // "passed", so they fall back to the defaults (6, and
  // config's BUBBLE_BAND under it).
  minFit = settingNumber(minFit, DEFAULT_MIN_FIT);
  bubble = settingNumber(bubble, BUBBLE_BAND);
  const reasons = [];
  if (rolefit < minFit) {
    if (rolefit < minFit - bubble) return null; // genuinely not a fit — don't add at all
    reasons.push({ code: "below-fit", detail: `scored ${rolefit}/10 against your ${minFit}/10 threshold` });
  }
  if (compBelowFloor) reasons.push({ code: "comp-below-floor", detail: compBelowFloor });
  if (hardRequirements?.length) {
    reasons.push({ code: "hard-requirement", detail: hardRequirements.slice(0, 2).join("; ") });
  }
  if (locationOutside) reasons.push({ code: "location-outside", detail: locationOutside });
  if (avoidHit) reasons.push({ code: "avoid-match", detail: `matches “${avoidHit}” on your avoid list` });

  return reasons.length ? { listing: "review", reasons } : { listing: "active", reasons: [] };
}

/**
 * Which tracked jobs a run re-checks. Active and review jobs always. Deprecated
 * ones for 60 days, so the AGENT's wrong deprecations can heal (see the
 * note on a single 410 above) — but never one the USER set aside: "Not for me",
 * Archive, and the cleanup review all record review.decision = "dismissed"
 * by the user. That is a decision, not a liveness verdict; re-checking it would
 * find the posting still listed and put it straight back in their list, every
 * week. (Before this rule that is exactly what happened.)
 */
export function shouldRecheck(job, now) {
  if (!job?.link) return false;
  if (job.listing !== "deprecated") return true;
  if (job.review?.decision === "dismissed" && job.review?.decidedBy !== "agent") return false;
  return Date.parse(job.updated_at || 0) > toMs(now) - 60 * 86400000;
}

/**
 * Merge a new reason into a job's review block without duplicating codes.
 *
 * Reasons the user has already ANSWERED do not come back. A decided review is
 * a closed question: the new reason starts a fresh one, with no `answered`
 * list. An earlier version of the app's "Keep it" recorded
 * decision:"accepted" but left review.reasons in place, so a kept role that
 * later picked up one new reason was re-raised carrying all of its old,
 * settled ones as well. The current app (apps/web state.js decideReview)
 * clears review.reasons on either decision and records the codes it settled
 * in review.answered; imported rows can still carry the old shape, which is
 * why answeredByUser reads both.
 *
 * The feedback the user filed on an OPEN question (the app's "Tell agent",
 * review.feedback) stays with it: it is their word on that question, and
 * every caller adding a reason must keep it, not only the one that knew to.
 * A decided question's feedback stays with that decision (in `decisions`),
 * not on the new one.
 */
export function withReviewReason(job, reason, today) {
  const decided = !!job.review?.decision;
  const prev = decided ? [] : (job.review?.reasons || []).filter(r => r.code !== reason.code);
  const feedback = decided ? null : job.review?.feedback;
  return {
    reasons: [reason, ...prev].slice(0, 6),
    since: decided ? today : (job.review?.since || today),
    decision: null,
    decidedAt: "",
    decidedBy: "",
    note: job.review?.note || "",
    ...(feedback ? { feedback } : {})
  };
}

/**
 * Has the user already said "keep it" to this exact reason? Then raising it
 * again is nagging, not asking (a dismissal is never raised again either;
 * this is the same rule for keeps). A decision the agent recorded doesn't count.
 *
 * The code can be in either place: review.reasons (an earlier version of the
 * app left them there on Keep it) or review.answered (the codes the current app's Keep it
 * settled, after it cleared review.reasons).
 */
export function answeredByUser(job, code) {
  const r = job?.review;
  if (r?.decision !== "accepted" || r.decidedBy === "agent") return false;
  const inReasons = Array.isArray(r.reasons) && r.reasons.some(x => x?.code === code);
  const inAnswered = Array.isArray(r.answered) && r.answered.includes(code);
  return inReasons || inAnswered;
}

// ---------- plausibility guard ----------
/**
 * Employers whose tracked roles nearly all went "absent" in this one run.
 *
 * That pattern is an id-matching bug far more often than a hiring freeze. It
 * has come from Greenhouse's "?gh_jid=" tail (nearly every live req of one
 * employer at once) and from Workday's "-1" suffix. Both
 * times the board had been read COMPLETELY, so nothing else objected. The
 * search pipeline calls this after working out board presence and before
 * writing anything: an employer returned here is reported in the run log, and
 * its absences are treated as "unknown" (applyAbsenceGuard), which leaves each
 * role to the ordinary HTTP check and its strike counter.
 *
 * Roles already deprecated are left out — being missing is what's expected of
 * them — and one or two absences never trip it, since reqs do close.
 *
 * @param {Array<{company:string, boardPresence:string, listing?:string}>} checks  one per tracked role checked
 * @param {{minAbsent?:number, minShare?:number}} [opts]  at least this many absent, making up at least this share
 * @returns {Array<{company, tracked, absent, share, detail}>}
 */
export function implausibleAbsences(checks, { minAbsent = 3, minShare = 0.8 } = {}) {
  const by = new Map();
  for (const c of checks || []) {
    if (!c || !c.company || c.listing === "deprecated") continue;
    if (c.boardPresence !== "absent" && c.boardPresence !== "listed") continue;   // unread boards say nothing either way
    const t = by.get(c.company) || { tracked: 0, absent: 0 };
    t.tracked++;
    if (c.boardPresence === "absent") t.absent++;
    by.set(c.company, t);
  }
  const out = [];
  for (const [company, t] of by) {
    const share = t.absent / t.tracked;
    if (t.absent < minAbsent || share < minShare) continue;
    out.push({
      company, tracked: t.tracked, absent: t.absent, share,
      detail: `${t.absent} of ${t.tracked} tracked ${company} roles are missing from a board that was read in full — ` +
        "that is far more likely a matching problem than a hiring freeze, so none were marked absent"
    });
  }
  return out;
}

/**
 * Apply the guard: the suspect employers' "absent" becomes "unknown". Returns
 * new objects; the input is left as it was.
 * @returns {{checks: Array, suspects: Array}}
 */
export function applyAbsenceGuard(checks, opts) {
  const suspects = implausibleAbsences(checks, opts);
  const bad = new Set(suspects.map(s => s.company));
  return {
    checks: (checks || []).map(c => (c && bad.has(c.company) && c.boardPresence === "absent" ? { ...c, boardPresence: "unknown" } : c)),
    suspects
  };
}

// ---------- capping what a run adds ----------
// More than ~10 open items and the review lane stops being a queue and
// starts being a backlog.
export const REVIEW_LANE_CAP = 10;

/**
 * Decide which newly found roles are written this run. Best fit first; at most
 * `maxNew` in all; review-lane roles only while the lane has room.
 *
 * The roles that don't make it are RETURNED, with their links and the reason
 * each needed a decision, so the run log can name them. Before this, a strong
 * near-miss found while the lane was full was neither added nor recorded —
 * exactly the evaporating near-miss the review lane was built to end.
 *
 * @param {object[]} found  new job objects (listing "active" | "review", scores.rolefit)
 * @param {{maxNew:number, reviewOpen?:number, reviewCap?:number}} opts
 *        reviewOpen — undecided roles already in the review lane
 * @returns {{adds:object[], deferred:object[], reviewDeferred:number, note:string}}
 *          `note` goes in the run log's notes; `reviewDeferred` is its `review_deferred` counter.
 */
export function capNewRoles(found, { maxNew, reviewOpen = 0, reviewCap = REVIEW_LANE_CAP } = {}) {
  const fitOf = j => Number(j?.scores?.rolefit) || 0;
  const ranked = [...(found || [])].sort((a, b) => fitOf(b) - fitOf(a));
  // These counts come from settings (profile.run.max_new_roles_per_run), where
  // a number can arrive as "10" as easily as 10. slice(0, "10") copes
  // with that; a strict "is it a number?" test would read
  // the string as "no limit" and add everything the search found.
  const countOr = (v, fallback) => Math.max(0, settingNumber(v, fallback));
  const limit = countOr(maxNew, Infinity);
  const cap = countOr(reviewCap, REVIEW_LANE_CAP);
  const adds = [];
  const deferred = [];
  let inReview = countOr(reviewOpen, 0);
  for (const j of ranked) {
    const isReview = j.listing === "review";
    const why = adds.length >= limit ? "run-limit" : (isReview && inReview >= cap ? "review-lane-full" : "");
    if (!why) {
      adds.push(j);
      if (isReview) inReview++;
      continue;
    }
    deferred.push({
      id: j.id, company: j.company, role: j.role, link: j.link, rolefit: fitOf(j), listing: j.listing,
      reasons: (j.review?.reasons || []).map(r => r.code), why
    });
  }
  const WHY = { "run-limit": "over this run's limit", "review-lane-full": "review lane full" };
  const note = deferred.length
    ? `held back ${deferred.length} role(s): ` + deferred.slice(0, 10).map(d =>
      `${d.company} — ${d.role} (${d.link})${d.reasons.length ? ` [${d.reasons.join(", ")}]` : ""} — ${WHY[d.why]}`).join("; ") +
      (deferred.length > 10 ? `; and ${deferred.length - 10} more` : "")
    : "";
  return { adds, deferred, reviewDeferred: deferred.filter(d => d.listing === "review").length, note };
}
