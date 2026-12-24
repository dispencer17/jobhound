// Made-up trees for the staging tests, in temporary folders the tests remove.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** A new empty temporary folder; `t.after` removes it. */
export function tempDir(t, prefix = "jh-desktop-test-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

/**
 * Write files under `root`. Keys are "/"-separated paths; a value that is
 * not a string or Buffer is written as JSON (for package.json files).
 */
export function writeTree(root, files) {
  for (const [rel, value] of Object.entries(files)) {
    const file = path.join(root, ...rel.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value, null, 2));
  }
  return root;
}

/** A folder link that needs no special rights on Windows (a junction there). */
export function linkDir(target, link) {
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
}

/** Every file under a folder, "/"-separated and sorted. */
export function filesUnder(dir) {
  const out = [];
  const walk = rel => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else out.push(r);
    }
  };
  walk("");
  return out.sort();
}
