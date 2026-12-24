// Layer 1 — deterministic fetch. No LLM anywhere in this file.
// ATS (Applicant Tracking System) boards expose public JSON listing endpoints;
// we poll them, normalize, and keyword-prefilter against the user's profile.
// Serial fetches with a delay — each board is polled ONCE per run.
//
// Rules learned the hard way. Each one stops a false deprecation: a live req
// reported as closed.
//   * reqs are matched by REQ ID, not by comparing URLs (reqKey). The same req
//     is written differently by the board and by the link we stored: Workday
//     adds "-1" to the id, Greenhouse adds "?gh_jid=…" and uses two hostnames.
//   * a Workday read is bounded by the total the tenant reports — the largest
//     it reported on any page — and is only complete when the count matches.
//   * a Greenhouse or Workday req's liveness is asked of the ATS's single-job
//     API. A dead req's PAGE still answers 200 (or redirects to one that does).
//   * a page that says "this role is closed" is reported as `closed`, so Gate A
//     (the rule for deciding a role has closed, lanes.mjs) can tell the
//     employer's own words from a failed fetch.
//   * a board that lists reqs worldwide is filtered by place, strictly.
//
// The network and the waits between requests are passed in (opts.fetch,
// opts.sleep) so tests never touch either. A caller that passes nothing gets
// the global fetch and a real timer, exactly as before.
//
// So is a way to stop (opts.signal — the task's own, when a search is
// cancelled). Reading the roster takes minutes, and everything here turns a
// failed request into a finding: a board that "FAILED", a posting that
// "couldn't be read". A cancel is neither, so once the signal has fired these
// functions REJECT with its reason instead of returning one of those.
import { BOARDS, MAX_WORKDAY_REQUESTS } from "./config.mjs";
import { decodeEntities, dropComments, dropBlocks, replaceTagLike, greenhouseRef, greenhouseJobApiUrl, workdayJobApiUrl, withoutApplyTail, discardBody, textUpTo } from "./posting.mjs";
import { guardFetch, limitFromNow, timeLimit, USER_AGENT } from "./net.mjs";

const UA = { "User-Agent": USER_AGENT };
// A wait that a cancel ends at once (the timer is cleared, not left to run).
const realSleep = (ms, signal) => new Promise(resolve => {
  const t = setTimeout(() => { signal?.removeEventListener?.("abort", done); resolve(); }, ms);
  const done = () => { clearTimeout(t); resolve(); };
  signal?.addEventListener?.("abort", done, { once: true });
});
// Looked up when called, not when this file is imported: a test (or a host)
// that swaps globalThis.fetch after import must still be honoured.
//
// Every request goes through net.mjs guardFetch. A tracked link is whatever
// was stored, a board comes from a settings row, and either can redirect: a
// private address — this server at 127.0.0.1:8787, the router — is refused
// before it is asked anything, and the refusal is an ordinary failure (a
// board that "FAILED", a check that is "ambiguous"), never a crash.
const netOf = opts => {
  const signal = opts?.signal || null;
  const sleep = opts?.sleep || realSleep;
  // Workday's pacer: the caller's (a search shares one between its board
  // poll, its checks and its posting reads), or one for this call alone.
  const pacer = opts?.workdayPacer || workdayPacer({ sleep, now: opts?.now, signal });
  return {
    fetch: guardFetch(pacer.wrap(opts?.fetch)),
    sleep,
    signal,
    pacer,
    within: ms => timeLimit(ms, signal)
  };
};

// A wait during which a cancel REJECTS at once with its reason, however long
// the wait was going to be (a Retry-After can be a minute).
function waitMs(ms, sleep, signal) {
  if (!signal) return Promise.resolve(sleep(ms));
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(sleep(ms, signal)).then(
      () => { signal.removeEventListener("abort", onAbort); signal.aborted ? reject(signal.reason) : resolve(); },
      e => { signal.removeEventListener("abort", onAbort); reject(e); });
  });
}
const waitFor = (net, ms) => waitMs(ms, net.sleep, net.signal);

// ---------- Workday's pace ----------
// Workday is one service behind every tenant, and it limits how fast it is
// asked: requests a few seconds apart draw a 429 challenge, now and then even
// at 8 seconds, and even at 12 after some two dozen (so a poll
// sends no more than MAX_WORKDAY_REQUESTS). So every
// request to a *.myworkdayjobs.com address — a board's search, a req's own
// record, a posting's page — waits until WORKDAY_GAP_MS have passed since the
// last one ENDED. Time spent on other boards counts toward the gap, and other
// boards never wait for it.
export const WORKDAY_GAP_MS = 12000;
const onWorkday = url => {
  try { return /\.myworkdayjobs\.com$/i.test(new URL(String(url)).hostname); } catch { return false; }
};
/**
 * A pacer for Workday requests, shared by everything one search sends.
 * `wrap(fetch)` gives a fetch that, for a Workday address, waits its turn
 * (one at a time, the gap after the last) and then asks; any other address
 * goes straight through. The request's own time limit starts when it is sent
 * (net.mjs limitFromNow). A cancel (`signal`) ends a wait at once.
 * `limited` is set once Workday has refused a request twice running.
 * @param {{gapMs?: number, sleep?: (ms:number, signal?:AbortSignal) => Promise<void>, now?: () => number, signal?: AbortSignal|null}} [o]
 */
export function workdayPacer({ gapMs = WORKDAY_GAP_MS, sleep = realSleep, now = Date.now, signal = null } = {}) {
  const clock = typeof now === "function" ? now : Date.now;
  let last = null;
  let queue = Promise.resolve();
  const pacer = {
    gapMs,
    limited: false,
    wrap(f) {
      if (f?.workdayPacer === pacer) return f;
      const paced = (url, init) => {
        const ask = f || globalThis.fetch;
        if (!onWorkday(url)) return ask(url, init);
        const turn = queue.then(async () => {
          if (last !== null) {
            const left = last + gapMs - clock();
            if (left > 0) await waitMs(left, sleep, signal);
          }
          try { return await ask(url, limitFromNow(init)); } finally { last = clock(); }
        });
        queue = turn.catch(() => {});
        return turn;
      };
      paced.workdayPacer = pacer;
      return paced;
    }
  };
  return pacer;
}

// ---------- being asked to slow down ----------
// A 429, or a 403/503 that carries Cloudflare's "cf-mitigated: challenge", is
// the service asking for fewer requests. It says nothing about the board or
// the req: never "broken", never "gone". The request is never disguised and
// no challenge is answered; we wait and ask once more, or stop asking.
export const LIMITED_MESSAGE = "Workday is limiting requests right now, so this board was not read. The next search tries again.";
/** Did this response ask us to slow down? */
export function askedToSlowDown(r) {
  if (!r) return false;
  if (r.status === 429) return true;
  if (r.status !== 403 && r.status !== 503) return false;
  const h = r.headers?.get?.("cf-mitigated");
  return typeof h === "string" && h.toLowerCase().includes("challenge");
}
// How long to wait before the one retry: the Retry-After the service gave
// (seconds or a date), capped, or a fixed wait when it gave none.
export const RETRY_AFTER_CAP_MS = 60000;
export const SLOW_DOWN_WAIT_MS = 30000;
export function retryWaitMs(r, now = Date.now()) {
  const raw = r?.headers?.get?.("retry-after");
  if (raw === null || raw === undefined || String(raw).trim() === "") return SLOW_DOWN_WAIT_MS;
  const text = String(raw).trim();
  let ms = /^\d+(\.\d+)?$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
  if (!Number.isFinite(ms)) return SLOW_DOWN_WAIT_MS;
  return Math.min(Math.max(ms, 0), RETRY_AFTER_CAP_MS);
}
class WorkdayLimited extends Error {
  constructor(kept) {
    super(LIMITED_MESSAGE);
    this.name = "WorkdayLimited";
    this.limited = true;
    this.kept = kept;   // what was read from this tenant before the refusal
  }
}

async function getJSON(url, net) {
  const r = await net.fetch(url, { headers: UA, signal: net.within(20000) });
  if (!r.ok) { discardBody(r); throw new Error(`${url} → ${r.status}`); }
  return r.json();
}

// HTML → one line of plain text.
//
// Greenhouse's API hands `content` over as HTML escaped into entities, and
// what it escapes is often already escaped: a dash arrives as "&amp;mdash;".
// The old single pass left "&mdash;" sitting between two pay figures, so a
// pattern expecting "-", "–" or "—" missed a POSTED range and the role was
// written up as "no range stated". So:
// strip the tags that are there, then unescape — up to three times — and after
// each pass strip the markup the unescaping uncovered.
//
// What unescaping uncovers is only treated as markup when it is WRITTEN like a
// tag ("<p>", "</li>", "<br/>", "<a href=…>"). Escaped text is very often not
// markup at all — "fill weight &lt; 500 g and seal strength &gt; 98%" — and the
// blunt pattern would delete everything between those two signs.
//
// Written like a tag means: a name, then either nothing (bar a closing slash)
// or attributes of which at least one is given a value. A name followed by
// anything at all is not enough: "weight <target and seal strength >98%" is a
// name and two would-be attributes, and was deleted (posting.mjs has the same
// rule for the same reason). A tag name may carry a namespace: postings pasted
// from Word are full of "<o:p></o:p>".
//
// The pattern is written so it can't go back over the same text twice: it
// looks up to the FIRST "=" (not any "="). Comments are taken off by a scan
// (posting.mjs dropComments), not by the pattern. The obvious forms are slow
// in a way that grows with the square of the text: a page carrying "&lt;a "
// and a long run of "=" with no closing sign, or thousands of "&lt;!--" with
// no "--&gt;", held the whole server for tens of seconds on a 200 KB page.
// Pages are whatever a tracked link serves. For the same reason the <style>
// and <script> blocks come off by a scan (posting.mjs dropBlocks), and the
// tag pattern "<…>" runs only up to the last ">" (replaceTagLike): both were
// retried from every opener nothing closed.
const BLOCKS = ["style", "script"];
const TAG_SHAPED = /<\/?[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)?(?:\s*\/?|\s[^<>=]*=[^<>]*)>/gi;
export const stripHtml = h => {
  let text = replaceTagLike(dropBlocks(String(h || ""), BLOCKS), /<[^>]+>/g, " ");
  for (let pass = 0; pass < 3; pass++) {
    // Comments first, so a tag inside one goes with it.
    const next = dropComments(dropBlocks(decodeEntities(text), BLOCKS)).replace(TAG_SHAPED, " ");
    if (next === text) break;
    text = next;
  }
  return text.replace(/\s+/g, " ").trim();
};

// ---------- which req is this? ----------
// "Is this role still on the employer's board?" used to be answered by
// comparing URLs. That comparison was wrong in two ways, and both times the
// board had been read COMPLETELY — so nothing else objected:
//   Workday     a board lists JR012345-1 while the stored link ends JR012345.
//               A healthy req was reported absent.
//   Greenhouse  the API returns ".../jobs/4000012345?gh_jid=4000012345"; split
//               on "/jobs/" that is "4000012345?gh_jid=4000012345", which
//               matches no stored link. Nearly every live req of one employer
//               was reported absent at once.
// A complete read makes a matching bug MORE dangerous, not less: it removes
// the doubt that would otherwise have stopped the write. So a req is known by
// its id, read out of the URL by its structure, and two URLs for the same req
// give the same key.

/** A URL without its ?query and #fragment. For the rare place a URL must be handled as a string. */
export const stripQuery = url => String(url || "").split(/[?#]/)[0];

/**
 * A Workday req id without the "-N" the board appends (JR012345-1 → JR012345).
 * Applied to BOTH sides of a comparison. Only a short suffix after an id that
 * already holds a number is dropped: in "R-12345" the number after the dash IS
 * the id.
 */
export function workdayReqId(id) {
  const s = String(id || "").trim();
  const m = s.match(/^(.*\d.*)-\d{1,2}$/);
  return m ? m[1] : s;
}

const hostOf = url => { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; } };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The req a posting URL names, as a key that is the same however the URL is
 * written — or "" when the URL carries no req id we know how to read (then
 * the URL itself is what gets compared).
 *   greenhouse:<id>           job-boards.greenhouse.io/x/jobs/<id>, boards.greenhouse.io/x/jobs/<id>?gh_jid=<id>,
 *                             <employer site>/…?gh_jid=<id>, …/embed/job_app?for=x&token=<id>
 *   workday:<tenant>:<id>     <tenant>.wdN.myworkdayjobs.com/[locale/]<site>/job/<place>/<Title>_<id>[-N]
 *   smartrecruiters:<id>      jobs.smartrecruiters.com/<Company>/<id>[-title-slug]
 *   lever:<uuid>              jobs.lever.co/<co>/<uuid>[/apply], jobs.eu.lever.co/<co>/<uuid>
 *   ashby:<uuid>              jobs.ashbyhq.com/<Co>/<uuid>[/application], <employer site>/…?ashby_jid=<uuid>
 * Greenhouse ids are unique across all of Greenhouse, so the board token is
 * not part of the key; Workday ids are only unique within a tenant.
 */
export function reqKey(url) {
  let u;
  // A link saved from the application form (…/apply) names the same req.
  try { u = new URL(withoutApplyTail(url)); } catch { return ""; }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const digits = v => (/^\d+$/.test(v || "") ? v : "");

  if (/(^|\.)greenhouse\.io$/.test(host)) {
    const m = u.pathname.match(/\/jobs\/(\d+)(?:\/|$)/);
    const id = m?.[1] || digits(u.searchParams.get("gh_jid")) || digits(u.searchParams.get("token"));
    return id ? `greenhouse:${id}` : "";
  }
  const jid = digits(u.searchParams.get("gh_jid"));
  if (jid) return `greenhouse:${jid}`;

  const wd = host.match(/^([a-z0-9-]+)\.wd\d+\.myworkdayjobs\.com$/);
  if (wd) {
    const seg = u.pathname.split("/").filter(Boolean);
    const jobAt = seg.indexOf("job");
    if (jobAt < 0 || jobAt === seg.length - 1) return "";
    let last = seg[seg.length - 1];
    try { last = decodeURIComponent(last); } catch { /* keep it as written */ }
    const cut = last.lastIndexOf("_");
    const id = cut >= 0 ? workdayReqId(last.slice(cut + 1)) : "";
    return id ? `workday:${wd[1]}:${id.toLowerCase()}` : "";
  }

  // Lever and Ashby name each req by a UUID of its own, the same on every form
  // of the link (the EU host, /apply, upper case, the employer's own page
  // carrying ?ashby_jid=). A UUID is unique on its own, so the key needs no
  // employer.
  if (host === "jobs.lever.co" || host === "jobs.eu.lever.co" || host === "jobs.ashbyhq.com") {
    const id = u.pathname.split("/").filter(Boolean)[1] || "";
    return UUID.test(id) ? `${host === "jobs.ashbyhq.com" ? "ashby" : "lever"}:${id.toLowerCase()}` : "";
  }
  const ashbyId = u.searchParams.get("ashby_jid") || "";
  if (UUID.test(ashbyId)) return `ashby:${ashbyId.toLowerCase()}`;

  if (host === "jobs.smartrecruiters.com" || host === "careers.smartrecruiters.com") {
    // The API gives a bare numeric id; the public link adds the title after it.
    const m = (u.pathname.split("/").filter(Boolean)[1] || "").match(/^(\d{6,})(?:-|$)/);
    return m ? `smartrecruiters:${m[1]}` : "";
  }
  return "";
}

export function normUrl(u) {
  try {
    const x = new URL(u);
    return (x.hostname.replace(/^www\./, "") + x.pathname.replace(/\/$/, "")).toLowerCase();
  } catch { return String(u || "").toLowerCase(); }
}

/**
 * normUrl, except where normUrl would make two DIFFERENT reqs look alike.
 * An employer that shows its Greenhouse reqs on its own site often serves
 * them all from one page — …/careers/job?gh_jid=111, …/careers/job?gh_jid=222
 * — and normUrl drops the query. Compared (or hashed into a job id) that way,
 * every req on the board would be the same posting. For those, the req id is
 * kept. Every other URL comes out exactly as normUrl gives it, so ids and
 * stored keys made before this rule are unchanged.
 */
export function postingIdentity(url) {
  const base = normUrl(url);
  const key = reqKey(url);
  if (key.startsWith("greenhouse:")) {
    const id = key.slice("greenhouse:".length);
    // The id must be in the path as a number of its own. Somewhere inside a
    // longer number is not enough: on …/careers/2026/job?gh_jid=20 and
    // …?gh_jid=26 both ids are "in" the path, and the two reqs were one.
    if (!new RegExp(`(^|\\D)${id}(\\D|$)`).test(base)) return `${base}?gh_jid=${id}`;
  }
  return base;
}

// Every posting leaves a fetcher in one shape, carrying its req key when its
// URL (or the API) gives one.
function posting(p, key = "") {
  const k = key || reqKey(p.url);
  return k ? { ...p, reqKey: k } : p;
}

// ---------- per-ATS fetchers → [{ company, title, location, url, postedAt, content, reqKey? }] ----------
async function greenhouse(b, opts, net) {
  const j = await getJSON(`https://boards-api.greenhouse.io/v1/boards/${b.token}/jobs?content=true`, net);
  return (j.jobs || []).map(x => {
    // The req id is the API's own `id` field — never something cut out of
    // absolute_url, which ends "?gh_jid=<id>" (see reqKey above).
    const reqId = x.id === undefined || x.id === null ? "" : String(x.id);
    return {
      ...posting({
        company: b.name, title: x.title, location: x.location?.name || "",
        url: x.absolute_url, postedAt: x.updated_at || "", content: stripHtml(x.content)
      }, reqId ? `greenhouse:${reqId}` : ""),
      reqId
    };
  });
}
async function lever(b, opts, net) {
  const j = await getJSON(`https://api.lever.co/v0/postings/${b.token}?mode=json`, net);
  return (j || []).map(x => posting({
    company: b.name, title: x.text, location: x.categories?.location || "",
    url: x.hostedUrl, postedAt: x.createdAt ? new Date(x.createdAt).toISOString() : "",
    // descriptionPlain is already text. Put through the tag stripper, its
    // "fill weight < 500 g and seal strength > 98%" lost everything between the
    // two signs, which look like one long tag.
    content: x.descriptionPlain ? String(x.descriptionPlain).replace(/\s+/g, " ").trim() : stripHtml(x.description)
  }));
}
async function ashby(b, opts, net) {
  const j = await getJSON(`https://api.ashbyhq.com/posting-api/job-board/${b.token}?includeCompensation=true`, net);
  return (j.jobs || []).map(x => posting({
    company: b.name, title: x.title, location: x.location || "",
    url: x.jobUrl || x.applyUrl, postedAt: x.publishedAt || "",
    content: stripHtml(x.descriptionHtml) + (x.compensation?.compensationTierSummary ? ` Compensation: ${x.compensation.compensationTierSummary}` : "")
  }));
}

// SmartRecruiters serves 100 postings a page. Reading only the first page and
// calling the board "covered" made every req past the hundredth look absent
// (a big employer's board lists thousands). So: page through, bounded, and a
// read that stops short of the total it was told is PARTIAL — which can't
// prove a req closed.
const SR_PAGE = 100;
const SR_MAX_PAGES = 10;
async function smartrecruiters(b, opts, net) {
  const out = [];
  const seen = new Set();
  let total = 0;
  let lastPageFull = false;
  for (let page = 0; page < SR_MAX_PAGES; page++) {
    const offset = page * SR_PAGE;
    const j = await getJSON(`https://api.smartrecruiters.com/v1/companies/${b.token}/postings?limit=${SR_PAGE}&offset=${offset}`, net);
    total = Math.max(total, Number(j.totalFound) || 0);
    const rows = j.content || [];
    for (const x of rows) {
      const url = `https://jobs.smartrecruiters.com/${b.token}/${x.id}`;
      if (seen.has(url)) continue;
      seen.add(url);
      out.push(posting({
        company: b.name, title: x.name, location: [x.location?.city, x.location?.region].filter(Boolean).join(", "),
        url, postedAt: x.releasedDate || "",
        content: "" // detail requires a second call; the extractor works from title/location if empty
      }));
    }
    lastPageFull = rows.length >= SR_PAGE;
    if (!lastPageFull) break;                              // a short page is the last page
    if (total > 0 && offset + SR_PAGE >= total) break;     // everything the board says it has
    if (page + 1 < SR_MAX_PAGES) await net.sleep(600);
  }
  out.total = total;
  // With a total to check against, the count must match it. With none, the
  // read is complete only if it ended on a short page.
  out.partial = total > 0 ? out.length !== total : lastPageFull;
  return out;
}

// Workday: the only major ATS with no GET listing endpoint. Its careers sites
// are React shells that POST to a documented JSON search API — which is why
// big employers "behind a JS portal" look unreachable when fetched as HTML.
// Paginates 20 at a time via an offset.
//
// Big employers list thousands of reqs, and
// reading only the newest 200 meant a relevant role from last month was never
// seen. So when the run has search terms (the profile's target titles), each
// term is its own query, up to 60 results each. Either way the read is PARTIAL
// when the board holds more than we fetched — and a partial read can't prove a
// req is closed, so coveredCompanies() leaves it out.
//
// Two things the tenant does that a naive loop gets wrong:
//   * `total` is only reliable on the first page. A tenant can report its
//     real total on page one and 0 on a later page; a loop trusting the latest
//     value stopped after two pages and live reqs read as absent. So the total
//     is the LARGEST any page reported.
//   * past the end it does not return an empty page — it starts again from the
//     beginning. A loop waiting for an empty page never ends: it collected
//     several times as many "postings" as the board held. So the loop is
//     bounded by the total, and a page with nothing new on it ends the read.
// And the read only counts as complete when the number of distinct reqs
// collected EQUALS that total. Anything else is partial: unknown, never absent.
const WD_PAGE = 20;
// A Workday tenant and a JazzHR token become part of the HOSTNAME that is
// fetched. Extra boards come from settings rows (profile.watch_boards, the
// boards the web search found) — JSON that somebody, or something, wrote. A
// tenant like "evil.example/x#" would send the request, and the search terms
// in it, to another site altogether. So only a plain hostname label will do.
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;
const WD_MAX_TERMS = 24;

// One tenant's read, as the scheduler below takes it forward a page at a time.
function wdTenant(b, termCount) {
  const wd = String(b.wd || 1);
  if (!HOST_LABEL.test(String(b.tenant || "")) || !/^\d{1,3}$/.test(wd) || !/^[^\s/?#]+$/.test(String(b.site || ""))) {
    return { b, invalid: `not a valid Workday board (tenant "${b.tenant}", site "${b.site}", wd "${wd}")` };
  }
  const host = `https://${b.tenant}.wd${wd}.myworkdayjobs.com`;
  return {
    b, host, base: `${host}/wday/cxs/${b.tenant}/${b.site}`,
    out: [], seen: new Set(), asked: 0, error: "", limited: false,
    // Per search term: the next page to ask for, whether the term is finished,
    // the reqs this term has shown (to spot a tenant wrapping around), and the
    // largest total any of its pages reported.
    terms: Array.from({ length: termCount }, () => ({ page: 0, done: false, seen: new Set(), total: 0 }))
  };
}

// A page of results into the tenant's read. Returns whether the term is done.
function wdTake(t, st, j) {
  st.total = Math.max(st.total, Number(j.total) || 0);
  const posts = Array.isArray(j.jobPostings) ? j.jobPostings : [];
  let fresh = 0;
  for (const x of posts) {
    // externalPath is site-relative, e.g. "/job/Ohio/Engineer_R1234"
    const url = `${t.host}/en-US/${t.b.site}${x?.externalPath || ""}`;
    if (!st.seen.has(url)) { st.seen.add(url); fresh++; }
    if (t.seen.has(url)) continue;
    t.seen.add(url);
    t.out.push(posting({
      company: t.b.name,
      title: x?.title,
      location: x?.locationsText || x?.bulletFields?.[1] || "",
      url,
      postedAt: x?.postedOn || "",
      content: "" // detail needs a second call per req; title+location prefilters fine
    }));
  }
  const offset = st.page * WD_PAGE;
  st.page++;
  return posts.length < WD_PAGE                         // a short page is the last page
    || !fresh                                           // nothing new: the tenant has wrapped around
    || (st.total > 0 && offset + WD_PAGE >= st.total);  // everything it says it has
}

/**
 * Read Workday tenants BREADTH FIRST, within a budget of requests: the first
 * page of the first term for every tenant, then the next term for every
 * tenant, and the second and third pages only once every tenant has had every
 * term. So with a budget of 24, twelve tenants get two terms each.
 * With `rotate`, every call asks for the first term (the title the user put
 * first), then starts the other terms, and the tenants, somewhere else each
 * time (opts.random), so the ones at the end of the lists are not always the
 * ones left out.
 *
 * Asked to slow down (askedToSlowDown), a request waits (retryWaitMs) and is
 * sent once more; refused again, Workday is asked nothing more by this pacer.
 * Every request is paced by the fetch itself (workdayPacer).
 *
 * @returns {Promise<object[]>} per tenant, in the order given: the state above,
 *          with `out` (postings, .total, .partial) and why it stopped.
 */
async function readWorkday(boards, opts, net, { budget = Infinity, rotate = false } = {}) {
  const given = Array.isArray(opts.searchTerms) ? opts.searchTerms.filter(s => typeof s === "string" && s.trim()).slice(0, WD_MAX_TERMS) : [];
  const searched = given.length > 0;
  const pages = (searched ? 60 : 200) / WD_PAGE;
  const random = typeof opts.random === "function" ? opts.random : Math.random;
  const startAt = n => {
    if (!rotate || n < 2) return 0;
    const r = Number(random());
    return Number.isFinite(r) ? Math.min(n - 1, Math.max(0, Math.floor(r * n))) : 0;
  };
  const turned = (list, k) => list.slice(k).concat(list.slice(0, k));
  const terms = searched ? [given[0], ...turned(given.slice(1), startAt(given.length - 1))] : [""];
  const states = boards.map(b => wdTenant(b, terms.length));
  const order = turned(states.filter(t => !t.invalid), startAt(states.filter(t => !t.invalid).length));
  const pacer = net.pacer;
  let spent = 0;
  const ask = async (t, body) => {
    for (let attempt = 0; ; attempt++) {
      spent++; t.asked++;
      opts.onWorkdayRequest?.(spent);
      const r = await net.fetch(`${t.base}/jobs`, {
        method: "POST",
        headers: { ...UA, "Content-Type": "application/json", Accept: "application/json" },
        body,
        signal: net.within(20000)
      });
      if (!askedToSlowDown(r)) return r;
      discardBody(r);
      if (attempt >= 1 || spent >= budget) { pacer.limited = true; return null; }
      await waitFor(net, retryWaitMs(r));
    }
  };
  rounds:
  for (let page = 0; page < pages; page++) {
    for (let ti = 0; ti < terms.length; ti++) {
      for (const t of order) {
        const st = t.terms[ti];
        if (t.error || t.limited || st.done || st.page !== page) continue;
        net.signal?.throwIfAborted();
        if (pacer.limited || spent >= budget) break rounds;
        let r;
        try {
          r = await ask(t, JSON.stringify({ appliedFacets: {}, limit: WD_PAGE, offset: page * WD_PAGE, searchText: terms[ti] }));
        } catch (e) {
          if (net.signal?.aborted) throw net.signal.reason;
          t.error = e.message;
          continue;
        }
        if (!r) { t.limited = true; break rounds; }
        if (!r.ok) { discardBody(r); t.error = `${t.base}/jobs → ${r.status}`; continue; }
        try {
          if (wdTake(t, st, await r.json()) || st.page >= pages) st.done = true;
        } catch (e) {
          if (net.signal?.aborted) throw net.signal.reason;
          t.error = e.message;
        }
      }
    }
  }
  for (const t of states) {
    if (t.invalid) continue;
    const total = searched ? 0 : t.terms[0].total;
    const finished = t.terms.every(st => st.done);
    t.out.total = total;
    // A search is never the whole board. A skim is the whole board only when
    // every page it needed was read and the count matches the total; with no
    // total to check, it can't be called complete (an empty board is empty).
    t.out.partial = searched || !finished || (total > 0 ? t.out.length !== total : t.out.length > 0);
  }
  return states;
}

// One board on its own (readBoard, and a board the web search found): the
// whole read, no budget, in the order given.
async function workday(b, opts, net) {
  const [t] = await readWorkday([b], opts, net);
  if (t.invalid) throw new Error(t.invalid);
  if (t.error) throw new Error(t.error);
  if (t.limited) throw new WorkdayLimited(t.out);
  return t.out;
}

// JazzHR (applytojob.com) publishes no JSON. The board page is server-rendered
// HTML, so listings are extractable — enough to establish board membership,
// which is the signal that matters most for liveness.
async function jazzhr(b, opts, net) {
  if (!HOST_LABEL.test(String(b.token || ""))) throw new Error(`not a valid JazzHR board (token "${b.token}")`);
  const r = await net.fetch(`https://${b.token}.applytojob.com/apply`, { headers: UA, signal: net.within(20000) });
  if (!r.ok) { discardBody(r); throw new Error(`jazzhr ${b.token} → ${r.status}`); }
  // A board page is a few hundred KB; the limit is for a page that isn't one.
  const html = await textUpTo(r, 5_000_000);
  const out = [];
  const re = /<a[^>]+href="(https?:\/\/[^"]*applytojob\.com\/apply\/[^"]+)"[^>]*>([\s\S]{0,300}?)<\/a>/gi;
  let m;
  const seen = new Set();
  while ((m = re.exec(html))) {
    const url = stripQuery(m[1]);
    const title = stripHtml(m[2]);
    if (!title || seen.has(url)) continue;
    seen.add(url);
    out.push(posting({ company: b.name, title, location: "", url, postedAt: "", content: "" }));
  }
  return out;
}

const FETCHERS = { greenhouse, lever, ashby, smartrecruiters, workday, jazzhr };

/**
 * Read one board (used to verify a board found by web search before keeping it).
 * @param {object} b     a roster entry: { type, token | tenant+site+wd, name }
 * @param {{searchTerms?: string[], fetch?: typeof fetch, sleep?: (ms:number) => Promise<void>, signal?: AbortSignal}} [opts]
 * @returns {Promise<Array & {partial?: boolean, total?: number}>}
 */
export async function readBoard(b, opts = {}) {
  if (!FETCHERS[b.type]) throw new Error(`no fetcher for type "${b.type}"`);
  opts.signal?.throwIfAborted();
  return FETCHERS[b.type](b, opts, netOf(opts));
}

/**
 * A careers/posting URL → the board it lives on, for the ATS types we can
 * read, or null. Pure: this only parses; readBoard() is the proof.
 *   job-boards.greenhouse.io/spacex/…        → greenhouse "spacex"
 *   jobs.lever.co/initech/…                  → lever "initech"
 *   jobs.ashbyhq.com/Acme%20Labs/…           → ashby "Acme Labs"
 *   micron.wd1.myworkdayjobs.com/en-US/External/… → workday micron/External/1
 */
export function detectBoard(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const h = u.hostname.toLowerCase().replace(/^www\./, "");
  // These URLs come out of web search results. A broken %-escape in one is
  // read as it was written: decodeURIComponent throws on it, and one odd link
  // must not end the search that found it.
  const seg = u.pathname.split("/").filter(Boolean).map(s => { try { return decodeURIComponent(s); } catch { return s; } });
  if (/(^|\.)greenhouse\.io$/.test(h)) {
    const tok = u.searchParams.get("for") || (seg[0] !== "embed" ? seg[0] : "");
    return tok ? { type: "greenhouse", token: tok.toLowerCase() } : null;
  }
  if (h === "jobs.lever.co" && seg[0]) return { type: "lever", token: seg[0] };
  if (h === "jobs.ashbyhq.com" && seg[0]) return { type: "ashby", token: seg[0] };
  if ((h === "jobs.smartrecruiters.com" || h === "careers.smartrecruiters.com") && seg[0]) return { type: "smartrecruiters", token: seg[0] };
  const wd = h.match(/^([a-z0-9-]+)\.wd(\d+)\.myworkdayjobs\.com$/);
  if (wd) {
    const site = /^[a-z]{2}-[A-Z]{2}$/.test(seg[0] || "") ? seg[1] : seg[0];
    return site ? { type: "workday", tenant: wd[1], site, wd: Number(wd[2]) } : null;
  }
  const jz = h.match(/^([a-z0-9-]+)\.applytojob\.com$/);
  if (jz) return { type: "jazzhr", token: jz[1] };
  return null;
}

export const boardKey = b => `${b.type}:${b.token || b.tenant || ""}`;

/**
 * The board an employer's reqs live on, by the employer name tracked roles
 * carry — or null. For passing as `board` to checkLiveness / fetchPosting, so
 * a "…?gh_jid=" link on the employer's own site can be asked of Greenhouse.
 */
export const boardByName = (name, boards = BOARDS) => (boards || []).find(b => b && b.name === name) || null;

// Poll the roster + any extra boards (the profile's watch boards, the ones the
// web search found), deduped.
//
// Returns { postings, health } where health records the outcome per board, in
// the order the boards were given. A board that returns FEWER than its
// expectMin is reported as a failure, not as an empty result: an integration
// that quietly broke (wrong token, changed endpoint) is otherwise
// indistinguishable from an employer with no openings, and it stays broken
// for as long as nobody happens to notice.
//
// Every posting carries its board's key, `global: true` when the board lists
// reqs worldwide, and `partial: true` when the board it came from was NOT read
// in full and in good order (a searched or truncated read, or one that came
// back short of expectMin). Such a posting proves its own req is listed and
// nothing else — indexPostings() keeps it out of what "absent" is judged by.
//
// Workday tenants are read together, breadth first, within a budget of
// requests (readWorkday; opts.workdayBudget, MAX_WORKDAY_REQUESTS by default),
// each request paced by the shared pacer (opts.workdayPacer). The other boards
// are read one after another meanwhile, so Workday's gaps are not dead time.
// A tenant that got some of the budget is an ordinary searched, partial read.
// One that got none is reported not read this time (BUDGET_MESSAGE), and once
// Workday has refused twice running, the tenants not yet asked are reported
// with LIMITED_MESSAGE (the one that refused keeps what it had read, as a
// partial read). None of these is ever coverage (coveredCompanies), so nothing
// tracked there can look absent.
//
// opts: searchTerms (Workday), boards (the roster; defaults to config's
// BOARDS), fetch, sleep, now, random (where Workday's terms and tenants start),
// workdayPacer, workdayBudget, progress ({done, total, workdayAsked,
// workdayBudget} after every board and every Workday request), signal
// (rejects with its reason once it fires — a cancelled poll returns nothing
// rather than a list of "failed" boards).
export const BUDGET_MESSAGE = "This Workday board was not read this time: a search asks Workday only so many times, and each search picks at random which to ask first.";
export async function pollBoards(extraBoards, log, opts = {}) {
  const net = netOf(opts);
  const say = typeof log === "function" ? log : () => {};
  // Extra boards come from settings rows. A row that holds one board object,
  // or text, where a list belongs is one more board entry, not a reason for
  // "extraBoards is not iterable" to end the search (or, for text, for every
  // character of it to be tried as a board).
  const extra = Array.isArray(extraBoards) ? extraBoards : extraBoards ? [extraBoards] : [];
  const all = [...(opts.boards || BOARDS), ...extra];
  const seen = new Set();
  // One slot per board, in the order given; filled as each read ends.
  const slots = [];
  const others = [];
  const tenants = [];
  for (const b of all) {
    // The extra boards are settings rows. One entry that isn't a board at all
    // (a null, a bare string) must not end the whole search with "Cannot read
    // properties of null" — it is reported like any other board we couldn't read.
    if (!b || typeof b !== "object") {
      slots.push({ health: { board: "invalid", name: "", ok: false, count: 0, error: "not a board entry" }, postings: [] });
      say(`  board entry SKIPPED: not a board entry (${String(JSON.stringify(b)).slice(0, 80)})`);
      continue;
    }
    const key = boardKey(b);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!FETCHERS[b.type]) {
      slots.push({ health: { board: key, name: b.name, ok: false, count: 0, error: `no fetcher for type "${b.type}"` }, postings: [] });
      say(`  board ${key} SKIPPED: no fetcher for type "${b.type}"`);
      continue;
    }
    const slot = { b, key, health: null, postings: [] };
    slots.push(slot);
    (b.type === "workday" ? tenants : others).push(slot);
  }

  const budget = Number.isFinite(Number(opts.workdayBudget)) && opts.workdayBudget !== null && opts.workdayBudget !== ""
    ? Math.max(0, Number(opts.workdayBudget)) : MAX_WORKDAY_REQUESTS;
  const total = others.length + tenants.length;
  let done = 0;
  let workdayAsked = 0;
  const tell = () => { try { opts.progress?.({ done, total, workdayAsked, workdayBudget: tenants.length ? budget : 0 }); } catch { /* a progress line never stops a read */ } };
  const mark = (b, key) => p => ({ ...p, boardKey: key, ...(b.global ? { global: true } : {}) });
  // A read that ended: its postings and its line of health.
  const settle = (slot, raw, { error = "", limited = false, skipped = false } = {}) => {
    const { b, key } = slot;
    const got = (raw || []).filter(p => p.url && p.title);
    const min = Number.isFinite(b.expectMin) ? b.expectMin : 0;
    if (limited || skipped) {
      slot.postings = got.map(p => ({ ...mark(b, key)(p), partial: true }));
      slot.health = { board: key, name: b.name, ok: false, count: got.length, partial: true, ...(limited ? { limited: true } : { skipped: true }), error };
      say(`  board ${key} NOT READ${got.length ? ` (kept ${got.length} postings read before)` : ""}: ${error}`);
    } else if (error) {
      slot.health = { board: key, name: b.name, ok: false, count: 0, error };
      say(`  board ${key} FAILED: ${error}`); // visible in the run log
    } else {
      const ok = got.length >= min;
      const inFull = ok && !raw.partial;
      // `global` rides along on each posting so prefilter() can be strict
      // about place for a board that lists reqs worldwide (config.mjs).
      slot.postings = got.map(p => ({ ...mark(b, key)(p), ...(inFull ? {} : { partial: true }) }));
      slot.health = { board: key, name: b.name, ok, count: got.length, expectMin: min, partial: !!raw.partial, error: ok ? "" : "below expectMin" };
      say(ok
        ? `  board ${key}: ${got.length} postings${raw.partial ? " (searched — partial)" : ""}`
        : `  board ${key} SUSPECT: ${got.length} postings, expected >= ${min} — treating as unreadable`);
    }
    done++;
    tell();
  };

  const readOthers = async () => {
    for (const slot of others) {
      net.signal?.throwIfAborted();
      try {
        settle(slot, await FETCHERS[slot.b.type](slot.b, opts, net));
      } catch (e) {
        if (net.signal?.aborted) throw net.signal.reason;   // cancelled, not failed
        if (e?.limited) settle(slot, e.kept, { error: LIMITED_MESSAGE, limited: true });
        else settle(slot, null, { error: e.message });
      }
      await waitFor(net, 1500); // politeness — serial, spaced
    }
  };
  const readTenants = async () => {
    if (!tenants.length) return;
    const states = await readWorkday(tenants.map(s => s.b), { ...opts, onWorkdayRequest: n => { workdayAsked = n; tell(); } }, net, { budget, rotate: true });
    states.forEach((t, i) => {
      const slot = tenants[i];
      if (t.invalid) settle(slot, null, { error: t.invalid });
      else if (t.limited) settle(slot, t.out, { error: LIMITED_MESSAGE, limited: true });
      else if (t.error) settle(slot, null, { error: t.error });
      else if (!t.asked) settle(slot, null, net.pacer.limited ? { error: LIMITED_MESSAGE, limited: true } : { error: BUDGET_MESSAGE, skipped: true });
      else settle(slot, t.out);
    });
  };
  tell();
  // Both run to the end, or the first to fail (a cancel) is the answer — the
  // other stops at its next request or wait, which a cancel also ends.
  const [a, w] = await Promise.allSettled([readOthers(), readTenants()]);
  net.signal?.throwIfAborted();
  for (const r of [a, w]) if (r.status === "rejected") throw r.reason;
  return {
    postings: slots.flatMap(s => s.postings),
    health: slots.map(s => s.health)
  };
}

// Companies whose board we successfully read this run. Only for these can
// "absent from the board" be trusted as evidence a req is closed — for every
// other employer, absence just means we didn't look.
// A partial read (a searched or truncated board) is not coverage.
export function coveredCompanies(health) {
  return new Set(health.filter(h => h.ok && h.count > 0 && !h.partial).map(h => h.name));
}

// ---------- board presence ----------
const kindOf = key => key.slice(0, key.lastIndexOf(":"));   // "greenhouse", "workday:intel"

/**
 * Index a run's board postings for lookup by req.
 * @returns {{byKey: Map, byUrl: Map, byCompany: Map}}
 */
export function indexPostings(postings) {
  const byKey = new Map(), byUrl = new Map(), byCompany = new Map();
  for (const p of postings || []) {
    if (!p?.url) continue;
    const key = p.reqKey || reqKey(p.url);
    if (key && !byKey.has(key)) byKey.set(key, p);
    const id = postingIdentity(p.url);
    if (!byUrl.has(id)) byUrl.set(id, p);
    // A posting from a board that wasn't read in full (pollBoards marks it)
    // says its own req is listed, and that is all it says. An employer can
    // have two boards under one name — a Workday tenant read by search and a
    // small board read completely. The complete one makes the employer
    // "covered"; without this line that was enough to call a link missing
    // from the PARTIAL read absent.
    if (p.partial) continue;
    // What this employer's fully read board URLs look like — so we can tell a
    // link we could have found from one we never could (boardPresenceOf).
    // `boards` is WHICH boards those were: an employer may have two of one
    // kind (two Greenhouse tokens), and reading one says nothing of the other.
    const c = byCompany.get(p.company) || { hosts: new Set(), kinds: new Set(), boards: new Set() };
    c.hosts.add(hostOf(p.url));
    if (key) c.kinds.add(kindOf(key));
    const seenOn = detectBoard(p.url);
    if (seenOn) c.boards.add(boardKey(seenOn).toLowerCase());
    if (p.boardKey) c.boards.add(String(p.boardKey).toLowerCase());
    byCompany.set(p.company, c);
  }
  return { byKey, byUrl, byCompany };
}

/** The board's posting for a tracked link — by req id first, by URL where there is no id — or undefined. */
export function findPosting(index, link) {
  if (!link || !index) return undefined;
  const key = reqKey(link);
  return (key && index.byKey.get(key)) || index.byUrl.get(postingIdentity(link))
    // …or the posting a link saved from its application form belongs to
    // (jobs.lever.co/<co>/<id>/apply is listed as jobs.lever.co/<co>/<id>).
    || index.byUrl.get(postingIdentity(withoutApplyTail(link)));
}

/**
 * Gate A's first signal: is this tracked role on its employer's board?
 *   listed   the board (even a partly read one) has this req
 *   absent   the board was read IN FULL, this link is the kind of link that
 *            board's reqs have, and it is not there
 *   unknown  everything else
 * "Absent" has to mean exactly that. A role tracked under a link the board
 * could never have matched — a LinkedIn copy, an aggregator — is not absent,
 * it was never looked up: failing to find it proves nothing. (lanes.mjs
 * keeps the same rule: a search that failed to match is not an absence.)
 * @param {{company?:string, link?:string}} job
 * @param {ReturnType<typeof indexPostings>} index
 * @param {Set<string>} covered  coveredCompanies(health)
 * @returns {"listed"|"absent"|"unknown"}
 */
export function boardPresenceOf(job, index, covered) {
  const link = job?.link;
  if (!link) return "unknown";
  if (findPosting(index, link)) return "listed";
  if (!covered?.has(job.company)) return "unknown";
  const board = index.byCompany.get(job.company);
  if (!board) return "unknown";
  // A link that names its own board is absent only if THAT board was read in
  // full. One that doesn't (the employer's own careers page carrying
  // ?gh_jid=) is judged by the kind of link the employer's boards use.
  const own = detectBoard(link);
  if (own && board.boards?.size) return board.boards.has(boardKey(own).toLowerCase()) ? "absent" : "unknown";
  const key = reqKey(link);
  const comparable = (key && board.kinds.has(kindOf(key))) || board.hosts.has(hostOf(link));
  return comparable ? "absent" : "unknown";
}

/**
 * Everything the tracker already holds, for prefilter()'s "already tracked?"
 * check: each link's req key and its URL form. Pass this rather than a bare
 * set of URLs — a tracked role whose stored link is written differently from
 * the board's URL for the same req would otherwise be "new" on every run and
 * come back as a duplicate.
 * @param {Array<{link?:string}>} jobs
 * @returns {Set<string>}
 */
export function existingKeys(jobs) {
  const keys = new Set();
  for (const j of jobs || []) {
    if (!j?.link) continue;
    keys.add(postingIdentity(j.link));
    keys.add(postingIdentity(withoutApplyTail(j.link)));   // tracked under its application-form link
    const key = reqKey(j.link);
    if (key) keys.add(key);
  }
  return keys;
}

// ---------- prefilter (pure code) ----------
const tokens = s => String(s || "").toLowerCase().split(/[^a-z0-9+]+/).filter(t => t.length > 2);

// The profile is a settings row, read as it is rather than as it should be: a
// field holding one string where a list was expected ended the whole search
// with "flatMap is not a function".
const listOf = v => (Array.isArray(v) ? v : v ? [v] : []).map(x => String(x ?? "")).filter(Boolean);
const postedOf = p => String(p.postedAt || "");

export function prefilter(postings, profile, existingUrls, cap) {
  profile = profile || {};
  existingUrls = existingUrls || new Set();
  const preferred = listOf(profile.locations?.preferred);
  const wantTitle = new Set(listOf(profile.target_titles).flatMap(tokens));
  const wantSkill = new Set(listOf(profile.core_skills).flatMap(tokens));
  const locs = preferred.map(l => l.toLowerCase());
  const remoteOk = /remote/i.test(profile.locations?.constraints || "") ||
    preferred.some(l => /remote/i.test(l));
  const avoid = listOf(profile.avoid).map(a => a.toLowerCase());

  const scored = [];
  for (const p of postings || []) {
    if (!p) continue;
    const key = p.reqKey || reqKey(p.url);
    if (existingUrls.has(postingIdentity(p.url)) || (key && existingUrls.has(key))) continue;
    const tTok = tokens(p.title);
    const titleHits = tTok.filter(t => wantTitle.has(t)).length;
    if (!titleHits && !tTok.some(t => wantSkill.has(t))) continue;
    const place = String(p.location || "");
    const body = String(p.content || "");
    // "Remote" is looked for in the posting's text as well as its location —
    // except on a board that lists reqs worldwide. There the LOCATION has to
    // say it: the top title match on such a board can be on another continent
    // and need another language, and a body that mentions "remote monitoring"
    // would wave it through.
    const locOk = !locs.length
      || locs.some(l => place.toLowerCase().includes(l))
      || (remoteOk && /remote/i.test(p.global ? place : place + " " + body.slice(0, 400)));
    if (!locOk) continue;
    const hay = (p.title + " " + place).toLowerCase();
    if (avoid.some(a => a.length > 3 && hay.includes(a))) continue;
    // postedAt is text from every fetcher here, but a posting found by the
    // web search is built elsewhere: a date given as a number would make
    // .localeCompare throw and end the whole search.
    scored.push({ p, rank: titleHits * 10 + postedOf(p).localeCompare("2000") });
  }
  scored.sort((a, b) => b.rank - a.rank || postedOf(b.p).localeCompare(postedOf(a.p)));
  return scored.slice(0, cap).map(s => s.p);
}

// ---------- liveness (pure code) ----------
// 404/410 → dead. 200 + a "gone" phrase → dead, flagged `closed`. Redirect
// landing far from the original path → ambiguous (escalated to a model verdict
// by the caller).
//
// The last two alternatives catch a page that renders "This role is closed",
// which matched none of the older ones. They need the whole word "closed" —
// "this role is close to our plant team" is not a notice.
const GONE = /no longer accepting applications|position (has been )?filled|job (posting )?(is )?(closed|expired|not found)|posting.{0,20}(removed|expired)|\b(this|the) (role|position|job|opening|vacancy|requisition) (is|has been) (now )?closed\b|\b(role|position|job|opening|posting) is no longer (available|open)\b/i;

// Ask an ATS's own single-job endpoint. Its 404 is the ATS saying the req is
// gone; any other failure says nothing about the req at all.
async function apiLiveness(api, via, net) {
  const r = await net.fetch(api, { headers: { ...UA, Accept: "application/json" }, signal: net.within(15000) });
  // The status is the whole answer; the body (a live req's is the entire
  // posting) is never read.
  discardBody(r);
  if (r.status === 404 || r.status === 410) return { state: "dead", status: r.status, reason: String(r.status), via };
  if (askedToSlowDown(r)) return { state: "ambiguous", status: r.status, reason: "asked to slow down", limited: true, via };
  if (!r.ok) return { state: "ambiguous", status: r.status, reason: `HTTP ${r.status}`, via };
  return { state: "live", status: r.status, via };
}

/** Is this a link on a Workday tenant (*.myworkdayjobs.com)? */
export const isWorkdayLink = url => /\.myworkdayjobs\.com$/.test(hostOf(url));

/**
 * Does checkLiveness() read this posting's own PAGE — where the employer's
 * "this role is closed" would be found — rather than ask an ATS API?
 *
 * Gate A's "listed on the board, but the page says closed" row (lanes.mjs)
 * can only fire if somebody reads the page of a role the board lists, and
 * reading only the board never does: a listed job needs no fetch at all. Checking
 * every listed role would be wasted on Greenhouse and Workday, whose check
 * asks the same system the listing came from. This picks out the rest.
 * @param {string} url
 * @param {{type?:string, token?:string}|null} [board]  as for checkLiveness
 */
export function livenessReadsPage(url, board = null) {
  if (!hostOf(url)) return false;
  return !greenhouseRef(url, board) && !isWorkdayLink(url);
}

/**
 * Is this posting still up? Gate A's second signal (lanes.mjs httpStateOf
 * turns the result into ok / gone / closed / ambiguous).
 *
 * Greenhouse and Workday are asked through their single-job APIs and NEVER
 * through the page:
 *   * a dead Greenhouse req's page answers 302 to /<token>?error=true — the
 *     board's index, which reads as a live page to a status check (on every
 *     Greenhouse board);
 *   * a dead Workday req's page answers 200 with a JavaScript shell of a few
 *     KB, the same shell a live req's page sends.
 * If the API can't be reached the answer is "ambiguous" — there is no falling
 * back to a page known to mislead.
 *
 * @param {string} url
 * @param {{fetch?: typeof fetch, board?: {type:string, token?:string}, signal?: AbortSignal}} [opts]
 *        board — the employer's board when known (boardByName), so a
 *        "…?gh_jid=" link on the employer's own site is asked of Greenhouse.
 *        signal — the caller's "stop". Once it fires this REJECTS with the
 *        signal's reason: a cancelled check is not "ambiguous", which would
 *        be counted against the role as a page that couldn't be read.
 * @returns {Promise<{state:"live"|"dead"|"ambiguous", status:number, reason?:string, excerpt?:string, closed?:boolean, limited?:boolean, via?:string}>}
 *          closed — the page loaded and the employer's own words on it say the
 *          req is closed (as opposed to the page being gone).
 *          limited — the site asked us to slow down (askedToSlowDown): the
 *          check says nothing about the req, and must not count against it.
 */
export async function checkLiveness(url, opts = {}) {
  const net = netOf(opts);
  net.signal?.throwIfAborted();
  try {
    const gh = greenhouseRef(url, opts.board);
    if (gh) return await apiLiveness(greenhouseJobApiUrl(gh), "greenhouse-api", net);
    if (isWorkdayLink(url)) {
      const api = workdayJobApiUrl(url);
      // Not a job URL (a board's front page, say): there is no req to ask
      // about, and the page is the shell that says 200 to everything.
      if (!api) return { state: "ambiguous", status: 0, reason: "not a Workday job link" };
      return await apiLiveness(api, "workday-api", net);
    }
    // Redirects are followed by hand (net.mjs), each hop checked; r.url is where it landed.
    const r = await net.fetch(url, { headers: UA, signal: net.within(15000) });
    if (r.status === 404 || r.status === 410) { discardBody(r); return { state: "dead", status: r.status, reason: String(r.status) }; }
    if (askedToSlowDown(r)) { discardBody(r); return { state: "ambiguous", status: r.status, reason: "asked to slow down", limited: true }; }
    if (!r.ok) { discardBody(r); return { state: "ambiguous", status: r.status, reason: `HTTP ${r.status}` }; }
    const text = stripHtml(await textUpTo(r, 200000)).slice(0, 4000);
    if (GONE.test(text)) return { state: "dead", status: r.status, reason: "posting removed", closed: true, excerpt: text.slice(0, 1500) };
    // Redirected off the posting path (e.g. to the careers home page)?
    if (r.url && normUrl(r.url) !== normUrl(url) && !normUrl(r.url).includes(normUrl(url).split("/").pop() || "@"))
      return { state: "ambiguous", status: r.status, reason: "redirected", excerpt: text.slice(0, 1500) };
    return { state: "live", status: r.status };
  } catch (e) {
    if (net.signal?.aborted) throw net.signal.reason;
    return { state: "ambiguous", status: 0, reason: e.name === "TimeoutError" ? "timeout" : e.message };
  }
}
