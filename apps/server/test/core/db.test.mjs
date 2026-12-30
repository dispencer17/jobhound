import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { openDb, closeDb, migrate, MIGRATIONS } from "../../src/core/db.mjs";

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "jh-"));
const pragma = (db, name) => Object.values(db.prepare(`PRAGMA ${name}`).get())[0];
const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all()
  .map(c => ({ name: c.name, type: c.type, notnull: c.notnull, pk: c.pk, dflt: c.dflt_value }));

describe("openDb", () => {
  test("an in-memory database gets the whole schema", () => {
    const db = openDb(":memory:");
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(r => r.name);
      assert.deepEqual(tables, ["companies", "devices", "jobs", "meta", "metros", "settings", "tasks", "usage_calls", "usage_stretches", "usage_tasks"]);
      assert.equal(pragma(db, "user_version"), MIGRATIONS.length);
      assert.equal(MIGRATIONS.length, 2);
    } finally {
      closeDb(db);
    }
  });

  test("a database from before usage was recorded is upgraded with its rows", () => {
    const dir = tempDir(), file = path.join(dir, "old.db");
    try {
      const old = openDb(":memory:");
      const { constructor: Database } = old;
      closeDb(old);
      const v1 = new Database(file);
      migrate(v1, MIGRATIONS.slice(0, 1));
      v1.prepare("INSERT INTO meta (key, value) VALUES ('a', 'b')").run();
      v1.close();
      const db = openDb(file);
      assert.equal(pragma(db, "user_version"), 2);
      assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'a'").get().value, "b");
      assert.equal(db.prepare("SELECT count(*) AS n FROM usage_calls").get().n, 0);
      closeDb(db);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test("the columns are exactly these", () => {
    const db = openDb(":memory:");
    try {
      const text = (name, extra = {}) => ({ name, type: "TEXT", notnull: 1, pk: 0, dflt: null, ...extra });
      assert.deepEqual(columns(db, "jobs"), [
        text("id", { pk: 1, notnull: 0 }), text("payload"), text("updated_at"),
        { name: "deleted", type: "INTEGER", notnull: 1, pk: 0, dflt: "0" }
      ]);
      assert.deepEqual(columns(db, "settings"), [text("key", { pk: 1, notnull: 0 }), text("payload"), text("updated_at")]);
      assert.deepEqual(columns(db, "tasks"), [
        text("id", { pk: 1, notnull: 0 }), text("kind"), text("state"), text("job_id", { notnull: 0 }),
        text("json"), text("created_at"), text("updated_at")
      ]);
      assert.deepEqual(columns(db, "metros"), [text("key", { pk: 1, notnull: 0 }), text("payload"), text("researched_at")]);
      assert.deepEqual(columns(db, "companies"), [text("key", { pk: 1, notnull: 0 }), text("payload"), text("researched_at")]);
      assert.deepEqual(columns(db, "devices"), [
        text("id", { pk: 1, notnull: 0 }), text("name"), text("token_hash"), text("created_at"),
        text("last_seen_at", { notnull: 0 }),
        { name: "revoked", type: "INTEGER", notnull: 1, pk: 0, dflt: "0" }
      ]);
      assert.deepEqual(columns(db, "meta"), [text("key", { pk: 1, notnull: 0 }), text("value")]);
    } finally {
      closeDb(db);
    }
  });

  test("a device token hash must be unique", () => {
    const db = openDb(":memory:");
    try {
      const add = db.prepare("INSERT INTO devices (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)");
      add.run("a", "Phone", "hash-1", "2026-01-01T00:00:00.000Z");
      assert.throws(() => add.run("b", "Tablet", "hash-1", "2026-01-01T00:00:00.000Z"), /UNIQUE/i);
    } finally {
      closeDb(db);
    }
  });

  test("foreign keys and the busy timeout are switched on", () => {
    const db = openDb(":memory:");
    try {
      assert.equal(pragma(db, "foreign_keys"), 1);
      assert.equal(pragma(db, "busy_timeout"), 5000);
    } finally {
      closeDb(db);
    }
  });

  test("a file database runs in WAL mode, creates its folder, and keeps data across reopen", () => {
    const dir = tempDir();
    let db;
    try {
      const file = path.join(dir, "nested", "folder", "job-hound.db");
      db = openDb(file);
      assert.equal(pragma(db, "journal_mode"), "wal");
      db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("install_id", "abc");
      closeDb(db);

      db = openDb(file);
      assert.equal(pragma(db, "user_version"), MIGRATIONS.length);
      assert.equal(db.prepare("SELECT value FROM meta WHERE key = ?").get("install_id").value, "abc");
    } finally {
      closeDb(db);
      // Windows refuses to delete an open database: this rmSync is the proof it was closed.
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(fs.existsSync(dir), false);
  });

  test("closeDb is safe to call twice, on nothing, and db.close() works too", () => {
    const db = openDb(":memory:");
    closeDb(db);
    closeDb(db);
    closeDb(null);
    closeDb(undefined);
    const other = openDb(":memory:");
    other.close();
    assert.equal(other.isOpen, false);
  });

  test("a missing or empty file name is refused", () => {
    assert.throws(() => openDb(""), /database file/i);
    assert.throws(() => openDb(undefined), /database file/i);
  });

  test("a file that is not a database fails with a plain sentence and is left closed and untouched", () => {
    const dir = tempDir();
    try {
      const file = path.join(dir, "job-hound.db");
      fs.writeFileSync(file, "this is definitely not a sqlite database, just some text ".repeat(40));
      assert.throws(() => openDb(file), /not a (valid )?(Job Hound )?database|could not open/i);
      assert.match(fs.readFileSync(file, "utf8"), /^this is definitely not/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(fs.existsSync(dir), false);
  });
});

describe("migrations", () => {
  test("only the migrations that have not run yet are applied", () => {
    const db = openDb(":memory:", { migrations: ["CREATE TABLE a (x TEXT);"] });
    try {
      assert.equal(pragma(db, "user_version"), 1);
      db.prepare("INSERT INTO a (x) VALUES ('kept')").run();
      // If migration 1 ran a second time this would throw "table a already exists".
      migrate(db, ["CREATE TABLE a (x TEXT);", "CREATE TABLE b (y TEXT); CREATE TABLE c (z TEXT);"]);
      assert.equal(pragma(db, "user_version"), 2);
      assert.equal(db.prepare("SELECT x FROM a").get().x, "kept");
      db.prepare("INSERT INTO c (z) VALUES ('ok')").run();
      migrate(db, ["CREATE TABLE a (x TEXT);", "CREATE TABLE b (y TEXT); CREATE TABLE c (z TEXT);"]);
      assert.equal(pragma(db, "user_version"), 2);
    } finally {
      closeDb(db);
    }
  });

  test("a failing migration rolls back completely and leaves the version where it was", () => {
    const db = openDb(":memory:", { migrations: ["CREATE TABLE a (x TEXT);"] });
    try {
      assert.throws(
        () => migrate(db, ["CREATE TABLE a (x TEXT);", "CREATE TABLE half (y TEXT); THIS IS NOT SQL;"]),
        /migration 2/i
      );
      assert.equal(pragma(db, "user_version"), 1);
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
      assert.deepEqual(tables, ["a"]);
      assert.equal(db.isTransaction, false);
    } finally {
      closeDb(db);
    }
  });

  test("a database written by a newer version is refused rather than guessed at", () => {
    const dir = tempDir();
    try {
      const file = path.join(dir, "job-hound.db");
      const db = openDb(file);
      db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 5}`);
      closeDb(db);
      assert.throws(() => openDb(file), /newer version/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(fs.existsSync(dir), false);
  });
});

describe("the sqlite ExperimentalWarning", () => {
  // Needs a fresh process: the warning fires once, the first time node:sqlite
  // is loaded, and other tests in this process have already loaded it.
  test("is silenced, and no other warning is", () => {
    const dbModule = pathToFileURL(fileURLToPath(new URL("../../src/core/db.mjs", import.meta.url))).href;
    const script = `
      const { openDb, closeDb } = await import(process.argv[1]);
      const db = openDb(":memory:");
      closeDb(db);
      process.emitWarning("the other experiment", "ExperimentalWarning");
      process.emitWarning("a plain warning");
      await new Promise(r => setImmediate(r));
      console.log("done");
    `;
    // A clean environment for the child: these two could hide warnings on their own.
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    delete env.NODE_NO_WARNINGS;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script, dbModule], { encoding: "utf8", env });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /done/);
    assert.doesNotMatch(run.stderr, /SQLite/i);
    assert.match(run.stderr, /the other experiment/);
    assert.match(run.stderr, /a plain warning/);
  });
});
