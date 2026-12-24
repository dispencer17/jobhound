// pipelines/inputs.mjs — what a task is given when it was started without its
// documents, profile, applicant details, confirmed facts or preferences.
//
// Run: node --test "apps/server/test/pipelines/inputs-*.test.mjs"
import fs from "node:fs";
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";

import { fillInputs, sourceFiles, liveFacts } from "../../src/pipelines/inputs.mjs";
import { setup, bareTask } from "./llm-fakes.mjs";

let env;
afterEach(() => { env?.close(); env = null; });

// Save a document and give it a known age: listings are newest first, and
// "the newest one whose name fits" is part of the rule under test.
function put(name, text, at) {
  env.documents.put(name, Buffer.from(text));
  if (at) { const when = new Date(at); fs.utimesSync(env.documents.resolve(name), when, when); }
}
const b64 = text => Buffer.from(text).toString("base64");

describe("sourceFiles: which upload is the resume, which the CV", () => {
  test("the file the user marked in Settings wins over every name rule", () => {
    env = setup();
    put("Resume v3.docx", "new", "2026-12-01T00:00:00Z");
    put("Old one.pdf", "old", "2026-01-01T00:00:00Z");
    put("Academic CV.docx", "cv", "2026-11-01T00:00:00Z");
    put("Long form.docx", "long", "2026-02-01T00:00:00Z");
    const src = sourceFiles(env.documents, { sources: { resume: "Old one.pdf", cv: "Long form.docx" } });
    assert.equal(src.resume, "Old one.pdf");
    assert.equal(src.cv, "Long form.docx");
    assert.equal(src.files.length, 4);
  });

  test("a marked file that is no longer there falls back to the name rules", () => {
    env = setup();
    put("My Resume.docx", "r");
    put("My CV.docx", "c");
    const src = sourceFiles(env.documents, { sources: { resume: "Deleted.docx", cv: "Gone.docx" } });
    assert.deepEqual([src.resume, src.cv], ["My Resume.docx", "My CV.docx"]);
  });

  test("by name: resume / résumé, and CV / curriculum / vitae as whole words", () => {
    env = setup();
    put("Alex Résumé 2026.docx", "r");
    put("Curriculum Vitae.docx", "c");
    put("Discovery notes.docx", "n");          // "cv" inside a word is not a CV
    put("Transcript.pdf", "t");
    const src = sourceFiles(env.documents, {});
    assert.deepEqual([src.resume, src.cv], ["Alex Résumé 2026.docx", "Curriculum Vitae.docx"]);
  });

  test("a .docx is preferred over a newer PDF, because tailoring edits the Word file", () => {
    env = setup();
    put("Resume.pdf", "pdf", "2026-12-05T00:00:00Z");
    put("Resume.docx", "docx", "2026-06-01T00:00:00Z");
    put("CV.pdf", "pdf", "2026-12-05T00:00:00Z");
    put("CV.docx", "docx", "2026-06-01T00:00:00Z");
    const src = sourceFiles(env.documents, {});
    assert.deepEqual([src.resume, src.cv], ["Resume.docx", "CV.docx"]);
  });

  test("among files of the same type the newest wins", () => {
    env = setup();
    put("Resume v1.docx", "1", "2026-03-01T00:00:00Z");
    put("Resume v3.docx", "3", "2026-11-01T00:00:00Z");
    put("Resume v2.docx", "2", "2026-07-01T00:00:00Z");
    assert.equal(sourceFiles(env.documents, {}).resume, "Resume v3.docx");
  });

  test("tailored copies in tailored/<role>/ are never taken for an original", () => {
    env = setup();
    put("tailored/2026-12-01_acme_engineer/Alex - Resume - Acme.docx", "tailored");
    const none = sourceFiles(env.documents, {});
    assert.deepEqual([none.resume, none.cv, none.files.length], ["", "", 0]);
    put("Base Resume.docx", "base", "2026-01-01T00:00:00Z");
    assert.equal(sourceFiles(env.documents, {}).resume, "Base Resume.docx");
  });

  test("an empty documents folder, and preferences of any shape, give empty names", () => {
    env = setup();
    for (const prefs of [undefined, null, {}, { sources: null }, { sources: "Resume.docx" }, "x"]) {
      assert.deepEqual(sourceFiles(env.documents, prefs), { files: [], resume: "", cv: "" });
    }
  });
});

describe("liveFacts: the confirmed facts as the pipelines read them", () => {
  test("newest first, deleted ones dropped, only topic / answer / detail kept", () => {
    const facts = liveFacts({ items: {
      f1: { id: "f1", topic: "EDM", answer: "yes", detail: "ran EDM at Acme", question: "Have you used EDM?", company: "Acme", at: "2026-10-01", updatedAt: "x" },
      f2: { id: "f2", topic: "Clearance", answer: "no", at: "2026-11-15" },
      f3: { id: "f3", deleted: true, updatedAt: "x" },
      f4: { id: "f4", topic: "Refractometry", answer: "some", detail: "", at: "2026-09-01" }
    } });
    assert.deepEqual(facts, [
      { topic: "Clearance", answer: "no", detail: "" },
      { topic: "EDM", answer: "yes", detail: "ran EDM at Acme" },
      { topic: "Refractometry", answer: "some", detail: "" }
    ]);
  });

  test("a row of any other shape is no facts, not an error", () => {
    for (const row of [undefined, null, {}, { items: null }, { items: [] }, { items: { a: null, b: "x", c: { answer: "yes" } } }, "x"]) {
      assert.deepEqual(liveFacts(row), []);
    }
  });
});

describe("fillInputs: reads what the task was started without", () => {
  function seed() {
    env.store.setSetting("profile", { target_titles: ["Process Engineer"], core_skills: ["pasteurization"] });
    env.store.setSetting("applicant", { name: "Alex Q. Sample", workAuth: "US citizen" });
    env.store.setSetting("skill_facts", { items: { f1: { id: "f1", topic: "EDM", answer: "yes", detail: "at Acme", at: "2026-10-01" } } });
    env.store.setSetting("apply_prefs", { lowFitThreshold: 7, askQuestions: false, sources: { resume: "", cv: "" } });
    put("Alex Resume.docx", "RESUME-BYTES");
    put("Alex CV.docx", "CV-BYTES");
  }

  test("a tailor task with nothing attached gets all five", async () => {
    env = setup();
    seed();
    const task = bareTask({ kind: "tailor", job: { id: "j1", company: "Beta Foods" } });
    const o = await fillInputs(task, env.ctx);
    assert.equal(o, task.options);
    assert.deepEqual(o.profile, { target_titles: ["Process Engineer"], core_skills: ["pasteurization"] });
    assert.deepEqual(o.applicant, { name: "Alex Q. Sample", workAuth: "US citizen" });
    assert.deepEqual(o.skillFacts, [{ topic: "EDM", answer: "yes", detail: "at Acme" }]);
    assert.equal(o.prefs.lowFitThreshold, 7);
    assert.equal(o.prefs.askQuestions, false);
    assert.deepEqual(o.docs, { resume: { name: "Alex Resume.docx", b64: b64("RESUME-BYTES") }, cv: { name: "Alex CV.docx", b64: b64("CV-BYTES") } });
  });

  test("whatever the task already carries is left exactly as it is", async () => {
    env = setup();
    seed();
    const sent = {
      profile: { target_titles: ["Technician"] }, applicant: {}, skillFacts: [],
      prefs: { lowFitThreshold: 3 }, docs: { resume: { name: "Sent.docx", b64: b64("SENT") } }
    };
    const task = bareTask({ kind: "tailor", options: structuredClone(sent) });
    await fillInputs(task, env.ctx);
    for (const key of Object.keys(sent)) assert.deepEqual(task.options[key], sent[key], key);
  });

  test("only the missing ones are filled", async () => {
    env = setup();
    seed();
    const task = bareTask({ kind: "tailor", options: { profile: { notes: "mine" }, docs: { resume: { name: "Sent.docx", b64: b64("SENT") } } } });
    await fillInputs(task, env.ctx);
    assert.deepEqual(task.options.profile, { notes: "mine" });
    assert.equal(task.options.docs.resume.name, "Sent.docx");
    assert.equal(task.options.docs.cv, undefined);       // the caller chose the documents; no CV is added behind its back
    assert.equal(task.options.applicant.name, "Alex Q. Sample");
    assert.equal(task.options.skillFacts.length, 1);
  });

  test("nothing stored yet → empty values, never undefined", async () => {
    env = setup();
    const task = bareTask({ kind: "tailor" });
    await fillInputs(task, env.ctx);
    assert.deepEqual(task.options.profile, {});
    assert.deepEqual(task.options.applicant, {});
    assert.deepEqual(task.options.skillFacts, []);
    assert.deepEqual(task.options.prefs, {});
  });

  test("no resume uploaded → docs stays absent, so the pipeline can say so", async () => {
    env = setup();
    put("Alex CV.docx", "CV-BYTES");
    put("Notes.txt", "notes");
    const task = bareTask({ kind: "tailor" });
    await fillInputs(task, env.ctx);
    assert.equal("docs" in task.options, false);
  });

  test("a resume with no CV → only the resume", async () => {
    env = setup();
    put("Resume.docx", "R");
    const task = bareTask({ kind: "tailor" });
    await fillInputs(task, env.ctx);
    assert.deepEqual(Object.keys(task.options.docs), ["resume"]);
  });

  test("the resume marked in Settings is the one that is read", async () => {
    env = setup();
    put("Resume (new).docx", "NEW", "2026-12-01T00:00:00Z");
    put("The one I use.docx", "MARKED", "2026-01-01T00:00:00Z");
    env.store.setSetting("apply_prefs", { sources: { resume: "The one I use.docx", cv: "" } });
    // The prefs a caller sends are the two the pipelines read; which file is
    // the resume always comes from the stored setting.
    const task = bareTask({ kind: "tailor", options: { prefs: { lowFitThreshold: 5, askQuestions: true } } });
    await fillInputs(task, env.ctx);
    assert.deepEqual(task.options.docs.resume, { name: "The one I use.docx", b64: b64("MARKED") });
  });

  test("kinds that never touch documents are not handed any", async () => {
    env = setup();
    seed();
    for (const kind of ["addrole", "cleanup", "search"]) {
      const task = bareTask({ kind });
      await fillInputs(task, env.ctx);
      assert.equal("docs" in task.options, false, kind);
      assert.equal(task.options.profile.target_titles[0], "Process Engineer", kind);
    }
    const asked = bareTask({ kind: "cleanup" });
    await fillInputs(asked, env.ctx, { docs: true });
    assert.equal(asked.options.docs.resume.name, "Alex Resume.docx");
    const declined = bareTask({ kind: "tailor" });
    await fillInputs(declined, env.ctx, { docs: false });
    assert.equal("docs" in declined.options, false);
  });

  test("a document named by its path is read from the documents folder", async () => {
    env = setup();
    put("tailored/2026-12-01_beta_engineer/Alex - Resume - Beta.docx", "TAILORED");
    const task = bareTask({ kind: "apply", options: { docs: {
      resume: { path: "tailored/2026-12-01_beta_engineer/Alex - Resume - Beta.docx" },
      cover: { name: "Letter.docx", b64: b64("LETTER") }
    } } });
    await fillInputs(task, env.ctx);
    assert.deepEqual(task.options.docs.resume, { name: "Alex - Resume - Beta.docx", b64: b64("TAILORED") });
    assert.deepEqual(task.options.docs.cover, { name: "Letter.docx", b64: b64("LETTER") });
  });

  test("a path that is not there, or that tries to leave the folder, is a plain sentence", async () => {
    env = setup();
    for (const path of ["tailored/nope/Resume.docx", "../../outside.docx", "C:/Windows/win.ini"]) {
      const task = bareTask({ kind: "apply", options: { docs: { resume: { name: "Resume.docx", path } } } });
      await assert.rejects(() => fillInputs(task, env.ctx), /"Resume\.docx" could not be found in your documents\. Upload it again in ⚙ Agent → Resume & CV\./);
    }
  });

  test("without a store or a documents folder it fills what it can and does not throw", async () => {
    const task = bareTask({ kind: "tailor" });
    await fillInputs(task, {});
    assert.deepEqual(Object.keys(task.options), ["job"]);
    await fillInputs(task, undefined);
  });
});

describe("fillInputs for an application: what gets uploaded", () => {
  const FOLDER = "2026-12-01_beta-foods_process-engineer";
  function seed({ choices, status = "approved", files } = {}) {
    put("Alex Resume.docx", "ORIGINAL-RESUME");
    put("Alex CV.docx", "ORIGINAL-CV");
    put(`tailored/${FOLDER}/Alex - Resume - Beta Foods.docx`, "TAILORED-RESUME");
    put(`tailored/${FOLDER}/Alex - CV - Beta Foods.docx`, "TAILORED-CV");
    put(`tailored/${FOLDER}/Alex - Cover letter - Beta Foods.docx`, "COVER");
    env.store.setSetting("applications", { items: { j1: {
      jobId: "j1", choices,
      docs: { folder: FOLDER, status, files: files || [
        { kind: "resume", name: "Alex - Resume - Beta Foods.docx", path: `tailored/${FOLDER}/Alex - Resume - Beta Foods.docx` },
        { kind: "cv", name: "Alex - CV - Beta Foods.docx", path: `tailored/${FOLDER}/Alex - CV - Beta Foods.docx` },
        { kind: "cover", name: "Alex - Cover letter - Beta Foods.docx", path: `tailored/${FOLDER}/Alex - Cover letter - Beta Foods.docx` },
        { kind: "resume-preview", name: "resume-preview.html", path: `tailored/${FOLDER}/resume-preview.html` }
      ] }
    } } });
  }
  const docsFor = async (jobId = "j1") => {
    const task = bareTask({ kind: "apply", job: { id: jobId, company: "Beta Foods" } });
    await fillInputs(task, env.ctx);
    return task.options.docs;
  };
  const text = d => Buffer.from(d.b64, "base64").toString();

  test("no record of this role → the original resume, and nothing else", async () => {
    env = setup();
    seed({ choices: { docs: "tailored", cv: true, cover: true } });
    const docs = await docsFor("some-other-role");
    assert.deepEqual(Object.keys(docs), ["resume"]);
    assert.equal(text(docs.resume), "ORIGINAL-RESUME");
  });

  test("tailored and approved → the tailored resume; CV and letter only when asked for", async () => {
    env = setup();
    seed({ choices: { docs: "tailored", cv: false, cover: false } });
    let docs = await docsFor();
    assert.deepEqual(Object.keys(docs), ["resume"]);
    assert.equal(text(docs.resume), "TAILORED-RESUME");
    assert.equal(docs.resume.name, "Alex - Resume - Beta Foods.docx");

    env.close();
    env = setup();
    seed({ choices: { docs: "tailored", cv: true, cover: true } });
    docs = await docsFor();
    assert.deepEqual(Object.keys(docs), ["resume", "cv", "cover"]);
    assert.deepEqual([text(docs.resume), text(docs.cv), text(docs.cover)], ["TAILORED-RESUME", "TAILORED-CV", "COVER"]);
  });

  test("originals chosen → the originals, even though tailored copies exist", async () => {
    env = setup();
    seed({ choices: { docs: "original", cv: true, cover: false } });
    const docs = await docsFor();
    assert.deepEqual([text(docs.resume), text(docs.cv)], ["ORIGINAL-RESUME", "ORIGINAL-CV"]);
    assert.equal(docs.cover, undefined);
  });

  test("originals plus a cover letter → the original resume and the written letter", async () => {
    env = setup();
    seed({ choices: { docs: "original", cv: false, cover: true } });
    const docs = await docsFor();
    assert.deepEqual(Object.keys(docs), ["resume", "cover"]);
    assert.deepEqual([text(docs.resume), text(docs.cover)], ["ORIGINAL-RESUME", "COVER"]);
  });

  test("a draft the user has not approved is never handed over", async () => {
    env = setup();
    seed({ choices: { docs: "tailored", cv: false, cover: false }, status: "draft" });
    await assert.rejects(() => docsFor(), /have not been approved yet\. Review them first/);

    env.close();
    env = setup();
    seed({ choices: { docs: "original", cv: false, cover: true }, status: "draft" });
    await assert.rejects(() => docsFor(), /have not been approved yet/);

    // Originals with no letter use nothing from the draft, so there is nothing to approve.
    env.close();
    env = setup();
    seed({ choices: { docs: "original", cv: false, cover: false }, status: "draft" });
    assert.equal(text((await docsFor()).resume), "ORIGINAL-RESUME");
  });

  test("an approved tailored file that has gone missing stops the task — the original is not swapped in", async () => {
    env = setup();
    seed({ choices: { docs: "tailored", cv: false, cover: false } });
    env.documents.remove(`tailored/${FOLDER}/Alex - Resume - Beta Foods.docx`);
    await assert.rejects(() => docsFor(), /The tailored resume for this role is no longer in your documents\. Tailor the documents again, or apply with your original documents\./);
  });

  test("a record brought over from the old storage (its path starts with the user's id) still resolves", async () => {
    env = setup();
    seed({ choices: { docs: "tailored", cv: false, cover: false }, files: [
      { kind: "resume", name: "Alex - Resume - Beta Foods.docx", path: `0f8fad5b-d9cb-469f-a165-70867728950e/tailored/${FOLDER}/Alex - Resume - Beta Foods.docx` }
    ] });
    assert.equal(text((await docsFor()).resume), "TAILORED-RESUME");
  });

  test("a record whose paths point outside the documents folder reads nothing from there", async () => {
    env = setup();
    put("Alex Resume.docx", "ORIGINAL-RESUME");
    // A real file beside the documents folder, in the data folder itself.
    const outside = `${env.root}/outside.docx`.replace(/\\/g, "/");
    fs.writeFileSync(outside, "SECRET");
    for (const [folder, path] of [
      ["x", "../outside.docx"], ["x", "tailored/../../outside.docx"], ["x", outside], ["x", outside.replace(/\//g, "\\")],
      ["../..", "nowhere"], ["..", "../outside.docx"]
    ]) {
      env.store.setSetting("applications", { items: { j1: { jobId: "j1", choices: { docs: "tailored" },
        docs: { folder, status: "approved", files: [{ kind: "resume", name: "outside.docx", path }] } } } });
      const task = bareTask({ kind: "apply", job: { id: "j1" } });
      await assert.rejects(() => fillInputs(task, env.ctx), /The tailored resume for this role is no longer in your documents/, `${folder} | ${path}`);
      assert.equal("docs" in task.options, false);
    }
  });

  test("a CV that is neither Word nor PDF is not uploaded", async () => {
    env = setup();
    put("Alex Resume.docx", "ORIGINAL-RESUME");
    put("My CV.txt", "plain");
    env.store.setSetting("applications", { items: { j1: { jobId: "j1", choices: { docs: "original", cv: true } } } });
    assert.deepEqual(Object.keys(await docsFor()), ["resume"]);
  });

  test("a deleted record counts as no record; no resume at all leaves docs absent", async () => {
    env = setup();
    seed({ choices: { docs: "tailored", cv: true, cover: true } });
    env.store.setSetting("applications", { items: { j1: { jobId: "j1", deleted: true } } });
    assert.equal(text((await docsFor()).resume), "ORIGINAL-RESUME");

    env.close();
    env = setup();
    put("Alex CV.docx", "ORIGINAL-CV");
    assert.equal(await docsFor(), undefined);
  });
});

// The sentences that send the user to upload a document name the place the
// app has for it. The app has no "Settings" page; its documents are under
// ⚙ Agent → Resume & CV.
test("the server's sentences name the app's own place for documents, and no page the app doesn't have", async () => {
  const { DOCUMENTS_PLACE } = await import("../../src/pipelines/inputs.mjs");
  assert.equal(DOCUMENTS_PLACE, "⚙ Agent → Resume & CV");
  const src = new URL("../../src/", import.meta.url);
  const files = fs.readdirSync(src, { recursive: true }).filter(f => String(f).endsWith(".mjs"));
  assert.ok(files.length > 10);
  for (const f of files) {
    assert.doesNotMatch(fs.readFileSync(new URL(String(f).replaceAll("\\", "/"), src), "utf8"), /Settings → Documents/, String(f));
  }
});
