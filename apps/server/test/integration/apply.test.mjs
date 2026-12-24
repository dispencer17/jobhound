// An application, end to end, with the two helper programs run for real.
//
// The agent is a script, but it behaves like one: it reads the MCP server
// config the apply pipeline gave it, starts both programs from exactly that
// config (command, args, env), speaks MCP to them, and so reaches this
// server's real internal routes with the task's own key. The browser behind
// the gate is the gate package's stand-in (no real browser): it writes
// FORM-SUBMITTED to a side file when the submit button is really pressed.
//
// Run: node --test "apps/server/test/integration/*.test.mjs"
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  boot, fakeRuntime, stubFetch, page, postingPage, resumeDocx, startMcp, readLog, request, tempDir, removeDir, FAKE_PW, GATE_SERVER, HITL_SERVER
} from "./helpers.mjs";
import { ANALYZE_SYSTEM } from "../../src/domain/prompts.mjs";
import { unreachableText } from "../../src/mcp/hitl-server.mjs";

const POSTING = "https://jobs.example.com/posting";
const APPLY = "https://jobs.example.com/apply";
const strongFit = {
  fit: { score: 8, verdict: "strong", summary: "CIP and DOE line up.", strengths: ["CIP [R6]"], gaps: [], dealbreakers: [] },
  requirements: [], questions: [], keywords: [], comment: "A good match."
};

/** GET the approval route the way the gate does → true / false / the status when refused. */
async function approvedAt(url, token) {
  const u = new URL(url);
  const r = await request(Number(u.port), "GET", u.pathname, { headers: { authorization: `Bearer ${token}` } });
  return r.status === 200 ? r.json.approved : r.status;
}

/** The two helper programs, started from the config the agent was given. */
function helpersFrom(args, browserLog) {
  const gate = args.mcpServers.find(s => s.name === "browser");
  const hitl = args.mcpServers.find(s => s.name === "job_hound");
  return {
    gate, hitl,
    browser: startMcp(gate, { extraEnv: { BROWSER_GATE_PLAYWRIGHT_CLI: FAKE_PW, FAKE_PW_LOG: browserLog } }),
    tools: startMcp(hitl)
  };
}

describe("apply", () => {
  test("ask_user and the review are answered over HTTP; the gate refuses the submit until the approval, then lets it through", async () => {
    const logDir = tempDir("jh-pw-");
    const browserLog = path.join(logDir, "browser.ndjson");
    const seen = {};
    const runtime = fakeRuntime({
      answer: call => (call.system === ANALYZE_SYSTEM ? strongFit : null),
      agent: async args => {
        seen.args = args;
        const { gate, hitl, browser, tools } = helpersFrom(args, browserLog);
        const approvalUrl = gate.env.BROWSER_GATE_APPROVAL_URL;
        const token = gate.env.BROWSER_GATE_TOKEN;
        try {
          await browser.init();
          await tools.init();
          seen.nav = await browser.call("browser_navigate", { url: APPLY });
          seen.approvedBefore = await approvedAt(approvalUrl, token);
          seen.firstClick = await browser.call("browser_click", { element: "Submit application", target: "e12" });
          seen.answer = await tools.call("ask_user", { question: "What is your notice period?", why: "The form requires it.", options: [], field: "Notice period" });
          seen.stillLocked = await approvedAt(approvalUrl, token);
          seen.review = await tools.call("request_review", {
            summary: "Everything is filled in.", fields: [{ label: "Notice period", value: "Two weeks" }], documents: ["Alex Resume.docx"], notes: ""
          });
          seen.approvedAfter = await approvedAt(approvalUrl, token);
          seen.secondClick = await browser.call("browser_click", { element: "Submit application", target: "e12" });
          seen.finish = await tools.call("finish", { outcome: "submitted", summary: "Sent through the employer's form.", confirmation: "ABC-123" });
          seen.token = token;
          seen.hitlEnv = hitl.env;
          return { text: "Done.", costUsd: 0 };
        } finally {
          await browser.close();
          await tools.close();
        }
      }
    });
    const h = await boot({ runtime, fetch: stubFetch(page(POSTING, postingPage())) });
    try {
      assert.equal((await h.request("PUT", "/api/documents/Alex%20Resume.docx", { body: resumeDocx() })).status, 200);
      const id = await h.startTask({ kind: "apply", job: { id: "j1", company: "Example Co", role: "Process Engineer", link: POSTING } });

      const question = await h.waitingFor(id, "question");
      assert.equal(question.waiting.question, "What is your notice period?");
      // Asked, not yet answered: the gate has already refused the submit, and nothing reached the form.
      assert.ok(seen.firstClick.refused, seen.firstClick.text);
      assert.equal(seen.approvedBefore, false);
      assert.equal(readLog(browserLog).filter(e => e.event === "FORM-SUBMITTED").length, 0);
      assert.equal((await h.answer(id, { type: "question", answer: "Two weeks." })).status, 200);

      const review = await h.waitingFor(id, "review-application");
      assert.equal(review.waiting.summary, "Everything is filled in.");
      assert.deepEqual(review.waiting.fields, [{ label: "Notice period", value: "Two weeks" }]);
      assert.equal(review.waiting.url, POSTING);
      assert.equal(seen.stillLocked, false);
      // An approval names the review it approves; one that doesn't is refused.
      assert.equal((await h.answer(id, { type: "review-application", decision: "approve" })).status, 409);
      assert.equal((await h.answer(id, { type: "review-application", decision: "approve", since: review.waiting.since })).status, 200);

      const done = await h.finished(id);
      assert.equal(done.state, "done", done.error);
      assert.equal(done.result.outcome, "submitted");
      assert.equal(done.result.confirmation, "ABC-123");
      assert.equal(done.result.notApprovedInJobHound, undefined);
      assert.equal(done.result.fit.score, 8);
      assert.deepEqual(done.result.documents, ["Alex Resume.docx"]);

      // What the agent saw at each step.
      assert.ok(!seen.nav.isError, seen.nav.text);
      assert.match(seen.answer.text, /^Candidate's answer: Two weeks\.$/);
      assert.match(seen.review.text, /^APPROVED\./);
      assert.equal(seen.approvedAfter, true);
      assert.ok(!seen.secondClick.isError, seen.secondClick.text);
      assert.match(seen.finish.text, /^Recorded\./);
      const submitted = readLog(browserLog).filter(e => e.event === "FORM-SUBMITTED");
      assert.equal(submitted.length, 1);
      assert.equal(submitted[0].ref, "e12");

      // How it was asked to run: no tools of its own, only the two servers,
      // in the task's folder, reaching this server on 127.0.0.1.
      assert.deepEqual(seen.args.allowBuiltinTools, []);
      assert.equal(seen.args.permissionPolicy, "allow-mcp");
      assert.equal(path.resolve(seen.args.cwd), path.resolve(h.ctx.paths.tasks, id));
      assert.deepEqual(seen.args.mcpServers.map(s => s.name).sort(), ["browser", "job_hound"]);
      for (const s of seen.args.mcpServers) assert.equal(s.command, process.execPath);
      assert.deepEqual(seen.args.mcpServers.find(s => s.name === "browser").args, [GATE_SERVER]);
      assert.deepEqual(seen.args.mcpServers.find(s => s.name === "job_hound").args, [HITL_SERVER]);
      assert.equal(seen.hitlEnv.JOB_HOUND_INTERNAL_URL, h.ctx.internal.url);
      assert.equal(seen.hitlEnv.JOB_HOUND_TASK_ID, id);

      // The key died with the run: the approval route no longer knows it.
      assert.equal(await approvedAt(seen.args.mcpServers[0].env.BROWSER_GATE_APPROVAL_URL, seen.token), 404);
    } finally {
      await h.cleanup();
      removeDir(logDir);
    }
  });

  test("with JOB_HOUND_WAIT_HOURS tiny, an unanswered question times out and the agent is told to stop; a wrong key is told the same", async () => {
    const seen = {};
    const runtime = fakeRuntime({
      answer: call => (call.system === ANALYZE_SYSTEM ? strongFit : null),
      agent: async args => {
        const hitl = args.mcpServers.find(s => s.name === "job_hound");
        const tools = startMcp(hitl);
        const forged = startMcp({ ...hitl, env: { ...hitl.env, JOB_HOUND_TASK_TOKEN: "not-the-key" } });
        try {
          await tools.init();
          await forged.init();
          seen.forged = await forged.call("ask_user", { question: "Anything?" });
          seen.answer = await tools.call("ask_user", { question: "What is your notice period?" });
          seen.finish = await tools.call("finish", { outcome: "blocked", summary: "No answer about the notice period." });
          return { text: "Stopped.", costUsd: 0 };
        } finally {
          await tools.close();
          await forged.close();
        }
      }
    });
    // 0.00002 hours is 72 ms.
    const h = await boot({ runtime, env: { JOB_HOUND_WAIT_HOURS: "0.00002" }, fetch: stubFetch(page(POSTING, postingPage())) });
    try {
      assert.equal(h.ctx.applyWaitLimitMs, 72);
      await h.request("PUT", "/api/documents/Alex%20Resume.docx", { body: resumeDocx() });
      const id = await h.startTask({ kind: "apply", job: { id: "j2", company: "Example Co", role: "Process Engineer", link: POSTING } });
      const done = await h.finished(id);
      assert.equal(done.state, "done", done.error);
      assert.equal(seen.forged.isError, true);
      assert.equal(seen.forged.text, unreachableText("ask_user"));
      assert.match(seen.answer.text, /^The candidate didn't answer\./);
      // "blocked" keeps the window open for the candidate; that wait times out too.
      assert.equal(done.result.outcome, "blocked");
      assert.equal(done.result.userSubmitted, false);
    } finally { await h.cleanup(); }
  });

  test("the gate refuses the submit when the server's approval route cannot be reached at all", async () => {
    // The helper is started with the env apply.mjs builds, but the server it
    // names is gone: silence must never be taken for a yes.
    const logDir = tempDir("jh-pw-");
    const browserLog = path.join(logDir, "browser.ndjson");
    let gateEntry;
    const runtime = fakeRuntime({
      answer: call => (call.system === ANALYZE_SYSTEM ? strongFit : null),
      agent: async args => { gateEntry = args.mcpServers.find(s => s.name === "browser"); return { text: "Looked.", costUsd: 0 }; }
    });
    const h = await boot({ runtime, fetch: stubFetch(page(POSTING, postingPage())) });
    let browser;
    try {
      await h.request("PUT", "/api/documents/Alex%20Resume.docx", { body: resumeDocx() });
      await h.finished(await h.startTask({ kind: "apply", job: { id: "j3", company: "Example Co", role: "Process Engineer", link: POSTING } }));
      assert.ok(gateEntry);
      // Job Hound is closed; its data folder (the task folder, the documents) stays.
      await h.stop();
      assert.ok(fs.existsSync(gateEntry.env.BROWSER_GATE_TASK_DIR));
      browser = startMcp(gateEntry, { extraEnv: { BROWSER_GATE_PLAYWRIGHT_CLI: FAKE_PW, FAKE_PW_LOG: browserLog } });
      await browser.init();
      const nav = await browser.call("browser_navigate", { url: APPLY });
      assert.ok(!nav.isError, nav.text);
      const click = await browser.call("browser_click", { element: "Submit application", target: "e12" });
      assert.ok(click.refused, click.text);
      assert.equal(readLog(browserLog).filter(e => e.event === "FORM-SUBMITTED").length, 0);
    } finally {
      await browser?.close();
      await h.cleanup();
      removeDir(logDir);
    }
  });
});
