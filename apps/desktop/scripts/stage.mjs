#!/usr/bin/env node
// Stage what the desktop shell ships as its server/ resources: one folder
// that runs on its own,
//
//   <stage>/node(.exe) <stage>/apps/server/src/index.mjs
//
//   node(.exe)                        the Node running this script (process.execPath)
//   apps/server/{package.json,src}    the server
//   apps/web/                         the web app it serves (BUNDLED_WEB_ROOT is ../../web/ from the server's source)
//   node_modules/@job-hound/...       agent-runtime and browser-gate-mcp, as real folders (package.json and src)
//   node_modules/...                  the run-time closure of those three packages (scripts/lib/closure.mjs),
//                                     pruned of what never runs (scripts/lib/prune.mjs)
//   THIRD-PARTY-LICENSES.txt          every shipped package's licence, and Node's (from beside the
//                                     binary, else apps/desktop/licences/node-<version>-LICENSE)
//   staged.json                       what was staged: versions, sizes, flags, platform
//
// Staging refuses, before it touches the folder, when Node's licence text is
// nowhere, or when a package's licence is off the permissive list and
// apps/desktop/licence-approvals.json does not list that name, version and
// licence (see scripts/lib/licences.mjs).
//
// Usage: node scripts/stage.mjs [--with-claude] [--check] [--out <folder>] [--quiet]
//
//   --with-claude   ship the Claude agent SDK's own program (the per-platform
//                   package, several hundred MB). Without it Job Hound uses
//                   the user's own installed `claude`.
//   --check         after staging, copy the stage to a temporary folder and
//                   prove it runs there on its own (scripts/lib/check.mjs)
//   --out <folder>  stage somewhere else than apps/desktop/staged (a folder
//                   outside the repo, empty or made by this script before)
//   --quiet         print only problems and the check's results
//
// Staging again updates the folder in place: unchanged files are left alone,
// stale ones removed, so two runs give the same tree. Exit code 0 when the
// stage is complete and clean (and, with --check, runs).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { checkStage } from "./lib/check.mjs";
import { dependencyClosure, readPackageJson, stagedPathOf } from "./lib/closure.mjs";
import { satisfies } from "./lib/engines.mjs";
import { guardStage, localTexts, needlesOf, readNever } from "./lib/guard.mjs";
import { buildLicenceText, checkApprovals, declaredLicence, findNodeLicence, LICENCE_DIR, readApprovals } from "./lib/licences.mjs";
import { isLicenceFile, planPackage } from "./lib/prune.mjs";
import { listFiles, syncFolder } from "./lib/sync.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..");
const repo = path.resolve(desktop, "..", "..");
const DEFAULT_OUT = path.join(desktop, "staged");
const APPROVALS = path.join(desktop, "licence-approvals.json");
/** At the repository's top, optional: names of folders and files no stage may hold (see lib/guard.mjs). */
const NEVER_SHIP = path.join(repo, ".never-ship.json");
const CLAUDE_PROGRAM = /^@anthropic-ai\/claude-agent-sdk-(?:darwin|linux|win32)-/;

const USAGE = `Usage: node scripts/stage.mjs [--with-claude] [--check] [--out <folder>] [--quiet]

  --with-claude   also ship the Claude agent SDK's own program (several hundred MB)
  --check         then prove the stage runs on its own, from a temporary copy
  --out <folder>  stage into this folder instead of apps/desktop/staged
  --quiet         print only problems and the check's results`;

class Refusal extends Error {}

export function parseArgs(argv) {
  const o = { withClaude: false, check: false, quiet: false, out: DEFAULT_OUT, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--with-claude") o.withClaude = true;
    else if (a === "--check") o.check = true;
    else if (a === "--quiet") o.quiet = true;
    else if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--out" || a.startsWith("--out=")) {
      const v = a.startsWith("--out=") ? a.slice(6) : argv[++i];
      if (!v || v.startsWith("--")) throw new Refusal("--out needs a folder after it.");
      o.out = path.resolve(v);
    } else throw new Refusal(`"${a}" is not an option of stage.mjs.\n\n${USAGE}`);
  }
  return o;
}

const isInside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};
const mb = n => `${(n / 1048576).toFixed(1)} MB`;
const toPosix = p => p.split(path.sep).join("/");

/** Refuse a folder this script must not empty. */
function checkOut(out) {
  if (path.resolve(out) === path.resolve(DEFAULT_OUT)) return;
  if (isInside(out, repo)) throw new Refusal(`Inside the repo the stage goes only to apps/desktop/staged; pick a folder outside the repo for --out.`);
  if (isInside(repo, out) || path.parse(out).root === path.resolve(out) || path.resolve(out) === path.resolve(os.homedir())) {
    throw new Refusal(`${out} holds far more than a stage; pick an empty folder for --out.`);
  }
  if (fs.existsSync(out)) {
    const entries = fs.readdirSync(out);
    if (entries.length && !entries.includes("staged.json")) throw new Refusal(`${out} is not empty and was not made by this script, so it will not be cleared. Pick an empty folder for --out.`);
  }
}

/** The files of one of our own packages that ship: package.json, src/, and any licence file at its top. */
function workspaceFiles(dir) {
  const out = [];
  if (fs.existsSync(path.join(dir, "package.json"))) out.push("package.json");
  for (const name of fs.readdirSync(dir)) if (isLicenceFile(name) && fs.statSync(path.join(dir, name)).isFile()) out.push(name);
  if (fs.existsSync(path.join(dir, "src"))) for (const f of listFiles(path.join(dir, "src"))) out.push(`src/${f.rel}`);
  return out;
}

/**
 * Stage. Throws a Refusal (its message is a sentence for the user) when it
 * will not; returns the record and any problem the guard found.
 * `nodeVersion` is the running Node's; a test passes another to see the refusal.
 * `neverFile` is the project's never-ship list; a test passes a made-up one.
 */
export function stage({
  out = DEFAULT_OUT, withClaude = false, log = console.log, warn = console.error, nodeVersion = process.versions.node,
  licenceDir = LICENCE_DIR, approvalsFile = APPROVALS, neverFile = NEVER_SHIP
} = {}) {
  const t0 = Date.now();

  // 1. The Node that runs this script is the one that ships: it must fit, and its licence text must ship with it.
  const serverPkg = readPackageJson(path.join(repo, "apps", "server"));
  const engines = serverPkg?.engines?.node || "";
  if (engines && !satisfies(nodeVersion, engines)) {
    const major = String(nodeVersion).replace(/^v/, "").split(".")[0];
    throw new Refusal(`The server needs Node ${engines} (the "engines" field of apps/server/package.json), but this is Node ${nodeVersion} (major version ${major}), and the Node that runs this script is the one the app ships. Run it with a Node that fits ${engines}.`);
  }
  const nodeLicence = findNodeLicence(process.execPath, { version: process.version, licenceDir });
  if (!nodeLicence) {
    throw new Refusal(`Node's licence text for ${process.version} is not beside this Node and not in apps/desktop/licences/, and the app ships this Node. Save https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE as apps/desktop/licences/node-${process.version}-LICENSE and stage again.`);
  }
  // The project's own list of private names, when it keeps one. Read before
  // anything is copied, so a broken list stops staging with a sentence
  // instead of a stack trace after the copy is made.
  let never;
  try { never = readNever(neverFile); }
  catch (e) { throw new Refusal(`${String(e.message).replace(/\s+/g, " ").replace(/\.$/, "")}. Fix ${path.basename(neverFile)} and stage again.`); }
  checkOut(out);

  // 2. What ships.
  const workspaces = [
    { name: "@job-hound/server", from: path.join(repo, "apps", "server"), to: path.join(out, "apps", "server") },
    { name: "@job-hound/agent-runtime", from: path.join(repo, "packages", "agent-runtime"), to: path.join(out, "node_modules", "@job-hound", "agent-runtime") },
    { name: "@job-hound/browser-gate-mcp", from: path.join(repo, "packages", "browser-gate-mcp"), to: path.join(out, "node_modules", "@job-hound", "browser-gate-mcp") }
  ].map(w => ({ ...w, from: fs.realpathSync(w.from) }));
  const closure = dependencyClosure({
    roots: workspaces.map(w => ({ name: w.name, dir: w.from })),
    leaveOut: name => (CLAUDE_PROGRAM.test(name) && !withClaude ? "the Claude program: Job Hound uses the user's own claude instead (--with-claude ships it)" : null)
  });
  const isWorkspace = dir => workspaces.some(w => w.from === dir);
  const thirdParty = closure.packages.filter(p => !isWorkspace(p.dir));
  const claudePackages = thirdParty.filter(p => CLAUDE_PROGRAM.test(p.name));
  if (withClaude && !claudePackages.length) {
    throw new Refusal(`--with-claude was given, but the Claude program for ${process.platform}-${process.arch} is not installed in node_modules. Run npm ci at the repo root (without --omit=optional).`);
  }

  // 3. The plan: every file of the stage and where it comes from.
  const plan = new Map();
  const parts = new Map();          // part name → { files, bytes }
  const addPart = (part, bytes) => { const p = parts.get(part) || { files: 0, bytes: 0 }; p.files++; p.bytes += bytes; parts.set(part, p); };
  const put = (rel, src, part) => {
    if (plan.has(rel)) return;
    plan.set(rel, { src });
    addPart(part, fs.statSync(src).size);
  };

  const nodeName = process.platform === "win32" ? "node.exe" : "node";
  put(nodeName, process.execPath, nodeName);

  for (const w of workspaces) {
    const to = toPosix(path.relative(out, w.to));
    for (const rel of workspaceFiles(w.from)) put(`${to}/${rel}`, path.join(w.from, rel), w.name === "@job-hound/server" ? "apps/server" : w.name);
  }
  const web = path.join(repo, "apps", "web");
  for (const f of listFiles(web)) put(`apps/web/${f.rel}`, path.join(web, f.rel), "apps/web");

  const packages = [];
  const pruned = { files: 0, bytes: 0 };
  for (const p of thirdParty) {
    const pkg = readPackageJson(p.dir) || {};
    const at = toPosix(path.relative(out, stagedPathOf(p.dir, { repo, out, workspaces })));
    const { keep, pruned: gone } = planPackage(p.dir, pkg);
    let bytes = 0;
    const part = CLAUDE_PROGRAM.test(p.name) ? "the Claude program" : "node_modules";
    for (const f of keep) { put(`${at}/${f.rel}`, path.join(p.dir, f.rel), part); bytes += f.bytes; }
    for (const f of gone) { pruned.files++; pruned.bytes += f.bytes; }
    packages.push({ name: p.name, version: p.version, path: at, files: keep.length, bytes, licence: declaredLicence(pkg) || "", dir: p.dir, pkg });
  }
  packages.sort((a, b) => (a.path < b.path ? -1 : 1));

  // 4. Licences. Licence files are never pruned, so the source folders hold exactly what ships.
  const { text: licenceText, summary } = buildLicenceText({
    title: `Job Hound desktop: third-party software in the server folder (${process.platform}-${process.arch})`,
    packages: packages.map(p => ({ name: p.name, version: p.version, dir: p.dir, pkg: p.pkg })),
    node: { version: process.version, file: nodeName, licenceText: nodeLicence.text, licenceSource: nodeLicence.source }
  });
  plan.set("THIRD-PARTY-LICENSES.txt", { content: licenceText });
  addPart("THIRD-PARTY-LICENSES.txt", Buffer.byteLength(licenceText));

  const licences = {};
  for (const s of summary) licences[s.licence || "(none declared)"] = (licences[s.licence || "(none declared)"] || 0) + 1;
  // A licence off the permissive list ships only when licence-approvals.json lists that very package, version and licence.
  let approvals;
  try { approvals = readApprovals(approvalsFile); }
  catch (e) { throw new Refusal(`${e.message} Fix apps/desktop/licence-approvals.json and stage again.`); }
  const verdict = checkApprovals(summary.filter(s => !s.permissive).map(s => ({ name: s.name, version: s.version, licence: s.licence || "(none declared)" })), approvals);
  if (verdict.unapproved.length) {
    throw new Refusal([
      `${verdict.unapproved.length} package(s) the stage would ship are not on the permissive list and not approved in licence-approvals.json:`,
      ...verdict.unapproved.map(p => `  ${p.name} ${p.version} (${p.licence}): ${p.why}`),
      "Read each one's terms; if it may ship, add it to apps/desktop/licence-approvals.json (name, version, licence, decision, note) and stage again."
    ].join("\n"));
  }
  const notPermissive = [...verdict.ship, ...verdict.pending]
    .map(p => ({ name: p.name, version: p.version, licence: p.licence, decision: verdict.ship.includes(p) ? "ship" : "pending" }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  // 5. staged.json: no times and no absolute paths, so the same inputs give the same file.
  const total = [...parts.values()].reduce((a, p) => ({ files: a.files + p.files, bytes: a.bytes + p.bytes }), { files: 0, bytes: 0 });
  const record = {
    madeBy: "apps/desktop/scripts/stage.mjs",
    flags: withClaude ? ["--with-claude"] : [],
    withClaude,
    platform: process.platform,
    arch: process.arch,
    node: { version: process.version, file: nodeName, bytes: parts.get(nodeName).bytes, engines },
    filesNote: "files and bytes count everything in the stage except staged.json itself",
    files: total.files,
    bytes: total.bytes,
    parts: Object.fromEntries([...parts.entries()].sort((a, b) => b[1].bytes - a[1].bytes)),
    pruned,
    packages: packages.map(p => ({ name: p.name, version: p.version, path: p.path, licence: p.licence, files: p.files, bytes: p.bytes })),
    workspaces: workspaces.map(w => ({ name: w.name, version: String(readPackageJson(w.from)?.version || ""), path: toPosix(path.relative(out, w.to)) })),
    leftOut: [
      ...closure.leftOut.map(l => ({ name: l.name, version: l.version || undefined, requiredBy: l.requiredBy, reason: l.reason })),
      ...closure.peers.map(p => ({ name: p.name, version: p.version || undefined, requiredBy: p.requiredBy, reason: `a peer dependency${p.optional ? " (optional)" : ""}; peers are not followed` }))
    ].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    licences: Object.fromEntries(Object.entries(licences).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))),
    notPermissive
  };
  plan.set("staged.json", { content: JSON.stringify(record, null, 2) + "\n" });
  // Mark a new folder as a stage before filling it, so an interrupted first run can be run again.
  if (!fs.existsSync(path.join(out, "staged.json"))) {
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, "staged.json"), "{}\n");
  }

  // 6. Make the folder match the plan.
  const counts = syncFolder(out, plan);

  // 7. Nothing that must not ship.
  const user = (() => { try { return os.userInfo().username; } catch { return ""; } })();
  const needles = needlesOf(localTexts({ repo, home: os.homedir(), names: [user, process.env.USERNAME, process.env.USER, path.basename(os.homedir())] }));
  const problems = guardStage(out, { needles, never });

  // 8. Report.
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  log(`Staged ${total.files} files, ${mb(total.bytes)}, into ${out} in ${secs} s`);
  log(`  Node ${process.version}, ${process.platform}-${process.arch}, ${withClaude ? "with" : "without"} the Claude program`);
  log(`  ${counts.copied} copied, ${counts.written} written, ${counts.unchanged} unchanged, ${counts.removed} removed; ${pruned.files} files (${mb(pruned.bytes)}) pruned`);
  for (const [name, p] of Object.entries(record.parts)) log(`  ${name.padEnd(32)} ${String(p.files).padStart(6)} files ${mb(p.bytes).padStart(10)}`);
  log(`  ${packages.length} third-party packages; the biggest:`);
  for (const p of [...packages].sort((a, b) => b.bytes - a.bytes).slice(0, 6)) log(`    ${`${p.name} ${p.version}`.padEnd(48)} ${mb(p.bytes).padStart(10)}`);
  const leftOutNames = record.leftOut.filter(l => !/^not installed/.test(l.reason)).map(l => l.name);
  if (leftOutNames.length) log(`  left out: ${leftOutNames.join(", ")}`);
  log(`  licences: ${Object.entries(record.licences).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  log(`  Node's licence text: from ${nodeLicence.source}`);
  const approved = notPermissive.filter(n => n.decision === "ship");
  const pending = notPermissive.filter(n => n.decision === "pending");
  if (approved.length) log(`  not a permissive licence, approved in licence-approvals.json: ${approved.map(n => `${n.name} ${n.version} (${n.licence})`).join(", ")}`);
  if (pending.length) warn(`  warning: shipped while the owner's decision is pending in licence-approvals.json: ${pending.map(n => `${n.name} ${n.version} (${n.licence})`).join(", ")}`);

  return { out, record, problems };
}

async function main() {
  let o;
  try { o = parseArgs(process.argv.slice(2)); }
  catch (e) { console.error(e.message); return 2; }
  if (o.help) { console.log(USAGE); return 0; }

  let result;
  try {
    result = stage({ out: o.out, withClaude: o.withClaude, log: o.quiet ? () => {} : console.log });
  } catch (e) {
    console.error(e instanceof Refusal ? e.message : `Staging failed: ${e?.stack || e}`);
    return 1;
  }
  if (result.problems.length) {
    console.error(`The stage holds ${result.problems.length} thing(s) it must not:`);
    for (const p of result.problems.slice(0, 50)) console.error(`  ${p.path}: ${p.problem}`);
    return 1;
  }
  if (!o.check) return 0;

  console.log("Checking that the stage runs on its own:");
  const { ok, results } = await checkStage(result.out, { repo, log: console.log });
  const passed = results.filter(r => r.ok).length;
  console.log(ok ? `Check passed: ${passed} of ${results.length}.` : `Check failed: ${results.length - passed} of ${results.length} did not pass.`);
  return ok ? 0 : 1;
}

const startedDirectly = (() => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();
if (startedDirectly) process.exitCode = await main();
