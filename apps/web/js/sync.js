// Local-first sync with Job Hound on this computer.
//
// localStorage is the source of truth for the UI. This module pushes dirty
// rows to the server the app was loaded from (the newest updated_at wins) and
// applies changes from its live feed. The app stays usable while Job Hound
// can't be reached: edits wait in the dirty queue and go out when it answers.
//
// There is nothing to sign in to. The server is on this machine (or, on a
// phone, reached over a paired connection), so there is no online/offline
// gate either: a request that fails is simply retried.
//
// The status chip (#syncchip) says one of:
//   "✓ Saved" · "Saving…" · "Can't reach Job Hound — retrying"
//   · "This device isn't paired — tap to pair" (the tap opens /pair)
//   · "This window isn't let in — tap to try again" (a window on the computer
//     that Job Hound did not let in, or no longer does: the tap goes to /open,
//     which the Job Hound window turns into a fresh way in, and which a
//     browser still holding its cookie follows back into the app)
//   · "Couldn't save — retrying" (Job Hound answered with an error)
// Not paired, not let in and can't reach all keep the edits queued: they are
// saved once Job Hound answers this window again.
// It follows the connection as api.js reports it (onConnection), what this
// module's own requests find, and whether a push is under way.
import { createLocalClient } from "./local-client.js";
import { onConnection } from "./api.js";
import {
  state, getJob, getDirty, clearDirtyJob, clearDirtyWeights, clearDirtyPresets,
  markJobDirty, markWeightsDirty, markPresetsDirty, applyRemoteJob, applyRemoteWeights,
  applyRemotePresets, dedupeJobs, adoptJobStamp, adoptWeightsRow, adoptPresetsRow, mergeFromOtherTab,
  weightsChosen
} from "./state.js";
import { applyRemoteSetup, applyPulledSetup, setupMark, setupFromOtherTab } from "./setup-store.js";
import { emit, on } from "./util.js";
import { applyRemoteKv, kvFlush, kvHasDirty, kvReconcile, kvFromOtherTab, KV_KEYS } from "./kv.js";

const LOCAL_SESSION = Object.freeze({ user: Object.freeze({ id: "local", email: "" }) });
const PROBE_EVERY_MS = 5000;
// While this window is not let in, how often Job Hound is asked again. Its
// feed may have stayed connected (it was opened while the window was let in),
// so no reconnect would ever tell the chip that the window is let in again.
const LOCKED_PROBE_MS = 10000;
// Where Job Hound's open page keeps this window's page token (api.js reads it).
const PAGE_KEY = "jh-page";

let client = null;
let session = null;        // set once Job Hound has answered
let flushing = false;
let flushAgain = false;    // a push was asked for while one was running
let flushTimer = null;
let retryTimer = null, retryFn = null, attempts = 0;
let pulledOnce = false;
let lastProbe = 0;
let recheckTimer = null;
let stopWatching = null;
let listening = false;     // the "dirty" bus listener (the bus has no "off")
let page = null;           // the window the "online" and "storage" listeners are on

// What the chip shows comes from two things:
//   conn  "" (not known yet) · "ok" · "unreachable" · "unpaired" · "locked" · "closing"
//   push  "idle" · "saving" · "error"
let conn = "";
let push = "idle";
let pushError = "";

const $ = id => (typeof document !== "undefined" ? document.getElementById(id) : null);

// Kept for modules that have not moved to api.js yet. New code must not use
// either: documents, settings and tasks go through api.js.
export function syncClient() { return client; }
export function syncSession() { return session; }

// ---------- status chip ----------
const CHIP = {
  unpaired: ["unpaired", "This device isn't paired — tap to pair",
    "Tap to open the pairing page, then enter the code shown on the computer Job Hound runs on (Agent → Phones and other computers → Pair a device)."],
  locked: ["locked", "This window isn't let in — tap to try again",
    "Job Hound only answers windows it opened itself. If this stays, open Job Hound again from its app or with npm run open."],
  unreachable: ["offline", "Can't reach Job Hound — retrying",
    "Your changes are kept in this browser and saved as soon as Job Hound on your computer answers again."],
  saving: ["syncing", "Saving…", "Saving your changes to Job Hound on your computer."],
  error: ["error", "Couldn't save — retrying", ""],
  connecting: ["syncing", "Connecting…", "Connecting to Job Hound on your computer."],
  saved: ["synced", "Saved", "Everything is saved in Job Hound on your computer."]
};

// A tab still open on the old localhost address: Job Hound answers only its
// 127.0.0.1 address now, and this page's storage, with any edit not yet
// saved, belongs to the old address and stays there.
const OLD_ADDRESS = "This page is on an old address (localhost) that Job Hound no longer answers. " +
  "Tap to open Job Hound at its new address. An edit made here that was not saved yet stays in this page only.";

function chipState() {
  if (conn === "unpaired") return "unpaired";
  if (conn === "locked") return "locked";
  if (conn === "unreachable" || conn === "closing") return "unreachable";
  if (push === "saving") return "saving";
  if (push === "error") return "error";
  if (!conn) return "connecting";
  return "saved";
}

function renderChip() {
  const chip = $("syncchip");
  if (!chip) return;
  const which = chipState();
  const [kind, label, title] = CHIP[which];
  chip.dataset.kind = kind;
  chip.textContent = label;
  chip.title = which === "error" ? `${pushError || "Job Hound answered with an error."} Your changes are kept in this browser.`
    : which === "locked" && globalThis.location?.hostname === "localhost" ? OLD_ADDRESS
    : title;
}

function setConn(next) {
  if (!next || next === conn) return;
  const recovered = next === "ok" && !!conn;
  const wasLocked = conn === "locked";
  conn = next;
  if (next === "ok" && !session) {
    session = LOCAL_SESSION;
    emit("session");                 // onboarding, the apply and add-role loops wait for this
  }
  renderChip();
  // "Can't reach" may come from one request elsewhere in the app that timed
  // out while the feed stayed up, and then nothing here would ever correct
  // the chip. Ask once more in a few seconds. (A real outage drops the feed
  // too, and its errors keep asking.)
  clearTimeout(recheckTimer); recheckTimer = null;
  if ((next === "unreachable" || next === "closing") && client) {
    recheckTimer = setTimeout(() => { recheckTimer = null; probe(true); }, PROBE_EVERY_MS);
  }
  // Not let in: keep asking, every few seconds, until it is (probe sets the
  // next ask while the answer stays the same).
  if (next === "locked") askAgainWhileLocked();
  // Back in touch (another part of the app got through): push what is waiting
  // now instead of at the end of the retry wait. A feed that gave up while
  // the window was not let in opens again now rather than after its backoff.
  if (recovered && client) {
    if (wasLocked) client.reconnect();
    requestFlush();
  }
}

function askAgainWhileLocked() {
  if (!client || conn !== "locked" || recheckTimer) return;
  recheckTimer = setTimeout(() => { recheckTimer = null; probe(true); }, LOCKED_PROBE_MS);
}

function setPush(next, message = "") {
  push = next;
  pushError = next === "error" ? message : "";
  renderChip();
}

// What a request's outcome says about the connection.
function noteResult(error) {
  if (!error) return setConn("ok");
  if (error.needsPairing) return setConn("unpaired");
  if (error.locked) return setConn("locked");
  if (error.status === 0) return setConn("unreachable");
  if (error.status === 503) return setConn("closing");
  setConn("ok");                     // it answered; this was an ordinary refusal
}
// The answer says nothing about the edit itself: keep it queued and try again.
const isConnectionError = e => !!(e && (e.needsPairing || e.locked || e.status === 0 || e.status === 503));
const refused = e => !!(e && e.status === 400);

function onChipClick() {
  if (conn === "unpaired") { globalThis.location?.assign?.("/pair"); return; }
  // In the Job Hound window, the window turns /open into a fresh ticket; in a
  // browser, Job Hound sends it on to the app, which shows the locked page
  // when the browser's cookie is gone too.
  if (conn === "locked") { globalThis.location?.assign?.("/open"); return; }
  // Nothing to sign out of or undo: a tap only tries again now.
  retryNow();
}

// ---------- the live feed ----------
// The feed's other events go on the app's bus under their own names, so the
// rest of the app follows them over this tab's one connection instead of
// opening another: "providers" (the AI providers & models section refreshes) and
// "task" (a task's summary: { id, kind, state, … }).
const PASSED_ON = ["providers", "task"];

function startFeed() {
  for (const type of PASSED_ON) client.onFeed(type, data => emit(type, data));
  client.channel("db-changes")
    .on("postgres_changes", { event: "*", schema: "public", table: "jobs" }, p => {
      if (p.new && applyRemoteJob(p.new)) emit("remote-change");
    })
    .on("postgres_changes", { event: "*", schema: "public", table: "settings" }, p => {
      if (p.new?.key === "weights" && applyRemoteWeights(p.new)) emit("remote-change");
      if (p.new?.key === "weight_presets" && applyRemotePresets(p.new)) emit("remote-change");
      if (KV_KEYS.includes(p.new?.key)) applyRemoteKv(p.new); // emits kv-change itself
      // The setup is taken, never pushed: only saveSetup writes it, through
      // Job Hound's own check. setup-store emits "setup" itself.
      if (p.new?.key === "setup") applyRemoteSetup(p.new);
      // Phone access changed (here, in another window, or on the computer): an
      // open Phones and other computers section (phone.js) reads it at once.
      if (p.new?.key === "remote") emit("remote-setting", p.new.payload);
    })
    .subscribe(status => {
      // Every connect and reconnect: the feed has no replay, so each one does
      // a full reconciliation pass.
      // "feed-open" lets update.js ask whether the app was updated meanwhile.
      if (status === "SUBSCRIBED") { setConn("ok"); pullAll(); emit("feed-open"); }
      else if (status === "CHANNEL_ERROR") probe();
    });
}

// The feed dropped or could not open. Ask Job Hound why (not running, this
// phone not paired, this window not let in) so the chip says the right thing,
// at most every few seconds.
async function probe(force = false) {
  const now = Date.now();
  if (!client || (!force && now - lastProbe < PROBE_EVERY_MS)) return;
  lastProbe = now;
  const { error } = await client.health();
  if (!client) return;               // stopped while it was asked
  noteResult(error);
  askAgainWhileLocked();
  // Reachable and paired while the feed is down: push what is waiting rather
  // than leave it for the next connect.
  if (!error) { if (!pulledOnce) pullAll(); else flush(); }
}

// ---------- reconciliation ----------
async function pullAll() {
  if (!client) return;
  // A setup saved or fed in while this pull waits is newer than what it reads.
  const setupBefore = setupMark();
  const [{ data: jobs, error: e1 }, { data: settings, error: e2 }] = await Promise.all([
    client.from("jobs").select("*"),
    client.from("settings").select("*")
  ]);
  const error = e1 || e2;
  noteResult(error);
  if (error) { retryLater(pullAll); return; }
  try {
    pulledOnce = true;
    if (retryFn === pullAll) cancelRetry();
    let changed = false;
    const remoteById = new Map((jobs || []).map(r => [r.id, r]));
    (jobs || []).forEach(r => { if (applyRemoteJob(r)) changed = true; });

    // Anything local that's newer than the server's copy — or unknown to it
    // (created while Job Hound was unreachable) — gets pushed.
    state.jobs.forEach(j => {
      const r = remoteById.get(j.id);
      if (!r || j.updated_at > r.updated_at) markJobDirty(j.id);
    });

    // The setup first: the weights, scores and lists below are read through it.
    applyPulledSetup((settings || []).find(r => r.key === "setup") || null, setupBefore);

    const w = (settings || []).find(r => r.key === "weights");
    if (w && applyRemoteWeights(w)) changed = true;
    // A new install has no weights until the user chooses some: nothing to push.
    if ((!w && weightsChosen()) || (w && state.weightsUpdatedAt > w.updated_at)) markWeightsDirty();

    const wp = (settings || []).find(r => r.key === "weight_presets");
    if (wp && applyRemotePresets(wp)) changed = true;
    // Only push presets if there is something to push — no empty settings row.
    if ((!wp && state.presets.length) || (wp && state.presetsUpdatedAt > wp.updated_at)) markPresetsDirty();

    // Agent-feature rows (applications, engagement, skills, prefs) merge
    // per-item; anything only this browser holds is pushed on the next flush.
    const kvRemote = new Set();
    (settings || []).forEach(r => { if (KV_KEYS.includes(r.key)) { kvRemote.add(r.key); applyRemoteKv(r); } });
    kvReconcile(kvRemote);

    // Collapse any same-posting duplicates (e.g. old + new ids for the same
    // role). Tombstones are pushed like any other change.
    if (dedupeJobs()) changed = true;

    if (changed) emit("remote-change");
  } catch (err) {
    console.error("Job Hound: applying what was read failed:", err);
    setPush("error", "Something went wrong applying the latest changes.");
    retryLater(pullAll);
    return;
  }
  flush();
}

// ---------- retries ----------
function retryLater(fn) {
  // A pull pushes too, so a pending pull is never traded for a push alone.
  if (retryFn !== pullAll) retryFn = fn;
  attempts++;
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => {
    const f = retryFn;
    retryTimer = null; retryFn = null;
    if (f) f();
  }, Math.min(60000, 2000 * 2 ** attempts));
}

function cancelRetry() {
  clearTimeout(retryTimer);
  retryTimer = null; retryFn = null;
}

function retryNow() {
  if (!client) return;
  cancelRetry();
  attempts = 0;
  lastProbe = 0;
  client.reconnect();
  pullAll();
}

// ---------- push ----------
export function requestFlush() {
  clearTimeout(flushTimer);
  flushTimer = setTimeout(flush, 800); // coalesce bursts of edits
}

export async function flush() {
  if (!client) return;
  if (flushing) { flushAgain = true; return; }

  const d = getDirty();
  const ids = Object.keys(d.jobs);
  if (!ids.length && !d.weights && !d.presets && !kvHasDirty()) {
    if (push !== "idle") setPush("idle");
    // What was waiting was saved by another tab of this browser: this tab's
    // own requests then never say the connection is back. Ask.
    if (conn && conn !== "ok") probe(true);
    return;
  }

  flushing = true;
  setPush("saving");
  try {
    // Another tab of this browser may have queued a row (the queue is
    // shared) that this tab holds an older copy of, or none at all: what this
    // tab saves then doesn't settle it, and the mark stays for the tab that
    // has the edit (state.js clearDirtyJob).
    for (const id of ids) {
      const j = getJob(id);
      if (!j) { clearDirtyJob(id, ""); continue; }
      const { id: _i, updated_at, deleted, ...payload } = j;
      const res = await client.from("jobs").upsert({ id, payload, updated_at, deleted }, { onConflict: "id" });
      if (res.error) {
        // Malformed in a way that retrying can't fix (a damaged stamp, say):
        // leave it out, say so, and carry on with the rows behind it.
        if (refused(res.error)) {
          console.warn(`Job Hound refused the job "${id}", so it was left out of saving: ${res.error.message}`);
          clearDirtyJob(id, updated_at);
          continue;
        }
        throw res.error;
      }
      noteResult(null);
      // Changed again while this save was on its way: it stays queued.
      if (getJob(id)?.updated_at !== updated_at) continue;
      if (res.row?.updated_at) adoptJobStamp(id, updated_at, res.row.updated_at);
      // Settled by what was saved, or by what Job Hound already holds.
      clearDirtyJob(id, later(updated_at, res.row?.updated_at));
    }
    if (d.weights) {
      const sent = state.weightsUpdatedAt;
      const res = await client.from("settings").upsert({
        key: "weights",
        payload: { weights: state.weights },
        updated_at: sent
      }, { onConflict: "key" });
      if (settled("weights", res, sent) && state.weightsUpdatedAt === sent) {
        if (res.row && (res.applied === false || res.row.updated_at !== sent) && adoptWeightsRow(res.row)) emit("remote-change");
        clearDirtyWeights(later(sent, res.row?.updated_at));
      }
    }
    if (d.presets) {
      const sent = state.presetsUpdatedAt;
      const res = await client.from("settings").upsert({
        key: "weight_presets",
        payload: { presets: state.presets },
        updated_at: sent
      }, { onConflict: "key" });
      if (settled("weight_presets", res, sent) && state.presetsUpdatedAt === sent) {
        if (res.row && (res.applied === false || res.row.updated_at !== sent) && adoptPresetsRow(res.row)) emit("remote-change");
        clearDirtyPresets(later(sent, res.row?.updated_at));
      }
    }
    await kvFlush(client);
    attempts = 0;
    if (retryFn === flush) cancelRetry();
    setPush("idle");
  } catch (err) {
    if (typeof err?.status === "number") noteResult(err);
    if (isConnectionError(err)) setPush("saving");     // still trying; the chip says why
    else {
      console.error("Job Hound: saving failed:", err);
      setPush("error", err?.message || String(err));
    }
    retryLater(flush);
  } finally {
    flushing = false;
    if (flushAgain) { flushAgain = false; requestFlush(); }
  }
}

// A settings save: true when it went through (or was refused for good and
// dropped), so the caller can clear it; throws for anything worth retrying.
function settled(key, res, sent) {
  if (!res.error) { noteResult(null); return true; }
  if (refused(res.error)) {
    console.warn(`Job Hound refused the "${key}" setting, so it was left out of saving: ${res.error.message}`);
    if (key === "weights") clearDirtyWeights(sent); else clearDirtyPresets(sent);
    return false;
  }
  throw res.error;
}

// The later of two stamps (either may be missing).
function later(a, b) {
  if (typeof b !== "string" || !b) return a;
  if (typeof a !== "string" || !a) return b;
  return a > b ? a : b;
}

// ---------- other tabs of the app on this address ----------
// They share this browser's storage, and the browser tells each tab when
// another one writes to it. The jobs, weights, presets, agent rows and setup
// another tab saved are taken where they are newer, so whichever tab saves
// next sends the newest copy, and no tab writes an older copy over another's edit.
function onStorage(e) {
  if (!e || typeof e.newValue !== "string") return;    // a removal or a clear: nothing to take
  // Another tab went through Job Hound's open page and stored a new page
  // token: this window is let in again too. Try now rather than wait.
  if (e.key === PAGE_KEY) { if (conn === "locked") retryNow(); return; }
  try {
    if (mergeFromOtherTab(e.key, e.newValue)) emit("remote-change");
    kvFromOtherTab(e.key, e.newValue);                     // emits kv-change itself
    setupFromOtherTab(e.key, e.newValue);                  // emits setup itself
  } catch (err) {
    console.warn("Job Hound: reading another tab's changes failed:", err);
  }
}

const onOnline = () => { if (client) retryNow(); };

// ---------- boot ----------
/**
 * Start syncing. `fetch` and `EventSource` may be handed in (tests); the
 * browser's are used otherwise. Safe to call more than once.
 */
export async function initSync({ fetch, EventSource } = {}) {
  if (client) return;
  client = createLocalClient({ fetch, EventSource });
  renderChip();
  $("syncchip")?.addEventListener("click", onChipClick);
  stopWatching = onConnection(setConn);
  if (!listening) { listening = true; on("dirty", () => { if (client) requestFlush(); }); }
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    page = window;
    page.addEventListener("online", onOnline);
    page.addEventListener("storage", onStorage);
  }
  startFeed();
}

/** Stop syncing: close the feed and cancel every timer (tests; leaving the page). */
export function stopSync() {
  if (client) client.close();
  if (page) { page.removeEventListener?.("online", onOnline); page.removeEventListener?.("storage", onStorage); page = null; }
  const chip = $("syncchip");
  chip?.removeEventListener?.("click", onChipClick);
  if (stopWatching) { stopWatching(); stopWatching = null; }
  clearTimeout(flushTimer); flushTimer = null;
  clearTimeout(recheckTimer); recheckTimer = null;
  cancelRetry();
  client = null; session = null;
  flushing = false; flushAgain = false; attempts = 0; pulledOnce = false; lastProbe = 0;
  conn = ""; push = "idle"; pushError = "";
}
