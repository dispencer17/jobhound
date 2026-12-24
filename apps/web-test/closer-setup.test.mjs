// The setup row against the REAL server (apps/server, routes/setup.mjs):
//   · saved on the computer through Job Hound's own check, stored as Job Hound
//     normalised it, carried to another window by the live feed and never
//     written back by it; a refusal changes nothing
//   · a new install pushes no weights
//   · a paired phone reads the setup and its factors, and cannot change it
//   · an export's setup comes back through the same check when imported
// Each test starts its own server (createApp, a temp folder, port 0, a fake
// AI runtime) and drives the app's own modules over HTTP on 127.0.0.1
// (closer-helpers.mjs says how). Every place factor here is a neutral one.
// Run: node --test "apps/web-test/closer-*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";

import { startServer, openWindow, appWindow, closeWindows, appTimers, until, phone } from "./closer-helpers.mjs";

const GYM = {
  key: "gym", kind: "place", scope: "metro", label: "Climbing gym", tip: "",
  look_for: "the nearest indoor climbing gym", site: "", reach: "near", bands: null, also: null
};

test("a setup saved on the computer is checked by Job Hound, reaches another window, and a refusal changes nothing", async t => {
  const s = await startServer();
  t.after(() => s.cleanup().finally(closeWindows));
  const A = await appWindow("suA");
  const B = await appWindow("suB");
  t.after(() => { A.sync.stopSync(); B.sync.stopSync(); });
  const setupA = await A.win.load("setup-store.js");
  const setupB = await B.win.load("setup-store.js");
  const heardB = [];
  (await B.win.load("util.js")).on("setup", e => heardB.push(e.detail));

  assert.equal((await s.get("/api/settings/weights")).json.row, null, "a new install pushes no weights");
  assert.equal(setupA.hasSetupRow(), false);

  const saved = await setupA.saveSetup({ off: ["airport"], housing: { bedrooms: 2, tenure: "rent" }, custom: [{ ...GYM, label: "  Climbing gym " }] });
  assert.equal(saved.custom[0].label, "Climbing gym", "kept as Job Hound stored it");
  const row = (await s.get("/api/settings/setup")).json.row;
  assert.deepEqual(row.payload, setupA.setupRow().payload);
  assert.equal(row.updated_at, setupA.setupRow().updated_at);
  assert.ok(setupA.activeFactors().some(f => f.key === "gym"));
  assert.ok(!setupA.activeFactors().some(f => f.key === "airport"));

  await until(() => setupB.activeFactors().some(f => f.key === "gym"), "the setup to reach the other window");
  assert.deepEqual(setupB.getSetup().housing, { bedrooms: 2, tenure: "rent" });
  assert.ok(heardB.some(d => d.custom.some(c => c.key === "gym")), "the other window heard 'setup'");
  await B.sync.flush();
  assert.ok(!B.win.requests.some(r => r.method === "PUT" && r.path === "/api/settings/setup"), "the other window never writes it back");

  const before = JSON.stringify(setupA.getSetup());
  await assert.rejects(setupA.saveSetup({ custom: [{ ...GYM, label: "" }] }),
    e => e.status === 400 && /1 to 40 characters/.test(e.message) && !/\n/.test(e.message));
  assert.equal(JSON.stringify(setupA.getSetup()), before, "a refused setup changes nothing here");
  assert.deepEqual((await s.get("/api/settings/setup")).json.row, row, "…or on Job Hound");
});

test("a paired phone reads the setup and its factors, and cannot change it", async t => {
  const s = await startServer();
  t.after(() => s.cleanup().finally(closeWindows));
  const C = await appWindow("suC");
  t.after(() => C.sync.stopSync());
  const setupC = await C.win.load("setup-store.js");
  await setupC.saveSetup({ off: ["schools"], custom: [GYM] });

  const start = await C.win.call("POST", "/api/pair/start", {});
  assert.equal(start.status, 200, JSON.stringify(start.json));
  const P = openWindow("suP", { as: phone() });
  const claimed = await P.call("POST", "/api/pair/claim", { code: start.json.code, name: "Test phone" });
  assert.equal(claimed.status, 200, JSON.stringify(claimed.json));
  const chipP = P.document.add("syncchip");
  const stP = await P.load("state.js");
  stP.loadState();
  const syncP = await P.load("sync.js");
  const setupP = await P.load("setup-store.js");
  t.after(() => syncP.stopSync());
  await syncP.initSync();
  await until(() => chipP.dataset.kind === "synced", "the phone to connect");
  await until(() => setupP.hasSetupRow(), "the phone to take the setup");
  assert.ok(setupP.activeFactors().some(f => f.key === "gym"));
  assert.ok(!setupP.activeFactors().some(f => f.key === "schools"));

  const before = JSON.stringify(setupP.getSetup());
  await assert.rejects(setupP.saveSetup({}), e => e.status === 403 && /computer/.test(e.message));
  assert.equal(JSON.stringify(setupP.getSetup()), before);
  assert.ok((await s.get("/api/settings/setup")).json.row.payload.custom.some(c => c.key === "gym"), "Job Hound kept the computer's setup");
  appTimers.clear();
});

test("an export carries the setup, and importing it sends it back through Job Hound's check", async t => {
  const s = await startServer();
  t.after(() => s.cleanup().finally(closeWindows));
  const A = await appWindow("suE");
  t.after(() => A.sync.stopSync());
  const setupA = await A.win.load("setup-store.js");
  await setupA.saveSetup({ off: ["pace"], custom: [GYM], glossary: [{ term: "QZX", means: "A made-up term." }] });
  const file = JSON.parse(A.st.exportBlob());
  assert.deepEqual(file.setup, (await s.get("/api/settings/setup")).json.row.payload);

  // As if into a fresh Job Hound: another setup is in place, then the file's comes back.
  await setupA.saveSetup({});
  assert.ok(!setupA.activeFactors().some(f => f.key === "gym"));
  await setupA.saveSetup(file.setup);
  assert.ok(setupA.activeFactors().some(f => f.key === "gym"));
  assert.ok(!setupA.activeFactors().some(f => f.key === "pace"));
  assert.deepEqual(setupA.glossaryTerms(), [{ term: "QZX", means: "A made-up term." }]);
  const last = A.win.requests.filter(r => r.method === "PUT" && r.path === "/api/settings/setup").at(-1);
  assert.deepEqual(last.body, { payload: file.setup }, "sent as it is, for Job Hound to check");
});
