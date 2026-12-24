// What a task needs to know about the user, filled in from this computer.
//
// A caller may send everything a task needs (the resume, the profile, the
// confirmed facts), but the server holds all of that itself, so a caller may
// leave any of it out and fillInputs() reads it from the store and the
// documents folder instead. A caller that DOES send something is taken at its
// word: whatever the task already carries is left exactly as it is.
//
// The choices made here (which file is the resume, which facts count) follow
// the app's own code — apps/web/js/apply.js sourceFiles() and startNext(), and
// apps/web/js/kv.js allFacts() — so a task started with nothing attached gets what
// the app would have attached.

/** Where the app keeps the user's documents, for the sentences that send the
 *  user there (a missing, locked or unreadable resume). One name, so the
 *  pipelines can't drift from the app's own heading. */
export const DOCUMENTS_PLACE = "⚙ Agent → Resume & CV";

// Only these kinds read or upload the user's documents. Everything else
// (adding a role, cleanup, search) would only be carrying megabytes around.
const NEEDS_DOCS = new Set(["tailor", "apply"]);

const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
const objectSetting = (store, key) => { const v = store.getSetting(key, null); return isObject(v) ? v : {}; };

/**
 * The confirmed facts ("yes, I have used EDM") as the pipelines read them:
 * newest first, deleted ones left out. `setting` is the `skill_facts` row.
 * @returns {Array<{topic:string, answer:string, detail:string}>}
 */
export function liveFacts(setting) {
  const items = isObject(setting?.items) ? Object.values(setting.items) : [];
  return items
    .filter(f => isObject(f) && !f.deleted && f.topic)
    .sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")))
    .map(f => ({ topic: String(f.topic), answer: f.answer || "", detail: f.detail || "" }));
}

/**
 * The user's uploaded originals, and which one is the resume and which the CV.
 * The file the user marked in Settings wins (apply_prefs.sources); otherwise
 * the newest file whose name says what it is, a .docx before anything else —
 * tailoring edits the Word file in place and cannot use a PDF.
 * @param {object} documents  core/documents.mjs
 * @param {object} [prefs]    the `apply_prefs` setting
 * @returns {{files: object[], resume: string, cv: string}}  names, "" when there is none
 */
export function sourceFiles(documents, prefs) {
  // One level only: tailored copies live in tailored/<role>/ and are never an
  // "original". The listing is newest first, which the picks below rely on.
  const files = documents.list("").filter(f => f && !f.isDir && f.name && !f.name.startsWith("."));
  const names = files.map(f => f.name);
  const marked = isObject(prefs?.sources) ? prefs.sources : {};
  const docxFirst = (a, b) => (/\.docx$/i.test(b) ? 1 : 0) - (/\.docx$/i.test(a) ? 1 : 0);
  const pick = (want, re) => (want && names.includes(want)) ? want : names.filter(n => re.test(n)).sort(docxFirst)[0] || "";
  return { files, resume: pick(marked.resume, /resume|résumé/i), cv: pick(marked.cv, /\bcv\b|curriculum|vitae/i) };
}

const payload = (name, bytes) => ({ name, b64: Buffer.from(bytes).toString("base64") });
const baseName = p => String(p).split("/").filter(Boolean).pop() || "document";

// A tailored file named by the application record. Records imported from the
// old setup carry the storage path of that time (<user id>/tailored/…), so the
// part from "tailored/" on and the folder + name are tried as well.
function readTailored(documents, made, file, what) {
  const tries = [];
  const given = typeof file.path === "string" ? file.path : "";
  if (given) tries.push(given);
  const at = given.indexOf("tailored/");
  if (at > 0) tries.push(given.slice(at));
  if (made.folder && file.name) tries.push(`tailored/${made.folder}/${file.name}`);
  for (const rel of tries) {
    try { return payload(file.name || baseName(rel), documents.get(rel)); } catch { /* not there under that name: try the next */ }
  }
  throw new Error(`The tailored ${what} for this role is no longer in your documents. Tailor the documents again, or apply with your original documents.`);
}

// What to upload with an application (apps/web/js/apply.js startNext, the apply
// branch): the tailored set when the user chose it, otherwise the originals;
// a CV only when they asked for one; the cover letter when there is one.
function applyDocs(documents, src, record) {
  const choices = isObject(record?.choices) ? record.choices : {};
  const made = isObject(record?.docs) ? record.docs : {};
  const files = Array.isArray(made.files) ? made.files.filter(isObject) : [];
  const f = kind => files.find(x => x.kind === kind);
  const tailored = choices.docs === "tailored" && files.length > 0;
  const cover = choices.cover ? f("cover") : null;
  // Tailored documents are a DRAFT until the user approves them. Nothing the
  // user has not approved may be handed to the agent that fills in the form.
  if ((tailored || cover) && made.status !== "approved") {
    throw new Error("The tailored documents for this role have not been approved yet. Review them first, or choose to apply with your original documents.");
  }
  const docs = {};
  if (tailored && f("resume")) docs.resume = readTailored(documents, made, f("resume"), "resume");
  else if (src.resume) docs.resume = payload(src.resume, documents.get(src.resume));
  else return null;
  if (tailored && choices.cv && f("cv")) docs.cv = readTailored(documents, made, f("cv"), "CV");
  else if (src.cv && /\.(docx|pdf)$/i.test(src.cv) && choices.cv) docs.cv = payload(src.cv, documents.get(src.cv));
  if (cover) docs.cover = readTailored(documents, made, cover, "cover letter");
  return docs;
}

function chooseDocs(task, { store, documents }) {
  const src = sourceFiles(documents, store ? objectSetting(store, "apply_prefs") : {});
  if (task.kind === "apply") {
    const jobId = task.options.job?.id || task.job?.id || "";
    const record = store && jobId ? objectSetting(store, "applications").items?.[jobId] : null;
    return applyDocs(documents, src, isObject(record) && !record.deleted ? record : null);
  }
  // Tailoring always starts again from the originals.
  if (!src.resume) return null;
  const docs = { resume: payload(src.resume, documents.get(src.resume)) };
  if (src.cv) docs.cv = payload(src.cv, documents.get(src.cv));
  return docs;
}

// A caller may name a stored document instead of sending its bytes:
// { path: "tailored/2026-12-08_acme_engineer/Resume - Acme.docx" }.
function loadReferences(docs, documents) {
  for (const [kind, d] of Object.entries(docs)) {
    if (!isObject(d) || d.b64 || typeof d.path !== "string" || !d.path) continue;
    let bytes;
    try { bytes = documents.get(d.path); }
    catch { throw new Error(`"${d.name || baseName(d.path)}" could not be found in your documents. Upload it again in ${DOCUMENTS_PLACE}.`); }
    docs[kind] = payload(d.name || baseName(d.path), bytes);
  }
}

/**
 * Fill in whatever the task was started without: profile, applicant, confirmed
 * facts, apply preferences and (for tailoring and applying) the documents.
 *
 * When there is no resume to be found, `docs` is left absent on purpose: the
 * pipeline's own "No resume was sent…" error then tells the user where to
 * upload one.
 *
 * @param {object} task  the Task; its `options` object is filled in place
 * @param {object} ctx   the server context (store, documents)
 * @param {{docs?: boolean}} [opts]  docs — load the documents too. Defaults to
 *        true for the kinds that use them (tailor, apply) and false otherwise.
 * @returns {Promise<object>} task.options
 */
export async function fillInputs(task, ctx, { docs: wantDocs = NEEDS_DOCS.has(task?.kind) } = {}) {
  if (!isObject(task.options)) task.options = {};
  const o = task.options;
  const store = ctx?.store;
  const documents = ctx?.documents;

  if (store) {
    if (!isObject(o.profile)) o.profile = objectSetting(store, "profile");
    if (!isObject(o.applicant)) o.applicant = objectSetting(store, "applicant");
    if (!Array.isArray(o.skillFacts)) o.skillFacts = liveFacts(store.getSetting("skill_facts", null));
    if (!isObject(o.prefs)) o.prefs = objectSetting(store, "apply_prefs");
  }

  if (wantDocs && documents) {
    if (isObject(o.docs)) loadReferences(o.docs, documents);
    else {
      const picked = chooseDocs(task, { store, documents });
      if (picked) o.docs = picked;
    }
  }
  return o;
}
