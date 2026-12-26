// ↓ Export and ↑ Import (js/events.js), which must keep working
// through the sync path: what comes in is queued for saving and announced on
// the bus as "dirty", which is what makes sync.js push it to Job Hound. The
// buttons themselves only hand the file to these two functions (exportBlob,
// applyImport), so the round trip is tested here without a page.
// Run: node --test "apps/web-test/shell-*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const store = new Map();
globalThis.localStorage = {
  getItem: k => store.has(k) ? store.get(k) : null,
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: k => store.delete(k)
};
globalThis.document = { getElementById: () => null, addEventListener: () => {} };

const st = await import("../web/js/state.js");
const { on } = await import("../web/js/util.js");
st.loadState();

let dirtyEvents = 0;
on("dirty", () => { dirtyEvents++; });

test("the import and export buttons still hand the file to applyImport and exportBlob", () => {
  const ev = readFileSync(new URL("../web/js/events.js", import.meta.url), "utf8");
  assert.match(ev, /\$\("exportbtn"\)\.addEventListener\("click", doExport\)/);
  assert.match(ev, /\$\("importbtn"\)\.addEventListener\("click", \(\) => \{ importModal\(\); wireImportModal\(\); \}\)/);
  assert.match(ev, /new Blob\(\[exportBlob\(\)\], \{ type: "application\/json" \}\)/);
  assert.match(ev, /const n = applyImport\(data\);/);
  // The file's setup goes back through Job Hound's own check, never straight
  // into this browser: setup.js importSetup reads it as a setup file and saves
  // it (it keeps this computer's place in the walk-through;
  // panels-review.test.mjs tests it).
  assert.match(ev, /await importSetup\(data\)/);
  assert.match(ev, /import \{ importSetup \} from "\.\/setup\.js"/);
});

test("an exported file imports again, and everything in it is queued for saving and announced", () => {
  const a = st.addJob({ company: "Acme", role: "Process Engineer", link: "https://example.test/acme/1" });
  const b = st.addJob({ company: "Initech", role: "Packaging Engineer", link: "https://example.test/initech/2" });
  st.setWeights({ comp: 9, schools: 4 });
  st.savePreset("Pay first");
  const file = JSON.parse(st.exportBlob());
  // The setup travels too (null here: none was saved); ↑ Import hands it to
  // Job Hound's own check (events.js), not to applyImport.
  assert.deepEqual(Object.keys(file).sort(), ["jobs", "people", "presets", "schemaVersion", "seedVersion", "setup", "weights"]);

  // As if in another browser: no roles here, nothing waiting to be saved.
  st.restoreOriginals();
  for (const id of Object.keys(st.getDirty().jobs)) st.clearDirtyJob(id);
  st.clearDirtyWeights(); st.clearDirtyPresets();
  assert.equal(st.activeJobs().length, 0);
  assert.deepEqual(st.getDirty(), { ...st.getDirty(), jobs: {}, weights: false, presets: false }, "the queue was not emptied");
  dirtyEvents = 0;

  const n = st.applyImport(file);
  assert.equal(n, file.jobs.length);
  assert.deepEqual(st.activeJobs().map(j => j.id).sort(), [a.id, b.id].sort());
  const dirty = st.getDirty();
  for (const id of [a.id, b.id]) assert.ok(dirty.jobs[id], `${id} is not queued for saving`);
  assert.ok(dirty.weights, "the weights are not queued for saving");
  assert.ok(dirty.presets, "the presets are not queued for saving");
  assert.ok(dirtyEvents > 0, "nothing told sync.js there is something to save");
  assert.equal(st.state.weights.comp, 9);
  assert.ok(st.listPresets().some(p => p.name === "Pay first"));
});

test("an array of roles from a research chat imports too; anything else is refused", () => {
  dirtyEvents = 0;
  const n = st.applyImport([{ company: "Globex", role: "Quality & Food Safety Engineer", link: "https://example.test/globex/3" }]);
  assert.equal(n, 1);
  const g = st.activeJobs().find(j => j.company === "Globex");
  assert.ok(g && st.getDirty().jobs[g.id], "the imported role is not queued for saving");
  assert.ok(dirtyEvents > 0);
  assert.throws(() => st.applyImport({ nothing: true }), /unrecognized format/);
});
