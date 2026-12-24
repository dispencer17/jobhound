// Where the four parts of the configurable setup meet, against the REAL
// server (apps/server, createApp on a temp folder, a fake AI runtime):
//   · the walk-through's factor editor (js/setup.js, step 4 of onboarding.js)
//     makes a place of the user's own, and the step's save (updateSetup with
//     off, housing and custom) is accepted by Job Hound's own check
//   · a search run on the server reads that setup: the city is asked about
//     the place and not about what was switched off, and the role it adds
//     carries the place's string, score and note
//   · the web app keeps them (normalizeJob drops no key it does not know),
//     lists the place through activeFactors(), scores it, and shows its line
//     in the role's location detail
// The place is a neutral one (a climbing gym) and the cities are made up or
// ordinary; nothing here reaches a real model or the real network.
// Run: node --test "apps/web-test/closer-*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";

import { startServer, appWindow, openWindow, closeWindows, until, fakeRuntime, stubFetch } from "./closer-helpers.mjs";
import { ghBoard } from "../server/test/integration/helpers.mjs";
import { kindOf, fitTo, metroFacts, acme, gymIn, makeWorld, baseJob, research, HOME, DAY } from "../server/test/pipelines/enrich-helpers.mjs";
import { EXTRACT_SCHEMA, FIT_SCHEMA } from "../server/src/domain/search-prompts.mjs";
import { REACH } from "../server/src/domain/setup.mjs";
import { bandIn, enrichJob, METRO_TTL_DAYS } from "../server/src/pipelines/enrich.mjs";

const QUOTE = "$120,000 - $145,000 per year";

// The model's side: the posting's facts and fit, then the employer and the
// city. The city's answer holds a gym for every place the schema asks about,
// cut to that schema, as the real runtime would refuse anything else.
function model() {
  return fakeRuntime({
    answer: call => {
      if (call.schema === EXTRACT_SCHEMA) {
        return { title: "Process Engineer II", location: "Columbus, OH", remote: false, salaryQuote: QUOTE, level: "Mid", tech: ["Python"], summary: "Process Engineer II at Acme." };
      }
      if (call.schema === FIT_SCHEMA) return { rolefit: 8, note: "Process work lines up with the resume.", flags: [] };
      const kind = kindOf(call);
      if (kind === "metro") {
        const keys = Object.keys(call.schema?.properties?.places?.properties || {});
        return fitTo(call.schema, metroFacts({ places: Object.fromEntries(keys.map(k => [k, gymIn()])) }));
      }
      if (kind === "culture") return fitTo(call.schema, acme());
      throw new Error("not scripted");
    }
  });
}

test("a place made in the walk-through is accepted by Job Hound, researched by a search, and kept and shown by the web app", async t => {
  const runtime = model();
  const s = await startServer({ runtime, fetch: stubFetch(ghBoard("acme", [{ id: 101, title: "Process Engineer II", location: "Columbus, OH", content: `<p>Pay: ${QUOTE}.</p>` }])) });
  t.after(() => s.cleanup().finally(closeWindows));
  const W = await appWindow("jnA", { permissive: true });
  t.after(() => W.sync.stopSync());
  const ui = await W.win.load("setup.js");
  const store = await W.win.load("setup-store.js");
  const el = id => W.win.document.getElementById(id);

  // ---- step 4 of the walk-through: the factor editor, as a person uses it ----
  const catalog = await ui.loadCatalog();
  assert.ok(!catalog.offline, "the catalogue came from Job Hound");
  const editor = ui.createFactorEditor({ setup: store.getSetup(), catalog });
  editor.mount(el("wt-factors"));
  editor.act("on", { key: "airport", checked: false });
  editor.act("bedrooms", { value: "4" });
  editor.act("add-place");
  el("fe-label").value = "Climbing gym";
  el("fe-look").value = "the nearest indoor climbing gym";
  el("fe-site").value = "";
  Object.assign(el("fe-reach-near"), { value: "near", checked: true });
  editor.act("save");
  assert.equal(editor.busy(), false, "the form closed: the factor was taken");
  const d = editor.draft();
  assert.deepEqual(d.custom.map(c => [c.key, c.kind, c.scope, c.reach]), [["climbing_gym", "place", "metro", "near"]]);

  // …and the step's save, as onboarding.js makes it when the step is left.
  const saved = await store.updateSetup({ off: d.off, housing: d.housing, custom: d.custom, step: "employers", skipped: false });
  const row = (await s.get("/api/settings/setup")).json.row;
  assert.deepEqual(row.payload, saved, "Job Hound stored what its own check accepted");
  assert.deepEqual(row.payload.off, ["airport"]);
  assert.equal(row.payload.custom[0].look_for, "the nearest indoor climbing gym");

  // ---- a search on the server, with the setup it now holds ----
  s.ctx.search = { boards: [{ type: "greenhouse", token: "acme", name: "Acme" }], sleep: async () => {}, env: {} };
  assert.equal((await s.put("/api/settings/profile", { payload: { target_titles: ["Process Engineer"], based_in: "Omaha, NE", run: { min_fit_to_add: 6, discover: false } } })).status, 200);
  const started = await s.post("/api/tasks", { kind: "search" });
  assert.equal(started.status, 202, started.text);
  const done = await s.taskUntil(started.json.task.id, x => ["done", "failed", "cancelled"].includes(x.state), "the search to end");
  assert.equal(done.state, "done", done.error);
  assert.equal(done.result.counts.added, 1, done.result.message);

  const metro = runtime.calls.filter(c => kindOf(c) === "metro");
  assert.equal(metro.length, 1, "one city lookup");
  assert.deepEqual(Object.keys(metro[0].schema.properties.places.properties), ["climbing_gym"], "asked about the user's place");
  assert.ok(!("airport" in metro[0].schema.properties), "not asked about the factor switched off");
  assert.match(metro[0].prompt, /the nearest indoor climbing gym/, "the user's words go in as data");

  const stored = (await s.get("/api/jobs")).json.rows.map(r => r.payload).find(p => p.company === "Acme");
  const want = bandIn(REACH.near, 3.1);
  assert.equal(stored.loc_.climbing_gym, "Northside Climbing, 3.1 mi / 9 min — gyms.example.org");
  assert.equal(stored.loc_.ls.climbing_gym, want, "scored on the 'minutes away' table");
  assert.match(stored.why.climbing_gym.note, /That is \d+\/10 on Job Hound's fixed scale\.$/);
  assert.ok(!("airport" in stored.loc_), "nothing written for the factor switched off");

  // ---- the web app: the row arrives over the live feed and is kept whole ----
  const job = await until(() => W.st.state.jobs.find(j => j.company === "Acme" && j.loc_?.climbing_gym), "the role to reach the web app");
  assert.equal(job.loc_.climbing_gym, stored.loc_.climbing_gym, "normalizeJob kept the place's string");
  assert.equal(job.loc_.ls.climbing_gym, want, "…its score");
  assert.equal(job.why.climbing_gym.note, stored.why.climbing_gym.note, "…and its note");

  const factors = store.activeFactors();
  const gym = factors.find(f => f.key === "climbing_gym");
  assert.deepEqual([gym?.label, gym?.scope, gym?.group, gym?.kind], ["Climbing gym", "metro", "location", "place"]);
  assert.ok(!factors.some(f => f.key === "airport"));

  const { scoreOf, matchPct } = await W.win.load("scoring.js");
  assert.equal(scoreOf(job, "climbing_gym"), want);
  const onlyGym = Object.fromEntries(factors.map(f => [f.key, f.key === "climbing_gym" ? 10 : 0]));
  assert.equal(matchPct(job, onlyGym), want * 10, "the place counts in the match");

  const { cardBody } = await W.win.load("render.js");
  const body = cardBody(job);
  assert.match(body, /<span class="k">Climbing gym<\/span><span class="v">Northside Climbing, 3\.1 mi \/ 9 min — gyms\.example\.org<\/span>/);
  assert.match(body, /Housing — rent \(4BR\)/, "housing labels follow the setup's bedrooms");
  assert.doesNotMatch(body, /<span class="k">Airport<\/span>/);
});

// The score editor is the web app's (apps/web/js/state.js setJobScore): it
// keeps the research note and clears the source, and the server's research
// must take a score with no source as the user's own, for a place of the
// user's own as for a built-in factor.
test("a score typed in the web app's score editor survives the server's next research", async t => {
  const world = makeWorld({ answer: research });
  t.after(() => world.close());
  const first = await enrichJob(baseJob(), { ctx: world.ctx, task: world.task, profile: HOME });
  assert.ok(Number.isInteger(first.loc_.ls.gym) && Number.isInteger(first.scores.pace), "the research scored both");

  const W = openWindow("jnT");
  t.after(closeWindows);
  const st = await W.load("state.js");
  st.loadState();
  st.addJob(first);
  st.setJobScore(first.id, "pace", 2);
  st.setJobScore(first.id, "gym", 1);
  const typed = JSON.parse(JSON.stringify(st.getJob(first.id)));
  assert.equal(typed.why.gym.src, "", "the editor clears the source");
  assert.equal(typed.why.gym.note, first.why.gym.note, "…and keeps the note");

  world.advance(METRO_TTL_DAYS * DAY);
  const out = await enrichJob(typed, { ctx: world.ctx, task: world.task, profile: HOME });
  assert.equal(world.asked("metro"), 2, "the city was researched again");
  assert.equal(out.scores.pace, 2, "a culture score the user typed");
  assert.equal(out.loc_.ls.gym, 1, "a place score the user typed");
  assert.equal(out.loc_.ls.schools, first.loc_.ls.schools, "a score the user left alone is still the research's");
});
