// DOCX model + in-place editor for resume tailoring.
//
// WHY EDIT IN PLACE
// A tailored resume that comes back in a different font, with the dates no
// longer right-aligned, is a resume nobody will send. So the model never writes
// a document: it proposes EDITS against numbered paragraphs (rewrite, reorder,
// remove, insert, move a section) and this file applies them to the original
// word/document.xml. Every other part of the package (styles, numbering, theme,
// fonts) is copied byte-for-byte.
//
// WHAT IS EDITABLE
// Paragraphs are classified (heading, entry header, bullet, skills line,
// summary, ...). Only prose that describes what the candidate DID can be
// reworded. Facts with a fixed form — names, titles, employers, dates,
// education, publications, references — can be moved or dropped but never
// rewritten. That split is the first half of the honesty guarantee; the
// verifier (truth.mjs) and the audit pass are the second.
import { readZip, writeZip, UnreadableDocument, notADocument } from "./zip.mjs";

// ---------- XML helpers ----------
const TAG_RE = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)([A-Za-z_][\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;

export function unescapeXml(s) {
  return String(s).replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (m, e) => {
    if (e === "lt") return "<";
    if (e === "gt") return ">";
    if (e === "amp") return "&";
    if (e === "quot") return '"';
    if (e === "apos") return "'";
    if (e[1] === "x") return String.fromCodePoint(parseInt(e.slice(2), 16));
    return String.fromCodePoint(parseInt(e.slice(1), 10));
  });
}
export function escapeXml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Top-level child elements of xml[from, to): [{name, start, end, openEnd, closeStart, self}]
function children(xml, from, to) {
  const out = [];
  const re = new RegExp(TAG_RE.source, "g");
  re.lastIndex = from;
  let depth = 0, cur = null, m;
  while ((m = re.exec(xml)) && m.index < to) {
    if (!m[2]) continue; // comment / processing instruction
    const closing = m[1] === "/", name = m[2], selfClose = m[4] === "/";
    if (closing) {
      depth--;
      if (depth === 0 && cur) {
        cur.closeStart = m.index; cur.end = m.index + m[0].length;
        out.push(cur); cur = null;
      }
    } else if (depth === 0) {
      cur = { name, start: m.index, openEnd: m.index + m[0].length };
      if (selfClose) {
        cur.end = cur.openEnd; cur.closeStart = cur.openEnd; cur.self = true;
        out.push(cur); cur = null;
      } else depth = 1;
    } else if (!selfClose) depth++;
  }
  return out;
}

// The element at the start of `xml` (used on a block's own XML).
function rootOf(xml) {
  return children(xml, 0, xml.length)[0] || null;
}

const isBoldRpr = rpr => /<w:b(?:\s+w:val="(?:1|true|on)")?\s*\/>/.test(rpr) && !/<w:b\s+w:val="(?:0|false|off)"/.test(rpr);
const rprKey = rpr => rpr.replace(/<w:lang\b[^>]*\/>|<w:noProof\b[^>]*\/>|<w:rFonts\b[^>]*\/>/g, "").replace(/\s+/g, "");

// Run children that carry visible content we know how to round-trip.
const SIMPLE_RUN_KIDS = new Set(["w:rPr", "w:t", "w:tab", "w:br", "w:noBreakHyphen", "w:softHyphen", "w:lastRenderedPageBreak"]);
// Paragraph children that are harmless markers.
const MARKERS = new Set(["w:bookmarkStart", "w:bookmarkEnd", "w:proofErr", "w:permStart", "w:permEnd",
  "w:commentRangeStart", "w:commentRangeEnd"]);

function parseRun(xml, el, inLink) {
  const kids = el.self ? [] : children(xml, el.openEnd, el.closeStart);
  let rPr = "", text = "", simple = true, tab = false;
  for (const k of kids) {
    if (k.name === "w:rPr") rPr = xml.slice(k.start, k.end);
    else if (k.name === "w:t") text += k.self ? "" : unescapeXml(xml.slice(k.openEnd, k.closeStart));
    else if (k.name === "w:tab" || k.name === "w:ptab") { text += "\t"; tab = true; if (k.name === "w:ptab") simple = false; }
    else if (k.name === "w:br" || k.name === "w:cr") text += "\n";
    else if (k.name === "w:noBreakHyphen") text += "‑";
    if (!SIMPLE_RUN_KIDS.has(k.name)) simple = false;
  }
  return { xml: xml.slice(el.start, el.end), rPr, key: rprKey(rPr), bold: isBoldRpr(rPr), text, simple, tab, inLink };
}

function parseParagraph(xml) {
  const root = rootOf(xml);
  const p = { pPr: "", runs: [], simple: true, hasTab: false, hasLink: false, isList: false, style: "" };
  if (!root || root.self) return { ...p, text: "", segments: [] };
  for (const k of children(xml, root.openEnd, root.closeStart)) {
    if (k.name === "w:pPr") { p.pPr = xml.slice(k.start, k.end); continue; }
    if (k.name === "w:r") { p.runs.push(parseRun(xml, k, false)); continue; }
    if (k.name === "w:hyperlink") {
      p.hasLink = true;
      for (const r of children(xml, k.openEnd, k.closeStart)) {
        if (r.name === "w:r") p.runs.push(parseRun(xml, r, true));
        else if (!MARKERS.has(r.name)) p.simple = false;
      }
      continue;
    }
    if (!MARKERS.has(k.name)) p.simple = false; // tracked changes, fields, sdt, smartTag, ...
  }
  p.style = (p.pPr.match(/<w:pStyle\s+w:val="([^"]+)"/) || [])[1] || "";
  p.isList = /<w:numPr>/.test(p.pPr) || /^List(Bullet|Number)/i.test(p.style);
  p.hasTab = p.runs.some(r => r.tab);
  if (p.runs.some(r => !r.simple)) p.simple = false;
  p.text = p.runs.map(r => r.text).join("");
  // Consecutive runs with the same formatting are one segment — Word splits
  // runs on every revision id, so "one bullet" is routinely 3-5 runs.
  const segs = [];
  for (const r of p.runs) {
    if (!r.text) continue;
    const last = segs[segs.length - 1];
    if (last && last.key === r.key && last.inLink === r.inLink) { last.text += r.text; last.runs.push(r); }
    else segs.push({ key: r.key, rPr: r.rPr, bold: r.bold, inLink: r.inLink, text: r.text, runs: [r] });
  }
  p.segments = segs;
  return p;
}

// ---------- classification ----------
const FACTUAL = /EDUCATION|PUBLICATION|JOURNAL|ARTICLE|MANUSCRIPT|CONFERENCE|PRESENTATION|POSTER|PATENT|REFERENCE|CERTIFICAT|LICEN[CS]E|AWARD|HONOU?R|SCHOLARSHIP|GRANT|FUNDING|COURSEWORK|PRESS|CITATION/i;
const SUMMARY = /SUMMARY|PROFILE|OBJECTIVE|ABOUT/i;
const SKILLS = /SKILL|COMPETENC|EXPERTISE|TOOLS|TECHNOLOG|PROFICIENC/i;
const CONTACT = /@|\(\d{3}\)|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b|linkedin|github|orcid|https?:|www\./i;
const DATEY = /\b(19|20)\d{2}\b|\bpresent\b|\bcurrent\b/i;

function looksLikeHeading(p) {
  const t = p.text.trim();
  if (!t || p.isList || p.hasTab || t.length > 48) return false;
  if (/^(Heading|Title)/i.test(p.style)) return true;
  const letters = t.replace(/[^A-Za-z]/g, "");
  return letters.length >= 3 && t === t.toUpperCase() && p.segments.length > 0 && p.segments.every(s => s.bold);
}

function labelOf(p) {
  const s = p.segments;
  if (s.length < 2) return "";
  const first = s[0].text;
  if (s[0].key === s[1].key || first.length > 70) return "";
  return /:\s*$/.test(first) || s[0].bold ? first : "";
}

/**
 * Parse a .docx buffer into an editable model.
 * @param {Buffer} buf
 * @param {string} prefix  paragraph id prefix: "R" (resume) / "C" (CV)
 */
export function parseDocx(buf, prefix = "R") {
  const entries = readZip(buf);
  const docEntry = entries.find(e => e.name === "word/document.xml");
  if (!docEntry) throw notADocument();          // a ZIP, but with no word/document.xml in it
  const xml = docEntry.data.toString("utf8");
  const bodyOpen = xml.search(/<w:body\b[^>]*>/);
  if (bodyOpen < 0) throw new UnreadableDocument("EMPTY", "This Word document has no text in it to work with.");
  const bodyOpenEnd = xml.indexOf(">", bodyOpen) + 1;
  const bodyCloseStart = xml.lastIndexOf("</w:body>");

  const blocks = children(xml, bodyOpenEnd, bodyCloseStart).map((el, i) => ({
    bid: i, name: el.name, xml: xml.slice(el.start, el.end)
  }));

  // classify, in reading order
  const paras = [];
  let section = "", sawHeading = false, prevKind = "", group = 0, groupKind = "", n = 0, entry = "";
  for (const b of blocks) {
    if (b.name !== "w:p") { prevKind = b.name; groupKind = ""; continue; }
    const p = parseParagraph(b.xml);
    p.id = prefix + n++;
    p.bid = b.bid;
    b.para = p;
    const t = p.text.trim();
    const allBold = p.segments.length > 0 && p.segments.every(s => s.bold);
    let kind;
    if (!t) kind = "empty";
    else if (looksLikeHeading(p)) { kind = "heading"; section = t.replace(/\s+/g, " ").toUpperCase(); sawHeading = true; entry = ""; }
    else if (!sawHeading) {
      // The letterhead: name, an optional tagline, contact lines. Only the
      // tagline ("Quality Engineer · Food Safety") is the candidate's own
      // framing and so may be tailored.
      if (CONTACT.test(t)) kind = "contact";
      else if (!paras.some(x => x.kind === "name") && allBold && t.length < 60) kind = "name";
      else if (/[·|•]/.test(t) || t.length >= 40) kind = "headline";
      else kind = "title";
    }
    else if (p.isList) kind = "bullet";
    else if (SKILLS.test(section) && labelOf(p)) kind = "skills";
    else if (p.hasTab || (p.segments[0]?.bold && !SUMMARY.test(section))) { kind = "entry"; entry = t.split("\t")[0].trim(); }
    else if (SUMMARY.test(section)) kind = "summary";
    // The line under a role header: team · city · manager (an academic CV may
    // name an advisor or a GPA here), or just a place.
    // Names and places are facts, so these are fixed like the header itself.
    else if ((prevKind === "entry" || prevKind === "meta") &&
      (((/ · |\s\|\s/.test(t) || /,\s*[A-Z]{2}\b|Advisor|GPA\b/.test(t)) && t.length < 420) ||
       (t.length < 60 && t.split(/\s+/).length <= 6 && !/[.;:]$/.test(t)))) kind = "meta";
    else kind = "text";
    p.kind = kind;
    p.section = section;
    p.entry = (kind === "bullet" || kind === "text" || kind === "meta") ? entry : "";
    // groups: runs of consecutive bullets / skills lines can be reordered
    if (kind === "bullet" || kind === "skills") {
      if (groupKind !== kind || (prevKind !== "bullet" && prevKind !== "skills")) { group++; groupKind = kind; }
      p.group = `${kind === "bullet" ? "B" : "S"}${group}`;
    } else if (kind !== "empty") { groupKind = ""; }
    if (kind !== "empty") prevKind = kind;

    const factual = FACTUAL.test(section);
    const label = kind === "skills" ? labelOf(p) : (kind === "bullet" ? labelOf(p) : "");
    p.label = label;
    const formattable = p.simple && !p.hasTab && !p.hasLink &&
      (p.segments.length === 1 || (p.segments.length === 2 && !!label));
    p.can = {
      rewrite: formattable && !factual && ["headline", "summary", "bullet", "skills", "text"].includes(kind),
      remove: ["bullet", "skills", "text", "summary", "meta"].includes(kind),
      reorder: kind === "bullet" || kind === "skills"
    };
    paras.push(p);
  }
  return { prefix, entries, xml, bodyOpenEnd, bodyCloseStart, blocks, paras };
}

// Plain text of the whole document (for the evidence corpus).
export function docText(doc) {
  return doc.paras.map(p => p.text.replace(/\t/g, "  ")).filter(Boolean).join("\n");
}

// Sections in order: [{name, heading: para|null, bids: [...] }]
function sectionsOf(blocks) {
  const out = [{ name: "", heading: null, bids: [] }];
  for (const b of blocks) {
    if (b.name === "w:sectPr") continue;
    if (b.para?.kind === "heading") out.push({ name: b.para.section, heading: b.para, bids: [b.bid] });
    else out[out.length - 1].bids.push(b.bid);
  }
  return out;
}

/**
 * The document as the model sees it: one line per paragraph, with its id, kind,
 * what may be done to it, and bold lead-ins marked with **…**.
 */
export function listForModel(doc) {
  const lines = [];
  for (const p of doc.paras) {
    if (p.kind === "empty") continue;
    const flags = [p.kind];
    if (p.can.rewrite) flags.push("✎");
    else if (p.can.remove || p.can.reorder) flags.push("fixed-text");
    if (p.group) flags.push("g=" + p.group);
    let text = p.text.replace(/\t+/g, " | ");
    if (p.label && text.startsWith(p.label)) text = `**${p.label.trim()}** ${text.slice(p.label.length).trim()}`;
    else if (p.kind === "heading") text = `== ${text} ==`;
    lines.push(`${p.id} [${flags.join(" ")}] ${text}`);
  }
  return lines.join("\n");
}

// ---------- editing ----------
const stripIds = startTag => startTag.replace(/\s+w14:(paraId|textId)="[^"]*"/g, "");

function oneRun(rPr, text) {
  return `<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`;
}

function rebuildParagraph(blockXml, p, newText, { asNew = false } = {}) {
  const root = rootOf(blockXml);
  let startTag = blockXml.slice(root.start, root.openEnd);
  if (root.self) startTag = startTag.replace(/\/>$/, ">");
  if (asNew) startTag = stripIds(startTag);
  const segs = p.segments;
  let body;
  if (segs.length === 1 || asNew) {
    // One formatting run. A NEW bullet modelled on one with a bold lead-in
    // takes the body formatting — it has no lead-in of its own.
    const main = segs.reduce((a, s) => (s.text.length > a.text.length ? s : a), segs[0]);
    body = oneRun(main.rPr, newText);
  } else {
    // Bold lead-in + body: keep the lead-in runs byte-for-byte, replace the body.
    const label = segs[0];
    const tail = newText.slice(label.text.trimEnd().length).trimStart();
    body = label.runs.map(r => r.xml).join("") + oneRun(segs[1].rPr, (label.text.endsWith(" ") ? "" : " ") + tail);
  }
  return startTag + p.pPr + body + "</w:p>";
}

// The model sees bold lead-ins written as **Label:** and sometimes echoes the
// markup back; runs carry formatting, so the asterisks are never content.
function normText(t) {
  return String(t ?? "").replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
}

/**
 * Apply edits to a parsed document.
 * Ops: rewrite {p,text} · remove {p} · insert {after,text,like?} ·
 *      reorder {ps:[...]} · move-section {section, before|after} · remove-section {section}
 * Every edit is validated against what the paragraph allows; a bad edit is
 * rejected with a reason rather than half-applied.
 * @returns {{ blocks, applied:Array, rejected:Array<{edit,reason}>, changed:Map<id,info> }}
 */
export function applyEdits(doc, edits) {
  const byId = new Map(doc.paras.map(p => [p.id, p]));
  // working sequence of blocks: {bid, xml, para, tag}
  let seq = doc.blocks.map(b => ({ ...b }));
  const applied = [], rejected = [];
  const changed = new Map(); // para id (or new id) → {op, why, before}
  const reject = (edit, reason) => rejected.push({ edit, reason });
  const idxOf = id => seq.findIndex(b => b.para?.id === id || b.newId === id);
  let newCount = 0;

  // Order matters: content edits first (rewrite/insert/remove), structure last.
  const order = { rewrite: 0, insert: 1, remove: 2, reorder: 3, "remove-section": 4, "move-section": 5 };
  const sorted = [...(edits || [])].filter(e => e && typeof e === "object")
    .sort((a, b) => (order[a.op] ?? 9) - (order[b.op] ?? 9));

  for (const e of sorted) {
    try {
      if (e.op === "rewrite") {
        const p = byId.get(e.p), text = normText(e.text);
        if (!p) { reject(e, `no paragraph ${e.p}`); continue; }
        if (!p.can.rewrite) { reject(e, `${e.p} is ${p.kind === "entry" || p.kind === "meta" ? "a fixed fact (title/employer/date line)" : `a ${p.kind}`} — it can be moved or removed, not reworded`); continue; }
        if (!text) { reject(e, "empty text"); continue; }
        if (/[\t\n]/.test(e.text)) { reject(e, "text may not contain tabs or line breaks"); continue; }
        if (p.label && !text.startsWith(p.label.trim())) { reject(e, `must keep the bold lead-in "${p.label.trim()}" at the start`); continue; }
        if (text === normText(p.text)) { reject(e, "no change"); continue; }
        const i = idxOf(p.id);
        seq[i] = { ...seq[i], xml: rebuildParagraph(seq[i].xml, p, text), text };
        changed.set(p.id, { op: "rewrite", before: p.text, after: text, why: e.why || "", evidence: e.evidence || [] });
        applied.push(e);
      } else if (e.op === "insert") {
        const after = byId.get(e.after), like = byId.get(e.like || e.after), text = normText(e.text);
        if (!after || !like) { reject(e, `no paragraph ${!after ? e.after : e.like}`); continue; }
        if (like.kind !== "bullet" || !like.simple || like.hasTab || like.hasLink || like.segments.length > 2) { reject(e, "new paragraphs must be modelled on a plain bullet"); continue; }
        if (FACTUAL.test(after.section)) { reject(e, `can't add to ${after.section}`); continue; }
        if (!text || /[\t\n]/.test(e.text)) { reject(e, "bad text"); continue; }
        const i = idxOf(after.id);
        if (i < 0) { reject(e, `${e.after} was removed`); continue; }
        const id = `${doc.prefix}+${++newCount}`;
        const xml = rebuildParagraph(seq[idxOf(like.id)].xml, like, text, { asNew: true });
        // after any bullets already inserted after the same anchor
        let at = i + 1;
        while (seq[at]?.insertedAfter === after.id) at++;
        // Joins the anchor's bullet group — or, when anchored on a role's
        // header line, the group of that role's first bullet.
        const group = after.group || doc.paras.slice(doc.paras.indexOf(after) + 1)
          .find(x => x.kind !== "empty" && x.kind !== "meta")?.group || "";
        seq.splice(at, 0, { bid: `n${newCount}`, name: "w:p", xml, newId: id, insertedAfter: after.id, text,
          para: { ...like, id, kind: "bullet", text, section: after.section, group, can: { rewrite: false, remove: true, reorder: true } } });
        changed.set(id, { op: "insert", before: "", after: text, why: e.why || "", evidence: e.evidence || [], anchor: after.id });
        applied.push(e);
      } else if (e.op === "remove") {
        const p = byId.get(e.p);
        if (!p) { reject(e, `no paragraph ${e.p}`); continue; }
        if (!p.can.remove) { reject(e, `${e.p} (${p.kind}) can't be removed on its own — remove its whole section instead`); continue; }
        const i = idxOf(p.id);
        if (i < 0) { reject(e, "already removed"); continue; }
        seq.splice(i, 1);
        changed.set(p.id, { op: "remove", before: p.text, after: "", why: e.why || "" });
        applied.push(e);
      } else if (e.op === "reorder") {
        const ids = Array.isArray(e.ps) ? e.ps : [];
        const ps = ids.map(id => byId.get(id));
        if (ps.length < 2 || ps.some(p => !p)) { reject(e, "reorder needs 2+ existing paragraph ids"); continue; }
        const g = ps[0].group;
        if (!g || ps.some(p => p.group !== g)) { reject(e, "can only reorder bullets within one role, or skills lines within the skills section"); continue; }
        // positions currently held by the group (incl. bullets inserted into it)
        const slots = seq.map((b, i) => (b.para?.group === g ? i : -1)).filter(i => i >= 0);
        const members = slots.map(i => seq[i]);
        const listed = ids.map(id => members.find(b => b.para?.id === id)).filter(Boolean);
        const rest = members.filter(b => !listed.includes(b));
        const next = [...listed, ...rest];
        slots.forEach((slot, k) => { seq[slot] = next[k]; });
        changed.set("order:" + g, { op: "reorder", before: members.map(b => b.para.id).join(","), after: next.map(b => b.para.id).join(","), why: e.why || "" });
        applied.push(e);
      } else if (e.op === "remove-section" || e.op === "move-section") {
        const secs = sectionsOf(seq.map(b => b));
        const name = String(e.section || "").toUpperCase().trim();
        const sec = secs.find(s => s.name && (s.name === name || s.name.includes(name)));
        if (!sec) { reject(e, `no section "${e.section}"`); continue; }
        const members = new Set(sec.bids);
        const block = seq.filter(b => members.has(b.bid));
        if (e.op === "remove-section") {
          if (/EXPERIENCE|EMPLOYMENT|WORK/.test(sec.name)) { reject(e, "experience sections can be trimmed, not removed"); continue; }
          seq = seq.filter(b => !members.has(b.bid));
          changed.set("section:" + sec.name, { op: "remove-section", before: sec.name, after: "", why: e.why || "" });
        } else {
          const targetName = String(e.before || e.after || "").toUpperCase().trim();
          const target = secs.find(s => s.name && s !== sec && (s.name === targetName || s.name.includes(targetName)));
          if (!target) { reject(e, `no target section "${e.before || e.after}"`); continue; }
          seq = seq.filter(b => !members.has(b.bid));
          let at = seq.findIndex(b => b.bid === target.bids[0]);
          if (e.after) {
            const tMembers = new Set(target.bids);
            while (at < seq.length && tMembers.has(seq[at].bid)) at++;
          }
          seq.splice(at, 0, ...block);
          changed.set("section:" + sec.name, { op: "move-section", before: sec.name, after: `${e.after ? "after" : "before"} ${target.name}`, why: e.why || "" });
        }
        applied.push(e);
      } else {
        reject(e, `unknown op "${e.op}"`);
      }
    } catch (err) {
      reject(e, "failed: " + err.message);
    }
  }
  // the section properties must stay the last child of the body
  const sp = seq.findIndex(b => b.name === "w:sectPr");
  if (sp >= 0 && sp !== seq.length - 1) seq.push(...seq.splice(sp, 1));
  return { blocks: seq, applied, rejected, changed };
}

/** Rebuild the .docx package from an edited block sequence. */
export function buildDocx(doc, blocks) {
  const body = blocks.map(b => b.xml).join("");
  const xml = doc.xml.slice(0, doc.bodyOpenEnd) + body + doc.xml.slice(doc.bodyCloseStart);
  return writeZip(doc.entries.map(e => e.name === "word/document.xml"
    ? { ...e, data: Buffer.from(xml, "utf8") } : e));
}

/** Visible text length — for "this may now run past one page" warnings. */
export function textLength(blocks) {
  return blocks.reduce((n, b) => n + (b.para ? (b.text ?? b.para.text ?? "").length : 0), 0);
}

// ---------- cover letter ----------
/**
 * A letter that matches the resume: same package (fonts, styles, page setup),
 * the resume's own name/contact block as letterhead, then the letter.
 */
export function buildLetterDocx(doc, { date, greeting, paragraphs, closing, name }) {
  const head = doc.blocks.filter(b => b.para && ["name", "headline", "contact"].includes(b.para.kind))
    .map(b => stripIds(b.xml.slice(0, b.xml.indexOf(">") + 1)) + b.xml.slice(b.xml.indexOf(">") + 1));
  const para = (text, after = 160) =>
    `<w:p><w:pPr><w:spacing w:after="${after}"/></w:pPr>${oneRun("", text)}</w:p>`;
  const sectPr = doc.blocks.find(b => b.name === "w:sectPr")?.xml || "";
  const body = [
    ...head,
    para("", 120),
    date ? para(date) : "",
    greeting ? para(greeting) : "",
    ...(paragraphs || []).map(t => para(t)),
    closing ? para(closing, 0) : "",
    name ? para(name) : "",
    sectPr
  ].join("");
  const xml = doc.xml.slice(0, doc.bodyOpenEnd) + body + doc.xml.slice(doc.bodyCloseStart);
  return writeZip(doc.entries.map(e => e.name === "word/document.xml"
    ? { ...e, data: Buffer.from(xml, "utf8") } : e));
}

// ---------- HTML preview ----------
const h = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

/**
 * A light HTML rendering of an (edited) document for review in the app.
 * Changed paragraphs are highlighted and carry their reason as a tooltip.
 */
export function previewHtml(blocks, changed = new Map(), title = "Preview") {
  const out = [];
  let inList = false;
  const close = () => { if (inList) { out.push("</ul>"); inList = false; } };
  for (const b of blocks) {
    const p = b.para;
    if (!p) continue;
    const id = b.newId || p.id;
    const text = b.text ?? p.text;
    const c = changed.get(id);
    const cls = c ? ` class="chg ${c.op}" title="${h(c.why || c.op)}"` : "";
    if (p.kind === "empty") { close(); continue; }
    if (p.kind === "bullet") {
      if (!inList) { out.push("<ul>"); inList = true; }
      out.push(`<li${cls}>${fmt(p, text)}</li>`);
      continue;
    }
    close();
    if (p.kind === "heading") out.push(`<h3>${h(text)}</h3>`);
    else if (p.kind === "name") out.push(`<h1>${h(text)}</h1>`);
    else if (p.kind === "entry" || p.hasTab) {
      const [l, ...r] = text.split("\t");
      out.push(`<div class="entry"><b>${h(l)}</b><span>${h(r.join(" ").trim())}</span></div>`);
    } else out.push(`<p class="${p.kind}${c ? " chg " + c.op : ""}"${c ? ` title="${h(c.why || c.op)}"` : ""}>${fmt(p, text)}</p>`);
  }
  close();
  // Always a light page: it's a picture of a printed document, and a browser
  // in dark mode would otherwise put dark text on a dark background.
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light"><title>${h(title)}</title><style>
html{background:#fff;color-scheme:light}
body{font:13.5px/1.45 Calibri,"Segoe UI",Arial,sans-serif;color:#1d2433;background:#fff;max-width:760px;margin:24px auto;padding:0 24px}
h1{font-size:22px;margin:0 0 2px}h3{font-size:12.5px;letter-spacing:.06em;color:#1f3864;border-bottom:1px solid #c9d2e3;margin:16px 0 6px;padding-bottom:2px}
.entry{display:flex;justify-content:space-between;gap:12px;margin-top:8px}.entry span{color:#595959;white-space:nowrap}
ul{margin:4px 0 4px 18px;padding:0}li{margin:2px 0}p{margin:3px 0}.contact,.headline,.title,.meta{color:#444}
.chg{background:#fff4c2;outline:1px solid #f0d36a;border-radius:3px}.chg.insert{background:#dff5e3;outline-color:#7cc68a}
</style></head><body>${out.join("\n")}</body></html>`;
}

function fmt(p, text) {
  if (p.label && text.startsWith(p.label.trim())) {
    return `<b>${h(p.label.trim())}</b> ${h(text.slice(p.label.trim().length).trim())}`;
  }
  return h(text);
}
