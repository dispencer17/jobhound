// The four human-in-the-loop tools of the apply agent, as the pipeline answers
// them (ask_user, wait_for_user, request_review, finish).
//
// This is the logic behind "you approve before anything is submitted": the
// approval flag the browser gate asks about is set here and nowhere else, and
// only by the candidate's own "approve". Each test runs the handler against a
// real task that really pauses; the wait limit is a few milliseconds where a
// test is about running out of time.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { createApplyTools, DEFAULT_WAIT_LIMIT_MS } from "../../src/pipelines/apply.mjs";
import { setup, asked, until, lines, within, JOB } from "./apply-helpers.mjs";

const REVIEW = {
  summary: "Everything is filled in.",
  fields: [{ label: "Email", value: "jane@example.com" }, { label: "Work authorization", value: "US citizen" }],
  documents: ["Jane Doe - Resume - Acme.docx"]
};

// A live task plus its tools. `limit` is the wait limit in milliseconds.
function rig({ limit = 60_000, reviewOn = true, options = {} } = {}) {
  const env = setup();
  const { task, end } = env.liveTask({ options });
  const tools = createApplyTools({ task, job: JOB, internal: env.internal, reviewOn, waitLimitMs: limit });
  return { env, task, tools, end, close: () => { tools.close(); end(); env.close(); } };
}

describe("ask_user", () => {
  test("shows the question in the app and returns the candidate's answer", async () => {
    const r = rig();
    try {
      const call = r.tools.handle("ask_user", { question: "Do you need visa sponsorship?", why: "The form requires it", options: ["Yes", "No"], field: "Sponsorship" });
      const waiting = await asked(r.task, "question");
      assert.equal(r.task.phase, "question");
      assert.ok(lines(r.task).includes("Asking you: Do you need visa sponsorship?"));
      assert.equal(waiting.question, "Do you need visa sponsorship?");
      assert.equal(waiting.why, "The form requires it");
      assert.deepEqual(waiting.options, ["Yes", "No"]);
      assert.equal(waiting.field, "Sponsorship");

      r.task.provide({ type: "question", answer: "No" });
      assert.equal(await call, "Candidate's answer: No");
      assert.equal(r.task.phase, "applying");
    } finally { r.close(); }
  });

  test("the optional parts of the question default to empty", async () => {
    const r = rig();
    try {
      const call = r.tools.handle("ask_user", { question: "Earliest start date?" });
      const waiting = await asked(r.task, "question");
      assert.equal(waiting.why, "");
      assert.deepEqual(waiting.options, []);
      assert.equal(waiting.field, "");
      r.task.provide({ answer: "March" });
      assert.equal(await call, "Candidate's answer: March");
    } finally { r.close(); }
  });

  test("an empty answer tells the agent the candidate didn't answer", async () => {
    const r = rig();
    try {
      const call = r.tools.handle("ask_user", { question: "Salary expectation?" });
      await asked(r.task, "question");
      r.task.provide({ answer: "" });
      assert.equal(await call, "The candidate didn't answer. If the field is required, call finish with outcome \"blocked\" and explain; if optional, leave it empty.");
    } finally { r.close(); }
  });

  test("running out of time answers for the candidate and closes the question", async () => {
    const r = rig({ limit: 25 });
    try {
      const text = await r.tools.handle("ask_user", { question: "Salary expectation?" });
      assert.equal(text, "The candidate didn't answer. If the field is required, call finish with outcome \"blocked\" and explain; if optional, leave it empty.");
      assert.equal(r.task.waiting, null, "the app no longer shows the question");
      assert.equal(r.task.state, "running");
      assert.equal(r.task.phase, "applying");
    } finally { r.close(); }
  });
});

describe("wait_for_user", () => {
  test("hands the browser to the candidate and carries on when they say it's done", async () => {
    const r = rig();
    try {
      const call = r.tools.handle("wait_for_user", { instruction: "Log in to Workday in the browser window." });
      const waiting = await asked(r.task, "user-action");
      assert.equal(r.task.phase, "user-action");
      assert.ok(lines(r.task).includes("Needs you in the browser: Log in to Workday in the browser window."));
      assert.equal(waiting.instruction, "Log in to Workday in the browser window.");
      r.task.provide({ done: true });
      assert.equal(await call, "The candidate says it's done. Take a fresh browser_snapshot and continue.");
      assert.equal(r.task.phase, "applying");
    } finally { r.close(); }
  });

  test("\"I couldn't\" tells the agent to stop as blocked", async () => {
    const r = rig();
    try {
      const call = r.tools.handle("wait_for_user", { instruction: "Solve the CAPTCHA." });
      await asked(r.task, "user-action");
      r.task.provide({ done: false });
      assert.equal(await call, "The candidate didn't complete it. Call finish with outcome \"blocked\" and describe where the application stands.");
    } finally { r.close(); }
  });

  test("running out of time counts as not done", async () => {
    const r = rig({ limit: 25 });
    try {
      const text = await r.tools.handle("wait_for_user", { instruction: "Enter the emailed code." });
      assert.equal(text, "The candidate didn't complete it. Call finish with outcome \"blocked\" and describe where the application stands.");
      assert.equal(r.task.waiting, null);
    } finally { r.close(); }
  });
});

describe("request_review", () => {
  test("shows the filled application with its screenshot and waits", async () => {
    const r = rig();
    try {
      fs.writeFileSync(path.join(r.task.dir, "review.png"), "PNG-BYTES");
      const call = r.tools.handle("request_review", { ...REVIEW, notes: "The portfolio link was optional and left empty." });
      const waiting = await asked(r.task, "review-application");
      assert.equal(r.task.phase, "review-application");
      assert.ok(lines(r.task).includes("Application filled — waiting for your approval."));
      assert.equal(waiting.summary, REVIEW.summary);
      assert.deepEqual(waiting.fields, REVIEW.fields);
      assert.deepEqual(waiting.documents, REVIEW.documents);
      assert.equal(waiting.notes, "The portfolio link was optional and left empty.");
      assert.equal(waiting.screenshot, "review.png");
      assert.equal(waiting.url, JOB.link);

      const shot = r.task.files.find(f => f.name === "review.png");
      assert.equal(shot.kind, "screenshot");
      assert.equal(shot.label, "Filled application");
      assert.equal(shot.docPath, undefined, "the review screenshot is not copied into the documents");

      r.task.provide({ decision: "cancel" });
      await call;
    } finally { r.close(); }
  });

  test("no screenshot on disk: the review still goes out, with none named", async () => {
    const r = rig();
    try {
      const call = r.tools.handle("request_review", REVIEW);
      const waiting = await asked(r.task, "review-application");
      assert.equal(waiting.screenshot, "");
      assert.equal(waiting.notes, "");
      assert.equal(r.task.files.length, 0);
      r.task.provide({ decision: "cancel" });
      await call;
    } finally { r.close(); }
  });

  test("approve: the gate is opened BEFORE the agent reads APPROVED", async () => {
    const r = rig();
    try {
      const call = r.tools.handle("request_review", REVIEW);
      await asked(r.task, "review-application");
      assert.equal(r.env.internal.isApproved(r.task.id), false, "nothing is approved while the candidate is still looking");
      r.task.provide({ decision: "approve" });
      // The flag is set in the same turn the answer is read, before the text
      // travels back to the agent.
      let seenWhenTextArrived = null;
      const text = await call.then(t => { seenWhenTextArrived = r.env.internal.isApproved(r.task.id); return t; });
      assert.equal(text, "APPROVED. Click the final submit button now, then confirm the submission and take confirmation.png.");
      assert.equal(seenWhenTextArrived, true);
      assert.equal(r.env.internal.approvals(r.task.id).at(-1), true);
      assert.ok(lines(r.task).includes("You approved — submitting."));
      assert.equal(r.task.phase, "applying");
      assert.equal(r.tools.approved, true);
    } finally { r.close(); }
  });

  test("changes: the candidate's instructions go to the agent and nothing is approved", async () => {
    const r = rig();
    try {
      const call = r.tools.handle("request_review", REVIEW);
      await asked(r.task, "review-application");
      r.task.provide({ decision: "changes", note: "Use my personal email instead." });
      assert.equal(await call, "CHANGES requested by the candidate: Use my personal email instead.\nMake these changes, then call request_review again. Do not submit.");
      assert.ok(!r.env.internal.approvals(r.task.id).includes(true));
      assert.equal(r.tools.approved, false);
    } finally { r.close(); }
  });

  test("changes with no note says so", async () => {
    const r = rig();
    try {
      const call = r.tools.handle("request_review", REVIEW);
      await asked(r.task, "review-application");
      r.task.provide({ decision: "changes" });
      assert.match(await call, /^CHANGES requested by the candidate: \(no detail\)\n/);
    } finally { r.close(); }
  });

  test("manual: the candidate submits themselves; nothing is approved", async () => {
    const r = rig();
    try {
      const call = r.tools.handle("request_review", REVIEW);
      await asked(r.task, "review-application");
      r.task.provide({ decision: "manual" });
      assert.equal(await call, "MANUAL. The candidate will review and submit this themselves in the open browser window. Do not click submit. Call finish with outcome \"handed-off\".");
      assert.ok(!r.env.internal.approvals(r.task.id).includes(true));
    } finally { r.close(); }
  });

  test("cancel, an answer nobody defined, and no answer at all are all CANCEL", async () => {
    for (const input of [{ decision: "cancel" }, { decision: "yes please" }, {}, { approve: true }, { decision: "APPROVE" }, { decision: true }]) {
      const r = rig();
      try {
        const call = r.tools.handle("request_review", REVIEW);
        await asked(r.task, "review-application");
        r.task.provide(input);
        assert.equal(await call, "CANCEL. Do not submit. Call finish with outcome \"cancelled\".", JSON.stringify(input));
        assert.ok(!r.env.internal.approvals(r.task.id).includes(true), `${JSON.stringify(input)} must not approve`);
        assert.equal(r.tools.approved, false);
      } finally { r.close(); }
    }
  });

  test("running out of time is CANCEL, never an approval", async () => {
    const r = rig({ limit: 25 });
    try {
      const text = await r.tools.handle("request_review", REVIEW);
      assert.equal(text, "CANCEL. Do not submit. Call finish with outcome \"cancelled\".");
      assert.ok(!r.env.internal.approvals(r.task.id).includes(true));
      assert.equal(r.task.waiting, null);
    } finally { r.close(); }
  });

  test("a new review takes back an earlier approval until the candidate approves again", async () => {
    const r = rig();
    try {
      let call = r.tools.handle("request_review", REVIEW);
      await asked(r.task, "review-application");
      r.task.provide({ decision: "approve" });
      await call;
      assert.equal(r.env.internal.isApproved(r.task.id), true);

      // The site rejected the submit; the agent fixed a field and asks again.
      call = r.tools.handle("request_review", { ...REVIEW, summary: "Fixed the phone number." });
      await asked(r.task, "review-application");
      assert.equal(r.env.internal.isApproved(r.task.id), false, "the changed form has not been approved");
      r.task.provide({ decision: "cancel" });
      await call;
      assert.equal(r.env.internal.isApproved(r.task.id), false);
      assert.equal(r.tools.approved, false);
    } finally { r.close(); }
  });

  test("with review switched off, a review the agent asks for anyway does not lock the gate", async () => {
    const r = rig({ reviewOn: false });
    try {
      const call = r.tools.handle("request_review", REVIEW);
      await asked(r.task, "review-application");
      assert.ok(!r.env.internal.approvals(r.task.id).includes(false));
      r.task.provide({ decision: "approve" });
      assert.match(await call, /^APPROVED\./);
    } finally { r.close(); }
  });

  test("with review switched off, anything but the candidate's approve closes the gate", async () => {
    // Review off means the agent may submit without asking. But once it asks
    // anyway and the candidate says no (changes, cancel, "I'll do it myself",
    // or nothing at all), nothing may be submitted until they approve.
    for (const [input, limit] of [[{ decision: "changes", note: "Fix the phone." }, 60_000], [{ decision: "cancel" }, 60_000], [{ decision: "manual" }, 60_000], [{}, 60_000], [null, 25]]) {
      const r = rig({ reviewOn: false, limit });
      try {
        r.env.internal.setApproved(r.task.id, true);       // what the pipeline does when review is off
        const call = r.tools.handle("request_review", REVIEW);
        if (input) { await asked(r.task, "review-application"); r.task.provide(input); }
        const text = await call;
        assert.doesNotMatch(text, /^APPROVED/, JSON.stringify(input));
        assert.equal(r.env.internal.isApproved(r.task.id), false, JSON.stringify(input));
        assert.equal(r.tools.approved, false, JSON.stringify(input));
      } finally { r.close(); }
    }
  });

  test("with review switched off, the candidate's approve opens the gate again", async () => {
    const r = rig({ reviewOn: false });
    try {
      let call = r.tools.handle("request_review", REVIEW);
      await asked(r.task, "review-application");
      r.task.provide({ decision: "changes", note: "Fix the phone." });
      await call;
      assert.equal(r.env.internal.isApproved(r.task.id), false);
      call = r.tools.handle("request_review", { ...REVIEW, summary: "Phone fixed." });
      await asked(r.task, "review-application");
      r.task.provide({ decision: "approve" });
      assert.match(await call, /^APPROVED\./);
      assert.equal(r.env.internal.isApproved(r.task.id), true);
    } finally { r.close(); }
  });

  test("the last review is kept for the application record", async () => {
    const r = rig();
    try {
      assert.equal(r.tools.lastReview, null);
      const call = r.tools.handle("request_review", REVIEW);
      await asked(r.task, "review-application");
      r.task.provide({ decision: "changes", note: "x" });
      await call;
      assert.deepEqual(r.tools.lastReview, { ...REVIEW, notes: "" });
    } finally { r.close(); }
  });
});

describe("finish", () => {
  test("submitted: records the outcome and the confirmation screenshot, without pausing", async () => {
    const r = rig();
    try {
      r.task.outputFolder = "2026-12-08_acme-drinks_quality-engineer";
      fs.writeFileSync(path.join(r.task.dir, "confirmation.png"), "PNG-BYTES");
      const text = await r.tools.handle("finish", { outcome: "submitted", summary: "Sent.", confirmation: "Thank you for applying — ref 4471" });
      assert.equal(text, "Recorded. You're done — end your turn now.");
      assert.deepEqual(r.tools.outcome, { outcome: "submitted", summary: "Sent.", confirmation: "Thank you for applying — ref 4471" });
      const shot = r.task.files.find(f => f.name === "confirmation.png");
      assert.equal(shot.kind, "screenshot");
      assert.equal(shot.label, "Confirmation");
      assert.equal(shot.docPath, "tailored/2026-12-08_acme-drinks_quality-engineer/confirmation.png", "the confirmation is kept with the documents");
      assert.equal(r.task.waiting, null);
    } finally { r.close(); }
  });

  test("handed-off: the browser stays open until the candidate says what happened", async () => {
    const r = rig();
    try {
      const call = r.tools.handle("finish", { outcome: "handed-off", summary: "Ready for you to submit." });
      const waiting = await asked(r.task, "handoff");
      assert.equal(r.task.phase, "handoff");
      assert.ok(lines(r.task).includes("Over to you — finish in the browser window."));
      assert.equal(waiting.outcome, "handed-off");
      assert.equal(waiting.summary, "Ready for you to submit.");
      r.task.provide({ submitted: true });
      assert.equal(await call, "Recorded. You're done — end your turn now.");
      assert.deepEqual(r.tools.outcome, { outcome: "submitted-by-you", summary: "Ready for you to submit.", confirmation: "", userSubmitted: true });
    } finally { r.close(); }
  });

  test("blocked: says why, waits, and keeps \"blocked\" when the candidate did not submit", async () => {
    const r = rig();
    try {
      const call = r.tools.handle("finish", { outcome: "blocked", summary: "The posting is closed." });
      await asked(r.task, "handoff");
      assert.ok(lines(r.task).includes("Stopped: The posting is closed."));
      r.task.provide({ submitted: false });
      await call;
      assert.deepEqual(r.tools.outcome, { outcome: "blocked", summary: "The posting is closed.", confirmation: "", userSubmitted: false });
    } finally { r.close(); }
  });

  test("a hand-off nobody answers ends as not submitted", async () => {
    const r = rig({ limit: 25 });
    try {
      const text = await r.tools.handle("finish", { outcome: "handed-off", summary: "Over to you." });
      assert.equal(text, "Recorded. You're done — end your turn now.");
      assert.equal(r.tools.outcome.outcome, "handed-off");
      assert.equal(r.tools.outcome.userSubmitted, false);
      assert.equal(r.task.waiting, null);
    } finally { r.close(); }
  });

  test("cancelled and failed are recorded without a pause", async () => {
    for (const outcome of ["cancelled", "failed"]) {
      const r = rig();
      try {
        assert.equal(await r.tools.handle("finish", { outcome, summary: "Stopped." }), "Recorded. You're done — end your turn now.");
        assert.deepEqual(r.tools.outcome, { outcome, summary: "Stopped.", confirmation: "" });
        assert.equal(r.task.waiting, null);
      } finally { r.close(); }
    }
  });

  test("an outcome that is not one of the five is refused and nothing is recorded", async () => {
    const r = rig();
    try {
      const text = await r.tools.handle("finish", { outcome: "approved", summary: "?" });
      assert.match(text, /submitted, handed-off, blocked, cancelled, failed/);
      assert.equal(r.tools.outcome, null);
    } finally { r.close(); }
  });

  test("finish never opens the gate", async () => {
    const r = rig();
    try {
      await r.tools.handle("finish", { outcome: "submitted", summary: "Sent." });
      assert.ok(!r.env.internal.approvals(r.task.id).includes(true));
    } finally { r.close(); }
  });
});

describe("the handler as a whole", () => {
  test("the wait limit is three hours unless one is given", () => {
    assert.equal(DEFAULT_WAIT_LIMIT_MS, 3 * 3600 * 1000);
  });

  test("a tool it does not have is answered with the list of tools", async () => {
    const r = rig();
    try {
      const text = await r.tools.handle("approve_application", {});
      assert.match(text, /ask_user, wait_for_user, request_review and finish/);
      assert.equal(r.env.internal.calls.length, 0);
    } finally { r.close(); }
  });

  test("arguments that are missing or the wrong shape never throw", async () => {
    const r = rig();
    try {
      const call = r.tools.handle("request_review", null);
      const waiting = await asked(r.task, "review-application");
      assert.deepEqual(waiting.fields, []);
      assert.deepEqual(waiting.documents, []);
      assert.equal(waiting.summary, "");
      r.task.provide({ decision: "cancel" });
      assert.match(await call, /^CANCEL\./);
    } finally { r.close(); }
  });

  test("a second, different question while one is open is refused in words; the first stays answerable", async () => {
    const r = rig();
    try {
      const first = r.tools.handle("ask_user", { question: "Start date?" });
      await asked(r.task, "question");
      const second = await r.tools.handle("request_review", REVIEW);
      assert.match(second, /still answering an earlier question/);
      assert.doesNotMatch(second, /^APPROVED/);
      assert.ok(!r.env.internal.approvals(r.task.id).includes(true));
      r.task.provide({ answer: "March" });
      assert.equal(await first, "Candidate's answer: March");
    } finally { r.close(); }
  });

  test("the same call sent again while it is still open joins the first (a retry after the agent's own timeout)", async () => {
    const r = rig();
    try {
      const args = { question: "Start date?" };
      const first = r.tools.handle("ask_user", args);
      await asked(r.task, "question");
      const again = r.tools.handle("ask_user", { question: "Start date?" });
      r.task.provide({ answer: "March" });
      assert.equal(await first, "Candidate's answer: March");
      assert.equal(await again, "Candidate's answer: March");
      assert.equal(lines(r.task).filter(l => l.startsWith("Asking you:")).length, 1, "the candidate was asked once");
    } finally { r.close(); }
  });

  test("an approve that arrives after the helper gave up on the review opens nothing", async () => {
    // The server's route passes a signal per request that fires when the
    // helper hangs up (its agent stopped waiting). Nobody would be told
    // APPROVED, so the gate must not open for it.
    const r = rig();
    try {
      const gaveUp = new AbortController();
      const call = r.tools.handle("request_review", REVIEW, gaveUp.signal);
      await asked(r.task, "review-application");
      gaveUp.abort();
      r.task.provide({ decision: "approve" });
      const text = await call;
      assert.doesNotMatch(text, /^APPROVED/);
      assert.match(text, /do not submit/i);
      assert.ok(!r.env.internal.approvals(r.task.id).includes(true), "the gate was opened for a call nobody is waiting on");
      assert.equal(r.tools.approved, false);
      assert.ok(lines(r.task).some(l => /stopped waiting/.test(l) && /approve again/.test(l)), lines(r.task).join("\n"));
    } finally { r.close(); }
  });

  test("a retry that joins the review keeps it alive: the approve then opens the gate as usual", async () => {
    const r = rig();
    try {
      const first = new AbortController();
      const call = r.tools.handle("request_review", REVIEW, first.signal);
      await asked(r.task, "review-application");
      first.abort();                                   // the agent's own runtime gave up…
      const again = r.tools.handle("request_review", REVIEW, new AbortController().signal);   // …and asked again
      r.task.provide({ decision: "approve" });
      assert.match(await again, /^APPROVED\./);
      assert.match(await call, /^APPROVED\./, "the same answer for both: it is one question");
      assert.equal(r.env.internal.isApproved(r.task.id), true);
      assert.equal(lines(r.task).filter(l => l === "Application filled — waiting for your approval.").length, 1, "the candidate was asked once");
    } finally { r.close(); }
  });

  test("a call that came already given up, with nobody joining, opens nothing either", async () => {
    const r = rig();
    try {
      const gone = new AbortController();
      gone.abort();
      const call = r.tools.handle("request_review", REVIEW, gone.signal);
      await asked(r.task, "review-application");
      r.task.provide({ decision: "approve" });
      assert.doesNotMatch(await call, /^APPROVED/);
      assert.equal(r.env.internal.isApproved(r.task.id), false);
    } finally { r.close(); }
  });

  test("cancelling the task while the candidate is deciding ends the call in words and approves nothing", async () => {
    // The default three-hour limit is used on purpose: if its timer were left
    // running after the cancel, this test file would not exit.
    const env = setup();
    const { task, end } = env.liveTask();
    const tools = createApplyTools({ task, job: JOB, internal: env.internal, reviewOn: true });
    try {
      const call = tools.handle("request_review", REVIEW);
      await asked(task, "review-application");
      task.cancel();
      const text = await call;
      assert.match(text, /cancelled/i);
      assert.doesNotMatch(text, /^APPROVED/);
      assert.ok(!env.internal.approvals(task.id).includes(true));
      assert.equal(tools.approved, false);
    } finally { tools.close(); end(); env.close(); }
  });

  test("after close() nothing is asked any more and pending timers are gone", async () => {
    const env = setup();
    const { task, end } = env.liveTask();
    const tools = createApplyTools({ task, job: JOB, internal: env.internal, reviewOn: true });
    try {
      // Left open on purpose, with the three-hour limit: close() has to clear it.
      tools.handle("ask_user", { question: "Start date?" });
      await asked(task, "question");
      tools.close();
      const text = await tools.handle("request_review", REVIEW);
      assert.match(text, /ended/i);
      assert.doesNotMatch(text, /^APPROVED/);
      assert.ok(!env.internal.approvals(task.id).includes(true));
    } finally { end(); env.close(); }
  });

  test("close() ends a call that is still waiting, so nothing is left hanging on the server", async () => {
    const env = setup();
    const { task, end } = env.liveTask();
    const tools = createApplyTools({ task, job: JOB, internal: env.internal, reviewOn: true });
    try {
      const call = tools.handle("ask_user", { question: "Start date?" });
      await asked(task, "question");
      tools.close();
      const text = await within(call, 2000, "still waiting");
      assert.notEqual(text, "still waiting", "the call must settle when the run ends");
      assert.match(text, /ended/i);
      assert.doesNotMatch(text, /^Candidate's answer/);
    } finally { end(); env.close(); }
  });

  test("an approval that arrives after the run ended opens nothing", async () => {
    for (const order of ["answer, then close", "close, then answer"]) {
      const env = setup();
      const { task, end } = env.liveTask();
      const tools = createApplyTools({ task, job: JOB, internal: env.internal, reviewOn: true });
      try {
        const call = tools.handle("request_review", REVIEW);
        await asked(task, "review-application");
        if (order === "answer, then close") { task.provide({ decision: "approve" }); tools.close(); }
        else { tools.close(); try { task.provide({ decision: "approve" }); } catch { /* nobody asking */ } }
        const text = await within(call, 2000, "still waiting");
        assert.notEqual(text, "still waiting", order);
        assert.doesNotMatch(text, /^APPROVED/, order);
        assert.ok(!env.internal.approvals(task.id).includes(true), `${order}: the gate was opened after the run ended`);
        assert.equal(tools.approved, false, order);
      } finally { end(); env.close(); }
    }
  });

  test("approve and cancel in the same moment: the cancel wins", async () => {
    const env = setup();
    const { task, end } = env.liveTask();
    const tools = createApplyTools({ task, job: JOB, internal: env.internal, reviewOn: true });
    try {
      const call = tools.handle("request_review", REVIEW);
      await asked(task, "review-application");
      task.provide({ decision: "approve" });
      task.cancel();
      const text = await call;
      assert.doesNotMatch(text, /^APPROVED/);
      assert.match(text, /cancelled/i);
      assert.ok(!env.internal.approvals(task.id).includes(true));
    } finally { tools.close(); end(); env.close(); }
  });

  test("a screenshot is only ever read from the task folder itself", async () => {
    const r = rig();
    try {
      // A page could make the browser download a file called review.png; that
      // lands in the browser's own output folder and must not be shown as the
      // filled form.
      fs.mkdirSync(path.join(r.task.dir, ".browser-output"), { recursive: true });
      fs.writeFileSync(path.join(r.task.dir, ".browser-output", "review.png"), "FORGED");
      const call = r.tools.handle("request_review", REVIEW);
      const waiting = await asked(r.task, "review-application");
      assert.equal(waiting.screenshot, "");
      r.task.provide({ decision: "cancel" });
      await call;
      await until(() => r.task.state === "running", "the task to carry on");
    } finally { r.close(); }
  });
});
