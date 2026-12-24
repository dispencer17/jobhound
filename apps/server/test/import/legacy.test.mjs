// importLegacy: the three file shapes it accepts, last-write-wins, and what it
// refuses. Every test runs on an in-memory database with a clock moved by hand.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { importLegacy } from "../../src/import/legacy.mjs";
import { setup, T0 } from "./helpers.mjs";

// A job as the old app keeps it (and exports it): flat, with its own stamp.
const flat = (id, extra = {}) => ({
  id, company: "Acme", role: `Engineer ${id}`, loc: "Richmond, VA", link: `https://jobs.example.com/acme/${id}`,
  salary: "TBD", status: "Not applied", scores: { rolefit: 7 }, listing: "active",
  updated_at: "2026-11-01T09:00:00.000Z", deleted: false, ...extra
});

const appExport = () => ({
  schemaVersion: 2,
  seedVersion: 5,
  jobs: [
    flat("j1"),
    flat("j2", { status: "Applied", updated_at: "2026-11-03T12:30:00.000Z" }),
    flat("gone", { deleted: true, updated_at: "2026-11-04T08:00:00.000Z" })
  ],
  weights: { rolefit: 9, comp: 7, wlb: 5 },
  presets: [{ id: "p1", name: "Balance first", weights: { rolefit: 5, comp: 5, wlb: 10 }, createdAt: "2026-10-01T00:00:00.000Z" }]
});

// Rows as the old database hands them out: an owner column, microseconds and a numeric offset.
const rowDump = () => ({
  jobs: [
    { user_id: "u-1", id: "ag-1", payload: { company: "Beta", role: "Process Engineer", link: "https://boards.example.com/beta/1" },
      updated_at: "2026-11-02T08:15:30.123456+00:00", deleted: false },
    { user_id: "u-1", id: "ag-2", payload: { company: "Beta", role: "Old role" }, updated_at: "2026-11-02T09:00:00+00:00", deleted: true }
  ],
  settings: [
    { user_id: "u-1", key: "profile", payload: { target_titles: ["Process Engineer"] }, updated_at: "2026-10-20T10:00:00.5+00:00" },
    { user_id: "u-1", key: "agent", payload: { enabled: true, cadence: "weekly", last_run: null }, updated_at: "2026-10-21T10:00:00+00:00" },
    { user_id: "u-1", key: "weights", payload: { weights: { rolefit: 8 } }, updated_at: "2026-10-22T10:00:00+00:00" }
  ]
});

function expectRefused(fn, pattern) {
  assert.throws(fn, err => {
    assert.equal(err.status, 400, "a bad file is the caller's mistake: status 400");
    assert.match(err.message, /\.$/, "the message is a sentence");
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

describe("importLegacy: the old app's export file", () => {
  test("jobs become rows, with id, stamp and tombstone flag taken off the payload", () => {
    const t = setup();
    try {
      const out = importLegacy(appExport(), t.ctx);
      assert.equal(out.format, "export");
      assert.equal(out.jobs, 3);
      assert.equal(out.settings, 2);
      assert.equal(out.skipped, 0);

      const j2 = t.store.getJobRow("j2");
      assert.equal(j2.updated_at, "2026-11-03T12:30:00.000Z", "the file's own stamp is kept, not replaced by now");
      assert.equal(j2.deleted, false);
      assert.equal(j2.payload.status, "Applied");
      assert.equal(j2.payload.company, "Acme");
      for (const key of ["id", "updated_at", "deleted"]) assert.ok(!(key in j2.payload), `${key} is a column, not part of the payload`);
    } finally { t.close(); }
  });

  test("a deleted job is kept as a tombstone, so it cannot come back from another device", () => {
    const t = setup();
    try {
      importLegacy(appExport(), t.ctx);
      const gone = t.store.getJobRow("gone");
      assert.equal(gone.deleted, true);
      assert.equal(gone.updated_at, "2026-11-04T08:00:00.000Z");
      assert.deepEqual(t.store.listJobs().map(j => j.id), ["j1", "j2"], "the live list leaves it out");
      assert.equal(t.store.listJobRows().length, 3);
    } finally { t.close(); }
  });

  test("weights and presets land in the rows the app syncs them as", () => {
    const t = setup();
    try {
      importLegacy(appExport(), t.ctx);
      assert.deepEqual(t.store.getSetting("weights"), { weights: { rolefit: 9, comp: 7, wlb: 5 } });
      assert.deepEqual(t.store.getSetting("weight_presets"), {
        presets: [{ id: "p1", name: "Balance first", weights: { rolefit: 5, comp: 5, wlb: 10 }, createdAt: "2026-10-01T00:00:00.000Z" }]
      });
      assert.equal(t.store.getSettingRow("weights").updated_at, T0, "the export carries no time for these, so they are stamped now");
    } finally { t.close(); }
  });

  test("importing the same export twice changes nothing", () => {
    const t = setup();
    try {
      importLegacy(appExport(), t.ctx);
      const before = t.snapshot();
      t.events.length = 0;
      t.clock.ms += 3 * 86400000;            // days later, on a clock that has moved

      const again = importLegacy(appExport(), t.ctx);
      assert.equal(again.jobs, 0);
      assert.equal(again.settings, 0);
      assert.equal(again.skipped, 5, "3 jobs, the weights and the presets were all already there");
      assert.equal(t.snapshot(), before, "not one row or stamp differs");
      assert.deepEqual(t.events, [], "and no change is announced to the app");
    } finally { t.close(); }
  });

  test("an old export does not undo a newer edit, and a newer one does replace an older row", () => {
    const t = setup();
    try {
      t.store.upsertJobRows([
        { id: "j1", payload: { company: "Acme", role: "Edited on the phone" }, updated_at: "2026-11-20T00:00:00.000Z" },
        { id: "j2", payload: { company: "Acme", role: "Stale copy" }, updated_at: "2026-10-01T00:00:00.000Z" }
      ]);
      const out = importLegacy(appExport(), t.ctx);
      assert.equal(out.jobs, 2, "j2 and the tombstone");
      assert.equal(out.skipped, 1, "j1 is newer in the store");
      assert.equal(t.store.getJobRow("j1").payload.role, "Edited on the phone");
      assert.equal(t.store.getJobRow("j2").payload.role, "Engineer j2");
    } finally { t.close(); }
  });

  test("presets are merged by name: the file's replace or add, the store's others stay", () => {
    const t = setup();
    try {
      t.store.setSetting("weight_presets", { presets: [
        { id: "mine", name: "Pay first", weights: { comp: 10 }, createdAt: "2026-09-01T00:00:00.000Z" },
        { id: "old", name: "balance FIRST", weights: { wlb: 1 }, createdAt: "2026-09-02T00:00:00.000Z" }
      ] });
      t.clock.ms += 1000;
      const out = importLegacy({ jobs: [], presets: appExport().presets }, t.ctx);
      assert.equal(out.settings, 1);
      const { presets } = t.store.getSetting("weight_presets");
      assert.deepEqual(presets.map(p => p.name), ["Pay first", "balance FIRST"]);
      assert.deepEqual(presets[1].weights, { rolefit: 5, comp: 5, wlb: 10 }, "same name in another case: its weights are replaced");
      assert.equal(presets[1].id, "old", "the preset keeps the id the app already knows it by");
    } finally { t.close(); }
  });

  test("an export with no presets does not create an empty presets row", () => {
    const t = setup();
    try {
      const out = importLegacy({ jobs: [flat("j1")], weights: { rolefit: 9 }, presets: [] }, t.ctx);
      assert.equal(out.settings, 1);
      assert.equal(t.store.getSettingRow("weight_presets"), null);
    } finally { t.close(); }
  });

  test("weights that differ replace the stored ones; identical ones are left alone", () => {
    const t = setup();
    try {
      importLegacy({ jobs: [], weights: { rolefit: 9 } }, t.ctx);
      t.clock.ms += 60000;
      assert.equal(importLegacy({ jobs: [], weights: { rolefit: 9 } }, t.ctx).settings, 0);
      assert.equal(t.store.getSettingRow("weights").updated_at, T0);
      const out = importLegacy({ jobs: [], weights: { rolefit: 4 } }, t.ctx);
      assert.equal(out.settings, 1);
      assert.deepEqual(t.store.getSetting("weights"), { weights: { rolefit: 4 } });
    } finally { t.close(); }
  });
});

describe("importLegacy: a dump of database rows", () => {
  test("job and setting rows go in as they are, minus the owner column", () => {
    const t = setup();
    try {
      const out = importLegacy(rowDump(), t.ctx);
      assert.equal(out.format, "rows");
      assert.equal(out.jobs, 2);
      assert.equal(out.settings, 3);

      const row = t.store.getJobRow("ag-1");
      assert.deepEqual(row, {
        id: "ag-1", payload: { company: "Beta", role: "Process Engineer", link: "https://boards.example.com/beta/1" },
        updated_at: "2026-11-02T08:15:30.123Z", deleted: false
      });
      assert.equal(t.store.getJobRow("ag-2").deleted, true, "tombstones are kept");
      assert.deepEqual(t.store.getSettingRow("profile"), {
        key: "profile", payload: { target_titles: ["Process Engineer"] }, updated_at: "2026-10-20T10:00:00.500Z"
      });
      assert.ok(!JSON.stringify([t.store.listJobRows(), t.store.listSettingRows()]).includes("u-1"), "no user id is stored anywhere");
    } finally { t.close(); }
  });

  test("importing the same dump twice changes nothing", () => {
    const t = setup();
    try {
      importLegacy(rowDump(), t.ctx);
      const before = t.snapshot();
      t.events.length = 0;
      t.clock.ms += 86400000;
      const again = importLegacy(rowDump(), t.ctx);
      assert.deepEqual({ jobs: again.jobs, settings: again.settings, skipped: again.skipped }, { jobs: 0, settings: 0, skipped: 5 });
      assert.equal(t.snapshot(), before);
      assert.deepEqual(t.events, []);
    } finally { t.close(); }
  });

  test("a setting row follows last-write-wins like a job row", () => {
    const t = setup();
    try {
      t.store.putSettingRow({ key: "profile", payload: { target_titles: ["Newer"] }, updated_at: "2026-12-01T00:00:00.000Z" });
      const out = importLegacy(rowDump(), t.ctx);
      assert.equal(out.settings, 2);
      assert.deepEqual(t.store.getSetting("profile"), { target_titles: ["Newer"] });
    } finally { t.close(); }
  });

  test("rows with no stamp are stamped now once, and skipped when nothing in them changed", () => {
    const t = setup();
    try {
      const dump = () => ({
        jobs: [{ id: "x1", payload: { company: "Gamma", role: "Tech", tech: ["a", "b"] } }],
        settings: [{ key: "lookups", payload: { b: 2, a: 1 } }]
      });
      assert.deepEqual(importLegacy(dump(), t.ctx).jobs, 1);
      assert.equal(t.store.getJobRow("x1").updated_at, T0);
      const before = t.snapshot();
      t.clock.ms += 5000;
      const again = importLegacy(dump(), t.ctx);
      assert.deepEqual({ jobs: again.jobs, settings: again.settings, skipped: again.skipped }, { jobs: 0, settings: 0, skipped: 2 });
      assert.equal(t.snapshot(), before);

      // The same content with its keys in another order is still the same content.
      t.clock.ms += 5000;
      importLegacy({ jobs: [], settings: [{ key: "lookups", payload: { a: 1, b: 2 } }] }, t.ctx);
      assert.equal(t.snapshot(), before);

      // Changed content does go in.
      t.clock.ms += 5000;
      const changed = importLegacy({ jobs: [{ id: "x1", payload: { company: "Gamma", role: "Senior Tech" } }], settings: [] }, t.ctx);
      assert.equal(changed.jobs, 1);
      assert.equal(t.store.getJobRow("x1").payload.role, "Senior Tech");
    } finally { t.close(); }
  });

  test("settings alone are accepted", () => {
    const t = setup();
    try {
      const out = importLegacy({ settings: rowDump().settings }, t.ctx);
      assert.deepEqual({ jobs: out.jobs, settings: out.settings }, { jobs: 0, settings: 3 });
    } finally { t.close(); }
  });

  test("a dump that went through a text tool: \"false\" is not deleted, and a job payload held as JSON text is read", () => {
    const t = setup();
    try {
      const at = "2026-11-02T09:00:00+00:00";
      const out = importLegacy({
        jobs: [
          { id: "a", payload: JSON.stringify({ company: "Alpha", role: "Packaging" }), updated_at: at, deleted: "false" },
          { id: "b", payload: { company: "Beta", role: "Yield" }, updated_at: at, deleted: "f" },
          { id: "c", payload: { company: "Gamma", role: "Litho" }, updated_at: at, deleted: 0 },
          { id: "d", payload: { company: "Delta", role: "QA Lead" }, updated_at: at, deleted: "t" },
          { id: "e", payload: { company: "Eps", role: "Filling" }, updated_at: at, deleted: "TRUE" },
          { id: "f", payload: { company: "Zeta", role: "Diffusion" }, updated_at: at, deleted: 1 }
        ],
        // A setting's payload may be text in its own right: it stays text.
        settings: [{ key: "note", payload: "{\"kept\":\"as text\"}", updated_at: at }]
      }, t.ctx);
      assert.equal(out.jobs, 6);
      assert.deepEqual(t.store.listJobs().map(j => j.id), ["a", "b", "c"], "only the three really deleted are tombstones");
      assert.deepEqual(t.store.getJobRow("a").payload, { company: "Alpha", role: "Packaging" });
      for (const id of ["d", "e", "f"]) assert.equal(t.store.getJobRow(id).deleted, true, `${id} is deleted`);
      assert.equal(t.store.getSetting("note"), "{\"kept\":\"as text\"}");
    } finally { t.close(); }
  });

  test("a job payload that is text but not an object is still refused", () => {
    const t = setup();
    try {
      expectRefused(() => importLegacy({ jobs: [{ id: "a", payload: "[1, 2]", updated_at: T0 }] }, t.ctx));
      expectRefused(() => importLegacy({ jobs: [{ id: "a", payload: "not json", updated_at: T0 }] }, t.ctx));
      assert.equal(t.store.listJobRows().length, 0);
    } finally { t.close(); }
  });

  test("this machine's own settings are never taken from a file", () => {
    const t = setup();
    try {
      t.store.setSetting("remote", { enabled: false, bind: "tailscale" });
      const before = t.store.getSettingRow("remote");
      const out = importLegacy({
        jobs: [],
        settings: [
          { key: "remote", payload: { enabled: true, bind: "lan" }, updated_at: "2099-01-01T00:00:00Z" },
          { key: "providers", payload: { any: { binaryPath: "C:/somewhere/else.exe" } }, updated_at: "2099-01-01T00:00:00Z" },
          { key: "models", payload: { primary: null, stages: {} }, updated_at: "2099-01-01T00:00:00Z" },
          { key: "decisions", payload: { items: [], proposals: [] }, updated_at: "2026-11-01T00:00:00Z" }
        ]
      }, t.ctx);
      assert.equal(out.settings, 1, "only the ordinary row went in");
      assert.equal(out.skipped, 3);
      assert.deepEqual(t.store.getSettingRow("remote"), before, "phone access is not switched on by a file");
      assert.equal(t.store.getSettingRow("providers"), null, "nor is the program this server runs chosen by one");
      assert.equal(t.store.getSettingRow("models"), null);
    } finally { t.close(); }
  });
});

describe("importLegacy: a bare list of jobs", () => {
  test("jobs with ids and stamps are imported like an export's", () => {
    const t = setup();
    try {
      const out = importLegacy([flat("a"), flat("b", { deleted: true })], t.ctx);
      assert.equal(out.format, "jobs");
      assert.deepEqual({ jobs: out.jobs, settings: out.settings, skipped: out.skipped }, { jobs: 2, settings: 0, skipped: 0 });
      assert.equal(t.store.getJobRow("b").deleted, true);
      assert.equal(t.store.getJobRow("a").updated_at, "2026-11-01T09:00:00.000Z");
    } finally { t.close(); }
  });

  test("a hand-written job with no id or stamp gets a stable id, so a second import does not double it", () => {
    const t = setup();
    try {
      const file = () => [
        { company: "Delta", role: "Packaging Engineer", link: "https://www.delta.example.com/careers/123/" },
        { company: "Epsilon", role: "Line Engineer" }
      ];
      const out = importLegacy(file(), t.ctx);
      assert.equal(out.jobs, 2);
      const ids = t.store.listJobs().map(j => j.id);
      assert.equal(new Set(ids).size, 2);
      for (const id of ids) assert.match(id, /^[\w-]+$/);
      assert.equal(t.store.listJobs()[0].status, "Saved", "as in the old app: an imported role with no status starts as Saved");
      assert.equal(t.store.listJobs()[0].updated_at, T0);

      const before = t.snapshot();
      t.clock.ms += 86400000;
      const again = importLegacy(file(), t.ctx);
      assert.deepEqual({ jobs: again.jobs, skipped: again.skipped }, { jobs: 0, skipped: 2 });
      assert.equal(t.snapshot(), before);
    } finally { t.close(); }
  });

  test("a job with no id whose posting is already tracked is merged onto that job", () => {
    const t = setup();
    try {
      t.store.upsertJobRows([{ id: "ag-known", payload: { company: "Delta", role: "Packaging", link: "https://delta.example.com/careers/123" },
        updated_at: "2026-11-01T00:00:00.000Z" }]);
      const out = importLegacy([{ company: "Delta", role: "Packaging Engineer II", link: "https://www.delta.example.com/careers/123/" }], t.ctx);
      assert.equal(out.jobs, 1);
      assert.equal(t.store.listJobRows().length, 1, "no second copy of the same posting");
      assert.equal(t.store.getJobRow("ag-known").payload.role, "Packaging Engineer II");
    } finally { t.close(); }
  });

  test("an empty list is not an error", () => {
    const t = setup();
    try {
      assert.deepEqual(importLegacy([], t.ctx), { jobs: 0, settings: 0, skipped: 0, format: "jobs" });
    } finally { t.close(); }
  });
});

describe("importLegacy: a file that is wrong in ways that would do harm", () => {
  test("a time far in the future neither overwrites what is here nor locks a new role against later edits", () => {
    const t = setup();
    try {
      t.store.upsertJobRows([{ id: "here", payload: { company: "Acme", role: "Edited an hour ago" }, updated_at: "2026-12-08T09:00:00.000Z" }]);
      const file = () => ({
        jobs: [
          { id: "here", payload: { company: "Acme", role: "From the file" }, updated_at: "2999-01-01T00:00:00Z", deleted: false },
          { id: "new", payload: { company: "Beta", role: "From the file" }, updated_at: "2999-01-01T00:00:00Z", deleted: false }
        ],
        settings: [{ key: "lookups", payload: { a: 1 }, updated_at: "9999-12-31T23:59:59.999Z" }]
      });
      const out = importLegacy(file(), t.ctx);
      assert.deepEqual({ jobs: out.jobs, settings: out.settings, skipped: out.skipped }, { jobs: 1, settings: 1, skipped: 1 });
      assert.equal(t.store.getJobRow("here").payload.role, "Edited an hour ago", "nobody can say which is newer, so what is here stays");
      assert.equal(t.store.getJobRow("new").updated_at, T0, "a new role is stamped now, not in the year 2999");
      assert.equal(t.store.getSettingRow("lookups").updated_at, T0);
      assert.ok(t.logged.some(line => /future/.test(line)), t.logged.join("\n"));

      // The next edit made in the app (stamped a minute later) is accepted.
      t.clock.ms += 60000;
      const edit = t.store.upsertJobRows([{ id: "new", payload: { company: "Beta", role: "Edited in the app" }, updated_at: new Date(t.clock.ms).toISOString() }]);
      assert.equal(edit.applied.length, 1);

      // And the same file again does not undo that edit.
      const before = t.snapshot();
      t.clock.ms += 60000;
      const again = importLegacy(file(), t.ctx);
      assert.deepEqual({ jobs: again.jobs, settings: again.settings, skipped: again.skipped }, { jobs: 0, settings: 0, skipped: 3 });
      assert.equal(t.snapshot(), before);
    } finally { t.close(); }
  });

  test("a stamp a few hours ahead (a clock in the wrong time zone) is still taken as it is", () => {
    const t = setup();
    try {
      const ahead = new Date(Date.parse(T0) + 5 * 3600000).toISOString();
      importLegacy({ jobs: [{ id: "j1", payload: { company: "Acme", role: "Tech" }, updated_at: ahead }] }, t.ctx);
      assert.equal(t.store.getJobRow("j1").updated_at, ahead);
    } finally { t.close(); }
  });

  test("a payload key named __proto__ is kept as plain data and changes no object's prototype", () => {
    const t = setup();
    try {
      const file = JSON.parse('[{"id":"p1","company":"Acme","role":"Tech","__proto__":{"polluted":true}}]');
      importLegacy(file, t.ctx);
      assert.equal({}.polluted, undefined);
      assert.equal(Object.prototype.polluted, undefined);
      const [job] = t.store.listJobs();
      assert.equal(job.polluted, undefined, "the job's prototype was not replaced");
      assert.ok(Object.hasOwn(t.store.getJobRow("p1").payload, "__proto__"));
    } finally { t.close(); }
  });

  test("job payloads that are not objects are refused, whatever form they take", () => {
    const t = setup();
    try {
      for (const payload of [null, 7, true, [1, 2], "\"text\"", "null"]) {
        expectRefused(() => importLegacy({ jobs: [{ id: "a", payload, updated_at: T0 }] }, t.ctx));
      }
      assert.equal(t.store.listJobRows().length, 0);
    } finally { t.close(); }
  });

  test("a preset with no id gets one, and the same one on every import", () => {
    const t = setup();
    try {
      const file = () => ({ jobs: [], presets: [{ name: "Calm", weights: { wlb: 10 } }] });
      importLegacy(file(), t.ctx);
      const [first] = t.store.getSetting("weight_presets").presets;
      assert.match(first.id, /^pr-[0-9a-z]+$/);
      const before = t.snapshot();
      t.clock.ms += 60000;
      assert.equal(importLegacy(file(), t.ctx).settings, 0);
      assert.equal(t.snapshot(), before);
    } finally { t.close(); }
  });
});

describe("importLegacy: files it refuses", () => {
  test("anything that is not one of the three shapes is refused with a sentence", () => {
    const t = setup();
    try {
      for (const bad of [null, undefined, 42, "a string", true, {}, { weights: { rolefit: 9 } }, { jobs: "many" }, { jobs: null },
        { jobs: [], settings: { profile: {} } }]) {
        expectRefused(() => importLegacy(bad, t.ctx));
      }
      assert.equal(t.store.listJobRows().length, 0);
      assert.equal(t.store.listSettingRows().length, 0);
    } finally { t.close(); }
  });

  test("a list holding something that is not a job is refused, and says which item", () => {
    const t = setup();
    try {
      expectRefused(() => importLegacy([flat("a"), "not a job"], t.ctx), /2/);
      expectRefused(() => importLegacy([flat("a"), flat("b"), { colour: "blue" }], t.ctx), /3/);
      expectRefused(() => importLegacy({ jobs: [null] }, t.ctx), /1/);
    } finally { t.close(); }
  });

  test("one bad entry means nothing from the file is saved", () => {
    const t = setup();
    try {
      // A good job, good settings, and a last row with no id.
      expectRefused(() => importLegacy({
        jobs: [rowDump().jobs[0], { payload: { company: "No id" }, updated_at: "2026-11-01T00:00:00Z" }],
        settings: rowDump().settings
      }, t.ctx));
      // A stamp that is not a time.
      expectRefused(() => importLegacy([flat("a"), flat("b", { updated_at: "last Tuesday" })], t.ctx));
      // A setting row with no key, after jobs that were fine.
      expectRefused(() => importLegacy({ jobs: rowDump().jobs, settings: [{ payload: { a: 1 } }] }, t.ctx));
      // Weights that are not a set of weights.
      expectRefused(() => importLegacy({ jobs: [flat("a")], weights: "heavy" }, t.ctx));

      assert.equal(t.store.listJobRows().length, 0, "no job from any of those files");
      assert.equal(t.store.listSettingRows().length, 0, "and no setting");
      assert.deepEqual(t.events, []);
    } finally { t.close(); }
  });

  test("it needs a store to write to", () => {
    assert.throws(() => importLegacy([], {}), TypeError);
    assert.throws(() => importLegacy([]), TypeError);
  });
});
