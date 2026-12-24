// Salary handling shared by the search, "add a role from its link" and the
// gate validator: a short display string, a deterministic
// comp score (both computed in code from a VERBATIM quote — never
// model-guessed), and Gate C — whether that quote may be called "posted".

// Hourly pay ("$35/hr", "$40 - $55 per hour") used to be read as thousands —
// "$35/hr" displayed as "$35K". It's recognised now: shown as hourly, and
// annualised (× 2,080 hours) only for the comp score.
const HOURLY = /\/\s*h(ou)?r\b|per\s+hour|hourly|\/\s*hour/i;
const HOURS_PER_YEAR = 2080;

const rawNums = q => ((q || "").match(/\$?\s?\d[\d,]*(?:\.\d+)?\s*[kK]?/g) || [])
  .map(m => ({ n: parseFloat(m.replace(/[$,\s]/g, "")), k: /k/i.test(m) }));

export const isHourly = q => HOURLY.test(q || "") && rawNums(q).some(x => !x.k && x.n >= 7 && x.n < 1000);

/** Annual dollar figures in a quote (hourly rates annualised). */
export const moneyNums = q => {
  if (isHourly(q)) return rawNums(q).filter(x => !x.k && x.n >= 7 && x.n < 1000).map(x => x.n * HOURS_PER_YEAR);
  return rawNums(q).map(({ n, k }) => (k || n < 1000 ? n * 1000 : n)).filter(n => n >= 20000 && n < 3000000);
};

// Gate B/B2: the figure only, under 40 chars, with an explicit provenance
// marker. Returns null when there is no quote — the caller then writes NO
// salary field at all, rather than the string "TBD" with an empty
// salarySource. That combination breaks Gate B (a salary always says where it
// came from), and it was the most costly bug an earlier version had: written
// at scale, every such row had to be repaired by hand.
export function salaryDisplay(quote, posted = true) {
  const mark = posted ? "(posted)" : "(est.)";
  if (isHourly(quote)) {
    const hs = rawNums(quote).filter(x => !x.k && x.n >= 7 && x.n < 1000).map(x => x.n);
    const f = n => "$" + (Number.isInteger(n) ? n : n.toFixed(2));
    const s = hs.length > 1 ? `${f(Math.min(...hs))}–${f(Math.max(...hs))}/hr ${mark}` : `${f(hs[0])}/hr ${mark}`;
    return s.length < 40 ? s : s.slice(0, 39);
  }
  const ns = moneyNums(quote);
  if (!ns.length) return null;
  const f = n => "$" + Math.round(n / 1000) + "K";
  const s = ns.length > 1 ? `${f(Math.min(...ns))}–${f(Math.max(...ns))} ${mark}` : `${f(ns[0])} ${mark}`;
  return s.length < 40 ? s : s.slice(0, 39);
}

export function compScore(quote, band) {
  const ns = moneyNums(quote);
  const target = band?.target || (band?.min && band?.max ? (band.min + band.max) / 2 : 0);
  if (!ns.length || !target) return null;
  const mid = (Math.min(...ns) + Math.max(...ns)) / 2;
  const r = mid / target;
  return r >= 1.3 ? 9 : r >= 1.1 ? 8 : r >= 0.95 ? 7 : r >= 0.8 ? 5 : 3;
}

// ---------- Gate C: "posted" only from the employer or its ATS ----------
// A range is "posted" only when it was read off the employer's own careers
// page or its applicant tracking system (ATS). A job board that copied the
// listing (jobright, LinkedIn, Indeed …) is a lead, not a source: its range is
// an estimate. This used to be checked only after the fact (validate-jobs.mjs);
// the search and "add a role" now apply it when they WRITE a salary — a role
// found through a copy (of a posting whose own page blocks scripts) was being
// labelled "posted".
export const PRIMARY = [
  /(^|\.)greenhouse\.io$/, /(^|\.)lever\.co$/, /(^|\.)myworkdayjobs\.com$/,
  /(^|\.)ashbyhq\.com$/, /(^|\.)rippling\.com$/, /(^|\.)icims\.com$/,
  /(^|\.)smartrecruiters\.com$/, /(^|\.)applytojob\.com$/, /(^|\.)jobvite\.com$/,
  /(^|\.)workable\.com$/, /(^|\.)bamboohr\.com$/, /(^|\.)oraclecloud\.com$/,
  /(^|\.)taleo\.net$/, /(^|\.)adp\.com$/
];
export const AGGREGATORS = /(^|\.)(ziprecruiter|indeed|linkedin|glassdoor|builtin|earnbetter|theladders|weekday\.works|jobleads|simplyhired|monster|dice|jobright|wellfound|otta|welcometothejungle|lensa|talent|jooble|careerbuilder|snagajob|hiring\.cafe|levels\.fyi|adzuna|ev\.careers)\./i;

export const hostOf = u => { try { return new URL(u).hostname.replace(/^www\./, "").toLowerCase(); } catch { return ""; } };
export function isPrimarySource(u) {
  const h = hostOf(u);
  if (!h) return false;
  if (AGGREGATORS.test(h + ".") || AGGREGATORS.test(h)) return false;
  if (PRIMARY.some(re => re.test(h))) return true;
  // A Greenhouse req shown on the employer's own site: …?gh_jid=<req id>.
  // (Such a link, acme.example/open-roles/…?gh_jid=…, matches neither rule
  // below, so a range the employer posts would be written as an estimate "not
  // from the employer's own page". Job boards were already turned away above,
  // whatever their links carry.)
  try { if (/^\d+$/.test(new URL(u).searchParams.get("gh_jid") || "")) return true; } catch { /* not a URL: fall through */ }
  // the employer's own site: careers.acme.com or acme.com/careers
  return /^careers\./.test(h) || /\/careers?\//i.test(String(u));
}

/**
 * Everything a job needs for its pay, with provenance, or null when the quote
 * holds no figure. `read` is false when the text came from somewhere other
 * than the URL itself (a search snippet, a copy found on the web).
 * @returns {{salary, salaryQuote, salarySource, comp, whyComp}|null}
 */
export function salaryFields(quote, { url, read = true, band } = {}) {
  const posted = read && isPrimarySource(url);
  const salary = salaryDisplay(quote, posted);
  if (!salary) return null;
  const comp = compScore(quote, band);
  const q = String(quote).slice(0, 80);
  const whyComp = posted
    ? (comp ? { note: `Posted "${q}" vs your target band — deterministic mapping, not a model guess.`, src: url } : null)
    : { note: `Listed as "${q}" ${read ? `on ${hostOf(url) || "a job board"}` : "in a copy of the posting found by web search"} — not the employer's own page, so it's an estimate until their page confirms it.`, src: url };
  return { salary, salaryQuote: String(quote), salarySource: posted ? "posted" : "estimate", comp, whyComp };
}
