// <data folder>/run.json: which server runs on this data folder, and how it
// proves that.
//
//   { "port": 8787, "pid": 1234, "secret": "<64 hex characters>", "startedAt": "<ISO time>" }
//
// A port on 127.0.0.1 is shared by every account on the computer, and by every
// Job Hound started with another data folder (JOB_HOUND_DATA_DIR). So "a Job
// Hound answers on 8787" does not say whose it is. The file does: it sits in
// the data folder, which only its owner can read (the user's own AppData on
// Windows; mode 0600 on macOS and Linux), and its secret is new on every
// start. GET /api/health?proof=<nonce> answers any caller on this computer with
// hex(HMAC-SHA256(key = the secret's 32 bytes, message = the nonce's text)),
// so a program that can read the file (the desktop app of the same user, on
// the same data folder) can check that the server on a port is this one,
// without the secret ever travelling. The secret appears in no answer and no
// log line, and no object here holds it where JSON could reach it.
//
// The server writes the file once it listens, and removes it on a clean stop,
// but only while the file still holds its own secret. Before it starts, it
// asks the port named in an existing file for a proof: a valid one means
// another server already runs on this data folder, and this one must not
// start (index.mjs exits with EXIT_ALREADY_RUNNING). No answer, a wrong proof,
// or a process that has ended means the file is stale and is replaced.
//
// Checking run.json first and writing it once the server listens leaves a gap
// (opening the database, listening), and two servers started on one data
// folder at the same moment would both pass the check. So before it checks,
// the server takes a hold on the data folder, <data folder>/run.lock, and
// keeps it for as long as it runs (claim()):
//   Windows: run.lock opened with no sharing at all (libuv's UV_FS_O_EXLOCK).
//     No other process can open it, even to read it, while this one lives, and
//     the system lets go of it however the process ends, so a kill or a crash
//     leaves nothing stale behind.
//   Elsewhere: run.lock created only if it is not there, naming this process.
//     One whose process has ended (or that names this very process, left by
//     an earlier one with the same id) is stale and is taken over.
// A server that cannot get the hold waits a little for the holder to prove
// itself through run.json (it may still be starting), and does not start.
//
// The desktop app reads this file and checks the proof the same way
// (apps/desktop/src-tauri/src/runfile.rs); both are tested against
// apps/desktop/test/fixtures/server-identity.json.
//
// The same secret makes two more things, for whoever can read the file:
//   * the run id, mac(secret, "job-hound run 1"). A program's header
//     (core/local-key.mjs) names it, so a header made for this run of the
//     server is worth nothing to the next one, or to whatever answers on the
//     port after this server is gone.
//   * tickets, 1.<expires>.<nonce>.<mac(secret, "job-hound open 1|<expires>|<nonce>")>.
//     GET /open/<ticket> lets one browser in (http/routes/open.mjs). A ticket
//     works once, for a minute or ten, and a restart (a new secret) ends every
//     ticket made before it, so "once" needs no memory beyond this process.
// A proof is the mac of a nonce of hex digits. The run text and every ticket
// text hold characters that are not hex digits, so no proof, whoever asks for
// one, can ever be the run id or a ticket's mac. Anything else this secret is
// ever used for must keep to that too.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

export const RUN_FILE = "run.json";
export const LOCK_FILE = "run.lock";

// libuv's flag for an open with no sharing (Windows only). Node passes open
// flags to libuv as they are but does not name this one.
const EXLOCK = fs.constants.UV_FS_O_EXLOCK ?? 0x10000000;
// A pid file that names no process may be one that another server has just
// made and is writing its id into; once it is this old it is a left-over.
const UNNAMED_LOCK_STALE_MS = 10_000;

// 32 to 128 hex characters, as sent. Anything else gets no proof.
const NONCE = /^[0-9a-fA-F]{32,128}$/;
const SECRET = /^[0-9a-f]{64}$/;
const PROOF = /^[0-9a-fA-F]{64}$/;
// The most of a health answer read while asking for a proof.
const MAX_ANSWER = 64 * 1024;

/** A new secret: 32 random bytes as 64 hex characters. */
export function newSecret() {
  return crypto.randomBytes(32).toString("hex");
}

/** hex(HMAC-SHA256(secret bytes, nonce text)), or null when the nonce or the secret is not one. */
export function proofFor(secret, nonce) {
  if (typeof secret !== "string" || !SECRET.test(secret)) return null;
  if (typeof nonce !== "string" || !NONCE.test(nonce)) return null;
  return macHex(secret, nonce);
}

const macHex = (secret, text) => crypto.createHmac("sha256", Buffer.from(secret, "hex")).update(text, "ascii").digest("hex");

/** The run id: mac(secret, "job-hound run 1"), or null for a secret that is not one. */
export function runIdFor(secret) {
  if (typeof secret !== "string" || !SECRET.test(secret)) return null;
  return macHex(secret, "job-hound run 1");
}

// The longest a ticket may live: ten minutes (the link `npm start` prints),
// plus five seconds for a clock that steps back a little between making it
// and checking it.
export const MAX_TICKET_LIFE_MS = 605_000;
// The most used tickets remembered at once. Only someone who can read
// run.json can make a valid one, and each is forgotten when it expires.
const MAX_USED_TICKETS = 1000;
const TICKET = /^1\.([1-9][0-9]{12,15})\.([0-9a-f]{32})\.([0-9a-f]{64})$/;
const TICKET_NONCE = /^[0-9a-f]{32}$/;
const isExpires = v => Number.isSafeInteger(v) && /^[1-9][0-9]{12,15}$/.test(String(v));
const openText = (expires, nonce) => `job-hound open 1|${expires}|${nonce}`;

/** A ticket's text, or null when the secret, the expiry (milliseconds since 1970) or the nonce (32 lowercase hex) is not one. */
export function openTicketFor(secret, expires, nonce) {
  if (typeof secret !== "string" || !SECRET.test(secret)) return null;
  if (!isExpires(expires) || typeof nonce !== "string" || !TICKET_NONCE.test(nonce)) return null;
  return `1.${expires}.${nonce}.${macHex(secret, openText(expires, nonce))}`;
}

/** A ticket's text → { expires, nonce, mac }, or null when it does not match the ticket's pattern. */
export function parseTicket(text) {
  const m = typeof text === "string" ? TICKET.exec(text) : null;
  if (!m) return null;
  const expires = Number(m[1]);
  return Number.isSafeInteger(expires) ? { expires, nonce: m[2], mac: m[3] } : null;
}

/**
 * Which tickets have been used. `mac(expires, nonce)` is the running
 * server's (the claim's openMac); `clock` is the computer's own clock in
 * milliseconds, never the app's injectable one, because tickets are made by
 * other programs with the real time.
 * → { redeem(text) → { ok: true } | { ok: false, why: "bad" | "expired" | "used" }, size() }
 */
export function createTicketBook({ mac, clock = Date.now } = {}) {
  if (typeof mac !== "function") throw new TypeError("createTicketBook needs the mac function of the running server's run file.");
  const used = new Map();     // nonce → expires
  function forgetExpired(now) {
    for (const [nonce, expires] of used) if (expires < now) used.delete(nonce);
  }
  function redeem(text) {
    // Cheapest first, so that rubbish never costs a mac or a place in the set.
    const t = parseTicket(text);
    if (!t) return { ok: false, why: "bad" };
    const now = clock();
    forgetExpired(now);
    if (now > t.expires) return { ok: false, why: "expired" };
    if (t.expires - now > MAX_TICKET_LIFE_MS) return { ok: false, why: "bad" };
    let expected = null;
    try { expected = mac(t.expires, t.nonce); } catch { expected = null; }
    if (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected)) return { ok: false, why: "bad" };
    if (!crypto.timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(t.mac, "hex"))) return { ok: false, why: "bad" };
    if (used.has(t.nonce)) return { ok: false, why: "used" };
    if (used.size >= MAX_USED_TICKETS) return { ok: false, why: "bad" };
    used.set(t.nonce, t.expires);
    return { ok: true };
  }
  return { redeem, size: () => used.size };
}

/** Whether a process with this id exists (signal 0 only asks). */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e?.code === "EPERM"; }
}

const isPort = v => Number.isInteger(v) && v >= 1 && v <= 65535;

/** <root>/run.json as data → { port, pid, secret, startedAt }, or null when it is missing or not a run file. */
export function readRunFile(root) {
  let text;
  try { text = fs.readFileSync(path.join(root, RUN_FILE), "utf8"); }
  catch { return null; }
  let v;
  try { v = JSON.parse(text.replace(/^\uFEFF/, "")); }
  catch { return null; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  if (!isPort(v.port) || !Number.isInteger(v.pid) || v.pid <= 0) return null;
  if (typeof v.secret !== "string" || !SECRET.test(v.secret)) return null;
  return { port: v.port, pid: v.pid, secret: v.secret, startedAt: typeof v.startedAt === "string" ? v.startedAt : "" };
}

/**
 * Ask the server on 127.0.0.1:port for a proof made with `secret`, with a
 * fresh nonce. → true only for a valid proof within `timeoutMs`.
 */
export function provesItself(port, secret, { timeoutMs = 2000 } = {}) {
  const nonce = crypto.randomBytes(32).toString("hex");
  const expected = proofFor(secret, nonce);
  if (!expected || !isPort(port)) return Promise.resolve(false);
  return new Promise(resolve => {
    let done = false;
    const finish = value => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    const req = http.get({
      host: "127.0.0.1", port, path: `/api/health?proof=${nonce}`, agent: false,
      headers: { Accept: "application/json", "User-Agent": "job-hound-server" }
    }, res => {
      if (res.statusCode !== 200) { res.resume(); return finish(false); }
      const chunks = [];
      let size = 0;
      res.on("data", c => {
        size += c.length;
        if (size > MAX_ANSWER) return finish(false);
        chunks.push(c);
      });
      res.on("error", () => finish(false));
      res.on("end", () => {
        let proof;
        try { proof = JSON.parse(Buffer.concat(chunks).toString("utf8"))?.proof; }
        catch { return finish(false); }
        if (typeof proof !== "string" || !PROOF.test(proof)) return finish(false);
        finish(crypto.timingSafeEqual(Buffer.from(proof, "hex"), Buffer.from(expected, "hex")));
      });
    });
    req.on("error", () => finish(false));
  });
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// The same wait for code that has to finish before it returns (the key file is
// read and, if need be, made again while the server is being built).
const sleepSync = ms => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/**
 * Rename `tmp` over `file`. On Windows that fails (EPERM, EACCES or EBUSY)
 * while another program has `file` open, even only to read it, as the desktop
 * app does each time it asks its server for a proof. That lasts a moment, so
 * it is tried again for about `retryMs`; then the old file is removed (Windows
 * lets a file another program has open be removed) and the rename tried once
 * more.
 */
export async function replace(tmp, file, { platform = process.platform, retryMs = 1000 } = {}) {
  const passing = e => platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(e?.code);
  const until = Date.now() + retryMs;
  for (let wait = 10; ; wait = Math.min(wait * 2, 100)) {
    try { fs.renameSync(tmp, file); return; }
    catch (e) {
      if (!passing(e)) throw e;
      if (Date.now() >= until) break;
    }
    await sleep(wait);
  }
  fs.rmSync(file, { force: true });
  fs.renameSync(tmp, file);
}

/** replace(), for a caller that cannot wait for a promise: the same tries, the same order. */
export function replaceSync(tmp, file, { platform = process.platform, retryMs = 1000 } = {}) {
  const passing = e => platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(e?.code);
  const until = Date.now() + retryMs;
  for (let wait = 10; ; wait = Math.min(wait * 2, 100)) {
    try { fs.renameSync(tmp, file); return; }
    catch (e) {
      if (!passing(e)) throw e;
      if (Date.now() >= until) break;
    }
    sleepSync(wait);
  }
  fs.rmSync(file, { force: true });
  fs.renameSync(tmp, file);
}

/**
 * One server's claim on its data folder.
 * @param {string} root  the data folder (paths.root)
 * @param {object} [opts]  for tests: pid, now, alive (pid → boolean), timeoutMs
 *   (one proof question), waitMs and pollMs (how long and how often claim()
 *   waits for the holder of the data folder to prove itself), exclusive (how
 *   run.lock is held: true is Windows' way), platform and retryMs (write())
 * @returns {{ file: string, prove(nonce): string | null, runId(): string,
 *   openMac(expires: number, nonce: string): string | null, openTicket(lifeMs: number): string | null,
 *   claim(): Promise<null | {port: number | null, proved: boolean}>,
 *   running(): Promise<{port: number} | null>, write(port: number): Promise<void>, remove(): boolean }}
 */
export function createRunFile(root, {
  pid = process.pid, now = () => new Date(), alive = pidAlive, timeoutMs = 2000,
  waitMs = 10000, pollMs = 250, exclusive = process.platform === "win32",
  platform = process.platform, retryMs = 1000
} = {}) {
  const file = path.join(root, RUN_FILE);
  const lockFile = path.join(root, LOCK_FILE);
  // Kept in this closure only: no property of the claim holds it.
  const secret = newSecret();
  // The hold on the data folder: the open run.lock (exclusive) or true (pid file); null when not held.
  let held = null;

  /** The process id a pid-file run.lock names: a number, null when it names none, undefined when there is no file. */
  function lockOwner() {
    let text;
    try { text = fs.readFileSync(lockFile, "utf8"); }
    catch { return undefined; }
    const owner = Number(text.trim());
    return Number.isInteger(owner) && owner > 0 ? owner : null;
  }

  /** Take the hold on the data folder. → "held", "busy" (another process holds it) or "none" (no hold can be had here: go on without it). */
  function lock() {
    if (held !== null) return "held";
    // Private from the start on macOS and Linux: the folder holds the
    // database and the key file (core/paths.mjs says why).
    try { fs.mkdirSync(root, { recursive: true, mode: 0o700 }); }
    catch { return "none"; }
    if (exclusive) {
      let fd;
      try { fd = fs.openSync(lockFile, fs.constants.O_RDWR | fs.constants.O_CREAT | EXLOCK); }
      catch (e) { return e?.code === "EBUSY" ? "busy" : "none"; }
      // For a person looking at the folder after a crash; the hold is what counts.
      try { fs.ftruncateSync(fd, 0); fs.writeSync(fd, `${pid}\n`); } catch { /* still held */ }
      held = fd;
      return "held";
    }
    for (let tries = 0; tries < 2; tries++) {
      try {
        fs.writeFileSync(lockFile, `${pid}\n`, { flag: "wx" });
        held = true;
        return "held";
      } catch (e) {
        if (e?.code !== "EEXIST") return "none";
      }
      const owner = lockOwner();
      // Gone meanwhile: try again.
      if (owner === undefined) continue;
      if (owner === null) {
        let age;
        try { age = Date.now() - fs.statSync(lockFile).mtimeMs; }
        catch { continue; }
        if (age < UNNAMED_LOCK_STALE_MS) return "busy";
      } else if (owner !== pid && alive(owner)) {
        return "busy";
      }
      // Stale. Two servers taking over the same stale file at the same moment
      // could both get through here: a gap of microseconds, after a crash.
      try { fs.rmSync(lockFile, { force: true }); }
      catch { return "none"; }
    }
    return "busy";
  }

  /** Let go of the hold, if this claim has it; run.lock is removed with it. */
  function unlock() {
    if (held === null) return;
    const fd = held;
    held = null;
    if (exclusive) {
      try { fs.closeSync(fd); } catch { /* closed all the same when the process ends */ }
      // Another server may have opened it since: then it cannot be removed, which is right.
      try { fs.rmSync(lockFile, { force: true }); } catch { /* held by the next server */ }
    } else if (lockOwner() === pid) {
      try { fs.rmSync(lockFile, { force: true }); } catch { /* left for the next start to take over */ }
    }
  }

  /**
   * Another server already running on this data folder → { port }; else
   * null (no file, or a stale one, which write() will replace). Leaves the
   * file alone either way.
   */
  async function running() {
    const found = readRunFile(root);
    if (!found) return null;
    // A file naming this very process was left by an earlier one with the
    // same id; one whose process has ended cannot answer: both are stale.
    if (found.pid === pid || !alive(found.pid)) return null;
    return (await provesItself(found.port, found.secret, { timeoutMs })) ? { port: found.port } : null;
  }

  return {
    file,

    /** The proof for a nonce (the health route's `proof`), or null for a nonce that is not one. */
    prove: nonce => proofFor(secret, nonce),

    /** This run's id (see the top of this file). */
    runId: () => runIdFor(secret),

    /** The mac of a ticket with these parts, or null when they are not a ticket's: what the ticket book checks with. */
    openMac(expires, nonce) {
      const ticket = openTicketFor(secret, expires, nonce);
      return ticket ? ticket.slice(ticket.lastIndexOf(".") + 1) : null;
    },

    /** A new ticket that works for `lifeMs` from now (the computer's own clock), or null for a life the server would refuse. */
    openTicket(lifeMs) {
      if (!Number.isSafeInteger(lifeMs) || lifeMs <= 0 || lifeMs > MAX_TICKET_LIFE_MS) return null;
      return openTicketFor(secret, Date.now() + lifeMs, crypto.randomBytes(16).toString("hex"));
    },

    /**
     * May this server start on its data folder? → null when it may: it now
     * holds the data folder (or no hold can be had there, and no other server
     * proved itself). Otherwise another server runs there or is starting:
     * { port, proved: true } once it proved itself on that port, or, when it
     * did not within `waitMs`, { port: <the port run.json names> | null,
     * proved: false }. A refused claim lets go of anything it took.
     */
    async claim() {
      const until = Date.now() + waitMs;
      for (;;) {
        const hold = lock();
        const other = await running();
        if (other) {
          unlock();
          return { port: other.port, proved: true };
        }
        if (hold !== "busy") return null;
        if (Date.now() >= until) return { port: readRunFile(root)?.port ?? null, proved: false };
        await sleep(pollMs);
      }
    },

    running,

    /** Write (or replace) the file for this server, now listening on `port`. Rejects when it cannot. */
    async write(port) {
      const text = `${JSON.stringify({ port, pid, secret, startedAt: now().toISOString() }, null, 2)}\n`;
      // Whole or not at all: a temporary file beside it, then renamed over it.
      const tmp = `${file}.${pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      try {
        fs.writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
        await replace(tmp, file, { platform, retryMs });
      } catch (err) {
        try { fs.rmSync(tmp, { force: true }); } catch { /* it was never made */ }
        throw err;
      }
    },

    /**
     * Remove the file if it still holds this server's secret, and let go of
     * the data folder. → whether the file was removed.
     */
    remove() {
      let removed = false;
      const found = readRunFile(root);
      if (found && found.secret === secret) {
        try { fs.rmSync(file); removed = true; }
        catch { /* removed = false */ }
      }
      unlock();
      return removed;
    }
  };
}
