// Search configuration — the tunables and the board roster.
//
// Nothing about a database, a key or a model lives here: which
// model runs which step is the user's choice in settings, resolved per stage
// by pipelines/llm.mjs.
//
// Every tunable has a safe default and keeps the environment variable name an
// earlier version of Job Hound used, so an existing setup carries over — through
// readConfig(env), called by whoever starts a run; never at import:
//   BUBBLE_BAND             how far under the fit threshold a role may score and still be asked about (default 2)
//   DEAD_STRIKES_REQUIRED   consecutive "gone" checks before a role is deprecated (default 2)
//   MAX_EXTRACT_PER_USER    postings sent to fact extraction per run (default 30)
//   MAX_NEW_PER_USER        new roles actually added per run (default 10)
//   DISCOVER=0              turn the open-web search off
//   MAX_DISCOVER_SEARCHES   web searches per run (default 12)
//   MAX_DISCOVERED_PER_USER postings the web search may hand to extraction (default 20)
//   MAX_BLOCKED_CHECKS      blocked pages re-checked by web search per run (default 10)
//   MAX_PAGE_CHECKS         tracked postings whose page is read per run (default 60)
//   MAX_WORKDAY_REQUESTS    requests the board poll may send to Workday per run (default 24)
//   MAX_LOCATION_REFRESH    tracked roles whose stale location research is redone per run (default 10)

// A number from the environment, or the default when it is missing, empty or
// not a number — a typo in a variable must not turn a cap into NaN, which
// compares false against everything and silently disables the cap.
const num = (env, key, fallback) => {
  const raw = env[key];
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
};

/**
 * The tunables, read from an environment object. Pure: tests and callers that
 * want their own values pass their own object instead of touching process.env.
 */
export function readConfig(env = process.env) {
  return {
    // Payload schema the search writes. Must match SCHEMA_VERSION in the app's
    // js/state.js (the review lane arrived with version 3).
    SCHEMA_VERSION: 3,

    // How far below min_fit_to_add a role can score and still be worth asking
    // about. Overridden by profile.run.bubble_band.
    BUBBLE_BAND: num(env, "BUBBLE_BAND", 2),

    // Consecutive dead verdicts required before a job is actually deprecated,
    // when the employer's board index can't corroborate. One 410 is a rumour:
    // a live req can answer 410 once, and a role deprecated on that stayed
    // dead until a person noticed.
    DEAD_STRIKES_REQUIRED: num(env, "DEAD_STRIKES_REQUIRED", 2),

    MAX_EXTRACT: num(env, "MAX_EXTRACT_PER_USER", 30),   // postings sent to fact extraction per run
    MAX_NEW: num(env, "MAX_NEW_PER_USER", 10),           // new roles actually added per run

    // Open-web discovery: a web search each run for employers nobody listed.
    // DISCOVER=0 turns it off; profile.run.discover === false does the same
    // from the app.
    DISCOVER: String(env.DISCOVER ?? "1") !== "0",
    MAX_DISCOVER_SEARCHES: num(env, "MAX_DISCOVER_SEARCHES", 12),   // web searches per run
    MAX_DISCOVERED: num(env, "MAX_DISCOVERED_PER_USER", 20),        // postings it may hand to extraction
    MAX_DISCOVERED_BOARDS: 40,                                      // boards remembered in `discovered_boards`

    // Tracked postings whose page blocks scripts get re-checked by web search
    // instead — at most this many per run.
    MAX_BLOCKED_CHECKS: num(env, "MAX_BLOCKED_CHECKS", 10),

    // Tracked postings whose page (or ATS record) is read in one run, 60 by
    // default. Roles the board lists whose page needn't be read don't count.
    MAX_PAGE_CHECKS: num(env, "MAX_PAGE_CHECKS", 60),

    // Requests the board poll may send to Workday in one run, spread breadth
    // first over the chosen tenants (boards.mjs pollBoards). Workday limits
    // how fast it is asked, and each request waits its turn (WORKDAY_GAP_MS),
    // so this is also what bounds how long a poll can take.
    MAX_WORKDAY_REQUESTS: num(env, "MAX_WORKDAY_REQUESTS", 24),

    // Tracked roles whose location research has gone stale (or whose city was
    // edited) that are researched again in one run. Each costs model calls,
    // so the rest wait for the next search.
    MAX_LOCATION_REFRESH: num(env, "MAX_LOCATION_REFRESH", 10)
  };
}

// The DEFAULTS as named exports, for modules that just want those (lanes.mjs
// reads DEAD_STRIKES_REQUIRED). They are the defaults and nothing else: this
// file does not look at process.env when it is imported (nothing
// in the server reads its surroundings at import time, so a test, or a second
// app in the same process, gets the same module whatever its environment).
// The one place that wants the environment's values — the search pipeline —
// calls readConfig(process.env) when a run starts and passes them on
// (resolveLane's opts.deadStrikesRequired, capNewRoles' maxNew, …).
export const {
  SCHEMA_VERSION, BUBBLE_BAND, DEAD_STRIKES_REQUIRED, MAX_EXTRACT, MAX_NEW,
  DISCOVER, MAX_DISCOVER_SEARCHES, MAX_DISCOVERED, MAX_DISCOVERED_BOARDS, MAX_BLOCKED_CHECKS,
  MAX_PAGE_CHECKS, MAX_LOCATION_REFRESH, MAX_WORKDAY_REQUESTS
} = readConfig({});

// Board roster: the built-in employers, each in a starter pack (`pack`, one
// of PACKS below). A search reads only the rows of the packs the user chose in
// setup (rosterFor), plus any boards in profile.watch_boards and the ones the
// web search has found and proven readable (the `discovered_boards` setting).
// A new user starts with no pack: the open-web search finds employers in any
// field, and the packs are only a head start. Looking a board up by employer
// name (boards.mjs boardByName) still searches every row, chosen or not, so a
// tracked role at one of these employers keeps its board.
//
// ============================================================
// TOKENS MUST BE VERIFIED, NOT GUESSED
// ============================================================
// Guessing a token from the company name fails often enough to matter, and it
// fails SILENTLY: a wrong token returns an empty list, which reads exactly
// like "this employer has no openings". Worse, a guessed token can answer
// with somebody else's postings: short words ("palmetto", "archer", "apex",
// "motive") are taken on the big ATSs by small businesses that have nothing to
// do with the employer of the same name. So a row goes in only after a live
// read through readBoard() returned postings AND the postings were checked to
// be that employer's (titles, places, the host of the posting links).
//
// Every row carries `verified`, the date of that read, and `expectMin`, a
// floor below which the fetch is reported as a failure rather than an empty
// result. All rows are re-checked together and carry the same date (a test
// holds them to it); a row that no longer answers is moved to its new board
// or taken off, never left in with an old date. Keep expectMin well under what
// the read returned: 1 for a board with a few dozen postings or fewer, 5 above
// that. Boards shrink in a hiring freeze, and a floor set near today's count
// turns that into false failures. A Workday row's expectMin is 0: its read is
// a search by the user's own titles, and a search that finds nothing is an
// answer, not a broken board.
//
// Tokens that are not what the name suggests:
//   Motive (fleet software) -> greenhouse "gomotive"; "motive" is an ad agency
//   Zipline (drone delivery) -> greenhouse "flyzipline"
//   DoorDash                -> greenhouse "doordashusa"
//   Base Power              -> ashby "base-power" (with the hyphen)
// An Ashby token can be the display name, spaces and all. A list on the
// employer's own site whose links all carry ?gh_jid=… is a Greenhouse board:
// its token is in the page, and its API gives every req, which the site's own
// pages may not.
//
// Find a token in the careers-page URL:
//   job-boards.greenhouse.io/sweetgreen   -> { type:"greenhouse", token:"sweetgreen" }
//   jobs.lever.co/lyrahealth              -> { type:"lever",      token:"lyrahealth" }
//   jobs.ashbyhq.com/lemonade             -> { type:"ashby",      token:"lemonade" }
//   <tenant>.wd1.myworkdayjobs.com/<site> -> { type:"workday", tenant, site, wd:1 }
//   <token>.applytojob.com                -> { type:"jazzhr",     token }
// A careers page on the employer's own domain is often one of these
// underneath: look for gh_jid=, lever.co or ashbyhq.com in its links.
//
// `name` is also how coverage is matched to tracked roles (boards.mjs
// coveredCompanies), so it must be the employer name those roles carry.
//
// `global: true` marks a board that lists the employer's reqs worldwide. Its
// postings are filtered by place strictly before anything is scored
// (boards.mjs prefilter): on such a board the top title match can be on
// another continent and need another language.
//
// The chosen packs are the FLOOR, not the ceiling. Every run also searches the
// open web and keeps any new board it can prove readable, so the search
// widens on its own instead of re-reading the same employers forever.
//
// `pack` is the row's starter pack. A new row needs one, or no user can
// choose it (the roster test checks that every row has a known pack). Rows
// are grouped by pack in the order of PACKS, so a setup's roster reads the
// same way the walk-through lists the packs.
//
// Workday tenants: big employers in every field (hospital systems, retailers,
// banks, food makers) are far more likely to be on Workday than on the other
// boards. boards.mjs searches each by the profile's target titles, and a
// searched read is always PARTIAL, so it can never mark a role absent. Workday
// limits how fast it is asked — one service behind every tenant — so check
// these rows slowly: one tenant at a time, one search term, a few seconds
// between requests, and stop for several minutes at the first 429. A tenant
// is found from its careers URL: <tenant>.wd<N>.myworkdayjobs.com/<site>.
export const BOARDS = [
  // Banking, insurance and financial technology
  { type: "greenhouse", token: "stripe", pack: "finance", name: "Stripe", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "block", pack: "finance", name: "Block", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "robinhood", pack: "finance", name: "Robinhood", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "affirm", pack: "finance", name: "Affirm", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "chime", pack: "finance", name: "Chime", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "sofi", pack: "finance", name: "SoFi", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "pathward", pack: "finance", name: "Pathward", expectMin: 1, verified: "2026-12-23" },
  { type: "ashby", token: "lemonade", pack: "finance", name: "Lemonade", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "coalition", pack: "finance", name: "Coalition", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "pieinsurance", pack: "finance", name: "Pie Insurance", expectMin: 1, verified: "2026-12-23" },
  { type: "workday", tenant: "capitalone", site: "Capital_One", wd: 12, pack: "finance", name: "Capital One", expectMin: 0, verified: "2026-12-23" },
  { type: "workday", tenant: "mastercard", site: "CorporateCareers", wd: 1, pack: "finance", name: "Mastercard", expectMin: 0, verified: "2026-12-23" },
  // Chips and quantum computing
  { type: "greenhouse", token: "psiquantum", pack: "chips", name: "PsiQuantum", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "lightmatter", pack: "chips", name: "Lightmatter", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "tenstorrent", pack: "chips", name: "Tenstorrent", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "ionq", pack: "chips", name: "IonQ", expectMin: 5, verified: "2026-12-23" },
  { type: "lever", token: "rigetti", pack: "chips", name: "Rigetti Computing", expectMin: 1, verified: "2026-12-23" },
  { type: "lever", token: "atomcomputing", pack: "chips", name: "Atom Computing", expectMin: 5, verified: "2026-12-23" },
  { type: "ashby", token: "etched", pack: "chips", name: "Etched", expectMin: 5, verified: "2026-12-23" },
  { type: "ashby", token: "cerebras", pack: "chips", name: "Cerebras", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "asm", pack: "chips", name: "ASM International", expectMin: 50, verified: "2026-12-23", global: true },
  { type: "workday", tenant: "intel", site: "External", wd: 1, pack: "chips", name: "Intel", expectMin: 0, verified: "2026-12-23" },
  { type: "workday", tenant: "amat", site: "External", wd: 1, pack: "chips", name: "Applied Materials", expectMin: 0, verified: "2026-12-23" },
  { type: "workday", tenant: "kla", site: "Search", wd: 1, pack: "chips", name: "KLA", expectMin: 0, verified: "2026-12-23" },
  { type: "workday", tenant: "micron", site: "External", wd: 1, pack: "chips", name: "Micron", expectMin: 0, verified: "2026-12-23" },
  { type: "workday", tenant: "globalfoundries", site: "External", wd: 1, pack: "chips", name: "GlobalFoundries", expectMin: 0, verified: "2026-12-23" },
  { type: "workday", tenant: "analogdevices", site: "External", wd: 1, pack: "chips", name: "Analog Devices", expectMin: 0, verified: "2026-12-23" },
  { type: "workday", tenant: "nvidia", site: "NVIDIAExternalCareerSite", wd: 5, pack: "chips", name: "NVIDIA", expectMin: 0, verified: "2026-12-23" },
  // Education and nonprofits
  { type: "greenhouse", token: "achievementfirst", pack: "education", name: "Achievement First", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "greatminds", pack: "education", name: "Great Minds", expectMin: 1, verified: "2026-12-23" },
  { type: "greenhouse", token: "duolingo", pack: "education", name: "Duolingo", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "clever", pack: "education", name: "Clever", expectMin: 1, verified: "2026-12-23" },
  { type: "greenhouse", token: "codeforamerica", pack: "education", name: "Code for America", expectMin: 1, verified: "2026-12-23" },
  { type: "greenhouse", token: "mozilla", pack: "education", name: "Mozilla", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "wikimedia", pack: "education", name: "Wikimedia Foundation", expectMin: 1, verified: "2026-12-23" },
  { type: "greenhouse", token: "aclu", pack: "education", name: "ACLU", expectMin: 1, verified: "2026-12-23" },
  { type: "greenhouse", token: "givedirectly", pack: "education", name: "GiveDirectly", expectMin: 1, verified: "2026-12-23" },
  { type: "greenhouse", token: "acumen", pack: "education", name: "Acumen", expectMin: 1, verified: "2026-12-23" },
  { type: "workday", tenant: "cornell", site: "CornellCareerPage", wd: 1, pack: "education", name: "Cornell University", expectMin: 0, verified: "2026-12-23" },
  { type: "workday", tenant: "uchicago", site: "External", wd: 5, pack: "education", name: "University of Chicago", expectMin: 0, verified: "2026-12-23" },
  // Energy and power
  { type: "greenhouse", token: "fervoenergy", pack: "energy", name: "Fervo Energy", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "kairospower", pack: "energy", name: "Kairos Power", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "oklo", pack: "energy", name: "Oklo", expectMin: 5, verified: "2026-12-23" },
  { type: "ashby", token: "helion", pack: "energy", name: "Helion", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "redwoodmaterials", pack: "energy", name: "Redwood Materials", expectMin: 5, verified: "2026-12-23" },
  { type: "ashby", token: "base-power", pack: "energy", name: "Base Power", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "antora", pack: "energy", name: "Antora Energy", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "chargepoint", pack: "energy", name: "ChargePoint", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "nexamp", pack: "energy", name: "Nexamp", expectMin: 1, verified: "2026-12-23" },
  { type: "greenhouse", token: "siliconranch", pack: "energy", name: "Silicon Ranch", expectMin: 1, verified: "2026-12-23" },
  { type: "workday", tenant: "chevron", site: "jobs", wd: 5, pack: "energy", name: "Chevron", expectMin: 0, verified: "2026-12-23" },
  { type: "workday", tenant: "gevernova", site: "Vernova_ExternalSite", wd: 5, pack: "energy", name: "GE Vernova", expectMin: 0, verified: "2026-12-23" },
  // Food and consumer goods
  { type: "greenhouse", token: "hellofresh", pack: "food", name: "HelloFresh", expectMin: 5, verified: "2026-12-23", global: true },
  { type: "greenhouse", token: "sweetgreen", pack: "food", name: "Sweetgreen", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "misfitsmarket", pack: "food", name: "Misfits Market", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "olipop", pack: "food", name: "Olipop", expectMin: 1, verified: "2026-12-23" },
  { type: "greenhouse", token: "thrivemarket", pack: "food", name: "Thrive Market", expectMin: 1, verified: "2026-12-23" },
  { type: "greenhouse", token: "vitalfarms", pack: "food", name: "Vital Farms", expectMin: 1, verified: "2026-12-23" },
  { type: "greenhouse", token: "harrys", pack: "food", name: "Harry's", expectMin: 1, verified: "2026-12-23" },
  { type: "greenhouse", token: "ag1", pack: "food", name: "AG1", expectMin: 1, verified: "2026-12-23" },
  // Health care
  { type: "greenhouse", token: "onemedical", pack: "health", name: "One Medical", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "oscar", pack: "health", name: "Oscar Health", expectMin: 5, verified: "2026-12-23" },
  { type: "lever", token: "lyrahealth", pack: "health", name: "Lyra Health", expectMin: 5, verified: "2026-12-23" },
  { type: "ashby", token: "headway", pack: "health", name: "Headway", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "zocdoc", pack: "health", name: "Zocdoc", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "cloverhealth", pack: "health", name: "Clover Health", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "mavenclinic", pack: "health", name: "Maven Clinic", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "omadahealth", pack: "health", name: "Omada Health", expectMin: 1, verified: "2026-12-23" },
  { type: "greenhouse", token: "talkspace", pack: "health", name: "Talkspace", expectMin: 1, verified: "2026-12-23" },
  { type: "workday", tenant: "cvshealth", site: "CVS_Health_Careers", wd: 1, pack: "health", name: "CVS Health", expectMin: 0, verified: "2026-12-23" },
  // Logistics and transportation
  { type: "greenhouse", token: "flexport", pack: "logistics", name: "Flexport", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "uberfreight", pack: "logistics", name: "Uber Freight", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "doordashusa", pack: "logistics", name: "DoorDash", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "lyft", pack: "logistics", name: "Lyft", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "via", pack: "logistics", name: "Via", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "waymo", pack: "logistics", name: "Waymo", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "flyzipline", pack: "logistics", name: "Zipline", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "gomotive", pack: "logistics", name: "Motive", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "kodiak", pack: "logistics", name: "Kodiak Robotics", expectMin: 5, verified: "2026-12-23" },
  // Media and entertainment
  { type: "greenhouse", token: "thenewyorktimes", pack: "media", name: "The New York Times", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "voxmedia", pack: "media", name: "Vox Media", expectMin: 1, verified: "2026-12-23" },
  { type: "greenhouse", token: "axios", pack: "media", name: "Axios", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "reddit", pack: "media", name: "Reddit", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "roku", pack: "media", name: "Roku", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "twitch", pack: "media", name: "Twitch", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "roblox", pack: "media", name: "Roblox", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "epicgames", pack: "media", name: "Epic Games", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "riotgames", pack: "media", name: "Riot Games", expectMin: 5, verified: "2026-12-23", global: true },
  { type: "greenhouse", token: "crunchyroll", pack: "media", name: "Crunchyroll", expectMin: 5, verified: "2026-12-23", global: true },
  { type: "workday", tenant: "warnerbros", site: "global", wd: 5, pack: "media", name: "Warner Bros. Discovery", expectMin: 0, verified: "2026-12-23" },
  // Medical devices
  { type: "greenhouse", token: "axogen", pack: "medtech", name: "Axogen", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "ceribell", pack: "medtech", name: "Ceribell", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "outsetmedical", pack: "medtech", name: "Outset Medical", expectMin: 1, verified: "2026-12-23" },
  { type: "greenhouse", token: "butterflynetwork", pack: "medtech", name: "Butterfly Network", expectMin: 1, verified: "2026-12-23" },
  { type: "greenhouse", token: "neuropace", pack: "medtech", name: "NeuroPace", expectMin: 1, verified: "2026-12-23" },
  { type: "workday", tenant: "medtronic", site: "MedtronicCareers", wd: 1, pack: "medtech", name: "Medtronic", expectMin: 0, verified: "2026-12-23" },
  { type: "workday", tenant: "abbott", site: "abbottcareers", wd: 5, pack: "medtech", name: "Abbott", expectMin: 0, verified: "2026-12-23" },
  // Neurotechnology
  { type: "greenhouse", token: "neuralink", pack: "neurotech", name: "Neuralink", expectMin: 1, verified: "2026-12-23" },
  { type: "jazzhr", token: "paradromicsinc", pack: "neurotech", name: "Paradromics", expectMin: 1, verified: "2026-12-23" },
  { type: "ashby", token: "Merge Labs", pack: "neurotech", name: "Merge Labs", expectMin: 1, verified: "2026-12-23" },
  { type: "greenhouse", token: "motifneurotech", pack: "neurotech", name: "Motif Neurotech", expectMin: 1, verified: "2026-12-23" },
  // Retail and online shopping
  { type: "greenhouse", token: "carvana", pack: "retail", name: "Carvana", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "instacart", pack: "retail", name: "Instacart", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "faire", pack: "retail", name: "Faire", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "quince", pack: "retail", name: "Quince", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "aloyoga", pack: "retail", name: "Alo Yoga", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "mejuri", pack: "retail", name: "Mejuri", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "peloton", pack: "retail", name: "Peloton", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "renttherunway", pack: "retail", name: "Rent the Runway", expectMin: 1, verified: "2026-12-23" },
  { type: "greenhouse", token: "everlane", pack: "retail", name: "Everlane", expectMin: 1, verified: "2026-12-23" },
  { type: "workday", tenant: "target", site: "targetcareers", wd: 5, pack: "retail", name: "Target", expectMin: 0, verified: "2026-12-23" },
  // Software
  { type: "greenhouse", token: "cloudflare", pack: "software", name: "Cloudflare", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "datadog", pack: "software", name: "Datadog", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "mongodb", pack: "software", name: "MongoDB", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "okta", pack: "software", name: "Okta", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "gitlab", pack: "software", name: "GitLab", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "figma", pack: "software", name: "Figma", expectMin: 5, verified: "2026-12-23" },
  { type: "ashby", token: "notion", pack: "software", name: "Notion", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "asana", pack: "software", name: "Asana", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "twilio", pack: "software", name: "Twilio", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "dropbox", pack: "software", name: "Dropbox", expectMin: 5, verified: "2026-12-23" },
  { type: "workday", tenant: "salesforce", site: "External_Career_Site", wd: 12, pack: "software", name: "Salesforce", expectMin: 0, verified: "2026-12-23" },
  { type: "workday", tenant: "adobe", site: "external_experienced", wd: 5, pack: "software", name: "Adobe", expectMin: 0, verified: "2026-12-23" },
  // Space, aerospace and defense
  { type: "greenhouse", token: "spacex", pack: "space", name: "SpaceX", expectMin: 5, verified: "2026-12-23" }, // thousands of reqs
  { type: "greenhouse", token: "relativity", pack: "space", name: "Relativity Space", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "rocketlab", pack: "space", name: "Rocket Lab", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "astranis", pack: "space", name: "Astranis", expectMin: 5, verified: "2026-12-23" },
  { type: "greenhouse", token: "vardaspace", pack: "space", name: "Varda Space", expectMin: 5, verified: "2026-12-23" },
  { type: "lever", token: "hermeus", pack: "space", name: "Hermeus", expectMin: 5, verified: "2026-12-23" },
  { type: "ashby", token: "saronic", pack: "space", name: "Saronic", expectMin: 5, verified: "2026-12-23" },
  { type: "lever", token: "dodmg", pack: "space", name: "HRL Laboratories", expectMin: 1, verified: "2026-12-23" },
  { type: "workday", tenant: "ngc", site: "Northrop_Grumman_External_Site", wd: 1, pack: "space", name: "Northrop Grumman", expectMin: 0, verified: "2026-12-23" }, // thousands of reqs
  { type: "workday", tenant: "blueorigin", site: "BlueOrigin", wd: 5, pack: "space", name: "Blue Origin", expectMin: 0, verified: "2026-12-23" },
  { type: "workday", tenant: "boeing", site: "EXTERNAL_CAREERS", wd: 1, pack: "space", name: "Boeing", expectMin: 0, verified: "2026-12-23" }
  // Known NOT to have a usable public board (leave documented rather than retried):
  //   Oracle Recruiting Cloud, SAP SuccessFactors, iCIMS and Taleo sites:
  //               no reader here. Common at manufacturers, banks, utilities,
  //               hospital systems and state agencies.
  //   Radancy/TalentBrew front ends (careers.<employer>.com): the search
  //               answers 200 with an empty body; the reqs behind it are
  //               usually on one of the systems above.
  //   ADP Workforce Now and Paylocity: the board is a JavaScript app, but the
  //               employer's own careers page is often server-rendered.
  //   Rippling-hosted boards: the index is JavaScript; single job pages
  //               render server-side.
  //   Employers that refuse scripted reads outright (HTTP 403 on their own
  //               careers site): found by the open-web search instead.
  //   Careers pages that are a bare JavaScript shell (under a few KB of
  //               HTML): nothing to read.
  // Readable but not on the roster (found by the web search when relevant):
  //   SmartRecruiters boards (common at consumer brands, labs and hotel
  //               groups): 100 postings a page; boards.mjs pages through and
  //               marks the read partial.
];

// The starter packs a user can choose in setup, in the order the walk-through
// shows them: alphabetical by label, so no one field leads the list. Labels
// are plain names of a field, written out, because they are shown to people
// choosing what to search, as they come (no acronyms). An id is stored in
// users' setups: never rename or reuse one.
export const PACKS = Object.freeze([
  Object.freeze({ id: "finance", label: "Banking, insurance and financial technology" }),
  Object.freeze({ id: "chips", label: "Chips and quantum computing" }),
  Object.freeze({ id: "education", label: "Education and nonprofits" }),
  Object.freeze({ id: "energy", label: "Energy and power" }),
  Object.freeze({ id: "food", label: "Food and consumer goods" }),
  Object.freeze({ id: "health", label: "Health care" }),
  Object.freeze({ id: "logistics", label: "Logistics and transportation" }),
  Object.freeze({ id: "media", label: "Media and entertainment" }),
  Object.freeze({ id: "medtech", label: "Medical devices" }),
  Object.freeze({ id: "neurotech", label: "Neurotechnology" }),
  Object.freeze({ id: "retail", label: "Retail and online shopping" }),
  Object.freeze({ id: "software", label: "Software" }),
  Object.freeze({ id: "space", label: "Space, aerospace and defense" })
]);

/**
 * The boards a search reads for this setup: the rows of the packs it chose,
 * in roster order. Reads `setup.packs` leniently and never throws — a pack
 * nobody knows, or a setup that is not one, simply adds nothing — so it can
 * be handed the stored row as it is. A row with no pack is never chosen.
 * The rows are the roster's own objects, not copies.
 * @param {unknown} setup  the `setup` settings row (domain/setup.mjs)
 * @param {object[]} [boards]  the roster to choose from
 * @returns {object[]}
 */
export function rosterFor(setup, boards = BOARDS) {
  let wanted = [];
  try { wanted = Array.isArray(setup?.packs) ? setup.packs : []; } catch { wanted = []; }
  const chosen = new Set(wanted.filter(id => typeof id === "string"));
  if (!chosen.size || !Array.isArray(boards)) return [];
  return boards.filter(b => b !== null && typeof b === "object" && chosen.has(b.pack));
}
