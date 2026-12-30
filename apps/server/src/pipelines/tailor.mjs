// Tailor pipeline: posting + resume/CV → fit analysis → (low-fit check,
// questions) → edit plan → honesty verification → tailored .docx files.
//
//   read posting ─► analyse fit ─► fit too low? ─ask─► questions? ─ask─►
//   plan edits ─► check every new sentence (code) ─► audit (model) ─►
//   apply to the original .docx ─► preview + change log
//
// The output is a DRAFT. The app stores it and shows the change log; nothing
// reaches an employer until the candidate approves (or has said they don't
// want to review). The fit step is exported so applying with ORIGINAL
// documents gets the same "this looks like a weak match — still apply?" check.
//
// Every model step here is stage
// "tailor" (llm.mjs); which model that is, is the user's choice in Settings.
//
// TWO THINGS ARE CALLED "CONTEXT" HERE, so they have two names:
//   ctx    — the server context every pipeline receives (llm, fetch, now, …)
//   loaded — what loadContext() read for this one task: the posting, the
//            parsed documents, the confirmed facts, the warnings so far
import { S } from "@job-hound/agent-runtime";
import { parseDocx, applyEdits, buildDocx, buildLetterDocx, previewHtml, listForModel, docText, textLength } from "../domain/docx.mjs";
import { buildCorpus, checkText, describeIssues } from "../domain/truth.mjs";
import { fetchPosting } from "../domain/posting.mjs";
import { boardByName } from "../domain/boards.mjs";
import { toMs } from "../domain/clock.mjs";
import { ANALYZE_SYSTEM, PLAN_SYSTEM, COVER_RULES, AUDIT_SYSTEM } from "../domain/prompts.mjs";
import { slug, localDay } from "../tasks/engine.mjs";
import { fillInputs, DOCUMENTS_PLACE } from "./inputs.mjs";

// ---------- schemas ----------
const ANALYSIS_SCHEMA = S.obj({
  fit: S.obj({
    score: S.num("1-10, qualifications only"),
    verdict: S.enumOf(["strong", "good", "stretch", "weak"]),
    summary: S.str("one sentence"),
    strengths: S.arr(S.str(), "short phrases, each ending with evidence ids in brackets"),
    gaps: S.arr(S.str(), "short phrases"),
    dealbreakers: S.arr(S.str(), "hard requirements the candidate clearly does not meet (degree, license, clearance, years); empty if none")
  }),
  requirements: S.arr(S.obj({
    text: S.str(), kind: S.enumOf(["must", "nice"]),
    met: S.enumOf(["yes", "partial", "no", "unknown"]), evidence: S.arr(S.str())
  })),
  questions: S.arr(S.obj({
    id: S.str("q1, q2, …"), topic: S.str("the skill or experience, 1-4 words"),
    question: S.str(), why: S.str("what the answer changes"), options: S.arr(S.str())
  })),
  keywords: S.arr(S.str()),
  comment: S.str()
});

const EDIT = S.obj({
  op: S.enumOf(["rewrite", "insert", "remove", "reorder", "move-section", "remove-section"]),
  p: S.str(), after: S.str(), like: S.str(), ps: S.arr(S.str()),
  section: S.str(), before: S.str(), text: S.str(), why: S.str(), evidence: S.arr(S.str())
});
const PLAN_SCHEMA = S.obj({
  strategy: S.str("2-3 sentences: what this tailoring emphasises and why"),
  resume: S.obj({ edits: S.arr(EDIT) }),
  cv: S.obj({ edits: S.arr(EDIT) }),
  cover: S.obj({
    greeting: S.str(), closing: S.str("the sign-off line only, such as \"Sincerely,\": no sentence, and no name (the candidate's name is added under it)"),
    paragraphs: S.arr(S.obj({ text: S.str(), evidence: S.arr(S.str()) }))
  })
});
const AUDIT_SCHEMA = S.obj({
  items: S.arr(S.obj({ ref: S.str(), ok: S.bool(), issue: S.str(), fix: S.str() }))
});

// ---------- helpers ----------
function decodeDoc(d) {
  if (!d?.b64) return null;
  return { name: d.name || "document.docx", buf: Buffer.from(d.b64, "base64") };
}

const isDocxName = name => /\.docx$/i.test(String(name || "").trim());

const factsList = facts => (facts || []).map((f, i) => `F${i + 1} [${f.answer}] ${f.topic}${f.detail ? ` — ${f.detail}` : ""}`).join("\n");

// Work authorization and clearance belong in here: without them the agent
// (rightly) asks "do you meet the ITAR requirement?" on every posting that names export rules.
const profileBrief = (p = {}, a = {}) => JSON.stringify({
  target_titles: p.target_titles, seniority: p.seniority, industries: p.industries,
  core_skills: p.core_skills, software: p.software, notes: p.notes,
  clearance: p.clearance, based_in: p.based_in, open_to_relocation: p.open_to_relocation,
  ...(a.workAuth ? { work_authorization: a.workAuth } : {}),
  ...(a.sponsorship ? { needs_sponsorship: a.sponsorship } : {})
});

const displayName = (kind, job, applicant) => {
  const who = (applicant?.name || "").trim();
  const what = { resume: "Resume", cv: "CV", cover: "Cover letter" }[kind];
  const co = (job.company || "").replace(/[\\/:*?"<>|]+/g, "").slice(0, 40);
  return `${who ? who + " - " : ""}${what} - ${co}.docx`;
};
const clampFit = a => { a.fit.score = Math.max(1, Math.min(10, Math.round(Number(a.fit.score) || 1))); a.fit.dealbreakers ||= []; return a; };

const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
// The server's clock in whatever form it was given (a function, a Date, a
// count of milliseconds), read by the domain's own rule (domain/clock.mjs).
const clockOf = ctx => new Date(toMs(ctx?.now));

// The folder the tailored files are filed under (tailored/<folder>/ in the
// documents store). The app may name it, so a revision lands beside the first
// attempt — but only a name that is one plain folder: anything else the
// documents store would refuse, and the files would be filed nowhere. That
// includes the names Windows keeps for devices ("CON", "nul.txt"), which the
// store refuses on every platform (core/documents.mjs RESERVED).
// Exported because the apply pipeline files its screenshots and its record
// under the same folder name, and must judge that name by the same rule.
const DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)$/i;
export const plainFolder = name => (typeof name === "string" && /^[A-Za-z0-9_][A-Za-z0-9_. -]{0,118}$/.test(name) && !/[. ]$/.test(name) &&
  !DEVICE.test(name.split(".")[0].replace(/ +$/, "")) ? name : "");

// ---------- the letter's greeting and closing ----------
// The planner writes these too, and the sentence checks (truth.mjs) cannot
// judge them: every word of "Dear Hiring Manager," is capitalised, so they
// would flag the most ordinary greeting there is. So they have a rule of their
// own. A greeting that names a person is never used — the planner cannot know
// who will read the letter, and "Dear Dr. Chen," to the wrong reader is worse
// than none. Nor is a greeting or closing with a figure or a name that neither
// the posting nor the candidate's documents contain. Either falls back to the
// standard one, and the change log says so.
const DEFAULT_GREETING = "Dear Hiring Team,";
const DEFAULT_CLOSING = "Sincerely,";
// Words that address no one in particular and claim nothing.
const GREETING_WORDS = new Set(("dear hello hi greetings good morning afternoon to whom it may concern sir madam or and the of at for all " +
  "hiring manager managers team teams recruiting recruiter recruiters recruitment talent acquisition people human resources hr " +
  "search selection committee panel members member department group staff office colleagues").split(" "));
const CLOSING_WORDS = new Set(("sincerely yours truly faithfully cordially respectfully regards best kind kindest warm warmest warmly " +
  "with many thanks thank you again for your time and consideration appreciation gratitude all the very looking forward to hearing from cheers").split(" "));
// The last word of a greeting addressed to a group: the words just before it
// may be that group's own name ("Dear Bottling group,"), if the posting has them.
const GROUP_WORDS = new Set("team teams department group committee panel staff office division lab laboratory".split(" "));
// Words that join, never name: they end a group's name, read backwards.
const JOINING = new Set("the of at and for to or".split(" "));
// A title in front of a name: whoever follows is a person.
const HONORIFIC = /^(mr|mrs|ms|miss|mx|dr|prof|professor)$/i;
const wordsOf = text => String(text || "").match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) || [];
const hasFigure = word => /\p{N}/u.test(word);

/**
 * Is this greeting (or closing) safe to print as written?
 * @param {string} text
 * @param {"greeting"|"closing"} part
 * @param {{known: Set<string>, own: Set<string>}} words  lower-case words of
 *        the posting and the documents (known), and of the employer's name
 *        and the role's title (own)
 * @returns {string} "" when it may be used, otherwise why not (a sentence)
 */
function letterLineProblem(text, part, { known, own }) {
  const words = wordsOf(text);
  const low = words.map(w => w.toLowerCase());
  const label = `The letter's ${part} "${text}"`;
  const standard = part === "greeting" ? "the standard greeting" : "the standard closing";
  if (low.some((w, i) => hasFigure(words[i]) && !known.has(w))) return `${label} had a figure that isn't in the posting or your documents, so ${standard} was used.`;
  if (part === "closing") {
    if (low.some(w => !CLOSING_WORDS.has(w) && !known.has(w))) return `${label} had a name that isn't in the posting or your documents, so ${standard} was used.`;
    return "";
  }
  if (words.some(w => HONORIFIC.test(w))) return `${label} named a person, and who will read the letter can't be checked, so ${standard} was used.`;
  // The name of the group it is addressed to, read backwards from the last
  // group word up to the first joining word: those words may come from the
  // posting ("Quality"). Every other word must address no one in
  // particular, or be the employer's or the role's own.
  const groupAt = low.findLastIndex(w => GROUP_WORDS.has(w));
  const groupName = new Set();
  for (let i = groupAt - 1; i >= 0 && !JOINING.has(low[i]) && !["dear", "hello", "hi", "to"].includes(low[i]); i--) groupName.add(i);
  for (const [i, w] of low.entries()) {
    if (GREETING_WORDS.has(w) || own.has(w)) continue;
    if (groupName.has(i) && known.has(w)) continue;
    return known.has(w)
      ? `${label} named a person, and who will read the letter can't be checked, so ${standard} was used.`
      : `${label} had a name that isn't in the posting or your documents, so ${standard} was used.`;
  }
  return "";
}

/**
 * The closing without the candidate's own name at its end. The name is printed
 * under every closing, so a planner that signs the letter too would have it
 * signed twice.
 * @param {string} closing
 * @param {string} name  the candidate's name as it will be printed
 */
function withoutSignature(closing, name) {
  const own = new Set(wordsOf(name).map(w => w.toLowerCase()));
  const parts = String(closing || "").trim().split(/(\s+)/);
  const isName = part => { const ws = wordsOf(part); return ws.length > 0 && ws.every(w => own.has(w.toLowerCase())); };
  while (parts.length && (!parts.at(-1).trim() || isName(parts.at(-1)))) parts.pop();
  return parts.join("").trim();
}

// ---------- who is who among the arguments ----------
// loadContext, analyzeFit and fitGate are also called by the apply pipeline,
// which was written at the same time as this file. Their documented shapes put
// the server context second, like every pipeline:
//     loadContext(task, ctx, { requireDocx })
//     analyzeFit(task, ctx, loaded, extra)
//     fitGate(task, ctx, loaded, analysis)
// The shorter shapes — the same calls without ctx — work too, because what
// loadContext returns remembers the ctx it was given. So the arguments are
// told apart by what they are, not by where they stand.
const isLoaded = v => isObject(v) && typeof v.material === "function" && Array.isArray(v.newFacts);
const isCtx = v => isObject(v) && !isLoaded(v) &&
  (typeof v.llm?.structured === "function" || typeof v.fetch === "function" || isObject(v.store) || isObject(v.documents));

function sortArgs(args) {
  const loaded = args.find(isLoaded) || null;
  const ctx = args.find(isCtx) || loaded?.ctx || null;
  const rest = args.filter(a => a !== loaded && a !== ctx);
  return { ctx, loaded, rest };
}

function needLlm(ctx, who) {
  if (typeof ctx?.llm?.structured !== "function") {
    throw new TypeError(`${who} needs the server context (ctx.llm): pass ctx as the second argument.`);
  }
  return ctx.llm;
}

// Cancel only ASKS a model step to stop: the runtime lets a provider that is
// already answering finish within a short grace, so a step can come back after
// the user pressed Cancel. Checked after every step, so a cancelled run never
// goes on to the next one — and never files tailored documents nobody wants.
const stopIfCancelled = task => task.signal?.throwIfAborted();

// ---------- shared: context, analysis, the low-fit gate ----------
/**
 * Read the posting and the candidate's documents.
 * @param {object} task
 * @param {object} ctx   the server context (fetch for the posting; llm for the steps that follow)
 * @param {{requireDocx?: boolean}} [opts]  tailoring needs an editable .docx;
 *        a fit check before applying can live without one.
 */
export async function loadContext(task, ...args) {
  const { ctx, rest } = sortArgs(args);
  const { requireDocx = true } = rest.find(isObject) || {};
  const o = task.options;
  const job = o.job || {};
  const warnings = [];
  task.setPhase("reading", `Reading the posting${job.link ? "" : " (no link — using the tracker's summary)"}…`);
  let posting = { ok: false, text: "" };
  // `board` lets a Greenhouse req shown on the employer's own site (…?gh_jid=)
  // be read through its board; for every other link it changes nothing.
  if (job.link) posting = await fetchPosting(job.link, { fetch: ctx?.fetch, signal: task.signal, board: boardByName(job.company) });
  if (posting.ok) task.log(`Read ${posting.text.length.toLocaleString()} characters of the posting (${posting.source}).`);
  else {
    task.log(`Couldn't read the posting${posting.error ? ` (${posting.error})` : ""} — working from the tracker's summary.`);
    warnings.push("The posting itself couldn't be read, so this used the tracker's summary of the role. Check it against the real posting.");
  }
  const postingText = posting.ok ? posting.text : [
    `${job.role} at ${job.company} (${job.loc || "location n/a"})`,
    job.fit ? `Summary: ${job.fit}` : "",
    job.tech?.length ? `Skills mentioned: ${job.tech.join(", ")}` : "",
    job.level ? `Level: ${job.level}` : ""
  ].filter(Boolean).join("\n");

  const resumeSrc = decodeDoc(o.docs?.resume), cvSrc = decodeDoc(o.docs?.cv);
  if (!resumeSrc) throw new Error(`No resume was sent. Upload one in ${DOCUMENTS_PLACE} and mark it as your resume.`);
  let resume = null, cv = null;
  // Whatever the reader throws for a file it can't open is told to the person
  // in one plain sentence. The reader's `code` (domain/zip.mjs
  // UnreadableDocument) says which case it is: a password and a file that
  // unpacks to far too much are not "damaged", and saving the file again would
  // not help. Otherwise a file NAMED .docx that won't open is damaged, and
  // anything else is simply not a Word file.
  try { resume = parseDocx(resumeSrc.buf, "R"); }
  catch (err) {
    if (requireDocx && err?.code === "LOCKED") throw new Error(`"${resumeSrc.name}" is password-protected, so Job Hound can't open it. Save a copy without the password and upload that in ${DOCUMENTS_PLACE}.`);
    if (requireDocx && err?.code === "TOO_BIG") throw new Error(`"${resumeSrc.name}" couldn't be opened. ${err.message}`);
    if (requireDocx && isDocxName(resumeSrc.name)) throw new Error(`"${resumeSrc.name}" couldn't be opened as a Word document. It may be damaged: open it in Word, save it again and upload that copy in ${DOCUMENTS_PLACE}.`);
    if (requireDocx) throw new Error(`"${resumeSrc.name}" isn't a Word (.docx) file. Tailoring edits your resume in place to keep its layout, so it needs the .docx — upload that version in ${DOCUMENTS_PLACE}.`);
  }
  if (cvSrc) {
    // A CV that can't be read is not shown to any step, so the warning says
    // it was left out rather than that it was used.
    try { cv = parseDocx(cvSrc.buf, "C"); }
    catch (err) {
      warnings.push(err?.code === "LOCKED"
        ? `"${cvSrc.name}" is password-protected, so it was left out. Save a copy without the password and upload that.`
        : err?.code === "TOO_BIG"
          ? `"${cvSrc.name}" was left out. ${err.message}`
          : isDocxName(cvSrc.name)
            ? `"${cvSrc.name}" couldn't be opened as a Word document, so it was left out. It may be damaged: save it again from Word and upload that copy.`
            : `"${cvSrc.name}" isn't a .docx, so it couldn't be read and was left out.`);
    }
  }
  const facts = [...(o.skillFacts || [])];
  const material = () => [
    resume ? `RESUME (${resumeSrc.name}):\n${listForModel(resume)}` : "",
    cv ? `CV (${cvSrc.name}):\n${listForModel(cv)}` : "",
    facts.length ? `CONFIRMED FACTS (the candidate's own answers):\n${factsList(facts)}` : "",
    `SEARCH PROFILE: ${profileBrief(o.profile, o.applicant)}`
  ].filter(Boolean).join("\n\n");
  const loaded = { job, posting, postingText, resumeSrc, cvSrc, resume, cv, facts, warnings, material, newFacts: [] };
  // Remembered for analyzeFit and fitGate, but kept out of sight: nothing that
  // copies or prints `loaded` should drag the whole server along with it.
  Object.defineProperty(loaded, "ctx", { value: ctx, enumerable: false });
  return loaded;
}

/**
 * The fit analysis: one model step comparing the posting with the documents.
 * @param {object} task
 * @param {object} ctx     the server context
 * @param {object} loaded  what loadContext returned
 * @param {string} [extra] something the candidate added ("I did run EDM at …")
 */
export async function analyzeFit(task, ...args) {
  const { ctx, loaded, rest } = sortArgs(args);
  if (!loaded) throw new TypeError("analyzeFit needs what loadContext returned.");
  const llm = needLlm(ctx, "analyzeFit");
  const extra = rest.find(a => typeof a === "string") || "";
  task.setPhase("analyzing", "Comparing the posting with your background…");
  const { job } = loaded;
  const r = await llm.structured({
    stage: "tailor", step: "comparing",
    system: ANALYZE_SYSTEM,
    prompt: `JOB: ${job.role} — ${job.company}${job.loc ? ` (${job.loc})` : ""}\n\nPOSTING:\n${loaded.postingText}\n\n${loaded.material()}` +
      (extra ? `\n\nTHE CANDIDATE ADDS: ${extra}` : ""),
    schema: ANALYSIS_SCHEMA, override: task.options.model, signal: task.signal
  });
  task.costUsd += r.costUsd;
  stopIfCancelled(task);
  const a = clampFit(r.data);
  task.log(`Fit ${a.fit.score}/10 (${a.fit.verdict}): ${a.fit.summary}`);
  return a;
}

/**
 * The low-fit conversation. Below the candidate's bar (or with a dealbreaker)
 * the agent says so and asks: go ahead, tailor only, stop — or tell it what
 * it's missing, which re-runs the assessment with that context.
 * @param {object} task
 * @param {object} ctx       the server context
 * @param {object} loaded    what loadContext returned
 * @param {object} analysis  what analyzeFit returned
 * @returns {{analysis, decision: "proceed"|"tailor-only"|"stop"|"skip"}}
 */
export async function fitGate(task, ...args) {
  const { ctx, loaded, rest } = sortArgs(args);
  if (!loaded) throw new TypeError("fitGate needs what loadContext returned.");
  let analysis = rest.find(a => isObject(a) && isObject(a.fit));
  if (!analysis) throw new TypeError("fitGate needs the analysis analyzeFit returned.");
  const o = task.options;
  const threshold = Number(o.prefs?.lowFitThreshold) || 5;
  const low = a => a.fit.score < threshold || a.fit.dealbreakers.length > 0;
  if (!low(analysis) || o.ignoreLowFit) return { analysis, decision: "proceed" };
  task.setPhase("low-fit", `Fit is below your ${threshold}/10 bar — asking you how to proceed.`);
  let input = await task.wait("low-fit", { fit: analysis.fit, comment: analysis.comment, threshold, mode: o.mode || task.kind, requirements: analysis.requirements });
  if (input.decision === "note" && input.note) {
    const fact = { topic: `Note on ${loaded.job.company || "this role"}`, answer: "yes", detail: String(input.note).slice(0, 500), jobId: loaded.job.id, company: loaded.job.company };
    loaded.facts.push(fact);
    loaded.newFacts.push(fact);
    analysis = await analyzeFit(task, ctx, loaded, String(input.note));
    if (low(analysis)) {
      input = await task.wait("low-fit", { fit: analysis.fit, comment: analysis.comment, threshold, mode: o.mode || task.kind, requirements: analysis.requirements, again: true });
    } else input = { decision: "proceed" };
  }
  const decision = ["proceed", "tailor-only", "skip"].includes(input.decision) ? input.decision : "stop";
  return { analysis, decision };
}

// ---------- the tailoring pipeline ----------
export async function tailorPipeline(task, ctx) {
  await fillInputs(task, ctx);
  const o = task.options;
  const want = { resume: true, cv: false, cover: false, ...(o.want || {}) };
  const today = clockOf(ctx);
  task.outputFolder = plainFolder(o.folder) || `${localDay(today)}_${slug(o.job?.company)}_${slug(o.job?.role)}`;

  const loaded = await loadContext(task, ctx, { requireDocx: true });
  const { job, resume, cv, facts, warnings } = loaded;
  if (!cv) want.cv = false;

  // 1. fit, and the candidate's call if it's weak
  let analysis = await analyzeFit(task, ctx, loaded, o.note && !o.previous ? o.note : "");
  const gate = await fitGate(task, ctx, loaded, analysis);
  analysis = gate.analysis;
  if (gate.decision === "stop" || gate.decision === "skip") {
    return { outcome: gate.decision === "skip" ? "skipped" : "stopped", fit: analysis.fit, comment: analysis.comment, requirements: analysis.requirements, newFacts: loaded.newFacts };
  }

  // 2. clarifying questions
  const asked = (analysis.questions || []).slice(0, 5).filter(q => q && q.question);
  if (asked.length && !o.skipQuestions && o.prefs?.askQuestions !== false) {
    task.setPhase("questions", `${asked.length} question${asked.length > 1 ? "s" : ""} before I edit anything.`);
    const input = await task.wait("questions", { questions: asked, fit: analysis.fit });
    let n = 0;
    // The answers arrive from a client over HTTP: anything but a list of
    // answer objects counts as no answers, rather than ending the run with a
    // programming error the user cannot act on.
    for (const a of (Array.isArray(input?.answers) ? input.answers : [])) {
      if (!isObject(a)) continue;
      const q = asked.find(x => x.id === a.id);
      if (!q || !a.answer || a.answer === "skip") continue;
      const answer = /^no\b/i.test(a.answer) ? "no" : /some|bit|little|partial|exposure/i.test(a.answer) ? "some" : "yes";
      const fact = { topic: q.topic, answer, detail: [a.answer, a.detail].filter(Boolean).join(" — ").slice(0, 400), question: q.question, jobId: job.id, company: job.company };
      facts.push(fact);
      loaded.newFacts.push(fact);
      n++;
    }
    if (n) task.log(`Noted ${n} answer${n > 1 ? "s" : ""} — they'll be remembered for future roles.`);
  }

  // 3. plan
  task.setPhase("tailoring", "Planning edits…");
  const targets = [want.resume ? "resume" : "", want.cv ? "CV" : "", want.cover ? "cover letter" : ""].filter(Boolean).join(" + ");
  const prev = o.previous ? `\n\nREVISION — the candidate reviewed an earlier tailoring of these documents (strategy then: ${o.previous.strategy || "n/a"}). ` +
    `Their feedback: "${o.note || "(none)"}". Start again from the originals, keep what they liked, change what they asked.` : "";
  const planR = await ctx.llm.structured({
    stage: "tailor", step: "rewording",
    system: PLAN_SYSTEM + "\n\n" + COVER_RULES,
    prompt: `JOB: ${job.role} — ${job.company}\n\nPOSTING:\n${loaded.postingText}\n\n` +
      `ANALYSIS:\nrequirements: ${JSON.stringify(analysis.requirements)}\nkeywords: ${JSON.stringify(analysis.keywords)}\n\n` +
      `${loaded.material()}\n\nPRODUCE: ${targets}.` +
      `${want.resume ? "" : " resume.edits must be empty."}${want.cv ? "" : " cv.edits must be empty."}${want.cover ? "" : " cover.paragraphs must be empty."}` +
      (o.applicant?.name ? `\nCandidate name for the letter: ${o.applicant.name}` : "") + prev,
    schema: PLAN_SCHEMA, override: o.model, signal: task.signal
  });
  task.costUsd += planR.costUsd;
  stopIfCancelled(task);
  const plan = planR.data;
  task.log(`Strategy: ${plan.strategy}`);

  // 4. verify — code first, then the auditor
  task.setPhase("verifying", "Fact-checking every change against your documents…");
  const corpus = buildCorpus({
    texts: [docText(resume), cv ? docText(cv) : "", (o.profile?.core_skills || []).join(", "), (o.profile?.software || []).join(", ")],
    facts
  });
  const keywords = analysis.keywords || [];
  // A letter may name the employer, its products and the role (they're in the
  // posting); everything it says about the CANDIDATE must still be backed.
  const allowTerms = [loaded.postingText, job.company, job.role, job.loc].filter(Boolean).join("\n");
  const checkFor = (it, t) => checkText(t, corpus, { keywords, allowTerms: it.which === "cover" ? allowTerms : "" });
  const docsPlan = [
    ...(want.resume ? [["resume", resume, plan.resume?.edits || []]] : []),
    ...(want.cv ? [["cv", cv, plan.cv?.edits || []]] : [])
  ];
  const items = [];
  for (const [which, , edits] of docsPlan) {
    edits.forEach((e, i) => {
      if (e.op === "rewrite" || e.op === "insert") items.push({ ref: `${which}#${i}`, which, i, text: e.text, evidence: e.evidence, check: checkText(e.text, corpus, { keywords }) });
    });
  }
  const coverParas = want.cover ? (plan.cover?.paragraphs || []).filter(x => x.text?.trim()) : [];
  coverParas.forEach((c, i) => {
    const it = { ref: `cover#${i}`, which: "cover", i, text: c.text.replace(/\*\*/g, ""), evidence: c.evidence };
    it.check = checkFor(it, it.text);
    items.push(it);
  });

  const evidenceText = ids => (ids || []).map(id => {
    const src = id.startsWith("R") ? resume : id.startsWith("C") ? cv : null;
    if (src) return `${id}: ${src.paras.find(p => p.id === id)?.text || "(no such paragraph)"}`;
    if (id.startsWith("F")) { const f = facts[Number(id.slice(1)) - 1]; return f ? `${id}: ${f.topic} — ${f.detail || f.answer}` : `${id}: (no such fact)`; }
    return `${id}: (unknown id)`;
  }).join("\n");

  let verdicts = new Map();
  if (items.length) {
    const r = await ctx.llm.structured({
      stage: "tailor", step: "checking",
      system: AUDIT_SYSTEM,
      prompt: `FULL MATERIAL:\n${loaded.material()}\n\nITEMS TO CHECK:\n` + items.map(it =>
        `--- ${it.ref}\nNEW TEXT: ${it.text}\nCITED EVIDENCE:\n${evidenceText(it.evidence) || "(none cited)"}` +
        (it.check.ok ? "" : `\nAUTOMATED CHECK FLAGGED: ${describeIssues(it.check.issues)}`)).join("\n\n"),
      schema: AUDIT_SCHEMA, override: o.model, signal: task.signal
    });
    task.costUsd += r.costUsd;
    stopIfCancelled(task);
    verdicts = new Map((r.data.items || []).map(v => [v.ref, v]));
  }

  // Which flags are hard. Every resume / CV line is a claim about the
  // candidate, so a posting keyword there must be backed — always. A letter
  // also talks about the EMPLOYER ("your CNC-machined housings"), so there a
  // posting keyword is the auditor's call: it sees the flag and judges whether
  // it's a claim. Figures, unknown names and denied skills stay hard everywhere.
  const hardIssues = (it, check) => check.issues.filter(i => !(it.which === "cover" && i.type === "keyword"));
  const dropped = [], softened = [];
  for (const it of items) {
    const v = verdicts.get(it.ref);
    const hard = hardIssues(it, it.check);
    if (!hard.length && (!v || v.ok)) { it.final = it.text; continue; }
    // A resume or CV line can't hold a tab or a line break (applyEdits refuses
    // one), so such a fix is no fix: the item is dropped once, here, instead
    // of being listed as toned down and then dropped again by the editor.
    const fitsOneLine = it.which === "cover" || !/[\t\n]/.test(v?.fix || "");
    if (v?.fix && fitsOneLine && !hardIssues(it, checkFor(it, v.fix)).length) {
      softened.push({ ref: it.ref, from: it.text, to: v.fix, issue: (v.ok === false && v.issue) || describeIssues(hard) });
      it.final = v.fix;
      continue;
    }
    // Explain with the reason that actually decided it: the auditor's objection
    // if it objected, otherwise the automated check that failed.
    const reason = (v && v.ok === false && v.issue) || describeIssues(hard) || "not supported by your documents";
    dropped.push({ ref: it.ref, text: it.text, reason });
    it.final = null;
  }
  task.log(`${items.length} new sentence${items.length === 1 ? "" : "s"} checked: ${items.filter(i => i.final === i.text).length} passed, ${softened.length} toned down, ${dropped.length} dropped.`);

  // 5. apply + render
  task.setPhase("writing", "Writing your documents…");
  const changes = {};
  for (const [which, doc, edits] of docsPlan) {
    const finalEdits = edits.map((e, i) => {
      if (e.op !== "rewrite" && e.op !== "insert") return e;
      const it = items.find(x => x.which === which && x.i === i);
      return it?.final ? { ...e, text: it.final } : null;
    }).filter(Boolean);
    const res = applyEdits(doc, finalEdits);
    res.rejected.forEach(r => { if (r.reason !== "no change") dropped.push({ ref: `${which}:${r.edit.op}:${r.edit.p || r.edit.section || ""}`, text: r.edit.text || "", reason: r.reason }); });
    const before = textLength(doc.blocks), after = textLength(res.blocks);
    if (which === "resume" && after > before * 1.06) warnings.push(`The tailored resume is about ${Math.round((after / before - 1) * 100)}% longer than the original — check it still fits on one page.`);
    changes[which] = [...res.changed.entries()].map(([id, c]) => ({ id, ...c }));
    task.addFile({ name: displayName(which, job, o.applicant), kind: which, data: buildDocx(doc, res.blocks), label: which === "resume" ? "Tailored resume" : "Tailored CV" });
    task.addFile({ name: `${which}-preview.html`, kind: `${which}-preview`, mirror: false, label: "Preview",
      data: Buffer.from(previewHtml(res.blocks, res.changed, `${which === "resume" ? "Resume" : "CV"} — ${job.company}`)) });
  }

  let coverText = "";
  if (want.cover && coverParas.length) {
    const paras = coverParas.map((c, i) => items.find(x => x.which === "cover" && x.i === i)?.final).filter(Boolean);
    if (paras.length >= 2) {
      const date = today.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
      const name = o.applicant?.name || resume.paras.find(p => p.kind === "name")?.text || "";
      // The greeting and closing have a rule of their own (letterLineProblem).
      // What may appear in them: anything the posting or the documents say,
      // and the employer's and the role's own words.
      const lineWords = {
        known: new Set(wordsOf([loaded.postingText, docText(resume), cv ? docText(cv) : "", job.company, job.role, job.loc, name].join("\n")).map(w => w.toLowerCase())),
        own: new Set(wordsOf(`${job.company || ""} ${job.role || ""}`).map(w => w.toLowerCase()))
      };
      const checked = (proposed, part, standard) => {
        const text = String(proposed || "").trim();
        if (!text) return standard;
        const problem = letterLineProblem(text, part, lineWords);
        if (!problem) return text;
        softened.push({ ref: `cover:${part}`, from: text, to: standard, issue: problem });
        return standard;
      };
      const greeting = checked(plan.cover?.greeting, "greeting", DEFAULT_GREETING);
      const closing = checked(withoutSignature(plan.cover?.closing, name), "closing", DEFAULT_CLOSING);
      task.addFile({ name: displayName("cover", job, o.applicant), kind: "cover", label: "Cover letter",
        data: buildLetterDocx(resume, { date, greeting, paragraphs: paras, closing, name }) });
      coverText = [greeting, ...paras, closing, name].join("\n\n");
      const esc = t => t.replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
      task.addFile({ name: "cover-preview.html", kind: "cover-preview", mirror: false, label: "Preview",
        data: Buffer.from(`<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light"><title>Cover letter — ${esc(job.company || "")}</title><style>html{background:#fff}body{font:14px/1.6 Calibri,Arial,sans-serif;max-width:680px;margin:28px auto;padding:0 24px;color:#1d2433;background:#fff}</style>` +
          [date, greeting, ...paras, closing, name].map(t => `<p>${esc(t)}</p>`).join("")) });
    } else warnings.push("The cover letter didn't survive fact-checking with enough content to send — write it yourself or try again.");
  }

  const result = {
    outcome: "tailored",
    fit: analysis.fit, comment: analysis.comment, requirements: analysis.requirements, keywords,
    strategy: plan.strategy, changes, softened, dropped, warnings, newFacts: loaded.newFacts,
    coverText, postingSource: loaded.posting.ok ? loaded.posting.source : "summary",
    sources: { resume: loaded.resumeSrc.name, cv: loaded.cvSrc?.name || "" }
  };
  task.addFile({ name: "changes.json", kind: "changes", mirror: false, data: Buffer.from(JSON.stringify(result, null, 2)) });
  task.addFile({ name: "What changed.md", kind: "changes-md", data: Buffer.from(changeLog(job, result, localDay(today))) });
  return result;
}

// A human-readable record that lives next to the .docx files on disk.
function changeLog(job, r, day) {
  const L = [`# ${job.role} — ${job.company}`, "", `Tailored ${day} · fit ${r.fit.score}/10 (${r.fit.verdict})`, "", `**Strategy:** ${r.strategy}`, ""];
  for (const [which, list] of Object.entries(r.changes)) {
    L.push(`## ${which === "resume" ? "Resume" : "CV"}`, "");
    for (const c of list) {
      if (c.op === "rewrite") L.push(`- **Reworded** — ${c.why}`, `  - was: ${c.before}`, `  - now: ${c.after}`);
      else if (c.op === "insert") L.push(`- **Added** — ${c.why}`, `  - ${c.after}`);
      else if (c.op === "remove") L.push(`- **Removed** — ${c.why}`, `  - ${c.before}`);
      else L.push(`- **${c.op}** ${c.before} → ${c.after} — ${c.why}`);
    }
    L.push("");
  }
  if (r.softened.length) L.push("## Toned down by the fact-check", "", ...r.softened.map(s => `- ${s.issue}\n  - proposed: ${s.from}\n  - used: ${s.to}`), "");
  if (r.dropped.length) L.push("## Dropped by the fact-check", "", ...r.dropped.map(d => `- ${d.reason}${d.text ? `\n  - ${d.text}` : ""}`), "");
  if (r.warnings.length) L.push("## Check before sending", "", ...r.warnings.map(w => `- ${w}`), "");
  return L.join("\n");
}
