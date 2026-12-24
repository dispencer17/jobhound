// DOCX editor tests — run with: node --test apps/server/test/domain/docx.test.mjs
//
// The fixture mimics what Word actually writes for a one-page resume: bold
// ALL-CAPS headings, skills lines with a bold lead-in run, role headers with a
// right-aligned date on a positional tab, and bullets split into several runs
// by revision ids. No personal data — the repo is shared.
import { readZip, writeZip } from "../../src/domain/zip.mjs";
import { parseDocx, applyEdits, buildDocx, listForModel, buildLetterDocx, previewHtml, docText } from "../../src/domain/docx.mjs";
import { chk, ok } from "./helpers.mjs";


const B = '<w:rPr><w:b/><w:bCs/></w:rPr>';
const p = (inner, ppr = "", attrs = ' w14:paraId="1A2B3C4D" w14:textId="77777777"') => `<w:p${attrs}>${ppr ? `<w:pPr>${ppr}</w:pPr>` : ""}${inner}</w:p>`;
const r = (text, rpr = "", attrs = "") => `<w:r${attrs}>${rpr}<w:t xml:space="preserve">${text}</w:t></w:r>`;
const bullet = '<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>';
const ptab = '<w:r><w:ptab w:relativeTo="margin" w:alignment="right" w:leader="none"/></w:r>';

const body = [
  p(r("Alex Q. Sample", B)),
  p(r("Process Engineer  ·  Pasteurization &amp; Packaging")),
  p(r("Columbus, OH  ·  (555) 010-0199  ·  alex@example.com")),
  p(r("SUMMARY", B)),
  p(r("Process engineer with five years of pasteurization and filling line work.")),
  p(r("TECHNICAL SKILLS", B)),
  p(r("Processing: ", '<w:rPr><w:b/><w:color w:val="1F3864"/></w:rPr>') + r("CIP; pasteurization; HACCP")),
  p(r("Software: ", '<w:rPr><w:b/><w:color w:val="1F3864"/></w:rPr>') + r("Minitab, SQL") + r(", Excel", "", ' w:rsidR="00D3497F"')),
  p(r("EXPERIENCE", B)),
  p(r("Process Engineer — Acme Foods", B) + ptab + r("2022 – Present", B)),
  p(r("Columbus, OH")),
  p(r("Cut CIP cycle time by 25% across ") + r("five", "", ' w:rsidR="00ABCDEF"') + r(" lines by redesigning the caustic wash.", ""), bullet),
  p(r("Ran a 12-run DOE on pasteurizer time and temperature; it became the plant standard."), bullet),
  p(r("Trained four technicians on SPC charts."), bullet),
  p(r("PUBLICATIONS", B)),
  p(r("Sample A", B) + r(", Doe J. Shelf life of things. J. Food Sci. (2024)."), bullet),
  p(r("EDUCATION", B)),
  p(r("B.S., Food Science — State University", B) + ptab + r("2015 – 2019", B)),
  p(r("REFERENCES", B)),
  p(r("Available on request.")),
  '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080"/></w:sectPr>'
].join("");

const DOC_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w:body>${body}</w:body></w:document>`;
const fixture = writeZip([
  { name: "[Content_Types].xml", data: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>' },
  { name: "_rels/.rels", data: '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>' },
  { name: "word/document.xml", data: DOC_XML },
  { name: "word/styles.xml", data: '<?xml version="1.0"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>' }
]);

// ---- zip round trip ----
const entries = readZip(fixture);
chk("zip: entry order kept", () => entries.map(e => e.name), ["[Content_Types].xml", "_rels/.rels", "word/document.xml", "word/styles.xml"]);
chk("zip: content intact", () => entries[2].data.toString("utf8"), DOC_XML);

// ---- zip: a file built to unpack to gigabytes is refused, not unpacked ----
// DEFLATE packs zeros about a thousand to one: the 1 MB of zeros below is a
// ~1 KB entry. The cap stops zlib mid-stream, so the memory is never spent.
const zeros = writeZip([{ name: "word/document.xml", data: Buffer.alloc(1024 * 1024) }]);
const refusal = /unpacks to far more than any resume or letter does/;
ok("zip: one part past the per-part limit is refused, in a plain sentence", () => {
  try { readZip(zeros, { maxEntryBytes: 64 * 1024 }); return false; } catch (e) { return refusal.test(e.message); }
});
ok("zip: many parts past the whole-file limit are refused", () => {
  const many = writeZip(Array.from({ length: 5 }, (_, i) => ({ name: `p${i}.xml`, data: Buffer.alloc(300 * 1024) })));
  try { readZip(many, { maxTotalBytes: 1024 * 1024 }); return false; } catch (e) { return refusal.test(e.message); }
});
ok("zip: within the limits nothing changes", () => readZip(zeros, { maxEntryBytes: 1024 * 1024 })[0].data.length === 1024 * 1024);
// The default limit, without being told one: 65 MB of zeros is ~64 KB packed.
ok("zip: the default limit applies when none is passed", () => {
  const big = writeZip([{ name: "word/document.xml", data: Buffer.alloc(65 * 1024 * 1024) }]);
  try { readZip(big); return false; } catch (e) { return refusal.test(e.message); }
});

// ---- classification ----
const doc = parseDocx(fixture, "R");
const kind = id => doc.paras.find(x => x.id === id)?.kind;
chk("name / headline / contact", () => [kind("R0"), kind("R1"), kind("R2")], ["name", "headline", "contact"]);
chk("headings", () => [kind("R3"), kind("R5"), kind("R8"), kind("R14")], ["heading", "heading", "heading", "heading"]);
chk("summary + skills", () => [kind("R4"), kind("R6"), kind("R7")], ["summary", "skills", "skills"]);
chk("role header is an entry, its city is meta", () => [kind("R9"), kind("R10")], ["entry", "meta"]);
chk("bullets", () => [kind("R11"), kind("R12"), kind("R13")], ["bullet", "bullet", "bullet"]);
chk("split runs merge into one segment", () => doc.paras.find(x => x.id === "R11").segments.length, 1);
chk("skills line keeps its bold lead-in", () => doc.paras.find(x => x.id === "R7").label, "Software: ");
ok("bullets share a group", () => new Set(["R11", "R12", "R13"].map(id => doc.paras.find(x => x.id === id).group)).size === 1);
chk("entries / publications / education are not rewritable", () => ["R9", "R15", "R17"].map(id => doc.paras.find(x => x.id === id).can.rewrite), [false, false, false]);
ok("model listing marks editable lines", () => /R11 \[bullet ✎ g=B\d+\]/.test(listForModel(doc)) && /R9 \[entry\]/.test(listForModel(doc)));
ok("docText has the role and the date", () => /Acme Foods/.test(docText(doc)) && /2022 – Present/.test(docText(doc)));

// ---- no edits → identical document.xml ----
const same = applyEdits(doc, []);
chk("no edits → byte-identical document.xml", () => readZip(buildDocx(doc, same.blocks)).find(e => e.name === "word/document.xml").data.toString("utf8"), DOC_XML);

// ---- edits ----
const res = applyEdits(doc, [
  { op: "rewrite", p: "R11", text: "Reduced CIP cycle time 25% across five lines by redesigning the caustic wash.", why: "lead with the CIP result" },
  { op: "rewrite", p: "R7", text: "Software: SQL, Minitab, Excel", why: "SQL first" },
  { op: "rewrite", p: "R7", text: "SQL, Minitab", why: "drops the label" },
  { op: "rewrite", p: "R9", text: "Senior Process Engineer — Acme Foods", why: "title inflation" },
  { op: "rewrite", p: "R15", text: "Sample A et al.", why: "publication" },
  { op: "insert", after: "R12", text: "Wrote the SPC control plan used on all filling lines.", why: "from CV", evidence: ["C9"] },
  { op: "reorder", ps: ["R13", "R11"], why: "training first" },
  { op: "reorder", ps: ["R13", "R6"], why: "mixed groups" },
  { op: "remove", p: "R9", why: "can't remove a header" },
  { op: "move-section", section: "EDUCATION", before: "PUBLICATIONS", why: "education first" },
  { op: "remove-section", section: "REFERENCES", why: "space" },
  { op: "remove-section", section: "EXPERIENCE", why: "never" },
  { op: "explode", p: "R1" }
]);
chk("applied count", () => res.applied.length, 6);
chk("rejected ops", () => res.rejected.map(x => x.edit.op + ":" + (x.edit.p || x.edit.section || x.edit.ps?.join(","))),
  // processed content-first (rewrite → insert → remove), structure last
  ["rewrite:R7", "rewrite:R9", "rewrite:R15", "remove:R9", "reorder:R13,R6", "remove-section:EXPERIENCE", "explode:R1"]);
ok("label rejection explains itself", () => /bold lead-in "Software:"/.test(res.rejected.find(x => x.edit.p === "R7").reason));

const out = buildDocx(doc, res.blocks);
const outXml = readZip(out).find(e => e.name === "word/document.xml").data.toString("utf8");
const re = parseDocx(out, "R");
const texts = re.paras.filter(x => x.text.trim()).map(x => x.text);
ok("rewrite landed", () => texts.includes("Reduced CIP cycle time 25% across five lines by redesigning the caustic wash."));
ok("skills label kept bold, body replaced", () => /<w:b\/><w:color w:val="1F3864"\/><\/w:rPr><w:t xml:space="preserve">Software: <\/w:t><\/w:r><w:r><w:t xml:space="preserve">SQL, Minitab, Excel<\/w:t>/.test(outXml));
ok("insert cloned bullet numbering", () => re.paras.find(x => x.text.startsWith("Wrote the SPC"))?.isList === true);
ok("insert has no duplicate paraId", () => (outXml.match(/w14:paraId="1A2B3C4D"/g) || []).length === doc.paras.length - 1 /* removed REFERENCES heading */ - 1 /* and its line */ + 0);
const bulletsOut = re.paras.filter(x => x.kind === "bullet" && x.section === "EXPERIENCE").map(x => x.text.slice(0, 12));
chk("reorder: listed first, rest keep order", () => bulletsOut, ["Trained four", "Reduced CIP ", "Ran a 12-run", "Wrote the SP"]);
chk("sections after move/remove", () => re.paras.filter(x => x.kind === "heading").map(x => x.text),
  ["SUMMARY", "TECHNICAL SKILLS", "EXPERIENCE", "EDUCATION", "PUBLICATIONS"]);
ok("sectPr still last", () => /<w:sectPr>[\s\S]*<\/w:sectPr><\/w:body>/.test(outXml));
ok("ptab date line untouched", () => outXml.includes('Process Engineer — Acme Foods</w:t></w:r><w:r><w:ptab'));
ok("other parts byte-identical", () => readZip(out).find(e => e.name === "word/styles.xml").data.equals(entries[3].data));
const tags = outXml.match(/<\/?w:p[ >]|<w:p\/>/g) || [];
chk("paragraph tags balanced", () => tags.filter(t => t.startsWith("<w:p")).length, tags.filter(t => t.startsWith("</w:p")).length);
ok("changed map records reasons", () => res.changed.get("R11")?.why === "lead with the CIP result");

// The model echoes the **Label:** markup from its listing; that must not
// count as dropping the lead-in (a live-run regression).
const md = applyEdits(doc, [{ op: "rewrite", p: "R7", text: "**Software:** SQL, Minitab, Excel" }]);
chk("**Label:** markup in a rewrite is accepted", () => [md.applied.length, md.rejected.length], [1, 0]);
ok("…and no asterisks reach the document", () => !readZip(buildDocx(doc, md.blocks)).find(e => e.name === "word/document.xml").data.toString("utf8").includes("**"));

// ---- letter ----
const letter = buildLetterDocx(doc, { date: "October 16, 2026", greeting: "Dear Hiring Team,", paragraphs: ["Para one & more.", "Para two."], closing: "Sincerely,", name: "Alex Q. Sample" });
const lx = readZip(letter).find(e => e.name === "word/document.xml").data.toString("utf8");
ok("letter carries the letterhead", () => lx.includes("Alex Q. Sample") && lx.includes("alex@example.com"));
ok("letter escapes text", () => lx.includes("Para one &amp; more."));
ok("letter keeps page setup", () => lx.includes('<w:pgMar w:top="1080"'));
ok("letter has no paraId clashes", () => !/w14:paraId/.test(lx));

// ---- preview ----
const html = previewHtml(res.blocks, res.changed, "t");
ok("preview highlights rewrites", () => /<li class="chg rewrite"[^>]*>Reduced CIP/.test(html));
ok("preview highlights inserts", () => /class="chg insert"/.test(html));
ok("preview escapes", () => !/<script/.test(previewHtml(applyEdits(doc, [{ op: "rewrite", p: "R12", text: "<script>x</script>" }]).blocks)));


// ---- a file that won't open says so in a plain sentence ----
// The reader's own words ("corrupt ZIP central directory", a RangeError from
// a file cut short) reached whoever called it. Each case below is a real way
// an upload goes wrong; none of them may surface the machinery.
const thrown = fn => { try { fn(); return ""; } catch (e) { return e.message; } };
const NOT_DOCX = "This file isn't a Word document Job Hound can open.";
const DAMAGED = /^This Word document couldn't be opened\. It may be damaged: open it in Word, save it again and use that copy\.$/;
const MACHINERY = /ZIP|central directory|local header|RangeError|offset|out of range|ERR_|inflate|zlib|incorrect header|invalid/i;
const centralAt = buf => buf.readUInt32LE(buf.length - 22 + 16);
// Where a part's (compressed) data starts, read from the table of contents.
const dataOf = (buf, wanted) => {
  let p = centralAt(buf);
  for (let n = buf.readUInt16LE(buf.length - 22 + 10); n > 0; n--) {
    const nameLen = buf.readUInt16LE(p + 28);
    if (buf.toString("utf8", p + 46, p + 46 + nameLen) === wanted) {
      const local = buf.readUInt32LE(p + 42);
      return local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    }
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return -1;
};

chk("unreadable: a file that is not a package at all", () => thrown(() => readZip(Buffer.from("just some text, not a document"))), NOT_DOCX);
chk("unreadable: an empty file", () => thrown(() => readZip(Buffer.alloc(0))), NOT_DOCX);
chk("unreadable: a package with no Word document in it", () => thrown(() => parseDocx(writeZip([{ name: "notes.txt", data: "hello" }]))), NOT_DOCX);
ok("unreadable: a file cut short", () => {
  const cut = Buffer.concat([fixture.subarray(0, 100), fixture.subarray(fixture.length - 22)]);
  const m = thrown(() => readZip(cut));
  return DAMAGED.test(m) && !MACHINERY.test(m);
});
ok("unreadable: a damaged table of contents", () => {
  const bad = Buffer.from(fixture);
  bad.writeUInt32LE(0xdeadbeef, centralAt(bad));
  const m = thrown(() => readZip(bad));
  return DAMAGED.test(m) && !MACHINERY.test(m);
});
ok("unreadable: a damaged part", () => {
  // word/document.xml is stored compressed; scramble the start of its data.
  const bad = Buffer.from(fixture);
  const at = dataOf(bad, "word/document.xml");
  if (at < 0) return false;
  for (let i = 0; i < 16; i++) bad[at + i] = 0xff;
  const m = thrown(() => parseDocx(bad));
  return DAMAGED.test(m) && !MACHINERY.test(m);
});
chk("unreadable: a password-protected document", () => {
  const locked = Buffer.from(fixture);
  const p = centralAt(locked);
  locked.writeUInt16LE(locked.readUInt16LE(p + 8) | 0x1, p + 8);
  return thrown(() => readZip(locked));
}, "This Word document is password-protected, so Job Hound can't open it. Save a copy without the password and use that.");
chk("unreadable: a document with no body", () => thrown(() => parseDocx(writeZip([{ name: "word/document.xml", data: '<?xml version="1.0"?><w:document xmlns:w="x"></w:document>' }]))),
  "This Word document has no text in it to work with.");
ok("unreadable: the size refusal is unchanged", () => refusal.test(thrown(() => readZip(zeros, { maxEntryBytes: 64 * 1024 }))));
