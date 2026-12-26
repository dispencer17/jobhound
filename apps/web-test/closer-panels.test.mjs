// The Agent panel's two server-backed sections, the schedule's status line,
// and the connection the app reports — all against the REAL server:
//   · AI providers & models: the section reads the list, saves a model choice
//     (or is refused one that isn't offered), switches a provider off, and the
//     server tells every open window on its live feed
//   · a scheduled search held back because no AI model can be reached: Run now
//     says "Search skipped", the status line gives the server's reason, and
//     both clear once a provider is ready (the real scheduler)
//   · Phones and other computers: on and off from the computer, a pairing code; a phone is
//     refused until it pairs, then loads the data; a phone removes only itself
//   · Job Hound unreachable, or the phone not paired: what api.js reports and
//     what the sync chip says, and the recovery
//   · the computer's browser: let in through Job Hound's own link, it sends its
//     pass with every request; one never let in, or one whose pass is gone, is
//     locked, keeps its edits queued, and saves them once it is let in again,
//     its live feed up or not
// Run: node --test "apps/web-test/closer-*.test.mjs"
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  startServer, openWindow, appWindow, closeWindows, gatedPipelines, appTimers, lastRequest, navigations,
  computer, phone, deadPort, fakeRuntime, until
} from "./closer-helpers.mjs";
import { PROVIDERS } from "../server/test/integration/helpers.mjs";
import { createScheduler } from "../server/src/scheduler.mjs";

test("AI providers & models: the list is read, a choice is saved or refused, a provider is switched off, and every window hears of it", async t => {
  const s = await startServer();
  t.after(() => s.cleanup().finally(closeWindows));
  const A = await appWindow("pvA");
  const B = await appWindow("pvB");
  t.after(() => { A.sync.stopSync(); B.sync.stopSync(); });
  const pvA = await A.win.load("providers.js");
  const utilB = await B.win.load("util.js");
  await B.win.load("agent.js");                    // its status line follows the feed's "providers" events
  const statusB = B.win.document.add("agStatus");  // the panel is open in the other window
  const heard = [];
  utilB.on("providers", e => heard.push(e.detail));

  const m = pvA.createProvidersModel();
  assert.equal(await m.load(), true, m.state.loadError);
  assert.equal(m.state.onComputer, true);
  assert.deepEqual(m.state.providers.map(p => p.id), ["alpha", "beta"], "whatever the runtime finds; nothing named in the app");
  assert.deepEqual(m.state.models, pvA.normModels(null), "nothing chosen yet: Choose for me");
  assert.match(pvA.slotHTML("primary", m.state), /Right now that is <b>Alpha<\/b> · Alpha Large\./);

  // ---- a model for everything ----
  heard.length = 0;
  assert.equal(await m.saveSlot("primary", { provider: "alpha", model: "alpha-small", effort: "low" }), true);
  assert.deepEqual(lastRequest(A.win, "PUT", "/api/models").body, { primary: { provider: "alpha", model: "alpha-small", effort: "low" } });
  assert.deepEqual(m.state.models.primary, { provider: "alpha", model: "alpha-small", effort: "low" });
  assert.deepEqual(m.state.slotMsg.primary, { text: "Saved", kind: "good" });
  assert.deepEqual((await s.get("/api/models")).json.models.primary, { provider: "alpha", model: "alpha-small", effort: "low" });
  await until(() => heard.some(d => d?.changed === "models"), "the other window to hear the change");
  await until(() => /AI model for every step: alpha · alpha-small \(low\)/.test(statusB.innerHTML), "the other window's status line to show it");

  // ---- one the server doesn't offer is refused, in its words, and nothing changes ----
  assert.equal(await m.saveSlot("primary", { provider: "alpha", model: "alpha-huge", effort: "" }), false);
  assert.equal(lastRequest(A.win, "PUT", "/api/models").status, 400);
  assert.equal(m.state.slotMsg.primary.kind, "bad");
  assert.ok(m.state.slotMsg.primary.text.length > 10, m.state.slotMsg.primary.text);
  assert.deepEqual(m.state.models.primary, { provider: "alpha", model: "alpha-small", effort: "low" });
  assert.deepEqual((await s.get("/api/models")).json.models.primary.model, "alpha-small");

  // ---- one step on its own ----
  assert.equal(await m.saveSlot("tailor", { provider: "beta", model: "beta-one", effort: "" }), true);
  assert.deepEqual(lastRequest(A.win, "PUT", "/api/models").body, { stages: { tailor: { provider: "beta", model: "beta-one", effort: "" } } });
  assert.equal((await s.get("/api/models")).json.models.stages.tailor.model, "beta-one");

  // ---- a provider switched off ----
  heard.length = 0;
  assert.equal(await m.setEnabled("beta", false), true);
  assert.deepEqual(lastRequest(A.win, "PUT", "/api/providers/beta").body, { enabled: false });
  assert.equal(m.state.config.beta.enabled, false);
  await until(() => heard.some(d => d?.changed === "providers"), "the other window to hear the switch");

  // The other window's own section reads the same.
  const pvB = await B.win.load("providers.js");
  const mB = pvB.createProvidersModel();
  assert.equal(await mB.load(), true);
  assert.equal(mB.state.config.beta.enabled, false);
  assert.equal(mB.state.models.primary.model, "alpha-small");
  assert.equal(mB.state.providers.find(p => p.id === "beta").enabled, false);
});

test("a scheduled search with no AI model: Run now says it skipped, the status line says why, and both clear once a provider is ready", async t => {
  const providers = [];                      // nothing installed yet
  const gates = gatedPipelines();
  const s = await startServer({
    runtime: fakeRuntime({ providers }), pipelines: gates.pipelines,
    scheduler: ctx => createScheduler(ctx, { bootDelayMs: 0 })
  });
  t.after(() => s.cleanup().finally(closeWindows));
  await s.put("/api/settings/profile", { payload: { target_titles: ["Process Engineer"] } });
  // A setup is stored: with none the scheduler waits for it before any
  // scheduled search.
  await s.put("/api/settings/setup", { payload: { v: 1, done: true } });
  const A = await appWindow("schA");
  t.after(() => A.sync.stopSync());
  const agentA = await A.win.load("agent.js");
  const bridgeA = await A.win.load("bridge.js");

  // The user switches the search on, as the panel's switch does.
  assert.deepEqual(await agentA.saveAgent({ enabled: true }), { enabled: true, cadence: "weekly" });

  // ---- Run now: stopped before starting, and no run recorded ----
  const { task } = await agentA.startSearch();
  const ended = await s.taskUntil(task.id, x => x.state === "done" || x.state === "failed");
  assert.equal(ended.result.noModel, true);
  const view = agentA.searchView(ended);
  assert.match(view.html, /^<b class="warn">Search skipped\.<\/b> /);
  assert.match(view.html, /stopped before starting/);
  assert.match(view.html, /Your scheduled search starts by itself as soon as a model can be reached/);
  assert.equal((await s.get("/api/settings/agent")).json.row.payload.last_run, undefined, "no run recorded");

  // ---- the scheduler holds the scheduled one, and says why ----
  const h = await until(async () => { const r = (await s.get("/api/health")).json; return r.schedule?.needsModel ? r : null; }, "the scheduler to hold the search");
  assert.match(h.schedule.reason, /starts by itself as soon as a model can be reached\.$/);
  assert.equal(gates.started.filter(x => x.kind === "search").length, 1, "only Run now's search ran");
  const statusA = A.win.document.add("agStatus");  // the panel is open
  statusA.innerHTML = agentA.statusHTML(await bridgeA.agentAvailability(true));
  assert.match(statusA.innerHTML, /<p class="hint warn">[^<]*starts by itself as soon as a model can be reached\.<\/p>/);

  // ---- a provider is set up; the AI providers & models section looks ----
  gates.close("search");
  providers.push(...PROVIDERS());
  const pv = await A.win.load("providers.js");
  assert.equal(await pv.createProvidersModel().load(), true);
  await until(() => gates.started.some(x => x.kind === "search" && x.options.trigger === "schedule"), "the scheduler to start the held search");
  await until(() => !/hint warn/.test(statusA.innerHTML) && /1 working/.test(statusA.innerHTML), "the status line to drop the warning");
  const after = (await s.get("/api/health")).json;
  assert.equal(after.schedule.needsModel, false);
  assert.equal(after.schedule.started, true);
});

test("Phones and other computers: on and off, a pairing code, a phone refused until it pairs, then loading data; a phone removes only itself", async t => {
  const s = await startServer();
  t.after(() => s.cleanup().finally(closeWindows));
  const C = await appWindow("phC");               // the browser on the computer
  t.after(() => C.sync.stopSync());
  const phoneC = await C.win.load("phone.js");
  const utilC = await C.win.load("util.js");
  const remoteHeard = [];
  utilC.on("remote-setting", e => remoteHeard.push(e.detail));
  const job = C.st.addJob({ company: "Acme Foods", role: "Process Engineer", link: "https://jobs.example.com/acme/1" });
  await C.sync.flush();

  const m = phoneC.createPhoneModel();
  await m.load();
  assert.equal(m.state.onComputer, true);
  assert.equal(m.state.remote.enabled, false);
  assert.deepEqual(m.state.devices, []);

  // ---- on (no network adapters here, so it says why no phone can connect yet) ----
  assert.equal(await m.setRemote({ enabled: true }), true);
  assert.deepEqual(lastRequest(C.win, "PUT", "/api/remote").body, { enabled: true, bind: "tailscale" });
  assert.equal(m.state.remote.enabled, true);
  assert.match(m.state.remote.message, /Tailscale isn't running/);
  assert.match(phoneC.phoneBodyHTML(m.state), /Tailscale isn&#39;t running|Tailscale isn't running/);
  await until(() => remoteHeard.some(p => p?.enabled === true), "the feed to carry the change");
  // ---- and off ----
  assert.equal(await m.setRemote({ enabled: false }), true);
  assert.equal(m.state.remote.enabled, false);
  assert.equal((await s.get("/api/remote")).json.enabled, false);

  // ---- a pairing code ----
  assert.equal(await m.startPairing(), true);
  const code = m.state.pair.code;
  assert.match(code, /^\d{6}$/);
  assert.ok(phoneC.phoneBodyHTML(m.state).includes(phoneC.formatCode(code)), "the code is shown");
  assert.match(m.state.pair.message, /this is switched off/, "and why there is no address to open");

  // ---- the phone, before pairing ----
  const P = openWindow("phP", { as: phone() });
  const chipP = P.document.add("syncchip");
  const stP = await P.load("state.js");
  stP.loadState();
  const syncP = await P.load("sync.js");
  const apiP = await P.load("api.js");
  t.after(() => syncP.stopSync());
  await syncP.initSync();
  await until(() => chipP.dataset.kind === "unpaired", "the phone's chip to say it isn't paired");
  assert.equal(chipP.textContent, "This device isn't paired — tap to pair");
  await assert.rejects(apiP.api("/api/jobs"), e => e.status === 401 && e.needsPairing === true);
  assert.equal(apiP.connectionState(), "unpaired");
  assert.equal(await apiP.serverHealth(true), null);
  assert.equal(stP.getJob(job.id), undefined, "nothing of the computer's data");
  await chipP.fire("click");
  assert.deepEqual(navigations.at(-1), { window: "phP", url: "/pair" }, "a tap opens the pairing page");
  assert.equal((await P.call("GET", "/pair")).status, 200, "which the phone may open");

  // ---- pairing: a wrong code is refused, the right one pairs ----
  const wrong = String((Number(code) + 1) % 1000000).padStart(6, "0");
  const bad = await P.call("POST", "/api/pair/claim", { code: wrong, name: "Test phone" });
  assert.ok(bad.status >= 400 && bad.status < 500, String(bad.status));
  assert.equal(P.identity.cookies.size, 0);
  const paired = await P.call("POST", "/api/pair/claim", { code, name: "Test phone" });
  assert.equal(paired.status, 200, JSON.stringify(paired.json));
  const phoneId = paired.json.device.id;
  assert.ok(P.identity.cookies.size > 0, "the phone holds its session cookie");

  // The page left open reopens its feed by itself (its backoff timer, held
  // here: run it now), and loads the data.
  appTimers.run({ file: "local-client.js", window: "phP" });
  await until(() => stP.getJob(job.id), "the phone to load the computer's data");
  await until(() => chipP.dataset.kind === "synced", "the phone's chip to say saved");
  await apiP.api("/api/health");
  assert.equal(apiP.connectionState(), "ok");
  // The computer sees it arrive while its code is showing.
  await m.pollDevices();
  assert.equal(m.state.justPaired, "Test phone");
  assert.equal(m.state.pair, null);

  // ---- a phone removes only itself ----
  assert.equal(await m.startPairing(), true);
  const Q = openWindow("phQ", { as: phone() });
  const second = await Q.call("POST", "/api/pair/claim", { code: m.state.pair.code, name: "Second phone" });
  assert.equal(second.status, 200);
  const phoneP = await P.load("phone.js");
  const pm = phoneP.createPhoneModel();
  await pm.load();
  assert.equal(pm.state.onComputer, false);
  assert.equal(pm.state.current, phoneId);
  assert.deepEqual(pm.state.devices.map(d => d.name).sort(), ["Second phone", "Test phone"]);
  assert.equal(await pm.removeDevice(second.json.device.id), false);
  assert.equal(lastRequest(P, "DELETE", `/api/devices/${encodeURIComponent(second.json.device.id)}`).status, 403);
  assert.match(pm.state.deviceMsg.text, /A paired device can only remove itself/);
  await assert.rejects(apiP.api("/api/remote", { method: "PUT", body: { enabled: true } }), e => e.status === 403, "phone access is the computer's to change");
  assert.equal(await pm.removeDevice(phoneId), true);
  assert.equal(pm.state.unpairedSelf, true);
  assert.equal(P.identity.cookies.size, 0, "the dead cookie was cleared");
  await assert.rejects(apiP.api("/api/jobs"), e => e.status === 401 && e.needsPairing === true);
  assert.equal(apiP.connectionState(), "unpaired");

  // The other phone is still paired, and the computer may remove it.
  assert.equal((await Q.call("GET", "/api/jobs")).status, 200);
  await m.loadDevices();
  assert.deepEqual(m.state.devices.map(d => d.name), ["Second phone"]);
  assert.equal(await m.removeDevice(second.json.device.id), true);
  assert.equal((await Q.call("GET", "/api/jobs")).status, 401);
});

test("Job Hound out of reach: api.js says so, the chip follows, an edit waits, and all of it recovers", async t => {
  const s = await startServer();
  t.after(() => s.cleanup().finally(closeWindows));
  const W = openWindow("offW", { as: { ...computer(), port: await deadPort() } });
  const chip = W.document.add("syncchip");
  const st = await W.load("state.js");
  st.loadState();
  const sync = await W.load("sync.js");
  const api = await W.load("api.js");
  const bridge = await W.load("bridge.js");
  t.after(() => sync.stopSync());
  await sync.initSync();

  await until(() => chip.dataset.kind === "offline", "the chip to say Job Hound can't be reached");
  assert.equal(chip.textContent, "Can't reach Job Hound — retrying");
  await assert.rejects(api.api("/api/jobs"), e => e.status === 0 && !e.needsPairing);
  assert.equal(api.connectionState(), "unreachable");
  assert.equal(await api.serverHealth(true), null);
  assert.deepEqual(await bridge.agentAvailability(true), { ok: false, health: null, reason: "unreachable" });

  // An edit made meanwhile waits in this browser.
  const job = st.addJob({ company: "Initech", role: "Quality Engineer", link: "https://jobs.example.com/initech/2" });
  await sync.flush();
  assert.equal(chip.dataset.kind, "offline");
  assert.equal(st.getDirty().jobs[job.id], true);

  // Job Hound answers again: the feed's own retry gets through, and the
  // full pull that follows saves what waited.
  W.identity.port = null;
  await until(() => chip.dataset.kind === "synced", "the chip to recover");
  assert.equal(chip.textContent, "Saved");
  assert.ok((await s.get("/api/jobs")).json.rows.some(r => r.id === job.id), "the waiting edit was saved");
  assert.deepEqual(st.getDirty().jobs, {});
  await api.api("/api/health");
  assert.equal(api.connectionState(), "ok");
});

test("the app gets in through Job Hound's own link: every request and the feed carry the pass, and a browser it never let in sees nothing", async t => {
  const s = await startServer();
  t.after(() => s.cleanup().finally(closeWindows));
  const A = await appWindow("passA");
  t.after(() => A.sync.stopSync());
  const token = A.win.storage.getItem("jh-page");
  assert.equal(token, s.pass.page, "the token the open page handed over");
  assert.equal(A.win.feeds[0], `/api/events?page=${encodeURIComponent(token)}`, "the feed carries it as its `page` value");
  // The full pull: the server answers it (it refuses any /api request without
  // the token, so these carried it).
  for (const path of ["/api/jobs", "/api/settings"]) assert.equal(lastRequest(A.win, "GET", path)?.status, 200, path);
  assert.deepEqual(A.win.requests.filter(r => r.status === 401), [], "none was refused");

  // The same app in a browser on this computer that Job Hound never let in.
  const L = openWindow("passL", { as: computer({ pass: false }) });
  const chip = L.document.add("syncchip");
  const st = await L.load("state.js");
  st.loadState();
  const sync = await L.load("sync.js");
  const api = await L.load("api.js");
  t.after(() => sync.stopSync());
  assert.equal(L.storage.getItem("jh-page"), null);
  await sync.initSync();
  await until(() => chip.dataset.kind === "locked", "the chip to say this window isn't let in");
  await assert.rejects(api.api("/api/jobs"), e => e.status === 401 && e.locked === true && !e.needsPairing);
  assert.equal(await api.serverHealth(true), null);
  assert.ok(L.requests.filter(r => r.path.startsWith("/api/") && r.path !== "/api/health").every(r => r.status === 401 && r.reply?.locked === true));
  assert.equal(st.liveJobs().length, 0, "nothing of the data");
});

test("a window Job Hound no longer lets in: the chip says so, an edit waits queued, a tap asks for /open, and once let in again it is all saved", async t => {
  const s = await startServer();
  t.after(() => s.cleanup().finally(closeWindows));
  const W = await appWindow("lockW");
  t.after(() => W.sync.stopSync());
  const bridge = await W.win.load("bridge.js");
  assert.equal(W.chip.dataset.kind, "synced");

  // The browser loses the cookie half of its pass (30 days passed, or another
  // program on 127.0.0.1 replaced it), and the feed's connection drops.
  W.win.identity.cookies.clear();
  for (const es of [...W.win.sources]) es.req.destroy();
  const job = W.st.addJob({ company: "Initech", role: "Quality Engineer", link: "https://jobs.example.com/initech/3" });
  await W.sync.flush();
  await until(() => W.chip.dataset.kind === "locked", "the chip to say this window isn't let in");
  assert.equal(W.chip.textContent, "This window isn't let in — tap to try again");
  assert.match(W.chip.title, /only answers windows it opened itself/);
  const refused = lastRequest(W.win, "POST", "/api/jobs");
  assert.equal(refused.status, 401);
  assert.equal(refused.reply.locked, true);
  assert.equal(W.st.getDirty().jobs[job.id], true, "the edit waits in this browser");
  // The app's other requests (here, the health check every panel makes) hear the same.
  assert.equal(await W.api.serverHealth(true), null);
  assert.equal(W.api.connectionState(), "locked");
  assert.deepEqual(await bridge.agentAvailability(true), { ok: false, health: null, reason: "locked" });
  assert.ok(!(await s.get("/api/jobs")).json.rows.some(r => r.id === job.id));

  await W.chip.fire("click");
  assert.deepEqual(navigations.at(-1), { window: "lockW", url: "/open" }, "a tap asks Job Hound to open this window again");

  // Opened again through Job Hound: a new ticket, a new pass. The feed's
  // reopen (its backoff timer, held here: run it now) sends the token stored
  // now, and the full pull that follows saves what waited.
  await until(() => appTimers.count({ file: "local-client.js", window: "lockW" }) > 0, "the feed to wait before it reopens");
  const pass = await s.letIn(W.win);
  assert.equal(W.win.storage.getItem("jh-page"), pass.page, "the new token replaced the old one of the same key");
  appTimers.run({ file: "local-client.js", window: "lockW" });
  await until(() => W.chip.dataset.kind === "synced", "the chip to recover");
  assert.equal(W.win.feeds.at(-1), `/api/events?page=${encodeURIComponent(pass.page)}`);
  await until(async () => (await s.get("/api/jobs")).json.rows.some(r => r.id === job.id), "the waiting edit to be saved");
  assert.deepEqual(W.st.getDirty().jobs, {});
  await W.api.api("/api/health");
  assert.equal(W.api.connectionState(), "ok");
});

test("a window whose pass stopped working while its feed stayed up: let in again from another tab, it hears of it at once; let in some other way, it finds out within seconds", async t => {
  const s = await startServer();
  t.after(() => s.cleanup().finally(closeWindows));
  const W = await appWindow("stayW");
  t.after(() => W.sync.stopSync());
  const feedsBefore = W.win.feeds.length;

  // The cookie half of the pass is gone (cleared with the browser's site
  // data, say). The feed, opened with the pass, stays connected.
  W.win.identity.cookies.clear();
  const job = W.st.addJob({ company: "Vandelay Industries", role: "Import Analyst", link: "https://jobs.example.com/vandelay/7" });
  await W.sync.flush();
  await until(() => W.chip.dataset.kind === "locked", "the chip to say this window isn't let in");
  assert.equal(W.st.getDirty().jobs[job.id], true, "the edit waits in this browser");
  assert.equal(W.win.sources.size, 1, "the feed is still up");

  // Another tab of the same browser goes through Job Hound's open page, a
  // moment later. (A pass made in the same second as the first is the same
  // pass, and storing a token that is already stored is nothing other tabs
  // hear of.)
  const T = openWindow("stayT", { as: W.win.identity, storage: W.win.storage });
  const second = Math.floor(Date.now() / 1000);
  await until(() => Math.floor(Date.now() / 1000) > second, "the clock's next second");
  await s.letIn(T);
  await until(() => W.chip.dataset.kind === "synced", "the chip to recover without waiting for a timer");
  await until(async () => (await s.get("/api/jobs")).json.rows.some(r => r.id === job.id), "the waiting edit to be saved");
  assert.deepEqual(W.st.getDirty().jobs, {});
  assert.equal(W.win.feeds.length, feedsBefore, "the feed that stayed up was kept");
  await W.win.idle();

  // Locked again, with nothing waiting: the health check every panel makes
  // says so. This time the window is let in where no tab of this browser
  // hears of it, and no request of its own tells it.
  W.win.identity.cookies.clear();
  assert.equal(await W.api.serverHealth(true), null);
  await until(() => W.chip.dataset.kind === "locked", "the chip to say this window isn't let in");
  await until(() => appTimers.count({ file: "sync.js", window: "stayW" }) > 0, "a check to wait");
  appTimers.run({ file: "sync.js", window: "stayW" });          // asked while still locked
  await W.win.idle();
  assert.equal(W.chip.dataset.kind, "locked");
  await until(() => appTimers.count({ file: "sync.js", window: "stayW" }) > 0, "the next check to wait");

  await s.letIn(W.win);
  appTimers.run({ file: "sync.js", window: "stayW" });
  await until(() => W.chip.dataset.kind === "synced", "the chip to recover at the next check");
  assert.equal(W.chip.textContent, "Saved");
  assert.equal(W.win.feeds.length, feedsBefore, "still the same feed");
});
