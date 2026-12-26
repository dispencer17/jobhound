// <data folder>/local-key.json: how Job Hound tells this account's browsers and
// programs from another account's on the same computer.
//
//   { "v": 1, "key": "<64 hex: 32 random bytes>", "note": "..." }
//
// WHY
// Every account on a computer can connect to 127.0.0.1 and name it in the Host
// header, so "the connection comes from this computer" says nothing about
// whose browser it is. The data folder is private to the account that runs Job
// Hound (its own AppData on Windows; mode 0700 elsewhere), so a secret kept
// there can be read only by that account. Whoever proves they know it is "the
// computer"; any other caller on this computer is locked out.
//
// The key is made once, kept across restarts, read once at start into this
// module's closure, and never sent, logged, put in an environment variable or
// in an answer. Only macs made with it travel: lowercase hex of
// HMAC-SHA256(key bytes, text bytes). Each kind of text starts with its own
// words, so no mac can stand in for another:
//   * the id, the first 8 hex digits of mac(key, "job-hound id 1"). It names
//     the key in a cookie's name and in a page token, so two data folders that
//     used the same port do not overwrite each other's.
//   * a browser's pass, in two halves, both made when a ticket is redeemed
//     (http/routes/open.mjs), at `born` (whole seconds since 1970):
//       cookie      jh_local_<port>_<id> = 1.<born>.<mac(key, "job-hound cookie 1|<port>|<born>")>
//       page token  1.<id>.<born>.<mac(key, "job-hound page 1|<port>|<born>")>
//     A browser sends a cookie set on 127.0.0.1 to every port of 127.0.0.1, so
//     a program on another port could collect it. The page token lives in the
//     page's own storage, which belongs to one origin (port included), and the
//     app sends it as a header. Neither half opens anything alone. A pass is
//     good for 30 days either side of `born` (a clock set back must not lock
//     every browser at once) and is never renewed by use: a copied pass must
//     run out.
//   * a program's header, X-Job-Hound-Local: 1.<seconds>.<mac(key, "job-hound
//     call 1|<port>|<seconds>|<run>")>, where <run> is the running server's run
//     id (core/runfile.mjs). Good for two minutes either side of <seconds>, on
//     one port, against one run of the server: a program may send it to a port
//     where something else answers, and what that captures must be worth
//     little.
// `port` is always the port the request arrived on, never what the Host
// header says. Every check reads the computer's own clock, never the app's
// injectable one: passes and headers are made by other programs with the
// real time.
//
// The desktop app reads the same file and makes the same header
// (apps/desktop/src-tauri/src/localkey.rs); both sides are tested against
// apps/desktop/test/fixtures/server-identity.json.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { cookieValues } from "../http/util.mjs";
import { readRunFile, replaceSync, runIdFor } from "./runfile.mjs";

export const KEY_FILE = "local-key.json";
/** How long a browser's pass is good for, either side of when it was made. */
export const PASS_LIFE_S = 30 * 24 * 60 * 60;
/** How long a program's header is good for, either side of when it was made. */
export const HEADER_LIFE_S = 120;
/** The program header's name, and the header the app sends its page token in. */
export const LOCAL_HEADER = "X-Job-Hound-Local";
export const PAGE_HEADER = "X-Job-Hound-Page";
/** The most page tokens read from one request. */
export const MAX_PAGE_TOKENS = 4;

// A key file is a few hundred bytes. One this large is not one, and reading
// it whole would only cost memory.
const MAX_KEY_FILE = 64 * 1024;
const NOTE = "Job Hound's key for this data folder. Anyone who can read this file can use this Job Hound as you. Do not share it.";
const HEX64 = /^[0-9a-f]{64}$/;
// The cookie's value and the program header share one shape.
const VALUE = /^1\.(0|[1-9][0-9]{0,11})\.([0-9a-f]{64})$/;
const TOKEN = /^1\.([0-9a-f]{8})\.(0|[1-9][0-9]{0,11})\.([0-9a-f]{64})$/;

// Every key object createLocalKey made. createAuth accepts nothing else, so a
// hand-made object that says yes to everything cannot stand in for one.
const madeHere = new WeakSet();

const isPort = p => Number.isInteger(p) && p >= 1 && p <= 65535;
const isSeconds = s => Number.isSafeInteger(s) && s >= 0 && s <= 999_999_999_999;

/** A key as 32 bytes (from bytes or 64 lowercase hex), or null. */
function keyBytes(key) {
  if (typeof key === "string") return HEX64.test(key) ? Buffer.from(key, "hex") : null;
  if (key instanceof Uint8Array && key.length === 32) return Buffer.from(key);
  return null;
}

const macHex = (key, text) => crypto.createHmac("sha256", key).update(text, "ascii").digest("hex");
// Both sides are 64 hex digits here (the patterns make sure), so both decode
// to 32 bytes and the comparison takes the same time whatever they hold.
const sameMac = (a, b) => crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));

/** The key's id: the first 8 hex digits of mac(key, "job-hound id 1"), or null for a key that is not one. */
export function keyIdFor(key) {
  const k = keyBytes(key);
  return k ? macHex(k, "job-hound id 1").slice(0, 8) : null;
}

/** A pass's cookie value for a port, made at `born`, or null. */
export function cookieValueFor(key, port, born) {
  const k = keyBytes(key);
  if (!k || !isPort(port) || !isSeconds(born)) return null;
  return `1.${born}.${macHex(k, `job-hound cookie 1|${port}|${born}`)}`;
}

/** A pass's page token for a port, made at `born`, or null. */
export function pageTokenFor(key, port, born) {
  const k = keyBytes(key);
  if (!k || !isPort(port) || !isSeconds(born)) return null;
  return `1.${keyIdFor(k)}.${born}.${macHex(k, `job-hound page 1|${port}|${born}`)}`;
}

/** A program header's value for a port, made at `seconds`, for the run id `run`, or null. */
export function headerValueFor(key, port, seconds, run) {
  const k = keyBytes(key);
  if (!k || !isPort(port) || !isSeconds(seconds) || typeof run !== "string" || !HEX64.test(run)) return null;
  return `1.${seconds}.${macHex(k, `job-hound call 1|${port}|${seconds}|${run}`)}`;
}

/**
 * A key file's text (or bytes) → the key as 32 bytes, or null when it is not
 * one. A leading byte order mark and unknown fields are ignored; `v` must be
 * 1 and `key` 64 lowercase hex digits; more than 64 KB is damaged.
 */
export function parseKeyText(text) {
  if (Buffer.isBuffer(text)) {
    if (text.length > MAX_KEY_FILE) return null;
    text = text.toString("utf8");
  }
  if (typeof text !== "string" || Buffer.byteLength(text) > MAX_KEY_FILE) return null;
  let v;
  try { v = JSON.parse(text.replace(/^\uFEFF/, "")); }
  catch { return null; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  if (v.v !== 1 || typeof v.key !== "string" || !HEX64.test(v.key)) return null;
  return Buffer.from(v.key, "hex");
}

/** The key in <root>/local-key.json as 32 bytes, or null when it is missing or damaged. Never makes one. */
export function readKeyFile(root) {
  const file = path.join(String(root ?? ""), KEY_FILE);
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_KEY_FILE) return null;
    return parseKeyText(fs.readFileSync(file));
  } catch { return null; }
}

/**
 * The header a program sends to be "the computer": made from the key in
 * <root>/local-key.json and the run id of the server that <root>/run.json
 * names, which must be on `port`. Throws a sentence when either file is not
 * there or names another port.
 * → { "X-Job-Hound-Local": value }
 */
export function keyHeaderFor(root, port, { clock = Date.now } = {}) {
  const key = readKeyFile(root);
  if (!key) throw new Error(`Job Hound's key file is missing or damaged in ${root}. Start Job Hound once, then try again.`);
  const run = readRunFile(root);
  if (!run || run.port !== port) {
    throw new Error(`Job Hound is not running on port ${port} for this data folder (run.json names ${run ? run.port : "none"}).`);
  }
  return { [LOCAL_HEADER]: headerValueFor(key, port, Math.floor(clock() / 1000), runIdFor(run.secret)) };
}

/** Whether `obj` is a key object createLocalKey made (and not one made by hand). */
export const isLocalKey = obj => obj !== null && typeof obj === "object" && madeHere.has(obj);

const fileText = key => `${JSON.stringify({ v: 1, key: key.toString("hex"), note: NOTE }, null, 2)}\n`;

// What to do about a key file that cannot be read or written, by what went
// wrong. A start that stops here has opened nothing yet.
const OWNER_ADVICE = "Check that the data folder belongs to the account that runs Job Hound.";
const KEY_FILE_ADVICE = Object.freeze({
  ENOSPC: "The disk is full: free some space, then start Job Hound again.",
  EROFS: "The drive is read-only: start Job Hound with a data folder it can write to (--data-dir).",
  EISDIR: "A folder has that name: move it out of the data folder, and Job Hound makes a new key.",
  EACCES: OWNER_ADVICE,
  EPERM: OWNER_ADVICE
});

/**
 * Read <root>/local-key.json, or make it. Nothing runs at import; the folder
 * must exist.
 * @param {object} opts
 * @param {string} opts.root   the data folder
 * @param {(line: string) => void} [opts.log]
 * @param {string} [opts.platform]   whose rules: off Windows the file must be this account's, and private
 * @param {() => number} [opts.clock]  milliseconds; the computer's own clock unless a test gives another
 * @param {number} [opts.uid]  the account running Job Hound (off Windows); tests give another to act as one
 * @returns {Readonly<{ made: "read" | "new" | "replaced", id(): string, cookieName(port): string,
 *   passFor(port): { setCookie: string, page: string }, cookieOk(cookieHeader, port): boolean,
 *   tokenOk(tokens: string[], port): boolean, headerOk(value, port, run): boolean }>}
 */
export function createLocalKey({ root, log = () => {}, platform = process.platform, clock = Date.now, uid = process.geteuid?.() } = {}) {
  if (typeof root !== "string" || !root) throw new TypeError("createLocalKey needs the data folder.");
  const file = path.join(root, KEY_FILE);
  // macOS and Linux: who owns the file, and who else may read it, can be
  // checked. On Windows the user's own AppData is already private.
  const strict = platform !== "win32";
  const say = line => { try { log(line); } catch { /* a broken logger must not stop the start */ } };
  const failed = (what, e) => new Error(`Job Hound could not ${what} its key file ${file} (${e?.code || "unknown problem"}). ` +
    (KEY_FILE_ADVICE[e?.code] || "Check that the account that runs Job Hound can read and write the data folder, then start it again."));

  // → { key } | { missing: true } | { damaged: true }. A file that cannot be
  // read at all stops the start: a server without its key would trust nobody
  // on this computer, and must not start as if all were well.
  function look() {
    let st;
    try { st = fs.statSync(file); }
    catch (e) {
      if (e?.code === "ENOENT") return { missing: true };
      throw failed("read", e);
    }
    if (st.isDirectory()) throw failed("read", { code: "EISDIR" });
    if (strict && Number.isInteger(uid) && st.uid !== uid) {
      throw new Error(`local-key.json in ${root} belongs to another account. Job Hound will not use a key another account could have chosen.`);
    }
    if (!st.isFile() || st.size > MAX_KEY_FILE) return { damaged: true };
    let bytes;
    try { bytes = fs.readFileSync(file); }
    catch (e) { throw failed("read", e); }
    const key = parseKeyText(bytes);
    if (key && strict && (st.mode & 0o077)) {
      // A copy of the data folder, or a umask that lets everyone read.
      try {
        fs.chmodSync(file, 0o600);
        say("local-key.json could be read by other accounts on this computer, so Job Hound made it private.");
      } catch (e) {
        say(`local-key.json can be read by other accounts on this computer, and Job Hound could not make it private (${e?.code || "unknown problem"}).`);
      }
    }
    return key ? { key } : { damaged: true };
  }

  // Made only if it is not there: two servers starting on a new data folder
  // at once must end up with the same key, not one each.
  function makeNew() {
    const key = crypto.randomBytes(32);
    try { fs.writeFileSync(file, fileText(key), { flag: "wx", mode: 0o600 }); }
    catch (e) {
      if (e?.code === "EEXIST") return null;
      throw failed("write", e);
    }
    return key;
  }

  // Whole or not at all: a temporary file beside it, renamed over it.
  function replaceDamaged() {
    const key = crypto.randomBytes(32);
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmp, fileText(key), { flag: "wx", mode: 0o600 });
      replaceSync(tmp, file);
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* it was never made */ }
      throw failed("write", e);
    }
    say("local-key.json was damaged, so Job Hound made a new key. Each browser has to be opened from Job Hound again, and each paired device paired again.");
    return key;
  }

  let found = look();
  let made = "read";
  let key = found.key || null;
  if (found.missing) {
    key = makeNew();
    if (key) made = "new";
    else {
      // Another start made it between the look and the write.
      found = look();
      key = found.key || null;
    }
  }
  if (!key) {
    key = replaceDamaged();
    made = "replaced";
  }

  const id = keyIdFor(key);
  const nowS = () => Math.floor(clock() / 1000);
  const fresh = (stamp, life) => Math.abs(nowS() - stamp) <= life;
  const nameFor = port => `jh_local_${port}_${id}`;

  const obj = Object.freeze({
    made,
    id: () => id,
    cookieName: nameFor,

    /** Both halves of a new pass for `port`, born now: the whole Set-Cookie text and the page token. */
    passFor(port) {
      const born = nowS();
      const value = cookieValueFor(key, port, born);
      if (!value) throw new TypeError("A pass needs the port the request arrived on.");
      // HttpOnly: no page script can read it. Strict: another site's link
      // does not carry it. Host-only (no Domain) and plain HTTP (no Secure):
      // it is set on 127.0.0.1 only.
      return {
        setCookie: `${nameFor(port)}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${PASS_LIFE_S}`,
        page: pageTokenFor(key, port, born)
      };
    },

    /**
     * Whether a Cookie header holds a valid pass cookie for `port`. Every
     * value of the name is read: a program on another port can set cookies of
     * the same name with longer paths, which the browser sends first.
     */
    cookieOk(cookieHeader, port) {
      if (!isPort(port)) return false;
      for (const value of cookieValues(cookieHeader, nameFor(port))) {
        const m = VALUE.exec(value);
        if (!m) continue;
        const born = Number(m[1]);
        if (!fresh(born, PASS_LIFE_S)) continue;
        if (sameMac(m[2], macHex(key, `job-hound cookie 1|${port}|${born}`))) return true;
      }
      return false;
    },

    /** Whether any of the first four page tokens is a valid one of this key, for `port`. */
    tokenOk(tokens, port) {
      if (!isPort(port) || !Array.isArray(tokens)) return false;
      for (const token of tokens.slice(0, MAX_PAGE_TOKENS)) {
        const m = typeof token === "string" ? TOKEN.exec(token) : null;
        // Another data folder's token (another id) is skipped.
        if (!m || m[1] !== id) continue;
        const born = Number(m[2]);
        if (!fresh(born, PASS_LIFE_S)) continue;
        if (sameMac(m[3], macHex(key, `job-hound page 1|${port}|${born}`))) return true;
      }
      return false;
    },

    /** Whether a program header's value is valid for `port` and the run id `run` (none: never). */
    headerOk(value, port, run) {
      if (!isPort(port) || typeof run !== "string" || !HEX64.test(run)) return false;
      const m = typeof value === "string" ? VALUE.exec(value) : null;
      if (!m) return false;
      const seconds = Number(m[1]);
      if (!fresh(seconds, HEADER_LIFE_S)) return false;
      return sameMac(m[2], macHex(key, `job-hound call 1|${port}|${seconds}|${run}`));
    }
  });
  madeHere.add(obj);
  return obj;
}
