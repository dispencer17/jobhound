// The last look at a stage before it is used: nothing in it that must not
// ship. It answers with a list of problems; an empty list means the stage is
// clean.
//
//   · Only these at the top: the Node binary, apps/ (server and web only),
//     node_modules/, staged.json, THIRD-PARTY-LICENSES.txt. So no other
//     folder of the repository can be in a stage, whatever it is called.
//   · No folder named secrets or .git anywhere.
//   · No test folder: none outside node_modules, none in our own packages
//     (node_modules/@job-hound/*), and in a third-party package only one that
//     the package's own code loads (planPackage keeps exactly those).
//   · No .env file, no *.local.json, no links.
//   · No file contains any of the given texts (the repo's folder, the user's
//     name): they are passed in at run time, so they are written nowhere.
//   · No folder or file with a name on the project's own list, if it keeps
//     one (readNever): names of private material kept beside the code. The
//     list is read at run time too, so this file names none of it.
import fs from "node:fs";
import path from "node:path";

import { planPackage } from "./prune.mjs";

const TOP_LEVEL = new Set(["node", "node.exe", "apps", "node_modules", "staged.json", "THIRD-PARTY-LICENSES.txt"]);
const APPS = new Set(["server", "web"]);
const NEVER_ANYWHERE = new Set(["secrets", ".git"]);
const TEST_DIRS = new Set(["test", "tests", "__tests__"]);
const SECRET_FILE = /^(?:\.env(?:\..*)?|.*\.local\.json)$/i;

/**
 * What no staged file may contain, read from this machine at run time: the
 * user's name (as a whole word: it is the folder name in every path under
 * the home folder) and the repo's folder in the forms a program writes it.
 * A user name shorter than three letters would be found everywhere, so then
 * the home folder's path is looked for instead.
 *
 * @param {{repo: string, home: string, names: string[]}} o
 * @returns {{text: string, label: string, word?: boolean}[]}
 */
export function localTexts({ repo, home, names }) {
  const forms = p => {
    const back = p.replace(/\//g, "\\");
    const fwd = p.replace(/\\/g, "/");
    return [...new Set([p, back, fwd, back.replace(/\\/g, "\\\\"), `file:///${fwd.replace(/^\//, "")}`])];
  };
  const texts = [];
  for (const f of repo ? forms(repo) : []) texts.push({ text: f, label: "this repo's folder" });
  const unique = [...new Set(names.map(n => String(n || "").trim()).filter(Boolean))];
  for (const n of unique) {
    if (n.length >= 3) texts.push({ text: n, label: "the user's name", word: true });
  }
  if (home && unique.some(n => n.length < 3)) for (const f of forms(home)) texts.push({ text: f, label: "the user's home folder" });
  return texts;
}

/**
 * Turn texts to look for into byte patterns. A `word` text only counts when
 * no letter, digit or underscore touches it on either side ("jdoe" is found
 * in "C:\Users\jdoe\x" but not in "jdoeson"). Each text is looked for as
 * given, in lower case, in upper case and capitalised.
 *
 * @param {{text: string, label: string, word?: boolean}[]} texts
 */
export function needlesOf(texts) {
  const out = [];
  for (const t of texts) {
    const s = String(t.text || "");
    if (!s) continue;
    const forms = new Set([s, s.toLowerCase(), s.toUpperCase(), s[0].toUpperCase() + s.slice(1).toLowerCase()]);
    for (const f of forms) out.push({ bytes: Buffer.from(f, "utf8"), label: t.label, word: t.word === true });
  }
  return out;
}

const WORDISH = b => (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || b === 0x5f;

// Look for a needle starting at a position in [from, limit).
function findIn(buf, needle, from, limit) {
  let at = buf.indexOf(needle.bytes, from);
  while (at >= 0 && at < limit) {
    if (!needle.word) return true;
    const before = at > 0 ? buf[at - 1] : 0x20;
    const after = at + needle.bytes.length < buf.length ? buf[at + needle.bytes.length] : 0x20;
    if (!WORDISH(before) && !WORDISH(after)) return true;
    at = buf.indexOf(needle.bytes, at + 1);
  }
  return false;
}

/** The labels of the needles a file contains. Read in pieces, so a 400 MB program costs no 400 MB of memory. */
export function fileContains(file, needles) {
  if (!needles.length) return [];
  // The tail carried from one piece to the next: long enough for any needle
  // plus the byte before it, which a `word` needle looks at.
  const longest = Math.max(...needles.map(n => n.bytes.length)) + 1;
  const size = 8 * 1024 * 1024;
  const buf = Buffer.alloc(size + longest + 1);
  const hits = new Set();
  const fd = fs.openSync(file, "r");
  try {
    let carry = 0;       // bytes kept from the end of the last piece
    let checked = 0;     // how many of them were already looked at as a start
    let pos = 0;
    for (;;) {
      const read = fs.readSync(fd, buf, carry, size, pos);
      const len = carry + read;
      if (len === 0) break;
      const view = buf.subarray(0, len);
      const last = read === 0;
      // A match must start before the carried tail, or it is found next time,
      // with the byte before it carried along.
      const limit = last ? len : Math.max(0, len - longest);
      for (const n of needles) if (!hits.has(n.label) && findIn(view, n, checked, limit)) hits.add(n.label);
      if (last) break;
      pos += read;
      const keep = Math.min(longest + 1, len);
      checked = Math.max(0, limit - (len - keep));
      carry = keep;
      buf.copy(buf, 0, len - keep, len);
    }
  } finally {
    fs.closeSync(fd);
  }
  return [...hits];
}

/** The keys a never-ship list may have. */
const NEVER_KEYS = new Set(["about", "folders", "files"]);

/**
 * A project's own list of names no stage may hold, from a JSON file:
 * { "about": "...", "folders": [...], "files": [...] }. No file means no
 * list. A file that is there but cannot be read as such a list throws: a
 * broken list must stop the build, not pass as an empty one. That includes
 * any other key, since a misspelt "folder" would otherwise read as no list.
 *
 * @param {string} file
 * @returns {{folders: string[], files: string[]}}
 */
export function readNever(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (e) {
    if (e.code === "ENOENT") return { folders: [], files: [] };
    throw e;
  }
  let o;
  try { o = JSON.parse(text); } catch { throw new Error(`${path.basename(file)} is not JSON`); }
  const names = v => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.some(n => typeof n !== "string" || !n.trim() || /[\\/]/.test(n))) {
      throw new Error(`${path.basename(file)}: "folders" and "files" are lists of plain names (no paths)`);
    }
    return v.map(n => n.trim().toLowerCase());
  };
  if (!o || typeof o !== "object" || Array.isArray(o)) throw new Error(`${path.basename(file)} is not a list of names`);
  const stray = Object.keys(o).filter(k => !NEVER_KEYS.has(k));
  if (stray.length) throw new Error(`${path.basename(file)}: ${stray.map(k => `"${k}"`).join(", ")} is not a key it takes (only "about", "folders" and "files")`);
  return { folders: names(o.folders), files: names(o.files) };
}

/**
 * Check a stage folder.
 *
 * @param {string} stage
 * @param {{needles?: ReturnType<typeof needlesOf>, never?: {folders?: string[], files?: string[]}}} [o]
 * @returns {{path: string, problem: string}[]}  paths relative to the stage, "/"-separated
 */
export function guardStage(stage, { needles = [], never = {} } = {}) {
  const problems = [];
  const say = (p, problem) => problems.push({ path: p, problem });
  const neverFolders = new Set((never.folders || []).map(n => n.toLowerCase()));
  const neverFiles = new Set((never.files || []).map(n => n.toLowerCase()));

  for (const e of fs.readdirSync(stage, { withFileTypes: true })) {
    if (!TOP_LEVEL.has(e.name)) say(e.name, "is not part of a stage (only node, apps/, node_modules/, staged.json and THIRD-PARTY-LICENSES.txt are)");
  }
  if (fs.existsSync(path.join(stage, "apps"))) {
    for (const e of fs.readdirSync(path.join(stage, "apps"), { withFileTypes: true })) {
      if (!APPS.has(e.name)) say(`apps/${e.name}`, "is not part of a stage (only apps/server and apps/web are)");
    }
  }

  // Third-party test folders: allowed only when the package loads them.
  const loadedDirs = new Map();   // package folder → Set of kept folder paths
  const keptIn = pkgDir => {
    if (!loadedDirs.has(pkgDir)) {
      let kept = new Set();
      try { kept = new Set(planPackage(path.join(stage, pkgDir)).keptDirs.map(k => k.dir)); } catch { /* no package.json: nothing is allowed */ }
      loadedDirs.set(pkgDir, kept);
    }
    return loadedDirs.get(pkgDir);
  };
  // "node_modules/a/node_modules/@b/c/lib/test" → ["node_modules/a/node_modules/@b/c", "lib/test"]
  const splitPackage = rel => {
    const parts = rel.split("/");
    const i = parts.lastIndexOf("node_modules");
    if (i < 0 || i + 1 >= parts.length) return null;
    const take = parts[i + 1].startsWith("@") ? 2 : 1;
    return [parts.slice(0, i + 1 + take).join("/"), parts.slice(i + 1 + take).join("/")];
  };

  const walk = rel => {
    for (const e of fs.readdirSync(path.join(stage, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const parts = r.split("/");
      if (e.isSymbolicLink()) { say(r, "is a link; a stage holds only real files"); continue; }
      if (e.isDirectory()) {
        const lower = e.name.toLowerCase();
        if (NEVER_ANYWHERE.has(lower) || neverFolders.has(lower)) { say(r, `is a ${e.name} folder`); continue; }
        // Already refused above as not part of a stage: one problem for the folder, not one per file in it.
        if ((parts.length === 1 && !TOP_LEVEL.has(e.name)) || (parts.length === 2 && parts[0] === "apps" && !APPS.has(e.name))) continue;
        // The package the folder is in: the one after the last node_modules.
        const split = parts.includes("node_modules") ? splitPackage(r) : null;
        // (A package that is itself called "test" is a package, not a test folder.)
        if (TEST_DIRS.has(lower) && !(split && split[1] === "")) {
          const ours = split && split[0].split("/").at(-2) === "@job-hound";
          const sub = split && !ours ? split[1] : "";
          const loaded = sub && [...keptIn(split[0])].some(k => sub === k || sub.startsWith(k + "/"));
          if (!loaded) { say(r, "is a test folder"); continue; }
        }
        walk(r);
      } else if (e.isFile()) {
        if (SECRET_FILE.test(e.name)) { say(r, "is a settings file that may hold secrets"); continue; }
        if (neverFiles.has(e.name.toLowerCase())) { say(r, "is a file this project never ships"); continue; }
        for (const label of fileContains(path.join(stage, r), needles)) say(r, `contains ${label}`);
      }
    }
  };
  walk("");
  return problems;
}
