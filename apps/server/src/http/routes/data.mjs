// The data API: jobs, settings and the live feed.
//
//   GET  /api/jobs             → { rows }            every job row, tombstones included
//   POST /api/jobs             { rows } → { applied, skipped }
//   GET  /api/settings         → { rows }
//   GET  /api/settings/:key    → { row }             row is null when there is none
//   PUT  /api/settings/:key    { payload, updated_at? } → { applied, row }
//                              (no updated_at: always applied, stamped after what is stored)
//   GET  /api/events           the live feed (Server-Sent Events)
//   GET  /api/setup/catalog    answered by routes/setup.mjs, asked first
//
// The shape is the old hosted database's on purpose (rows with a payload, an
// updated_at that decides who wins, a deleted flag), so the app's sync code
// carries over. The store owns last-write-wins; this file only checks that
// what arrived is shaped like rows before handing it over, and says what is
// wrong in a sentence when it is not.
//
// One setting's payload IS checked here: the setup (CHECKED below). It keeps
// this address and these stamp rules, but only the computer may write it, and
// only a setup that passes domain/setup.mjs checkSetup is stored, normalised.
// The route list in http/server.mjs does not name routes/setup.mjs; this file
// asks it first, so the catalogue is answered wherever these routes are.
import { HttpError, sendOk, readJson } from "../util.mjs";
import { settingRowForPhone } from "./providers.mjs";
import { routes as setupRoutes, SETUP_KEY, mayChangeSetup, checkedPayload } from "./setup.mjs";

const isObject = v => v !== null && typeof v === "object" && !Array.isArray(v);

// What a paired phone is shown of the settings: everything, except where a
// provider's program is installed on the computer (routes/providers.mjs says
// why). The browser on this computer sees every row as stored.
const rowFor = (row, who) => (who?.trusted ? row : settingRowForPhone(row));

// The live feed's view for a phone: the same trimming, applied to each
// setting event, and no word of an install or sign-in under way on the
// computer (undefined: left out); everything else goes out as published.
function phoneFeedView(type, data) {
  if (type === "setting") return settingRowForPhone(data);
  return type === "providers" && data?.changed === "setup" ? undefined : data;
}

// Settings with a route of their own. Each has an effect beyond the row — a
// provider's program path is something this computer will RUN, the remote
// setting opens a network listener, model choices are checked against what is
// really installed — so they cannot be written as plain rows from here.
const OWN_ROUTE = Object.freeze({ providers: "/api/providers", models: "/api/models", remote: "/api/remote" });

// Settings written at this address whose payload is checked first: who may
// write it (asked before the body is read), and the payload to store (a 400
// with a sentence when it breaks a rule). The setup's text becomes prompt
// text, so it is checked and capped (routes/setup.mjs says why only the
// computer may change it).
const CHECKED = Object.freeze({
  [SETUP_KEY]: Object.freeze({ allow: mayChangeSetup, payload: checkedPayload })
});

const MAX_KEY = 200;

// What a job row's "deleted" may be: a yes or no, or the 0/1 of a database dump.
const DELETED_VALUES = new Set([true, false, 0, 1]);

function settingKey(pathname) {
  const raw = pathname.slice("/api/settings/".length);
  // "/api/settings/a/b" is not a key with a slash in it; it is a different address.
  if (!raw || raw.includes("/")) return null;
  let key;
  try { key = decodeURIComponent(raw); }
  catch { throw new HttpError(400, "That setting name is not valid."); }
  if (!key || key.length > MAX_KEY || /[\u0000-\u001f\u007f]/.test(key)) throw new HttpError(400, "That setting name is not valid.");
  return key;
}

function checkJobRows(body) {
  if (!isObject(body) || !Array.isArray(body.rows)) {
    throw new HttpError(400, "Send the jobs as { \"rows\": [ ... ] }.");
  }
  body.rows.forEach((row, i) => {
    const n = i + 1;
    if (!isObject(row)) throw new HttpError(400, `Job row ${n} is not an object.`);
    if (typeof row.id !== "string" || !row.id) throw new HttpError(400, `Job row ${n} needs an id (text).`);
    if (!isObject(row.payload)) throw new HttpError(400, `Job row ${n} needs a payload object.`);
    if (row.updated_at !== undefined && row.updated_at !== null && typeof row.updated_at !== "string") {
      throw new HttpError(400, `Job row ${n} has an updated_at that is not a timestamp.`);
    }
    // The store reads any truthy value as "deleted", so the text "false" would
    // quietly delete a job. Only a real yes or no (or a 0/1 from a database
    // dump) is taken.
    if (row.deleted !== undefined && row.deleted !== null && !DELETED_VALUES.has(row.deleted)) {
      throw new HttpError(400, `Job row ${n} has a "deleted" that is not true or false.`);
    }
  });
  return body.rows;
}

// How often an open live feed checks that whoever holds it may still have it:
// a phone that it is still paired (a device removed in Settings must stop
// receiving the user's jobs and settings, not only lose its next request), a
// browser on this computer that its pass still holds (it runs out 30 days
// after it was made).
export const FEED_RECHECK_MS = 5000;

/**
 * @param {object} ctx  the app context; ctx.auth.classify is used to re-check a live feed
 * @param {{recheckMs?: number}} [opts]  tests only
 */
export function routes(ctx, { recheckMs = FEED_RECHECK_MS } = {}) {
  const { store, events } = ctx;
  const setup = setupRoutes(ctx);

  // A feed ends as soon as what let it in no longer holds: a paired device's
  // pairing, or the pass of a browser on this computer, which runs out while
  // Job Hound runs. The app then reconnects and is asked again, with the
  // newest page token it holds. A program that proved itself with the key's
  // header holds the key itself and could make a new header at any time; its
  // header lives two minutes, so its feed is not cut when that runs out.
  function watchFeed(req, res, who) {
    const id = who?.device?.id;
    const byPass = who?.trusted === true && who?.proof !== "header";
    if ((!byPass && (who?.trusted || !id)) || !(recheckMs > 0) || res.destroyed || res.writableEnded) return;
    let checking = false;
    const timer = setInterval(async () => {
      if (checking) return;
      checking = true;
      let still = false;
      try {
        const now = await ctx.auth?.classify?.(req);
        still = byPass ? now?.trusted === true : now?.device?.id === id;
      } catch { still = false; }        // cannot tell: fail closed, the app reconnects and is asked again
      checking = false;
      if (!still) res.destroy();
    }, recheckMs);
    // A feed alone must never keep the process alive.
    timer.unref?.();
    res.on("close", () => clearInterval(timer));
  }

  return async function dataRoutes(req, res, url, who) {
    const { pathname } = url;
    const { method } = req;

    if (await setup(req, res, url, who)) return true;

    if (pathname === "/api/jobs") {
      if (method === "GET") {
        sendOk(res, { rows: store.listJobRows() });
        return true;
      }
      if (method === "POST") {
        const rows = checkJobRows(await readJson(req));
        // A timestamp that is text but not a time is refused by the store,
        // with a sentence and status 400, before anything is written.
        const { applied, skipped } = store.upsertJobRows(rows);
        sendOk(res, { applied, skipped });
        return true;
      }
      throw new HttpError(405, "Jobs can be read with GET or sent with POST.");
    }

    if (pathname === "/api/settings") {
      if (method !== "GET") throw new HttpError(405, "The settings list can only be read. Save one setting with PUT /api/settings/<name>.");
      sendOk(res, { rows: store.listSettingRows().map(row => rowFor(row, who)) });
      return true;
    }

    if (pathname.startsWith("/api/settings/")) {
      const key = settingKey(pathname);
      if (key === null) return false;
      if (method === "GET") {
        sendOk(res, { row: rowFor(store.getSettingRow(key), who) });
        return true;
      }
      if (method === "PUT") {
        if (Object.hasOwn(OWN_ROUTE, key)) {
          throw new HttpError(400, `The "${key}" setting is changed through ${OWN_ROUTE[key]}, not here.`);
        }
        const checked = Object.hasOwn(CHECKED, key) ? CHECKED[key] : null;
        checked?.allow(who);
        const body = await readJson(req);
        if (!isObject(body) || body.payload === undefined) {
          throw new HttpError(400, "Send the setting as { \"payload\": ... }.");
        }
        if (body.updated_at !== undefined && body.updated_at !== null && typeof body.updated_at !== "string") {
          throw new HttpError(400, "The setting's updated_at is not a timestamp.");
        }
        // From here on a checked setting is its normalised payload; the stamp
        // rules below are the same for every setting.
        if (checked) body.payload = checked.payload(body.payload);
        // No stamp: a deliberate save made now (the app's toggles, decisions,
        // profile edits — apps/web/js/api.js putSetting). It always lands,
        // stamped just after whatever is stored, the way the server's own
        // writes are. Judged as plain "now" it would be skipped while the app
        // says "Saved" whenever the stored row is stamped at or after now (a
        // phone a few hours fast saved it last, or the search stamped it in
        // the same millisecond). A row that names its stamp (the sync loop)
        // is still judged by it.
        if (body.updated_at === undefined || body.updated_at === null || body.updated_at === "") {
          sendOk(res, { applied: true, row: store.setSetting(key, body.payload) });
          return true;
        }
        const { applied, row } = store.putSettingRow({ key, payload: body.payload, updated_at: body.updated_at });
        sendOk(res, { applied, row });
        return true;
      }
      throw new HttpError(405, "A setting can be read with GET or saved with PUT.");
    }

    if (pathname === "/api/events") {
      if (method !== "GET") throw new HttpError(405, "The live feed is read with GET.");
      // The feed stays open for as long as the app does; an idle timer on the
      // socket would cut it between heartbeats.
      req.socket?.setTimeout?.(0);
      req.socket?.setNoDelay?.(true);
      // The hub sends the headers and a `hello` of its own. Events are not
      // replayed: a client that reconnects is told to pull the current state.
      events.subscribe(res, { lastEventId: req.headers["last-event-id"], view: who?.trusted ? undefined : phoneFeedView });
      watchFeed(req, res, who);
      return true;
    }

    return false;
  };
}
