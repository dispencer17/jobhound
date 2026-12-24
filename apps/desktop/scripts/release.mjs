#!/usr/bin/env node
// Make everything one release of the desktop app needs, check it as the
// installed app will, and say how to publish it. It uploads nothing unless
// --publish is given.
//
//   node scripts/release.mjs [--notes <file>] [--tag v<x.y.z>] [--publish] [--verbose]
//   node scripts/release.mjs --build-only [--tag v<x.y.z>]                 the first half: build, no key
//   node scripts/release.mjs --from-build [--tag v<x.y.z>] [--publish]     the second half: sign, check, publish
//   node scripts/release.mjs --trial --update-key <throwaway public key> [--github <owner/name>] [--notes <file>]
//
// 1. It refuses (exit code 2), giving every reason at once, unless:
//    - apps/desktop/update-source.json names the public repository;
//    - the version is the same in every place it lives (scripts/version.mjs),
//      and --tag, when given, is v<that version>;
//    - in GitHub Actions, the repository it runs in is that one;
//    - the working tree is clean (git status shows nothing), so a release is
//      of a commit; --trial allows a dirty tree and marks everything a trial;
//    - nothing marks an update test build (tauri.conf.json's name and
//      identifier, the folder it would build in);
//    - the update signing key is there (below; not needed by --build-only);
//    - with --from-build, the build in the release's folder is of this
//      version, this commit and this repository;
//    - with --publish, gh (GitHub's command line) is on PATH.
// 2. scripts/build.mjs builds the program and the installer, with no signing
//    variable and no GitHub token in its environment. With a repository
//    named it compiles the update address and update-key.pub into the
//    program. The installer (under its release name, below) and the program
//    (build/, for the checks; never uploaded) go in release-out/v<version>/
//    (git-ignored), with build/build.json saying what was built.
//    --build-only stops here, after the checks of the build alone.
// 3. The installer is signed where it lies, by `tauri signer sign
//    --app-version <version>` in a process of its own, the only one given
//    the key (lib/sign.mjs). Then the folder gets what goes on the release:
//      Job-Hound_<version>_x64-setup.exe   the installer, named with no spaces (GitHub changes them)
//      Job-Hound_<version>_x64-setup.exe.sig
//      latest.json        what installed copies read to find the version
//      SHA256SUMS.txt     the three files' SHA-256
//    and, not uploaded:
//      notes.md           the release's notes on GitHub: --notes, or a start to fill in
//      release.json       what was built and checked
// 4. It checks that folder (exit code 1 when a check fails): the signature
//    checks out against update-key.pub and names this version, latest.json's
//    address names the installer in the folder, the sums match, the program
//    and the installer hold nothing of this machine and no update test
//    build's mark (build.mjs's scan), the version inside both is this one,
//    and the program checks this repository's latest.json with that key.
// 5. It prints the gh command that publishes the release; --publish first
//    asks GitHub for the repository's newest release and refuses unless this
//    version is newer (installed copies read the newest release's
//    latest.json, so an older version published last would hold every copy
//    back), then runs it, in the release's folder.
//
// The signing key. The signer reads the private half from
// TAURI_SIGNING_PRIVATE_KEY (the key's text; a path there is passed on as a
// path) or TAURI_SIGNING_PRIVATE_KEY_PATH, and its password from
// TAURI_SIGNING_PRIVATE_KEY_PASSWORD (empty when it is not set). When neither
// key variable is set it refuses and names both: the key is kept outside any
// repository, so there is no place to look for it by default.
// This script never reads the key, never
// prints or copies it, and the values of the signing variables and GitHub
// tokens are replaced by their names in every line it shows, its own and the
// build's and gh's. Neither the build nor gh gets a signing variable; only
// gh gets a GitHub token.
//
// A trial (--trial) tries the whole release, from a dirty tree, and is never
// a release: it is signed only with a throwaway key whose public half is
// given with --update-key (the program carries that key, so no installed
// Job Hound would take it); it refuses to start when no key variable is set
// (it never falls back to the real key), when the key file it is given
// is the real one (its public half beside it, <file>.pub, is update-key.pub's
// key), or when --update-key is update-key.pub's key; and it
// is removed when its signature checks out against update-key.pub (a real
// key given as text). Its installer and latest file have names no release
// uses (Job-Hound-TRIAL_<version>_x64-setup.exe, trial-latest.json), it
// prints no gh command, and --github may name another repository than
// update-source.json's. It builds in src-tauri/target/release-trial, so the
// program and installer in src-tauri/target/release are never a trial's.
//
// Exit code 0 when done, 1 when the build, the signer, a check or gh failed,
// or GitHub has a release as new, 2 when it refused.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isUpdateTestBuild, readUpdateKey, readUpdateSource, scanBuilt, UPDATE_TEST } from "./build.mjs";
import { keyIdText, readPublicKey, verifySignature } from "./lib/minisign.mjs";
import {
  assetName, commandLine, downloadUrl, findOnPath, ghArgs, latestJson, newerVersion, readPeVersion, scrubber, SECRET_VARIABLES, sha256sums, uploads
} from "./lib/release-parts.mjs";
import { signFile, signingFrom, withoutSigning } from "./lib/sign.mjs";
import { isVersion, readVersions, summarize } from "./lib/versions.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, "..", "..", "..");

export const RELEASE = {
  /** Under apps/desktop, git-ignored: one folder per release. */
  outDir: "release-out",
  /** A trial's own Cargo target folder, under src-tauri. */
  trialTarget: "target/release-trial",
  /** Windows x64 only for now; latest.json's key for it is windows-x86_64. */
  arch: "x64",
  /** In a release's folder: the program and build.json, for the checks and --from-build; never uploaded. */
  buildDir: "build",
  /** A trial's latest file: a name no release uses, so no installed copy ever reads one. */
  trialLatest: "trial-latest.json"
};

const GITHUB_TOKEN = /^(GH|GITHUB)(_ENTERPRISE)?_TOKEN$/i;
const isFile = f => { try { return fs.statSync(f).isFile(); } catch { return false; } };
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const withoutTokens = env => Object.fromEntries(Object.entries(env).filter(([k]) => !GITHUB_TOKEN.test(k)));

export function parseReleaseOptions(argv) {
  const o = { publish: false, trial: false, github: "", updateKey: "", notes: "", tag: "", verbose: false, phase: "all" };
  const valued = { "--github": "github", "--update-key": "updateKey", "--notes": "notes", "--tag": "tag" };
  let buildOnly = false;
  let fromBuild = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
    if (flag === "--publish") o.publish = true;
    else if (flag === "--trial") o.trial = true;
    else if (flag === "--verbose") o.verbose = true;
    else if (flag === "--build-only") buildOnly = true;
    else if (flag === "--from-build") fromBuild = true;
    else if (valued[flag]) {
      const v = inline ?? argv[++i];
      if (!v || v.startsWith("--")) throw new Error(`${flag} needs a value after it.`);
      o[valued[flag]] = v;
    } else throw new Error(`"${a}" is not an option of release.mjs (it takes --publish, --tag v<x.y.z>, --notes <file>, --verbose, --build-only, --from-build, and --trial with --update-key <file> and --github <owner/name>).`);
  }
  if (buildOnly && fromBuild) throw new Error("Give one of --build-only and --from-build: without either, release.mjs does both.");
  if (buildOnly && o.publish) throw new Error("--build-only signs and publishes nothing: once it is built, publish it with --from-build --publish.");
  if (!o.trial && (o.github || o.updateKey)) throw new Error("--github and --update-key are for a trial (add --trial): a release always uses update-source.json and update-key.pub.");
  if (o.trial && o.publish) throw new Error("A trial is never published: leave out --trial or --publish.");
  if (o.trial && (buildOnly || fromBuild)) throw new Error("A trial builds and signs in one run: leave out --build-only and --from-build.");
  if (o.trial && !o.updateKey) {
    throw new Error("A trial is signed with a throwaway key, never the real one: give its public half with --update-key <file>, and its private half's file in TAURI_SIGNING_PRIVATE_KEY_PATH " +
      "(make a pair outside this repository with: npx tauri signer generate -w <folder>/trial.key).");
  }
  if (o.github) {
    try { readUpdateSource(JSON.stringify({ github: o.github })); }
    catch { throw new Error(`--github must be a GitHub repository as owner/name, not ${JSON.stringify(o.github)}.`); }
  }
  if (o.tag && !/^v\d+\.\d+\.\d+$/.test(o.tag)) throw new Error(`--tag must be v<x.y.z>, as a release's tag is, not ${JSON.stringify(o.tag)}.`);
  if (o.updateKey) o.updateKey = path.resolve(o.updateKey);
  if (o.notes) o.notes = path.resolve(o.notes);
  o.phase = buildOnly ? "build" : fromBuild ? "sign" : "all";
  return o;
}

/**
 * Whether two public keys are the same key: the same id and the same bytes.
 * Their text may differ (another untrusted comment, minisign's lines instead
 * of base64, Windows line endings) and still be one key.
 */
function sameKey(a, b) {
  try {
    const x = readPublicKey(a), y = readPublicKey(b);
    return x.keyId.equals(y.keyId) && x.key.equals(y.key);
  } catch { return false; }
}

/** The public key in the file beside a private key's (<file>.pub, as `tauri signer generate` writes it), or null when there is none or it is not a key. */
function publicHalfBeside(keyPath) {
  try {
    const text = fs.readFileSync(`${keyPath}.pub`, "utf8");
    readPublicKey(text);
    return text;
  } catch { return null; }
}

/**
 * The key the signer is given, without reading it:
 * → { signing ({ key } or { keyPath }, and { password }), how: words for the log } or { problem }.
 * Only a key a variable names: there is no default place to look, since the
 * key is kept outside any repository. A trial never takes the real key's file,
 * known by its public half beside it being `realPubkey` (update-key.pub's)
 * as a key, however it is written; and it takes a key file only with its
 * public half beside it, since without one the file cannot be told apart from
 * the real key's. A key given as text (TAURI_SIGNING_PRIVATE_KEY) has no
 * public half to compare; its signature is checked against update-key.pub
 * after signing, and a trial signed with the real key is removed then.
 */
export function signingKey(env, { trial = false, realPubkey = "" } = {}) {
  const given = signingFrom(env);
  if (given?.keyPath && !isFile(given.keyPath)) {
    return { problem: `TAURI_SIGNING_PRIVATE_KEY_PATH names no file: point it at ${trial ? "the throwaway key's private half" : "the update key's private half"}.` };
  }
  if (trial) {
    if (!given) {
      return { problem: "A trial is signed with a throwaway key, and none is given: set TAURI_SIGNING_PRIVATE_KEY_PATH to its private half's file. A trial never uses the real key." };
    }
    if (given.keyPath) {
      const name = path.basename(given.keyPath);
      const beside = publicHalfBeside(given.keyPath);
      if (beside === null) {
        return { problem: `TAURI_SIGNING_PRIVATE_KEY_PATH names ${name} with no public half beside it (${name}.pub, as tauri signer generate writes it, is not beside it or is not a key): without it the key cannot be told apart from the real one, so a trial does not take it.` };
      }
      if (realPubkey && sameKey(beside, realPubkey)) {
        return { problem: `TAURI_SIGNING_PRIVATE_KEY_PATH names the real update key (${name}.pub beside it is update-key.pub's key): a trial is never signed with it. Make a throwaway key for it.` };
      }
    }
  }
  if (given) return { signing: given, how: given.keyPath ? "the file TAURI_SIGNING_PRIVATE_KEY_PATH names" : "TAURI_SIGNING_PRIVATE_KEY, as it is set" };
  return {
    problem: "There is no update signing key: set TAURI_SIGNING_PRIVATE_KEY (the key's text; in GitHub Actions the secret of that name) " +
      "or TAURI_SIGNING_PRIVATE_KEY_PATH (its file, kept outside any repository). Installed copies take only updates signed with it."
  };
}

/** git's view of the tree: { ok, lines (git status --porcelain), head } or { ok: false, error }. Asks only. */
export function gitState(repo) {
  const git = args => spawnSync("git", ["--no-optional-locks", ...args], { cwd: repo, encoding: "utf8", windowsHide: true });
  const status = git(["status", "--porcelain", "--untracked-files=normal"]);
  if (status.error || status.status !== 0) return { ok: false, error: String(status.error?.message || status.stderr || `exit code ${status.status}`).trim().split("\n")[0] };
  const head = git(["rev-parse", "HEAD"]);
  return { ok: true, lines: status.stdout.split("\n").filter(Boolean), head: head.status === 0 ? head.stdout.trim() : "" };
}

/** Why the build in a release's folder cannot be signed for this release, or "". */
function builtProblem({ dir, asset, version, github, head }) {
  let b;
  try { b = JSON.parse(fs.readFileSync(path.join(dir, RELEASE.buildDir, "build.json"), "utf8")); }
  catch { return `there is no build in ${shown(dir)} to sign: run release.mjs --build-only first, or leave out --from-build.`; }
  const wrong = [];
  if (b.version !== version) wrong.push(`it is of version ${b.version}, not ${version}`);
  if (head && b.commit !== head) wrong.push(`it was built at commit ${b.commit}, not ${head}`);
  if (b.github !== github) wrong.push(`it was built for ${b.github}, not ${github}`);
  if (b.trial) wrong.push("it is a trial's");
  for (const f of [asset, path.join(RELEASE.buildDir, "job-hound-desktop.exe")]) if (!isFile(path.join(dir, f))) wrong.push(`${f.replace(/\\/g, "/")} is not there`);
  return wrong.length ? `the build in ${shown(dir)} cannot be signed for this release: ${wrong.join("; ")}.` : "";
}

/** Everything that must hold before building or signing: → { problems, plan }. */
export function preflight({ repo, opts, env, git, platform = process.platform }) {
  const problems = [];
  const desktop = path.join(repo, "apps", "desktop");
  const tauriDir = path.join(desktop, "src-tauri");
  if (platform !== "win32") problems.push("release.mjs makes the Windows installer, on Windows (macOS and Linux are not built yet; see the README).");

  // Where installed copies will look for it.
  let github = "";
  if (opts.trial && opts.github) github = opts.github;
  else {
    try { github = readUpdateSource(fs.readFileSync(path.join(desktop, "update-source.json"), "utf8")); }
    catch (e) { problems.push(e.code === "ENOENT" ? "apps/desktop/update-source.json is missing." : e.message); github = null; }
    if (github === "") {
      problems.push('apps/desktop/update-source.json names no repository ("github": ""): a build would never look for updates, so there is nothing to release to. ' +
        `Name the public repository there first (owner/name)${opts.trial ? ", or give one for the trial with --github" : ""}.`);
    }
  }

  // The key the program will carry and the signature is checked against.
  const realKeyFile = path.join(desktop, "update-key.pub");
  const keyFile = opts.updateKey || realKeyFile;
  let pubkey = "";
  try { pubkey = readUpdateKey(fs.readFileSync(keyFile, "utf8")); }
  catch (e) { problems.push(`${path.basename(keyFile)}: ${e.code === "ENOENT" ? "there is no such file" : e.message}`); }
  let realPubkey = "";
  if (opts.trial) {
    try { realPubkey = readUpdateKey(fs.readFileSync(realKeyFile, "utf8")); } catch { /* nothing to compare with */ }
    if (pubkey && realPubkey && sameKey(pubkey, realPubkey)) problems.push("--update-key gives update-key.pub's key, the real one: a trial carries and is signed with a throwaway key.");
  }

  // One version everywhere, and the tag for it.
  const found = readVersions(repo);
  const versions = summarize(found);
  const version = versions.agreed;
  if (!version) {
    const width = Math.max(...found.map(p => (p.version ?? "?").length));
    problems.push("the version is not the same everywhere it lives; set one with scripts/version.mjs <x.y.z>:\n" +
      found.map(p => `      ${(p.version ?? "?").padEnd(width)}  ${p.file}${p.problem ? ` (${p.problem})` : ""}`).join("\n"));
  } else if (!isVersion(version)) problems.push(`the version ${version} is not x.y.z, which the Windows installer needs (scripts/version.mjs sets one).`);
  if (opts.tag && version && opts.tag !== `v${version}`) {
    problems.push(`--tag ${opts.tag} is not v${version}, the version in the code: tag the commit whose version is ${opts.tag.slice(1)}, or set that version first (scripts/version.mjs).`);
  }
  if (env.GITHUB_ACTIONS === "true" && env.GITHUB_REPOSITORY && github && env.GITHUB_REPOSITORY.toLowerCase() !== github.toLowerCase()) {
    problems.push(`this runs in ${env.GITHUB_REPOSITORY}, but update-source.json names ${github}: installed copies would look for this release there.`);
  }

  // A commit, not a working tree.
  const state = git(repo);
  const dirty = state.ok ? state.lines.length : 0;
  if (!state.ok && !opts.trial) problems.push(`could not ask git whether the working tree is clean (${state.error}); a release is made from a commit. --trial builds anyway, as a trial.`);
  if (dirty && !opts.trial) {
    problems.push(`the working tree has ${plural(dirty, "uncommitted change")} (git status): a release is made from a commit, so commit or remove them first. --trial builds anyway and marks the result a trial.`);
  }

  // The real Job Hound, never an update test build.
  let conf = {};
  try { conf = JSON.parse(fs.readFileSync(path.join(tauriDir, "tauri.conf.json"), "utf8")); }
  catch (e) { problems.push(`apps/desktop/src-tauri/tauri.conf.json cannot be read (${e.message}).`); }
  if (isUpdateTestBuild(conf)) problems.push(`tauri.conf.json is an update test build's (${conf.productName}, ${conf.identifier}): a release is of the real Job Hound.`);
  const targetDir = opts.trial
    ? path.join(tauriDir, ...RELEASE.trialTarget.split("/"))
    : env.CARGO_TARGET_DIR ? path.resolve(tauriDir, env.CARGO_TARGET_DIR) : path.join(tauriDir, "target");
  if (path.relative(path.join(tauriDir, UPDATE_TEST.target), targetDir) === "") {
    problems.push(`CARGO_TARGET_DIR is the update test builds' folder (src-tauri/${UPDATE_TEST.target.replace(/\\/g, "/")}): a release is never built there.`);
  }

  // The key, for signing: --build-only signs nothing and needs none.
  let signing = null;
  let how = "";
  if (opts.phase !== "build") {
    const k = signingKey(env, { trial: opts.trial, realPubkey });
    if (k.problem) problems.push(k.problem);
    else ({ signing, how } = k);
  }

  // The release's folder and its installer's name; a trial's is one no release uses.
  const dir = path.join(desktop, RELEASE.outDir, `v${version}${opts.trial ? "-trial" : ""}`);
  const asset = assetName(`${conf.productName ?? ""}${opts.trial ? " TRIAL" : ""}`, version, RELEASE.arch);
  if (opts.phase === "sign" && version && github) {
    const why = builtProblem({ dir, asset, version, github, head: state.head || "" });
    if (why) problems.push(why);
  }

  let gh = "";
  if (opts.publish) {
    gh = findOnPath("gh", env);
    if (!gh) problems.push("--publish runs gh (GitHub's command line), which is not on PATH: install it (https://cli.github.com) and sign in with gh auth login, or leave out --publish and run the command this prints.");
  }
  if (opts.notes && !isFile(opts.notes)) problems.push(`--notes: there is no file ${opts.notes}.`);

  return { problems, plan: { github, version, tag: `v${version}`, pubkey, realPubkey, keyFile, conf, targetDir, signing, how, dirty, head: state.head || "", gh, dir, asset } };
}

/** Run a program with its output shown line by line, scrubbed. → its exit code. */
function runProgram(cmd, args, { cwd, env, scrub, write, writeErr }) {
  return new Promise(resolve => {
    const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const out = scrub.stream(write);
    const err = scrub.stream(writeErr);
    child.stdout.on("data", out);
    child.stderr.on("data", err);
    child.on("error", e => { writeErr(scrub(`${path.basename(cmd)} could not be started: ${e.message}\n`)); resolve(127); });
    child.on("close", code => { out.end(); err.end(); resolve(code ?? 1); });
  });
}

/** The real build: scripts/build.mjs with the given arguments and environment. */
function runBuild({ args, env, scrub, write, writeErr }) {
  return runProgram(process.execPath, [path.join(here, "build.mjs"), ...args], { cwd: path.dirname(here), env, scrub, write, writeErr });
}

/**
 * The repository's newest release on GitHub, asked with gh (read only):
 * → { tag } , { tag: null } when it has none, or { problem }.
 */
export function latestPublished({ gh, github, env }) {
  const r = spawnSync(gh, ["release", "view", "--repo", github, "--json", "tagName"], { env, encoding: "utf8", windowsHide: true });
  if (r.error) return { problem: r.error.message };
  if (r.status === 0) {
    try {
      const tag = JSON.parse(r.stdout).tagName;
      if (typeof tag === "string" && tag) return { tag };
    } catch { /* said below */ }
    return { problem: `gh answered ${JSON.stringify(String(r.stdout).trim().slice(0, 200))}` };
  }
  const said = String(r.stderr || "").trim();
  if (/release not found/i.test(said)) return { tag: null };
  return { problem: said.split(/\r?\n/).pop() || `exit code ${r.status}` };
}

/** notes.md when no --notes is given: a start to fill in, fit to publish as it is. */
function notesTemplate({ version, asset }) {
  return [
    `<!-- Job Hound ${version}: say what changed in this release above "Install". This line does not show on GitHub. -->`,
    "",
    "### Install",
    "",
    `Download **${asset}** below and run it. Windows may say "Windows protected your PC": Job Hound has no code-signing certificate, so choose **More info**, then **Run anyway**.`,
    "",
    "Once it is installed, Job Hound updates itself: it checks for a new version every day, and at once with **Check for updates** in its tray menu.",
    "",
    `\`latest.json\` is what installed copies read to find a new version, \`${asset}.sig\` is the installer's signature (Job Hound checks it against its own update key before it installs anything), and \`SHA256SUMS.txt\` lists each file's SHA-256.`,
    ""
  ].join("\n");
}

/**
 * Check a release's folder as the installed app will take it; with `only`
 * "build", only what can be checked before it is signed.
 * → [{ what, ok, problem? }]
 */
export function checkRelease({ dir, asset, latestName = "latest.json", version, github, pubkey, keyName, program, scan, only = "" }) {
  const out = [];
  const signed = only !== "build";
  const check = (what, fn) => {
    let problem;
    try { problem = fn() || ""; } catch (e) { problem = e.message; }
    out.push(problem ? { what, ok: false, problem } : { what, ok: true });
  };
  const tag = `v${version}`;
  const upload = uploads(asset, latestName);
  const file = n => path.join(dir, n);
  const installer = file(asset);
  const url = downloadUrl(github, tag, asset);
  const endpoint = `https://github.com/${github}/releases/latest/download/latest.json`;
  let keyId = "?";
  try { keyId = keyIdText(readPublicKey(pubkey).keyId); } catch { /* the signature check says why */ }

  if (signed) {
    check("the files to upload are all here, with no spaces in their names", () => {
      const missing = upload.filter(n => !isFile(file(n)));
      if (missing.length) return `missing: ${missing.join(", ")}`;
      const odd = upload.filter(n => !/^[A-Za-z0-9._-]+$/.test(n));
      if (odd.length) return `names GitHub would change: ${odd.join(", ")}`;
    });
  }
  check("the installer is a Windows program", () => (fs.readFileSync(installer).subarray(0, 2).toString("latin1") === "MZ" ? "" : "it does not start with MZ"));

  if (signed) {
    let latest = null;
    let entry = null;
    check(`${latestName} has the shape the updater reads: version, notes, pub_date (RFC 3339), platforms["windows-x86_64"] with signature and url`, () => {
      latest = JSON.parse(fs.readFileSync(file(latestName), "utf8"));
      entry = latest?.platforms?.["windows-x86_64"] ?? null;
      if (typeof latest?.version !== "string" || typeof latest.notes !== "string" || typeof latest.pub_date !== "string") return "version, notes or pub_date is missing";
      if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(latest.pub_date) || Number.isNaN(Date.parse(latest.pub_date))) return `pub_date ${latest.pub_date} is not RFC 3339`;
      if (typeof entry?.signature !== "string" || typeof entry?.url !== "string") return 'platforms["windows-x86_64"] needs a signature and a url';
    });
    check(`${latestName} announces ${version}`, () => (latest?.version === version ? "" : `it announces ${latest?.version}`));
    check(`${latestName}'s address is the installer in this folder, as the release will serve it: ${url}`, () => {
      if (entry?.url !== url) return `it is ${entry?.url}`;
      const named = decodeURIComponent(url.slice(url.lastIndexOf("/") + 1));
      if (!isFile(file(named))) return `${named} is not in the folder`;
    });
    check(`${latestName}'s signature is the .sig file's`, () => (entry?.signature === fs.readFileSync(file(`${asset}.sig`), "utf8").trim() ? "" : "they differ"));
    check(`the installer's signature checks out against ${keyName} (key ${keyId}) and names version ${version}`, () => {
      const r = verifySignature(fs.readFileSync(installer), entry?.signature ?? "", pubkey);
      if (!r.ok) return r.problem;
      if (r.version === null) return "it names no version, and the app requires one (requireSignedVersion)";
      if (r.version !== version) return `it was signed for ${r.version}, not ${version}`;
    });
    check("SHA256SUMS.txt matches the files", () => (fs.readFileSync(file("SHA256SUMS.txt"), "utf8") === sha256sums(dir, upload.slice(0, 3)) ? "" : "a sum does not match"));
  }
  check("the program and the installer hold nothing of this machine and no update test build's mark", () => {
    const found = scanBuilt([program, installer], { ...scan, real: true }).map(h => `${path.basename(h.file)} ${h.problem}`);
    if (isFile(file(UPDATE_TEST.markerFile))) found.push(`${UPDATE_TEST.markerFile} is here`);
    if (asset.startsWith(assetName(UPDATE_TEST.productName, ""))) found.push("the installer is named as an update test build's");
    return found.join("; ");
  });
  check(`the version inside the program and the installer is ${version}`, () => {
    const want = `${version}.0`;
    return [[program, "the program"], [installer, "the installer"]]
      .map(([f, name]) => [name, readPeVersion(fs.readFileSync(f))])
      .filter(([, v]) => !v || v.file !== want || v.product !== want)
      .map(([name, v]) => `${name} says ${v ? `${v.file} (product ${v.product})` : "no version"}`)
      .join("; ");
  });
  check(`the program checks ${endpoint} with the key in ${keyName}`, () => {
    const bytes = fs.readFileSync(program);
    const problems = [];
    if (!bytes.includes(endpoint)) problems.push(`it does not check ${endpoint}`);
    if (!pubkey || !bytes.includes(pubkey)) problems.push(`it does not carry the public key in ${keyName}`);
    return problems.join("; ");
  });
  return out;
}

/** Where a folder is, as a person would type it from here: relative when it is below the working folder. */
function shown(dir) {
  const rel = path.relative(process.cwd(), dir);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : dir;
}

/**
 * The whole release, or one half of it (opts.phase "build" or "sign").
 * `deps` stand in for the world in the tests: the repository, the
 * environment, git, the build, the signer, where words go, the clock.
 * → the exit code.
 */
export async function release(opts, deps = {}) {
  const repo = deps.repo ?? REPO;
  const env = deps.env ?? process.env;
  const git = deps.git ?? gitState;
  const build = deps.build ?? runBuild;
  const sign = deps.sign ?? signFile;
  const now = deps.now ?? new Date();
  const write = deps.log ? s => deps.log(String(s).replace(/\n$/, "")) : s => process.stdout.write(s);
  const writeErr = deps.error ? s => deps.error(String(s).replace(/\n$/, "")) : s => process.stderr.write(s);

  const { problems, plan } = preflight({ repo, opts, env, git, platform: deps.platform });
  // Every signing variable's value (any case) and every token is hidden. The
  // key file's path is one of those values: there is no default place for it.
  const hidden = Object.fromEntries(Object.entries(env).filter(([k]) => /^TAURI_SIGNING_/i.test(k) || GITHUB_TOKEN.test(k)).map(([k, v]) => [k.toUpperCase(), v]));
  for (const k of SECRET_VARIABLES) if (env[k] !== undefined) hidden[k] = env[k];
  const scrub = scrubber(hidden);
  const log = s => (deps.log ?? console.log)(scrub(s));
  const error = s => (deps.error ?? console.error)(scrub(s));

  if (problems.length) {
    error(`release.mjs refused${opts.trial ? " a trial" : ""}; nothing was ${opts.phase === "sign" ? "signed" : "built"}:`);
    for (const p of problems) error(`  - ${p}`);
    return 2;
  }

  const { github, version, tag, pubkey, keyFile, conf, targetDir, signing, dir, asset } = plan;
  const keyName = path.basename(keyFile);
  const latestName = opts.trial ? RELEASE.trialLatest : "latest.json";
  const upload = uploads(asset, latestName);
  const program = path.join(dir, RELEASE.buildDir, "job-hound-desktop.exe");
  const user = (() => { try { return os.userInfo().username; } catch { return ""; } })();
  const scan = { repo, home: os.homedir(), names: [user, env.USERNAME, env.USER, path.basename(os.homedir())] };
  const report = checks => {
    for (const c of checks) (c.ok ? log : error)(`   ${c.ok ? "ok  " : "FAIL"} ${c.what}${c.ok ? "" : `: ${c.problem}`}`);
    return checks.filter(c => !c.ok).length;
  };
  log(`Job Hound ${version}${opts.trial ? ", a TRIAL (never to be published)" : ""}: tag ${tag}, for https://github.com/${github}`);
  if (signing) log(`  signing key: ${plan.how}${signing.password === "" ? ", no password" : ""}, given to the signer alone; checked against ${keyName}`);
  if (plan.dirty) log(`  ${plural(plan.dirty, "uncommitted change")} in the working tree (a trial allows them)`);

  // 1. The build, with no signing variable and no GitHub token.
  if (opts.phase !== "sign") {
    const buildEnv = withoutTokens(withoutSigning(env));
    if (opts.trial) buildEnv.CARGO_TARGET_DIR = targetDir;
    const buildArgs = [
      ...(opts.trial && opts.github ? ["--github", opts.github] : []),
      ...(opts.trial && opts.updateKey ? ["--update-key", opts.updateKey] : []),
      ...(opts.verbose ? ["--verbose"] : [])
    ];
    log(`Release, building (no signing key, no GitHub token): node scripts/build.mjs ${commandLine(buildArgs.map(a => (a === opts.updateKey ? keyName : a)))}`.trimEnd());
    const built = await build({ args: buildArgs, env: buildEnv, targetDir, scrub, write: s => write(scrub(s)), writeErr: s => writeErr(scrub(s)) });
    if (built !== 0) { error(`The build failed (exit code ${built}); nothing was written to ${RELEASE.outDir}.`); return 1; }

    const out = path.join(targetDir, "release");
    const programBuilt = path.join(out, "job-hound-desktop.exe");
    const installerBuilt = path.join(out, "bundle", "nsis", `${conf.productName}_${version}_${RELEASE.arch}-setup.exe`);
    const missing = [programBuilt, installerBuilt].filter(f => !isFile(f));
    if (missing.length) {
      for (const f of missing) error(`${path.basename(f)} was not built (looked in ${shown(path.dirname(f))})`);
      error(`Nothing was written to ${RELEASE.outDir}.`);
      return 1;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, RELEASE.buildDir), { recursive: true });
    fs.copyFileSync(installerBuilt, path.join(dir, asset));
    fs.copyFileSync(programBuilt, program);
    fs.writeFileSync(path.join(dir, RELEASE.buildDir, "build.json"), JSON.stringify({
      about: "What scripts/release.mjs built, for its checks and for release.mjs --from-build. Not uploaded.",
      trial: !!opts.trial, version, tag, github,
      commit: plan.head || null,
      uncommittedChanges: plan.dirty,
      builtAt: now.toISOString(),
      installer: asset,
      program: `${RELEASE.buildDir}/job-hound-desktop.exe`
    }, null, 2) + "\n");
    log(`Release, built into ${shown(dir)}: ${asset}, unsigned`);

    if (opts.phase === "build") {
      log("Release, checking the build (its signature and latest.json come with --from-build)");
      const failed = report(checkRelease({ dir, asset, latestName, version, github, pubkey, keyName, program, scan, only: "build" }));
      if (failed) { error(`${plural(failed, "check")} failed: do not sign or publish ${shown(dir)}.`); return 1; }
      log(`Built and checked. Sign, check and publish it with: node scripts/release.mjs --from-build --tag ${tag} --publish`);
      return 0;
    }
  }

  // 2. The signature, made by a process of its own: the only one given the key.
  const installer = path.join(dir, asset);
  log(`Release, signing ${asset} (tauri signer sign --app-version ${version}, in a process of its own)`);
  const signed = sign({ file: installer, version, signing, env: withoutTokens(env) });
  if (!signed.ok) { error(`${signed.problem}. Nothing was published.`); return 1; }
  const signature = fs.readFileSync(`${installer}.sig`, "utf8").trim();
  if (opts.trial && plan.realPubkey && verifySignature(fs.readFileSync(installer), signature, plan.realPubkey).ok) {
    fs.rmSync(dir, { recursive: true, force: true });
    error(`The trial's installer was signed with the real update key (its signature checks out against update-key.pub), so ${shown(dir)} was removed. A trial is signed with a throwaway key only.`);
    return 1;
  }

  // 3. What goes on the release, beside it.
  fs.writeFileSync(path.join(dir, latestName), JSON.stringify(latestJson({ version, github, asset, signature, pubDate: now }), null, 2) + "\n");
  fs.writeFileSync(path.join(dir, "SHA256SUMS.txt"), sha256sums(dir, upload.slice(0, 3)));
  fs.writeFileSync(path.join(dir, "notes.md"), opts.notes ? fs.readFileSync(opts.notes, "utf8") : notesTemplate({ version, asset }));
  if (opts.trial) {
    fs.writeFileSync(path.join(dir, "TRIAL.txt"), [
      "A TRIAL release (scripts/release.mjs --trial): never publish it.",
      `Built ${now.toISOString()}${plan.head ? ` at commit ${plan.head}` : ""}, with ${plural(plan.dirty, "uncommitted change")} in the working tree.`,
      `Update address: https://github.com/${github}/releases/latest/download/latest.json${opts.github ? " (given with --github, not update-source.json)" : ""}.`,
      `Signed with a throwaway key; the program carries its public half, ${keyName} (given with --update-key, not update-key.pub), so no installed Job Hound takes it.`,
      `Its files have names no release uses: ${asset} and ${latestName}.`,
      ""
    ].join("\n"));
  }
  log(`Release, wrote ${shown(dir)}: ${fs.readdirSync(dir).sort().join(", ")}`);

  // 4. Its checks.
  log("Release, checking it as the installed app will take it");
  const checks = checkRelease({ dir, asset, latestName, version, github, pubkey, keyName, program, scan });
  const failed = report(checks);
  const args = ghArgs({ tag, github, version, upload });
  fs.writeFileSync(path.join(dir, "release.json"), JSON.stringify({
    about: "What scripts/release.mjs built and checked. Not uploaded.",
    trial: !!opts.trial,
    version, tag, github,
    commit: plan.head || null,
    uncommittedChanges: plan.dirty,
    builtAt: now.toISOString(),
    upload,
    notes: "notes.md",
    checkedAgainst: keyName,
    checks,
    publish: failed || opts.trial ? null : ["gh", ...args]
  }, null, 2) + "\n");
  if (failed) {
    error(`${plural(failed, "check")} failed: do not publish ${shown(dir)}. Nothing was published.`);
    return 1;
  }

  // 5. How to publish it, and with --publish, publishing it.
  if (opts.trial) {
    log("A trial is never published: it is signed with a throwaway key, and its files have names no release uses.");
    return 0;
  }
  const cd = `cd ${commandLine([shown(dir)])}`;
  const line = commandLine(["gh", ...args]);
  log(`Release, to publish (the tag ${tag} must be pushed to ${github} first, and no release there may be as new; fill in notes.md before, if you like):`);
  log(cd);
  log(line);
  if (!opts.publish) {
    log("Nothing was uploaded.");
    return 0;
  }
  const ghEnv = Object.fromEntries(Object.entries(env).filter(([k]) => !/^TAURI/i.test(k)));
  const newest = latestPublished({ gh: plan.gh, github, env: ghEnv });
  if (newest.problem) {
    error(`Could not ask GitHub for the newest release of ${github} (${newest.problem}). Nothing was published.`);
    return 1;
  }
  if (newest.tag) {
    const v = newest.tag.replace(/^v/, "");
    if (!isVersion(v) || !newerVersion(version, v)) {
      error(`The newest release of ${github} is ${newest.tag}, which is not older than ${tag}: published now, ${tag} would become the release installed copies read. Nothing was published.`);
      return 1;
    }
    log(`  the newest release of ${github} is ${newest.tag}; ${tag} is newer`);
  } else log(`  ${github} has no release yet: this is its first`);
  log(`Publishing ${tag} to ${github} with gh`);
  const code = await runProgram(plan.gh, args, { cwd: dir, env: ghEnv, scrub, write: s => write(scrub(s)), writeErr: s => writeErr(scrub(s)) });
  if (code !== 0) {
    error(`gh failed (exit code ${code}). ${shown(dir)} is kept: put the problem right, then run the two lines above.`);
    return 1;
  }
  log(`Published: https://github.com/${github}/releases/tag/${tag}. Installed copies find it through https://github.com/${github}/releases/latest/download/latest.json.`);
  return 0;
}

const startedDirectly = (() => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();
if (startedDirectly) {
  let opts = null;
  try { opts = parseReleaseOptions(process.argv.slice(2)); }
  catch (e) { console.error(e.message); process.exitCode = 2; }
  if (opts) process.exitCode = await release(opts);
}
