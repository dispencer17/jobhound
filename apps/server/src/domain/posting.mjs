// Fetch the text of ONE job posting, as faithfully as possible.
//
// Tailoring is only as good as the requirements it reads. Applicant tracking
// systems (ATS) serve their posting pages as JavaScript shells, so a plain
// fetch of the URL often returns a cookie banner and nothing else. The big four
// publish the same content as JSON, so those are read directly; everything else
// falls back to schema.org JobPosting JSON-LD (which most career sites embed for
// Google Jobs), and only then to stripped page text.
//
// Rules learned from live reqs misread:
//   * A closed req is reported as `gone`, from the ATS's own record of it. A
//     dead Greenhouse req's page answers 302 to /<token>?error=true — the
//     board's index, a page full of text — and a dead Workday req's page
//     answers 200 with a JavaScript shell. Read as pages, both look alive. The
//     single-job APIs answer a clean 404.
//   * Greenhouse `content` is HTML escaped as entities, sometimes twice over
//     ("&amp;mdash;"). Unescaped once, a literal "&mdash;" was left between two
//     pay figures and a POSTED range read as "no range stated".
//   * A Greenhouse req shown on the employer's own site (…?gh_jid=123) can be
//     read through its board when the caller knows which board that is.
//
// The network is passed in (opts.fetch) so tests never touch it; a caller that
// passes nothing gets the global fetch, as before. So is a way to stop
// (opts.signal): a cancelled read is THROWN, never returned as "unreadable" —
// an unreadable page is a finding that gets written down, and a cancel isn't.
//
// Every request goes through net.mjs guardFetch: the link is whatever a user,
// a job board or a web page says it is, and fetched from this server
// "http://127.0.0.1:8787/…" is the server itself. A private address — given,
// or redirected to — is refused before it is asked anything.
import { guardFetch, blockedUrlReason, refusal, timeLimit, USER_AGENT } from "./net.mjs";

const UA = { "User-Agent": USER_AGENT, Accept: "text/html,application/json;q=0.9,*/*;q=0.8" };
const TIMEOUT = 20000;

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", hellip: "…", bull: "•", middot: "·" };
export function decodeEntities(s) {
  return String(s ?? "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      // A number that is no character ("&#99999999999;") is left as written.
      // String.fromCodePoint throws on one, and a throw here once meant a
      // whole board went unread because of a typo in one posting's text.
      return cp >= 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : m;
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}

// Text that was escaped more than once. Greenhouse's API escapes `content`
// as entities, and what it escapes is often already-escaped HTML, so a dash
// arrives as "&amp;mdash;". One pass leaves "&mdash;" in the text, and a
// salary pattern that expects "-", "–" or "—" between two figures walks
// straight past a posted range. Keep going
// until nothing changes — but three passes at most, so text that is ABOUT
// entities isn't unwrapped forever.
export function decodeEntitiesDeep(s, maxPasses = 3) {
  let text = String(s ?? "");
  for (let pass = 0; pass < maxPasses; pass++) {
    const next = decodeEntities(text);
    if (next === text) break;
    text = next;
  }
  return text;
}

// HTML → readable text that keeps list and paragraph breaks (the model reads
// "Requirements:\n• 5+ years …" far better than one run-on line).
const ANY_TAG = { tag: /<[^>]+>/g, li: /<li[^>]*>/gi };
// Only what is WRITTEN like a tag: "<p>", "</li>", "<br/>", "<a href=…>", a
// comment. For text that has already been through one unescape, where a "<"
// is as likely to be "less than" as the start of markup.
//
// Written like a tag means: a name, then either nothing (bar a closing slash)
// or attributes of which at least one is given a value. "Anything from a name
// to the next >" is not enough — "defect rate <limit and yield >95%" is a
// name followed by two would-be attributes, and was deleted. The same goes
// for the list-item pattern: "<li" is how "<limit" starts.
//
// A name may carry a namespace: postings pasted from Word are full of
// "<o:p></o:p>", and those are markup too.
//
// Both patterns look only up to the FIRST "=", so no text is gone over twice.
// Written the obvious way ("\s[^<>]*=") they took time growing with the square
// of the text when an opening sign was followed by a long run of "=" and
// nothing closed it — tens of seconds of a stalled server on one page.
// Comments are not in the pattern at all: see dropComments.
const TAG_SHAPED = {
  tag: /<\/?[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)?(?:\s*\/?|\s[^<>=]*=[^<>]*)>/gi,
  li: /<li(?:\s*\/?|\s[^<>=]*=[^<>]*)>/gi,
  comments: true
};

/**
 * Every HTML comment replaced by a space. A comment ends at the first "-->"
 * after it opens, as a browser reads it: "<!-- a <!-- b -->" is ONE comment.
 *
 * A scan, not a pattern. A pattern is retried from every "<!--" in turn, and a
 * page holding thousands of them with no "-->" took time growing with the
 * square of its length; the way round that inside a pattern ("give up at the
 * next <!--") cut "<!-- a <!-- b -->" in two and left "<!-- a" as text. Here,
 * once no "-->" follows one opener none can follow a later one, so the scan
 * stops.
 */
export function dropComments(s) {
  const text = String(s ?? "");
  let out = "", at = 0;
  for (;;) {
    const open = text.indexOf("<!--", at);
    if (open < 0) break;
    const close = text.indexOf("-->", open + 4);
    if (close < 0) break;
    out += text.slice(at, open) + " ";
    at = close + 3;
  }
  return at ? out + text.slice(at) : text;
}

// Lower case for the ASCII letters only, so every index in the copy is the
// same index in the original. (toLowerCase can change a string's length:
// "İ" becomes two characters.) Tag names are ASCII, and a case-blind pattern
// matches nothing else for them.
const lowerAscii = s => s.replace(/[A-Z]+/g, m => m.toLowerCase());

/**
 * Every <name …>…</name> block of the given tags replaced by a space — what
 * `/<script[\s\S]*?<\/script>|<style…/gi` did, opener to the first closer
 * after it, case-blind.
 *
 * A scan, not a pattern, for the reason dropComments gives: a pattern is
 * retried from every opener in turn, and a page of openers with no closer
 * took time growing with the square of its length. Here, once one
 * opener of a tag has no closer after it, no later one can, and that tag is
 * done with.
 * @param {string} s
 * @param {string[]} names  lower-case tag names, e.g. ["script", "style"]
 */
export function dropBlocks(s, names) {
  const text = String(s ?? "");
  const lower = lowerAscii(text);
  const live = new Set(names);
  let out = "", at = 0;
  for (;;) {
    let best = null;
    for (const name of live) {
      const open = lower.indexOf(`<${name}`, at);
      const close = open < 0 ? -1 : lower.indexOf(`</${name}>`, open + name.length + 1);
      if (close < 0) { live.delete(name); continue; }
      if (!best || open < best.open) best = { open, end: close + name.length + 3 };
    }
    if (!best) break;
    out += text.slice(at, best.open) + " ";
    at = best.end;
  }
  return at ? out + text.slice(at) : text;
}

/**
 * `s.replace(pattern, by)` for a pattern whose every match ends at ">", run
 * only up to the last ">" in the text. The result is the same — no match can
 * end after it — but "<[^>]+>" and "<li[^>]*>" no longer run to the end of the
 * text from every "<" that comes after it, which took time growing with the
 * square of the text.
 */
export function replaceTagLike(s, pattern, by) {
  const text = String(s ?? "");
  const last = text.lastIndexOf(">");
  return last < 0 ? text : text.slice(0, last + 1).replace(pattern, by) + text.slice(last + 1);
}

// A comment comes off before the tags do, so a tag inside one goes with it.
const commentsOff = (s, on) => (on ? dropComments(s) : s);
const toText = (html, { tag, li, comments }) => decodeEntities(replaceTagLike(commentsOff(
  replaceTagLike(dropBlocks(String(html ?? ""), ["script", "style", "noscript", "svg"]), li, "\n• ")
    .replace(/<\/(p|div|h[1-6]|li|ul|ol|tr|section|article)>|<br\s*\/?>/gi, "\n"), comments), tag, " "))
  .replace(/[ \t ]+/g, " ")
  .replace(/ *\n */g, "\n")
  .replace(/\n{3,}/g, "\n\n")
  .trim();
export function htmlToText(html) {
  return toText(html, ANY_TAG);
}

/**
 * HTML that arrives escaped as entities — Greenhouse's `content` — as text.
 *
 * Escaped once is what the API documents, and that is read exactly as it
 * always was: unescape, strip the tags, unescape what the text itself holds.
 * But what Greenhouse escapes is often already escaped ("&amp;mdash;", and
 * sometimes a level deeper), so up to two more rounds follow, each stripping
 * the markup the last one uncovered and unescaping again.
 *
 * Those later rounds strip only what is WRITTEN like a tag. Unescaping it all
 * first and stripping afterwards — the obvious way — turns "fill weight
 * &lt; 500 g and seal strength &gt; 98%" into "<" … ">" and then deletes
 * everything between the two signs as if it were one long tag. A posting's
 * requirements are exactly where "<5 ppm" and ">5 years" turn up.
 */
export function escapedHtmlToText(content, extraPasses = 2) {
  let text = htmlToText(decodeEntities(content));
  for (let pass = 0; pass < extraPasses; pass++) {
    const next = toText(text, TAG_SHAPED);
    if (next === text) break;
    text = next;
  }
  return text;
}

/**
 * Let go of a response nobody is going to read.
 *
 * An unread body keeps its connection open until the garbage collector
 * happens to notice it. A program that exits minutes later gets away with
 * that; this server runs for weeks, and a liveness check
 * answers from the status line alone — the body of a live req is the whole
 * posting, every time. Never throws: a body that is already read or locked,
 * or a test's stand-in with no body at all, is simply left alone.
 */
export function discardBody(r) {
  try { r?.body?.cancel?.()?.catch?.(() => {}); } catch { /* nothing to let go of */ }
}

/**
 * The start of a response's text: at most `max` bytes are read, and the rest
 * of the body is let go.
 *
 * The link is whatever a tracked role, a pasted URL or a web search says it
 * is. `(await r.text()).slice(0, max)` reads ALL of it first — a page that
 * streams without end, or a link to a 4 GB download, is pulled into memory
 * for as long as the time limit allows, to look at its first few thousand
 * characters. A response with no stream to read (an empty body, a test's
 * stand-in) falls back to text().
 * @param {Response} r
 * @param {number} max  bytes read, and characters returned, at most
 */
export async function textUpTo(r, max) {
  const reader = r?.body?.getReader?.();
  if (!reader) return String(await r.text()).slice(0, max);
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    while (bytes < max) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    // Whatever is left is not wanted — and says so even when the read failed.
    reader.cancel().catch(() => {});
  }
  return text.slice(0, max);
}

// The status rides along on the error: a 404 from an ATS's own single-job API
// is an answer ("that req is gone"), not just a failure to read.
async function getJSON(url, f, init = {}) {
  const r = await f(url, { ...init, headers: { ...UA, Accept: "application/json", ...(init.headers || {}) }, signal: timeLimit(TIMEOUT, init.signal) });
  if (!r.ok) {
    discardBody(r);
    const e = new Error(`${new URL(url).hostname} → HTTP ${r.status}`);
    e.status = r.status;
    throw e;
  }
  return r.json();
}

const isGone = status => status === 404 || status === 410;

/**
 * A link saved from the application form, as the posting it belongs to:
 *   jobs.lever.co/<co>/<id>/apply · jobs.ashbyhq.com/<co>/<id>/application
 *   <tenant>.wdN.myworkdayjobs.com/…/<Title>_<id>/apply[/applyManually|…]
 * It is the same req one or two path segments on, but compared as a URL it
 * matches nothing the board lists (so a healthy role reads as absent), and
 * asked of Workday's job-detail endpoint it names a path that doesn't exist
 * (so it reads as closed). Any other link comes back exactly as it was given.
 */
const APPLY_TAIL = /\/(?:apply(?:\/(?:applyManually|useMyLastApplication|autofillWithResume))?|application)\/?$/i;
export function withoutApplyTail(url) {
  const given = String(url ?? "");
  let u;
  try { u = new URL(given); } catch { return given; }
  const path = u.pathname.replace(APPLY_TAIL, "");
  if (path === u.pathname) return given;
  u.pathname = path || "/";
  return u.href;
}

/**
 * Which Greenhouse board and req a posting URL names, or null.
 *   job-boards.greenhouse.io/{token}/jobs/{id}  ·  boards.greenhouse.io/{token}/jobs/{id}
 *   boards.greenhouse.io/embed/job_app?for={token}&token={id}
 *   {employer's own site}/…?gh_jid={id}   — only when the caller says which
 *                                           board it is: the URL doesn't.
 * The id is read from the PATH (or a named parameter), never by splitting the
 * URL as a string: Greenhouse's own URLs end "…/jobs/4000012345?gh_jid=4000012345",
 * and "4000012345?gh_jid=4000012345" is not a req id (it made live reqs look
 * absent — see boards.mjs reqKey).
 * A board hosted in Greenhouse's other region (job-boards.eu.greenhouse.io)
 * also says which: `region`. Its reqs are not in the main API at all.
 * @param {string} url
 * @param {{type?:string, token?:string}|null} [board]  the board this employer's reqs live on, when known
 * @returns {{token:string, id:string, region?:string}|null}
 */
export function greenhouseRef(url, board = null) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const digits = v => (/^\d+$/.test(v || "") ? v : "");
  if (/(^|\.)greenhouse\.io$/i.test(u.hostname)) {
    const region = u.hostname.toLowerCase().match(/^(?:job-boards|boards|boards-api)\.([a-z0-9-]+)\.greenhouse\.io$/)?.[1];
    const where = region ? { region } : {};
    const m = u.pathname.match(/^\/([^/]+)\/jobs\/(\d+)/);
    if (m && m[1] !== "embed") return { token: m[1], id: m[2], ...where };
    const token = u.searchParams.get("for");
    const id = digits(u.searchParams.get("token")) || digits(u.searchParams.get("gh_jid"));
    return token && id ? { token, id, ...where } : null;
  }
  const id = digits(u.searchParams.get("gh_jid"));
  return id && board?.type === "greenhouse" && board.token ? { token: board.token, id } : null;
}

/**
 * Greenhouse's single-job endpoint: 200 while the req is open, a clean 404
 * once it is closed.
 *
 * A regional board is asked of its own region's API. The main API answers 404
 * for every req on one — the very answer that means "closed" — so asking the
 * wrong place would be worse than not asking: if the regional host can't be
 * reached the check comes back "couldn't tell", which nobody acts on.
 */
export const greenhouseJobApiUrl = ({ token, id, region }) =>
  `https://boards-api${/^[a-z0-9-]+$/.test(region || "") ? `.${region}` : ""}.greenhouse.io/v1/boards/${encodeURIComponent(token)}/jobs/${encodeURIComponent(id)}`;

/**
 * Workday's job-detail endpoint for a public job URL, or null when the URL
 * isn't one.
 *   https://{tenant}.wd{n}.myworkdayjobs.com/{locale?}/{site}/job/{path…}
 *   → https://{tenant}.wd{n}.myworkdayjobs.com/wday/cxs/{tenant}/{site}/job/{path…}
 * Everything after "/{site}/" is appended to the CXS base exactly as it is.
 * One extra "job/" segment and Workday answers 422 — which reads like a dead
 * req and isn't one. For the same reason a link saved from the Apply form is
 * asked about without its "/apply" (withoutApplyTail).
 */
export function workdayJobApiUrl(url) {
  let u;
  try { u = new URL(withoutApplyTail(url)); } catch { return null; }
  const host = u.hostname.match(/^([^.]+)\.(wd\d+)\.myworkdayjobs\.com$/i);
  if (!host) return null;
  const parts = u.pathname.split("/").filter(Boolean);
  const jobAt = parts.indexOf("job");
  if (jobAt < 1 || jobAt === parts.length - 1) return null;
  return `https://${u.hostname}/wday/cxs/${host[1]}/${parts[jobAt - 1]}/${parts.slice(jobAt).join("/")}`;
}

async function greenhouse(u, { fetch: f, board, signal }) {
  const ref = greenhouseRef(u.href, board);
  if (!ref) return null;
  let j;
  try { j = await getJSON(`${greenhouseJobApiUrl(ref)}?pay_transparency=true`, f, { signal }); }
  catch (e) {
    if (isGone(e.status)) return { gone: true, status: e.status, source: "greenhouse-api" };
    throw e;
  }
  // Greenhouse double-encodes: content is HTML escaped as entities — and
  // sometimes escaped again on top of that (escapedHtmlToText).
  const pay = (j.pay_input_ranges || []).map(p => `${p.title || "Pay"}: ${p.min_cents / 100}–${p.max_cents / 100} ${p.currency_type || ""}`).join("\n");
  return { title: j.title, location: j.location?.name || "", text: escapedHtmlToText(j.content) + (pay ? `\n\n${pay}` : ""), source: "greenhouse-api" };
}

async function lever(u, { fetch: f, signal }) {
  const m = u.pathname.match(/^\/([^/]+)\/([0-9a-f-]{36})/i);
  if (!m) return null;
  const j = await getJSON(`https://api.lever.co/v0/postings/${m[1]}/${m[2]}`, f, { signal });
  const lists = (j.lists || []).map(l => `${l.text}\n${htmlToText(l.content)}`).join("\n\n");
  const salary = j.salaryRange ? `\n\nSalary: ${j.salaryRange.min}–${j.salaryRange.max} ${j.salaryRange.currency || ""} ${j.salaryRange.interval || ""}` : "";
  return {
    title: j.text, location: j.categories?.location || "",
    text: [j.descriptionPlain || htmlToText(j.description), lists, j.additionalPlain || htmlToText(j.additional)].filter(Boolean).join("\n\n") + salary,
    source: "lever-api"
  };
}

async function ashby(u, { fetch: f, signal }) {
  const m = u.pathname.match(/^\/([^/]+)\/([0-9a-f-]{36})/i);
  if (!m) return null;
  const board = decodeURIComponent(m[1]);
  const j = await getJSON(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(board)}?includeCompensation=true`, f, { signal });
  const job = (j.jobs || []).find(x => (x.id || "").toLowerCase() === m[2].toLowerCase() || (x.jobUrl || "").includes(m[2]));
  if (!job) return null;
  return {
    title: job.title, location: job.location || "",
    text: (job.descriptionPlain || htmlToText(job.descriptionHtml)) +
      (job.compensation?.compensationTierSummary ? `\n\nCompensation: ${job.compensation.compensationTierSummary}` : ""),
    source: "ashby-api"
  };
}

async function workday(u, { fetch: f, signal }) {
  const api = workdayJobApiUrl(u.href);
  if (!api) return null;
  let j;
  try { j = await getJSON(api, f, { signal }); }
  catch (e) {
    // 404 is Workday saying the req is closed. Anything else — above all 422,
    // its answer to a path it doesn't recognise — is OUR problem and proves
    // nothing about the req.
    if (isGone(e.status)) return { gone: true, status: e.status, source: "workday-api" };
    throw e;
  }
  const info = j.jobPostingInfo || {};
  return { title: info.title, location: info.location || "", text: htmlToText(info.jobDescription), source: "workday-api" };
}

/**
 * The contents of each <script …application/ld+json…>…</script> block, in
 * order — what `/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi`
 * found. A scan: that pattern went to the next ">" from every "<script" and
 * back again, and a page of "<script" openers took time growing with the
 * square of its length. Here each search starts where the last one
 * stopped: the tag's end and the type's place are kept until they are passed.
 */
function* ldJsonBlocks(html) {
  const lower = lowerAscii(html);
  const OPEN = "<script", TYPE = "application/ld+json", CLOSE = "</script>";
  let at = 0, gt = -1, type = -1;
  for (;;) {
    const open = lower.indexOf(OPEN, at);
    if (open < 0) return;
    const after = open + OPEN.length;
    if (gt < after) gt = lower.indexOf(">", after);           // the end of this opening tag
    if (type < after + 1) type = lower.indexOf(TYPE, after + 1);
    // Nothing closes a tag from here on, or no tag from here on is JSON-LD.
    if (gt < 0 || type < 0) return;
    if (type + TYPE.length > gt) { at = open + 1; continue; }   // a script, but not JSON-LD
    const close = lower.indexOf(CLOSE, gt + 1);
    if (close < 0) return;                                      // nor can any later one close
    yield html.slice(gt + 1, close);
    at = close + CLOSE.length;
  }
}

/**
 * The first "<name" to the LAST "</name>" (case-blind), as the greedy
 * `/<name[\s\S]*<\/name>/i` found it, or "". By indexOf: the pattern was
 * retried from every opener when no closer followed.
 */
function outerBlock(html, name) {
  const lower = lowerAscii(html);
  const open = lower.indexOf(`<${name}`);
  if (open < 0) return "";
  const close = lower.lastIndexOf(`</${name}>`);
  return close >= open + name.length + 1 ? html.slice(open, close + name.length + 3) : "";
}

// schema.org JobPosting embedded for search engines — present on most career
// sites, including many that render everything else client-side.
function fromJsonLd(html) {
  for (const block of ldJsonBlocks(html)) {
    let data;
    try { data = JSON.parse(block.trim()); } catch { continue; }
    const items = [].concat(data?.["@graph"] || data || []);
    const jp = items.find(x => x && (x["@type"] === "JobPosting" || (Array.isArray(x["@type"]) && x["@type"].includes("JobPosting"))));
    if (jp?.description) {
      const loc = [].concat(jp.jobLocation || [])[0]?.address;
      return {
        title: jp.title || "", location: loc ? [loc.addressLocality, loc.addressRegion].filter(Boolean).join(", ") : "",
        company: jp.hiringOrganization?.name || "",
        text: htmlToText(decodeEntities(jp.description)), source: "json-ld"
      };
    }
  }
  return null;
}

// Where a dead Greenhouse req's page lands: the board's index, with
// ?error=true on the end. It is a page full of other people's job titles, and
// would otherwise be read as "the posting".
function isGreenhouseErrorPage(landed) {
  try {
    const u = new URL(landed);
    return /(^|\.)greenhouse\.io$/i.test(u.hostname) && u.searchParams.get("error") === "true";
  } catch { return false; }
}

// `gone` is left off when the ATS's own record of the req was just read and
// said it exists (its text was only too short to use): the page disagreeing
// with that record is not the req being closed.
const goneResult = (status, source, gone = true) =>
  ({ ok: false, text: "", source, error: `posting returned HTTP ${status} — it may be closed`, ...(gone ? { gone: true } : {}) });

// Where a page sends someone who is not signed in: the employer's own login,
// LinkedIn's "authwall", a single-sign-on hop. A 200 from one of those is a
// form asking for a password, not the posting.
const SIGN_IN_PATH = /\/(?:log-?in|sign-?in|sign_in|signon|sso|authwall|auth|oauth2?|session\/new|users\/sign_in)(?:\/|$)/i;
function isSignInPage(landed) {
  try { return SIGN_IN_PATH.test(new URL(landed).pathname); } catch { return false; }
}

// How long a pasted link's free details may keep the user waiting: the app
// adds the role once they are in, or once this runs out.
export const PEEK_TIMEOUT = 6000;
const peekText = v => (typeof v === "string" ? v.trim().slice(0, 200) : "");

/**
 * The title and location of a posting on Greenhouse, Lever or Ashby, read
 * from the ATS's own public JSON: what the app shows the moment a link is
 * pasted, before the agent has read the posting. The app asks Job Hound for
 * this rather than asking the board itself, so the board hears Job Hound's
 * User-Agent and never the browser's, nor a paired phone's own address.
 *
 * Best effort. Any other link, an address on this computer or the home
 * network, a closed req, a failure, the time limit or a cancel gives {}: the
 * agent's lookup fills the same fields a minute later. Only those three
 * APIs are ever asked; reading the page itself is the agent's work.
 * @param {string} url
 * @param {{fetch?: typeof fetch, signal?: AbortSignal, timeoutMs?: number}} [opts]
 * @returns {Promise<{role?: string, loc?: string}>}
 */
export async function peekPosting(url, opts = {}) {
  let u;
  try { u = new URL(String(url ?? "")); } catch { return {}; }
  if (!/^https?:$/.test(u.protocol) || blockedUrlReason(u)) return {};
  const host = u.hostname.toLowerCase();
  const read = greenhouseRef(u.href) ? greenhouse
    : /(^|\.)lever\.co$/.test(host) ? lever
    : /(^|\.)ashbyhq\.com$/.test(host) ? ashby
    : null;
  if (!read || opts.signal?.aborted) return {};
  try {
    const r = await read(u, { fetch: guardFetch(opts.fetch || globalThis.fetch), signal: timeLimit(opts.timeoutMs ?? PEEK_TIMEOUT, opts.signal) });
    if (!r || r.gone) return {};
    const out = {};
    const role = peekText(r.title), loc = peekText(r.location);
    if (role) out.role = role;
    if (loc) out.loc = loc;
    return out;
  } catch {
    return {};
  }
}

/**
 * @param {string} url
 * @param {{fetch?: typeof fetch, board?: {type:string, token?:string}, signal?: AbortSignal}} [opts]
 *        fetch — the network (defaults to the global fetch);
 *        board — the board this employer's reqs live on, when the caller knows
 *                it (lets a "…?gh_jid=" link on the employer's own site be read
 *                through Greenhouse);
 *        signal — the caller's "stop". Once it fires this REJECTS with the
 *                signal's reason; every other failure is a result, as before.
 * @returns {Promise<{ok:boolean, text:string, title?:string, location?:string, company?:string, source:string, error?:string, gone?:boolean}>}
 *          `gone: true` — the posting's own system says the req no longer
 *          exists (as opposed to "we couldn't read it").
 */
export async function fetchPosting(url, opts = {}) {
  const f = guardFetch(opts.fetch || globalThis.fetch);
  const { signal } = opts;
  signal?.throwIfAborted();
  let u;
  try { u = new URL(url); } catch { return { ok: false, text: "", source: "none", error: "no valid posting URL" }; }
  if (!/^https?:$/.test(u.protocol)) return { ok: false, text: "", source: "none", error: "not an http(s) URL" };
  // A link to this computer or the home network is no posting, whoever gave
  // it. Refused before anything — the ATS APIs included — is asked about it.
  const refused = blockedUrlReason(u);
  if (refused) return { ok: false, text: "", source: "none", error: refusal(u.href, refused) };
  const host = u.hostname.toLowerCase();
  const isGreenhouse = !!greenhouseRef(u.href, opts.board);
  const tries = [];
  if (isGreenhouse) tries.push(greenhouse);
  if (/(^|\.)lever\.co$/.test(host)) tries.push(lever);
  if (/(^|\.)ashbyhq\.com$/.test(host)) tries.push(ashby);
  if (/myworkdayjobs\.com$/.test(host)) tries.push(workday);
  const errors = [];
  // Did an ATS API answer with this req's own record? Then the req exists,
  // whatever the page behind it does next.
  let listedByAts = false;
  for (const read of tries) {
    try {
      const r = await read(u, { fetch: f, board: opts.board, signal });
      // The ATS's own record says the req is gone. Stop here: the page behind
      // it would look alive (see the note at the top of this file).
      if (r?.gone) return goneResult(r.status, r.source);
      // A record, not just a 200: an empty object proves nothing about the req.
      if (r && (r.title || r.text)) listedByAts = true;
      if (r && r.text && r.text.length > 200) return { ok: true, ...r, text: r.text.slice(0, 30000) };
    } catch (e) {
      if (signal?.aborted) throw signal.reason;
      errors.push(e.message);
    }
  }
  try {
    // Redirects are followed by hand (net.mjs), each hop checked; r.url is where it landed.
    const r = await f(url, { headers: UA, signal: timeLimit(TIMEOUT, signal) });
    if (isGone(r.status)) { discardBody(r); return goneResult(r.status, "html", !listedByAts); }
    // The API couldn't be asked (it was down), but the page itself landed on
    // Greenhouse's "no such job" redirect. Either way that page is the board's
    // index, and is never read as the posting.
    if (isGreenhouse && isGreenhouseErrorPage(r.url)) {
      discardBody(r);
      return { ok: false, text: "", source: "html", error: "posting redirected to the board's \"job not found\" page — it may be closed", ...(listedByAts ? {} : { gone: true }) };
    }
    // Anything but a success is not the posting: a 403 is a "blocked" page,
    // a 500 an error page, and either one's text read as the posting went on
    // to the model as the requirements. Nor is a sign-in form the posting.
    if (!r.ok) {
      discardBody(r);
      errors.push(`the page answered HTTP ${r.status}`);
      return { ok: false, text: "", source: "html", status: r.status, error: errors.join("; ") };
    }
    if (isSignInPage(r.url || url)) {
      discardBody(r);
      errors.push("the link led to a sign-in page, not the posting");
      return { ok: false, text: "", source: "html", error: errors.join("; ") };
    }
    const html = await textUpTo(r, 2_000_000);
    const ld = fromJsonLd(html);
    if (ld && ld.text.length > 200) return { ok: true, ...ld, text: ld.text.slice(0, 30000) };
    const body = outerBlock(html, "main") || outerBlock(html, "body") || html;
    const text = htmlToText(body);
    if (text.length > 400) return { ok: true, text: text.slice(0, 30000), source: "html" };
    errors.push(`page text too short (${text.length} chars) — probably rendered by JavaScript`);
  } catch (e) {
    if (signal?.aborted) throw signal.reason;
    errors.push(e.message);
  }
  return { ok: false, text: "", source: "none", error: errors.join("; ") || "unreadable" };
}
