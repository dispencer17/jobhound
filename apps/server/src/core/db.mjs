// The local database: one SQLite file, opened with Node's built-in driver.
//
// There is one user and one machine, so
// there is no user_id column anywhere and no row-level security: the security
// boundary is the HTTP layer (http/auth.mjs), not the tables.
//
// MIGRATIONS
// An ordered list of SQL scripts. `PRAGMA user_version` holds how many have
// run. To change the schema, APPEND a script — never edit one that has
// shipped, because databases out in the world have already run it.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

export const MIGRATIONS = [
  // v1 — jobs and settings keep Supabase's row shape on purpose (payload as
  // JSON text, updated_at as the last-write-wins key, deleted as a tombstone)
  // so the app's sync code carries over almost unchanged.
  `
  CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    state TEXT NOT NULL,
    job_id TEXT,
    json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  -- Gate G location data, researched once per metro.
  CREATE TABLE metros (
    key TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    researched_at TEXT NOT NULL
  );
  -- Culture factors, researched once per employer.
  CREATE TABLE companies (
    key TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    researched_at TEXT NOT NULL
  );
  -- Paired phones. Only a hash of the session token is kept.
  CREATE TABLE devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    last_seen_at TEXT,
    revoked INTEGER NOT NULL DEFAULT 0
  );
  -- Cookie secret, install id.
  CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  // v2 — what the AI calls used (core/usage-store.mjs). A row per call and
  // model; the first of a call's rows has first = 1. input is NULL when the
  // provider reported no counts, cost_usd when it reported no cost.
  `
  CREATE TABLE usage_tasks (
    task_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    company TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT '',
    started_at TEXT NOT NULL,
    state TEXT NOT NULL
  );
  CREATE TABLE usage_calls (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    task_id TEXT NOT NULL,
    first INTEGER NOT NULL DEFAULT 1,
    step TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL,
    plan TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    input INTEGER,
    cached_input INTEGER,
    cache_write INTEGER,
    output INTEGER,
    cost_usd REAL,
    partial INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX usage_calls_at ON usage_calls (at);
  CREATE INDEX usage_calls_task ON usage_calls (task_id);
  CREATE TABLE usage_stretches (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    provider TEXT NOT NULL,
    plan TEXT NOT NULL,
    kind TEXT NOT NULL,
    rise REAL NOT NULL,
    cost_usd REAL NOT NULL
  );
  `
];

// node:sqlite prints "ExperimentalWarning: SQLite is an experimental feature"
// the first time it is loaded. Every start of the server would show it to a
// user who can do nothing about it, so that ONE warning is dropped. It is done
// by loading the module lazily with a filter around process.emitWarning for
// just that moment — never with --no-warnings or a blanket "warning" handler,
// which would also hide the warnings that matter (deprecations, leaks).
let sqlite = null;

function loadSqlite() {
  if (sqlite) return sqlite;
  const emitWarning = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    const type = typeof rest[0] === "string" ? rest[0] : rest[0]?.type || warning?.name;
    const message = typeof warning === "string" ? warning : warning?.message;
    if (type === "ExperimentalWarning" && /sqlite/i.test(String(message))) return;
    return emitWarning.call(this, warning, ...rest);
  };
  try {
    sqlite = createRequire(import.meta.url)("node:sqlite");
  } finally {
    process.emitWarning = emitWarning;
  }
  return sqlite;
}

const userVersion = db => db.prepare("PRAGMA user_version").get().user_version;

/**
 * Bring a database up to date. Each script runs in its own transaction
 * together with its version bump, so a script that fails half-way leaves
 * nothing behind and is retried whole on the next start.
 */
export function migrate(db, migrations = MIGRATIONS) {
  const found = userVersion(db);
  if (found > migrations.length) {
    // Opening it anyway would mean writing rows in a shape we don't know.
    throw new Error(`This data folder was written by a newer version of Job Hound (database version ${found}, ` +
      `this version understands ${migrations.length}). Update Job Hound to open it.`);
  }
  for (let i = found; i < migrations.length; i++) {
    // IMMEDIATE takes the write lock first; the re-check under the lock means
    // two processes starting at once cannot both run the same script.
    db.exec("BEGIN IMMEDIATE");
    try {
      if (userVersion(db) <= i) {
        db.exec(migrations[i]);
        db.exec(`PRAGMA user_version = ${i + 1}`);
      }
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch { /* the failed statement may already have ended it */ }
      throw new Error(`Database migration ${i + 1} failed: ${err.message}`, { cause: err });
    }
  }
  return db;
}

/**
 * Open (and create or upgrade) the database.
 * @param {string} file  a path, or ":memory:" for a throwaway database (tests)
 * @returns {import("node:sqlite").DatabaseSync}
 */
export function openDb(file, { migrations = MIGRATIONS } = {}) {
  if (typeof file !== "string" || !file.trim()) throw new TypeError("openDb needs a database file path (or \":memory:\").");
  const { DatabaseSync } = loadSqlite();
  const inMemory = file === ":memory:";
  if (!inMemory) fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });

  const db = new DatabaseSync(file);
  try {
    // First, so the WAL switch below waits for another process instead of failing.
    db.exec("PRAGMA busy_timeout = 5000");
    // WAL lets the HTTP layer read while a pipeline writes. An in-memory
    // database has no log file and simply stays in "memory" mode.
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    migrate(db, migrations);
  } catch (err) {
    // Never leave a handle open on failure: Windows would keep the file locked.
    closeDb(db);
    if (/not a database|file is encrypted/i.test(err.message)) {
      throw new Error("The data file is not a valid Job Hound database, so it was left untouched.", { cause: err });
    }
    throw err;
  }
  return db;
}

/** Close a database; fine to call twice or with nothing. */
export function closeDb(db) {
  if (db && db.isOpen) db.close();
}
