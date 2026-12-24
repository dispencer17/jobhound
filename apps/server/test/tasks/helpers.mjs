// Shared setup for the task engine tests: a real store on an in-memory
// database, a real documents store and task folder in a temp directory, and a
// clock the test moves by hand. No network, no model.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openDb, closeDb } from "../../src/core/db.mjs";
import { createStore } from "../../src/core/store.mjs";
import { createDocuments } from "../../src/core/documents.mjs";
import { resolvePaths, ensurePaths } from "../../src/core/paths.mjs";
import { createEngine } from "../../src/tasks/engine.mjs";

export const T0 = "2026-12-08T10:00:00.000Z";

export function setup({ limits, start = T0, documents: givenDocuments } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jh-"));
  const paths = ensurePaths(resolvePaths(root));
  const db = openDb(":memory:");
  const clock = { ms: Date.parse(start) };
  const now = () => new Date(clock.ms);
  const logged = [];
  const log = line => logged.push(String(line));
  const store = createStore(db, { now, log });
  const documents = givenDocuments || createDocuments(paths.documents, { now });
  const engines = [];

  // A second call models a restart: a new engine over the same database and
  // the same folders, with nothing carried over in memory.
  const makeEngine = (extra = {}) => {
    const engine = createEngine({ store, documents, paths, now, log, limits, ...extra });
    engines.push(engine);
    return engine;
  };
  const engine = makeEngine();
  const events = [];
  engine.on("task", summary => events.push(summary));

  return {
    root, paths, db, store, documents, clock, now, logged, engine, events, makeEngine,
    rows: () => store.loadTasks(),
    row: id => store.loadTasks().find(r => r.id === id) || null,
    // Flush first so no timer writes to a closed database, and close the
    // database before deleting: Windows refuses to delete an open file.
    close() {
      for (const e of engines) e.flush();
      closeDb(db);
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

/** Let promise callbacks and the engine's `.finally()` chain run. Does not depend on setTimeout, so it works under mocked timers. */
export async function settle(turns = 6) {
  for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve));
}

/** Wait (in event-loop turns, not wall time) until `check()` is truthy. */
export async function until(check, what = "condition") {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/**
 * A pipeline that stays "running" until the test lets it go.
 * → { fn, calls: [{ task, ctx }], release(result, i?), fail(err, i?) }
 */
export function blocker() {
  const calls = [];
  const fn = (task, ctx) => {
    const gate = Promise.withResolvers();
    calls.push({ task, ctx, gate });
    return gate.promise;
  };
  const pick = i => calls[i === undefined ? calls.findIndex(c => !c.settled) : i];
  return {
    fn, calls,
    release(result = {}, i) { const c = pick(i); c.settled = true; c.gate.resolve(result); },
    fail(err, i) { const c = pick(i); c.settled = true; c.gate.reject(err); }
  };
}
