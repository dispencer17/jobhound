// Run as its own process by hardening.test.mjs: does a busy engine let Node
// exit once it has been flushed?
//
// It leaves the worst case behind on purpose — a pipeline that never returns,
// one parked on a question, one that was still logging — then flushes, closes
// the database and simply stops. Nothing calls process.exit(): if a timer or
// a handle of the engine's were still holding the event loop, this process
// would hang and the test that started it would time out.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openDb, closeDb } from "../../../src/core/db.mjs";
import { createStore } from "../../../src/core/store.mjs";
import { createDocuments } from "../../../src/core/documents.mjs";
import { resolvePaths, ensurePaths } from "../../../src/core/paths.mjs";
import { createEngine } from "../../../src/tasks/engine.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "jh-"));
const paths = ensurePaths(resolvePaths(root));
const db = openDb(":memory:");
const store = createStore(db, { log: () => {} });
const engine = createEngine({ store, documents: createDocuments(paths.documents), paths, log: () => {} });
engine.on("task", () => {});

const turn = () => new Promise(resolve => setImmediate(resolve));

const stuck = engine.start("search", {}, () => new Promise(() => {}));
const asking = engine.start("tailor", {}, task => task.wait("questions", {}));
const chatty = engine.start("addrole", {}, async task => {
  for (let i = 0; i < 20; i++) { task.log(`line ${i}`); await turn(); }
  return new Promise(() => {});
});
const queued = engine.start("search", {}, async () => ({}));
const quick = engine.start("cleanup", {}, async task => { task.addFile({ name: "out.txt", kind: "notes", data: "x" }); return { ok: true }; });
for (let i = 0; i < 40; i++) await turn();

stuck.log("still going");
chatty.setPhase("scoring", "scoring");
queued.cancel();
engine.flush();

// What is still holding the event loop open, straight after the flush.
const holding = process.getActiveResourcesInfo().filter(kind => /timeout|immediate/i.test(kind));
const states = [stuck, asking, chatty, queued, quick].map(task => task.state);
const saved = store.loadTasks().length;

closeDb(db);
fs.rmSync(root, { recursive: true, force: true });
console.log(JSON.stringify({ flushed: true, holding, states, saved }));
