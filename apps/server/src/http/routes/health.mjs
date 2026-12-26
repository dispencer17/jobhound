// GET /api/health — "is Job Hound running, and what can it do?"
//
// The app asks this first, and so does a phone that has not been paired yet.
// That phone learns exactly one thing: that it has to pair. A caller on this
// computer that has not proved it holds the data folder's key (another
// account, or a browser Job Hound did not open) learns only that it is
// locked. Nothing about the data folder, the tasks or the models leaves this
// computer before then.
//
// Every answer, the short one included, starts by saying who is answering:
// `app` and `api`. A program that finds something listening on Job Hound's
// port (the desktop app, before it starts a server of its own) asks here and
// attaches only when both are what it knows.
//
// `app` and `api` say "a Job Hound", not whose: a port on 127.0.0.1 is shared
// by every account on the computer. So a caller on this computer may add
// ?proof=<nonce> (32 to 128 hex characters) and gets `proof`, an HMAC of the
// nonce keyed by the secret in this server's <data folder>/run.json
// (core/runfile.mjs; ctx.proof makes it). Only a program that can read that
// file can check it, so it tells anyone else nothing. A malformed nonce gets
// no proof, a paired phone or an unpaired device never does, and the secret
// is in no answer.
//
// `webBuild` is the build number of the web app being served (web-build.mjs).
// A page left open compares it with its own and offers to refresh when they
// differ: `version` is the release, which two builds of the app can share.
// Like `version`, only this computer and paired devices get it.
import { HttpError, sendOk } from "../util.mjs";

/** The name every health answer gives, so a caller can tell Job Hound from another program on the port. */
export const APP_NAME = "job-hound";

/**
 * The version of this server's HTTP API, as a whole number, in every health
 * answer. A desktop app checks it before it attaches to a server it did not
 * start. Raise it only when a desktop app built for the old number could not
 * work with this server (a route it uses removed or changed in an
 * incompatible way); adding routes or fields does not change it.
 */
export const API_VERSION = 2;

const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
const identity = () => ({ app: APP_NAME, api: API_VERSION });

// ?proof=<nonce> → the proof, or null: no nonce, more than one, a nonce
// ctx.proof does not take, or no run file to prove with.
function proofOf(ctx, url) {
  const asked = url.searchParams.getAll("proof");
  if (asked.length !== 1 || typeof ctx.proof !== "function") return null;
  let proof = null;
  try { proof = ctx.proof(asked[0]); }
  catch { proof = null; }
  return typeof proof === "string" && /^[0-9a-f]{64}$/.test(proof) ? proof : null;
}

// What this server offers besides the task kinds, which are added from the
// pipelines actually loaded.
const BUILT_IN = ["data", "documents", "events", "tasks", "providers", "models"];

export function routes(ctx) {
  return async function healthRoutes(req, res, url, who) {
    if (url.pathname !== "/api/health") return false;
    if (req.method !== "GET") throw new HttpError(405, "The health check is read with GET.");

    if (!who?.trusted && !who?.device) {
      if (who?.local === true) {
        const proof = proofOf(ctx, url);
        sendOk(res, { ...identity(), locked: true, ...(proof ? { proof } : {}) });
      } else {
        sendOk(res, { ...identity(), needsPairing: true });
      }
      return true;
    }

    // A number that cannot be read is left out: the page then offers nothing.
    // Read before the models: a window told of a new choice while its question
    // is still open takes that answer, so nothing may wait on the disk between
    // looking the models up and answering.
    let webBuild = "";
    try { webBuild = (await ctx.webBuild?.()) || ""; }
    catch { webBuild = ""; }

    // Which model each stage would use right now. Working that out can fail
    // (no provider signed in yet), and a health check must still answer then.
    let models = null;
    try { models = (await ctx.llm?.describe?.()) ?? null; }
    catch { models = null; }

    const kinds = isObject(ctx.pipelines) ? Object.keys(ctx.pipelines).filter(k => typeof ctx.pipelines[k] === "function") : [];
    const capabilities = [...BUILT_IN, ...kinds];
    if (typeof ctx.importLegacy === "function") capabilities.push("import");
    if (ctx.remote) capabilities.push("remote");

    const remote = ctx.store.getSetting("remote", {});
    const out = {
      ...identity(),
      version: typeof ctx.version === "string" ? ctx.version : "",
      ...(typeof webBuild === "string" && webBuild ? { webBuild } : {}),
      capabilities,
      tasks: ctx.engine.counts(),
      models,
      // Whether this is the browser on the computer itself. The app shows
      // what only the computer may change (phone access on/off, pairing, a
      // program's location) by this flag. A paired phone gets a real false,
      // never a missing field the app would have to guess about.
      trusted: who.trusted === true
    };
    // Where the data lives on the computer is for the computer's own screen
    // (the Settings page shows it). A paired phone cannot open that folder,
    // and a lost phone should not tell anyone the user's folder layout.
    if (out.trusted) out.dataDir = ctx.paths.root;
    // Which data folder this server uses, proved to the computer's own caller.
    if (out.trusted) {
      const proof = proofOf(ctx, url);
      if (proof) out.proof = proof;
    }
    out.remote = { enabled: isObject(remote) && remote.enabled === true };
    // What the scheduler's last check found (scheduler.mjs status()): above
    // all, `needsModel` with the reason while a scheduled search is due but
    // waits for an AI provider. Left out when there is no scheduler or it has
    // not checked yet. A phone gets the reason only in that case — the one
    // the app shows, a sentence about providers that names no folder. Any
    // other reason stays with this computer: the scheduler words its own
    // failures plainly, but a reason is still not a phone's business.
    let schedule = null;
    try { schedule = typeof ctx.scheduler?.status === "function" ? ctx.scheduler.status() : null; }
    catch { schedule = null; }
    if (isObject(schedule)) {
      const needsModel = schedule.needsModel === true;
      const reason = typeof schedule.reason === "string" ? schedule.reason : "";
      out.schedule = {
        checkedAt: typeof schedule.checkedAt === "string" ? schedule.checkedAt : "",
        started: schedule.started === true,
        reason: out.trusted || needsModel ? reason : "",
        needsModel
      };
    }
    sendOk(res, out);
    return true;
  };
}
