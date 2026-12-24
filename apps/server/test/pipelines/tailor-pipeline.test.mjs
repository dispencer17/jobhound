// pipelines/tailor.mjs end to end: a real .docx built in the test, the real
// task engine and documents store, a scripted model and a stubbed posting
// page. Covers the low-fit pause, the questions pause, claims the documents
// don't back being dropped, and the files that come out.
//
// Run: node --test "apps/server/test/pipelines/tailor-*.test.mjs"
import fs from "node:fs";
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";

import { tailorPipeline, loadContext, analyzeFit, fitGate, plainFolder } from "../../src/pipelines/tailor.mjs";
import { ANALYZE_SYSTEM, PLAN_SYSTEM, COVER_RULES, AUDIT_SYSTEM, HONESTY_RULES } from "../../src/domain/prompts.mjs";
import { parseDocx } from "../../src/domain/docx.mjs";
import { writeZip } from "../../src/domain/zip.mjs";
import { localDay } from "../../src/tasks/engine.mjs";
import {
  setup, fakeLlm, fakeFetch, reply, finished, until, bareTask, resumeDocx, cvDocx, postingPage, RESUME_IDS
} from "./llm-fakes.mjs";

let env;
afterEach(() => { env?.close(); env = null; });

const LINK = "https://careers.betafoods.example/jobs/77";
const JOB = { id: "j1", company: "Beta Foods", role: "Process Engineer", loc: "Richmond, VA", link: LINK, fit: "Owns filler recipes.", tech: ["CIP", "DOE"], level: "Mid" };

const fit = (score, extra = {}) => ({
  score, verdict: score >= 7 ? "good" : score >= 5 ? "stretch" : "weak", summary: "Direct CIP and DOE experience.",
  strengths: ["CIP cycle reduction [R11]"], gaps: ["no aseptic packaging"], dealbreakers: [], ...extra
});
const analysis = (score, extra = {}) => ({
  fit: fit(score, extra.fit),
  requirements: [{ text: "CIP process ownership", kind: "must", met: "yes", evidence: ["R11"] }],
  questions: [], keywords: ["CIP", "DOE", "Kubernetes"],
  comment: "A solid match on pasteurization; the aseptic side is new.",
  ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== "fit"))
});
// Every field present, as the schema demands ("fill unused fields with \"\" or []").
const edit = e => ({ op: "", p: "", after: "", like: "", ps: [], section: "", before: "", text: "", why: "", evidence: [], ...e });
const plan = ({ resume = [], cv = [], cover = [], strategy = "Lead with CIP cycle work." } = {}) => ({
  strategy, resume: { edits: resume.map(edit) }, cv: { edits: cv.map(edit) },
  cover: { greeting: cover.length ? "Dear Beta Foods team," : "", closing: cover.length ? "Best regards," : "", paragraphs: cover }
});
const audit = items => ({ items: items.map(([ref, ok, issue = "", fixText = ""]) => ({ ref, ok, issue, fix: fixText })) });

const GOOD_REWRITE = "Reduced CIP cycle time 25% across five lines by redesigning the caustic wash.";
const INVENTED = "Led a 24-run DOE on Kubernetes clusters, cutting cost 99%.";

function start({ llm, options = {}, job = JOB, uploads = { "Alex Resume.docx": resumeDocx() }, settings = {}, fetch } = {}) {
  env = setup({ llm, fetch: fetch || fakeFetch(url => (url === LINK ? reply(200, postingPage(), { url }) : undefined)) });
  for (const [name, bytes] of Object.entries(uploads)) env.documents.put(name, bytes);
  const all = { applicant: { name: "Alex Q. Sample" }, profile: { core_skills: ["pasteurization"], software: ["Python"] }, ...settings };
  for (const [key, value] of Object.entries(all)) env.store.setSetting(key, value);
  return env.run("tailor", tailorPipeline, { job, options });
}
const waitingFor = (task, type) => until(() => task.state === "waiting" && task.waiting?.type === type || ["done", "failed", "cancelled"].includes(task.state), `the ${type} question`)
  .then(() => assert.equal(task.waiting?.type, type, `expected to be asked "${type}", but the task is ${task.state}: ${task.error}`));
const textsOf = (task, name) => parseDocx(fs.readFileSync(task.filePath(name)), "R").paras.map(p => p.text).filter(t => t.trim());
const lines = task => task.progress.map(x => x.line);

describe("a tailoring run, start to finish", () => {
  const script = () => fakeLlm({ tailor: [
    analysis(8),
    plan({
      resume: [
        { op: "rewrite", p: RESUME_IDS.defects, text: GOOD_REWRITE, why: "lead with the result", evidence: ["R11"] },
        { op: "rewrite", p: RESUME_IDS.doe, text: INVENTED, why: "match the posting", evidence: ["R12"] },
        { op: "rewrite", p: RESUME_IDS.training, text: "Trained nine technicians on SPC charts.", why: "scale", evidence: ["R13"] },
        { op: "reorder", ps: ["R13", "R11"], why: "training first" },
        { op: "insert", after: "R13", like: "R13", text: "Wrote SQL queries for Minitab data pulls.", why: "software", evidence: ["R7"] },
        { op: "rewrite", p: "R9", text: "Senior Process Engineer — Acme Foods", why: "seniority", evidence: ["R9"] }
      ],
      cover: [
        { text: "Your Process Engineer opening at Beta Foods matches my five years of pasteurization work.", evidence: ["R4"] },
        { text: "At Acme Foods I cut **CIP** cycle time by 25% across five lines.", evidence: ["R11"] },
        { text: "I also hold an MBA from Wharton.", evidence: [] }
      ]
    }),
    audit([
      ["resume#0", true],
      ["resume#1", false, "The resume shows a 12-run DOE on pasteurizers, not 24 runs on Kubernetes."],
      ["resume#2", false, "The resume says four technicians.", "Trained four technicians on SPC control charts."],
      ["resume#4", true], ["resume#5", true], ["cover#0", true], ["cover#1", true], ["cover#2", true]
    ])
  ] });

  test("the outcome: what changed, what was toned down, what was dropped, and why", async () => {
    const llm = script();
    const task = await finished(start({ llm, options: { want: { resume: true, cover: true }, model: "prov-b:model-b" } }));
    assert.equal(task.state, "done", task.error);
    const r = task.result;
    assert.equal(r.outcome, "tailored");
    assert.equal(r.fit.score, 8);
    assert.equal(r.strategy, "Lead with CIP cycle work.");
    assert.deepEqual(r.keywords, ["CIP", "DOE", "Kubernetes"]);
    assert.equal(r.postingSource, "html");
    assert.deepEqual(r.sources, { resume: "Alex Resume.docx", cv: "" });
    assert.deepEqual(r.newFacts, []);
    // The inserted bullet made a short resume noticeably longer, and it says so.
    assert.deepEqual(r.warnings, ["The tailored resume is about 8% longer than the original — check it still fits on one page."]);

    assert.deepEqual(r.softened, [{
      ref: "resume#2", from: "Trained nine technicians on SPC charts.", to: "Trained four technicians on SPC control charts.",
      issue: "The resume says four technicians."
    }]);
    assert.deepEqual(r.dropped, [
      { ref: "resume#1", text: INVENTED, reason: "The resume shows a 12-run DOE on pasteurizers, not 24 runs on Kubernetes." },
      { ref: "cover#2", text: "I also hold an MBA from Wharton.", reason: "MBA, Wharton not in your documents" },
      { ref: "resume:rewrite:R9", text: "Senior Process Engineer — Acme Foods", reason: r.dropped[2].reason }
    ]);
    assert.ok(r.dropped[2].reason, "the editor says why it refused to reword a job title");
    const changed = Object.fromEntries(r.changes.resume.map(c => [c.id, c]));
    assert.equal(changed.R11.after, GOOD_REWRITE);
    assert.equal(changed.R13.after, "Trained four technicians on SPC control charts.");
    assert.equal("R12" in changed, false);
    assert.equal("R9" in changed, false);
    // Eight new sentences went to the checks (five resume lines, three letter
    // paragraphs). The job-title rewrite passed them and was refused later, by
    // the editor, which never rewords a title.
    assert.ok(lines(task).includes("8 new sentences checked: 5 passed, 1 toned down, 2 dropped."), lines(task).join("\n"));
  });

  test("the tailored resume holds the backed edits and none of the invented claim", async () => {
    const task = await finished(start({ llm: script(), options: { want: { resume: true, cover: true } } }));
    const texts = textsOf(task, "Alex Q. Sample - Resume - Beta Foods.docx");
    assert.ok(texts.includes(GOOD_REWRITE));
    assert.ok(texts.includes("Trained four technicians on SPC control charts."));
    assert.ok(texts.includes("Wrote SQL queries for Minitab data pulls."));
    // The line the model tried to replace with an invention is still the original.
    assert.ok(texts.includes("Ran a 12-run DOE on pasteurizer time and temperature; it became the plant standard."));
    assert.ok(texts.includes("Process Engineer — Acme Foods\t2022 – Present") || texts.some(t => t.startsWith("Process Engineer — Acme Foods")));
    const all = texts.join("\n");
    for (const lie of ["Kubernetes", "24-run", "99%", "nine technicians", "Senior Process Engineer"]) assert.equal(all.includes(lie), false, lie);
    // Nothing invented reaches any produced file a person would send.
    for (const f of task.files.filter(x => ["resume", "cover", "resume-preview", "cover-preview"].includes(x.kind))) {
      const bytes = fs.readFileSync(task.filePath(f.name));
      const body = f.name.endsWith(".docx") ? parseDocx(bytes, "X").paras.map(p => p.text).join("\n") : bytes.toString("utf8");
      for (const lie of ["Kubernetes", "MBA", "Wharton"]) assert.equal(body.includes(lie), false, `${lie} in ${f.name}`);
    }
  });

  test("the files: deliverables are copied into the documents folder, working files are not", async () => {
    const task = await finished(start({ llm: script(), options: { want: { resume: true, cover: true } } }));
    const folder = `${localDay(env.now())}_beta-foods_process-engineer`;
    assert.equal(task.outputFolder, folder);
    assert.deepEqual(task.files.map(f => [f.kind, f.name, f.label, f.docPath || null]), [
      ["resume", "Alex Q. Sample - Resume - Beta Foods.docx", "Tailored resume", `tailored/${folder}/Alex Q. Sample - Resume - Beta Foods.docx`],
      ["resume-preview", "resume-preview.html", "Preview", null],
      ["cover", "Alex Q. Sample - Cover letter - Beta Foods.docx", "Cover letter", `tailored/${folder}/Alex Q. Sample - Cover letter - Beta Foods.docx`],
      ["cover-preview", "cover-preview.html", "Preview", null],
      ["changes", "changes.json", "", null],
      ["changes-md", "What changed.md", "", `tailored/${folder}/What changed.md`]
    ]);
    for (const f of task.files) {
      const onDisk = fs.readFileSync(task.filePath(f.name));
      assert.equal(onDisk.length, f.size, f.name);
      if (f.docPath) assert.ok(env.documents.get(f.docPath).equals(onDisk), `${f.docPath} is the same file`);
    }
    // Exactly the three mirrored files are in the documents folder, beside the untouched original.
    assert.deepEqual(env.documents.list(`tailored/${folder}`).map(f => f.name).sort(),
      ["Alex Q. Sample - Cover letter - Beta Foods.docx", "Alex Q. Sample - Resume - Beta Foods.docx", "What changed.md"]);
    assert.ok(env.documents.get("Alex Resume.docx").equals(resumeDocx()));

    assert.deepEqual(JSON.parse(fs.readFileSync(task.filePath("changes.json"), "utf8")), task.result);
    const log = fs.readFileSync(task.filePath("What changed.md"), "utf8");
    assert.match(log, /^# Process Engineer — Beta Foods\n\nTailored \d{4}-\d{2}-\d{2} · fit 8\/10 \(good\)\n\n\*\*Strategy:\*\* Lead with CIP cycle work\./);
    assert.ok(log.includes(`Tailored ${localDay(env.now())} `));
    assert.match(log, /## Toned down by the fact-check\n\n- The resume says four technicians\.\n {2}- proposed: Trained nine technicians on SPC charts\.\n {2}- used: Trained four technicians on SPC control charts\./);
    assert.match(log, /## Dropped by the fact-check\n\n- The resume shows a 12-run DOE on pasteurizers, not 24 runs on Kubernetes\.\n {2}- Led a 24-run DOE/);
  });

  test("the cover letter keeps only the paragraphs that survived, under the candidate's name", async () => {
    const task = await finished(start({ llm: script(), options: { want: { resume: true, cover: true } } }));
    const p1 = "Your Process Engineer opening at Beta Foods matches my five years of pasteurization work.";
    const p2 = "At Acme Foods I cut CIP cycle time by 25% across five lines.";
    assert.equal(task.result.coverText, ["Dear Beta Foods team,", p1, p2, "Best regards,", "Alex Q. Sample"].join("\n\n"));
    const letter = parseDocx(fs.readFileSync(task.filePath("Alex Q. Sample - Cover letter - Beta Foods.docx")), "L").paras.map(p => p.text).join("\n");
    assert.ok(letter.includes(p1) && letter.includes(p2));
    assert.ok(letter.includes(env.now().toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })));
    const preview = fs.readFileSync(task.filePath("cover-preview.html"), "utf8");
    assert.match(preview, /<title>Cover letter — Beta Foods<\/title>/);
    assert.ok(preview.includes(`<p>${p2}</p>`));
  });

  test("three model steps, all stage tailor, none with web search, each under the task's model choice", async () => {
    const llm = script();
    const task = await finished(start({ llm, options: { want: { resume: true, cover: true }, model: "prov-b:model-b" } }));
    assert.equal(llm.calls.length, 3);
    assert.deepEqual(llm.calls.map(c => c.stage), ["tailor", "tailor", "tailor"]);
    assert.deepEqual(llm.calls.map(c => c.system), [ANALYZE_SYSTEM, PLAN_SYSTEM + "\n\n" + COVER_RULES, AUDIT_SYSTEM]);
    for (const c of llm.calls) {
      assert.equal(c.override, "prov-b:model-b");
      assert.equal(c.signal, task.signal);
      assert.notEqual(c.webSearch, true);
      assert.equal(c.schema.type, "object");
    }
    // The honesty rules ride along with both the planner and the auditor.
    assert.ok(llm.calls[1].system.includes(HONESTY_RULES) && llm.calls[2].system.includes(HONESTY_RULES));
    assert.equal(task.costUsd, 0.75);
    assert.deepEqual(env.fetch.calls, [LINK]);
  });

  test("what each step is shown", async () => {
    const llm = script();
    await finished(start({ llm, options: { want: { resume: true, cover: true } }, settings: {
      applicant: { name: "Alex Q. Sample", workAuth: "US citizen", sponsorship: "no" },
      profile: { target_titles: ["Process Engineer"], core_skills: ["pasteurization"], software: ["Python"], clearance: "none" }
    } }));
    const [a, p, v] = llm.calls.map(c => c.prompt);
    assert.ok(a.startsWith("JOB: Process Engineer — Beta Foods (Richmond, VA)\n\nPOSTING:\n"), a.slice(0, 80));
    assert.match(a, /We are hiring a Process Engineer for our filling line/);
    assert.match(a, /RESUME \(Alex Resume\.docx\):\nR0 \[name\] Alex Q\. Sample\n/);
    assert.match(a, /R11 \[bullet ✎ g=B\d+\] Cut CIP cycle time by 25% across five lines/);
    assert.match(a, /SEARCH PROFILE: \{"target_titles":\["Process Engineer"\],"core_skills":\["pasteurization"\],"software":\["Python"\],"clearance":"none","work_authorization":"US citizen","needs_sponsorship":"no"\}$/);
    assert.doesNotMatch(a, /THE CANDIDATE ADDS|CONFIRMED FACTS|\nCV \(/);

    assert.match(p, /ANALYSIS:\nrequirements: \[\{"text":"CIP process ownership","kind":"must","met":"yes","evidence":\["R11"\]\}\]\nkeywords: \["CIP","DOE","Kubernetes"\]/);
    assert.match(p, /PRODUCE: resume \+ cover letter\. cv\.edits must be empty\.\nCandidate name for the letter: Alex Q\. Sample$/);

    assert.ok(v.startsWith("FULL MATERIAL:\nRESUME (Alex Resume.docx):\n"));
    assert.match(v, /--- resume#0\nNEW TEXT: Reduced CIP cycle time 25%[^\n]*\nCITED EVIDENCE:\nR11: Cut CIP cycle time by 25% across five lines by redesigning the caustic wash\.\n\n/);
    assert.match(v, /--- resume#1\nNEW TEXT: Led a 24-run DOE[^\n]*\nCITED EVIDENCE:\nR12: [^\n]*\nAUTOMATED CHECK FLAGGED: figures 24, 99 not in your documents; Kubernetes not in your documents; posting term Kubernetes not backed by your documents/);
    assert.match(v, /--- cover#2\nNEW TEXT: I also hold an MBA from Wharton\.\nCITED EVIDENCE:\n\(none cited\)\nAUTOMATED CHECK FLAGGED: MBA, Wharton not in your documents/);
    // The letter's bold marks never reach the checker or the page.
    assert.match(v, /--- cover#1\nNEW TEXT: At Acme Foods I cut CIP cycle time/);
    // A reorder writes no new sentence, so there is nothing to check for it.
    assert.doesNotMatch(v, /resume#3/);
  });

  test("the task's JSON never carries the documents or the user's details", async () => {
    const task = await finished(start({ llm: script(), options: { want: { resume: true, cover: true } } }));
    const json = JSON.stringify(task.toJSON());
    assert.equal(json.includes(resumeDocx().toString("base64").slice(0, 200)), false);
    for (const key of ["docs", "profile", "applicant", "skillFacts"]) assert.equal(key in task.toJSON().options, false, key);
    const row = env.store.loadTasks().find(x => x.id === task.id);
    assert.equal(JSON.stringify(row.json).includes(resumeDocx().toString("base64").slice(0, 200)), false);
  });
});

describe("the letter's greeting and closing are checked too", () => {
  // Two paragraphs that pass every check, so the letter is always written.
  const PARAS = [
    { text: "Your Process Engineer opening at Beta Foods matches my five years of pasteurization work.", evidence: ["R4"] },
    { text: "At Acme Foods I cut CIP cycle time by 25% across five lines.", evidence: ["R11"] }
  ];
  const letterRun = (greeting, closing) => {
    const p = plan({ cover: PARAS });
    p.cover.greeting = greeting;
    p.cover.closing = closing;
    return fakeLlm({ tailor: [analysis(8), p, audit([["cover#0", true], ["cover#1", true]])] });
  };
  const CONTACT = "<p>Questions? Contact Dr. Mei Chen, who leads the Bottling group.</p>";
  const posting = () => fakeFetch(url => (url === LINK ? reply(200, postingPage(CONTACT), { url }) : undefined));
  const write = async (greeting, closing) => {
    const task = await finished(start({ llm: letterRun(greeting, closing), fetch: posting(), options: { want: { resume: false, cover: true } } }));
    assert.equal(task.state, "done", task.error);
    const [first, , , last] = task.result.coverText.split("\n\n");
    const letter = parseDocx(fs.readFileSync(task.filePath("Alex Q. Sample - Cover letter - Beta Foods.docx")), "L").paras.map(x => x.text).join("\n");
    const result = { task, greeting: first, closing: last, letter, softened: task.result.softened, log: fs.readFileSync(task.filePath("What changed.md"), "utf8") };
    env.close();
    env = null;
    return result;
  };

  test("ordinary greetings and closings are used as written", async () => {
    for (const [greeting, closing] of [
      ["Dear Hiring Manager,", "Sincerely,"], ["Dear Beta Foods team,", "Best regards,"], ["To Whom It May Concern:", "Kind regards,"],
      ["Dear Sir or Madam,", "With appreciation,"], ["Dear Beta Foods Recruiting Team,", "Thank you,"], ["Hello Process Engineer hiring team!", "Respectfully,"],
      // A group the posting itself names: the people at a desk, not a person.
      ["Dear Bottling group,", "Warm regards,"], ["Dear Quality team,", "Best,"]
    ]) {
      const r = await write(greeting, closing);
      assert.equal(r.greeting, greeting);
      assert.equal(r.closing, closing);
      assert.deepEqual(r.softened, [], `${greeting} / ${closing}`);
    }
  });

  test("a greeting that names a person, or a name or figure nobody gave, becomes \"Dear Hiring Team,\" and the change log says so", async () => {
    for (const greeting of ["Dear Dr. Chen,", "Dear Ms. Chen,", "Dear Mei Chen,", "Dear Jordan,", "Dear Hiring Team 7,", "Dear Mei Chen and the Beta Foods team,", "Dear Prof Gamma,"]) {
      const r = await write(greeting, "Sincerely,");
      assert.equal(r.greeting, "Dear Hiring Team,", greeting);
      assert.ok(!r.letter.includes(greeting), `${greeting} is still in the letter`);
      assert.ok(r.letter.includes("Dear Hiring Team,"));
      assert.equal(r.softened.length, 1, greeting);
      assert.deepEqual({ ...r.softened[0], issue: "" }, { ref: "cover:greeting", from: greeting, to: "Dear Hiring Team,", issue: "" });
      assert.match(r.softened[0].issue, /^The letter's greeting /);
      assert.ok(r.log.includes(`  - proposed: ${greeting}\n  - used: Dear Hiring Team,`), r.log);
    }
  });

  test("a closing with a name or a figure nobody gave becomes \"Sincerely,\"", async () => {
    for (const closing of ["Best regards from Gamma Foods,", "Regards, 2026", "Yours, Dr. Gamma"]) {
      const r = await write("Dear Hiring Manager,", closing);
      assert.equal(r.closing, "Sincerely,", closing);
      assert.deepEqual({ ...r.softened[0], issue: "" }, { ref: "cover:closing", from: closing, to: "Sincerely,", issue: "" });
      assert.match(r.softened[0].issue, /^The letter's closing /);
    }
  });

  test("a closing the planner signed itself is not signed twice", async () => {
    for (const [closing, used] of [
      ["Best regards,\nAlex Q. Sample", "Best regards,"], ["Kind regards,\n\nAlex Sample", "Kind regards,"],
      ["Thank you, Alex Q. Sample", "Thank you,"], ["Alex Q. Sample", "Sincerely,"]
    ]) {
      const r = await write("Dear Hiring Manager,", closing);
      assert.equal(r.closing, used, closing);
      assert.deepEqual(r.letter.slice(r.letter.lastIndexOf(used)).split("\n"), [used, "Alex Q. Sample"], `${closing}: signed once`);
      assert.deepEqual(r.softened, [], closing);
    }
  });

  test("none given: the standard ones, with nothing to report", async () => {
    const r = await write("", "");
    assert.equal(r.greeting, "Dear Hiring Team,");
    assert.equal(r.closing, "Sincerely,");
    assert.deepEqual(r.softened, []);
  });
});

describe("the honesty checks decide, not the model", () => {
  const one = (text, verdict) => fakeLlm({ tailor: [
    analysis(8),
    plan({ resume: [{ op: "rewrite", p: RESUME_IDS.doe, text, why: "w", evidence: ["R12"] }] }),
    audit(verdict ? [["resume#0", ...verdict]] : [])
  ] });
  const original = "Ran a 12-run DOE on pasteurizer time and temperature; it became the plant standard.";

  test("the auditor approving an invented figure does not save it", async () => {
    const task = await finished(start({ llm: one(INVENTED, [true]) }));
    assert.equal(task.state, "done", task.error);
    assert.deepEqual(task.result.dropped, [{
      ref: "resume#0", text: INVENTED,
      reason: "figures 24, 99 not in your documents; Kubernetes not in your documents; posting term Kubernetes not backed by your documents"
    }]);
    assert.deepEqual(task.result.changes.resume, []);
    assert.ok(textsOf(task, "Alex Q. Sample - Resume - Beta Foods.docx").includes(original));
  });

  test("the auditor saying nothing at all about an item does not save it either", async () => {
    const task = await finished(start({ llm: one(INVENTED, null) }));
    assert.equal(task.result.dropped.length, 1);
    assert.equal(task.result.dropped[0].ref, "resume#0");
    assert.ok(textsOf(task, "Alex Q. Sample - Resume - Beta Foods.docx").includes(original));
  });

  test("a clean sentence the auditor objects to is dropped, with the auditor's reason", async () => {
    const text = "Ran a 12-run DOE on pasteurizer time and temperature and set the plant standard alone.";
    const task = await finished(start({ llm: one(text, [false, "The resume does not say the candidate worked alone."]) }));
    assert.deepEqual(task.result.dropped, [{ ref: "resume#0", text, reason: "The resume does not say the candidate worked alone." }]);
    assert.ok(textsOf(task, "Alex Q. Sample - Resume - Beta Foods.docx").includes(original));
  });

  test("a suggested fix that itself fails the checks is not used", async () => {
    const task = await finished(start({ llm: one(INVENTED, [false, "Not supported.", "Led a 24-run DOE on pasteurizer time and temperature."]) }));
    assert.deepEqual(task.result.softened, []);
    assert.deepEqual(task.result.dropped, [{ ref: "resume#0", text: INVENTED, reason: "Not supported." }]);
    assert.ok(textsOf(task, "Alex Q. Sample - Resume - Beta Foods.docx").includes(original));
  });

  test("a fix with a tab or a line break, which a resume line can't hold, is reported once — as dropped", async () => {
    for (const fixText of ["Ran a 12-run DOE on pasteurizer time\tand temperature.", "Ran a 12-run DOE on pasteurizer time\nand temperature."]) {
      const task = await finished(start({ llm: one(INVENTED, [false, "Not supported.", fixText]) }));
      assert.equal(task.state, "done", task.error);
      assert.deepEqual(task.result.softened, [], JSON.stringify(fixText));
      assert.deepEqual(task.result.dropped, [{ ref: "resume#0", text: INVENTED, reason: "Not supported." }], JSON.stringify(fixText));
      assert.ok(textsOf(task, "Alex Q. Sample - Resume - Beta Foods.docx").includes(original));
      env.close();
      env = null;
    }
  });

  test("a posting keyword the documents don't back is hard on a resume line", async () => {
    const text = "Ran a 12-run DOE on pasteurizer time and temperature using kubernetes.";
    const task = await finished(start({ llm: one(text, [true]) }));
    assert.deepEqual(task.result.dropped, [{ ref: "resume#0", text, reason: "posting term Kubernetes not backed by your documents" }]);
  });

  test("a skill the candidate said they do not have can never be written in", async () => {
    const text = "Ran a 12-run DOE on pasteurizer time and temperature with refractometry checks.";
    const task = await finished(start({
      llm: one(text, [true]),
      settings: { skill_facts: { items: { f1: { id: "f1", topic: "Refractometry", answer: "no", at: "2026-11-01" } } } }
    }));
    assert.deepEqual(task.result.dropped, [{ ref: "resume#0", text, reason: "you told the agent you don't have refractometry" }]);
    assert.ok(textsOf(task, "Alex Q. Sample - Resume - Beta Foods.docx").includes(original));
  });

  test("a letter that loses too many paragraphs is not written at all", async () => {
    const llm = fakeLlm({ tailor: [
      analysis(8),
      plan({ cover: [
        { text: "Your Process Engineer opening at Beta Foods matches my five years of pasteurization work.", evidence: ["R4"] },
        { text: "I also hold an MBA from Wharton.", evidence: [] },
        { text: "   ", evidence: [] }
      ] }),
      audit([["cover#0", true], ["cover#1", true]])
    ] });
    const task = await finished(start({ llm, options: { want: { resume: false, cover: true } } }));
    assert.equal(task.state, "done", task.error);
    assert.equal(task.result.coverText, "");
    assert.deepEqual(task.result.warnings, ["The cover letter didn't survive fact-checking with enough content to send — write it yourself or try again."]);
    assert.deepEqual(task.files.map(f => f.kind), ["changes", "changes-md"]);
    assert.match(llm.calls[1].prompt, /PRODUCE: cover letter\. resume\.edits must be empty\. cv\.edits must be empty\./);
  });

  test("a plan that writes no new sentence skips the audit step", async () => {
    const llm = fakeLlm({ tailor: [analysis(8), plan({ resume: [{ op: "reorder", ps: ["R13", "R11"], why: "training first" }] })] });
    const task = await finished(start({ llm }));
    assert.equal(task.state, "done", task.error);
    assert.equal(llm.calls.length, 2);
    assert.ok(lines(task).includes("0 new sentences checked: 0 passed, 0 toned down, 0 dropped."));
    const texts = textsOf(task, "Alex Q. Sample - Resume - Beta Foods.docx");
    assert.ok(texts.indexOf("Trained four technicians on SPC charts.") < texts.indexOf("Cut CIP cycle time by 25% across five lines by redesigning the caustic wash."));
  });
});

describe("cancel", () => {
  // A provider that was already answering can still finish inside the
  // runtime's grace period, so a step may come back AFTER the user cancelled.
  // `late` is the step whose answer does that.
  async function cancelDuring(late) {
    let release;
    const steps = {
      analysis: analysis(8),
      plan: plan({ resume: [{ op: "rewrite", p: RESUME_IDS.defects, text: GOOD_REWRITE, why: "w", evidence: ["R11"] }] }),
      audit: audit([["resume#0", true]])
    };
    const script = Object.entries(steps).map(([name, data]) => (name === late
      ? () => new Promise(resolve => { release = () => resolve(data); }) : data));
    const llm = fakeLlm({ tailor: script });
    const task = start({ llm, options: { want: { resume: true } } });
    await until(() => release, `the ${late} step`);
    task.cancel();
    release();
    await finished(task);
    return { task, llm };
  }

  for (const late of ["analysis", "plan", "audit"]) {
    test(`an ${late} that answers after the cancel stops the run: no files, nothing filed in documents`, async () => {
      const { task, llm } = await cancelDuring(late);
      assert.equal(task.state, "cancelled", task.error);
      assert.equal(task.result, null);
      assert.deepEqual(task.files, []);
      assert.deepEqual(env.documents.list("tailored"), []);
      assert.equal(llm.calls.length, { analysis: 1, plan: 2, audit: 3 }[late]);
    });
  }

  test("cancelled while the posting is being read → no model step at all", async () => {
    let reading = false;
    const fetch = fakeFetch((url, init) => new Promise((resolve, reject) => {
      reading = true;
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    }));
    const llm = fakeLlm({ tailor: [analysis(8)] });
    const task = start({ llm, fetch });
    await until(() => reading, "the posting read");
    task.cancel();
    await finished(task);
    assert.equal(task.state, "cancelled");
    assert.equal(llm.calls.length, 0);
  });
});

describe("the low-fit pause", () => {
  const through = () => [plan({ resume: [{ op: "reorder", ps: ["R13", "R11"], why: "w" }] })];

  test("below the bar the task stops and asks; \"stop\" ends it with nothing written", async () => {
    const llm = fakeLlm({ tailor: [analysis(3)] });
    const task = start({ llm });
    await waitingFor(task, "low-fit");
    assert.equal(task.phase, "low-fit");
    const { since, ...asked } = task.waiting;
    assert.ok(since);
    assert.deepEqual(asked, {
      fit: fit(3), comment: "A solid match on pasteurization; the aseptic side is new.", threshold: 5, mode: "tailor",
      requirements: [{ text: "CIP process ownership", kind: "must", met: "yes", evidence: ["R11"] }], type: "low-fit"
    });
    assert.ok(lines(task).includes("Fit is below your 5/10 bar — asking you how to proceed."));
    assert.equal(llm.calls.length, 1);

    task.provide({ type: "low-fit", decision: "stop" });
    await finished(task);
    assert.equal(task.state, "done", task.error);
    assert.deepEqual(task.result, {
      outcome: "stopped", fit: fit(3), comment: "A solid match on pasteurization; the aseptic side is new.",
      requirements: [{ text: "CIP process ownership", kind: "must", met: "yes", evidence: ["R11"] }], newFacts: []
    });
    assert.deepEqual(task.files, []);
    assert.equal(llm.calls.length, 1);
    assert.deepEqual(env.documents.list("tailored"), []);
  });

  test("\"skip\" is reported as skipped; an answer that is none of the choices counts as stop", async () => {
    let task = start({ llm: fakeLlm({ tailor: [analysis(2)] }) });
    await waitingFor(task, "low-fit");
    task.provide({ decision: "skip" });
    await finished(task);
    assert.equal(task.result.outcome, "skipped");
    env.close();

    for (const input of [{}, { decision: "go ahead" }, { decision: "note" }, { decision: "note", note: "" }]) {
      const llm = fakeLlm({ tailor: [analysis(2)] });
      task = start({ llm });
      await waitingFor(task, "low-fit");
      task.provide(input);
      await finished(task);
      assert.equal(task.result.outcome, "stopped", JSON.stringify(input));
      assert.equal(llm.calls.length, 1);
      env.close();
      env = null;
    }
  });

  test("\"proceed\" and \"tailor-only\" both go on to tailor", async () => {
    for (const decision of ["proceed", "tailor-only"]) {
      const llm = fakeLlm({ tailor: [analysis(4), ...through()] });
      const task = start({ llm });
      await waitingFor(task, "low-fit");
      task.provide({ decision });
      await finished(task);
      assert.equal(task.state, "done", task.error);
      assert.equal(task.result.outcome, "tailored", decision);
      assert.equal(task.result.fit.score, 4);
      env.close();
      env = null;
    }
  });

  test("a hard requirement the candidate misses pauses even a high score", async () => {
    const llm = fakeLlm({ tailor: [analysis(9, { fit: { dealbreakers: ["Active TS/SCI clearance"] } })] });
    const task = start({ llm });
    await waitingFor(task, "low-fit");
    assert.deepEqual(task.waiting.fit.dealbreakers, ["Active TS/SCI clearance"]);
    task.provide({ decision: "stop" });
    await finished(task);
    assert.equal(task.result.outcome, "stopped");
  });

  test("the bar is the user's own (apply_prefs), and exactly at the bar is not low", async () => {
    let llm = fakeLlm({ tailor: [analysis(6)] });
    let task = start({ llm, settings: { apply_prefs: { lowFitThreshold: 7 } }, options: { mode: "apply" } });
    await waitingFor(task, "low-fit");
    assert.equal(task.waiting.threshold, 7);
    assert.equal(task.waiting.mode, "apply");
    task.provide({ decision: "stop" });
    await finished(task);
    env.close();

    llm = fakeLlm({ tailor: [analysis(7), ...through()] });
    task = await finished(start({ llm, settings: { apply_prefs: { lowFitThreshold: 7 } } }));
    assert.equal(task.state, "done", task.error);
    assert.equal(task.result.outcome, "tailored");
  });

  test("ignoreLowFit (the user already said go ahead) skips the question", async () => {
    const llm = fakeLlm({ tailor: [analysis(2), ...through()] });
    const task = await finished(start({ llm, options: { ignoreLowFit: true } }));
    assert.equal(task.state, "done", task.error);
    assert.equal(task.result.outcome, "tailored");
    assert.equal(lines(task).some(l => /waiting for you/.test(l)), false);
  });

  test("a note from the candidate re-runs the assessment and is remembered as a fact", async () => {
    const llm = fakeLlm({ tailor: [analysis(3), analysis(7), ...through()] });
    const task = start({ llm });
    await waitingFor(task, "low-fit");
    task.provide({ decision: "note", note: "I ran the bottling line at Gamma Beverages for two years." });
    await finished(task);
    assert.equal(task.state, "done", task.error);
    assert.equal(task.result.outcome, "tailored");
    assert.equal(task.result.fit.score, 7);
    assert.deepEqual(task.result.newFacts, [{
      topic: "Note on Beta Foods", answer: "yes", detail: "I ran the bottling line at Gamma Beverages for two years.", jobId: "j1", company: "Beta Foods"
    }]);
    const again = llm.calls[1];
    assert.equal(again.system, ANALYZE_SYSTEM);
    assert.ok(again.prompt.endsWith("\n\nTHE CANDIDATE ADDS: I ran the bottling line at Gamma Beverages for two years."));
    assert.match(again.prompt, /CONFIRMED FACTS \(the candidate's own answers\):\nF1 \[yes\] Note on Beta Foods — I ran the bottling line at Gamma Beverages for two years\./);
    // Asked once: the second assessment cleared the bar.
    assert.equal(lines(task).filter(l => l === "waiting for you: low-fit").length, 1);
  });

  test("still low after the note → asked once more, marked as the second time", async () => {
    const llm = fakeLlm({ tailor: [analysis(3), analysis(4)] });
    const task = start({ llm });
    await waitingFor(task, "low-fit");
    const first = task.waiting.since;
    task.provide({ decision: "note", note: "I have some retort experience." });
    await until(() => task.state === "waiting" && task.waiting.since !== first || task.state !== "waiting" && task.state !== "running", "the second low-fit question");
    assert.equal(task.waiting?.type, "low-fit", task.error);
    assert.equal(task.waiting.again, true);
    assert.equal(task.waiting.fit.score, 4);
    task.provide({ decision: "skip" });
    await finished(task);
    assert.equal(task.result.outcome, "skipped");
    assert.equal(task.result.newFacts.length, 1);
    assert.equal(llm.calls.length, 2);
  });

  test("cancelled while waiting → cancelled, nothing written", async () => {
    const task = start({ llm: fakeLlm({ tailor: [analysis(3)] }) });
    await waitingFor(task, "low-fit");
    task.cancel();
    await finished(task);
    assert.equal(task.state, "cancelled");
    assert.deepEqual(task.files, []);
  });

  test("the re-run after a note goes to the same model, under the same signal", async () => {
    const llm = fakeLlm({ tailor: [analysis(3), analysis(7), ...through()] });
    const model = { provider: "prov-b", model: "model-b", effort: "high" };
    const task = start({ llm, options: { model } });
    await waitingFor(task, "low-fit");
    task.provide({ decision: "note", note: "I ran the bottling line at Gamma Beverages." });
    await finished(task);
    assert.equal(task.state, "done", task.error);
    assert.equal(llm.calls.length, 3);
    for (const c of llm.calls) {
      assert.deepEqual(c.override, model);
      assert.equal(c.signal, task.signal);
      assert.equal(c.stage, "tailor");
    }
  });

  test("a score outside 1–10 is brought back into range before it is judged", async () => {
    const llm = fakeLlm({ tailor: [analysis(47), ...through()] });
    const task = await finished(start({ llm }));
    assert.equal(task.result.fit.score, 10);
    assert.ok(lines(task).includes("Fit 10/10 (good): Direct CIP and DOE experience."));
  });
});

describe("the questions pause", () => {
  const q = (id, topic) => ({ id, topic, question: `Have you worked with ${topic}?`, why: "decides whether it can be mentioned", options: ["Yes — used it in a project", "Some exposure", "No"] });
  const QUESTIONS = [q("q1", "CMM"), q("q2", "Refractometry"), q("q3", "Retort sterilization"), q("q4", "Aseptic filling"), q("q5", "Spray drying"), q("q6", "Extrusion")];
  const CMM_LINE = "Used CMM for cap torque checks.";
  const ELLIPS_LINE = "Verified sugar content by refractometry.";
  const afterAnswers = () => [
    plan({ resume: [
      { op: "insert", after: "R13", like: "R13", text: CMM_LINE, why: "posting asks for CMM", evidence: ["F2"] },
      { op: "insert", after: "R13", like: "R13", text: ELLIPS_LINE, why: "posting asks for it", evidence: ["F3"] }
    ] }),
    audit([["resume#0", true], ["resume#1", true]])
  ];

  test("asks at most five, before any edit is planned", async () => {
    const llm = fakeLlm({ tailor: [analysis(8, { questions: [...QUESTIONS, { id: "q7", topic: "x", question: "" }] }), ...afterAnswers()] });
    const task = start({ llm });
    await waitingFor(task, "questions");
    assert.equal(task.phase, "questions");
    assert.deepEqual(task.waiting.questions, QUESTIONS.slice(0, 5));
    assert.deepEqual(task.waiting.fit, fit(8));
    assert.ok(lines(task).includes("5 questions before I edit anything."));
    assert.equal(llm.calls.length, 1);
    task.provide({ type: "questions", answers: [] });
    await finished(task);
    assert.equal(task.state, "done", task.error);
    assert.deepEqual(task.result.newFacts, []);
  });

  test("answers become facts: usable when yes, forbidden when no, ignored when skipped", async () => {
    const llm = fakeLlm({ tailor: [analysis(8, { questions: QUESTIONS.slice(0, 4) }), ...afterAnswers()] });
    const task = start({ llm, settings: { skill_facts: { items: { f0: { id: "f0", topic: "GMP audits", answer: "yes", detail: "SQF", at: "2026-10-01" } } } } });
    await waitingFor(task, "questions");
    task.provide({ answers: [
      { id: "q1", answer: "Yes — used it in a project", detail: "used CMM for cap torque at Acme" },
      { id: "q2", answer: "No" },
      { id: "q3", answer: "skip" },
      { id: "q4", answer: "Some exposure" },
      { id: "q9", answer: "Yes" },
      { id: "q1" }
    ] });
    await finished(task);
    assert.equal(task.state, "done", task.error);

    const base = { jobId: "j1", company: "Beta Foods" };
    assert.deepEqual(task.result.newFacts, [
      { topic: "CMM", answer: "yes", detail: "Yes — used it in a project — used CMM for cap torque at Acme", question: "Have you worked with CMM?", ...base },
      { topic: "Refractometry", answer: "no", detail: "No", question: "Have you worked with Refractometry?", ...base },
      { topic: "Aseptic filling", answer: "some", detail: "Some exposure", question: "Have you worked with Aseptic filling?", ...base }
    ]);
    assert.ok(lines(task).includes("Noted 3 answers — they'll be remembered for future roles."));

    // The planner sees the stored fact first, then the new answers, numbered.
    assert.match(llm.calls[1].prompt, /CONFIRMED FACTS \(the candidate's own answers\):\nF1 \[yes\] GMP audits — SQF\nF2 \[yes\] CMM — Yes — used it in a project — used CMM for cap torque at Acme\nF3 \[no\] Refractometry — No\nF4 \[some\] Aseptic filling — Some exposure\n/);
    // The auditor is shown the fact each new line cites.
    assert.match(llm.calls[2].prompt, /--- resume#0\nNEW TEXT: Used CMM for cap torque checks\.\nCITED EVIDENCE:\nF2: CMM — Yes — used it in a project — used CMM for cap torque at Acme\n/);
    assert.match(llm.calls[2].prompt, /--- resume#1\n[^\n]*\nCITED EVIDENCE:\nF3: Refractometry — No\nAUTOMATED CHECK FLAGGED: you told the agent you don't have refractometry/);

    // "Yes" made CMM writable; "No" keeps refractometry out although the auditor waved it through.
    const texts = textsOf(task, "Alex Q. Sample - Resume - Beta Foods.docx");
    assert.ok(texts.includes(CMM_LINE));
    assert.equal(texts.includes(ELLIPS_LINE), false);
    assert.deepEqual(task.result.dropped, [{ ref: "resume#1", text: ELLIPS_LINE, reason: "you told the agent you don't have refractometry" }]);
  });

  test("without the answer, the same CMM line is an unbacked claim and is dropped", async () => {
    const llm = fakeLlm({ tailor: [analysis(8, { questions: QUESTIONS.slice(0, 1) }), ...afterAnswers()] });
    const task = start({ llm });
    await waitingFor(task, "questions");
    task.provide({ answers: [{ id: "q1", answer: "skip" }] });
    await finished(task);
    assert.equal(textsOf(task, "Alex Q. Sample - Resume - Beta Foods.docx").includes(CMM_LINE), false);
    assert.equal(task.result.dropped.find(d => d.ref === "resume#0").reason, "CMM not in your documents");
  });

  test("answers in a shape no client should send count as no answers, not a crash", async () => {
    for (const answers of [undefined, null, "yes", 5, { q1: "Yes" }, [null, "Yes", 7, { id: "q1" }]]) {
      const llm = fakeLlm({ tailor: [analysis(8, { questions: QUESTIONS.slice(0, 1) }), ...afterAnswers()] });
      const task = start({ llm });
      await waitingFor(task, "questions");
      task.provide({ answers });
      await finished(task);
      assert.equal(task.state, "done", `${JSON.stringify(answers)}: ${task.error}`);
      assert.deepEqual(task.result.newFacts, [], JSON.stringify(answers));
      // Without an answer the CMM line has nothing behind it, and is dropped.
      assert.equal(task.result.dropped.find(d => d.ref === "resume#0")?.reason, "CMM not in your documents");
      env.close();
      env = null;
    }
  });

  test("not asked when the caller said skip, or the user switched questions off", async () => {
    for (const how of [{ options: { skipQuestions: true } }, { settings: { apply_prefs: { askQuestions: false } } }, { options: { prefs: { askQuestions: false } } }]) {
      const llm = fakeLlm({ tailor: [analysis(8, { questions: QUESTIONS.slice(0, 2) }), ...afterAnswers()] });
      const task = await finished(start({ llm, ...how }));
      assert.equal(task.state, "done", task.error);
      assert.equal(lines(task).some(l => /waiting for you/.test(l)), false, JSON.stringify(how));
      env.close();
      env = null;
    }
  });

  test("a low fit is settled first; the questions follow only if the user goes on", async () => {
    const llm = fakeLlm({ tailor: [analysis(3, { questions: QUESTIONS.slice(0, 1) }), ...afterAnswers()] });
    const task = start({ llm });
    await waitingFor(task, "low-fit");
    task.provide({ decision: "proceed" });
    await waitingFor(task, "questions");
    task.provide({ answers: [] });
    await finished(task);
    assert.equal(task.result.outcome, "tailored");
    assert.deepEqual(lines(task).filter(l => /^waiting for you/.test(l)), ["waiting for you: low-fit", "waiting for you: questions"]);
  });
});

describe("the documents it works from", () => {
  test("no resume uploaded → a sentence that says where to add one, and no model step", async () => {
    const llm = fakeLlm({ tailor: [analysis(8)] });
    const task = await finished(start({ llm, uploads: {} }));
    assert.equal(task.state, "failed");
    assert.equal(task.error, "No resume was sent. Upload one in ⚙ Agent → Resume & CV and mark it as your resume.");
    assert.equal(llm.calls.length, 0);
  });

  test("a resume that is not a Word file cannot be tailored, and the message says why", async () => {
    const llm = fakeLlm({ tailor: [analysis(8)] });
    const task = await finished(start({ llm, uploads: { "Alex Resume.pdf": Buffer.from("%PDF-1.7 not a zip") } }));
    assert.equal(task.state, "failed");
    assert.equal(task.error, "\"Alex Resume.pdf\" isn't a Word (.docx) file. Tailoring edits your resume in place to keep its layout, so it needs the .docx — upload that version in ⚙ Agent → Resume & CV.");
    assert.equal(llm.calls.length, 0);
  });

  test("a damaged Word file gets one plain sentence, never the unzipper's own words", async () => {
    const whole = resumeDocx();
    for (const bytes of [
      whole.subarray(0, Math.floor(whole.length / 2)),        // cut off half-way
      whole.subarray(0, 30),                                   // hardly anything
      Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.alloc(200, 7)]),   // starts like a zip, is not one
      Buffer.from("just some text that someone renamed to .docx")
    ]) {
      const llm = fakeLlm({ tailor: [analysis(8)] });
      const task = await finished(start({ llm, uploads: { "Alex Resume.docx": bytes } }));
      assert.equal(task.state, "failed");
      assert.equal(task.error, "\"Alex Resume.docx\" couldn't be opened as a Word document. It may be damaged: open it in Word, save it again and upload that copy in ⚙ Agent → Resume & CV.");
      assert.doesNotMatch(task.error, /ZIP|central directory|RangeError|offset/i);
      assert.equal(llm.calls.length, 0);
      env.close();
      env = null;
    }
  });

  test("a password-protected resume is called that, not damaged ", async () => {
    // Mark the first entry of the archive as encrypted, as Word does for a file with a password.
    const locked = Buffer.from(resumeDocx());
    const central = locked.readUInt32LE(locked.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])) + 16);
    locked.writeUInt16LE(locked.readUInt16LE(central + 8) | 0x1, central + 8);
    const llm = fakeLlm({ tailor: [analysis(8)] });
    const task = await finished(start({ llm, uploads: { "Alex Resume.docx": locked } }));
    assert.equal(task.state, "failed");
    assert.equal(task.error, "\"Alex Resume.docx\" is password-protected, so Job Hound can't open it. Save a copy without the password and upload that in ⚙ Agent → Resume & CV.");
    assert.equal(llm.calls.length, 0);
  });

  test("a resume that unpacks to far too much says so, in the reader's own sentence ", async () => {
    const huge = writeZip([{ name: "word/document.xml", data: Buffer.alloc(64 * 1024 * 1024 + 1) }]);
    const llm = fakeLlm({ tailor: [analysis(8)] });
    const task = await finished(start({ llm, uploads: { "Alex Resume.docx": huge } }));
    assert.equal(task.state, "failed");
    assert.equal(task.error, "\"Alex Resume.docx\" couldn't be opened. This document unpacks to far more than any resume or letter does, so it was not opened.");
    assert.equal(llm.calls.length, 0);
  });

  test("a password-protected CV is left out, and the warning says why", async () => {
    const locked = Buffer.from(cvDocx());
    const central = locked.readUInt32LE(locked.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])) + 16);
    locked.writeUInt16LE(locked.readUInt16LE(central + 8) | 0x1, central + 8);
    const llm = fakeLlm({ tailor: [analysis(8), plan({ resume: [{ op: "reorder", ps: ["R13", "R11"], why: "w" }] })] });
    const task = await finished(start({ llm, uploads: { "Alex Resume.docx": resumeDocx(), "Alex CV.docx": locked } }));
    assert.equal(task.state, "done", task.error);
    assert.ok(task.result.warnings.includes("\"Alex CV.docx\" is password-protected, so it was left out. Save a copy without the password and upload that."), task.result.warnings.join("\n"));
  });

  test("a CV that can't be read is left out, and the warning says so plainly", async () => {
    const llm = fakeLlm({ tailor: [analysis(8), plan({ resume: [{ op: "reorder", ps: ["R13", "R11"], why: "w" }] })] });
    const task = await finished(start({ llm, uploads: { "Alex Resume.docx": resumeDocx(), "Alex CV.docx": resumeDocx().subarray(0, 40) } }));
    assert.equal(task.state, "done", task.error);
    assert.ok(task.result.warnings.includes("\"Alex CV.docx\" couldn't be opened as a Word document, so it was left out. It may be damaged: save it again from Word and upload that copy."), task.result.warnings.join("\n"));
    assert.doesNotMatch(llm.calls[0].prompt, /\nCV \(/);
  });

  test("with a CV: both are shown to the model, and the CV is tailored only when asked", async () => {
    const steps = () => [analysis(8), plan({
      resume: [{ op: "reorder", ps: ["R13", "R11"], why: "w" }],
      cv: [{ op: "rewrite", p: "C5", text: "Wrote the SPC control plan used on two filling lines at State University.", why: "name the school", evidence: ["C3", "C5"] }]
    }), audit([["cv#0", true]])];
    const uploads = { "Alex Resume.docx": resumeDocx(), "Alex CV.docx": cvDocx() };

    let llm = fakeLlm({ tailor: steps() });
    let task = await finished(start({ llm, uploads, options: { want: { resume: true, cv: true } } }));
    assert.equal(task.state, "done", task.error);
    assert.match(llm.calls[0].prompt, /\n\nCV \(Alex CV\.docx\):\nC0 \[name\] Alex Q\. Sample\n/);
    assert.match(llm.calls[1].prompt, /PRODUCE: resume \+ CV\. cover\.paragraphs must be empty\./);
    assert.deepEqual(task.result.sources, { resume: "Alex Resume.docx", cv: "Alex CV.docx" });
    assert.deepEqual(task.files.filter(f => f.kind === "cv").map(f => [f.name, f.label, !!f.docPath]), [["Alex Q. Sample - CV - Beta Foods.docx", "Tailored CV", true]]);
    assert.equal(task.result.changes.cv[0].after, "Wrote the SPC control plan used on two filling lines at State University.");
    const cvTexts = parseDocx(fs.readFileSync(task.filePath("Alex Q. Sample - CV - Beta Foods.docx")), "C").paras.map(p => p.text);
    assert.ok(cvTexts.includes("Wrote the SPC control plan used on two filling lines at State University."));
    env.close();

    // Not asked for: the CV still backs claims, but is not rewritten.
    llm = fakeLlm({ tailor: steps().slice(0, 2) });
    task = await finished(start({ llm, uploads }));
    assert.equal(task.state, "done", task.error);
    assert.match(llm.calls[1].prompt, /PRODUCE: resume\. cv\.edits must be empty\. cover\.paragraphs must be empty\./);
    assert.deepEqual(Object.keys(task.result.changes), ["resume"]);
    assert.equal(task.files.some(f => f.kind === "cv"), false);
    assert.equal(llm.calls.length, 2);
  });

  test("a CV asked for but never uploaded is simply not produced", async () => {
    const llm = fakeLlm({ tailor: [analysis(8), plan({ resume: [{ op: "reorder", ps: ["R13", "R11"], why: "w" }], cv: [{ op: "remove", p: "C4", why: "w" }] })] });
    const task = await finished(start({ llm, options: { want: { resume: true, cv: true } } }));
    assert.equal(task.state, "done", task.error);
    assert.match(llm.calls[1].prompt, /PRODUCE: resume\. cv\.edits must be empty\./);
    assert.equal(task.files.some(f => f.kind === "cv"), false);
  });

  test("documents the caller sends are used as sent — the uploads are not consulted", async () => {
    const llm = fakeLlm({ tailor: [analysis(8), plan({ resume: [{ op: "reorder", ps: ["R13", "R11"], why: "w" }] })] });
    const task = await finished(start({ llm, uploads: {}, options: { docs: { resume: { name: "Sent by the app.docx", b64: resumeDocx().toString("base64") } } } }));
    assert.equal(task.state, "done", task.error);
    assert.equal(task.result.sources.resume, "Sent by the app.docx");
  });

  test("no name on file → the file names simply leave it out", async () => {
    const llm = fakeLlm({ tailor: [analysis(8), plan({ resume: [{ op: "reorder", ps: ["R13", "R11"], why: "w" }] })] });
    const task = await finished(start({ llm, settings: { applicant: {} }, job: { ...JOB, company: 'Beta/Foods: "Drinks"' } }));
    assert.equal(task.state, "done", task.error);
    assert.equal(task.files[0].name, "Resume - BetaFoods Drinks.docx");
    assert.ok(task.files[0].docPath, "and it is still copied into the documents folder");
  });
});

describe("the posting it works from", () => {
  test("no link → the tracker's summary is used, and the result says so", async () => {
    const llm = fakeLlm({ tailor: [analysis(8), plan({ resume: [{ op: "reorder", ps: ["R13", "R11"], why: "w" }] })] });
    const { link, ...noLink } = JOB;
    const task = await finished(start({ llm, job: noLink }));
    assert.equal(task.state, "done", task.error);
    assert.equal(env.fetch.calls.length, 0);
    assert.equal(task.result.postingSource, "summary");
    assert.deepEqual(task.result.warnings, ["The posting itself couldn't be read, so this used the tracker's summary of the role. Check it against the real posting."]);
    assert.ok(llm.calls[0].prompt.startsWith(
      "JOB: Process Engineer — Beta Foods (Richmond, VA)\n\nPOSTING:\nProcess Engineer at Beta Foods (Richmond, VA)\nSummary: Owns filler recipes.\nSkills mentioned: CIP, DOE\nLevel: Mid\n\nRESUME ("));
    assert.ok(lines(task).includes("Reading the posting (no link — using the tracker's summary)…"));
    assert.ok(lines(task).includes("Couldn't read the posting — working from the tracker's summary."));
    assert.match(fs.readFileSync(task.filePath("What changed.md"), "utf8"), /## Check before sending\n\n- The posting itself couldn't be read/);
  });

  test("a page that blocks reading → the same fallback, with the reason in the progress", async () => {
    const llm = fakeLlm({ tailor: [analysis(8), plan({ resume: [{ op: "reorder", ps: ["R13", "R11"], why: "w" }] })] });
    const task = await finished(start({ llm, fetch: fakeFetch(() => reply(403, "<html><body>Access denied</body></html>")) }));
    assert.equal(task.state, "done", task.error);
    assert.equal(task.result.postingSource, "summary");
    assert.ok(lines(task).some(l => /^Couldn't read the posting \(.+\) — working from the tracker's summary\.$/.test(l)), lines(task).join("\n"));
    // Tailoring never searches the web on its own.
    assert.equal(llm.calls.some(c => c.webSearch === true), false);
  });
});

describe("a revision, and where the files go", () => {
  test("feedback on an earlier tailoring goes to the planner, not into the fit assessment", async () => {
    const llm = fakeLlm({ tailor: [analysis(8), plan({ resume: [{ op: "reorder", ps: ["R13", "R11"], why: "w" }] })] });
    const task = await finished(start({ llm, options: { note: "Keep the DOE bullet first.", previous: { strategy: "Led with defects." }, folder: "2026-12-01_j1" } }));
    assert.equal(task.state, "done", task.error);
    assert.doesNotMatch(llm.calls[0].prompt, /THE CANDIDATE ADDS/);
    assert.ok(llm.calls[1].prompt.endsWith(
      "\n\nREVISION — the candidate reviewed an earlier tailoring of these documents (strategy then: Led with defects.). " +
      'Their feedback: "Keep the DOE bullet first.". Start again from the originals, keep what they liked, change what they asked.'));
    // The app named the folder, so the revision lands beside the first attempt.
    assert.equal(task.outputFolder, "2026-12-01_j1");
    assert.equal(task.files[0].docPath, "tailored/2026-12-01_j1/Alex Q. Sample - Resume - Beta Foods.docx");
  });

  test("a first-time note is part of the fit assessment", async () => {
    const llm = fakeLlm({ tailor: [analysis(8), plan({ resume: [{ op: "reorder", ps: ["R13", "R11"], why: "w" }] })] });
    await finished(start({ llm, options: { note: "I also ran the retort." } }));
    assert.ok(llm.calls[0].prompt.endsWith("\n\nTHE CANDIDATE ADDS: I also ran the retort."));
    assert.doesNotMatch(llm.calls[1].prompt, /REVISION/);
  });

  test("a folder name that is not one plain folder is not used", async () => {
    for (const folder of ["../outside", "a/b", "C:\\Users", "ends-with-dot.", "", "   ", 42, ".hidden", "x".repeat(200), "CON", "nul.txt", "Com1", "lpt9.docs", "aux .x"]) {
      const llm = fakeLlm({ tailor: [analysis(8), plan({ resume: [{ op: "reorder", ps: ["R13", "R11"], why: "w" }] })] });
      const task = await finished(start({ llm, options: { folder } }));
      assert.equal(task.state, "done", task.error);
      assert.equal(task.outputFolder, `${localDay(env.now())}_beta-foods_process-engineer`, JSON.stringify(folder));
      assert.ok(task.files[0].docPath?.startsWith("tailored/"), JSON.stringify(folder));
      env.close();
      env = null;
    }
  });

  test("a plain name that only starts like a device name is used as given", async () => {
    for (const folder of ["Console_2026", "2026-12-01_con-ed_engineer", "auxiliary"]) {
      const llm = fakeLlm({ tailor: [analysis(8), plan({ resume: [{ op: "reorder", ps: ["R13", "R11"], why: "w" }] })] });
      const task = await finished(start({ llm, options: { folder } }));
      assert.equal(task.outputFolder, folder);
      assert.equal(task.files[0].docPath, `tailored/${folder}/Alex Q. Sample - Resume - Beta Foods.docx`);
      env.close();
      env = null;
    }
  });

  test("the server's clock is read in whatever form it was given", async () => {
    const at = Date.parse("2025-03-04T12:00:00.000Z");
    for (const now of [new Date(at), at]) {
      const llm = fakeLlm({ tailor: [analysis(8), plan({ resume: [{ op: "reorder", ps: ["R13", "R11"], why: "w" }] })] });
      env = setup({ llm, fetch: fakeFetch(url => (url === LINK ? reply(200, postingPage(), { url }) : undefined)) });
      env.documents.put("Alex Resume.docx", resumeDocx());
      env.ctx.now = now;
      const task = await finished(env.run("tailor", tailorPipeline, { job: JOB, options: {} }));
      assert.equal(task.state, "done", task.error);
      assert.equal(task.outputFolder, `${localDay(new Date(at))}_beta-foods_process-engineer`, typeof now);
      env.close();
      env = null;
    }
  });

  test("the plain-folder rule is exported, so applying files its records by the same rule", () => {
    for (const bad of ["../outside", "a/b", "C:\\Users", "ends-with-dot.", "", "   ", 42, null, undefined, ".hidden", "x".repeat(200), "CON", "nul.txt", "Com1", "lpt9.docs", "aux .x"]) {
      assert.equal(plainFolder(bad), "", JSON.stringify(bad));
    }
    for (const good of ["Console_2026", "2026-12-01_con-ed_engineer", "auxiliary", "2026-12-08_acme-drinks_quality-engineer"]) {
      assert.equal(plainFolder(good), good);
    }
  });

  test("a model error stops the run with the model layer's own sentence, and writes nothing", async () => {
    const llm = fakeLlm({ tailor: [analysis(8), new Error("The structured request timed out after 600 s.")] });
    const task = await finished(start({ llm }));
    assert.equal(task.state, "failed");
    assert.equal(task.error, "The structured request timed out after 600 s.");
    assert.deepEqual(task.files, []);
  });
});

describe("the fit check the apply pipeline shares (loadContext, analyzeFit, fitGate)", () => {
  const options = (resume = resumeDocx(), name = "Alex Resume.docx") => ({
    docs: { resume: { name, b64: resume.toString("base64") } }, profile: {}, applicant: {}, skillFacts: [], prefs: {}
  });
  const noLink = { id: "j1", company: "Beta Foods", role: "Process Engineer", loc: "Richmond, VA", fit: "Owns filler recipes." };
  const withWait = (task, answers) => { task.asked = []; task.wait = async (type, payload) => { task.asked.push({ type, ...payload }); return answers.shift(); }; return task; };

  test("with the server context second, like every pipeline", async () => {
    const llm = fakeLlm({ tailor: [analysis(3), analysis(8)] });
    const ctx = { llm, fetch: fakeFetch() };
    const task = withWait(bareTask({ kind: "apply", job: noLink, options: options() }), [{ decision: "note", note: "I ran bottling at Gamma." }]);
    const loaded = await loadContext(task, ctx, { requireDocx: false });
    assert.ok(loaded.resume);
    assert.equal(loaded.posting.ok, false);
    const first = await analyzeFit(task, ctx, loaded);
    assert.equal(first.fit.score, 3);
    const gate = await fitGate(task, ctx, loaded, first);
    assert.equal(gate.decision, "proceed");
    assert.equal(gate.analysis.fit.score, 8);
    assert.equal(task.asked[0].mode, "apply");
    assert.equal(loaded.newFacts.length, 1);
    assert.equal(task.costUsd, 0.5);
    assert.deepEqual(llm.calls.map(c => c.stage), ["tailor", "tailor"]);
  });

  test("with no server context passed to fitGate — the loaded context remembers it", async () => {
    const llm = fakeLlm({ tailor: [analysis(3), analysis(2)] });
    const ctx = { llm, fetch: fakeFetch() };
    const task = withWait(bareTask({ kind: "apply", job: noLink, options: options() }), [{ decision: "note", note: "n" }, { decision: "tailor-only" }]);
    const loaded = await loadContext(task, { requireDocx: false }, ctx);
    const gate = await fitGate(task, loaded, await analyzeFit(task, loaded, "extra words"));
    assert.equal(gate.decision, "tailor-only");
    assert.ok(llm.calls[0].prompt.endsWith("THE CANDIDATE ADDS: extra words"));
    assert.equal(task.asked[1].again, true);
    // The remembered context does not travel with a copy or a printout of `loaded`.
    assert.equal(Object.keys(loaded).includes("ctx"), false);
    assert.doesNotThrow(() => JSON.stringify(loaded));
  });

  test("a resume that is not a Word file is fine for a fit check, and an error only when it must be edited", async () => {
    const pdf = Buffer.from("%PDF-1.7 not a zip");
    const ctx = { llm: fakeLlm(), fetch: fakeFetch() };
    const task = bareTask({ kind: "apply", job: noLink, options: { ...options(pdf, "Resume.pdf"), docs: { resume: { name: "Resume.pdf", b64: pdf.toString("base64") }, cv: { name: "CV.pdf", b64: pdf.toString("base64") } } } });
    const loaded = await loadContext(task, ctx, { requireDocx: false });
    assert.equal(loaded.resume, null);
    assert.equal(loaded.cv, null);
    assert.equal(loaded.resumeSrc.name, "Resume.pdf");
    // It is not read at all (only a Word file can be), so the warning must not
    // claim it was used.
    assert.ok(loaded.warnings.includes('"CV.pdf" isn\'t a .docx, so it couldn\'t be read and was left out.'), loaded.warnings.join("\n"));
    await assert.rejects(() => loadContext(task, ctx), /"Resume\.pdf" isn't a Word \(\.docx\) file/);
    await assert.rejects(() => loadContext(task, ctx, { requireDocx: true }), /isn't a Word/);
  });

  test("the posting is fetched through the server's fetch, under the task's signal", async () => {
    const seen = [];
    const fetch = fakeFetch((url, init) => { seen.push(init.signal); return reply(200, postingPage(), { url }); });
    const task = bareTask({ kind: "apply", job: { ...noLink, link: LINK }, options: options() });
    const loaded = await loadContext(task, { llm: fakeLlm(), fetch }, { requireDocx: false });
    assert.equal(loaded.posting.ok, true);
    assert.deepEqual(fetch.calls, [LINK]);
    assert.ok(seen[0] instanceof AbortSignal);
    task.ac.abort();
    await assert.rejects(() => loadContext(task, { llm: fakeLlm(), fetch }, { requireDocx: false }));
    assert.equal(fetch.calls.length, 1);
  });

  test("called without any way to reach the model, it says what is missing", async () => {
    const task = bareTask({ kind: "apply", job: noLink, options: options() });
    const loaded = await loadContext(task, { requireDocx: false });
    await assert.rejects(() => analyzeFit(task, loaded), /analyzeFit needs the server context/);
    await assert.rejects(() => analyzeFit(task, { llm: fakeLlm() }), /needs what loadContext returned/);
    await assert.rejects(() => fitGate(task, { llm: fakeLlm() }, loaded), /needs the analysis/);
  });
});
