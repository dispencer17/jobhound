// Shared by the search and discover tests. Not a test file itself (no
// ".test." in the name).
//
// A real store on an in-memory database, a clock the test owns, a stubbed
// fetch that serves made-up job boards and posting pages, and a model that
// answers from a script. No network, no real model, no browser, no waiting.
import { openDb, closeDb } from "../../src/core/db.mjs";
import { createStore } from "../../src/core/store.mjs";
import { EXTRACT_SCHEMA, FIT_SCHEMA, LIVENESS_SCHEMA } from "../../src/domain/search-prompts.mjs";
import { DISCOVER_SCHEMA, BLOCKED_SCHEMA } from "../../src/pipelines/discover.mjs";

export const T0 = "2026-12-08T10:00:00.000Z";
export const TODAY = "2026-12-08";

export const noSleep = async () => {};
/** Let other promise chains run — a real hop through the event loop, not a timer. */
export const turn = () => new Promise(resolve => setImmediate(resolve));
export async function settle(turns = 8) { for (let i = 0; i < turns; i++) await turn(); }

// ---------- fetch ----------
/** A fetch Response stand-in: just the parts the domain modules read. */
export const reply = (status, body, { url = "", type = "application/json" } = {}) => ({
  ok: status >= 200 && status < 300, status, url,
  headers: new Map([["content-type", type]]),
  json: async () => (typeof body === "string" ? JSON.parse(body) : body),
  text: async () => (typeof body === "string" ? body : JSON.stringify(body))
});

/**
 * A stubbed fetch. `routes` are tried in order; each is (url, init) → a reply
 * or undefined. Nothing matched → 404. Every call is recorded on `.calls`.
 */
export function fakeFetch(...routes) {
  const calls = [];
  const f = async (url, init = {}) => {
    url = String(url);
    init.signal?.throwIfAborted();
    calls.push({ url, method: init.method || "GET" });
    for (const route of routes.flat()) {
      const r = await route(url, init);
      if (r) return r;
    }
    return reply(404, "not found", { type: "text/plain" });
  };
  f.calls = calls;
  return f;
}

// ---------- made-up boards ----------
export const ghLink = (token, id) => `https://job-boards.greenhouse.io/${token}/jobs/${id}`;

/**
 * A Greenhouse board and its single-job API.
 * @param {string} token
 * @param {Array<{id:number|string, title:string, location?:string, content?:string}>} jobs  what the board lists
 * @param {{alsoOpen?: Array<number|string>}} [opts]  reqs the single-job API still answers 200 for though the board doesn't list them
 */
export function ghBoard(token, jobs, { alsoOpen = [] } = {}) {
  const base = `https://boards-api.greenhouse.io/v1/boards/${token}/jobs`;
  const open = new Set([...jobs.map(j => String(j.id)), ...alsoOpen.map(String)]);
  return url => {
    if (url === `${base}?content=true`) {
      return reply(200, { jobs: jobs.map(j => ({
        id: j.id, title: j.title, absolute_url: `${ghLink(token, j.id)}?gh_jid=${j.id}`,
        location: { name: j.location ?? "Richmond, VA" }, content: j.content ?? "", updated_at: "2026-12-01T00:00:00Z"
      })) });
    }
    if (url.startsWith(`${base}/`)) {
      const id = url.slice(base.length + 1).split("?")[0];
      const job = jobs.find(j => String(j.id) === id);
      if (job) return reply(200, { id: job.id, title: job.title, location: { name: job.location ?? "Richmond, VA" }, content: job.content ?? "" });
      return open.has(id) ? reply(200, { id }) : reply(404, { status: 404, error: "Job not found" });
    }
    return undefined;
  };
}

/** A Lever board. Its postings' own pages are served by a separate route. */
export function leverBoard(token, jobs) {
  return url => (url === `https://api.lever.co/v0/postings/${token}?mode=json`
    ? reply(200, jobs.map(j => ({ text: j.title, hostedUrl: `https://jobs.lever.co/${token}/${j.id}`, categories: { location: j.location ?? "Richmond, VA" }, descriptionPlain: j.content ?? "" })))
    : undefined);
}

export const ACME = { type: "greenhouse", token: "acme", name: "Acme", expectMin: 1 };

// ---------- the model ----------
const kindOf = schema =>
  schema === EXTRACT_SCHEMA ? "extract" :
  schema === FIT_SCHEMA ? "score" :
  schema === LIVENESS_SCHEMA ? "liveness" :
  schema === DISCOVER_SCHEMA ? "web" :
  schema === BLOCKED_SCHEMA ? "blocked" : "other";

/** The title a facts or score prompt is about. */
export const titleIn = prompt => prompt.match(/^Title: (.*)$/m)?.[1] ?? prompt.match(/"title":"([^"]*)"/)?.[1] ?? "";

const DEFAULTS = {
  web: () => ({ postings: [], boards: [] }),
  extract: a => ({ title: titleIn(a.prompt), location: "Richmond, VA", remote: false, salaryQuote: null, level: "Senior", tech: ["pasteurization", "CIP"], summary: "Runs pasteurization. Works with the plant team." }),
  score: () => ({ rolefit: 8, note: "Strong overlap in HACCP.", flags: [] }),
  liveness: () => ({ verdict: "unclear", reason: "can't tell" }),
  blocked: () => ({ verdict: "unclear", evidence: "", url: "" })
};

/**
 * A model that answers from a script: { web, extract, score, liveness,
 * blocked }, each a value or (args, call) → value | Promise. A handler that
 * throws is a failed call. `calls` records every request; `maxInFlight` is the
 * most that were ever running at once.
 */
export function fakeLlm(script = {}) {
  const calls = [];
  let inFlight = 0;
  let maxInFlight = 0;
  return {
    calls,
    get maxInFlight() { return maxInFlight; },
    of: kind => calls.filter(c => c.kind === kind),
    describe: () => ({ primary: null, stages: { discover: null, score: null, tailor: null, apply: null } }),
    async structured(args) {
      const call = { kind: kindOf(args.schema), ...args };
      calls.push(call);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await turn();     // long enough for the other calls allowed in flight to start
        await turn();
        const handler = script[call.kind] ?? DEFAULTS[call.kind];
        const data = typeof handler === "function" ? await handler(args, call) : handler;
        return { data, costUsd: 0.01, provider: "testprov", model: args.stage === "score" ? "rank-model" : "search-model" };
      } finally {
        inFlight--;
      }
    }
  };
}

// ---------- the task ----------
/** The parts of tasks/engine.mjs Task a pipeline touches. */
export function fakeTask(options = {}) {
  const ac = new AbortController();
  const lines = [];
  const phases = [];
  return {
    id: "search-test", kind: "search", options, costUsd: 0, lines, phases,
    get signal() { return ac.signal; },
    log(line) { lines.push(String(line)); },
    setPhase(phase, line) { phases.push(phase); if (line) lines.push(String(line)); },
    cancel() { ac.abort(); },
    said: pattern => lines.some(l => pattern.test(l))
  };
}

// ---------- everything together ----------
export const PROFILE = {
  target_titles: ["Process Engineer"],
  core_skills: ["HACCP"],
  locations: { preferred: ["Richmond"] },
  target_total_comp_usd: { min: 100000, max: 180000 },
  run: { min_fit_to_add: 6, discover: false }
};

/** A pass-through stand-in for pipelines/enrich.mjs (another module, never imported here). */
export const plainEnrich = () => ({
  calls: [],
  async resolveCorrections() { return { changed: [], resolved: 0 }; },
  async enrichJob(job) { this.calls.push(job.id); return job; }
});

/**
 * @param {object} a
 * @param {object} [a.profile]   the `profile` setting (default PROFILE; pass null for none)
 * @param {object[]} [a.jobs]    tracked jobs, in the app's flat shape
 * @param {object} [a.settings]  other setting rows, { key: payload }
 * @param {Function[]} [a.routes] fetch routes (ghBoard(...), …)
 * @param {object[]} [a.boards]  the roster (default: Acme on Greenhouse)
 * @param {object} [a.script]    fakeLlm script
 */
export function setup({ profile = PROFILE, jobs = [], settings = {}, routes = [], boards = [ACME], script = {}, enrich, config = {}, options = {}, start = T0 } = {}) {
  const db = openDb(":memory:");
  const clock = { ms: Date.parse(start) };
  const now = () => new Date(clock.ms);
  const storeLog = [];
  const store = createStore(db, { now, log: line => storeLog.push(String(line)) });
  if (profile) store.setSetting("profile", profile);
  for (const [key, payload] of Object.entries(settings)) store.setSetting(key, payload);
  if (jobs.length) store.upsertJobs(jobs);
  const llm = fakeLlm(script);
  const fetch = fakeFetch(routes);
  const task = fakeTask(options);
  const serverLog = [];
  const ctx = {
    store, llm, fetch, now,
    log: line => serverLog.push(String(line)),
    enrich: enrich || plainEnrich(),
    search: { boards, sleep: noSleep, env: {}, config }
  };
  return {
    db, store, clock, now, llm, fetch, task, ctx, serverLog, storeLog,
    job: id => store.listJobs().find(j => j.id === id) || null,
    runs: () => store.getSetting("agent_log", { runs: [] }).runs,
    // Close the database when the test is done (Windows keeps files open otherwise).
    close() { closeDb(db); }
  };
}
