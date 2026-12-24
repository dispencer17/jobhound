// Make a folder hold exactly a planned set of files, touching only what
// changed. A copied file takes its source's modification time, so the next
// run can tell by size and time that it is already there; a written file is
// compared byte for byte. Anything in the folder that is not in the plan is
// removed, empty folders too. Running it twice with the same plan changes
// nothing the second time.
import fs from "node:fs";
import path from "node:path";

/**
 * @param {string} out   the folder (created when missing)
 * @param {Map<string, {src: string} | {content: string | Buffer}>} plan
 *        "/"-separated paths relative to `out` → a file to copy or the bytes to write
 * @returns {{copied: number, written: number, unchanged: number, removed: number}}
 */
export function syncFolder(out, plan) {
  const counts = { copied: 0, written: 0, unchanged: 0, removed: 0 };
  // Windows and macOS file names ignore case: compare that way there.
  const fold = process.platform === "win32" || process.platform === "darwin" ? s => s.toLowerCase() : s => s;
  const wanted = new Map([...plan.keys()].map(k => [fold(k), k]));
  const wantedDirs = new Set();
  for (const k of wanted.keys()) {
    const parts = k.split("/");
    for (let i = 1; i < parts.length; i++) wantedDirs.add(parts.slice(0, i).join("/"));
  }

  fs.mkdirSync(out, { recursive: true });
  // Take away what does not belong, deepest first.
  const prune = rel => {
    for (const e of fs.readdirSync(path.join(out, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const full = path.join(out, r);
      const key = fold(r);
      if (e.isDirectory() && !e.isSymbolicLink()) {
        if (!wantedDirs.has(key)) { fs.rmSync(full, { recursive: true, force: true }); counts.removed++; continue; }
        prune(r);
      } else if (!wanted.has(key) || wanted.get(key) !== r || !e.isFile()) {
        // Not planned, planned under another case, or not a plain file.
        fs.rmSync(full, { recursive: true, force: true });
        counts.removed++;
      }
    }
  };
  prune("");

  for (const [rel, what] of [...plan.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const dest = path.join(out, ...rel.split("/"));
    let have = null;
    try { have = fs.statSync(dest); } catch { /* not there yet */ }
    if (have && !have.isFile()) { fs.rmSync(dest, { recursive: true, force: true }); have = null; }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if ("src" in what) {
      const src = fs.statSync(what.src);
      if (have && have.size === src.size && Math.abs(have.mtimeMs - src.mtimeMs) < 2) { counts.unchanged++; continue; }
      fs.copyFileSync(what.src, dest);
      fs.utimesSync(dest, src.atime, src.mtime);
      counts.copied++;
    } else {
      const bytes = Buffer.isBuffer(what.content) ? what.content : Buffer.from(String(what.content), "utf8");
      if (have && have.size === bytes.length && fs.readFileSync(dest).equals(bytes)) { counts.unchanged++; continue; }
      fs.writeFileSync(dest, bytes);
      counts.written++;
    }
  }
  return counts;
}

/** Every file under a folder → "/"-separated relative paths with sizes. */
export function listFiles(dir) {
  const out = [];
  const walk = rel => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else if (e.isFile()) out.push({ rel: r, bytes: fs.statSync(path.join(dir, r)).size });
    }
  };
  walk("");
  return out;
}
