// Lane resolution tests — run with: node --test apps/server/test/domain/lanes.test.mjs
//
// The unknown+gone cases are drawn from a real failure: two live reqs
// deprecated by a single 410, unrecoverable because nothing re-checked a
// deprecated job.
//
// The absent+ok cases are a documented ATS behaviour (a pulled req's page stays
// reachable), not that same failure; lanes.mjs's header explains both.
//
// The first 23 cases are the basic lane rules. Everything under "later
// rules" was added after a live req was misjudged: rules that lived as prose
// in the agent's instructions, and are code now.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  resolveLane, laneForNewRole, shouldRecheck, withReviewReason, answeredByUser,
  httpStateOf, implausibleAbsences, applyAbsenceGuard, capNewRoles, REVIEW_LANE_CAP
} from "../../src/domain/lanes.mjs";
import { chk } from "./helpers.mjs";

const job = (over = {}) => ({ link: "https://example.com/job/1", listing: "active", deadStrikes: 0, unreadableStrikes: 0, ...over });

// ---- the board is authoritative ----
chk("listed + gone → stays active (a 404 on a listed req is our fetch failing)", () => resolveLane("listed", "gone", job()).listing, "active");
chk("listed + ambiguous → stays active", () => resolveLane("listed", "ambiguous", job()).listing, "active");

// ---- two signals agree that it's closed ----
chk("absent + gone → deprecated", () => resolveLane("absent", "gone", job()).listing, "deprecated");

// ---- page loads, but the employer's board no longer lists it ----
chk("absent + ok → review, not active", () => resolveLane("absent", "ok", job()).listing, "review");
chk("absent + ok → reason is orphaned-posting", () => resolveLane("absent", "ok", job()).review.code, "orphaned-posting");

// ---- one 410 must not be fatal ----
chk("unknown + gone, first strike → review (not deprecated)", () => resolveLane("unknown", "gone", job()).listing, "review");
chk("unknown + gone, first strike → reason is dead-1", () => resolveLane("unknown", "gone", job()).review.code, "dead-1");
chk("unknown + gone, second strike → deprecated", () => resolveLane("unknown", "gone", job({ deadStrikes: 1 })).listing, "deprecated");

// ---- transient unreadability shouldn't nag ----
chk("unknown + ambiguous, first → lane unchanged", () => resolveLane("unknown", "ambiguous", job()).listing, "active");
chk("unknown + ambiguous, third → review", () => resolveLane("unknown", "ambiguous", job({ unreadableStrikes: 2 })).listing, "review");

// ---- resurrection: the thing that made a bad deprecation permanent ----
chk("deprecated + listed on the board → back to active", () => resolveLane("listed", "ok", job({ listing: "deprecated" })).listing, "active");

// ---- new-role routing ----
chk("comfortably above threshold → active", () => laneForNewRole({ rolefit: 8, minFit: 6, bubble: 2 }).listing, "active");
chk("one under threshold → review, not dropped", () => laneForNewRole({ rolefit: 5, minFit: 6, bubble: 2 }).listing, "review");
chk("at the edge of the bubble → still asked about", () => laneForNewRole({ rolefit: 4, minFit: 6, bubble: 2 }).listing, "review");
chk("far below the bubble → not added at all", () => laneForNewRole({ rolefit: 3, minFit: 6, bubble: 2 }), null);
chk("great fit but pay under the floor → review", () => laneForNewRole({ rolefit: 9, minFit: 6, bubble: 2, compBelowFloor: "tops out at $125K" }).listing, "review");
chk("great fit, pay fine, no conflicts → active", () => laneForNewRole({ rolefit: 9, minFit: 6, bubble: 2 }).reasons, []);

// ---- which jobs a run re-checks: the user's decisions stick ----
const now = Date.parse("2026-10-16T12:00:00Z");
const recent = "2026-10-01T00:00:00Z", old = "2026-07-01T00:00:00Z";
chk("active jobs are re-checked", () => shouldRecheck(job(), now), true);
chk("agent-deprecated, recent → re-checked (so a wrong call can heal)", () => shouldRecheck(job({ listing: "deprecated", updated_at: recent }), now), true);
chk("agent-deprecated, over 60 days → left alone", () => shouldRecheck(job({ listing: "deprecated", updated_at: old }), now), false);
chk("user dismissed/archived → never re-checked, however recent", () => shouldRecheck(job({ listing: "deprecated", updated_at: recent, review: { decision: "dismissed", decidedBy: "user" } }), now), false);
chk("restored by the user (decision cleared) → re-checked again", () => shouldRecheck(job({ listing: "active", review: { decision: null, decidedBy: "" } }), now), true);
chk("no link → nothing to check", () => shouldRecheck(job({ link: "" }), now), false);

// new: the server's clock is a function returning a Date (ctx.now)
test("shouldRecheck takes the clock as milliseconds, a Date, or () => Date", () => {
  for (const clock of [now, new Date(now), () => new Date(now)]) {
    assert.equal(shouldRecheck(job({ listing: "deprecated", updated_at: recent }), clock), true);
    assert.equal(shouldRecheck(job({ listing: "deprecated", updated_at: old }), clock), false);
  }
});


// =====================================================================
// later rules — prose once, code now
// =====================================================================

describe("a new role with a score or a threshold nobody can read", () => {
  // NaN compares false against everything, so "is it under the threshold?"
  // was answered "no" and an unscored role went straight into the active list.
  test("a fit score that is not a number is not a fit: the role is not added", () => {
    for (const rolefit of [NaN, undefined, "high", {}]) {
      assert.equal(laneForNewRole({ rolefit, minFit: 6, bubble: 2 }), null, String(rolefit));
    }
  });
  test("a score that arrives as a string is still a score", () => {
    assert.equal(laneForNewRole({ rolefit: "8", minFit: 6, bubble: 2 }).listing, "active");
    assert.equal(laneForNewRole({ rolefit: "5", minFit: "6", bubble: "2" }).listing, "review");
    assert.equal(laneForNewRole({ rolefit: "3", minFit: "6", bubble: "2" }), null);
  });
  // profile.run is a settings row; a cleared field is null or "". Against a
  // missing threshold every score "passed".
  test("a missing threshold or band falls back to the defaults (6, and 2 under it)", () => {
    for (const minFit of [undefined, null, "", "abc"]) {
      assert.equal(laneForNewRole({ rolefit: 7, minFit, bubble: 2 }).listing, "active", String(minFit));
      assert.equal(laneForNewRole({ rolefit: 5, minFit, bubble: 2 }).listing, "review", String(minFit));
      assert.equal(laneForNewRole({ rolefit: 3, minFit, bubble: 2 }), null, String(minFit));
    }
    for (const bubble of [undefined, null, "", "abc"]) {
      assert.equal(laneForNewRole({ rolefit: 4, minFit: 6, bubble }).listing, "review", String(bubble));
      assert.equal(laneForNewRole({ rolefit: 3, minFit: 6, bubble }), null, String(bubble));
    }
  });
  test("a band of zero is a real setting: nothing under the threshold is asked about", () => {
    assert.equal(laneForNewRole({ rolefit: 5, minFit: 6, bubble: 0 }), null);
  });
});

describe("Gate A: listed on the board, but the page itself says closed", () => {
  // A board still showed the card with an Apply Now link; the req's own page rendered "This role is closed".
  // The table's literal reading — listed + anything → active — would have set a
  // req we could see was closed to active.
  test("listed + closed → review, reason ambiguous-field", () => {
    const r = resolveLane("listed", "closed", job());
    assert.equal(r.listing, "review");
    assert.equal(r.review.code, "ambiguous-field");
    assert.equal(r.review.src, "https://example.com/job/1");
    assert.match(r.review.detail, /board still lists/);
    assert.deepEqual([r.deadStrikes, r.unreadableStrikes, r.reason], [0, 0, ""]);
  });

  test("it is never deprecated on that alone — the board card may simply be stale", () => {
    assert.notEqual(resolveLane("listed", "closed", job({ deadStrikes: 5 })).listing, "deprecated");
  });

  test("a FAILED fetch of a listed req still changes nothing (the rule's original point)", () => {
    for (const http of ["gone", "ambiguous", "ok"]) {
      assert.deepEqual(resolveLane("listed", http, job()), { listing: "active", deadStrikes: 0, unreadableStrikes: 0, reason: "", review: null }, http);
    }
  });

  test("off the board and the page says closed → deprecated, exactly like a 404", () => {
    assert.equal(resolveLane("absent", "closed", job()).listing, "deprecated");
  });

  test("board unreadable and the page says closed → the same two-strike rule as gone", () => {
    assert.equal(resolveLane("unknown", "closed", job()).review.code, "dead-1");
    assert.equal(resolveLane("unknown", "closed", job({ deadStrikes: 1 })).listing, "deprecated");
  });
});

describe("httpStateOf — a liveness check as Gate A's second signal", () => {
  test("live → ok", () => assert.equal(httpStateOf({ state: "live", status: 200 }), "ok"));
  test("404 / 410 → gone", () => assert.equal(httpStateOf({ state: "dead", status: 404, reason: "404" }), "gone"));
  test("a page that loaded and says it is closed → closed, not gone", () =>
    assert.equal(httpStateOf({ state: "dead", status: 200, reason: "posting removed", closed: true }), "closed"));
  test("anything else → ambiguous", () => {
    assert.equal(httpStateOf({ state: "ambiguous", status: 403, reason: "HTTP 403" }), "ambiguous");
    assert.equal(httpStateOf(null), "ambiguous");
  });
});

describe("the strike count can be passed in rather than read from the environment", () => {
  test("three strikes when asked for three", () => {
    assert.equal(resolveLane("unknown", "gone", job({ deadStrikes: 1 }), { deadStrikesRequired: 3 }).listing, "review");
    assert.equal(resolveLane("unknown", "gone", job({ deadStrikes: 2 }), { deadStrikesRequired: 3 }).listing, "deprecated");
  });
});

describe("plausibility guard: an employer whose roles nearly all go absent at once", () => {
  const checks = (company, absent, listed, extra = []) => [
    ...Array.from({ length: absent }, () => ({ company, boardPresence: "absent", listing: "active" })),
    ...Array.from({ length: listed }, () => ({ company, boardPresence: "listed", listing: "active" })),
    ...extra
  ];

  // The run that prompted the rule: Greenhouse's absolute_url carried
  // ?gh_jid=…, the ids stopped matching, and nearly every live req at one
  // employer read as absent from a board that had been read completely.
  test("11 of 12 roles at one employer absent in one run is reported, not believed", () => {
    const out = implausibleAbsences(checks("Globex", 11, 1));
    assert.equal(out.length, 1);
    assert.deepEqual([out[0].company, out[0].tracked, out[0].absent], ["Globex", 12, 11]);
    assert.match(out[0].detail, /11 of 12/);
  });

  test("a few closed roles among many — 3 of 12 — passes", () => {
    assert.deepEqual(implausibleAbsences(checks("Globex", 3, 9)), []);
  });

  test("one or two absences never trip it, even when they are every role tracked there", () => {
    assert.deepEqual(implausibleAbsences(checks("Initech", 2, 0)), []);
    assert.deepEqual(implausibleAbsences(checks("Initech", 1, 0)), []);
  });

  test("all three of three absent does", () => {
    assert.equal(implausibleAbsences(checks("Umbrella", 3, 0)).length, 1);
  });

  test("employers are judged separately", () => {
    const out = implausibleAbsences([...checks("Globex", 11, 1), ...checks("Hooli", 1, 4)]);
    assert.deepEqual(out.map(x => x.company), ["Globex"]);
  });

  test("roles already deprecated are expected to be missing and are not counted", () => {
    const gone = Array.from({ length: 6 }, () => ({ company: "Acme", boardPresence: "absent", listing: "deprecated" }));
    assert.deepEqual(implausibleAbsences(checks("Acme", 1, 3, gone)), []);
    // Counted, these would be 8 of 9 absent — a false alarm on every run for
    // any employer with a few old, correctly closed roles.
    assert.deepEqual(implausibleAbsences(checks("Acme", 2, 1, gone)), []);
  });

  test("boards we could not read say nothing either way", () => {
    const unknown = Array.from({ length: 9 }, () => ({ company: "Initech", boardPresence: "unknown", listing: "active" }));
    assert.deepEqual(implausibleAbsences(unknown), []);
  });

  // …and they do not dilute the share either. One employer's roles split over
  // a board read in full and one that failed: 4 of the 4 that COULD be judged
  // are absent, which is the bad-match pattern. Counted as "tracked", the two
  // unread roles made it 4 of 6 and waved the false deprecations through.
  test("roles on an unread board are left out of the share, not counted as present", () => {
    const unread = Array.from({ length: 2 }, () => ({ company: "Acme", boardPresence: "unknown", listing: "active" }));
    const out = implausibleAbsences(checks("Acme", 4, 0, unread));
    assert.deepEqual(out.map(x => [x.company, x.tracked, x.absent]), [["Acme", 4, 4]]);
  });

  test("the thresholds are adjustable", () => {
    assert.equal(implausibleAbsences(checks("Acme", 2, 0), { minAbsent: 2 }).length, 1);
    assert.equal(implausibleAbsences(checks("Acme", 4, 2), { minShare: 0.6 }).length, 1);
    assert.equal(implausibleAbsences(checks("Acme", 4, 2)).length, 0);
  });

  test("applyAbsenceGuard downgrades the suspect employer's absences to unknown and leaves the rest alone", () => {
    const input = [
      ...checks("Globex", 11, 1).map((c, i) => ({ ...c, id: "s" + i })),
      { id: "n1", company: "Hooli", boardPresence: "absent", listing: "active" }
    ];
    const { checks: out, suspects } = applyAbsenceGuard(input);
    assert.deepEqual(suspects.map(s => s.company), ["Globex"]);
    assert.equal(out.filter(c => c.company === "Globex" && c.boardPresence === "absent").length, 0);
    assert.equal(out.filter(c => c.company === "Globex" && c.boardPresence === "unknown").length, 11);
    assert.equal(out.find(c => c.company === "Globex" && c.boardPresence === "listed").id, "s11");
    assert.equal(out.find(c => c.id === "n1").boardPresence, "absent");
    assert.equal(input[0].boardPresence, "absent", "the input is not mutated");
  });

  test("…so no role there can be deprecated or orphaned on the strength of the bad match", () => {
    const { checks: out } = applyAbsenceGuard(checks("Globex", 11, 1));
    for (const c of out) {
      const r = resolveLane(c.boardPresence, "ok", job());
      assert.equal(r.listing, "active");
    }
  });
});

describe("a full review lane: held-back roles are named, not dropped", () => {
  const role = (id, rolefit, listing = "active", code = "below-fit") => ({
    id, company: "Co " + id, role: "Role " + id, link: "https://example.com/" + id, listing, scores: { rolefit },
    ...(listing === "review" ? { review: { reasons: [{ code, detail: "d" }] } } : {})
  });

  test("the cap is ten", () => assert.equal(REVIEW_LANE_CAP, 10));

  test("with room everywhere it is the old rule: best fit first, cut at the run limit", () => {
    const r = capNewRoles([role("a", 6), role("b", 9), role("c", 7)], { maxNew: 2 });
    assert.deepEqual(r.adds.map(j => j.id), ["b", "c"]);
    assert.deepEqual(r.deferred.map(d => [d.id, d.why]), [["a", "run-limit"]]);
    assert.equal(r.reviewDeferred, 0);
  });

  test("review-lane roles stop at the cap; active ones are not held up by it", () => {
    const found = [role("r1", 5, "review"), role("r2", 5, "review"), role("r3", 4, "review"), role("a1", 8)];
    const r = capNewRoles(found, { maxNew: 10, reviewOpen: 8 });
    assert.deepEqual(r.adds.map(j => j.id), ["a1", "r1", "r2"]);
    assert.deepEqual(r.deferred.map(d => [d.id, d.why]), [["r3", "review-lane-full"]]);
    assert.equal(r.reviewDeferred, 1);
  });

  test("a lane that is already full takes no more review roles at all", () => {
    const r = capNewRoles([role("r1", 5, "review"), role("r2", 5, "review", "comp-below-floor")], { maxNew: 10, reviewOpen: 10 });
    assert.deepEqual(r.adds, []);
    assert.equal(r.reviewDeferred, 2);
  });

  test("each held-back role keeps its URL and the reason it needed a decision", () => {
    const r = capNewRoles([role("r1", 5, "review"), role("r2", 5, "review", "comp-below-floor")], { maxNew: 10, reviewOpen: 10 });
    assert.deepEqual(r.deferred[1], {
      id: "r2", company: "Co r2", role: "Role r2", link: "https://example.com/r2", rolefit: 5,
      listing: "review", reasons: ["comp-below-floor"], why: "review-lane-full"
    });
  });

  test("the note for the run log names them, so the next run can read it", () => {
    const r = capNewRoles([role("r1", 5, "review")], { maxNew: 10, reviewOpen: 10 });
    assert.equal(r.note, "held back 1 role(s): Co r1 — Role r1 (https://example.com/r1) [below-fit] — review lane full");
  });

  test("nothing held back → no note", () => {
    assert.equal(capNewRoles([role("a", 8)], { maxNew: 10 }).note, "");
  });

  // profile.run.max_new_roles_per_run is a settings value: it can arrive as
  // "2" (a form field) as easily as 2. slice(0, "2") would cope;
  // a strict number test here read "2" as "no limit at all".
  test("a run limit that arrives as a string is still a limit", () => {
    const r = capNewRoles([role("a", 6), role("b", 9), role("c", 7)], { maxNew: "2" });
    assert.deepEqual(r.adds.map(j => j.id), ["b", "c"]);
    assert.deepEqual(r.deferred.map(d => d.why), ["run-limit"]);
  });
  test("no limit given (or one nobody can read) → no run limit; zero means none this run", () => {
    const found = [role("a", 6), role("b", 9)];
    for (const maxNew of [undefined, null, "", "lots", NaN]) assert.equal(capNewRoles(found, { maxNew }).adds.length, 2, String(maxNew));
    assert.equal(capNewRoles(found, { maxNew: 0 }).adds.length, 0);
    assert.equal(capNewRoles(found, { maxNew: -3 }).adds.length, 0);
  });
  test("the review-lane counts may arrive as strings too", () => {
    const r = capNewRoles([role("r1", 5, "review"), role("r2", 5, "review")], { maxNew: 10, reviewOpen: "9", reviewCap: "10" });
    assert.deepEqual(r.adds.map(j => j.id), ["r1"]);
    assert.equal(r.reviewDeferred, 1);
  });

  test("the input list is not reordered or changed", () => {
    const found = [role("a", 6), role("b", 9)];
    capNewRoles(found, { maxNew: 1 });
    assert.deepEqual(found.map(j => j.id), ["a", "b"]);
  });
});

describe("a role the user kept is not asked about again", () => {
  // An earlier version of the app's Keep it wrote decision:"accepted" but left
  // review.reasons in place, so kept roles were re-raised by later runs with
  // their original, already-answered reasons.
  const kept = job({ review: { reasons: [{ code: "below-fit", detail: "scored 5/10" }], since: "2026-08-25", decision: "accepted", decidedAt: "2026-08-25", decidedBy: "user", note: "" } });

  test("answeredByUser: kept with that reason on file → answered", () => {
    assert.equal(answeredByUser(kept, "below-fit"), true);
  });
  test("a different reason is a new question", () => {
    assert.equal(answeredByUser(kept, "orphaned-posting"), false);
  });
  test("an undecided review is not answered", () => {
    assert.equal(answeredByUser(job({ review: { reasons: [{ code: "below-fit" }], decision: null } }), "below-fit"), false);
  });
  test("a decision the agent recorded is not the user's answer", () => {
    assert.equal(answeredByUser(job({ review: { reasons: [{ code: "below-fit" }], decision: "accepted", decidedBy: "agent" } }), "below-fit"), false);
  });

  // The current app's Keep it (apps/web/js/state.js decideReview) clears
  // review.reasons and keeps the settled codes in review.answered.
  describe("the app's Keep it: reasons cleared, codes kept in review.answered", () => {
    const keptNow = job({ review: { reasons: [], answered: ["dead-1", "below-fit"], since: "2026-12-01", decision: "accepted", decidedAt: "2026-12-09", decidedBy: "user", note: "" } });
    test("a code in review.answered is answered", () => {
      assert.equal(answeredByUser(keptNow, "dead-1"), true);
      assert.equal(answeredByUser(keptNow, "below-fit"), true);
    });
    test("a code not in review.answered is a new question", () => {
      assert.equal(answeredByUser(keptNow, "orphaned-posting"), false);
    });
    test("answered on a dismissal, an open review or the agent's decision does not count", () => {
      const r = keptNow.review;
      assert.equal(answeredByUser(job({ review: { ...r, decision: "dismissed" } }), "dead-1"), false);
      assert.equal(answeredByUser(job({ review: { ...r, decision: null } }), "dead-1"), false);
      assert.equal(answeredByUser(job({ review: { ...r, decidedBy: "agent" } }), "dead-1"), false);
    });
    test("a malformed answered (not an array) is ignored, not a crash", () => {
      assert.equal(answeredByUser(job({ review: { decision: "accepted", decidedBy: "user", answered: "dead-1" } }), "dead-1"), false);
      assert.equal(answeredByUser(job({ review: { decision: "accepted", decidedBy: "user", answered: null } }), "dead-1"), false);
    });
    test("a new reason after Keep it starts a fresh question without the old answered codes", () => {
      const next = withReviewReason(keptNow, { code: "orphaned-posting", detail: "x", src: "" }, "2026-12-10");
      assert.deepEqual(next.reasons.map(x => x.code), ["orphaned-posting"]);
      assert.equal("answered" in next, false);
    });
  });

  test("a new reason on a kept role starts a fresh question — the answered reasons do not come back", () => {
    const next = withReviewReason(kept, { code: "orphaned-posting", detail: "x", src: "" }, "2026-10-19");
    assert.deepEqual(next.reasons.map(r => r.code), ["orphaned-posting"]);
    assert.equal(next.since, "2026-10-19");
    assert.deepEqual([next.decision, next.decidedAt, next.decidedBy], [null, "", ""]);
  });

  test("an open review still accumulates reasons, newest first, one per code", () => {
    const open = job({ review: { reasons: [{ code: "below-fit", detail: "old" }, { code: "dead-1", detail: "old" }], since: "2026-10-01", decision: null, note: "n" } });
    const next = withReviewReason(open, { code: "dead-1", detail: "new" }, "2026-10-19");
    assert.deepEqual(next.reasons, [{ code: "dead-1", detail: "new" }, { code: "below-fit", detail: "old" }]);
    assert.deepEqual([next.since, next.note], ["2026-10-01", "n"]);
  });

  // The app's "Tell agent" files the user's feedback on the open
  // question. Every caller adding a reason must keep it, not only the search.
  test("the feedback the user filed on an open question stays with it", () => {
    const feedback = { tags: ["domain-fits"], note: "the field fits", at: "2026-10-18" };
    const open = job({ review: { reasons: [{ code: "below-fit", detail: "old" }], since: "2026-10-01", decision: null, note: "", feedback } });
    assert.deepEqual(withReviewReason(open, { code: "dead-1", detail: "new" }, "2026-10-19").feedback, feedback);
  });
  test("…but a decided question's feedback stays with that decision, not on the new question", () => {
    const decided = job({ review: { ...kept.review, feedback: { tags: ["x"], note: "old answer" } } });
    assert.equal("feedback" in withReviewReason(decided, { code: "dead-1", detail: "new" }, "2026-10-19"), false);
  });
});

// "the page still loads" was once said of pages that had not loaded.
describe("an orphaned posting says what really happened", () => {
  test("off the board and the page loads → \"the page still loads\"", () => {
    assert.match(resolveLane("absent", "ok", job()).review.detail, /^the page still loads, but this role is no longer on the employer's job board/);
  });
  test("off the board and the page couldn't be read → says so", () => {
    const r = resolveLane("absent", "ambiguous", job());
    assert.equal(r.review.code, "orphaned-posting");
    assert.match(r.review.detail, /^couldn't read the page, and this role is no longer on the employer's job board — it may have been filled$/);
    assert.doesNotMatch(r.review.detail, /still loads/);
  });
});

// The thresholds (2 "gone" to deprecate on an unread board, 3 unreadable to
// ask) were set when checks were a week apart. This app
// can search many times a day, so a short outage could reach both within
// hours. A strike only counts when the last counted one is 20 hours old.
describe("strikes need time between them", () => {
  const T = Date.parse("2026-12-09T12:00:00Z");
  const at = h => new Date(T + h * 3600000).toISOString();

  test("a counted strike records when it was counted", () => {
    const r = resolveLane("unknown", "gone", job(), { now: T });
    assert.deepEqual([r.deadStrikes, r.lastStrikeAt, !!r.strikeSkipped], [1, at(0), false]);
    const u = resolveLane("unknown", "ambiguous", job(), { now: T });
    assert.deepEqual([u.unreadableStrikes, u.lastStrikeAt], [1, at(0)]);
  });

  test("a second \"gone\" within 20 hours does not count: the role is not deprecated, and nothing about it changes", () => {
    const first = job({ listing: "review", deadStrikes: 1, lastStrikeAt: at(0), review: { reasons: [{ code: "dead-1" }], decision: null } });
    const r = resolveLane("unknown", "gone", first, { now: T + 19 * 3600000 });
    assert.deepEqual([r.listing, r.deadStrikes, r.unreadableStrikes, r.review, r.lastStrikeAt, r.strikeSkipped], ["review", 1, 0, null, at(0), true]);
  });

  test("…and counts once 20 hours have passed", () => {
    const first = job({ listing: "review", deadStrikes: 1, lastStrikeAt: at(0) });
    const r = resolveLane("unknown", "gone", first, { now: T + 20 * 3600000 });
    assert.deepEqual([r.listing, r.deadStrikes, r.lastStrikeAt], ["deprecated", 2, at(20)]);
  });

  test("three unreadable checks in one afternoon do not send the role to Needs your input", () => {
    let j = job();
    for (const h of [0, 2, 4, 6]) {
      const r = resolveLane("unknown", "ambiguous", j, { now: T + h * 3600000 });
      j = { ...j, listing: r.listing, deadStrikes: r.deadStrikes, unreadableStrikes: r.unreadableStrikes, lastStrikeAt: r.lastStrikeAt };
    }
    assert.deepEqual([j.listing, j.unreadableStrikes], ["active", 1]);
    const third = resolveLane("unknown", "ambiguous", { ...j, unreadableStrikes: 2, lastStrikeAt: at(0) }, { now: T + 21 * 3600000 });
    assert.equal(third.review.code, "unverified-link");
  });

  test("one counted strike spaces the next, whichever kind it is", () => {
    const r = resolveLane("unknown", "ambiguous", job({ deadStrikes: 1, lastStrikeAt: at(0) }), { now: T + 3600000 });
    assert.deepEqual([r.unreadableStrikes, r.deadStrikes, r.strikeSkipped], [0, 1, true]);
  });

  test("a check that clears the strikes clears the time too, so the next strike counts at once", () => {
    const r = resolveLane("unknown", "ok", job({ unreadableStrikes: 2, lastStrikeAt: at(0) }), { now: T + 3600000 });
    assert.deepEqual([r.unreadableStrikes, r.deadStrikes, r.lastStrikeAt], [0, 0, ""]);
    assert.equal(resolveLane("listed", "ambiguous", job({ deadStrikes: 1, lastStrikeAt: at(0) }), { now: T }).lastStrikeAt, "");
  });

  test("a stamp nobody can read, or one far in the future (a clock that was wrong), does not hold strikes back", () => {
    assert.equal(resolveLane("unknown", "gone", job({ lastStrikeAt: "soon" }), { now: T }).deadStrikes, 1);
    assert.equal(resolveLane("unknown", "gone", job({ lastStrikeAt: at(24 * 400) }), { now: T }).deadStrikes, 1);
  });

  test("the gap can be passed in", () => {
    const r = resolveLane("unknown", "gone", job({ deadStrikes: 1, lastStrikeAt: at(0) }), { now: T + 3600000, strikeGapMs: 0 });
    assert.equal(r.listing, "deprecated");
  });

  test("the two signals agreeing is not a strike to space out: off the board and gone is deprecated at once", () => {
    const r = resolveLane("absent", "gone", job({ lastStrikeAt: at(0) }), { now: T + 3600000 });
    assert.equal(r.listing, "deprecated");
  });
});
