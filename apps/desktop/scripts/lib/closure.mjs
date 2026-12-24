// The run-time dependency closure of a few packages: what must ship for them
// to run, worked out from package.json files and the node_modules folders
// that hold them, the way Node finds packages.
//
//   dependencies          followed; a missing one is an error
//   optionalDependencies  followed when installed and made for this platform
//                         (package.json "os", "cpu", "libc"); otherwise left out
//   peerDependencies      not followed. Listed in `peers` when installed and
//                         not in the closure by another road, so the report
//                         can say what was left out
//   devDependencies       never
//
// Each name is resolved from the folder of the package that asks for it:
// <dir>/node_modules/<name>, then the same in each parent folder, so a nested
// copy wins over a hoisted one. Folders are compared by real path, so a
// workspace link and its target are one package.
import fs from "node:fs";
import path from "node:path";

/** package.json of a folder, or null when there is none or it does not parse. */
export function readPackageJson(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")); }
  catch { return null; }
}

/** Node's lookup for a package name from a folder → its real folder, or "" when not installed. */
export function resolvePackageDir(name, fromDir) {
  let dir = path.resolve(fromDir);
  for (;;) {
    // A package's own node_modules folder is never "inside" itself twice:
    // Node skips a node_modules/node_modules lookup, and so does this.
    if (path.basename(dir) !== "node_modules") {
      const candidate = path.join(dir, "node_modules", ...name.split("/"));
      if (fs.existsSync(path.join(candidate, "package.json"))) return fs.realpathSync(candidate);
    }
    const parent = path.dirname(dir);
    if (parent === dir) return "";
    dir = parent;
  }
}

const asList = v => (Array.isArray(v) ? v : typeof v === "string" ? [v] : []).map(String);

// npm's rule for "os", "cpu" and "libc": a "!x" entry refuses x; plain
// entries, when there are any, are the only values allowed.
function listAllows(list, value) {
  const items = asList(list);
  if (!items.length) return true;
  if (items.includes(`!${value}`)) return false;
  const plain = items.filter(x => !x.startsWith("!"));
  return plain.length === 0 || plain.includes(value);
}

/** Does a package's package.json say it runs on this platform? */
export function fitsPlatform(pkg, { platform = process.platform, arch = process.arch, libc = "" } = {}) {
  if (!listAllows(pkg?.os, platform) || !listAllows(pkg?.cpu, arch)) return false;
  // libc only means something on Linux, and only when we know which one runs.
  return platform !== "linux" || !libc || listAllows(pkg?.libc, libc);
}

/** On Linux, "glibc" or "musl" (what npm's "libc" field names); elsewhere "". */
export function currentLibc() {
  if (process.platform !== "linux") return "";
  try { return process.report.getReport().header.glibcVersionRuntime ? "glibc" : "musl"; }
  catch { return ""; }
}

/**
 * Walk the closure.
 *
 * @param {object} o
 * @param {{name?: string, dir: string}[]} o.roots   the packages to start from (folders with a package.json)
 * @param {string} [o.platform] @param {string} [o.arch] @param {string} [o.libc]
 * @param {(name: string, requiredBy: string) => string | null} [o.leaveOut]
 *        a reason to leave a package out (and everything only it brings), or null
 * @returns {{
 *   packages: {name: string, version: string, dir: string, root: boolean, requiredBy: string[], optional: boolean}[],
 *   leftOut: {name: string, version: string, requiredBy: string, reason: string}[],
 *   peers: {name: string, version: string, requiredBy: string, optional: boolean}[]
 * }}  packages in the order they were found; `dir` is the real folder
 */
export function dependencyClosure({ roots, platform = process.platform, arch = process.arch, libc = currentLibc(), leaveOut = () => null }) {
  const found = new Map();      // real dir → entry
  const leftOut = new Map();    // name@reason → entry
  const peerCandidates = [];
  const queue = [];

  for (const r of roots) {
    const dir = fs.realpathSync(r.dir);
    const pkg = readPackageJson(dir);
    if (!pkg) throw new Error(`There is no package.json in ${r.dir}.`);
    if (found.has(dir)) continue;
    found.set(dir, { name: pkg.name || r.name || path.basename(dir), version: String(pkg.version || ""), dir, root: true, requiredBy: [], optional: false });
    queue.push(dir);
  }

  const leave = (name, version, requiredBy, reason) => {
    const key = `${name}\u0000${reason}`;
    if (!leftOut.has(key)) leftOut.set(key, { name, version, requiredBy, reason });
  };

  while (queue.length) {
    const dir = queue.shift();
    const pkg = readPackageJson(dir) || {};
    const me = found.get(dir);
    // npm: a name in both lists is optional.
    const wanted = new Map();
    for (const n of Object.keys(pkg.dependencies || {})) wanted.set(n, "dependency");
    for (const n of Object.keys(pkg.optionalDependencies || {})) wanted.set(n, "optional");

    for (const [name, kind] of wanted) {
      const at = resolvePackageDir(name, dir);
      if (!at) {
        if (kind === "dependency" && !leaveOut(name, me.name)) throw new Error(`${me.name} needs ${name}, which is not installed. Run npm ci at the repo root.`);
        leave(name, "", me.name, "not installed (an optional package; npm installs only the ones made for this platform)");
        continue;
      }
      const dep = readPackageJson(at) || {};
      if (!fitsPlatform(dep, { platform, arch, libc })) {
        leave(name, String(dep.version || ""), me.name, `made for another platform (${[asList(dep.os).join("/"), asList(dep.cpu).join("/")].filter(Boolean).join(", ")})`);
        continue;
      }
      const reason = leaveOut(name, me.name);
      if (reason) { leave(name, String(dep.version || ""), me.name, reason); continue; }
      const seen = found.get(at);
      if (seen) {
        if (!seen.requiredBy.includes(me.name)) seen.requiredBy.push(me.name);
        if (kind === "dependency") seen.optional = false;
        continue;
      }
      found.set(at, { name, version: String(dep.version || ""), dir: at, root: false, requiredBy: [me.name], optional: kind === "optional" });
      queue.push(at);
    }

    for (const name of Object.keys(pkg.peerDependencies || {})) {
      if (wanted.has(name)) continue;
      peerCandidates.push({ name, from: dir, requiredBy: me.name, optional: pkg.peerDependenciesMeta?.[name]?.optional === true });
    }
  }

  // A peer that something else brings in is shipped anyway; the rest is reported.
  const peers = [];
  const peerSeen = new Set();
  for (const p of peerCandidates) {
    const at = resolvePackageDir(p.name, p.from);
    if (!at || found.has(at) || peerSeen.has(at)) continue;
    peerSeen.add(at);
    peers.push({ name: p.name, version: String(readPackageJson(at)?.version || ""), requiredBy: p.requiredBy, optional: p.optional });
  }

  return { packages: [...found.values()], leftOut: [...leftOut.values()], peers };
}

/**
 * Where a package folder from the repo goes in the stage.
 *
 * @param {string} realDir                 the package's real folder
 * @param {object} o
 * @param {string} o.repo                  the repo root
 * @param {string} o.out                   the stage folder
 * @param {{from: string, to: string}[]} o.workspaces  workspace folders and their places in the stage
 * @returns {string} the folder in the stage
 */
export function stagedPathOf(realDir, { repo, out, workspaces }) {
  for (const w of workspaces) {
    const rel = path.relative(w.from, realDir);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) return path.join(w.to, rel);
  }
  const rel = path.relative(repo, realDir);
  if (rel.startsWith("..") || path.isAbsolute(rel) || !rel.split(path.sep).includes("node_modules")) {
    throw new Error(`A dependency was found outside the repo's node_modules folders, so it cannot be staged: ${realDir}`);
  }
  return path.join(out, rel);
}
