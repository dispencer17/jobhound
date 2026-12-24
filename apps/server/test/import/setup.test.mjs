// The setup row on the way in: a `setup` row in imported data is read with
// domain/setup.mjs readSetup before it is stored, and the import command's
// --setup <file> checks a setup file with checkSetup and writes it, marked
// finished, before the rest of the import. A bad file stops the import with a
// sentence and exit code 1, and touches nothing.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { importLegacy, setupFromFile, importSetup } from "../../src/import/legacy.mjs";
import { runCli } from "../../src/import/supabase.mjs";
import { checkSetup, readSetup } from "../../src/domain/setup.mjs";
import { openDb, closeDb } from "../../src/core/db.mjs";
import { createStore } from "../../src/core/store.mjs";
import { resolvePaths } from "../../src/core/paths.mjs";
import { setup, tempDir, fakeSupabase, SECRETS, UID, T0 } from "./helpers.mjs";

const gym = (extra = {}) => ({ key: "gym", kind: "place", label: "Climbing gym", look_for: "the nearest indoor climbing gym", reach: "near", ...extra });

// What a person saves from the app's Setup panel, or writes by hand.
const seed = () => ({
  v: 1, done: false, skipped: true, step: "employers",
  housing: { bedrooms: 2, tenure: "rent" },
  off: ["startup"],
  custom: [gym({ label: " Climbing gym " })],
  packs: [],
  glossary: [{ term: "PTO", means: "Paid time off." }]
});
const finished = () => ({ ...checkSetup(seed()).setup, done: true, skipped: false });

describe("importLegacy: a setup row in imported data", () => {
  test("is read leniently before it is stored: what is good is kept, the rest repaired or dropped", () => {
    const t = setup();
    try {
      const damaged = { ...seed(), housing: { bedrooms: 9, tenure: "lease" }, off: ["comp", "startup"], custom: [gym(), { key: "BAD", kind: "manual" }], packs: ["nope"], extra: 1 };
      const out = importLegacy({ settings: [{ key: "setup", payload: damaged, updated_at: "2026-11-01T00:00:00+00:00" }] }, t.ctx);
      assert.equal(out.settings, 1);
      const row = t.store.getSettingRow("setup");
      assert.deepEqual(row.payload, readSetup(damaged));
      assert.deepEqual(row.payload.housing, { bedrooms: 5, tenure: "both" });
      assert.deepEqual(row.payload.custom.map(f => f.key), ["gym"]);
      assert.equal(row.updated_at, "2026-11-01T00:00:00.000Z", "the row's own stamp is kept");
    } finally { t.close(); }
  });

  test("a payload that arrives as JSON text, as a database dump may print it, is read as the object it holds", () => {
    const t = setup();
    try {
      importLegacy({ settings: [{ key: "setup", payload: JSON.stringify(seed()), updated_at: "2026-11-01T00:00:00Z" }] }, t.ctx);
      assert.deepEqual(t.store.getSetting("setup"), readSetup(seed()));
    } finally { t.close(); }
  });

  test("importing it twice changes nothing, with or without a stamp", () => {
    const t = setup();
    try {
      const file = { settings: [{ key: "setup", payload: { ...seed(), custom: [gym({ label: " Climbing gym " })] } }] };
      importLegacy(file, t.ctx);
      const before = t.snapshot();
      t.events.length = 0;
      t.clock.ms += 86400000;
      const again = importLegacy(file, t.ctx);
      assert.deepEqual([again.settings, again.skipped], [0, 1]);
      assert.equal(t.snapshot(), before);
      assert.deepEqual(t.events, []);
    } finally { t.close(); }
  });

  test("an older setup row does not replace a newer one: last write wins as for every row", () => {
    const t = setup();
    try {
      t.store.putSettingRow({ key: "setup", payload: readSetup({ packs: [] , done: true }), updated_at: "2026-12-01T00:00:00.000Z" });
      const out = importLegacy({ settings: [{ key: "setup", payload: seed(), updated_at: "2026-11-01T00:00:00.000Z" }] }, t.ctx);
      assert.equal(out.skipped, 1);
      assert.equal(t.store.getSetting("setup").done, true);
    } finally { t.close(); }
  });

  test("the other rows are stored as sent, as before", () => {
    const t = setup();
    try {
      importLegacy({ settings: [{ key: "profile", payload: { anything: ["goes"] }, updated_at: "2026-11-01T00:00:00Z" }] }, t.ctx);
      assert.deepEqual(t.store.getSetting("profile"), { anything: ["goes"] });
    } finally { t.close(); }
  });
});

describe("setupFromFile and importSetup", () => {
  test("a good file is the checked setup, marked finished", () => {
    assert.deepEqual(setupFromFile(seed(), "seed.json"), finished());
  });

  test("a file that breaks a rule is refused with checkSetup's sentence, naming the file", () => {
    assert.throws(() => setupFromFile({ housing: { bedrooms: 0 } }, "seed.json"), err => {
      assert.equal(err.status, 400);
      assert.equal(err.message, `The setup file seed.json cannot be used: ${checkSetup({ housing: { bedrooms: 0 } }).error}`);
      return true;
    });
  });

  test("importSetup writes it, and writes nothing the second time", () => {
    const t = setup();
    try {
      assert.equal(importSetup(finished(), t.ctx), true);
      const row = t.store.getSettingRow("setup");
      assert.deepEqual(row, { key: "setup", payload: finished(), updated_at: T0 });
      t.clock.ms += 1000;
      assert.equal(importSetup(finished(), t.ctx), false);
      assert.deepEqual(t.store.getSettingRow("setup"), row);
    } finally { t.close(); }
  });

  test("the file wins over a stored setup that differs, whatever its stamp", () => {
    const t = setup();
    try {
      // A clock three hours fast saved it last: a real time, kept as it is.
      t.store.putSettingRow({ key: "setup", payload: readSetup({ step: "work" }), updated_at: "2026-12-08T13:00:00.000Z" });
      assert.equal(importSetup(finished(), t.ctx), true);
      assert.deepEqual(t.store.getSetting("setup"), finished());
    } finally { t.close(); }
  });
});

describe("the import command's --setup <file>", () => {
  const writeFile = (dir, name, body) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body, null, 2));
    return file;
  };
  const config = dir => writeFile(dir, "agent-config.json", { supabase_url: SECRETS.url, supabase_anon_key: SECRETS.anonKey, login_email: SECRETS.email, login_password: SECRETS.password });
  const project = extra => fakeSupabase({
    jobs: [{ user_id: UID, id: "ag-1", payload: { company: "Beta", role: "Process Engineer" }, updated_at: "2026-11-02T08:00:00+00:00", deleted: false }],
    settings: [{ user_id: UID, key: "profile", payload: { target_titles: ["Process Engineer"] }, updated_at: "2026-10-20T10:00:00+00:00" }],
    ...extra
  });
  function readBack(dataDir) {
    const db = openDb(resolvePaths(dataDir).db);
    try {
      const store = createStore(db);
      return { jobs: store.listJobRows(), setup: store.getSettingRow("setup"), profile: store.getSetting("profile") };
    } finally { closeDb(db); }
  }
  const run = async (argv, { env = {}, fetch = project().fetch } = {}) => {
    const lines = [];
    const code = await runCli(argv, { env, fetch, out: line => lines.push(String(line)) });
    return { code, text: lines.join("\n"), lines };
  };

  test("with the sign-in import: the setup is written first, marked finished, then the rest comes in", async () => {
    const tmp = tempDir();
    try {
      const file = writeFile(tmp.dir, "setup.json", seed());
      const dataDir = path.join(tmp.dir, "data");
      const r = await run(["--config", config(tmp.dir), "--data-dir", dataDir, "--no-documents", "--setup", file]);
      assert.equal(r.code, 0, r.text);
      const back = readBack(dataDir);
      assert.deepEqual(back.setup.payload, finished());
      assert.equal(back.jobs.length, 1);
      assert.deepEqual(back.profile, { target_titles: ["Process Engineer"] });
      const setupLine = r.lines.findIndex(l => /^Setup: /.test(l));
      const signedIn = r.lines.findIndex(l => /Signed in/.test(l));
      assert.ok(setupLine >= 0 && signedIn > setupLine, r.text);
      assert.match(r.lines[setupLine], /setup\.json/);
    } finally { tmp.remove(); }
  });

  test("a setup row from the old project does not undo the file", async () => {
    const tmp = tempDir();
    try {
      const file = writeFile(tmp.dir, "setup.json", seed());
      const dataDir = path.join(tmp.dir, "data");
      // Stamped well in the past: the CLI runs on this computer's real clock.
      const sb = project({ settings: [{ user_id: UID, key: "setup", payload: { housing: { bedrooms: 4 } }, updated_at: "2020-01-01T00:00:00+00:00" }] });
      const r = await run(["--config", config(tmp.dir), "--data-dir", dataDir, "--no-documents", "--setup", file], { fetch: sb.fetch });
      assert.equal(r.code, 0, r.text);
      assert.deepEqual(readBack(dataDir).setup.payload, finished());
    } finally { tmp.remove(); }
  });

  test("with --from-folder: the setup is written, and nothing is asked of the network", async () => {
    const tmp = tempDir();
    try {
      fs.mkdirSync(path.join(tmp.dir, "originals"));
      fs.writeFileSync(path.join(tmp.dir, "originals", "Resume.docx"), "resume");
      const file = writeFile(tmp.dir, "setup.json", seed());
      const dataDir = path.join(tmp.dir, "data");
      const sb = project();
      const r = await run(["--from-folder", path.join(tmp.dir, "originals"), "--data-dir", dataDir, "--setup", file], { fetch: sb.fetch });
      assert.equal(r.code, 0, r.text);
      assert.equal(sb.requests.length, 0);
      assert.deepEqual(readBack(dataDir).setup.payload, finished());
    } finally { tmp.remove(); }
  });

  test("run twice, the second run leaves the setup as it is", async () => {
    const tmp = tempDir();
    try {
      fs.mkdirSync(path.join(tmp.dir, "originals"));
      const file = writeFile(tmp.dir, "setup.json", seed());
      const dataDir = path.join(tmp.dir, "data");
      const argv = ["--from-folder", path.join(tmp.dir, "originals"), "--data-dir", dataDir, "--setup", file];
      assert.equal((await run(argv)).code, 0);
      const first = readBack(dataDir).setup;
      const again = await run(argv);
      assert.equal(again.code, 0, again.text);
      assert.match(again.text, /already in place/);
      assert.deepEqual(readBack(dataDir).setup, first);
    } finally { tmp.remove(); }
  });

  test("a file saved by Notepad (a byte-order mark in front) is read", async () => {
    const tmp = tempDir();
    try {
      fs.mkdirSync(path.join(tmp.dir, "originals"));
      const file = writeFile(tmp.dir, "setup.json", `\uFEFF${JSON.stringify(seed())}`);
      const dataDir = path.join(tmp.dir, "data");
      const r = await run(["--from-folder", path.join(tmp.dir, "originals"), "--data-dir", dataDir, "--setup", file]);
      assert.equal(r.code, 0, r.text);
      assert.deepEqual(readBack(dataDir).setup.payload, finished());
    } finally { tmp.remove(); }
  });

  test("under npm, a relative path is taken from the folder the command was typed in", async () => {
    const tmp = tempDir();
    try {
      fs.mkdirSync(path.join(tmp.dir, "originals"));
      writeFile(tmp.dir, "setup.json", seed());
      const env = { npm_lifecycle_event: "import:supabase", INIT_CWD: tmp.dir };
      const r = await run(["--from-folder", "originals", "--data-dir", "data", "--setup", "setup.json"], { env });
      assert.equal(r.code, 0, r.text);
      assert.deepEqual(readBack(path.join(tmp.dir, "data")).setup.payload, finished());
    } finally { tmp.remove(); }
  });

  test("a bad file stops the import with a sentence and exit code 1, touching nothing and asking the network nothing", async () => {
    const tmp = tempDir();
    try {
      const cases = [
        ["not JSON", writeFile(tmp.dir, "broken.json", "{ \"housing\": "), /The setup file .*broken\.json is not valid JSON/],
        ["breaks a rule", writeFile(tmp.dir, "rule.json", { ...seed(), housing: { bedrooms: 0 } }),
          new RegExp(`The setup file .*rule\\.json cannot be used: ${checkSetup({ housing: { bedrooms: 0 } }).error.replace(/[()]/g, "\\$&")}`)],
        ["not a setup", writeFile(tmp.dir, "list.json", [1, 2]), /cannot be used: That is not a setup/],
        ["missing", path.join(tmp.dir, "nowhere.json"), /The setup file .*nowhere\.json could not be read .*--setup/]
      ];
      for (const [what, file, pattern] of cases) {
        for (const mode of [["--config", config(tmp.dir)], ["--from-folder", tmp.dir]]) {
          const dataDir = path.join(tmp.dir, `data-${what.replace(/\W+/g, "-")}`);
          const sb = project();
          const r = await run([...mode, "--data-dir", dataDir, "--setup", file], { fetch: sb.fetch });
          assert.equal(r.code, 1, `${what}: ${r.text}`);
          assert.match(r.text, /^The import stopped: /m, what);
          assert.match(r.text, pattern, `${what}: ${r.text}`);
          assert.equal(r.lines.length, 1, `${what}: one line, nothing else done: ${r.text}`);
          assert.equal(sb.requests.length, 0, `${what}: the network was not asked`);
          assert.equal(fs.existsSync(dataDir), false, `${what}: the data folder was not touched`);
        }
      }
    } finally { tmp.remove(); }
  });

  test("--setup needs a file after it", async () => {
    const r = await run(["--from-folder", ".", "--setup"]);
    assert.equal(r.code, 2);
    assert.match(r.text, /--setup/);
  });

  test("the help text says what --setup does, for both ways of importing", async () => {
    const r = await run(["--help"]);
    assert.equal(r.code, 0);
    assert.match(r.text, /--setup <file>/);
    assert.match(r.text, /--from-folder/);
    const block = r.text.slice(r.text.indexOf("--setup <file>"));
    assert.match(block, /finished/);
    assert.match(block, /--from-folder/, "it says the flag works with --from-folder too");
  });
});
