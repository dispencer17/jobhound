#!/usr/bin/env node
// One-time move from the old Supabase project into the local data folder.
//
// It signs in as the user (the same password sign-in the old app used), reads
// that user's jobs and settings rows and every file in their folder of the
// "documents" storage bucket, and hands them to the local store and the
// documents store.
//
// READ-ONLY, ENFORCED IN CODE
// Every request goes through one function, and that function refuses anything
// but a GET — with exactly two exceptions, because the old project's API
// spells two reads as POST: the sign-in and the storage listing. Nothing here
// can change or delete anything in the old project, whatever a later edit to
// this file tries to send.
//
// SECRETS NEVER REACH THE OUTPUT
// The public key, the login, the password and the tokens the sign-in returns
// are cut out of every line that is logged and every error that is thrown,
// even if the old project quotes them back in an error of its own. What is
// printed is counts and document names.
//
// SAFE TO RUN TWICE
// Rows go through last-write-wins (import/legacy.mjs), and a document already
// here and not older than the old project's copy is not fetched again.
//
// A SETUP FILE CAN COME ALONG (--setup <file>)
// With either way of importing (signing in, or --from-folder), a setup file
// is read and checked first, before any sign-in and before the data folder is
// touched, so a mistake in it costs nothing. It is written before the rest of
// the import, marked finished (import/legacy.mjs setupFromFile).
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

import { importLegacy, setupFromFile, importSetup } from "./legacy.mjs";
import { resolvePaths, ensurePaths } from "../core/paths.mjs";
import { openDb, closeDb } from "../core/db.mjs";
import { createStore } from "../core/store.mjs";
import { createDocuments } from "../core/documents.mjs";
import { MAX_DOCUMENT_BYTES } from "../http/routes/documents.mjs";

const BUCKET = "documents";
const SIGN_IN = "/auth/v1/token?grant_type=password";
const LIST = `/storage/v1/object/list/${BUCKET}`;

const MAX_DEPTH = 8;            // folders inside folders; the app only ever made tailored/<role>/
const MAX_DOCUMENTS = 5000;     // a listing that never ends must not run for ever
const REQUEST_MS = 120000;

const isPlainObject = v => v !== null && typeof v === "object" && !Array.isArray(v);

// One document may be no larger than an upload in the app. The listing's
// size can be wrong, so the download itself is also read only that far:
// reading it whole first would hold all of it in memory, however large.
const tooLarge = () => Object.assign(
  new Error(`it is larger than the ${MAX_DOCUMENT_BYTES / (1024 * 1024)} MB Job Hound takes for one document`),
  { tooLarge: true });

async function readCapped(res, limit) {
  const declared = Number(res.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    try { await res.body?.cancel(); } catch { /* already closed */ }
    throw tooLarge();
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      try { await reader.cancel(); } catch { /* already closed */ }
      throw tooLarge();
    }
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts, size);
}
const text = v => (typeof v === "string" ? v.trim() : "");
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ── Names this computer can hold ───────────────────────────────────────────
// The old bucket accepts names the local documents store refuses (a colon, a
// question mark, a trailing dot — see core/documents.mjs). Such a document is
// saved under the nearest safe name instead of being left behind, and the
// same rule is applied to the paths remembered in settings, so they still
// point at the file.
// The same list core/documents.mjs refuses (superscript digits included:
// Windows treats "COM¹" as a port too).
const RESERVED = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$|clock\$)$/i;

const MAX_NAME = 200;

function safeSegment(name) {
  let safe = String(name ?? "").replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, "-");
  if (safe.length > MAX_NAME) {
    // Shortened keeping the extension, so a Word file is still a .docx. The
    // cut part is trimmed again (it may now end in a space) and made
    // well-formed (the cut may have split an emoji in two).
    const dot = safe.lastIndexOf(".");
    const ext = dot > 0 && safe.length - dot <= 16 ? safe.slice(dot) : "";
    safe = safe.slice(0, MAX_NAME - ext.length).toWellFormed().replace(/[\s.]+$/, "") + ext;
  }
  safe = safe.toWellFormed().replace(/^\s+|[\s.]+$/g, "");
  if (/^\.jh-tmp-/i.test(safe) || RESERVED.test(safe.split(".")[0].replace(/[\s.]+$/, ""))) safe = `_${safe}`;
  return safe;
}

/** "tailored/x/Cover: A?.docx" → "tailored/x/Cover- A-.docx", or "" when no usable name is left. */
function localPath(remoteRel) {
  const segments = String(remoteRel).split("/").map(safeSegment);
  return segments.length && segments.every(Boolean) ? segments.join("/") : "";
}

// The app remembers where each tailored document is, in the `applications`
// setting, as "<user id>/tailored/<folder>/<file>". Locally there is one user and no such folder, so those paths
// lose their first part exactly as the documents themselves do.
function withoutUserFolder(value, userId) {
  if (Array.isArray(value)) return value.map(v => withoutUserFolder(v, userId));
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    if (key === "path" && typeof v === "string" && v.startsWith(`${userId}/`)) {
      out[key] = localPath(v.slice(userId.length + 1)) || v;
    } else {
      out[key] = withoutUserFolder(v, userId);
    }
  }
  return out;
}

// Settings rows that name documents, made to name them as they are saved
// here: `applications` holds full paths (above); `apply_prefs.sources` holds
// the file names of the resume and CV the user picked, which
// change only when the name had to be made safe. Everything else is as sent.
function localSettingRow(row, userId) {
  if (row.key === "applications") return { ...row, payload: withoutUserFolder(row.payload, userId) };
  if (row.key === "apply_prefs" && isPlainObject(row.payload) && isPlainObject(row.payload.sources)) {
    const sources = { ...row.payload.sources };
    for (const [kind, name] of Object.entries(sources)) {
      if (typeof name === "string" && name) sources[kind] = safeSegment(name) || name;
    }
    return { ...row, payload: { ...row.payload, sources } };
  }
  return row;
}

/**
 * Pull one user's data out of the old project.
 *
 * @param {object} o
 * @param {string} o.url        the old project's address (https://<project>.supabase.co)
 * @param {string} o.anonKey    its public ("anon") key
 * @param {string} o.email      the sign-in
 * @param {string} o.password
 * @param {typeof fetch} [o.fetch]
 * @param {{store: object, documents: object, log?: Function}} o.ctx  where it all goes
 * @param {(line: string) => void} [o.log]
 * @param {boolean} [o.documents=true]  false leaves the storage bucket alone
 * @param {number} [o.pageSize]      rows asked for per request
 * @param {number} [o.listPageSize]  storage entries asked for per request
 * @returns {Promise<{jobs: number, settings: number, skipped: number,
 *   documents: {found: number, saved: number, unchanged: number, failed: number} | null}>}
 */
export async function importFromSupabase(opts = {}) {
  // Everything that must never be shown. The tokens and the user id are added once known.
  const secrets = new Set();
  const hide = value => {
    if (typeof value !== "string") return;
    for (const v of new Set([value, value.trim()])) {
      if (v.length < 4) continue;
      // Also as it would appear in a web address or inside JSON text, which
      // is how a server or a proxy quoting the request back would show it.
      secrets.add(v);
      secrets.add(JSON.stringify(v).slice(1, -1));
      // Text that is not well-formed (a lone half of an emoji) has no web-address form.
      try { secrets.add(encodeURIComponent(v)); } catch { /* nothing to add */ }
    }
  };
  [opts.anonKey, opts.password, opts.email].forEach(hide);
  const scrub = line => {
    let out = String(line);
    // Longest first: cutting a short secret out of a longer one first would
    // leave the rest of the longer one in pieces that no longer match.
    for (const secret of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(secret).join("[hidden]");
    return out;
  };
  try {
    return await pull(opts, hide, scrub);
  } catch (err) {
    // A new error on purpose: the original may carry the request, and with it
    // the headers, as its cause.
    const clean = new Error(scrub(err?.message || "The import from the old project failed."));
    if (err?.status) clean.status = err.status;
    throw clean;
  }
}

async function pull(opts, hide, scrub) {
  const { ctx, documents: wantDocuments = true, pageSize = 1000, listPageSize = 100 } = opts;
  const fetchImpl = opts.fetch || globalThis.fetch;
  if (!ctx?.store) throw new TypeError("importFromSupabase needs ctx.store.");
  if (wantDocuments && !ctx.documents) throw new TypeError("importFromSupabase needs ctx.documents.");
  const logTo = typeof opts.log === "function" ? opts.log : typeof ctx.log === "function" ? ctx.log : () => {};
  const say = line => logTo(scrub(line));

  const anonKey = text(opts.anonKey);
  const email = text(opts.email);
  const password = typeof opts.password === "string" ? opts.password : "";
  if (!text(opts.url)) throw new Error("The old project's address is missing (supabase_url).");
  if (!anonKey) throw new Error("The old project's public anon key is missing (supabase_anon_key).");
  if (!email) throw new Error("The sign-in email for the old project is missing (login_email).");
  if (!password) throw new Error("The sign-in password for the old project is missing (login_password).");

  let base;
  try { base = new URL(text(opts.url)); }
  catch { throw new Error("The old project's address is not a web address. It should look like https://<project>.supabase.co."); }
  // The password is about to be sent there.
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
  if (base.protocol !== "https:" && !(base.protocol === "http:" && local)) {
    throw new Error("The old project's address must start with https:// — the sign-in is not sent over an unencrypted connection.");
  }
  const origin = base.origin;

  // ── The one door every request leaves through ────────────────────────────
  async function request(method, target, { headers, body, what }) {
    const allowed = method === "GET" || (method === "POST" && (target === SIGN_IN || target === LIST));
    if (!allowed) throw new Error(`Refused to send ${method} ${target.split("?")[0]}: this importer only reads from the old project.`);
    let res;
    try {
      // redirect "error": a redirect would carry the key to wherever it points.
      res = await fetchImpl(origin + target, { method, headers, body, redirect: "error", signal: AbortSignal.timeout(REQUEST_MS) });
    } catch (err) {
      const why = err?.name === "TimeoutError" ? "it took too long to answer" : String(err?.message || err).replace(/[\s.]+$/, "");
      throw new Error(`Could not reach the old project to ${what} (${why}). Check your internet connection and the project address, then try again.`);
    }
    return res;
  }

  // What the old project says went wrong, shortened; scrubbed where it is shown.
  async function reasonOf(res) {
    let detail = "";
    try {
      const raw = (await res.text()).slice(0, 2000);
      try {
        const parsed = JSON.parse(raw);
        detail = text(parsed?.error_description) || text(parsed?.msg) || text(parsed?.message) || text(parsed?.error);
      } catch { detail = raw.trim(); }
    } catch { /* no body to read */ }
    detail = detail.replace(/\s+/g, " ").slice(0, 200).replace(/[\s.]+$/, "");
    return detail ? `${res.status}: ${detail}` : String(res.status);
  }

  // The old project has no "documents" bucket at all: the user never stored
  // a document there. Storage has said so both as a 404 and as a 400 whose
  // body carries statusCode "404"; either way the body names the bucket.
  async function isNoBucket(res) {
    if (res.ok || (res.status !== 400 && res.status !== 404)) return false;
    let body = null;
    try { body = await res.clone().json(); } catch { return false; }
    const said = [body?.error, body?.message, body?.msg].filter(v => typeof v === "string").join(" ");
    return /bucket not found/i.test(said);
  }

  async function jsonOf(res, what) {
    if (!res.ok) throw new Error(`The old project answered ${await reasonOf(res)} when asked to ${what}.`);
    try { return await res.json(); }
    catch { throw new Error(`The old project sent something unreadable when asked to ${what}.`); }
  }

  // ── Sign in ──────────────────────────────────────────────────────────────
  // The session is not signed out afterwards: that would be one more request
  // that is not a read, and the token expires by itself within the hour.
  const signIn = await request("POST", SIGN_IN, {
    headers: { apikey: anonKey, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
    what: "sign in"
  });
  if (!signIn.ok) {
    throw new Error(`The sign-in to the old project was refused (${await reasonOf(signIn)}). ` +
      `Check the email and password: login_email and login_password in the file given after --config, or ${ENV.email} and ${ENV.password}.`);
  }
  let session;
  try { session = await signIn.json(); }
  catch { throw new Error("The old project sent something unreadable in answer to the sign-in."); }
  const token = text(session?.access_token);
  if (!token) throw new Error("The old project accepted the sign-in but sent no access token.");
  hide(token);
  hide(session?.refresh_token);

  // After the sign-in, both headers on everything: the project's API wants
  // its public key and the user's token together.
  const auth = { apikey: anonKey, Authorization: `Bearer ${token}` };
  const getJson = async (target, what) => jsonOf(await request("GET", target, { headers: auth, what }), what);

  let userId = text(session?.user?.id);
  if (!userId) userId = text((await getJson("/auth/v1/user", "look up your account"))?.id);
  // It becomes part of addresses and is cut off the front of document paths,
  // so it has to be the plain id it should be and nothing cleverer.
  if (!/^[0-9a-f][0-9a-f-]{7,63}$/i.test(userId)) throw new Error("The old project did not say which user id signed in, so nothing was imported.");
  hide(userId);
  say("Signed in to the old project.");

  // ── Rows ─────────────────────────────────────────────────────────────────
  // Row Level Security already limits both tables to this user. Pages are
  // asked for until an empty one comes back, not until a short one: the old
  // project caps how many rows one answer holds, and that cap can be lower
  // than what was asked for. Stopping at the first short page would silently
  // leave the rest behind.
  async function readTable(table, orderBy, what) {
    const rows = [];
    for (;;) {
      const page = await getJson(`/rest/v1/${table}?select=*&order=${orderBy}.asc&limit=${pageSize}&offset=${rows.length}`, what);
      if (!Array.isArray(page)) throw new Error(`The old project sent something unexpected when asked to ${what}.`);
      if (!page.length) break;
      rows.push(...page);
      if (rows.length > 200000) throw new Error(`The old project kept sending rows when asked to ${what}; stopped at ${rows.length}.`);
    }
    // Belt and braces: a row that names another owner is not ours to take.
    return rows.filter(r => isPlainObject(r) && (r.user_id === undefined || r.user_id === null || r.user_id === userId));
  }

  const jobRows = await readTable("jobs", "id", "read your roles");
  const settingRows = (await readTable("settings", "key", "read your settings")).map(r => localSettingRow(r, userId));

  // All rows were read before the first is written, and they are written in
  // one transaction: a failure above leaves the local data untouched.
  // Its own lines (the counts, and rows it had reason to leave alone) go to
  // the same log, scrubbed like everything else.
  const rows = importLegacy({ jobs: jobRows, settings: settingRows }, { ...ctx, log: say });

  // ── Documents ────────────────────────────────────────────────────────────
  let docs = null;
  if (wantDocuments) {
    docs = { found: 0, saved: 0, unchanged: 0, failed: 0 };
    const found = [];

    // Always under "<user id>/": the bucket's root lists only a folder named
    // for the user id, with no dates.
    let capped = false;
    let noBucket = false;
    async function listFolder(prefix, depth) {
      const folders = [];
      const seen = new Set();
      const shownAs = prefix.slice(userId.length + 1).replace(/\/$/, "") || "your top folder";
      for (let offset = 0; ; ) {
        if (found.length >= MAX_DOCUMENTS) { capped = true; return; }
        const res = await request("POST", LIST, {
          headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify({ prefix, limit: listPageSize, offset, sortBy: { column: "name", order: "asc" } }),
          what: "list your documents"
        });
        // Only the very first listing can find the bucket missing. The rows
        // are already saved by then, and with no bucket there is simply
        // nothing more to bring over: that is a finished import, not a failure.
        if (depth === 0 && offset === 0 && await isNoBucket(res)) { noBucket = true; return; }
        const page = await jsonOf(res, "list your documents");
        if (!Array.isArray(page)) throw new Error("The old project sent something unexpected when asked to list your documents.");
        let fresh = 0;
        for (const entry of page) {
          const name = entry?.name;
          if (typeof name !== "string" || !name || name.includes("/") || seen.has(name)) continue;
          seen.add(name);
          fresh++;
          // Names starting with a dot are the bucket's own placeholders, not documents.
          if (name.startsWith(".")) continue;
          // A folder is an entry with no id of its own.
          if (entry.id === null || entry.id === undefined) folders.push(name);
          else found.push({ remote: prefix.slice(userId.length + 1) + name, size: Number(entry.metadata?.size), updated_at: entry.updated_at });
        }
        offset += page.length;
        if (page.length < listPageSize) break;
        // A full page with nothing new means the project is not moving past
        // it (it ignored the offset). Asking again would never end — and a
        // page of folders alone never brings the document cap any closer.
        if (!fresh) {
          say(`The old project kept sending the same list for ${shownAs}, so the listing there stopped after ${plural(seen.size, "entry", "entries")}. ` +
            "Some documents may not have come over; run the import again later to pick them up.");
          break;
        }
      }
      if (depth >= MAX_DEPTH) {
        if (folders.length) {
          say(`${plural(folders.length, "folder")} more than ${MAX_DEPTH} levels deep in ${shownAs} ${folders.length === 1 ? "was" : "were"} not looked into, ` +
            "so any documents in them did not come over. The old app never made folders that deep.");
        }
        return;
      }
      for (const folder of folders) await listFolder(`${prefix}${folder}/`, depth + 1);
    }
    await listFolder(`${userId}/`, 0);
    if (noBucket) {
      say("Documents: no documents were found, because the old project has no place for stored documents. Your roles and settings were brought over.");
      return { jobs: rows.jobs, settings: rows.settings, skipped: rows.skipped, documents: docs };
    }
    if (capped) say(`Stopped listing at ${MAX_DOCUMENTS} documents; any beyond that were not brought over.`);
    docs.found = found.length;

    // Local name (in lower case) → the old project's name for it. The bucket
    // tells "Resume.docx" from "resume.docx", and "Cover: A.docx" from
    // "Cover? A.docx"; this computer may hold only one of each pair. Without
    // this the second would be counted "already here" and silently missed.
    const taken = new Map();
    // A name problem stays the same however often the import runs: the user
    // has to rename the document in the old app, or copy it over by hand.
    const nameProblem = why => Object.assign(new Error(why), { lasting: true });
    for (const doc of found) {
      try {
        const rel = localPath(doc.remote);
        if (!rel) throw nameProblem("its name cannot be used on this computer");
        const first = taken.get(rel.toLowerCase());
        if (first !== undefined) throw nameProblem(`on this computer it would have the same name as "${first}", which was brought over instead`);
        taken.set(rel.toLowerCase(), doc.remote);
        // Already here and not older than the old project's copy: leave it.
        // (Without a date from the old project, the same size has to do.)
        const have = ctx.documents.stat(rel);
        const remoteMs = Date.parse(doc.updated_at ?? "");
        if (have && (Number.isFinite(remoteMs) ? Date.parse(have.updated_at) >= remoteMs : have.size === doc.size)) {
          docs.unchanged++;
          continue;
        }
        // Larger than the app takes as an upload: it could not be kept here
        // anyway, and is not downloaded just to be refused.
        if (Number.isFinite(doc.size) && doc.size > MAX_DOCUMENT_BYTES) throw tooLarge();
        const target = `/storage/v1/object/${BUCKET}/${[userId, ...doc.remote.split("/")].map(encodeURIComponent).join("/")}`;
        const res = await request("GET", target, { headers: auth, what: "fetch a document" });
        if (!res.ok) throw new Error(`the old project answered ${await reasonOf(res)}`);
        ctx.documents.put(rel, await readCapped(res, MAX_DOCUMENT_BYTES));
        docs.saved++;
      } catch (err) {
        docs.failed++;
        say(`Could not bring over the document "${doc.remote}": ${String(err?.message || err).replace(/[\s.]+$/, "")}. ` +
          (err?.tooLarge ? "Save a smaller copy and add that to Job Hound by hand."
            : err?.lasting || err?.code === "BAD_DOCUMENT_PATH" ? "Download it from the old app and add it to Job Hound by hand."
              : "Run the import again to retry it."));
      }
    }
    say(`Documents: ${plural(docs.found, "document")} found — ${docs.saved} saved, ${docs.unchanged} already here` +
      `${docs.failed ? `, ${docs.failed} could not be fetched` : ""}.`);
  }

  return { jobs: rows.jobs, settings: rows.settings, skipped: rows.skipped, documents: docs };
}

/**
 * Copy the Word and PDF originals at the top of a folder on this computer
 * (a folder of resumes, say) into the documents store. Only that level: the
 * folders inside hold tailored copies, not originals. The folder itself is
 * only read.
 *
 * @param {{dir: string, ctx: {documents: object}, log?: (line: string) => void}} o
 * @returns {{found: number, saved: number, unchanged: number, failed: number}}
 */
export function importFromFolder({ dir, ctx, log } = {}) {
  if (!ctx?.documents) throw new TypeError("importFromFolder needs ctx.documents.");
  const say = typeof log === "function" ? log : typeof ctx.log === "function" ? ctx.log : () => {};
  if (!text(dir)) throw new Error("Say which folder to copy documents from: --from-folder <folder>.");
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (err) { throw new Error(`That folder could not be opened (${err?.code || "unknown error"}). Check the path given after --from-folder.`); }

  const count = { found: 0, saved: 0, unchanged: 0, failed: 0 };
  for (const entry of entries) {
    // "~$Resume.docx" is the lock file Word leaves beside an open document.
    if (!entry.isFile() || !/\.(docx|pdf)$/i.test(entry.name) || /^(~\$|\.)/.test(entry.name)) continue;
    count.found++;
    try {
      const rel = safeSegment(entry.name);
      if (!rel) throw new Error("its name cannot be used here");
      const source = path.join(dir, entry.name);
      const have = ctx.documents.stat(rel);
      // The copy already here is as new as the original: nothing to do.
      if (have && Date.parse(have.updated_at) >= Math.floor(fs.statSync(source).mtimeMs)) { count.unchanged++; continue; }
      ctx.documents.put(rel, fs.readFileSync(source));
      count.saved++;
    } catch (err) {
      count.failed++;
      say(`Could not copy "${entry.name}": ${String(err?.message || err).replace(/[\s.]+$/, "")}.`);
    }
  }
  say(`Documents: ${plural(count.found, "document")} found — ${count.saved} saved, ${count.unchanged} already here` +
    `${count.failed ? `, ${count.failed} could not be copied` : ""}.`);
  return count;
}

// ── The command line ───────────────────────────────────────────────────────

const ENV = { url: "SUPABASE_URL", anonKey: "SUPABASE_ANON_KEY", email: "SUPABASE_LOGIN_EMAIL", password: "SUPABASE_LOGIN_PASSWORD" };
const CONFIG_KEYS = { url: "supabase_url", anonKey: "supabase_anon_key", email: "login_email", password: "login_password" };
const ENV_NAMES = `${ENV.url}, ${ENV.anonKey}, ${ENV.email} and ${ENV.password}`;
// What the file given after --config holds, for the sentences that ask for one.
const CONFIG_SHAPE = `a JSON file holding ${CONFIG_KEYS.url}, ${CONFIG_KEYS.anonKey}, ${CONFIG_KEYS.email} and ${CONFIG_KEYS.password}`;

const USAGE = `Bring your data over from the old Job Hound (the Supabase project) into this computer's data folder.

  npm run import:supabase -w @job-hound/server -- [options]

It signs in to the old project, reads your roles, settings and documents, and saves them here.
It never changes anything in the old project, and it is safe to run more than once.

Options:
  --config <file>       the old project's sign-in: a JSON file holding supabase_url,
                        supabase_anon_key, login_email and login_password. There is no
                        default file: give one, or set the environment variables below
  --data-dir <folder>   the data folder to import into (default: the one the server uses,
                        or JOB_HOUND_DATA_DIR)
  --no-documents        bring over roles and settings only, not the stored documents
  --from-folder <dir>   instead of signing in anywhere, copy the .docx and .pdf files at the top
                        of a folder on this computer (a folder of your resumes, say) into your documents
  --setup <file>        also bring in a setup (your factors, places, housing, employer packs and
                        terms) from a JSON file. It is checked before anything else happens: a
                        file with a mistake stops the import, and the message says what to fix.
                        It is saved first and marked finished, so the app does not walk you
                        through setting up again. Works with a sign-in import and with --from-folder.
  --help                show this text

The sign-in can also come from the environment, which wins over the file:
  ${ENV_NAMES}.`;

// Values the template ships with: a config that still holds them was copied but never filled in.
const PLACEHOLDER = /YOUR-(PROJECT|ANON)|^the-shared-account/i;

/**
 * The four sign-in values, from the environment first and the config file
 * second. Throws a sentence naming what is missing.
 * @param {{configFile?: string, shownAs?: string, env: object}} o
 *        configFile — the file given after --config, resolved; none when it was not given
 */
function readSignIn({ configFile, shownAs, env }) {
  let file = {};
  let found = false;
  let raw = "";
  // The environment wins over the file, so when it holds all four values the
  // file is not needed — and a broken or unreadable one must not stop the import.
  const envHasAll = Object.values(ENV).every(name => typeof env[name] === "string" && text(env[name]));
  const given = Boolean(text(configFile));
  if (!envHasAll && given) {
    try { raw = fs.readFileSync(configFile, "utf8"); found = true; }
    catch (err) {
      if (err?.code !== "ENOENT") throw new Error(`Could not read ${shownAs} (${err?.code || "unknown error"}).`);
    }
  }
  if (found) {
    // The parser's own message quotes the text around the mistake — which in
    // this file is a key or a password — so it is never passed on.
    try { file = JSON.parse(raw.replace(/^﻿/, "")); }
    catch { throw new Error(`${shownAs} is not valid JSON. It should be ${CONFIG_SHAPE}.`); }
    if (!isPlainObject(file)) throw new Error(`${shownAs} is not valid JSON for a config. It should be ${CONFIG_SHAPE}.`);
  }
  const values = {};
  const missing = [];
  for (const name of Object.keys(ENV)) {
    // The password is taken as typed: it may start or end with a space.
    const fromEnv = typeof env[ENV[name]] === "string" ? env[ENV[name]] : "";
    const fromFile = typeof file[CONFIG_KEYS[name]] === "string" ? file[CONFIG_KEYS[name]] : "";
    const value = text(fromEnv) ? fromEnv : fromFile;
    if (!text(value) || PLACEHOLDER.test(text(value))) missing.push(CONFIG_KEYS[name]);
    else values[name] = name === "password" ? value : text(value);
  }
  if (missing.length) {
    if (!given) {
      throw new Error(`There is no sign-in for the old project${missing.length < 4 ? ` (${missing.join(", ")} missing)` : ""}. ` +
        `Give --config <file>, ${CONFIG_SHAPE}, or set ${ENV_NAMES}.`);
    }
    if (!found && missing.length === 4) {
      throw new Error(`There is no sign-in for the old project yet: ${shownAs} is not there. ` +
        `Write it as ${CONFIG_SHAPE}, or set ${ENV_NAMES}.`);
    }
    // Part of the sign-in is in the environment and the file is not there:
    // say so first, or "fill them in" would send the user to a file that is not there.
    if (!found) {
      throw new Error(`${shownAs} is not there, and the environment does not give the rest of the sign-in for the old project (${missing.join(", ")}). ` +
        `Write ${shownAs} as ${CONFIG_SHAPE}, or set ${ENV_NAMES}.`);
    }
    throw new Error(`The sign-in for the old project is not filled in (${missing.join(", ")}). ` +
      `Fill ${missing.length === 1 ? "it" : "them"} in in ${shownAs} (${CONFIG_SHAPE}), or set ${ENV_NAMES}.`);
  }
  return values;
}

/**
 * The setup file given after --setup → the checked setup to store, or throws a sentence.
 * @param {string} file     the path, resolved
 * @param {string} shownAs  the path as typed, for the sentence
 */
function readSetupFile(file, shownAs) {
  let raw;
  try { raw = fs.readFileSync(file, "utf8"); }
  catch (err) { throw new Error(`The setup file ${shownAs} could not be read (${err?.code || "unknown error"}). Check the path given after --setup.`); }
  let data;
  // A file saved by Notepad starts with a byte-order mark, which JSON.parse refuses.
  try { data = JSON.parse(raw.replace(/^\uFEFF/, "")); }
  catch { throw new Error(`The setup file ${shownAs} is not valid JSON. Open it in a text editor and look for a missing comma, quote or bracket.`); }
  return setupFromFile(data, shownAs);
}

/**
 * @param {string[]} argv  the arguments after the script name
 * @param {{env?: object, fetch?: typeof fetch, out?: (line: string) => void}} [io]  for tests
 * @returns {Promise<number>}  the exit code: 0 done, 1 failed, 2 bad arguments
 */
export async function runCli(argv = [], { env = process.env, fetch: fetchImpl = globalThis.fetch, out = line => console.log(line) } = {}) {
  let args;
  try {
    args = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        config: { type: "string" },
        "data-dir": { type: "string" },
        "from-folder": { type: "string" },
        "no-documents": { type: "boolean" },
        setup: { type: "string" },
        help: { type: "boolean", short: "h" }
      }
    }).values;
  } catch (err) {
    out(`${String(err?.message || err).replace(/[\s.]+$/, "")}.`);
    out("");
    out(USAGE);
    return 2;
  }
  if (args.help) { out(USAGE); return 0; }

  // A relative path on the command line means relative to where the user
  // typed it. Under `npm run ... -w @job-hound/server` this process runs in
  // apps/server instead, and npm passes the original folder as INIT_CWD — so
  // "--from-folder my-documents" typed at the repo root still finds
  // the repo's my-documents.
  const typedIn = text(env.npm_lifecycle_event) && text(env.INIT_CWD) ? env.INIT_CWD : process.cwd();
  const fromCommandLine = value => (value === undefined || !text(value) ? value : path.resolve(typedIn, value));

  let db;
  try {
    const fromFolder = fromCommandLine(args["from-folder"]);
    // First of all, before a sign-in or the data folder: a setup file with a
    // mistake stops here, having changed nothing anywhere.
    const setup = args.setup === undefined ? null : readSetupFile(fromCommandLine(args.setup), args.setup);
    // Before the data folder is touched: with no sign-in there is nothing to do.
    let signIn = null;
    if (fromFolder === undefined) {
      // From the environment, or the file given after --config. There is no
      // default file: where the sign-in is kept is the user's to say.
      signIn = readSignIn({ configFile: fromCommandLine(args.config), shownAs: args.config, env });
    }

    // The same folder and the same database file the server uses. The server
    // may be running: that is fine. The database is in WAL mode (core/db.mjs),
    // where a second process can write while the first has the file open —
    // each write is a short transaction, and if both want to write in the
    // same instant one waits for the other (busy_timeout). So there is no
    // check for a running server here and no need to stop it first. The one
    // thing a running server does not do is tell the open app about rows
    // another process wrote, hence the "reload" line at the end.
    const paths = ensurePaths(resolvePaths(fromCommandLine(args["data-dir"]), { env }));
    db = openDb(paths.db);
    const ctx = {
      paths,
      store: createStore(db, { log: out }),
      documents: createDocuments(paths.documents),
      log: out,
      now: () => new Date()
    };
    out(`Importing into ${paths.root}`);

    // Before the rest, so rows from the old project are judged against it.
    if (setup) {
      out(importSetup(setup, ctx)
        ? `Setup: saved from ${args.setup}.`
        : `Setup: the one in ${args.setup} is already in place.`);
    }

    if (fromFolder !== undefined) {
      importFromFolder({ dir: fromFolder, ctx, log: out });
    } else {
      await importFromSupabase({ ...signIn, fetch: fetchImpl, ctx, log: out, documents: !args["no-documents"] });
    }
    out("Done. If Job Hound is open, reload it to see what was imported.");
    return 0;
  } catch (err) {
    out(`The import stopped: ${err?.message || err}`);
    return 1;
  } finally {
    closeDb(db);
  }
}

// Run only when this file is the program, not when a test or the server imports it.
const isProgram = () => import.meta.main ?? (Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href);

if (isProgram()) {
  runCli(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
