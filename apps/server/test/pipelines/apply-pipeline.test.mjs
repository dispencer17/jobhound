// The apply pipeline end to end, with everything dangerous faked: the model is
// a script written in the test, no browser or helper program is started, and
// the server's internal routes are a recorder (apply-helpers.mjs).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { createApplyPipeline, applyPipeline, buildMcpServers, serverPaths, BROWSER_SERVER, HITL_SERVER } from "../../src/pipelines/apply.mjs";
import { APPLY_SYSTEM } from "../../src/domain/prompts.mjs";
import { setup, asked, ended, lines, DOCS, JOB, PORT, b64, docx } from "./apply-helpers.mjs";

const FIT = { score: 8, verdict: "strong", summary: "Close match.", dealbreakers: [] };

// Stand-ins for inputs.mjs and tailor.mjs. `decision` is what the low-fit
// conversation ends with; `seen` records how the pipeline called them.
function fakeDeps({ decision = "proceed", parsed = true, newFacts = [], waitLimitMs } = {}) {
  const seen = { fillInputs: 0, loadContext: [], analyzeFit: 0, fitGate: 0 };
  return {
    seen,
    waitLimitMs,
    async fillInputs(task, ctx) { seen.fillInputs++; seen.ctx = ctx; return task.options; },
    async loadContext(task, ctx, opts) {
      seen.loadContext.push({ ctx, opts });
      return { job: task.options.job, resume: parsed ? { blocks: [] } : null, cv: null, facts: [], newFacts };
    },
    async analyzeFit() { seen.analyzeFit++; return { fit: FIT, comment: "Looks right for you." }; },
    async fitGate(task, ctx, tailoring, analysis) { seen.fitGate++; return { analysis, decision }; }
  };
}

const OPTIONS = (extra = {}) => ({
  docs: DOCS(),
  applicant: { name: "Jane Doe", email: "jane@example.com", phone: "555-0100", workAuth: "US citizen", sponsorship: "No" },
  // The pay band as the profile keeps it (made-up figures).
  profile: { target_total_comp_usd: { min: 61000, target: 72000, max: 88000 } },
  skillFacts: [{ topic: "Ignition SCADA", answer: "yes", detail: "6 years" }, { topic: "Clearance", answer: "no" }],
  ...extra
});

const REVIEW = { summary: "All filled.", fields: [{ label: "Email", value: "jane@example.com" }], documents: ["Jane Doe - Resume - Acme.docx"] };

const serverNamed = (args, name) => args.mcpServers.find(s => s.name === name);

describe("before anything is started", () => {
  test("a role with no link cannot be applied to", async () => {
    const env = setup();
    try {
      const task = env.start(createApplyPipeline(fakeDeps()), { job: { ...JOB, link: "" }, options: OPTIONS() });
      await ended(task);
      assert.equal(task.state, "failed");
      assert.equal(task.error, "This role has no posting link to apply through.");
      assert.equal(env.llm.calls.length, 0);
    } finally { env.close(); }
  });

  test("a link that is not a web address is refused", async () => {
    const env = setup();
    try {
      const task = env.start(createApplyPipeline(fakeDeps()), { job: { ...JOB, link: "file:///C:/Windows/win.ini" }, options: OPTIONS() });
      await ended(task);
      assert.equal(task.error, "The posting link isn't a web address.");
      assert.equal(env.llm.calls.length, 0);
    } finally { env.close(); }
  });

  test("no resume: the error says where to choose one, and no key was minted", async () => {
    const env = setup();
    try {
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS({ docs: { cover: DOCS().cover } }) });
      await ended(task);
      assert.equal(task.error, "No resume to upload — choose one in ⚙ Agent → Resume & CV.");
      assert.equal(env.llm.calls.length, 0);
      assert.deepEqual(env.internal.calls, []);
    } finally { env.close(); }
  });

  test("a server that cannot give its own address fails in a sentence, before any model call", async () => {
    const env = setup();
    try {
      env.ctx.internal = { ...env.internal, port: 0 };
      const deps = fakeDeps();
      const task = env.start(createApplyPipeline(deps), { options: OPTIONS() });
      await ended(task);
      assert.equal(task.state, "failed");
      assert.match(task.error, /Restart Job Hound/);
      assert.equal(deps.seen.analyzeFit, 0);
      assert.equal(env.llm.calls.length, 0);
    } finally { env.close(); }
  });

  test("the exported pipeline is the one the app registers", () => {
    assert.equal(typeof applyPipeline, "function");
    assert.equal(applyPipeline.length, 2, "called as (task, ctx)");
  });
});

describe("the fit check", () => {
  test("runs first, with the documents filled in, and does not need an editable resume", async () => {
    const env = setup();
    try {
      const deps = fakeDeps();
      const task = env.start(createApplyPipeline(deps), { options: OPTIONS() });
      await ended(task);
      assert.equal(deps.seen.fillInputs, 1);
      assert.equal(deps.seen.ctx, env.ctx);
      assert.equal(deps.seen.loadContext.length, 1);
      assert.equal(deps.seen.loadContext[0].ctx, env.ctx);
      assert.deepEqual(deps.seen.loadContext[0].opts, { requireDocx: false });
      assert.equal(deps.seen.analyzeFit, 1);
      assert.equal(deps.seen.fitGate, 1);
      assert.deepEqual(task.result.fit, FIT);
    } finally { env.close(); }
  });

  test("anything but \"proceed\" ends the task there: nothing is opened, no key is minted", async () => {
    for (const [decision, outcome] of [["tailor-only", "tailor-only"], ["skip", "skipped"], ["stop", "stopped"]]) {
      const env = setup();
      try {
        const fact = { topic: "Note on Acme Drinks", answer: "yes", detail: "I ran the sensory panel." };
        const task = env.start(createApplyPipeline(fakeDeps({ decision, newFacts: [fact] })), { options: OPTIONS() });
        await ended(task);
        assert.equal(task.state, "done");
        assert.deepEqual(task.result, { outcome, fit: FIT, comment: "Looks right for you.", newFacts: [fact] });
        assert.equal(env.llm.calls.length, 0);
        assert.deepEqual(env.internal.calls, []);
      } finally { env.close(); }
    }
  });

  test("already done by a tailoring run: it is not repeated", async () => {
    const env = setup();
    try {
      const deps = fakeDeps();
      const task = env.start(createApplyPipeline(deps), { options: OPTIONS({ fitChecked: true }) });
      await ended(task);
      assert.equal(deps.seen.loadContext.length, 0);
      assert.equal(deps.seen.analyzeFit, 0);
      assert.equal(task.result.fit, null);
      assert.deepEqual(task.result.newFacts, []);
      assert.equal(env.llm.calls.length, 1);
    } finally { env.close(); }
  });

  test("a resume that is not a Word file skips the check and says so", async () => {
    const env = setup();
    try {
      const deps = fakeDeps({ parsed: false });
      const task = env.start(createApplyPipeline(deps), { options: OPTIONS({ docs: { resume: { name: "Jane Doe - Resume.pdf", b64: b64("%PDF-1.7") } } }) });
      await ended(task);
      assert.equal(deps.seen.analyzeFit, 0);
      assert.ok(lines(task).includes("Your resume isn't a .docx, so the fit check relies on the tracker's score."));
      assert.equal(env.llm.calls.length, 1);
    } finally { env.close(); }
  });

  test("a Word resume that can't be opened: the check is skipped and the candidate is told to look at the file", async () => {
    const env = setup();
    try {
      const deps = fakeDeps({ parsed: false });
      const task = env.start(createApplyPipeline(deps), { options: OPTIONS({ docs: { resume: { name: "Jane Doe - Resume.docx", b64: b64("PK\x03\x04 damaged") } } }) });
      await ended(task);
      assert.equal(deps.seen.analyzeFit, 0);
      assert.ok(lines(task).includes("Your resume couldn't be opened as a Word document, so the fit check relies on the tracker's score. Make sure the file opens in Word before you approve the application."), lines(task).join("\n"));
    } finally { env.close(); }
  });
});

describe("with the real inputs and fit check (inputs.mjs, tailor.mjs), not stand-ins", () => {
  // The two parts apply leans on, run for real against the real documents
  // store and settings: only the model and the posting page are scripted.
  const POSTING = `<html><body><main><h1>Quality Engineer</h1><p>${"Acme Drinks is hiring a Quality Engineer to run shelf-life and seal tests on the bottling line. ".repeat(4)}</p></main></body></html>`;
  const ANALYSIS = {
    fit: { score: 8, verdict: "good", summary: "Plant quality background.", strengths: [], gaps: [], dealbreakers: [] },
    requirements: [], questions: [], keywords: [], comment: "A good match."
  };
  function realRig({ structured } = {}) {
    const env = setup();
    env.documents.put("Jane Doe - Resume.docx", docx(["Jane Doe", "Ten years of plant quality work."]));
    env.store.setSetting("applicant", { name: "Jane Doe", email: "jane@example.com" });
    env.store.setSetting("profile", { target_titles: ["Quality Engineer"] });
    const asked = [];
    env.llm.structured = async req => { asked.push(req); return structured ? structured(req) : { data: structuredClone(ANALYSIS), costUsd: 0.1 }; };
    env.ctx.fetch = async url => ({ ok: String(url) === JOB.link, status: String(url) === JOB.link ? 200 : 404, url: String(url), text: async () => POSTING, json: async () => ({}) });
    return { env, asked };
  }

  test("the resume comes from this computer, the fit is checked by the model, and the agent gets that resume", async () => {
    const { env, asked } = realRig();
    try {
      const task = env.start(createApplyPipeline(), { options: {} });
      await ended(task);
      assert.equal(task.state, "done", task.error);
      assert.equal(asked.length, 1);
      assert.equal(asked[0].stage, "tailor");
      assert.equal(asked[0].signal, task.signal);
      assert.match(asked[0].prompt, /Ten years of plant quality work\./);
      assert.equal(task.result.fit.score, 8);
      const a = env.llm.calls[0];
      assert.ok(a.prompt.includes(`- resume: ${path.resolve(task.dir, "Jane Doe - Resume.docx")}`), a.prompt);
      assert.match(a.prompt, /"name": "Jane Doe"/);
      // The preferences fillInputs added are not shown to whoever views the task.
      assert.equal("prefs" in task.toJSON().options, false);
    } finally { env.close(); }
  });

  test("cancelled while the fit check's model step is answering: nothing is started and no key is minted", async () => {
    let task = null;
    const { env } = realRig({
      // The candidate cancels while the model is still answering, and the
      // model answers anyway (a provider finishing within its grace period).
      structured: async () => { task.cancel(); return { data: structuredClone(ANALYSIS), costUsd: 0.1 }; }
    });
    try {
      task = env.start(createApplyPipeline(), { options: {} });
      await ended(task);
      assert.equal(task.state, "cancelled");
      assert.equal(env.llm.calls.length, 0);
      assert.deepEqual(env.internal.calls, []);
    } finally { env.close(); }
  });
});

describe("what the agent is started with", () => {
  test("the run: stage, prompt, folder, limits and no built-in tools", async () => {
    const env = setup();
    try {
      const model = { provider: "p1", model: "m1", effort: "high" };
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS({ model, coverLetterText: "Dear team,\nI build test rigs." }) });
      await ended(task);
      assert.equal(env.llm.calls.length, 1);
      const a = env.llm.calls[0];
      assert.equal(a.stage, "apply");
      assert.deepEqual(a.override, model);
      assert.equal(a.system, APPLY_SYSTEM);
      assert.equal(a.cwd, task.dir);
      assert.equal(a.signal, task.signal);
      assert.equal(a.maxTurns, 250);
      assert.deepEqual(a.allowBuiltinTools, []);
      assert.equal(a.permissionPolicy, "allow-mcp");
      assert.equal(typeof a.onEvent, "function");
      assert.deepEqual(a.mcpServers.map(s => s.name), ["browser", "job_hound"]);

      // The prompt, exactly.
      assert.match(a.prompt, /^POSTING: https:\/\/boards\.example\.com\/acme\/jobs\/1\nROLE: Quality Engineer — Acme Drinks \(Tulsa, OK\)\n\n/);
      const data = JSON.parse(/CANDIDATE DATA:\n([\s\S]*?)\n\nDOCUMENTS/.exec(a.prompt)[1]);
      assert.equal(data.name, "Jane Doe");
      assert.equal(data.work_authorization, "US citizen");
      assert.equal(data.needs_sponsorship, "No");
      assert.equal(data.willing_to_relocate, "(ask)");
      assert.equal(data.salary, "(ask)");
      assert.equal(data.voluntary_self_identification, "decline to answer where offered");
      const resumePath = path.resolve(task.dir, "Jane Doe - Resume - Acme.docx");
      const coverPath = path.resolve(task.dir, "Jane Doe - Cover letter - Acme.docx");
      assert.ok(a.prompt.includes(`DOCUMENTS (absolute paths — upload exactly these):\n- resume: ${resumePath}\n- cover: ${coverPath}`));
      assert.ok(a.prompt.includes("COVER LETTER TEXT (for a paste-in box, if the form has one):\nDear team,\nI build test rigs."));
      assert.ok(a.prompt.includes("RESUME TEXT (for screening questions):\n"));
      assert.ok(a.prompt.includes("Ten years of plant quality work."));
      assert.ok(a.prompt.includes("CONFIRMED FACTS (the candidate's own answers):\nF1 [yes] Ignition SCADA — 6 years\nF2 [no] Clearance"));
      assert.ok(a.prompt.includes("REVIEW MODE: ON"));
      assert.match(a.prompt, /Start by opening the posting URL\.$/);
      // The tool servers are named the way the instructions name them.
      assert.ok(a.prompt.includes('"browser"') && a.prompt.includes('"job_hound"'));

      assert.ok(lines(task).includes("Opening the posting in Chrome…"));
      assert.equal(task.outputFolder, "2026-12-08_acme-drinks_quality-engineer");
      assert.ok(fs.statSync(env.paths.browserProfile).isDirectory());
    } finally { env.close(); }
  });

  test("the server's clock is read in whatever form it was given", async () => {
    const at = Date.parse("2025-03-04T12:00:00.000Z");
    for (const now of [new Date(at), at, () => at]) {
      const env = setup();
      try {
        env.ctx.now = now;
        const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS() });
        await ended(task);
        assert.equal(task.state, "done", task.error);
        assert.equal(task.result.at, "2025-03-04T12:00:00.000Z", typeof now);
        assert.ok(task.outputFolder.startsWith("2025-03-0"), task.outputFolder);
      } finally { env.close(); }
    }
  });

  test("the folder the app names is used only when it is one plain folder (the tailoring rule)", async () => {
    const day = "2026-12-08_acme-drinks_quality-engineer";
    for (const [folder, want] of [["2026-12-01_acme_test", "2026-12-01_acme_test"], ["../outside", day], ["a/b", day], ["CON", day], ["ends-with-dot.", day], [42, day]]) {
      const env = setup();
      try {
        env.llm.script = async agent => {
          fs.writeFileSync(path.join(agent.args.cwd, "confirmation.png"), "CONFIRMED");
          await agent.tool("finish", { outcome: "submitted", summary: "Sent." });
          return {};
        };
        const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS({ folder, reviewApp: false }) });
        await ended(task);
        assert.equal(task.outputFolder, want, JSON.stringify(folder));
        // So the confirmation and the record are filed with the documents.
        const shot = task.files.find(f => f.name === "confirmation.png");
        assert.equal(shot.docPath, `tailored/${want}/confirmation.png`, JSON.stringify(folder));
        assert.ok(!lines(task).some(l => /couldn't copy/.test(l)), lines(task).join("\n"));
      } finally { env.close(); }
    }
  });

  test("salary policy and extra answers reach the candidate data", async () => {
    const env = setup();
    try {
      const options = OPTIONS();
      options.applicant = { ...options.applicant, salaryAnswer: "target", extra: [{ q: "Notice period?", a: "Two weeks" }, { q: "", a: "x" }, null] };
      const task = env.start(createApplyPipeline(fakeDeps()), { options });
      await ended(task);
      const prompt = env.llm.calls[0].prompt;
      const data = JSON.parse(/CANDIDATE DATA:\n([\s\S]*?)\n\nDOCUMENTS/.exec(prompt)[1]);
      assert.deepEqual(data.salary, { policy: "target", target_usd: 72000 });
      assert.deepEqual(data.other_standard_answers, [{ q: "Notice period?", a: "Two weeks" }]);
      // Only the target: the floor and the ceiling are the user's own, and a
      // form that asks for "expected salary" must not be answered with the floor.
      assert.doesNotMatch(prompt, /target_total_comp_usd|61000|88000|61,000|88,000/);
    } finally { env.close(); }
  });

  // A profile with no target figure cannot answer with it: the salary
  // question is asked instead. A plain number is taken as the target.
  for (const [band, want] of [[{ min: 61000, target: 0, max: 88000 }, "(ask)"], [undefined, "(ask)"], [72000, { policy: "target", target_usd: 72000 }]]) {
    test(`the "target" policy with ${JSON.stringify(band)} as the pay band sends ${JSON.stringify(want)}`, async () => {
      const env = setup();
      try {
        const options = OPTIONS({ profile: { target_total_comp_usd: band } });
        options.applicant = { ...options.applicant, salaryAnswer: "target" };
        const task = env.start(createApplyPipeline(fakeDeps()), { options });
        await ended(task);
        const prompt = env.llm.calls[0].prompt;
        const data = JSON.parse(/CANDIDATE DATA:\n([\s\S]*?)\n\nDOCUMENTS/.exec(prompt)[1]);
        assert.deepEqual(data.salary, want);
        assert.doesNotMatch(prompt, /61000|88000/);
      } finally { env.close(); }
    });
  }

  test("the apply instructions say how each salary policy is answered", () => {
    for (const said of [/"\(ask\)"/, /"target"[^\n]*target_usd/, /"posted"[^\n]*posting/, /"decline"[^\n]*blank/]) {
      assert.match(APPLY_SYSTEM, said);
    }
  });

  // The pay target goes to the AI program only when the user chose to answer
  // salary questions with it: with any other policy it has no use there.
  for (const policy of ["posted", "decline", "something else"]) {
    test(`with the salary policy "${policy}" the pay target is not in the candidate data`, async () => {
      const env = setup();
      try {
        const options = OPTIONS();
        options.applicant = { ...options.applicant, salaryAnswer: policy };
        const task = env.start(createApplyPipeline(fakeDeps()), { options });
        await ended(task);
        const prompt = env.llm.calls[0].prompt;
        const data = JSON.parse(/CANDIDATE DATA:\n([\s\S]*?)\n\nDOCUMENTS/.exec(prompt)[1]);
        assert.deepEqual(data.salary, { policy });
        assert.doesNotMatch(prompt, /target_total_comp_usd|61000|72000|88000/);
      } finally { env.close(); }
    });
  }

  test("the chosen documents are the only files in the task folder, under clean names", async () => {
    const env = setup();
    try {
      const docs = { resume: { name: 'Jane: "Resume"/v2?.docx', b64: b64("resume bytes") }, cover: { b64: b64("cover bytes") }, cv: { name: "empty.docx" } };
      let listed = null;
      env.llm.script = agent => { listed = fs.readdirSync(agent.args.cwd).sort(); return { text: "" }; };
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS({ docs }) });
      await ended(task);
      assert.equal(task.state, "done", task.error);
      assert.deepEqual(listed, ["Jane- -Resume-v2-.docx", "cover.docx"]);
      assert.equal(fs.readFileSync(path.join(task.dir, "cover.docx"), "utf8"), "cover bytes");
      assert.deepEqual(task.result.documents, ["Jane- -Resume-v2-.docx", "cover.docx"]);
      assert.ok(!env.llm.calls[0].prompt.includes("RESUME TEXT"), "a resume that is not a Word file is left to the upload");
    } finally { env.close(); }
  });

  test("two documents with one name: both are kept, under different names, and the resume is the resume", async () => {
    const env = setup();
    try {
      // "Jane Doe.docx" and "jane doe.docx" are one file on Windows.
      const docs = { resume: { name: "Jane Doe.docx", b64: b64("RESUME") }, cv: { name: "jane doe.docx", b64: b64("CV") } };
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS({ docs }) });
      await ended(task);
      assert.equal(task.state, "done", task.error);
      const allowed = JSON.parse(serverNamed(env.llm.calls[0], "browser").env.BROWSER_GATE_ALLOWED_DOCS);
      assert.equal(allowed.length, 2);
      assert.equal(new Set(allowed.map(p => p.toLowerCase())).size, 2, "two documents, two files");
      assert.equal(fs.readFileSync(allowed[0], "utf8"), "RESUME");
      assert.equal(fs.readFileSync(allowed[1], "utf8"), "CV");
      assert.equal(path.basename(allowed[0]), "Jane Doe.docx", "the first keeps its name");
      assert.deepEqual(task.result.documents, allowed.map(p => path.basename(p)));
    } finally { env.close(); }
  });

  test("a document with no bytes is never uploaded", async () => {
    for (const resume of [{ name: "Resume.docx", b64: "!!!" }, { name: "Resume.docx", b64: 42 }, { name: "Resume.docx", b64: { x: 1 } }]) {
      const env = setup();
      try {
        const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS({ docs: { resume, cover: DOCS().cover } }) });
        await ended(task);
        assert.equal(task.state, "failed", JSON.stringify(resume));
        assert.equal(task.error, "No resume to upload — choose one in ⚙ Agent → Resume & CV.");
        assert.equal(env.llm.calls.length, 0);
        assert.ok(!fs.existsSync(path.join(task.dir, "Resume.docx")));
      } finally { env.close(); }
    }
  });

  test("the two tool servers: what each is given, with no key on a command line and no approval file", async () => {
    const env = setup();
    try {
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS() });
      await ended(task);
      const a = env.llm.calls[0];
      const token = env.internal.calls.find(c => c[0] === "tokenFor") && a.mcpServers[1].env.JOB_HOUND_TASK_TOKEN;
      assert.match(token, /^tok-/);
      const paths = serverPaths();

      const browser = serverNamed(a, "browser");
      assert.equal(browser.command, process.execPath);
      assert.deepEqual(browser.args, [paths.browserGate]);
      assert.deepEqual(Object.keys(browser.env).sort(), [
        "BROWSER_GATE_ALLOWED_DOCS", "BROWSER_GATE_APPROVAL_URL", "BROWSER_GATE_PLAYWRIGHT_ARGS",
        "BROWSER_GATE_PREAPPROVED", "BROWSER_GATE_TASK_DIR", "BROWSER_GATE_TOKEN"
      ]);
      assert.equal(browser.env.BROWSER_GATE_TASK_DIR, task.dir);
      assert.deepEqual(JSON.parse(browser.env.BROWSER_GATE_ALLOWED_DOCS), [
        path.resolve(task.dir, "Jane Doe - Resume - Acme.docx"), path.resolve(task.dir, "Jane Doe - Cover letter - Acme.docx")
      ]);
      assert.deepEqual(JSON.parse(browser.env.BROWSER_GATE_PLAYWRIGHT_ARGS), [
        "--browser", "chrome", "--user-data-dir", env.paths.browserProfile,
        "--output-dir", path.join(task.dir, ".browser-output"), "--no-webmcp", "--viewport-size", "1280x900"
      ]);
      assert.equal(browser.env.BROWSER_GATE_APPROVAL_URL, `http://127.0.0.1:${PORT}/internal/tasks/${task.id}/approved`);
      assert.equal(browser.env.BROWSER_GATE_TOKEN, token);
      assert.notEqual(browser.env.BROWSER_GATE_PREAPPROVED, "1", "review is on: the gate must ask");

      const hitl = serverNamed(a, "job_hound");
      assert.equal(hitl.command, process.execPath);
      assert.deepEqual(hitl.args, [paths.hitl]);
      assert.deepEqual(hitl.env, { JOB_HOUND_INTERNAL_URL: `http://127.0.0.1:${PORT}`, JOB_HOUND_TASK_ID: task.id, JOB_HOUND_TASK_TOKEN: token });

      // The key travels in the environment only: a command line shows up in
      // every process list.
      for (const s of a.mcpServers) {
        assert.ok(!s.args.join(" ").includes(token), `${s.name}: the key is on the command line`);
        assert.ok(!s.command.includes(token));
      }
      assert.ok(!a.prompt.includes(token), "the model never sees the key");
      assert.ok(!a.system.includes(token));
      // Approval is asked from the server, never read from a file the agent
      // or a web page could write.
      const everything = JSON.stringify(a.mcpServers);
      assert.ok(!/APPROVAL_FILE|APPROVAL_NONCE|BROWSER_GATE_TASK_ID/.test(everything));
      assert.deepEqual(fs.readdirSync(task.dir).filter(n => /approv/i.test(n)), []);
    } finally { env.close(); }
  });

  test("both programs it would start are on disk", () => {
    const paths = serverPaths();
    assert.ok(path.isAbsolute(paths.browserGate) && fs.existsSync(paths.browserGate), paths.browserGate);
    assert.match(paths.browserGate.replace(/\\/g, "/"), /packages\/browser-gate-mcp\/src\/server\.mjs$/);
    assert.ok(path.isAbsolute(paths.hitl) && fs.existsSync(paths.hitl), paths.hitl);
    assert.match(paths.hitl.replace(/\\/g, "/"), /apps\/server\/src\/mcp\/hitl-server\.mjs$/);
    assert.equal(BROWSER_SERVER, "browser");
    assert.equal(HITL_SERVER, "job_hound");
  });

  test("review switched off: the gate starts open, but the proxy still asks this server every time", async () => {
    // Never "pre-approved" in the helper's own environment: then nothing could
    // close the gate again. The server's flag starts at yes instead, and the
    // proxy asks the approval route as it does with review on.
    const env = setup();
    try {
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS({ reviewApp: false }) });
      await ended(task);
      const a = env.llm.calls[0];
      const browser = serverNamed(a, "browser").env;
      assert.equal(browser.BROWSER_GATE_PREAPPROVED, "0");
      assert.equal(browser.BROWSER_GATE_APPROVAL_URL, `http://127.0.0.1:${PORT}/internal/tasks/${task.id}/approved`);
      assert.equal(browser.BROWSER_GATE_TOKEN, serverNamed(a, "job_hound").env.JOB_HOUND_TASK_TOKEN);
      assert.ok(a.prompt.includes("REVIEW MODE: OFF"));
      assert.deepEqual(env.internal.approvals(task.id), [true]);
    } finally { env.close(); }
  });

  test("review switched off: a cancel still closes the gate at once", async () => {
    const env = setup();
    try {
      const started = Promise.withResolvers();
      env.llm.script = agent => new Promise(resolve => {
        // A runtime slow to stop: the gate must not wait for it.
        agent.args.signal.addEventListener("abort", () => setTimeout(() => resolve({}), 40), { once: true });
        started.resolve();
      });
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS({ reviewApp: false }) });
      await started.promise;
      assert.equal(env.internal.isApproved(task.id), true, "review off: the agent may submit");
      task.cancel();
      assert.equal(env.internal.isApproved(task.id), false, "the gate must close the moment the candidate cancels");
      await ended(task);
      assert.equal(task.state, "cancelled");
    } finally { env.close(); }
  });

  test("review on: the gate starts locked", async () => {
    const env = setup();
    try {
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS() });
      await ended(task);
      assert.deepEqual(env.internal.approvals(task.id), [false]);
      assert.deepEqual(env.internal.names(), ["tokenFor", "registerTool", "setApproved", "release"]);
    } finally { env.close(); }
  });

  test("the browser is Chrome unless the task, the preferences or the settings say Edge", async () => {
    const browserOf = a => { const args = JSON.parse(serverNamed(a, "browser").env.BROWSER_GATE_PLAYWRIGHT_ARGS); return args[args.indexOf("--browser") + 1]; };
    const cases = [
      [{ browser: "msedge" }, null, "msedge"],
      [{ prefs: { browser: "edge" } }, null, "msedge"],
      [{}, { browser: "msedge" }, "msedge"],
      [{ browser: "chrome", prefs: { browser: "msedge" } }, { browser: "msedge" }, "chrome"],
      [{ browser: "firefox; rm -rf" }, null, "chrome"]
    ];
    for (const [extra, setting, want] of cases) {
      const env = setup();
      try {
        if (setting) env.store.setSetting("apply_prefs", setting);
        const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS(extra) });
        await ended(task);
        assert.equal(browserOf(env.llm.calls[0]), want, JSON.stringify([extra, setting]));
        if (want === "msedge") assert.ok(lines(task).includes("Opening the posting in Edge…"));
      } finally { env.close(); }
    }
  });

  test("the helpers use the listener's own address when the app gives one (an IPv6-only host, say)", async () => {
    const env = setup();
    try {
      env.internal.url = `http://[::1]:${PORT}`;
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS() });
      await ended(task);
      assert.equal(task.state, "done", task.error);
      const a = env.llm.calls[0];
      assert.equal(serverNamed(a, "browser").env.BROWSER_GATE_APPROVAL_URL, `http://[::1]:${PORT}/internal/tasks/${task.id}/approved`);
      assert.equal(serverNamed(a, "job_hound").env.JOB_HOUND_INTERNAL_URL, `http://[::1]:${PORT}`);
    } finally { env.close(); }
  });

  test("buildMcpServers: the app's address is used when it is this computer, else 127.0.0.1 and the port", () => {
    const base = { task: { id: "apply-1", dir: "C:/t" }, docs: [], paths: { browserProfile: "C:/p" }, token: "k", reviewOn: true, browser: "chrome", servers: { browserGate: "g.mjs", hitl: "h.mjs" } };
    const urls = internal => {
      const [browser, hitl] = buildMcpServers({ ...base, internal });
      return [browser.env.BROWSER_GATE_APPROVAL_URL, hitl.env.JOB_HOUND_INTERNAL_URL];
    };
    // Given, and on this computer: used as given (the origin only).
    assert.deepEqual(urls({ port: 8787, url: "http://[::1]:8787" }), ["http://[::1]:8787/internal/tasks/apply-1/approved", "http://[::1]:8787"]);
    assert.deepEqual(urls({ port: 8787, baseUrl: "http://localhost:8787/" }), ["http://localhost:8787/internal/tasks/apply-1/approved", "http://localhost:8787"]);
    assert.deepEqual(urls({ port: 0, url: "http://127.0.0.1:9001" }), ["http://127.0.0.1:9001/internal/tasks/apply-1/approved", "http://127.0.0.1:9001"]);
    // Anything the helpers would refuse, or that would send the task's key
    // off this computer, is not used: the port is.
    for (const url of ["http://192.168.1.5:8787", "https://127.0.0.1:8787", "http://user:pw@127.0.0.1:8787", "http://my-pc.ts.net:8787", "not a url", 42, ""]) {
      assert.deepEqual(urls({ port: 8787, url }), ["http://127.0.0.1:8787/internal/tasks/apply-1/approved", "http://127.0.0.1:8787"], String(url));
    }
    assert.throws(() => buildMcpServers({ ...base, internal: { port: 0, url: "http://10.0.0.2:8787" } }), /Restart Job Hound/);
  });

  test("buildMcpServers refuses a port that is not a port", () => {
    const base = { task: { id: "apply-1", dir: "C:/t" }, docs: [], paths: { browserProfile: "C:/p" }, token: "k", reviewOn: true, browser: "chrome" };
    for (const port of [0, -1, 1.5, "8787; x", 70000, undefined]) {
      assert.throws(() => buildMcpServers({ ...base, internal: { port } }), /Restart Job Hound/, String(port));
    }
  });
});

describe("a whole application", () => {
  test("review, approval, submit: the result, the record and the screenshots", async () => {
    const env = setup();
    try {
      let approvedWhenToldSo = null;
      env.llm.script = async agent => {
        agent.say("I'll open the posting and fill in the form.\nFirst the contact details.");
        agent.event({ type: "tool_call", name: "browser_navigate" });
        fs.writeFileSync(path.join(agent.args.cwd, "review.png"), "REVIEW");
        const verdict = await agent.tool("request_review", REVIEW);
        approvedWhenToldSo = env.internal.isApproved(task.id);
        assert.match(verdict, /^APPROVED\./);
        fs.writeFileSync(path.join(agent.args.cwd, "confirmation.png"), "CONFIRMED");
        assert.equal(await agent.tool("finish", { outcome: "submitted", summary: "Application sent.", confirmation: "Thanks — ref 4471" }), "Recorded. You're done — end your turn now.");
        agent.say("Done.");
        return { text: "Done.", costUsd: 0.42 };
      };
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS() });
      const waiting = await asked(task, "review-application");
      assert.equal(waiting.screenshot, "review.png");
      assert.equal(env.internal.isApproved(task.id), false);
      task.provide({ type: "review-application", decision: "approve" });
      await ended(task);

      assert.equal(task.state, "done", task.error);
      assert.equal(approvedWhenToldSo, true);
      assert.deepEqual(task.result, {
        outcome: "submitted", summary: "Application sent.", confirmation: "Thanks — ref 4471",
        fit: FIT, newFacts: [], reviewed: true, fields: REVIEW.fields,
        documents: ["Jane Doe - Resume - Acme.docx", "Jane Doe - Cover letter - Acme.docx"],
        url: JOB.link, at: "2026-12-08T10:00:00.000Z"
      });
      assert.equal(task.costUsd, 0.42);

      const byName = Object.fromEntries(task.files.map(f => [f.name, f]));
      assert.deepEqual(Object.keys(byName).sort(), ["Application record.md", "confirmation.png", "review.png"]);
      assert.equal(byName["Application record.md"].kind, "record");
      assert.equal(byName["confirmation.png"].docPath, "tailored/2026-12-08_acme-drinks_quality-engineer/confirmation.png");
      assert.equal(byName["review.png"].docPath, undefined);
      assert.equal(byName["Application record.md"].docPath, "tailored/2026-12-08_acme-drinks_quality-engineer/Application record.md");

      const record = fs.readFileSync(path.join(task.dir, "Application record.md"), "utf8");
      assert.match(record, /^# Application — Quality Engineer at Acme Drinks\n- Date: .*2026.*\n- Posting: https:\/\/boards\.example\.com\/acme\/jobs\/1\n- Outcome: submitted\n- Summary: Application sent\.\n- Confirmation: Thanks — ref 4471\n- Documents: Jane Doe - Resume - Acme\.docx, Jane Doe - Cover letter - Acme\.docx\n## Fields as submitted for review\n\n- \*\*Email:\*\* jane@example\.com$/);

      assert.ok(lines(task).includes("I'll open the posting and fill in the form."));
      assert.ok(!lines(task).includes("First the contact details."), "only the first line of what the agent says is logged");
      assert.equal(env.internal.names().at(-1), "release");
    } finally { env.close(); }
  });

  test("\"submitted\" with review on but never approved: the claim is kept, marked, and the candidate is told to check", async () => {
    // The gate should have made this impossible (a site that sends on its
    // own, an agent that is wrong about what happened). The agent's word is
    // kept, but not as a plain success.
    const env = setup();
    try {
      env.llm.script = async agent => {
        await agent.tool("finish", { outcome: "submitted", summary: "Sent.", confirmation: "ref 5" });
        return {};
      };
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS() });
      await ended(task);
      assert.equal(task.state, "done", task.error);
      assert.equal(task.result.outcome, "submitted");
      assert.equal(task.result.confirmation, "ref 5");
      assert.equal(task.result.notApprovedInJobHound, true);
      assert.ok(lines(task).includes("The assistant says it submitted this application, but you never approved it in Job Hound. Check the employer's site to see what was sent."), lines(task).join("\n"));
      const record = fs.readFileSync(path.join(task.dir, "Application record.md"), "utf8");
      assert.match(record, /- Note: you never approved this in Job Hound\. Check the employer's site to see what was sent\./);
    } finally { env.close(); }
  });

  test("\"submitted\" after an approval, or with review switched off, is not marked", async () => {
    for (const reviewApp of [true, false]) {
      const env = setup();
      try {
        env.llm.script = async agent => {
          if (reviewApp) assert.match(await agent.tool("request_review", REVIEW), /^APPROVED\./);
          await agent.tool("finish", { outcome: "submitted", summary: "Sent." });
          return {};
        };
        const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS({ reviewApp }) });
        if (reviewApp) { await asked(task, "review-application"); task.provide({ decision: "approve" }); }
        await ended(task);
        assert.equal(task.result.outcome, "submitted");
        assert.equal("notApprovedInJobHound" in task.result, false, String(reviewApp));
        assert.ok(!lines(task).some(l => /never approved/.test(l)));
      } finally { env.close(); }
    }
  });

  test("the agent stops without calling finish: the outcome is \"incomplete\" with its last words", async () => {
    const env = setup();
    try {
      env.llm.script = async agent => { agent.say("The form needs a login I can't do. " + "x".repeat(600)); return { text: "" }; };
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS() });
      await ended(task);
      assert.equal(task.state, "done");
      assert.equal(task.result.outcome, "incomplete");
      assert.equal(task.result.summary.length, 500);
      assert.match(task.result.summary, /^The form needs a login I can't do\. x+$/);
      assert.equal(task.result.reviewed, false);
      assert.deepEqual(task.result.fields, []);
      const record = fs.readFileSync(path.join(task.dir, "Application record.md"), "utf8");
      assert.ok(!record.includes("Fields as submitted"));
      assert.ok(!record.includes("Confirmation:"));
    } finally { env.close(); }
  });

  test("an agent that says nothing and reports nothing gets the standard sentence", async () => {
    const env = setup();
    try {
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS() });
      await ended(task);
      assert.deepEqual([task.result.outcome, task.result.summary], ["incomplete", "The agent stopped without reporting an outcome."]);
    } finally { env.close(); }
  });

  test("what the agent says in pieces is logged as whole lines, 200 characters at most", async () => {
    const env = setup();
    try {
      env.llm.script = async agent => {
        for (const piece of ["Open", "ing the ", "posting", " now.\nThen ", "the form."]) agent.say(piece);
        agent.event({ type: "tool_call", name: "browser_navigate" });
        agent.say("y".repeat(450));
        agent.event({ type: "tool_call", name: "browser_snapshot" });
        agent.say("   \n  ");
        agent.event({ type: "thought", text: "thinking" });
        for (const piece of ["Last ", "words."]) agent.say(piece);
        return {};
      };
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS() });
      await ended(task);
      const said = lines(task).filter(l => l === "Open" || l.startsWith("Opening the posting now") || /^y+$/.test(l) || l.startsWith("Last") || l.startsWith("Then"));
      assert.deepEqual(said, ["Opening the posting now.", "y".repeat(200), "Last words."]);
      assert.equal(task.result.summary, "Last words.");
    } finally { env.close(); }
  });

  test("the key and the tool handler are given up when the run succeeds", async () => {
    const env = setup();
    try {
      env.llm.script = async agent => { await agent.tool("finish", { outcome: "failed", summary: "The site is down." }); return {}; };
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS() });
      await ended(task);
      assert.equal(task.result.outcome, "failed");
      assert.deepEqual(env.internal.calls.filter(c => c[0] === "release"), [["release", task.id]]);
      assert.throws(() => env.internal.call(task.id, "finish", {}), /no tool handler/);
    } finally { env.close(); }
  });

  test("the model fails before any outcome: the task fails with its sentence and the key is given up", async () => {
    const env = setup();
    try {
      const boom = Object.assign(new Error("Your plan's usage limit was reached. Try again after 3 pm."), { name: "RuntimeError", kind: "rate_limit" });
      env.llm.script = async () => { throw boom; };
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS() });
      await ended(task);
      assert.equal(task.state, "failed");
      assert.equal(task.error, "Your plan's usage limit was reached. Try again after 3 pm.");
      assert.deepEqual(env.internal.calls.filter(c => c[0] === "release"), [["release", task.id]]);
      assert.ok(!env.internal.approvals(task.id).includes(true));
    } finally { env.close(); }
  });

  test("the model fails AFTER the agent reported the outcome: the outcome stands", async () => {
    const env = setup();
    try {
      env.llm.script = async agent => {
        fs.writeFileSync(path.join(agent.args.cwd, "confirmation.png"), "CONFIRMED");
        await agent.tool("finish", { outcome: "submitted", summary: "Sent.", confirmation: "ref 9" });
        throw new Error("The connection to the assistant was lost.");
      };
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS({ reviewApp: false }) });
      await ended(task);
      assert.equal(task.state, "done", task.error);
      assert.equal(task.result.outcome, "submitted");
      assert.ok(task.files.some(f => f.name === "confirmation.png"));
      assert.ok(lines(task).some(l => l.includes("The connection to the assistant was lost.")));
      assert.equal(env.internal.names().at(-1), "release");
    } finally { env.close(); }
  });

  test("a sent application is reported even when its screenshot or its record cannot be written", async () => {
    const env = setup();
    try {
      env.llm.script = async agent => {
        // Neither can be written as a file: something else holds the name.
        fs.mkdirSync(path.join(agent.args.cwd, "confirmation.png"));
        fs.mkdirSync(path.join(agent.args.cwd, "Application record.md"));
        assert.equal(await agent.tool("finish", { outcome: "submitted", summary: "Sent.", confirmation: "ref 7" }), "Recorded. You're done — end your turn now.");
        return {};
      };
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS({ reviewApp: false }) });
      await ended(task);
      assert.equal(task.state, "done", task.error);
      assert.equal(task.result.outcome, "submitted");
      assert.equal(task.result.confirmation, "ref 7");
      assert.ok(!task.files.some(f => f.name === "confirmation.png"));
      assert.ok(lines(task).some(l => /record/i.test(l) && /could not be saved/i.test(l)));
    } finally { env.close(); }
  });

  test("cancelled while the candidate is looking at the review: cancelled, nothing approved, key given up", async () => {
    const env = setup();
    try {
      env.llm.script = agent => new Promise((resolve, reject) => {
        // What a real runtime does on cancel: the run rejects when the signal fires.
        agent.args.signal.addEventListener("abort", () => reject(Object.assign(new Error("cancelled"), { kind: "cancelled" })), { once: true });
        agent.tool("request_review", REVIEW);
      });
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS() });
      await asked(task, "review-application");
      task.cancel();
      await ended(task);
      assert.equal(task.state, "cancelled");
      assert.equal(task.result, null);
      assert.ok(!env.internal.approvals(task.id).includes(true));
      assert.deepEqual(env.internal.calls.filter(c => c[0] === "release"), [["release", task.id]]);
      assert.ok(!task.files.some(f => f.name === "Application record.md"));
    } finally { env.close(); }
  });

  test("a runtime that reports the cancel as an ordinary return still ends cancelled", async () => {
    const env = setup();
    try {
      const started = Promise.withResolvers();
      env.llm.script = agent => new Promise(resolve => {
        agent.args.signal.addEventListener("abort", () => resolve({ text: "stopped" }), { once: true });
        started.resolve();
      });
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS() });
      await started.promise;
      task.cancel();
      await ended(task);
      assert.equal(task.state, "cancelled");
      assert.equal(env.internal.names().at(-1), "release");
    } finally { env.close(); }
  });

  test("cancelled just after the agent submitted: the application is reported, not hidden", async () => {
    const env = setup();
    try {
      const reported = Promise.withResolvers();
      env.llm.script = async agent => {
        await agent.tool("finish", { outcome: "submitted", summary: "Sent.", confirmation: "ref 12" });
        reported.resolve();
        await new Promise((resolve, reject) => agent.args.signal.addEventListener("abort", () => reject(Object.assign(new Error("cancelled"), { kind: "cancelled" })), { once: true }));
      };
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS({ reviewApp: false }) });
      await reported.promise;
      task.cancel();
      await ended(task);
      assert.equal(task.state, "done");
      assert.equal(task.result.outcome, "submitted");
      assert.equal(task.result.confirmation, "ref 12");
    } finally { env.close(); }
  });

  test("a hand-off: the task waits for the candidate, then records who submitted", async () => {
    const env = setup();
    try {
      env.llm.script = async agent => {
        const verdict = await agent.tool("request_review", REVIEW);
        assert.match(verdict, /^MANUAL\./);
        await agent.tool("finish", { outcome: "handed-off", summary: "Ready for you." });
        return {};
      };
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS() });
      await asked(task, "review-application");
      task.provide({ decision: "manual" });
      await asked(task, "handoff");
      task.provide({ submitted: true });
      await ended(task);
      assert.equal(task.result.outcome, "submitted-by-you");
      assert.equal(task.result.userSubmitted, true);
      assert.equal(task.result.reviewed, true);
      assert.ok(!env.internal.approvals(task.id).includes(true), "handing off never opens the gate");
    } finally { env.close(); }
  });

  test("the wait limit can be set for one task and for the whole server", async () => {
    for (const where of ["options", "ctx", "deps"]) {
      const env = setup();
      try {
        let answer = null;
        env.llm.script = async agent => { answer = await agent.tool("ask_user", { question: "Start date?" }); return {}; };
        if (where === "ctx") env.ctx.applyWaitLimitMs = 20;
        const task = env.start(createApplyPipeline(fakeDeps({ waitLimitMs: where === "deps" ? 20 : undefined })), { options: OPTIONS(where === "options" ? { waitLimitMs: 20 } : {}) });
        await ended(task);
        assert.match(answer, /^The candidate didn't answer\./, where);
      } finally { env.close(); }
    }
  });

  test("cancel closes the gate at once, even while the agent's runtime is still stopping", async () => {
    const env = setup();
    try {
      const reviewed = Promise.withResolvers();
      let late = null;
      env.llm.script = async agent => {
        assert.match(await agent.tool("request_review", REVIEW), /^APPROVED\./);
        reviewed.resolve();
        // A runtime that takes its time to stop after the abort.
        await new Promise(resolve => agent.args.signal.addEventListener("abort", () => setTimeout(resolve, 60), { once: true }));
        return {};
      };
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS() });
      await asked(task, "review-application");
      task.provide({ decision: "approve" });
      await reviewed.promise;
      assert.equal(env.internal.isApproved(task.id), true);

      task.cancel();
      assert.equal(env.internal.isApproved(task.id), false, "the gate must close the moment the candidate cancels");
      // A tool call in that window is told so, and asks the candidate nothing.
      late = await env.internal.call(task.id, "ask_user", { question: "Start date?" });
      assert.match(late, /cancelled/i);
      assert.equal(task.waiting, null);

      await ended(task);
      assert.equal(task.state, "cancelled");
      assert.equal(env.internal.isApproved(task.id), false);
      assert.deepEqual(env.internal.calls.filter(c => c[0] === "release"), [["release", task.id]]);
    } finally { env.close(); }
  });

  test("cancelled before the agent starts: nothing is started and no key is minted", async () => {
    const env = setup();
    try {
      const deps = fakeDeps();
      let task = null;
      // The candidate cancels while the fit check is running, and the check
      // itself does not notice.
      deps.analyzeFit = async () => { task.cancel(); return { fit: FIT, comment: "ok" }; };
      task = env.start(createApplyPipeline(deps), { options: OPTIONS() });
      await ended(task);
      assert.equal(task.state, "cancelled");
      assert.equal(env.llm.calls.length, 0);
      assert.deepEqual(env.internal.calls, []);
    } finally { env.close(); }
  });

  test("the task's key is kept nowhere the agent, the app or the disk would show it", async () => {
    const env = setup();
    try {
      env.llm.script = async agent => {
        agent.say("Filling the form.");
        fs.writeFileSync(path.join(agent.args.cwd, "review.png"), "REVIEW");
        await agent.tool("request_review", REVIEW);
        await agent.tool("finish", { outcome: "submitted", summary: "Sent." });
        return { text: "Done." };
      };
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS() });
      await asked(task, "review-application");
      task.provide({ decision: "approve" });
      await ended(task);
      assert.equal(task.state, "done", task.error);
      const token = env.llm.calls[0].mcpServers[1].env.JOB_HOUND_TASK_TOKEN;
      assert.ok(token.length > 20);
      env.engine.flush();
      const kept = [
        JSON.stringify(task.toJSON()), JSON.stringify(task.toJSON(false)), JSON.stringify(env.store.loadTasks()),
        ...env.logged, ...fs.readdirSync(task.dir).filter(n => fs.statSync(path.join(task.dir, n)).isFile()).map(n => fs.readFileSync(path.join(task.dir, n), "latin1"))
      ];
      for (const text of kept) assert.ok(!text.includes(token), "the key leaked");
    } finally { env.close(); }
  });

  test("the tool handler the server is given answers by name and never throws", async () => {
    const env = setup();
    try {
      let texts = [];
      env.llm.script = async agent => {
        texts.push(await agent.tool("nope", {}));
        texts.push(await agent.tool("finish", { outcome: "not-a-thing", summary: "" }));
        texts.push(await agent.tool("finish", { outcome: "cancelled", summary: "Stopped." }));
        return {};
      };
      const task = env.start(createApplyPipeline(fakeDeps()), { options: OPTIONS() });
      await ended(task);
      assert.equal(texts.length, 3);
      assert.ok(texts.every(t => typeof t === "string" && t));
      assert.equal(task.result.outcome, "cancelled");
    } finally { env.close(); }
  });
});
