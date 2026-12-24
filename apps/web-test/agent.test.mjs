// Tests for the agent features' DOM-free logic in apps/web.
//   · kv.js merge rules: two windows editing the same settings row must both
//     win (engagement counters per device; application records per role)
//   · cleanup.js judge(): the rule layer of the cleanup review, including the
//     guarantee that an application in progress is never suggested for archive
//   · archiving, engagement, the add-role helpers
// Run from the repo root: node apps/web-test/agent.test.mjs
// (also picked up by node --test "apps/web-test/**/*.test.mjs")
//
// Only the stubs below exist: no window, no location, no EventSource. A module
// that touches any of them while it is being imported fails here, and fetch
// only records what was asked for, so nothing reaches the network.
const store = new Map();
globalThis.localStorage = {
  getItem: k => store.has(k) ? store.get(k) : null,
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: k => store.delete(k)
};
globalThis.document = { getElementById: () => null, addEventListener: () => {}, hidden: false, querySelectorAll: () => [] };
const fetched = [];
globalThis.fetch = async url => { fetched.push(String(url)); throw new TypeError("no network in tests"); };

const { applyRemoteKv, kvGet, putApplication, getApplication, addFacts, allFacts, DEVICE_ID } = await import("../web/js/kv.js");
const { engagementFor, trackOpen, trackClick } = await import("../web/js/engage.js");
const { judge } = await import("../web/js/cleanup.js");

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log("  ok  " + name);
  else { failures++; console.error("FAIL  " + name + (detail ? " — " + detail : "")); }
};

check("importing the modules asked the server for nothing", fetched.length === 0, fetched.join(", "));

// ---- engagement: per-device counters, merged by max ----
trackOpen("job1"); trackOpen("job1"); trackClick("job1");
check("local opens/clicks counted", JSON.stringify(engagementFor("job1")) .includes('"opens":2') && engagementFor("job1").clicks === 1);
applyRemoteKv({ key: "engagement", updated_at: "2026-10-16T00:00:00Z", payload: {
  since: "2026-10-01T00:00:00Z",
  devices: { phone: { job1: { o: 3, c: 0, t: "2026-10-15T00:00:00Z" } }, [DEVICE_ID]: { job1: { o: 1, c: 0, t: "2026-10-01T00:00:00Z" } } }
} });
const e = engagementFor("job1");
check("other device's opens are added, not overwritten", e.opens === 5, JSON.stringify(e));
check("this device keeps its higher local count (max, not replace)", kvGet("engagement").devices[DEVICE_ID].job1.o === 2);
check("tracking start is the earliest seen", kvGet("engagement").since === "2026-10-01T00:00:00Z");

// ---- applications: newest record per role wins ----
putApplication("jobA", { stage: "working", intent: "apply" });
const mine = getApplication("jobA");
applyRemoteKv({ key: "applications", updated_at: "2026-10-16T00:00:00Z", payload: { items: {
  jobA: { ...mine, stage: "queued", updatedAt: "2000-01-01T00:00:00Z" },      // older — loses
  jobB: { jobId: "jobB", stage: "waiting", updatedAt: "2026-10-16T00:00:00Z" } // only remote — kept
} } });
check("older remote record doesn't clobber a newer local one", getApplication("jobA").stage === "working");
check("a record only the other device has is merged in", getApplication("jobB")?.stage === "waiting");

// ---- facts: one per topic, newest answer replaces ----
addFacts([{ topic: "Python", answer: "some", detail: "data analysis" }]);
addFacts([{ topic: "python", answer: "yes", detail: "thesis pipeline" }]);
check("re-answering a topic replaces the old answer", allFacts().filter(f => /python/i.test(f.topic)).length === 1 && allFacts()[0].answer === "yes");

// ---- cleanup rules ----
const base = { status: "Not applied", match: 60, rolefit: 6, ageDays: 40, opens: 0, clicks: 0, idleDays: null,
  notes: false, stars: 0, deadline: "", deadlinePassed: false, verifiedDaysAgo: 5, agentWork: "", tailored: false };
const j = (o, tracked = 30) => judge({ ...base, ...o }, tracked);
check("an application in progress is never archived", j({ status: "Interview", match: 10, rolefit: 1 }).action === "keep");
check("agent work in flight is kept", j({ agentWork: "waiting", match: 20 }).action === "keep");
check("rejected → archive", j({ status: "Rejected" }).action === "archive");
check("deadline passed, not applied → archive", j({ deadline: "2026-01-01", deadlinePassed: true }).action === "archive");
check("strong match never opened → keep (a nudge, not an archive)", j({ match: 82 }).action === "keep");
check("never opened in 40 days, middling match → archive", j({}).action === "archive");
check("…but not when tracking is too new to know", j({}, 3).action !== "archive");
check("stars protect a role", j({ stars: 3, match: 30 }).action === "keep");
check("notes protect a role", j({ notes: true, match: 30 }).action === "keep");
check("touched this week → keep", j({ idleDays: 2, match: 30 }).action === "keep");
check("very low agent fit and no interest → archive", j({ rolefit: 2, ageDays: 5 }).action === "archive");
check("reasons cite the signal — and only the days actually tracked", /30 days/.test(j({}).reason), j({}).reason);

// ---- archiving writes the search's "don't put it back" marker ----
const st = await import("../web/js/state.js");
st.loadState();
const role = st.addJob({ company: "Initech", role: "Packaging Engineer", link: "https://example.test/job/1" });
st.archiveJob(role.id, "archived in cleanup — test");
const archived = st.getJob(role.id);
check("archive moves the role out of the active list", archived.listing === "deprecated" && !st.activeJobs().some(x => x.id === role.id));
check("archive records the user's dismissal (the search: never re-check, never resurrect)",
  archived.review.decision === "dismissed" && archived.review.decidedBy === "user");
check("…and it survives a reload through normalizeJob's allowlist",
  st.normalizeJob(JSON.parse(JSON.stringify(archived))).review.decision === "dismissed");
st.restoreJob(role.id);
check("restore puts it back and forgets the dismissal",
  st.getJob(role.id).listing === "active" && st.getJob(role.id).review.decision === null);

// ---- engagement v21: every kind of attention is logged and merges losslessly ----
{
  const eg = await import("../web/js/engage.js");
  eg.trackEdit("job9"); eg.trackEdit("job9");
  eg.trackSearch("Shelf Life", ["job9", "job8"]);
  eg.trackSearch("shelf life", ["job9", "job8"]);              // same search again right away: not double-counted
  eg.trackSearch("x", ["job9"]);                                // too short to mean anything
  eg.trackSearch("engineer", Array.from({ length: 40 }, (_, i) => "j" + i)); // broad: logged, but no per-role hits
  const g = eg.engagementFor("job9");
  check("edits counted", g.edits === 2, JSON.stringify(g));
  check("a specific search counts as a search hit, once", g.searchHits === 1, JSON.stringify(g));
  check("a broad search isn't credited to 40 roles", eg.engagementFor("j3").searchHits === 0);
  check("searches are kept, newest first", eg.recentSearches().map(q => q.q).join("|") === "engineer|shelf life");
  const kvm = await import("../web/js/kv.js");
  check("recent-search lists from two copies merge by time, deduped",
    kvm.mergeQueries([{ q: "a", at: "2026-01-02" }, { q: "b", at: "2026-01-01" }], [{ q: "a", at: "2026-01-02" }, { q: "c", at: "2026-01-03" }]).map(q => q.q).join("") === "cab");
  applyRemoteKv({ key: "engagement", updated_at: "2026-10-20T00:00:00Z", payload: {
    since: "2026-10-01T00:00:00Z",
    devices: { phone: { job9: { o: 1, e: 4, s: 2, v: 6, sec: 120, vd: "2026-10-19" }, _q: [{ q: "widgetco", at: "2026-10-19T10:00:00Z", n: 0 }] } }
  } });
  const g2 = eg.engagementFor("job9");
  check("every counter from another device is merged (edits, searches, days seen, time open)",
    g2.edits === 6 && g2.searchHits === 3 && g2.daysSeen === 6 && g2.seconds === 120 && g2.lastSeen === "2026-10-19", JSON.stringify(g2));
  check("the other device's searches are visible too", eg.recentSearches().some(q => q.q === "widgetco"));
}

// ---- cleanup: scrolling past a role for a week without opening it ----
{
  const base = { status: "Not applied", match: 60, rolefit: 6, ageDays: 20, opens: 0, clicks: 0, edits: 0, searchHits: 0,
    minutesOpen: 0, daysSeen: 0, idleDays: 20, notes: false, stars: 0, deadline: "", deadlinePassed: false, verifiedDaysAgo: 3, agentWork: "", tailored: false };
  check("seen on 8 days, never opened → suggest archive", judge({ ...base, daysSeen: 8 }, 30).action === "archive");
  check("searched for it twice and opened it → keep", judge({ ...base, searchHits: 2, opens: 2, daysSeen: 8, idleDays: 9 }, 30).action === "keep");
}

// ---- add a role from its link ----
{
  const { companyFromUrl } = await import("../web/js/addrole.js");
  check("company from an ATS link", companyFromUrl("https://job-boards.greenhouse.io/hooli/jobs/123") === "Hooli");
  check("company from a Workday link", companyFromUrl("https://vandelay.wd1.myworkdayjobs.com/en-US/External/job/X") === "Vandelay");
  check("company from a careers subdomain", companyFromUrl("https://careers.globex.ai/jobs/42") === "Globex");
  check("company from the main site", companyFromUrl("https://www.wonka.com/careers/search/job/123") === "Wonka");
  const kvm = await import("../web/js/kv.js");
  kvm.putLookup("r1", { url: "https://x", stage: "queued", userFields: ["role"] });
  applyRemoteKv({ key: "lookups", updated_at: "2026-10-20T00:00:00Z", payload: { items: {
    r1: { jobId: "r1", stage: "working", updatedAt: "2000-01-01T00:00:00Z" },
    r2: { jobId: "r2", stage: "queued", updatedAt: "2026-10-20T00:00:00Z" } } } });
  check("lookup queue merges per role, newest wins", kvm.getLookup("r1").stage === "queued" && kvm.getLookup("r2")?.stage === "queued");
}

check("nothing in these tests reached for the network", fetched.length === 0, fetched.join(", "));

process.exit(failures ? 1 : 0);
