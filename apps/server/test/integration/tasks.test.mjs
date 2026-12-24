// One task of every kind the app can start, driven to the end over real HTTP:
// POST /api/tasks, then GET /api/tasks/:id until it is done, answering its
// questions with POST /api/tasks/:id/input. The real pipelines, the real
// store and documents; only the model (a script) and the network (a stub).
//
// Apply has its own file (apply.test.mjs): it also runs the helper programs.
//
// Run: node --test "apps/server/test/integration/*.test.mjs"
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  boot, fakeRuntime, stubFetch, page, postingPage, respond, resumeDocx, ghBoard, ghLink, TODAY
} from "./helpers.mjs";
import { parseDocx } from "../../src/domain/docx.mjs";
import { ANALYZE_SYSTEM, PLAN_SYSTEM, AUDIT_SYSTEM } from "../../src/domain/prompts.mjs";
import {
  FACTS_RULES, FACTS_WEB_RULES, FACTS_SCHEMA, FIT_SCHEMA, SCORE_SYSTEM, EXTRACT_SCHEMA
} from "../../src/domain/search-prompts.mjs";

const LINK = "https://careers.betafoods.example/jobs/77";
const QUOTE = "$120,000 - $145,000 per year";
const docUrl = rel => `/api/documents/${rel.split("/").map(encodeURIComponent).join("/")}`;

describe("addrole", () => {
  const facts = (extra = {}) => ({
    found: true, closed: false, company: "Beta Foods", title: "Process Engineer", location: "Richmond, VA", remote: false,
    salaryQuote: QUOTE, level: "Mid", tech: ["CIP", "DOE", "SPC"], summary: "Owns filler recipes. Works with quality.", deadline: "", ...extra
  });
  const fit = { rolefit: 8, note: "CIP and DOE match the resume.", flags: ["onsite only"] };

  test("a readable page: its text goes to the model, and the role comes back scored with the posted pay", async () => {
    const runtime = fakeRuntime({ answer: call => (call.schema === FACTS_SCHEMA ? facts() : call.schema === FIT_SCHEMA ? fit : null) });
    const h = await boot({ runtime, fetch: stubFetch(page(LINK, postingPage())) });
    try {
      await h.put("/api/settings/profile", { payload: { target_titles: ["Process Engineer"] } });
      const id = await h.startTask({ kind: "addrole", url: LINK });
      const done = await h.finished(id);
      assert.equal(done.state, "done", done.error);

      const [factsCall, fitCall] = runtime.structuredCalls();
      assert.equal(factsCall.system, FACTS_RULES);
      assert.equal(factsCall.webSearch, false);
      assert.match(factsCall.prompt, /filling line in Richmond, VA/);
      assert.equal(fitCall.system, SCORE_SYSTEM);
      // The profile came from the settings, not from the request.
      assert.match(fitCall.prompt, /Process Engineer/);

      const job = done.result.job;
      assert.equal(done.result.read !== "web search", true);
      assert.equal(job.company, "Beta Foods");
      assert.equal(job.role, "Process Engineer");
      assert.equal(job.link, LINK);
      assert.equal(job.scores.rolefit, 8);
      assert.equal(job.salaryQuote, QUOTE);
      assert.ok(job.salary);
      assert.equal(job.verifiedAt, TODAY);
      assert.deepEqual(job.flags, ["onsite only"]);
    } finally { await h.cleanup(); }
  });

  test("a page that blocks scripts: the model is asked to look it up with web search, and nothing is claimed as read", async () => {
    const runtime = fakeRuntime({
      answer: call => (call.schema === FACTS_SCHEMA ? facts({ salaryQuote: "" }) : call.schema === FIT_SCHEMA ? { ...fit, rolefit: 6 } : null)
    });
    const fetch = stubFetch(page(LINK, "<html><body>Access denied</body></html>", 403));
    const h = await boot({ runtime, fetch });
    try {
      const id = await h.startTask({ kind: "addrole", url: LINK });
      const done = await h.finished(id);
      assert.equal(done.state, "done", done.error);
      const [factsCall, fitCall] = runtime.structuredCalls();
      assert.equal(factsCall.system, FACTS_WEB_RULES);
      assert.equal(factsCall.webSearch, true);
      // The blocked page's text is not handed over as if it were the posting.
      assert.doesNotMatch(factsCall.prompt, /Access denied/);
      assert.doesNotMatch(fitCall.prompt, /Access denied/);
      assert.equal(done.result.read, "web search");
      assert.equal(done.result.job.verifiedAt, "");
      assert.equal(done.result.job.scores.rolefit, 6);
      assert.ok(done.progress.some(p => /looking it up on the web/.test(p.line)), JSON.stringify(done.progress));
      assert.ok(fetch.calls.some(c => c.url === LINK));
    } finally { await h.cleanup(); }
  });

  test("a link to this computer is refused before anything fetches it, and the model is not given it to read", async () => {
    const runtime = fakeRuntime({ answer: call => (call.schema === FACTS_SCHEMA ? { ...facts(), found: false, title: "" } : null) });
    const fetch = stubFetch(() => respond(200, postingPage("Secret settings")));
    const h = await boot({ runtime, fetch });
    try {
      const id = await h.startTask({ kind: "addrole", url: `http://127.0.0.1:${h.port}/api/settings` });
      const done = await h.finished(id);
      assert.equal(done.state, "failed");
      assert.match(done.error, /is on this computer or a private network .*so Job Hound did not open it\./);
      assert.equal(fetch.calls.length, 0, JSON.stringify(fetch.calls));
      // Not handed to a model to "look up" either.
      assert.equal(runtime.calls.length, 0);
    } finally { await h.cleanup(); }
  });

  test("a public link that redirects to this computer: the redirect is not followed, and the private page never reaches the model", async () => {
    const MOVED = "https://jobs.short.example/r/77";
    const runtime = fakeRuntime({ answer: call => (call.schema === FACTS_SCHEMA ? facts({ salaryQuote: "" }) : call.schema === FIT_SCHEMA ? fit : null) });
    const fetch = stubFetch(
      u => {
        if (u !== MOVED) return undefined;
        const r = respond(302, "", { url: u });
        r.headers.set("location", "http://127.0.0.1:8787/api/settings");
        return r;
      },
      u => (u.startsWith("http://127.0.0.1") ? respond(200, postingPage("Secret settings"), { url: u }) : undefined)
    );
    const h = await boot({ runtime, fetch });
    try {
      const done = await h.finished(await h.startTask({ kind: "addrole", url: MOVED }));
      assert.deepEqual(fetch.calls.map(c => c.url), [MOVED]);
      assert.ok(runtime.structuredCalls().every(c => !/Secret settings/.test(c.prompt)));
      // What the user can act on: the link was read as unreadable, and the posting was looked for on the web.
      assert.equal(done.state, "done", done.error);
      assert.equal(done.result.read, "web search");
    } finally { await h.cleanup(); }
  });
});

describe("tailor", () => {
  const NEW_LINE = "Cut CIP cycle time by 25% across five bottling lines.";
  const analysis = {
    fit: { score: 3, verdict: "weak", summary: "Pasteurization overlap but little aseptic work.", strengths: ["CIP [R6]"], gaps: ["aseptic"], dealbreakers: [] },
    requirements: [{ text: "Pasteurization", kind: "must", met: "yes", evidence: ["R3"] }],
    questions: [], keywords: ["CIP"], comment: "A stretch, but the pasteurization work is real."
  };
  const plan = {
    strategy: "Lead with CIP results.",
    resume: { edits: [{ op: "rewrite", p: "R6", after: "", like: "", ps: [], section: "", before: "", text: NEW_LINE, why: "names the bottling lines", evidence: ["R6", "R3"] }] },
    cv: { edits: [] },
    cover: { greeting: "", closing: "", paragraphs: [] }
  };

  test("on a real .docx: the low-fit pause is answered over HTTP, and the tailored files come back through the documents routes", async () => {
    const runtime = fakeRuntime({
      answer: call => {
        if (call.system === ANALYZE_SYSTEM) return analysis;
        if (call.system.startsWith(PLAN_SYSTEM)) return plan;
        if (call.system === AUDIT_SYSTEM) return { items: [{ ref: "resume#0", ok: true, issue: "", fix: "" }] };
        return null;
      }
    });
    const h = await boot({ runtime, fetch: stubFetch(page(LINK, postingPage())) });
    try {
      assert.equal((await h.request("PUT", "/api/documents/Alex%20Resume.docx", { body: resumeDocx() })).status, 200);
      const id = await h.startTask({ kind: "tailor", job: { id: "j1", company: "Beta Foods", role: "Process Engineer", link: LINK } });

      const waiting = await h.waitingFor(id, "low-fit");
      assert.equal(waiting.waiting.fit.score, 3);
      assert.equal(waiting.waiting.threshold, 5);
      // The resume was read from the documents folder and the posting through the (stubbed) network.
      const analyze = runtime.structuredCalls()[0];
      assert.match(analyze.prompt, /filling line in Richmond, VA/);
      assert.match(analyze.prompt, /R6.*Cut CIP cycle time by 25% across five lines\./);

      // An answer to some other question is refused, and the task keeps waiting.
      const wrong = await h.answer(id, { type: "questions", answers: [] });
      assert.equal(wrong.status, 409);
      assert.equal(wrong.json.task.state, "waiting");
      const go = await h.answer(id, { type: "low-fit", decision: "proceed", since: waiting.waiting.since });
      assert.equal(go.status, 200);

      const done = await h.finished(id);
      assert.equal(done.state, "done", done.error);
      assert.equal(done.result.outcome, "tailored");
      assert.deepEqual(done.result.changes.resume.map(c => [c.id, c.after]), [["R6", NEW_LINE]]);
      assert.deepEqual(done.result.dropped, []);

      // The deliverables are mirrored into the documents folder…
      const resumeFile = done.files.find(f => f.kind === "resume");
      assert.ok(resumeFile?.docPath, JSON.stringify(done.files));
      assert.ok(resumeFile.docPath.startsWith(`tailored/${done.outputFolder}/`));
      const got = await h.get(docUrl(resumeFile.docPath));
      assert.equal(got.status, 200);
      const tailored = parseDocx(got.buffer, "R");
      assert.equal(tailored.paras.find(p => p.id === "R6").text, NEW_LINE);
      assert.equal(tailored.paras.find(p => p.id === "R7").text, "Ran a 12-run DOE on pasteurizer time and temperature.");

      const listed = (await h.get(`/api/documents?prefix=${encodeURIComponent(`tailored/${done.outputFolder}`)}`)).json.files.map(f => f.name).sort();
      assert.deepEqual(listed, done.files.filter(f => f.docPath).map(f => f.name).sort());
      assert.ok(listed.includes("What changed.md"));
      const changes = await h.get(docUrl(`tailored/${done.outputFolder}/What changed.md`));
      assert.match(changes.text, /Reworded/);

      // …and the previews stay with the task.
      const preview = done.files.find(f => f.kind === "resume-preview");
      assert.equal(preview.docPath, undefined);
      const shown = await h.get(`/api/tasks/${id}/files/${encodeURIComponent(preview.name)}`);
      assert.equal(shown.status, 200);
      assert.match(shown.text, /bottling lines/);

      // The original is untouched.
      assert.ok((await h.get("/api/documents/Alex%20Resume.docx")).buffer.equals(resumeDocx()));
    } finally { await h.cleanup(); }
  });
});

describe("cleanup", () => {
  test("suggestions come back for the roles given, a role with an application in flight is never archived, and a made-up id is dropped", async () => {
    const runtime = fakeRuntime({
      answer: () => ({
        summary: "Two stale roles.",
        suggestions: [
          { id: "r1", action: "archive", reason: "not opened in 41 days, match 38", confidence: 0.9 },
          { id: "r2", action: "archive", reason: "not opened in 30 days", confidence: 0.7 },
          { id: "r9", action: "archive", reason: "invented", confidence: 0.5 }
        ]
      })
    });
    const h = await boot({ runtime });
    try {
      const id = await h.startTask({ kind: "cleanup", roles: [{ id: "r1", status: "Not applied" }, { id: "r2", status: "Interview" }], trackingDays: 60 });
      const done = await h.finished(id);
      assert.equal(done.state, "done", done.error);
      assert.equal(done.result.summary, "Two stale roles.");
      assert.deepEqual(done.result.suggestions.map(s => [s.id, s.action]), [["r1", "archive"], ["r2", "keep"]]);
      assert.equal(done.result.suggestions[1].reason, "Application in progress.");

      // Nothing to review is answered without a model call.
      const before = runtime.calls.length;
      const empty = await h.finished(await h.startTask({ kind: "cleanup", roles: [] }));
      assert.deepEqual(empty.result, { summary: "No roles to review.", suggestions: [] });
      assert.equal(runtime.calls.length, before);
    } finally { await h.cleanup(); }
  });
});

describe("search", () => {
  test("adds one role, sends one to review, and deprecates one the board dropped and its API no longer knows", async () => {
    const boardJobs = [
      { id: 101, title: "Process Engineer II", content: `<p>Own filler recipes. Pay: ${QUOTE}.</p>` },
      { id: 102, title: "Process Engineer, Quality", content: "<p>Quality support for the plant.</p>" }
    ];
    const fitFor = { "Process Engineer II": 8, "Process Engineer, Quality": 5 };
    const runtime = fakeRuntime({
      answer: call => {
        if (call.schema === EXTRACT_SCHEMA) {
          const title = /Title: (.*)/.exec(call.prompt)[1].trim();
          return { title, location: "Richmond, VA", remote: false, salaryQuote: title === "Process Engineer II" ? QUOTE : null, level: "Mid", tech: ["CIP"], summary: `${title} at Acme. Plant work.` };
        }
        if (call.schema === FIT_SCHEMA) {
          const title = Object.keys(fitFor).find(t => call.prompt.includes(t));
          return { rolefit: fitFor[title], note: `${title}: CIP overlap.`, flags: [] };
        }
        // Research on the added role (culture, location) is not scripted: it fails, and the role is added without it.
        throw new Error("not scripted");
      }
    });
    const fetch = stubFetch(ghBoard("acme", boardJobs));
    const h = await boot({ runtime, fetch });
    try {
      h.ctx.search = { boards: [{ type: "greenhouse", token: "acme", name: "Acme" }], sleep: async () => {}, env: {} };
      await h.put("/api/settings/profile", { payload: { target_titles: ["Process Engineer"], run: { min_fit_to_add: 6, discover: false } } });
      const tracked = {
        company: "Acme", role: "Process Engineer III", link: ghLink("acme", 200), listing: "active", status: "Not applied",
        source: "agent", scores: { rolefit: 7 }, foundDate: "2026-11-01", verifiedAt: "2026-11-01", lastVerified: "2026-11-01",
        boardPresence: "listed", deadStrikes: 0, unreadableStrikes: 0
      };
      await h.post("/api/jobs", { rows: [{ id: "acme-200", payload: tracked, updated_at: "2026-11-01T00:00:00.000Z" }] });

      const id = await h.startTask({ kind: "search" });
      const done = await h.finished(id);
      assert.equal(done.state, "done", done.error);
      assert.equal(done.result.ok, true, done.result.message);
      assert.equal(done.result.counts.added, 1, done.result.message);
      assert.equal(done.result.counts.toReview, 1, done.result.message);
      assert.equal(done.result.counts.deprecated, 1, done.result.message);

      const jobs = (await h.get("/api/jobs")).json.rows.filter(r => !r.deleted).map(r => ({ id: r.id, ...r.payload }));
      const byReq = n => jobs.find(j => String(j.link).includes(`/jobs/${n}`));
      const added = byReq(101), review = byReq(102), gone = byReq(200);
      assert.equal(added?.listing, "active", JSON.stringify(jobs, null, 1));
      assert.equal(added.scores.rolefit, 8);
      assert.equal(added.salaryQuote, QUOTE);
      assert.equal(review?.listing, "review");
      assert.equal(review.review.reasons[0].code, "below-fit");
      assert.equal(gone.listing, "deprecated");
      assert.match(gone.deprecatedReason, /removed from the employer's board/);

      // The board and the single-job API were asked; nothing else was.
      assert.ok(fetch.calls.every(c => c.url.startsWith("https://boards-api.greenhouse.io/v1/boards/acme/jobs")), JSON.stringify(fetch.calls));
      // The run is recorded where the app shows it.
      const log = (await h.get("/api/settings/agent_log")).json.row?.payload;
      assert.ok(log, "agent_log written");
    } finally { await h.cleanup(); }
  });
});
