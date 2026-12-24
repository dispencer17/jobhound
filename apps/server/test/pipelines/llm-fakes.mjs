// Shared by the pipeline tests (llm-, inputs-, addrole-, tailor-, cleanup-).
// Not a test file itself (no ".test." in the name).
//
// What a test gets from setup(): a real store on an in-memory database, a real
// documents store and task engine in a temp folder, a frozen clock, a fake
// model layer that answers from a script and records what it was asked, and a
// fetch that only knows the pages the test gave it. No network, no model, no
// browser.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openDb, closeDb } from "../../src/core/db.mjs";
import { createStore } from "../../src/core/store.mjs";
import { createDocuments } from "../../src/core/documents.mjs";
import { resolvePaths, ensurePaths } from "../../src/core/paths.mjs";
import { createEngine } from "../../src/tasks/engine.mjs";
import { writeZip } from "../../src/domain/zip.mjs";

export const T0 = "2026-12-08T10:00:00.000Z";

/**
 * A stand-in for pipelines/llm.mjs. `script` is { stage: [answer, …] }: each
 * structured() call takes the next answer for its stage. An answer is the
 * data to return, a function of the request that returns the data, or an
 * Error to throw. Running out of answers fails the call, so a pipeline that
 * asks the model more often than the test expects is caught.
 */
export function fakeLlm(script = {}) {
  const queues = Object.fromEntries(Object.entries(script).map(([stage, answers]) => [stage, [...answers]]));
  const calls = [];
  return {
    calls,
    queues,
    async structured(req) {
      calls.push(req);
      req.signal?.throwIfAborted();
      const queue = queues[req.stage];
      if (!queue || !queue.length) throw new Error(`fake llm: nothing scripted for another "${req.stage}" call`);
      let answer = queue.shift();
      if (typeof answer === "function") answer = await answer(req);
      if (answer instanceof Error) throw answer;
      // A copy: the pipelines edit what they get back (clamping the score).
      return { data: structuredClone(answer), costUsd: 0.25, provider: "prov-a", model: "model-x" };
    }
  };
}

/** A fetch Response stand-in: the parts posting.mjs reads. */
export const reply = (status, body, { url = "" } = {}) => ({
  ok: status >= 200 && status < 300, status, url,
  json: async () => (typeof body === "string" ? JSON.parse(body) : body),
  text: async () => (typeof body === "string" ? body : JSON.stringify(body))
});

/** A fetch that answers from `route(url)` (nothing → 404) and records every URL asked for. */
export function fakeFetch(route = () => undefined) {
  const calls = [];
  const f = async (url, init = {}) => {
    url = String(url);
    calls.push(url);
    init.signal?.throwIfAborted();
    return (await route(url, init)) || reply(404, "not found");
  };
  f.calls = calls;
  return f;
}

export function setup({ llm = fakeLlm(), fetch = fakeFetch(), start = T0 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jh-"));
  const paths = ensurePaths(resolvePaths(root));
  const db = openDb(":memory:");
  const clock = { ms: Date.parse(start) };
  const now = () => new Date(clock.ms);
  const logged = [];
  const log = line => logged.push(String(line));
  const store = createStore(db, { now, log });
  const documents = createDocuments(paths.documents, { now });
  const engine = createEngine({ store, documents, paths, now, log });
  const ctx = { paths, store, documents, engine, llm, log, now, fetch };
  engine.setContext(ctx);

  return {
    root, paths, db, store, documents, engine, clock, now, logged, llm, fetch, ctx,
    /** Start a task through the real engine, as the HTTP route would. */
    run: (kind, pipeline, { job, options } = {}) => engine.start(kind, { job, options }, pipeline),
    // Flush first so no timer writes to a closed database, and close the
    // database before deleting: Windows refuses to delete an open file.
    close() {
      for (const task of engine.list()) task.cancel();
      engine.flush();
      closeDb(db);
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

/** Wait (in event-loop turns, not wall time) until `check()` is truthy. */
export async function until(check, what = "condition") {
  for (let i = 0; i < 2000; i++) {
    if (check()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Wait until the task has stopped (done, failed or cancelled) and return it. */
export async function finished(task) {
  await until(() => ["done", "failed", "cancelled"].includes(task.state), `task ${task.id} to end (it is ${task.state})`);
  return task;
}

/** A stand-in Task for tests that call one function directly, without the engine. */
export function bareTask({ kind = "tailor", job = {}, options = {} } = {}) {
  const lines = [];
  const ac = new AbortController();
  return {
    kind, job, options: { job, ...options }, lines, costUsd: 0, phase: "", signal: ac.signal, ac,
    log(line) { lines.push(line); },
    setPhase(phase, line) { this.phase = phase; if (line) lines.push(line); }
  };
}

// ---------- a real .docx, built the way Word writes a one-page resume ----------
// Bold ALL-CAPS headings, skills lines with a bold lead-in run, a role header
// with a right-aligned date on a positional tab, bullets split into several
// runs. No personal data.
const B = "<w:rPr><w:b/><w:bCs/></w:rPr>";
const LEAD = '<w:rPr><w:b/><w:color w:val="1F3864"/></w:rPr>';
const p = (inner, ppr = "") => `<w:p w14:paraId="1A2B3C4D" w14:textId="77777777">${ppr ? `<w:pPr>${ppr}</w:pPr>` : ""}${inner}</w:p>`;
const r = (text, rpr = "", attrs = "") => `<w:r${attrs}>${rpr}<w:t xml:space="preserve">${text}</w:t></w:r>`;
const bullet = '<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>';
const ptab = '<w:r><w:ptab w:relativeTo="margin" w:alignment="right" w:leader="none"/></w:r>';
const sect = '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080"/></w:sectPr>';

// A fixed DOS time stamp (2026-12-08 10:00:00) on every entry: without one,
// writeZip stamps the current time, and two builds a second apart differ in
// bytes — which made "the original is untouched" fail now and then.
const STAMP = { time: 10 << 11, date: ((2026 - 1980) << 9) | (12 << 5) | 8 };

function docx(paragraphs) {
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w:body>${paragraphs.join("")}${sect}</w:body></w:document>`;
  return writeZip([
    { name: "[Content_Types].xml", data: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>' },
    { name: "_rels/.rels", data: '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>' },
    { name: "word/document.xml", data: xml },
    { name: "word/styles.xml", data: '<?xml version="1.0"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>' }
  ].map(e => ({ ...e, ...STAMP })));
}

// The paragraph ids parseDocx gives these lines (prefix R) are in RESUME_IDS.
export const resumeDocx = () => docx([
  p(r("Alex Q. Sample", B)),                                                             // R0  name
  p(r("Process Engineer  ·  Pasteurization &amp; Packaging")),                               // R1  headline
  p(r("Columbus, OH  ·  (555) 010-0199  ·  alex@example.com")),                            // R2  contact
  p(r("SUMMARY", B)),                                                                    // R3
  p(r("Process engineer with five years of pasteurization and filling line work.")),      // R4  summary
  p(r("TECHNICAL SKILLS", B)),                                                           // R5
  p(r("Processing: ", LEAD) + r("CIP; pasteurization; HACCP")),                              // R6  skills
  p(r("Software: ", LEAD) + r("Minitab, SQL") + r(", Excel", "", ' w:rsidR="00D3497F"')), // R7  skills
  p(r("EXPERIENCE", B)),                                                                 // R8
  p(r("Process Engineer — Acme Foods", B) + ptab + r("2022 – Present", B)),                // R9  entry
  p(r("Columbus, OH")),                                                                    // R10 meta
  p(r("Cut CIP cycle time by 25% across ") + r("five", "", ' w:rsidR="00ABCDEF"') + r(" lines by redesigning the caustic wash."), bullet), // R11
  p(r("Ran a 12-run DOE on pasteurizer time and temperature; it became the plant standard."), bullet),  // R12
  p(r("Trained four technicians on SPC charts."), bullet),                               // R13
  p(r("EDUCATION", B)),                                                                  // R14
  p(r("B.S., Food Science — State University", B) + ptab + r("2015 – 2019", B))               // R15
]);
export const RESUME_IDS = { headline: "R1", summary: "R4", defects: "R11", doe: "R12", training: "R13" };

export const cvDocx = () => docx([
  p(r("Alex Q. Sample", B)),                                                             // C0
  p(r("Curriculum Vitae  ·  Food Science")),                                               // C1
  p(r("RESEARCH", B)),                                                                   // C2
  p(r("Graduate Assistant — State University", B) + ptab + r("2019 – 2021", B)),        // C3
  p(r("Built a shelf-life model for cold-pressed juices."), bullet),               // C4
  p(r("Wrote the SPC control plan used on two filling lines."), bullet)                    // C5
]);

/** A posting page long enough for posting.mjs to accept as readable text. */
export const postingPage = (body = "") => `<html><body><main><h1>Process Engineer</h1>
<p>Beta Foods makes cold-pressed juices and teas. We are hiring a Process Engineer for our filling line in Richmond, VA.</p>
<ul><li>Own filler recipes and CIP cycles across several lines.</li>
<li>Run designed experiments (DOE) and statistical process control (SPC).</li>
<li>Work with technicians, quality and maintenance teams every day.</li></ul>
<p>Requirements: a degree in food science or chemical engineering and three or more years in pasteurization or aseptic filling.
Experience with Python or JMP for data analysis is a plus. This is an onsite role with rotating coverage of the line.</p>
${body}</main></body></html>`;
