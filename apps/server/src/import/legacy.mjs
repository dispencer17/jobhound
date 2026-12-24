// Bring data from the old Job Hound into the local store.
//
// THREE SHAPES, told apart by how the file looks:
//   * the old app's export (More → Export): { jobs: [flat jobs], weights, presets };
//   * a dump of database rows: { jobs: [{id, payload, updated_at, deleted}],
//     settings: [{key, payload, updated_at}] } — what the old Supabase tables
//     hold, and what import/supabase.mjs feeds in;
//   * a bare list of job objects, as pasted from a research chat.
//
// LAST WRITE WINS, SO IMPORTING TWICE IS HARMLESS
// Everything is written through the store's client path (upsertJobRows,
// putSettingRow): a row goes in only when its updated_at is newer than what is
// stored. The second import of the same file therefore changes nothing, and an
// old export cannot undo an edit made since. Deleted jobs are imported as
// deleted ("tombstones"), so a role you removed does not come back.
//
// Some things in these files carry no time at all — the export's weights and
// presets, a hand-written job. Those are stamped now, but only when they
// differ from what is stored; identical content is left alone, stamp and all.
//
// A TIME IN THE FUTURE IS NO TIME
// A stamp more than a day ahead of this computer's clock came from a broken
// clock or a hand-edited file, not from an edit. Taken as it is, it would win
// last-write-wins against every edit made in the app until that date came
// round — each change the user made to that role would be silently refused.
// What counts as "too far ahead" is the store's rule (isFarFuture), the same
// one it applies to every client row. The store then takes such a row as an
// edit made now; an import is stricter, because a file is not an edit being
// made now: such a row goes in only where nothing is stored under its id yet
// (stamped now). Where something is stored, nobody can tell which of the two
// is newer, and what is already here is kept — also on a second import.
//
// ALL OR NOTHING
// The whole file is checked and written in one transaction. A file with one
// bad entry saves nothing, rather than half of itself.
//
// THE SETUP ROW IS READ, NOT TAKEN AS IT IS
// Every other setting is stored as the file holds it. The setup row decides
// which factors exist and how places are scored, and the rest of the server
// reads it on every search, so a dump with a damaged one must not be stored
// damaged: it goes through readSetup (domain/setup.mjs) first, which keeps
// what is good and puts defaults where it is not. A setup FILE given to the
// import command is stricter; see setupFromFile and importSetup below.
import { jobIdFor } from "../domain/search-prompts.mjs";
import { postingIdentity } from "../domain/boards.mjs";
import { toMs } from "../domain/clock.mjs";
import { SETUP_KEY, checkSetup, readSetup } from "../domain/setup.mjs";
import { isFarFuture } from "../core/store.mjs";

// Settings that describe THIS machine: which AI program to run and where it
// is installed, and whether phones may connect. The old app never had
// them, so a file that carries them is not one of its exports — and letting a
// file choose the program this server starts, or switch on remote access,
// would turn "import my data" into something much bigger.
const LOCAL_ONLY = new Set(["models", "providers", "remote"]);

// The old app's limits for saved priority presets.
const MAX_PRESETS = 12;
const PRESET_NAME_MAX = 32;

const isPlainObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
const text = v => (typeof v === "string" ? v.trim() : "");
const noStamp = v => v === undefined || v === null || v === "";
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// Is this role deleted? Read strictly: a dump that went through a spreadsheet
// or a CSV tool carries "false" or "f" (Postgres' own spelling) as text, and
// Boolean("false") is true — that would silently delete every role in it.
const isDeleted = v => v === true || v === 1 || (typeof v === "string" && /^(true|t|1|yes)$/i.test(v.trim()));

// A job row's or the setup row's payload, which a hand-made dump may hold as
// JSON text instead of an object (Postgres' jsonb printed as text). Only for
// those two: their payload must be an object, so text can never be meant
// literally there, while another setting's payload may well be a string. Text
// that is not an object is left as it is, for the store (or readSetup) to deal with.
function objectPayloadOf(value) {
  if (typeof value !== "string") return value;
  try {
    const parsed = JSON.parse(value);
    return isPlainObject(parsed) ? parsed : value;
  } catch { return value; }
}

// The file is wrong, not the server: `status` lets the route answer 400.
function refuse(message) {
  const err = new Error(message);
  err.code = "BAD_IMPORT";
  err.status = 400;
  return err;
}

const NOT_AN_EXPORT = "That file is not something Job Hound can import. It needs to be an export from the old app " +
  "(More → Export), a list of roles, or a database dump with \"jobs\" and \"settings\".";

// Compare two JSON values without caring about the order of their keys: the
// same settings saved by two programs must still count as "nothing changed".
function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (isPlainObject(value)) return Object.fromEntries(Object.keys(value).sort().map(k => [k, sorted(value[k])]));
  return value;
}
const sameJson = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

// The same small hash the search uses for job ids (search-prompts.mjs jobIdFor).
function shortHash(s) {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h.toString(36);
}

/** Which of the three shapes is this? → { format, jobs, settings, weights, presets } or throws. */
function readShape(data) {
  if (Array.isArray(data)) return { format: "jobs", jobs: data, settings: [] };
  if (!isPlainObject(data)) throw refuse(NOT_AN_EXPORT);

  const has = key => data[key] !== undefined && data[key] !== null;
  if (has("jobs") && !Array.isArray(data.jobs)) throw refuse("The \"jobs\" in that file are not a list, so nothing was imported.");
  if (has("settings") && !Array.isArray(data.settings)) throw refuse("The \"settings\" in that file are not a list of rows, so nothing was imported.");
  if (!has("jobs") && !has("settings")) throw refuse(NOT_AN_EXPORT);

  const jobs = data.jobs || [];
  // A database row keeps the job under `payload`; the app's own job objects
  // never have that key (the old app kept only the job fields it knew).
  if (has("settings") || jobs.some(j => isPlainObject(j) && Object.hasOwn(j, "payload"))) {
    return { format: "rows", jobs, settings: data.settings || [] };
  }
  return { format: "export", jobs, settings: [], weights: data.weights, presets: data.presets };
}

/**
 * @param {unknown} data  the parsed file
 * @param {{store: object, log?: (line: string) => void, now?: () => Date}} ctx  `now` judges which stamps lie in the future
 * @returns {{jobs: number, settings: number, skipped: number, format: "export"|"rows"|"jobs"}}
 *   jobs / settings — rows saved; skipped — rows left alone because the store
 *   already holds the same or something newer (or, for a setting, because it
 *   is one this machine keeps for itself).
 */
export function importLegacy(data, ctx) {
  const store = ctx?.store;
  if (!store || typeof store.upsertJobRows !== "function") throw new TypeError("importLegacy needs ctx.store.");
  const log = typeof ctx.log === "function" ? ctx.log : () => {};

  const shape = readShape(data);

  // A row whose stamp is too far in the future loses the stamp and is
  // remembered here, so it only goes in where nothing is stored yet (see the
  // top of this file). A malformed stamp is passed on unchanged, for the
  // store to refuse in its own words.
  const nowMs = toMs(ctx.now);
  const futureRows = new Set();
  const dated = row => {
    if (!noStamp(row.updated_at) && isFarFuture(row.updated_at, nowMs)) {
      futureRows.add(row);
      row.updated_at = undefined;
    }
    return row;
  };

  // Postings already tracked, by what identifies them, for jobs that arrive
  // with no id. Built only when one does.
  let byPosting = null;
  const knownPostings = () => {
    if (!byPosting) {
      byPosting = new Map();
      for (const job of store.listJobs()) {
        if (text(job.link)) byPosting.set(postingIdentity(job.link), job.id);
      }
    }
    return byPosting;
  };

  // A job the way the app holds it → the row the app's sync would have sent:
  // the three columns come off, the rest is the payload.
  function rowFromFlat(job, i) {
    const { id, updated_at, deleted, ...payload } = job;
    if (![payload.company, payload.role, payload.link].some(text)) {
      throw refuse(`Item ${i + 1} in that file does not look like a role (it has no company, role or link), so nothing was imported.`);
    }
    // A role that arrives with no status is one you chose to bring in, so it starts as Saved.
    if (!text(payload.status)) payload.status = "Saved";

    let rowId = typeof id === "number" && Number.isFinite(id) ? String(id) : text(id);
    if (!rowId) {
      // No id (a hand-written list). The id must come out the same on every
      // import or each one would add the role again: a posting already
      // tracked keeps its job, otherwise the id is worked out from the link
      // exactly as the search would, or from the company and role.
      const link = text(payload.link);
      if (link) {
        const key = postingIdentity(link);
        rowId = knownPostings().get(key) || jobIdFor(link);
        knownPostings().set(key, rowId);
      } else {
        rowId = `im-${shortHash(`${text(payload.company)}|${text(payload.role)}`.toLowerCase())}`;
      }
    }
    return { id: rowId, payload, updated_at, deleted: isDeleted(deleted) };
  }

  // Checked up front, before anything is written. What the store itself
  // checks (ids, payloads, timestamps) fails inside the transaction below and
  // rolls it back, which comes to the same thing.
  const jobRows = shape.jobs.map((entry, i) => {
    if (!isPlainObject(entry)) throw refuse(`Item ${i + 1} in that file is not a role, so nothing was imported.`);
    if (Object.hasOwn(entry, "payload")) {
      // Only the four columns: the old database's user_id has no place here.
      return dated({ id: entry.id, payload: objectPayloadOf(entry.payload), updated_at: entry.updated_at, deleted: isDeleted(entry.deleted) });
    }
    return dated(rowFromFlat(entry, i));
  });

  if (shape.weights !== undefined && shape.weights !== null && !isPlainObject(shape.weights)) {
    throw refuse("The \"weights\" in that file are not a set of priorities, so nothing was imported.");
  }
  if (shape.presets !== undefined && shape.presets !== null && !Array.isArray(shape.presets)) {
    throw refuse("The \"presets\" in that file are not a list, so nothing was imported.");
  }

  const count = { jobs: 0, settings: 0, skipped: 0 };

  // One setting, through last-write-wins. With no stamp of its own it is
  // written (stamped now) only if it differs from what is stored — and with a
  // stamp from the future, only if nothing is stored.
  function putSetting(row) {
    if (noStamp(row.updated_at)) {
      const stored = typeof row.key === "string" && row.key ? store.getSettingRow(row.key) : null;
      if (stored && (futureRows.has(row) || sameJson(stored.payload, row.payload))) { count.skipped++; return; }
    }
    if (store.putSettingRow(row).applied) count.settings++;
    else count.skipped++;
  }

  store.transaction(() => {
    // ── Jobs ──
    const batch = [];
    for (const row of jobRows) {
      if (noStamp(row.updated_at) && (typeof row.id === "string" || typeof row.id === "number")) {
        const stored = store.getJobRow(row.id);
        if (stored && (futureRows.has(row) || (stored.deleted === row.deleted && sameJson(stored.payload, row.payload)))) {
          count.skipped++;
          continue;
        }
      }
      batch.push(row);
    }
    const written = store.upsertJobRows(batch);
    count.jobs += written.applied.length;
    count.skipped += written.skipped.length;

    // ── Settings rows ──
    for (const row of shape.settings) {
      if (isPlainObject(row) && LOCAL_ONLY.has(row.key)) {
        log(`Import: left out the "${row.key}" setting — that one belongs to this computer and is never taken from a file.`);
        count.skipped++;
        continue;
      }
      // Not an object, no key, no payload: the store says so and the transaction rolls back.
      // The setup row is read into shape before it is compared or stored, so a
      // second import of the same file still finds "nothing changed".
      putSetting(isPlainObject(row)
        ? dated({ key: row.key, payload: row.key === SETUP_KEY && row.payload !== undefined ? readSetup(objectPayloadOf(row.payload)) : row.payload, updated_at: row.updated_at })
        : row);
    }

    // ── The export's weights and presets, in the rows the app syncs them as ──
    // ("weights" → { weights }, "weight_presets" → { presets }).
    if (isPlainObject(shape.weights)) putSetting({ key: "weights", payload: { weights: shape.weights } });

    if (Array.isArray(shape.presets)) {
      // Merged by name: a preset in the file
      // replaces the weights of the stored one with that name or is added;
      // presets only the store has are kept.
      const stored = store.getSetting("weight_presets");
      const current = isPlainObject(stored) && Array.isArray(stored.presets) ? stored.presets.filter(isPlainObject) : [];
      const merged = current.map(p => ({ ...p }));
      for (const preset of shape.presets) {
        if (!isPlainObject(preset) || !isPlainObject(preset.weights)) continue;
        const name = text(preset.name).replace(/\s+/g, " ").slice(0, PRESET_NAME_MAX);
        if (!name) continue;
        const at = merged.findIndex(p => text(p.name).toLowerCase() === name.toLowerCase());
        if (at >= 0) merged[at] = { ...merged[at], weights: preset.weights };
        // The old import gave every preset an id. One worked out from the
        // name is the same on every import, so a second one changes nothing.
        else merged.push({ ...preset, name, id: text(preset.id) || `pr-${shortHash(name.toLowerCase())}` });
      }
      const next = merged.slice(0, MAX_PRESETS);
      // A file with no presets must not create an empty row (the app does not either).
      if (next.length || stored) putSetting({ key: "weight_presets", payload: { ...(isPlainObject(stored) ? stored : {}), presets: next } });
    }
  });

  if (futureRows.size) {
    log(`Import: ${plural(futureRows.size, "entry", "entries")} carried a time more than a day in the future, which no real edit has. ` +
      "Those not here yet were saved stamped now; those already here were left as they were.");
  }
  log(`Import: saved ${plural(count.jobs, "role")} and ${plural(count.settings, "setting")}; ` +
    `${count.skipped} already up to date.`);
  return { jobs: count.jobs, settings: count.settings, skipped: count.skipped, format: shape.format };
}

// ── A setup file (the import command's --setup) ─────────────────────────────
//
// Someone moving to Job Hound with a setup already worked out (their own, or
// one kept beside their other files) hands it over as a file. Unlike a row in
// a dump, which is repaired, a file is checked strictly: it was written for
// this purpose, so a mistake in it is something to fix, not to guess around.
// It is marked finished (done: true) because it is a whole setup, and the app
// would otherwise open the walk-through over it; `skipped` goes with it, as a
// setup that was given is not one that was passed over.

/**
 * A parsed setup file → the setup to store, or throws a sentence naming the file.
 * @param {unknown} data     the file's contents, parsed
 * @param {string} shownAs   the file as the person typed it, for the sentence
 */
export function setupFromFile(data, shownAs) {
  const checked = checkSetup(data);
  if (!checked.ok) throw refuse(`The setup file ${shownAs} cannot be used: ${checked.error}`);
  return { ...checked.setup, done: true, skipped: false };
}

/**
 * Write a setup as the server's own write: stamped now and after whatever is
 * stored, so it lands even over a row a fast clock saved, and every open app
 * takes it. A setup that is already exactly this is left alone, stamp and all,
 * so running the import twice writes nothing the second time.
 * @param {object} setup  from setupFromFile; checked again, so nothing unchecked is ever stored
 * @param {{store: object}} ctx
 * @returns {boolean}  true when it was written
 */
export function importSetup(setup, ctx) {
  const store = ctx?.store;
  if (!store || typeof store.setSetting !== "function") throw new TypeError("importSetup needs ctx.store.");
  const checked = checkSetup(setup);
  if (!checked.ok) throw refuse(checked.error);
  const stored = store.getSettingRow(SETUP_KEY);
  if (stored && sameJson(stored.payload, checked.setup)) return false;
  store.setSetting(SETUP_KEY, checked.setup);
  return true;
}
