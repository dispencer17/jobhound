// The app's data layer against the REAL server: jobs, settings and documents.
//   · a job saved in one window lands on the server and reaches a second
//     window over the live feed; an older write loses; a delete carries
//   · weights, weight presets and the seven kv rows each make the round trip
//   · updateSetting never overwrites what the server wrote between its read
//     and its write (compare-and-swap), and gives up with a 409 when the row
//     keeps changing
//   · documents go up, are listed, come down and are deleted by path
// Each test starts its own server (apps/server createApp, a temp folder, port
// 0, a fake AI runtime) and drives the app's own modules over HTTP on
// 127.0.0.1 (closer-helpers.mjs says how). The app's timers are held: a save
// goes out when the test calls flush(), as the app's 800 ms timer would.
// Run: node --test "apps/web-test/closer-*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";

import { startServer, openWindow, appWindow, closeWindows, appTimers, until, sleep, MemStorage, lastRequest, request } from "./closer-helpers.mjs";

const jobRow = async (s, id) => (await s.get("/api/jobs")).json.rows.find(r => r.id === id);
const settingRow = async (s, key) => (await s.get(`/api/settings/${key}`)).json.row;

test("a job saved in one window reaches the server and the other window; an older write loses; a delete carries", async t => {
  const s = await startServer();
  t.after(() => s.cleanup().finally(closeWindows));
  const A = await appWindow("jobsA");
  const B = await appWindow("jobsB");
  t.after(() => { A.sync.stopSync(); B.sync.stopSync(); });

  // ---- saved ----
  const job = A.st.addJob({ company: "Acme Foods", role: "Process Engineer", link: "https://jobs.example.com/acme/1" });
  assert.ok(appTimers.count({ file: "sync.js", window: "jobsA" }) >= 1, "the save waits for the app's own short timer");
  await A.sync.flush();
  const stored = await jobRow(s, job.id);
  assert.ok(stored, "the job is on the server");
  assert.equal(stored.payload.company, "Acme Foods");
  assert.equal(stored.updated_at, job.updated_at, "stored under the stamp the app gave it");
  assert.deepEqual(A.st.getDirty().jobs, {}, "nothing left to push");
  assert.equal(A.chip.dataset.kind, "synced");
  assert.equal(A.chip.textContent, "Saved");

  await until(() => B.st.getJob(job.id), "the job to reach the second window");
  assert.equal(B.st.getJob(job.id).role, "Process Engineer");
  assert.deepEqual(B.st.getDirty().jobs, {}, "the other window does not push it back");

  // ---- an older write loses ----
  // The second window edits first but its save arrives last (its feed is held
  // meanwhile, as a slow phone's would be).
  B.win.pauseFeed();
  B.st.updateJob(job.id, { notes: "older edit" });
  await sleep(5);
  A.st.updateJob(job.id, { notes: "newer edit" });
  assert.ok(A.st.getJob(job.id).updated_at > B.st.getJob(job.id).updated_at);
  await A.sync.flush();
  await B.sync.flush();
  assert.equal((await jobRow(s, job.id)).payload.notes, "newer edit", "the server keeps the newer write");
  const skipped = B.win.requests.filter(r => r.method === "POST" && r.path === "/api/jobs").at(-1);
  assert.equal(skipped.body.rows[0].payload.notes, "older edit", "the older one was sent, and skipped");
  assert.deepEqual(B.st.getDirty().jobs, {}, "a skipped write is not retried forever");
  B.win.resumeFeed();
  await until(() => B.st.getJob(job.id).notes === "newer edit", "the newer edit to replace the older one where it was made");
  assert.equal(A.st.getJob(job.id).notes, "newer edit");

  // ---- a delete carries ----
  A.st.removeJob(job.id);
  await A.sync.flush();
  assert.equal((await jobRow(s, job.id)).deleted, true, "the server keeps a tombstone");
  await until(() => B.st.getJob(job.id)?.deleted === true, "the delete to reach the second window");
  assert.equal(B.st.liveJobs().some(j => j.id === job.id), false);

  // A window opened later takes the tombstone and does not bring the job back.
  const C = await appWindow("jobsC");
  t.after(() => C.sync.stopSync());
  assert.equal(C.st.getJob(job.id)?.deleted, true);
  assert.deepEqual(C.st.getDirty().jobs, {});
  assert.equal((await jobRow(s, job.id)).deleted, true);
});

// Two tabs on the same address share one browser storage, and with it one
// queue of rows waiting to be saved — but each tab saves its own copy of a row.
test("two tabs of one browser: an edit made in either reaches Job Hound, whichever tab saves first", async t => {
  const s = await startServer();
  t.after(() => s.cleanup().finally(closeWindows));
  const shared = new MemStorage();
  const A = await appWindow("tabA", { storage: shared });
  const B = await appWindow("tabB", { storage: shared });
  t.after(() => { A.sync.stopSync(); B.sync.stopSync(); });

  const job = A.st.addJob({ company: "Acme Foods", role: "Process Engineer", link: "https://jobs.example.com/acme/tabs" });
  await A.sync.flush();
  await until(() => B.st.getJob(job.id), "the job to reach the other tab");

  // ---- the other tab saves first, before it has heard of the edit ----
  // Tab B is hidden as the user switches to tab A, so B saves (its engagement
  // row, say) a moment later; A's edit lands in the shared queue meanwhile,
  // and B has not yet heard of A's copy.
  B.win.holdStorageEvents();
  A.st.updateJob(job.id, { notes: "typed in tab A" });
  A.st.setWeight("comp", 1);
  assert.equal(B.st.getJob(job.id).notes, "", "tab B still holds the older copy");
  await B.sync.flush();
  assert.notEqual((await jobRow(s, job.id)).payload.notes, "typed in tab A", "tab B's older copy is not what was asked to be saved…");
  assert.equal(A.st.getDirty().jobs[job.id], true, "…so the edit stays queued for the tab that has it");
  assert.equal(A.st.getDirty().weights, true);
  await A.sync.flush();
  assert.equal((await jobRow(s, job.id)).payload.notes, "typed in tab A", "the edit reached Job Hound");
  assert.equal((await settingRow(s, "weights")).payload.weights.comp, 1);
  assert.deepEqual(A.st.getDirty(), { jobs: {}, weights: false, presets: false });
  assert.equal(A.chip.textContent, "Saved");
  B.win.releaseStorageEvents();
  await until(() => B.st.getJob(job.id).notes === "typed in tab A" && B.st.state.weights.comp === 1, "tab B to take tab A's copy");

  // ---- the tab that made the edit closes before it saves ----
  // The other tab has its copy (the browser told it of the write), and saves it.
  A.st.updateJob(job.id, { notes: "typed in tab A, then the tab closed" });
  A.kv.setPrefs({ browser: "msedge" });
  A.sync.stopSync();
  await until(() => B.st.getJob(job.id).notes === "typed in tab A, then the tab closed" && B.kv.getPrefs().browser === "msedge",
    "tab B to hear of tab A's last edits");
  await B.sync.flush();
  assert.equal((await jobRow(s, job.id)).payload.notes, "typed in tab A, then the tab closed");
  assert.equal((await settingRow(s, "apply_prefs")).payload.browser, "msedge");
  assert.deepEqual(B.st.getDirty(), { jobs: {}, weights: false, presets: false });
  assert.equal(B.kv.kvHasDirty(), false);
  assert.equal(B.chip.textContent, "Saved");
});

test("two windows logging on one person at once both keep their entry; a delete then reaches both", async t => {
  const s = await startServer();
  t.after(() => s.cleanup().finally(closeWindows));
  const A = await appWindow("ppA");
  const B = await appWindow("ppB");
  t.after(() => { A.sync.stopSync(); B.sync.stopSync(); });
  const p = A.kv.putPerson(null, { name: "Dana Reyes", company: "Acme" });
  await A.sync.flush();
  await until(() => B.kv.getPerson(p.id), "the person to reach the second window");
  A.kv.logPerson(p.id, { dir: "out", text: "from A" });
  B.kv.logPerson(p.id, { dir: "in", text: "from B" });
  // Both save at once, each from its edit's own timer, which is then used up.
  assert.equal(appTimers.run({ file: "sync.js", window: "ppA" }) + appTimers.run({ file: "sync.js", window: "ppB" }), 2);
  await sleep(150);
  const both = w => w.kv.getPerson(p.id)?.log.map(e => e.text).sort().join() === "from A,from B";
  // The two saves may cross, so that the second replaces the first. Whichever
  // window sees its entry missing queues another save by itself.
  const puts = () => [A, B].flatMap(w => w.win.requests).filter(r => r.method === "PUT").length;
  for (let round = 0, was = -1; round < 10 && was !== puts(); round++) {
    was = puts();
    await sleep(80);
    await appTimers.run({ file: "sync.js" });
    await sleep(80);
  }
  assert.ok(both(A) && both(B), "both windows hold both entries");
  assert.equal((await settingRow(s, "people")).payload.items[p.id].log.length, 2, "and so does Job Hound");
  assert.ok(!A.kv.kvHasDirty() && !B.kv.kvHasDirty(), "nothing is left waiting to be saved");
  B.kv.removePerson(p.id);
  await B.sync.flush();
  await until(() => !A.kv.getPerson(p.id), "the delete to reach the first window");
  assert.deepEqual(Object.keys((await settingRow(s, "people")).payload.items[p.id]).sort(), ["deleted", "id", "updatedAt"]);
});

test("weights, weight presets and the seven kv rows each make the round trip", async t => {
  const s = await startServer();
  t.after(() => s.cleanup().finally(closeWindows));
  const A = await appWindow("setA");
  const B = await appWindow("setB");
  t.after(() => { A.sync.stopSync(); B.sync.stopSync(); });

  assert.deepEqual([...A.kv.KV_KEYS].sort(), ["applicant", "applications", "apply_prefs", "engagement", "lookups", "people", "signals", "skill_facts", "suggestions"]);

  A.st.setWeights({ comp: 3, schools: 10 });
  A.st.savePreset("Family first");
  A.kv.putApplication("job-1", { intent: "tailor", stage: "tailored" });
  A.kv.kvUpdate("engagement", v => ({ since: "2026-12-01", devices: { ...v.devices, [A.kv.DEVICE_ID]: { "job-1": { opens: 2, last: "2026-12-10" } } } }));
  A.kv.putLookup("job-2", { url: "https://jobs.example.com/acme/2", state: "queued" });
  A.kv.addFacts([{ topic: "Python", answer: "yes", detail: "daily, five years" }]);
  const dana = A.kv.putPerson(null, { name: "Dana Reyes", company: "Acme" });
  A.kv.setPrefs({ browser: "msedge", lowFitThreshold: 4 });
  A.kv.setApplicant({ name: "A. Tester", email: "tester@example.com" });
  await A.sync.flush();
  assert.equal(A.kv.kvHasDirty(), false);
  assert.deepEqual(A.st.getDirty(), { jobs: {}, weights: false, presets: false });

  // ---- on the server ----
  const rows = new Map((await s.get("/api/settings")).json.rows.map(r => [r.key, r]));
  assert.equal(rows.get("weights").payload.weights.comp, 3);
  assert.equal(rows.get("weights").payload.weights.schools, 10);
  assert.deepEqual(rows.get("weight_presets").payload.presets.map(p => p.name), ["Family first"]);
  assert.equal(rows.get("applications").payload.items["job-1"].stage, "tailored");
  assert.equal(rows.get("engagement").payload.devices[A.kv.DEVICE_ID]["job-1"].opens, 2);
  assert.equal(rows.get("lookups").payload.items["job-2"].url, "https://jobs.example.com/acme/2");
  assert.deepEqual(Object.values(rows.get("skill_facts").payload.items).map(f => f.topic), ["Python"]);
  assert.equal(rows.get("apply_prefs").payload.browser, "msedge");
  assert.equal(rows.get("applicant").payload.email, "tester@example.com");

  // ---- in the other window ----
  await until(() => B.st.state.weights.comp === 3
    && B.st.listPresets().some(p => p.name === "Family first")
    && B.kv.getApplication("job-1")?.stage === "tailored"
    && B.kv.kvGet("engagement").devices?.[A.kv.DEVICE_ID]?.["job-1"]?.opens === 2
    && B.kv.getLookup("job-2")?.state === "queued"
    && B.kv.allFacts().some(f => f.topic === "Python")
    && B.kv.getPerson(dana.id)?.name === "Dana Reyes"
    && B.kv.getPrefs().browser === "msedge"
    && B.kv.getApplicant().name === "A. Tester", "every row to reach the second window");
  assert.equal(B.kv.kvHasDirty(), false, "what arrived is not pushed back");
  assert.deepEqual(B.st.getDirty(), { jobs: {}, weights: false, presets: false });

  // ---- and back ----
  B.st.setWeights({ comp: 6 });
  B.kv.setPrefs({ browser: "chrome" });
  B.kv.kvUpdate("engagement", v => ({ ...v, devices: { ...v.devices, [B.kv.DEVICE_ID]: { "job-1": { opens: 1 } } } }));
  await B.sync.flush();
  await until(() => A.st.state.weights.comp === 6 && A.kv.getPrefs().browser === "chrome"
    && A.kv.kvGet("engagement").devices?.[B.kv.DEVICE_ID]?.["job-1"]?.opens === 1, "the second window's changes to come back");
  const engagement = (await settingRow(s, "engagement")).payload;
  assert.equal(engagement.devices[A.kv.DEVICE_ID]["job-1"].opens, 2, "each device's counters are kept side by side");
  assert.equal(engagement.devices[B.kv.DEVICE_ID]["job-1"].opens, 1);
});

test("a change made here after another device saved with its clock ahead still wins: weights, presets, preferences, applicant", async t => {
  const s = await startServer();
  t.after(() => s.cleanup().finally(closeWindows));
  const A = await appWindow("skewA");
  t.after(() => A.sync.stopSync());

  // Another device, its clock a minute ahead of this one, saved each row.
  const ahead = new Date(Date.now() + 60000).toISOString();
  const theirs = {
    weights: { weights: { ...A.st.state.weights, comp: 7 } },
    weight_presets: { presets: [{ id: "p-theirs", name: "Theirs", weights: { ...A.st.state.weights }, createdAt: ahead }] },
    apply_prefs: { ...A.kv.getPrefs(), browser: "chrome" },
    applicant: { name: "From the other device" }
  };
  for (const [key, payload] of Object.entries(theirs)) {
    const res = await s.put(`/api/settings/${key}`, { payload, updated_at: ahead });
    assert.equal(res.status, 200, key);
    assert.equal(res.json.row.updated_at, ahead, key);
  }
  await until(() => A.st.state.weights.comp === 7 && A.st.listPresets().some(p => p.name === "Theirs")
    && A.kv.getApplicant().name === "From the other device", "the other device's rows to reach this window");

  // A minute later in real time (but before on the other device's clock), this window changes each one.
  A.st.setWeight("comp", 2);
  A.st.savePreset("Mine");
  A.kv.setPrefs({ browser: "msedge" });
  A.kv.setApplicant({ name: "Edited here" });
  await A.sync.flush();

  const rows = new Map((await s.get("/api/settings")).json.rows.map(r => [r.key, r]));
  assert.equal(rows.get("weights").payload.weights.comp, 2, "the later change is kept, not skipped as older");
  assert.deepEqual(rows.get("weight_presets").payload.presets.map(p => p.name).sort(), ["Mine", "Theirs"]);
  assert.equal(rows.get("apply_prefs").payload.browser, "msedge");
  assert.equal(rows.get("applicant").payload.name, "Edited here");
  for (const key of Object.keys(theirs)) assert.ok(rows.get(key).updated_at > ahead, `${key} is stamped after the row it replaced`);
  // …and this window still shows what the user chose: nothing snapped back.
  assert.equal(A.st.state.weights.comp, 2);
  assert.equal(A.kv.getPrefs().browser, "msedge");
  assert.equal(A.kv.getApplicant().name, "Edited here");
  assert.deepEqual(A.st.getDirty(), { jobs: {}, weights: false, presets: false });
  assert.equal(A.kv.kvHasDirty(), false);
  assert.equal(A.chip.textContent, "Saved");
});

test("updateSetting does not overwrite what the server wrote between its read and its write", async t => {
  const s = await startServer();
  t.after(() => s.cleanup().finally(closeWindows));
  const A = openWindow("casA");
  const api = await A.load("api.js");

  await api.putSetting("agent", { enabled: false, cadence: "weekly" });
  const seen = [];
  const saved = await api.updateSetting("agent", async cur => {
    seen.push(structuredClone(cur));
    // The server writes the row (as the search stamps its last run) after the
    // app read it and before the app's save arrives.
    if (seen.length === 1) s.ctx.store.updateSetting("agent", p => ({ ...p, last_run: { at: "2026-12-10T08:00:00.000Z", found: 3 } }));
    return { ...cur, cadence: "daily" };
  });
  assert.equal(seen.length, 2, "the first save was refused, and the change ran again on the server's row");
  assert.equal(seen[0].last_run, undefined);
  assert.equal(seen[1].last_run.found, 3);
  assert.deepEqual(saved, { enabled: false, cadence: "daily", last_run: { at: "2026-12-10T08:00:00.000Z", found: 3 } });
  const row = await settingRow(s, "agent");
  assert.deepEqual(row.payload, saved, "both writes are kept");

  // What went over the wire: a read, a save stamped 1 ms after the row read
  // (refused), then a save stamped 1 ms after the server's row (kept).
  const puts = A.requests.filter(r => r.method === "PUT" && r.path === "/api/settings/agent");
  assert.equal(puts.length, 3, "the first plain save, then the refused and the kept compare-and-swap saves");
  assert.equal(puts[0].body.updated_at, undefined, "putSetting sends no stamp: it always lands");
  assert.ok(puts[1].body.updated_at && puts[2].body.updated_at > puts[1].body.updated_at);

  // A row that keeps changing: after UPDATE_RETRIES more tries it gives up
  // with a 409, and nothing of the change is saved.
  let calls = 0;
  await assert.rejects(api.updateSetting("agent", cur => {
    calls++;
    s.ctx.store.updateSetting("agent", p => ({ ...p, bumps: (p.bumps || 0) + 1 }));
    return { ...cur, cadence: "never" };
  }), e => e.status === 409 && /several times/.test(e.message));
  assert.equal(calls, api.UPDATE_RETRIES + 1);
  const after = await settingRow(s, "agent");
  assert.equal(after.payload.cadence, "daily", "the refused change left no trace");
  assert.equal(after.payload.bumps, calls, "every one of the server's writes is kept");
});

test("documents go up, are listed, come down and are deleted by path", async t => {
  const s = await startServer();
  t.after(() => s.cleanup().finally(closeWindows));
  const A = openWindow("docsA");
  const api = await A.load("api.js");
  const apply = await A.load("apply.js");

  const bytes = new Uint8Array([0x50, 0x4b, 3, 4, 0, 1, 2, 250, 251]);
  await api.putDocument("Resume.docx", new Blob([bytes]));
  const nested = "tailored/2026-12-09 Acme Foods/Resume – Acme Foods.docx";
  const put = await api.putDocument(nested, new Blob(["tailored copy"]));
  assert.equal(put.path, nested, "the server names the path it stored");

  // ---- listed ----
  const top = await api.listDocuments("");
  assert.deepEqual(top.map(f => [f.name, f.isDir]).sort(), [["Resume.docx", false], ["tailored", true]]);
  const files = await api.listDocumentFiles("");
  assert.deepEqual(files.map(f => ({ name: f.name, path: f.path, size: f.size })), [{ name: "Resume.docx", path: "Resume.docx", size: bytes.length }]);
  const inFolder = await api.listDocumentFiles("tailored/2026-12-09 Acme Foods");
  assert.deepEqual(inFolder.map(f => ({ name: f.name, path: f.path })), [{ name: "Resume – Acme Foods.docx", path: nested }]);

  // The app picks the resume from that list, and names it to a task by { path, name }.
  const src = await apply.sourceFiles();
  assert.equal(src.resume, "Resume.docx");
  const ref = { path: api.docPath(src.files.find(f => f.name === src.resume).path), name: src.resume };
  assert.deepEqual(ref, { path: "Resume.docx", name: "Resume.docx" });

  // ---- downloaded ----
  const blob = await api.getDocument(ref.path);
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), bytes, "the same bytes come back");
  // A record saved before the move names the path after an account id; it still finds the file.
  const old = `0b5b8a5e-1234-4abc-9def-0123456789ab/${nested}`;
  assert.equal(await (await api.getDocument(old)).text(), "tailored copy");
  // A download is the same fetch (each piece of the path encoded, the page
  // token sent); the app saves the Blob itself. No address is left for the
  // browser to load on its own: it would go without the token.
  assert.equal(api.documentUrl, undefined);
  assert.equal(apply.docUrl, undefined);
  assert.equal(await (await apply.docBlob(nested)).text(), "tailored copy");
  assert.equal(lastRequest(A, "GET", /^\/api\/documents\/tailored\//).path, "/api/documents/tailored/2026-12-09%20Acme%20Foods/Resume%20%E2%80%93%20Acme%20Foods.docx");
  assert.equal(lastRequest(A, "GET", /^\/api\/documents\/tailored\//).status, 200);
  // Without the window's pass the same address is refused.
  assert.equal((await request(s.port, "GET", "/api/documents/tailored/2026-12-09%20Acme%20Foods/Resume%20%E2%80%93%20Acme%20Foods.docx")).status, 401);

  // ---- deleted ----
  await api.deleteDocument(old);
  assert.deepEqual(await api.listDocumentFiles("tailored/2026-12-09 Acme Foods"), []);
  await assert.rejects(api.getDocument(nested), e => e.status === 404 && !e.needsPairing);
  assert.equal(api.connectionState(), "ok", "a missing document is an answer, not a lost connection");
  // A path that would leave the documents folder is refused by the server.
  await assert.rejects(api.putDocument("../outside.txt", new Blob(["x"])), e => e.status === 400 || e.status === 404);
});
