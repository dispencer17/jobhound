// The data store: every read and write of the local database goes through here.
//
// SHAPE
// Jobs are rows {id, payload, updated_at, deleted}; settings are rows
// {key, payload, updated_at}. That is Supabase's shape, kept on purpose so the
// app's sync code carries over. Payloads are JSON text in the database and
// plain parsed objects on this side of the boundary.
//
// LAST WRITE WINS
// A row arriving from a client is applied only when its updated_at is
// STRICTLY newer than the stored one. Equal is skipped: that is a client
// seeing its own write come back, and re-applying it would bounce a change
// event between devices forever. A client's stamp more than a day ahead of
// this computer's clock is replaced by now before it is judged (isFarFuture):
// this is the one place that rule lives.
//
// EVENTS
// The store is an EventEmitter. "job" and "setting" carry the row that was
// written, and are emitted only AFTER the write is committed — a listener
// (the SSE hub) must never tell a phone about a change that could still be
// rolled back.
import { EventEmitter } from "node:events";

const CACHE_TABLES = new Set(["metros", "companies"]);

const isPlainObject = v => v !== null && typeof v === "object" && !Array.isArray(v);
const idText = v => (typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : "");

// A caller's mistake in the data it sent (not a bug in the store). `status`
// lets the HTTP layer answer 400 without knowing anything about rows.
function invalid(message) {
  const err = new Error(message);
  err.code = "INVALID_ROW";
  err.status = 400;
  return err;
}

const TIME = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i;

/**
 * Any timestamp a client or an old export may send → "2026-12-08T10:00:00.000Z",
 * or null when it is not a timestamp.
 *
 * WHY ONE FORM: the app compares updated_at values as TEXT. The old Supabase
 * project hands out "…10:00:00.123456+00:00", browsers write "…10:00:00.123Z";
 * as text those do not sort by time ("+" sorts before "Z"). Stored in one
 * form, text order and time order are the same thing, here and in the app.
 * A time with no zone is read as UTC, never as this machine's local time, so
 * the same export imports identically everywhere.
 */
export function canonicalTime(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value !== "string") return null;
  const m = TIME.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d, h = "00", mi = "00", s = "00", frac = "", zone = "Z"] = m;
  // Date.parse rolls a day that is not on the calendar into the next month
  // ("02-30" becomes March 2nd). That is a damaged stamp, not a time, and
  // guessing would let it win or lose last-write-wins by accident. Day 0 of
  // the next month is the last day of this one; years repeat every 400.
  if (Number(d) > new Date(Date.UTC(2000 + (Number(y) % 400), Number(mo), 0)).getUTCDate()) return null;
  let offset = zone.toUpperCase();
  if (offset !== "Z") {
    const digits = offset.slice(1).replace(":", "");
    offset = `${offset[0]}${digits.slice(0, 2)}:${digits.slice(2, 4) || "00"}`;
  }
  const ms = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s}.${frac.padEnd(3, "0").slice(0, 3)}${offset}`);
  if (Number.isNaN(ms)) return null;
  const iso = new Date(ms).toISOString();
  return iso.length === 24 ? iso : null;        // years outside 0000–9999 would break text ordering
}

// How far ahead of this computer's clock a stamp may be and still count as a
// real time: a device whose clock or time zone is set wrong is hours out,
// never days.
export const FUTURE_SLACK_MS = 24 * 60 * 60 * 1000;

/**
 * True when `stamp` (any form canonicalTime reads) is more than
 * FUTURE_SLACK_MS ahead of `now` (a Date, milliseconds, or a function giving
 * either). Not a timestamp at all → false: that is a different mistake.
 *
 * WHY: last-write-wins keeps whichever row has the later stamp. A row stamped
 * next month, from a phone with a broken clock or a hand-edited file, would
 * win against every real edit until that date came round, and each change the
 * user made to it would be silently refused.
 */
export function isFarFuture(stamp, now = () => new Date()) {
  const at = canonicalTime(stamp);
  if (!at) return false;
  const clock = typeof now === "function" ? now() : now;
  const nowMs = clock instanceof Date ? clock.getTime() : Number(clock);
  return Number.isFinite(nowMs) && Date.parse(at) > nowMs + FUTURE_SLACK_MS;
}

/**
 * @param {import("node:sqlite").DatabaseSync} db  from core/db.mjs
 * @param {{now?: () => Date, log?: (line: string) => void}} [opts]
 */
export function createStore(db, { now = () => new Date(), log = line => console.error(line) } = {}) {
  const store = new EventEmitter();
  const nowIso = () => new Date(now()).toISOString();

  // ── Transactions and events ──────────────────────────────────────────────
  // Every write runs inside tx(). The outermost call is a real transaction;
  // a store call made from inside another one (updateSetting's function may
  // write other rows) becomes a savepoint in it. Events wait in `pending` and
  // are only announced once the outermost transaction has committed.
  let depth = 0;
  let pending = [];

  function announce(type, row) {
    // Listeners are called one by one rather than through emit(): the row is
    // already committed, so a listener that throws must not make the caller
    // think the write failed, and must not stop the listeners after it.
    for (const listener of store.rawListeners(type)) {
      try { listener.call(store, row); }
      catch (err) { log(`store: a "${type}" listener failed: ${err?.message || err}`); }
    }
  }

  function tx(fn) {
    // db.isTransaction covers a caller that opened its own transaction on the
    // same connection; we cannot know when that one commits, so its events
    // are announced when our part of it is done.
    const outermost = depth === 0 && !db.isTransaction;
    const savepoint = `store_${depth}`;
    const mark = pending.length;
    db.exec(outermost ? "BEGIN IMMEDIATE" : `SAVEPOINT ${savepoint}`);
    depth++;
    let result;
    try {
      result = fn();
      db.exec(outermost ? "COMMIT" : `RELEASE ${savepoint}`);
    } catch (err) {
      pending.length = mark;      // nothing written here happened; announce none of it
      try { db.exec(outermost ? "ROLLBACK" : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`); }
      catch { /* SQLite may already have rolled back (disk full, busy) */ }
      throw err;
    } finally {
      depth--;
    }
    if (depth === 0) {
      const ready = pending;
      pending = [];
      for (const [type, row] of ready) announce(type, row);
    }
    return result;
  }

  // The stamp for a write the SERVER makes (a pipeline, the scheduler): now,
  // but always strictly after what is stored. Clients keep a row only if it
  // is newer than their copy, so if a phone with a fast clock wrote 10:05 and
  // the server then wrote "10:00", every client would ignore the server's
  // change for good. The same rule keeps two writes in one millisecond apart.
  function stampAfter(stored) {
    const stamp = nowIso();
    const prev = stored ? canonicalTime(stored) : null;
    if (!prev || prev < stamp) return stamp;
    // One past the last instant of year 9999 prints as "+010000-…", which
    // sorts before every real stamp as text and is never read back as a time.
    // Nothing can be later than that stored stamp, so it is kept as it is.
    const next = new Date(Date.parse(prev) + 1).toISOString();
    return next.length === 24 ? next : prev;
  }

  // The stamp a row from a CLIENT (or an import) is judged and stored with:
  // its own, or now when it has none. One from more than a day ahead is no
  // real time (see isFarFuture), so it is replaced by now: the edit is taken
  // as made now, and the row handed back carries that stamp, so the client
  // adopts it instead of keeping one that would lock the row.
  const clientStamp = given => (!given || isFarFuture(given, now) ? nowIso() : given);

  // The last-write-wins test. Both sides are in canonical form, so comparing
  // the text compares the instants. A stored stamp that is somehow not a
  // timestamp loses to anything, which lets a good write repair the row.
  const isNewer = (incoming, stored) => incoming > (canonicalTime(stored) || "");

  // A transaction cannot wait: the database stays locked for as long as the
  // function runs, so one that returns a promise is refused outright.
  function refuseAsync(returned, name) {
    if (returned && typeof returned.then === "function") {
      returned.then(undefined, () => {});     // its failure, if any, is not ours to report
      throw new TypeError(`${name}'s function must not be async (it returned a promise): the database is locked while it runs.`);
    }
    return returned;
  }

  const toJson = (value, what) => {
    const text = JSON.stringify(value);
    if (text === undefined) throw invalid(`${what} needs a payload that can be stored as JSON.`);
    return text;
  };

  // A payload that will not parse (a half-written row, a hand edit) must not
  // take a whole list down with it: the caller gets `undefined`, skips that
  // row, and the log says which one.
  function parseStored(text, what) {
    try { return JSON.parse(text); }
    catch (err) { log(`store: skipped ${what} — its stored JSON is corrupt (${err.message})`); return undefined; }
  }

  /**
   * Run several store writes as one: all of them are saved, or none, and
   * their events are announced together afterwards. `fn` must be synchronous.
   */
  store.transaction = fn => {
    if (typeof fn !== "function") throw new TypeError("transaction needs a function.");
    return tx(() => refuseAsync(fn(), "transaction"));
  };

  // ── Statements ───────────────────────────────────────────────────────────
  const q = {
    jobAll: db.prepare("SELECT id, payload, updated_at, deleted FROM jobs ORDER BY rowid"),
    jobLive: db.prepare("SELECT id, payload, updated_at, deleted FROM jobs WHERE deleted = 0 ORDER BY rowid"),
    jobOne: db.prepare("SELECT id, payload, updated_at, deleted FROM jobs WHERE id = ?"),
    jobStamp: db.prepare("SELECT updated_at FROM jobs WHERE id = ?"),
    jobPut: db.prepare(`INSERT INTO jobs (id, payload, updated_at, deleted) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at, deleted = excluded.deleted`),

    setAll: db.prepare("SELECT key, payload, updated_at FROM settings ORDER BY rowid"),
    setOne: db.prepare("SELECT key, payload, updated_at FROM settings WHERE key = ?"),
    setPut: db.prepare(`INSERT INTO settings (key, payload, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`),

    devAdd: db.prepare("INSERT INTO devices (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)"),
    devOne: db.prepare("SELECT id, name, created_at, last_seen_at, revoked FROM devices WHERE id = ?"),
    devByHash: db.prepare("SELECT id, name, created_at, last_seen_at, revoked FROM devices WHERE token_hash = ? AND revoked = 0"),
    devAll: db.prepare("SELECT id, name, created_at, last_seen_at, revoked FROM devices ORDER BY created_at, rowid"),
    devTouch: db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?"),
    devRevoke: db.prepare("UPDATE devices SET revoked = 1 WHERE id = ? AND revoked = 0"),

    taskPut: db.prepare(`INSERT INTO tasks (id, kind, state, job_id, json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, state = excluded.state, job_id = excluded.job_id,
        json = excluded.json, created_at = excluded.created_at, updated_at = excluded.updated_at`),
    taskAll: db.prepare("SELECT id, kind, state, job_id, json, created_at, updated_at FROM tasks ORDER BY created_at, rowid"),
    taskCreated: db.prepare("SELECT created_at FROM tasks WHERE id = ?"),
    taskDel: db.prepare("DELETE FROM tasks WHERE id = ?"),

    metaGet: db.prepare("SELECT value FROM meta WHERE key = ?"),
    metaPut: db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
  };
  // The cache table name is spliced into SQL, so it only ever comes from the
  // fixed list above — never from a caller's string.
  const cacheQ = {};
  for (const table of CACHE_TABLES) {
    cacheQ[table] = {
      get: db.prepare(`SELECT payload, researched_at FROM ${table} WHERE key = ?`),
      put: db.prepare(`INSERT INTO ${table} (key, payload, researched_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET payload = excluded.payload, researched_at = excluded.researched_at`)
    };
  }

  // ── Jobs ─────────────────────────────────────────────────────────────────
  function jobRow(raw) {
    const payload = parseStored(raw.payload, `job "${raw.id}"`);
    if (payload === undefined) return null;
    if (!isPlainObject(payload)) { log(`store: skipped job "${raw.id}" — its stored payload is not an object`); return null; }
    return { id: raw.id, payload, updated_at: raw.updated_at, deleted: Boolean(raw.deleted) };
  }

  // Check a whole batch before writing any of it, so a bad row never leaves
  // half a batch behind.
  function checkJobRow(row, i) {
    if (!isPlainObject(row)) throw invalid(`Job row ${i + 1} is not an object.`);
    const id = idText(row.id);
    if (!id) throw invalid(`Job row ${i + 1} has no id.`);
    if (!isPlainObject(row.payload)) throw invalid(`Job row "${id}" needs a payload object.`);
    const missing = row.updated_at === undefined || row.updated_at === null || row.updated_at === "";
    const updated_at = missing ? null : canonicalTime(row.updated_at);
    if (!missing && !updated_at) throw invalid(`Job row "${id}" has an updated_at that is not a timestamp.`);
    const json = toJson(row.payload, `Job row "${id}"`);
    // What matters is what gets STORED. A Date, or anything with its own
    // toJSON, is an object here but text or a list in the database — and
    // jobRow() would then hide that row from every list for good.
    if (!json.startsWith("{")) throw invalid(`Job row "${id}" needs a payload object.`);
    return { id, json, updated_at, deleted: row.deleted ? 1 : 0 };
  }

  // `serverWrite` rows are stamped by stampAfter() instead of carrying a time.
  function writeJobRows(checked, { force, serverWrite }) {
    return tx(() => {
      const applied = [];
      const skipped = [];
      for (const r of checked) {
        const stored = q.jobStamp.get(r.id);
        const updated_at = serverWrite ? stampAfter(stored?.updated_at) : clientStamp(r.updated_at);
        if (stored && !force && !isNewer(updated_at, stored.updated_at)) { skipped.push(r.id); continue; }
        q.jobPut.run(r.id, r.json, updated_at, r.deleted);
        // Built from the stored text, so what is announced is exactly what a
        // later read returns, and shares nothing with the caller's object.
        const row = { id: r.id, payload: JSON.parse(r.json), updated_at, deleted: Boolean(r.deleted) };
        applied.push(row);
        pending.push(["job", row]);
      }
      return { applied, skipped };
    });
  }

  store.listJobRows = ({ includeDeleted = true } = {}) =>
    (includeDeleted ? q.jobAll : q.jobLive).all().map(jobRow).filter(Boolean);

  store.getJobRow = id => {
    const raw = q.jobOne.get(idText(id));
    return raw ? jobRow(raw) : null;
  };

  /** Rows from a client or an import. → { applied: [row], skipped: [id] } */
  store.upsertJobRows = (rows, { force = false } = {}) => {
    if (!Array.isArray(rows)) throw invalid("upsertJobRows needs an array of rows.");
    return writeJobRows(rows.map(checkJobRow), { force, serverWrite: false });
  };

  /** Live jobs in the app's flat shape. The row's own id/updated_at/deleted win over anything in the payload. */
  store.listJobs = () => store.listJobRows({ includeDeleted: false }).map(r => {
    const columns = { id: r.id, updated_at: r.updated_at, deleted: r.deleted };
    // Columns first for a readable key order, and again last so they win.
    // Spread, not Object.assign: assign would run the "__proto__" setter for a
    // payload key of that name and swap the job's prototype, so fields nobody
    // stored would appear on it. Spread copies it as the plain key it is.
    return { ...columns, ...r.payload, ...columns };
  });

  /** Jobs in the app's flat shape, written by the server itself (pipelines). Stamped now, always applied. */
  store.upsertJobs = jobs => {
    if (!Array.isArray(jobs)) throw invalid("upsertJobs needs an array of jobs.");
    const checked = jobs.map((job, i) => {
      if (!isPlainObject(job)) throw invalid(`Job ${i + 1} is not a job object.`);
      // Same split the app's sync makes: the three columns come off, the rest is the payload.
      const { id, updated_at: _ignored, deleted, ...payload } = job;
      return checkJobRow({ id, payload, deleted }, i);
    });
    return writeJobRows(checked, { force: true, serverWrite: true });
  };

  // ── Settings ─────────────────────────────────────────────────────────────
  function settingRow(raw) {
    const payload = parseStored(raw.payload, `setting "${raw.key}"`);
    return payload === undefined ? null : { key: raw.key, payload, updated_at: raw.updated_at };
  }

  const checkKey = key => {
    if (typeof key !== "string" || !key) throw invalid("A setting needs a key.");
    return key;
  };

  function writeSetting(key, json, updated_at) {
    q.setPut.run(key, json, updated_at);
    const row = { key, payload: JSON.parse(json), updated_at };
    pending.push(["setting", row]);
    return row;
  }

  store.listSettingRows = () => q.setAll.all().map(settingRow).filter(Boolean);

  store.getSettingRow = key => {
    const raw = q.setOne.get(String(key));
    return raw ? settingRow(raw) : null;
  };

  /** The payload, or `fallback` when the row is absent, corrupt, or holds null. */
  store.getSetting = (key, fallback = null) => store.getSettingRow(key)?.payload ?? fallback;

  /** A setting row from a client or an import. → { applied, row } — `row` is what is stored afterwards. */
  store.putSettingRow = (row, { force = false } = {}) => {
    if (!isPlainObject(row)) throw invalid("A setting row must be an object.");
    const key = checkKey(row.key);
    if (row.payload === undefined) throw invalid(`Setting "${key}" needs a payload.`);
    const json = toJson(row.payload, `Setting "${key}"`);
    const missing = row.updated_at === undefined || row.updated_at === null || row.updated_at === "";
    const given = missing ? null : canonicalTime(row.updated_at);
    if (!missing && !given) throw invalid(`Setting "${key}" has an updated_at that is not a timestamp.`);
    return tx(() => {
      const stored = q.setOne.get(key);
      const updated_at = clientStamp(given);
      if (stored && !force && !isNewer(updated_at, stored.updated_at)) return { applied: false, row: settingRow(stored) };
      return { applied: true, row: writeSetting(key, json, updated_at) };
    });
  };

  /** A write by the server itself: stamped now, always applied. → the row */
  store.setSetting = (key, payload) => {
    checkKey(key);
    if (payload === undefined) throw invalid(`Setting "${key}" needs a payload.`);
    const json = toJson(payload, `Setting "${key}"`);
    return tx(() => writeSetting(key, json, stampAfter(q.setOne.get(key)?.updated_at)));
  };

  /**
   * Read-modify-write as one step. `fn(current)` returns the new payload, or
   * edits `current` in place and returns nothing. → the row
   *
   * WHY A TRANSACTION: several pipelines append to the same rows (decisions,
   * agent_log). With a separate read and write, two of them finishing together
   * would each read the old list and the second write would erase the first.
   * BEGIN IMMEDIATE takes the write lock BEFORE the read, so the second one
   * waits and then reads what the first one wrote.
   */
  store.updateSetting = (key, fn, fallback = {}) => {
    checkKey(key);
    if (typeof fn !== "function") throw new TypeError("updateSetting needs a function.");
    return tx(() => {
      const stored = q.setOne.get(key);
      const parsed = stored ? parseStored(stored.payload, `setting "${key}"`) : undefined;
      // A copy of the fallback: fn may edit what it is given, and the caller's
      // default object must not change under them.
      const current = parsed ?? structuredClone(fallback);
      const returned = refuseAsync(fn(current), "updateSetting");
      const next = returned === undefined ? current : returned;
      return writeSetting(key, toJson(next, `Setting "${key}"`), stampAfter(stored?.updated_at));
    });
  };

  // ── Caches: research done once per metro / per employer ──────────────────
  const cacheFor = table => {
    if (!CACHE_TABLES.has(table)) throw new TypeError(`Unknown cache table "${table}" (expected "metros" or "companies").`);
    return cacheQ[table];
  };
  const cacheKey = key => {
    if (typeof key !== "string" || !key) throw new TypeError("A cache entry needs a key.");
    return key;
  };

  /** → { payload, researched_at } | null. The caller decides how old is too old. */
  store.getCache = (table, key) => {
    const raw = cacheFor(table).get.get(cacheKey(key));
    if (!raw) return null;
    const payload = parseStored(raw.payload, `${table} cache entry "${key}"`);
    return payload === undefined ? null : { payload, researched_at: raw.researched_at };
  };

  store.putCache = (table, key, payload) => {
    const statements = cacheFor(table);
    cacheKey(key);
    const json = toJson(payload, `The ${table} cache entry "${key}"`);
    const researched_at = nowIso();
    tx(() => statements.put.run(key, json, researched_at));
    return { payload: JSON.parse(json), researched_at };
  };

  // ── Devices (http/auth.mjs owns what these mean) ─────────────────────────
  // token_hash goes in and is searched by, but never comes back out: nothing
  // needs to read it, so no route can leak it by returning a device as-is.
  const device = raw => ({
    id: raw.id, name: raw.name, created_at: raw.created_at, last_seen_at: raw.last_seen_at ?? null, revoked: Boolean(raw.revoked)
  });

  store.addDevice = dev => {
    if (!isPlainObject(dev)) throw new TypeError("addDevice needs a device object.");
    const id = idText(dev.id);
    if (!id) throw new TypeError("A device needs an id.");
    if (typeof dev.token_hash !== "string" || !dev.token_hash) throw new TypeError("A device needs a token hash.");
    tx(() => q.devAdd.run(id, String(dev.name ?? ""), dev.token_hash, nowIso()));
    return device(q.devOne.get(id));
  };

  /** A revoked device is never found, so a revoked cookie fails even if the caller forgets to check `revoked`. */
  store.findDeviceByHash = hash => {
    if (typeof hash !== "string" || !hash) return null;
    const raw = q.devByHash.get(hash);
    return raw ? device(raw) : null;
  };

  store.listDevices = ({ includeRevoked = false } = {}) =>
    q.devAll.all().map(device).filter(d => includeRevoked || !d.revoked);

  store.touchDevice = id => tx(() => q.devTouch.run(nowIso(), idText(id)).changes > 0);

  /** → true when a device was revoked by this call. The row is kept so its id cannot be paired again by accident. */
  store.revokeDevice = id => tx(() => q.devRevoke.run(idText(id)).changes > 0);

  // ── Task rows (tasks/engine.mjs owns what these mean) ────────────────────
  store.saveTask = (id, task) => {
    const taskId = idText(id);
    if (!taskId) throw new TypeError("A task needs an id.");
    if (!isPlainObject(task)) throw new TypeError("saveTask needs the task's fields.");
    if (typeof task.kind !== "string" || !task.kind) throw new TypeError(`Task "${taskId}" needs a kind.`);
    if (typeof task.state !== "string" || !task.state) throw new TypeError(`Task "${taskId}" needs a state.`);
    // `json` may arrive as an object or as already-serialised text. Text is
    // checked here so a bad string fails at the writer, not at the next start.
    let json;
    if (typeof task.json === "string") {
      try { JSON.parse(task.json); } catch { throw new TypeError(`Task "${taskId}" has json text that is not valid JSON.`); }
      json = task.json;
    } else {
      json = JSON.stringify(task.json);
      if (json === undefined) throw new TypeError(`Task "${taskId}" needs its json.`);
    }
    const stamp = nowIso();
    tx(() => {
      // A task is saved many times while it runs. A save that does not say
      // when the task was created must keep the time already stored, or the
      // task would jump to the end of the oldest-first list on every save.
      const created_at = task.created_at || q.taskCreated.get(taskId)?.created_at || stamp;
      q.taskPut.run(taskId, task.kind, task.state, task.job_id ? String(task.job_id) : null, json,
        created_at, task.updated_at || stamp);
    });
  };

  /** → [{id, kind, state, job_id, json (parsed), created_at, updated_at}], oldest first. */
  store.loadTasks = () => {
    const out = [];
    for (const raw of q.taskAll.all()) {
      const json = parseStored(raw.json, `task "${raw.id}"`);
      if (json === undefined) continue;
      out.push({ id: raw.id, kind: raw.kind, state: raw.state, job_id: raw.job_id ?? null, json, created_at: raw.created_at, updated_at: raw.updated_at });
    }
    return out;
  };

  store.deleteTask = id => tx(() => q.taskDel.run(idText(id)).changes > 0);

  // ── Meta: small strings the server keeps for itself ──────────────────────
  store.getMeta = key => q.metaGet.get(String(key))?.value ?? null;

  store.setMeta = (key, value) => {
    if (typeof key !== "string" || !key) throw new TypeError("A meta entry needs a key.");
    if (value === undefined || value === null) throw new TypeError(`Meta "${key}" needs a value.`);
    tx(() => q.metaPut.run(key, String(value)));
  };

  return store;
}
