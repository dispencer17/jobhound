// Deterministic honesty checks for tailored text.
//
// The tailoring model is told the rules, and a second model audits every edit,
// but a rule that matters this much should not rest on a model's attention
// alone. These checks are dumb on purpose: they cannot judge whether "led" is
// fair where the CV says "co-developed" (the audit pass does that), but they
// can prove three things a model routinely slips past itself:
//
//   1. NUMBERS — every figure in new text (25%, 12-run, 2023, "four") exists
//      in the candidate's own material. Rounding 23% to 25% is a lie.
//   2. TERMS — every tool, method, product or proper noun (anything with a
//      capital or a digit inside the sentence) exists in the material.
//      "Kubernetes" doesn't appear in a resume by accident.
//   3. POSTING KEYWORDS — a term lifted from the job ad must ALSO be in the
//      material. This is the keyword-stuffing check, and it catches lowercase
//      phrases ("statistical process control") that rule 2 can't see.
//
// Plus one the candidate supplies: skills they told the agent they DON'T have
// may never appear. False positives cost an edit; false negatives cost trust,
// so every check fails closed.

const WORDNUM = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, hundred: 100
};

const norm = s => String(s ?? "").normalize("NFKC").replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
  .replace(/[‐-―−]/g, "-");

function numbersIn(text) {
  const out = [];
  for (const m of norm(text).matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
    let v = m[0].replace(/,(?=\d{3}\b)/g, "");
    if (v.includes(".")) v = v.replace(/\.?0+$/, "");
    out.push(v);
  }
  for (const m of norm(text).toLowerCase().matchAll(/\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|hundred)\b/g)) {
    out.push(String(WORDNUM[m[1]]));
  }
  return out;
}

// Tokens that name something: capitalised mid-sentence, ALL-CAPS, CamelCase,
// or carrying a digit / + / #. The first word of each SENTENCE is skipped (it
// is capitalised by grammar, and is usually a verb) — but not the first word
// after ";" or ",", because in a skills line every item is a named thing.
// Bare numbers are left to numbersIn.
function termsIn(text) {
  const out = [];
  const t = norm(text);
  const re = /[A-Za-z0-9][A-Za-z0-9+#&./'-]*[A-Za-z0-9+#]|[A-Za-z]/g;
  let m, prevEnd = 0, first = true;
  while ((m = re.exec(t))) {
    if (/[.!?]\s+$/.test(t.slice(prevEnd, m.index))) first = true;
    const tok = m[0].replace(/[.'-]+$/, "");
    const base = tok.replace(/'s$/i, "");      // possessive: "Initech's" is "Initech"
    const named = /[A-Z]/.test(base.slice(1)) || /\d|[+#]/.test(base) || (/^[A-Z]/.test(base) && !first);
    if (named && base.length >= 2 && !/^[\d.,]+$/.test(base)) out.push(base);
    first = false;
    prevEnd = m.index + m[0].length;
  }
  return out;
}

const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const hasWord = (hay, needle) => new RegExp(`(^|[^a-z0-9])${escRe(needle.toLowerCase())}($|[^a-z0-9])`, "i").test(hay);

// Degrees are written both ways on the same resume ("Master of Science" in
// Education, "MS Chemistry" in a headline). Spelled-out form → short forms.
const DEGREES = [
  [/\bmaster of science\b|\bm\.s\.(?![a-z])/, "ms m.s. msc m.sc."],
  [/\bbachelor of science\b|\bb\.s\.(?![a-z])/, "bs b.s. bsc b.sc."],
  [/\bmaster of arts\b|\bm\.a\.(?![a-z])/, "ma m.a."],
  [/\bbachelor of arts\b|\bb\.a\.(?![a-z])/, "ba b.a."],
  [/\bph\.?\s?d\b|\bdoctor of philosophy\b|\bdoctorate\b/, "phd ph.d. doctorate doctoral"],
  [/\bmaster of engineering\b|\bm\.eng\b/, "meng m.eng."],
  [/\bmaster of business administration\b|\bm\.b\.a\b/, "mba m.b.a."]
];

/**
 * @param {{texts:string[], facts?:Array<{topic:string, answer:string, detail?:string}>}} src
 *   texts: resume, CV, profile prose. facts: the candidate's confirmed answers.
 */
export function buildCorpus({ texts = [], facts = [] }) {
  const yes = facts.filter(f => f && f.answer && f.answer !== "no");
  const no = facts.filter(f => f && f.answer === "no" && f.topic);
  let raw = norm([...texts, ...yes.map(f => `${f.topic}. ${f.detail || ""}`)].join("\n")).toLowerCase();
  const aliases = DEGREES.filter(([re]) => re.test(raw)).map(([, a]) => a);
  if (aliases.length) raw += "\n" + aliases.join(" ");
  return {
    raw,
    numbers: new Set(numbersIn(raw)),
    denied: no.map(f => String(f.topic).toLowerCase().trim()).filter(Boolean)
  };
}

/**
 * Check one piece of new text against the corpus.
 * @param {string} text
 * @param {{raw:string, numbers:Set<string>, denied:string[]}} corpus
 * @param {{keywords?: string[], allowTerms?: string}} opts
 *   keywords:   posting keywords (keyword-stuffing check)
 *   allowTerms: extra text whose NAMES may appear without being the candidate's
 *               — a cover letter may name the employer and its products. Only
 *               the term check uses it; figures and keywords stay strict.
 * @returns {{ok:boolean, issues:Array<{type:string, value:string}>}}
 */
export function checkText(text, corpus, { keywords = [], allowTerms = "" } = {}) {
  const issues = [];
  const seen = new Set();
  const add = (type, value) => { const k = type + ":" + value.toLowerCase(); if (!seen.has(k)) { seen.add(k); issues.push({ type, value }); } };
  text = String(text ?? "").replace(/\*\*/g, "");
  const allow = allowTerms ? norm(allowTerms).toLowerCase() : "";

  for (const n of numbersIn(text)) if (!corpus.numbers.has(n)) add("number", n);
  for (const term of termsIn(text)) {
    const parts = [term, ...term.split(/[/&-]/).filter(x => x.length >= 2)];
    if (!parts.some(p => hasWord(corpus.raw, p) || (allow && hasWord(allow, p)))) add("term", term);
  }
  const low = norm(text).toLowerCase();
  for (const kw of keywords) {
    const k = norm(kw).toLowerCase().trim();
    if (k.length < 2) continue;
    if (hasWord(low, k) && !hasWord(corpus.raw, k)) add("keyword", kw);
  }
  for (const d of corpus.denied) {
    if (d.length >= 2 && hasWord(low, d)) add("denied", d);
  }
  return { ok: issues.length === 0, issues };
}

/** Human sentence for an issue list (shown in the change log). */
export function describeIssues(issues) {
  const by = t => issues.filter(i => i.type === t).map(i => i.value);
  const parts = [];
  if (by("number").length) parts.push(`figure${by("number").length > 1 ? "s" : ""} ${by("number").join(", ")} not in your documents`);
  if (by("term").length) parts.push(`${by("term").join(", ")} not in your documents`);
  if (by("keyword").length) parts.push(`posting term${by("keyword").length > 1 ? "s" : ""} ${by("keyword").join(", ")} not backed by your documents`);
  if (by("denied").length) parts.push(`you told the agent you don't have ${by("denied").join(", ")}`);
  return parts.join("; ");
}
