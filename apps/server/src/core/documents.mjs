// The document store: the user's resumes, CVs and tailored output, kept as
// ordinary files under <data>/documents and addressed by a relative path
// with forward slashes ("tailored/2026-12-08_acme_engineer/Resume.docx").
//
// resolve() IS A SECURITY BOUNDARY. The relative path comes straight from a
// URL — typed by a paired phone, or produced by a model — and every other
// method here goes through resolve() before it touches the disk. If resolve()
// lets one bad path through, a request can read or overwrite any file this
// user can. So it does not try to "clean up" a path: anything unusual is
// refused, on every platform, even where the local filesystem would accept it
// (a data folder copied from a Mac to a Windows PC must keep working).
//
// All methods are synchronous, like the database: callers may `await` them
// or not.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

// Half-written uploads live under this name until they are complete. Callers
// can neither address such a file nor see it in a listing.
const TEMP_PREFIX = ".jh-tmp-";
// Compared without regard to case: on Windows and macOS ".JH-TMP-x" opens the
// very same file as ".jh-tmp-x".
const isTempName = name => name.toLowerCase().startsWith(TEMP_PREFIX);
// A put() is one synchronous write, over in well under a second, so a temp
// file this old was left by a crash. The margin is for another process (the
// one-time importer) that may be in the middle of its own write.
const STALE_TEMP_MS = 60 * 60 * 1000;
const MAX_PATH = 1024;
const MAX_SEGMENT = 255;

// Names Windows routes to a device instead of a file, with or without an
// extension ("NUL.txt" is still the null device, "COM1" is a serial port).
// Writing to one loses the data silently; reading from one can hang.
const RESERVED = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$|clock\$)$/i;

function badPath(reason) {
  // The message never contains the data folder or the path that was asked
  // for: routes hand it straight to the client.
  const err = new Error(`That document path is not allowed: ${reason}.`);
  err.code = "BAD_DOCUMENT_PATH";
  err.status = 400;
  return err;
}

function notFound() {
  const err = new Error("That document does not exist.");
  err.code = "ENOENT";
  err.status = 404;
  return err;
}

// A disk error, reworded: Node's own messages include the absolute path.
function failed(action, cause) {
  const err = new Error(`Could not ${action} that document (${cause?.code || "unknown error"}).`, { cause });
  err.code = cause?.code;
  return err;
}

// The document exists but cannot be replaced or deleted right now: Word has
// it open, a download of it is still running, or it is marked read-only.
// Windows reports all of these as one of three codes. It is the user's to
// fix, so it gets a sentence they can act on and a 409 rather than a 500.
const IN_USE = new Set(["EPERM", "EACCES", "EBUSY"]);

function inUse(action, cause) {
  const err = new Error(`That document is open in another program or is read-only, so it could not be ${action}. ` +
    "Close it and try again.", { cause });
  err.code = cause.code;
  err.status = 409;
  return err;
}

// Part of the path that should be a folder is a document. The message names
// no path: the route hands it straight to the client.
function fileInTheWay(cause) {
  const err = new Error("Part of that path is a document, not a folder, so nothing can be saved inside it.", { cause });
  err.code = "ENOTDIR";
  err.status = 409;
  return err;
}

const isMissing = err => err?.code === "ENOENT" || err?.code === "ENOTDIR";

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || !(rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
}

// Block for a moment. Only used between rename attempts on Windows.
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function checkSegment(segment) {
  if (segment === "") throw badPath("it has an empty part (a doubled or trailing slash)");
  if (segment === "." || segment === "..") throw badPath("it steps to another folder with \".\" or \"..\"");
  if (segment.length > MAX_SEGMENT) throw badPath("one of its names is too long");
  // Windows drops trailing dots and spaces, so "a." and "a" would be the same
  // file there and two files elsewhere — and "NUL " would be the null device.
  if (/[. ]$/.test(segment)) throw badPath("a name ends with a dot or a space");
  if (RESERVED.test(segment.split(".")[0].replace(/[ .]+$/, ""))) throw badPath("it uses a name Windows reserves for a device");
  if (isTempName(segment)) throw badPath("that name is used for uploads in progress");
}

/** "a/b/c.docx" → ["a", "b", "c.docx"], or throws. `allowRoot` lets "" mean the root folder (for list). */
function segmentsOf(rel, { allowRoot = false } = {}) {
  if (typeof rel !== "string") throw badPath("it must be text");
  if (rel === "") {
    if (allowRoot) return [];
    throw badPath("it is empty");
  }
  if (rel.length > MAX_PATH) throw badPath("it is too long");
  // Half of a surrogate pair is not a character. The filesystem stores every
  // such half as the same "?" mark, so two different broken names would be
  // one file, and a listing would hand back a name nobody asked for.
  if (!rel.isWellFormed()) throw badPath("it is not valid text");
  // NUL cuts a path short inside the operating system; the other control
  // characters cannot be stored on Windows and corrupt HTTP headers.
  if (/[\u0000-\u001f\u007f]/.test(rel)) throw badPath("it contains a control character");
  // A backslash is a separator on Windows and a plain character elsewhere, so
  // "a\..\..\b" would mean different things on different machines. Refusing
  // it also covers UNC ("\\server\share") and device ("\\?\C:\") paths.
  if (rel.includes("\\")) throw badPath("it contains a backslash");
  // A colon is a drive letter ("C:foo" is relative to drive C's current
  // folder, not to our root) or an NTFS alternate data stream ("a.txt:hidden").
  if (rel.includes(":")) throw badPath("it contains a colon");
  // Wildcards and the rest of what Windows cannot store in a name.
  if (/[<>"|?*]/.test(rel)) throw badPath("it contains one of < > \" | ? *");
  if (rel.startsWith("/")) throw badPath("it is an absolute path");
  const segments = rel.split("/");
  segments.forEach(checkSegment);
  return segments;
}

/**
 * @param {string} root  the documents folder (paths.documents)
 * @param {{now?: () => Date}} [opts]  the clock, only used to judge how old a leftover temp file is
 */
export function createDocuments(root, { now = () => new Date() } = {}) {
  if (typeof root !== "string" || !root.trim()) throw new TypeError("createDocuments needs the documents root folder.");
  root = path.resolve(root);

  // Delete what a crash left behind in one folder: temp files from uploads
  // that never finished. Nobody can address or list them, so without this
  // they would sit there for good — and keep an otherwise empty
  // "tailored/<role>" folder alive in the app. Best effort: never throws.
  function sweepTemps(dir) {
    let names;
    try { names = fs.readdirSync(dir); } catch { return; }
    const cutoff = new Date(now()).getTime() - STALE_TEMP_MS;
    for (const name of names) {
      if (!isTempName(name)) continue;
      const file = path.join(dir, name);
      try {
        const st = fs.lstatSync(file);
        // Only a plain file is ever ours; a folder or link with that name is someone's own.
        if (st.isFile() && st.mtimeMs < cutoff) fs.unlinkSync(file);
      } catch { /* in use, or already gone */ }
    }
  }

  // Remove folders that have become empty, from `dir` up to (never including)
  // the root. Folders exist only because a document is in them, as in the
  // object storage this replaces; an empty one would show in the app as a
  // "tailored/<role>" entry with nothing inside.
  function pruneEmpty(dir) {
    for (; dir !== root && isInside(root, dir); dir = path.dirname(dir)) {
      try {
        // A link or junction is something the user set up, not a folder we
        // made — and Windows removes a junction with rmdir even while the
        // folder behind it still has documents in it.
        if (fs.lstatSync(dir).isSymbolicLink()) break;
      } catch { break; }
      sweepTemps(dir);
      try { fs.rmdirSync(dir); } catch { break; }      // not empty (or in use): stop climbing
    }
  }

  // The checks above are about the TEXT of the path. This one is about the
  // disk: a link or junction inside the root can point anywhere, and the
  // text of "escape/secret.txt" looks perfectly innocent. So the nearest
  // part of the path that exists is resolved for real and must still be
  // inside the real root. (Whatever does not exist yet cannot be a link.)
  // This runs just before each use; a link swapped in between the check and
  // the use is not defended against — that takes a local attacker who
  // already has the user's files.
  function assertNoEscape(abs) {
    let realRoot;
    try { realRoot = fs.realpathSync(root); }
    catch (err) {
      if (isMissing(err)) return;       // no root folder yet, so nothing under it either
      throw failed("check", err);
    }
    for (let probe = abs; probe !== root && isInside(root, probe); probe = path.dirname(probe)) {
      try { fs.lstatSync(probe); }
      catch (err) {
        if (isMissing(err)) continue;   // not there yet: look at its parent
        throw failed("check", err);
      }
      let real;
      // lstat found something but it cannot be resolved: a link to nowhere,
      // which a write would otherwise follow and create a file outside.
      try { real = fs.realpathSync(probe); }
      catch { throw badPath("it goes through a link that cannot be followed"); }
      if (!isInside(realRoot, real)) throw badPath("it leads outside the documents folder");
      return;
    }
  }

  function locate(segments) {
    const abs = path.join(root, ...segments);
    // Cannot fail after the checks in segmentsOf — kept so that a future
    // mistake there is caught here instead of becoming a traversal.
    if (!isInside(root, abs) || (segments.length > 0 && abs === root)) throw badPath("it leads outside the documents folder");
    assertNoEscape(abs);
    return abs;
  }

  const fileStat = abs => {
    try { return fs.statSync(abs); }
    catch (err) {
      if (isMissing(err)) return null;
      throw failed("read", err);
    }
  };

  // Windows refuses a rename while a virus scanner or the search indexer has
  // the brand-new file open for a moment. A few short retries ride that out.
  function renameOver(from, to) {
    for (let attempt = 0; ; attempt++) {
      try { return fs.renameSync(from, to); }
      catch (err) {
        const passing = process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(err.code);
        if (!passing || attempt >= 5) throw err;
        pause(20 * (attempt + 1));
      }
    }
  }

  /** → the absolute path for a document, or throws BAD_DOCUMENT_PATH. */
  function resolve(rel) {
    return locate(segmentsOf(rel));
  }

  /** One folder level, newest first. A missing folder is an empty list. */
  function list(prefix = "") {
    if (prefix === null) prefix = "";
    if (typeof prefix !== "string") throw badPath("it must be text");
    if (prefix.startsWith("/")) throw badPath("it is an absolute path");
    const folder = prefix.replace(/\/+$/, "");          // "tailored/" and "tailored" are the same folder
    const dir = locate(segmentsOf(folder, { allowRoot: true }));

    let names;
    try { names = fs.readdirSync(dir); }
    catch (err) {
      if (isMissing(err)) return [];
      throw failed("list", err);
    }
    const out = [];
    for (const name of names) {
      const rel = folder ? `${folder}/${name}` : name;
      let st;
      // Anything resolve() would refuse — a leftover temp file, a link that
      // leaves the root, a name another platform could not hold — is left
      // out, so every path in a listing can be handed straight back to us.
      try { st = fs.statSync(resolve(rel)); } catch { continue; }
      if (!st.isFile() && !st.isDirectory()) continue;
      out.push({ name, path: rel, size: st.isFile() ? st.size : 0, updated_at: st.mtime.toISOString(), isDir: st.isDirectory() });
    }
    return out.sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  /**
   * Save a document, creating folders as needed. → { path, size }
   *
   * ATOMIC: the bytes go to a temp file in the same folder, which is then
   * renamed over the target. A crash or a full disk half-way leaves the old
   * document intact instead of a truncated resume that would later be
   * uploaded to an employer.
   */
  function put(rel, data) {
    const abs = resolve(rel);
    let bytes;
    if (typeof data === "string") bytes = Buffer.from(data, "utf8");
    else if (data instanceof Uint8Array) bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    else throw new TypeError("put needs the document's bytes (a Buffer, a Uint8Array or a string).");

    if (fileStat(abs)?.isDirectory()) {
      const err = new Error("There is a folder with that name, so a document cannot be saved there.");
      err.code = "EISDIR";
      err.status = 409;
      throw err;
    }
    const dir = path.dirname(abs);
    const temp = path.join(dir, TEMP_PREFIX + randomBytes(8).toString("hex"));
    let fd;
    let written = false;
    let foldersMade = false;
    try {
      fs.mkdirSync(dir, { recursive: true });
      foldersMade = true;
      fd = fs.openSync(temp, "wx");
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);                 // on disk before it takes the real name
      fs.closeSync(fd);
      fd = undefined;
      written = true;
      renameOver(temp, abs);
    } catch (err) {
      // Close before deleting: Windows will not delete an open file.
      if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } }
      try { fs.unlinkSync(temp); } catch { /* never created */ }
      // Folders made for a document that never arrived must not stay behind.
      pruneEmpty(dir);
      // A document sits where a folder of the path should be ("notes.txt/x.txt"
      // with notes.txt a file). The folder cannot be made (EEXIST right under
      // the file, ENOTDIR deeper down), or, on some systems, the temp file
      // cannot be opened inside it. The user asked for a path that cannot
      // exist, so it is theirs to fix: a 409 and a sentence, not a 500.
      if ((!foldersMade && (err?.code === "EEXIST" || err?.code === "ENOTDIR")) ||
          (!written && err?.code === "ENOTDIR")) throw fileInTheWay(err);
      // Only the rename touches the old document, so only there do these
      // codes mean "it is in use"; earlier they mean the folder is not writable.
      throw written && IN_USE.has(err?.code) ? inUse("replaced", err) : failed("save", err);
    }
    sweepTemps(dir);
    return { path: rel, size: bytes.length };
  }

  /** → the document's bytes. A missing document (or a folder) throws ENOENT with status 404. */
  function get(rel) {
    const abs = resolve(rel);
    if (!fileStat(abs)?.isFile()) throw notFound();
    try { return fs.readFileSync(abs); }
    catch (err) { throw isMissing(err) ? notFound() : failed("read", err); }
  }

  /** → { size, updated_at } for a file; null for a folder or nothing. */
  function stat(rel) {
    const st = fileStat(resolve(rel));
    return st?.isFile() ? { size: st.size, updated_at: st.mtime.toISOString() } : null;
  }

  /** → true when a file was removed. Folders are never removed by name. */
  function remove(rel) {
    const abs = resolve(rel);
    if (!fileStat(abs)?.isFile()) return false;
    try { fs.unlinkSync(abs); }
    catch (err) {
      if (isMissing(err)) return false;
      throw IN_USE.has(err?.code) ? inUse("removed", err) : failed("remove", err);
    }
    // Once the last document in a folder is gone the folder goes too.
    pruneEmpty(path.dirname(abs));
    return true;
  }

  /**
   * → fs.ReadStream. Throws ENOENT here, before any header is sent, rather
   * than as a stream error half-way through a response. `start`/`end` are byte
   * offsets (inclusive) for range requests. Destroy the stream if you stop early.
   */
  function stream(rel, { start, end } = {}) {
    const abs = resolve(rel);
    if (!fileStat(abs)?.isFile()) throw notFound();
    const range = {};
    if (Number.isInteger(start) && start >= 0) range.start = start;
    if (Number.isInteger(end) && end >= 0) range.end = end;
    // A range that ends before it starts is the client's mistake (a bad Range
    // header), so it is answered as one instead of as a server error.
    if (range.start !== undefined && range.end !== undefined && range.start > range.end) {
      const err = new Error("That byte range is not valid for this document.");
      err.code = "ERR_OUT_OF_RANGE";
      err.status = 416;
      throw err;
    }
    return fs.createReadStream(abs, range);
  }

  return { root, resolve, list, put, get, stat, remove, stream };
}
