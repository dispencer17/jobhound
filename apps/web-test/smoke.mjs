// Node smoke test for the DOM-free logic: the gloss() corruption fix,
// normalizeJob() import hardening, scoring, presets, the version ritual and
// the personal-details guard, on apps/web.  Run from the repo root: node apps/web-test/smoke.mjs
//
// state.js reads localStorage at module scope, which Node doesn't have: this
// in-memory stand-in must exist before state.js is evaluated, so every app
// module below is loaded with a dynamic import after it.
const store = new Map();
globalThis.localStorage = {
  getItem: k => store.has(k) ? store.get(k) : null,
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: k => store.delete(k)
};

const { gloss } = await import("../web/js/glossary.js");
const { normalizeJob, loadState, listPresets, savePreset, deletePreset, matchingPreset, setWeights, exportBlob, applyImport } = await import("../web/js/state.js");
const { matchPct, allScores } = await import("../web/js/scoring.js");
const { applyRemoteSetup, BUILT_IN } = await import("../web/js/setup-store.js");

let failures = 0;
function check(name, cond, detail = "") {
  if (cond) console.log("  ok  " + name);
  else { failures++; console.error("FAIL  " + name + (detail ? " — " + detail : "")); }
}

// The glossary is general job-search terms plus the user's own (from the
// setup). These made-up terms stand in for a user's: one whose explanation
// names another term, one with an ampersand, and one inside a longer one.
applyRemoteSetup({ key: "setup", updated_at: "2026-12-17T00:00:00.000Z", payload: { glossary: [
  { term: "QZ", means: "Quartz zone: a QZT layer under a QZR cap." },
  { term: "QZT", means: "Quartz zone top." },
  { term: "QZR", means: "Quartz zone roof." },
  { term: "R&R", means: "Rest and recovery." }
] } });

// --- gloss(): the original bug nested tips inside data-tip attributes ---
const g1 = gloss("QZ sits under QZT and QZR");
check("gloss wraps all three terms", (g1.match(/class="tip"/g) || []).length === 3, g1);
// no data-tip value may contain a '<' (i.e. an injected span)
const tips = [...g1.matchAll(/data-tip="([^"]*)"/g)].map(m => m[1]);
check("no nested markup inside any data-tip", tips.every(t => !t.includes("<")), JSON.stringify(tips));
check("a tip that names another term stays intact", tips.some(t => t.startsWith("Quartz zone: a QZT layer")), tips.join(" | "));

const g2 = gloss("Paid leave, R&R");
check("a term with & matches through HTML escaping", g2.includes("Rest and recovery"), g2);
check("escaped ampersand preserved in visible text", g2.includes(">R&amp;R</span>"), g2);

const g3 = gloss('<img src=x onerror=alert(1)> & "quotes"');
check("gloss escapes hostile input", !g3.includes("<img"), g3);

// QZ must not match inside QZT or a longer word
const g4 = gloss("QZTs and QZTOP");
check("term boundary respected", !g4.includes(">QZ</span>"), g4);
check("built-in terms work too", gloss("Ask about PTO").includes("Paid time off"), gloss("Ask about PTO"));

// --- normalizeJob(): the import-crash fix ---
const broken = normalizeJob({ company: "X", role: "Y", loc_: { schools: "near" } }); // no ls!
check("missing loc_.ls healed", typeof broken.loc_.ls === "object", JSON.stringify(broken.loc_));
check("sort accessor safe", (broken.loc_?.ls?.affordability ?? 0) === 0);
check("id generated", typeof broken.id === "string" && broken.id.length > 1);

const hostile = normalizeJob({ id: "z", link: "javascript:alert(1)", color: "red\"><script>", scores: { comp: 99, bogus: 5, "Not A Key": 3 }, priority: 12, _rank: 3 });
check("javascript: link dropped", hostile.link === "");
check("invalid color replaced", hostile.color === "#3b5bdb");
check("score clamped to 10", hostile.scores.comp === 10);
// A factor the code does not know may be the user's own, or one they
// switched off: dropping it would erase it from Job Hound on the next edit.
check("unknown score key kept", hostile.scores.bogus === 5);
check("a name that is not a factor key is dropped", !("Not A Key" in hostile.scores));
check("priority clamped to 5", hostile.priority === 5);
check("_rank stripped", !("_rank" in hostile));

// --- addedDate backfill chain: explicit → foundDate → earliest history → "" ---
check("explicit addedDate kept",
  normalizeJob({ addedDate: "2026-08-01", foundDate: "2026-07-01" }).addedDate === "2026-08-01");
check("addedDate backfills from foundDate",
  normalizeJob({ foundDate: "2026-07-01" }).addedDate === "2026-07-01");
check("addedDate backfills from earliest history date",
  normalizeJob({ history: [{ status: "Applied", date: "2026-06-15" }, { status: "Phone screen", date: "2026-05-02" }] }).addedDate === "2026-05-02");
check("legacy job without dates stays blank",
  normalizeJob({ company: "X" }).addedDate === "");
check("malformed addedDate rejected",
  normalizeJob({ addedDate: "yesterday" }).addedDate === "");

// --- scoring parity with the original app ---
// Every built-in factor scored, each with its own weight.
const WEIGHTS = { comp: 7, rolefit: 8, affordability: 9, schools: 8, airport: 4, wlb: 7, turnover: 5, pace: 5, mobility: 6, raise: 8, springboard: 8, startup: 7 };
const j = normalizeJob({
  scores: { comp: 9, rolefit: 9, wlb: 3, turnover: 3, pace: 9, mobility: 8, raise: 7, springboard: 9, startup: 9 },
  loc_: { ls: { affordability: 8, schools: 5, airport: 9 } }
});
const m = matchPct(j, WEIGHTS);
check("matchPct in 0-100", m >= 0 && m <= 100, String(m));
check("allScores merges career+location", Object.keys(allScores(j)).length === BUILT_IN.length);
// hand-computed: sum(score*w)/sum(w)*10 over the built-in factors
const w = WEIGHTS, s = allScores(j);
const num = Object.keys(s).reduce((a, k) => a + s[k] * w[k], 0);
const den = Object.keys(s).reduce((a, k) => a + w[k], 0);
check("matchPct formula matches original", m === Math.round(num / den * 10), `${m} vs ${Math.round(num / den * 10)}`);

// missing sub-score is excluded, not zero-counted
const sparse = normalizeJob({ scores: { comp: 10 } });
check("sparse job scores from available metrics only", matchPct(sparse, WEIGHTS) === 100, String(matchPct(sparse, WEIGHTS)));
// nothing scored is "not scored yet", never a 0 that reads as a poor match
check("a role with nothing scored has no match yet", matchPct(normalizeJob({}), WEIGHTS) === null);

// --- review feedback survives normalizeJob (the allowlist) ---
const fb = normalizeJob({ review: { reasons: [{ code: "below-fit" }], feedback: { tags: ["wrong-domain", 7, ""], note: "no software", at: "2026-08-18" } } });
check("feedback tags kept (strings only)", JSON.stringify(fb.review.feedback.tags) === '["wrong-domain"]', JSON.stringify(fb.review.feedback));
check("feedback note kept", fb.review.feedback.note === "no software");
check("missing feedback healed to empty", normalizeJob({}).review.feedback.tags.length === 0 && normalizeJob({}).review.feedback.note === "");

// --- named presets: save / replace-by-name / delete / active match ---
// saveLocal() flashes the ✓ Saved chip via document — stub just enough of it.
globalThis.document = { getElementById: () => null };
loadState();
check("fresh state has no presets", listPresets().length === 0);
setWeights({ ...WEIGHTS, comp: 10 });
const p1 = savePreset("  Coast   only ");
check("preset name normalized", p1 && p1.name === "Coast only", JSON.stringify(p1));
check("preset stores current weights", p1.weights.comp === 10);
check("active preset detected", matchingPreset({}).name === "Coast only");
setWeights({ ...WEIGHTS, comp: 3 });
check("changed sliders → no active preset", matchingPreset({}) === null);
const p2 = savePreset("coast ONLY");
check("same name (case-insensitive) replaces in place", listPresets().length === 1 && p2.id === p1.id && p2.weights.comp === 3);
check("empty name rejected", savePreset("   ") === null);
check("delete works", deletePreset(p1.id) === true && listPresets().length === 0);
check("export carries presets", "presets" in JSON.parse(exportBlob()));
applyImport({ jobs: [], presets: [{ name: "Imported", weights: { comp: 9 } }] });
check("import merges presets", listPresets().some(p => p.name === "Imported" && p.weights.comp === 9));

// One version, everywhere. The user sees one product version (the header:
// the release the server and the installer carry) and the web build (the
// footer). version.js is the source; the service worker's VERSION is the
// build, and the pre-JS header and footer text must agree with both, or an
// update ships without reaching anyone (the worker's cache name is the build).
{
  const { readFileSync } = await import("node:fs");
  const { PRODUCT_VERSION, APP_BUILD, APP_DATE, APP_NOTE, versionLine, footLine } = await import("../web/js/version.js");
  const sw = readFileSync(new URL("../web/sw.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
  const server = JSON.parse(readFileSync(new URL("../server/package.json", import.meta.url), "utf8"));
  const tauri = JSON.parse(readFileSync(new URL("../desktop/src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  check("the product version is the server's", PRODUCT_VERSION === server.version, `${PRODUCT_VERSION} vs ${server.version}`);
  check("…and the installer's", PRODUCT_VERSION === tauri.version, `${PRODUCT_VERSION} vs ${tauri.version}`);
  check("the build is a whole number", /^\d+$/.test(APP_BUILD), APP_BUILD);
  check("sw.js VERSION is the build", sw.includes(`const VERSION = "${APP_BUILD}";`), APP_BUILD);
  check("sw.js caches version.js", sw.includes('"js/version.js"'));
  check("index.html header shows the product version and the note", html.includes(`>${versionLine()}</p>`), versionLine());
  check("index.html footer shows the build", html.includes(`>${footLine()}</span>`), footLine());
  check("the header line names the product version, the footer the build",
    versionLine() === `v${PRODUCT_VERSION} · ${APP_DATE} · ${APP_NOTE}` && footLine() === `Job Hound build ${APP_BUILD} · ${APP_DATE}`);
  const stamps = [...html.matchAll(/(?:v\d+(?:\.\d+)*|build \d+) · \d{4}-\d{2}-\d{2}/g)].map(m => m[0]);
  const stale = stamps.filter(v => v !== `v${PRODUCT_VERSION} · ${APP_DATE}` && v !== `build ${APP_BUILD} · ${APP_DATE}`);
  check("every version stamp in index.html is current (header and footer)", stamps.length === 2 && stale.length === 0, stamps.join(", "));
}

// apps/web is what Job Hound serves and what gets published, so nothing in
// it may be personal. A guard can look for personal phrases by hash
// (personal-details.mjs); here its mechanism is checked on made-up phrases.
{
  const { readdirSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { needleFor, personalHits } = await import("./personal-details.mjs");
  const appDir = fileURLToPath(new URL("../web/", import.meta.url));
  const strays = readdirSync(appDir, { recursive: true }).map(f => String(f).replace(/\\/g, "/"))
    .filter(f => /(^|\/)tests?(\/|$)/i.test(f) || /\.test\.m?js$/i.test(f));
  check("apps/web holds no test folder and no test file (they live in apps/web-test)", strays.length === 0, strays.join(", "));

  const madeUp = [needleFor("Quillon Brask"), needleFor("velvet lantern society")];
  check("the personal-details guard ignores capitalization",
    personalHits("QUILLON brask of the Velvet Lantern SOCIETY", madeUp).length === 2 && personalHits("VELVET LANTERN SOCIETY", madeUp).length === 1);
}

process.exit(failures ? 1 : 0);
