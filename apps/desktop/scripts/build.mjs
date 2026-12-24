#!/usr/bin/env node
// Build the release program (and, without --no-bundle, its installer) with
// nothing of this machine in it.
//
//   1. node scripts/stage.mjs                      the server folder the program ships
//   2. tauri build [--no-bundle] [--config ...]    with the remaps below in CARGO_ENCODED_RUSTFLAGS
//   3. look in what was built for this repo's folder and the user's name
//
// Rust keeps the source path of every function that can panic, and crates come
// from the Cargo folder under the user's home (C:\Users\<user>\.cargo\registry\...),
// so a plain release build carries the user's name a couple of hundred times.
// --remap-path-prefix rewrites those paths as the compiler writes them
// (Cargo's own trim-paths setting is not stable yet). The flags go in
// CARGO_ENCODED_RUSTFLAGS, which keeps a folder with a space in it one flag.
//
// The installer is looked in too, but NSIS compresses what it carries, so
// only the program's own check counts for the program; scripts/verify.mjs
// --installer looks in the installed files.
//
// Updates. The build is given where it looks for updates and the key update
// files must be signed with, merged into tauri.conf.json with --config:
//
//   apps/desktop/update-source.json   { "github": "owner/name" }, or "" for none
//   apps/desktop/update-key.pub       the public half of the update key
//
// With a repository: the address https://github.com/<owner>/<name>/releases/
// latest/download/latest.json, the key, requireSignedVersion and passive
// installs on Windows. With "github" empty the build gets none of this: no
// address, no key, and the program never checks.
//
// A build never signs anything, and never has the private key: every
// TAURI_SIGNING_ variable is taken out of the environment of stage.mjs and
// tauri build (and so of cargo and every crate's build script), and
// bundle.createUpdaterArtifacts is false. scripts/release.mjs signs the
// installer after the build, in a process of its own (lib/sign.mjs).
//
// Update test builds (--update-test), for scripts/verify-update.mjs: another
// product ("Job Hound Update Test", com.jobhound.desktop.updatetest), so it
// never installs over, or shares a folder with, a real Job Hound; the
// version given; the address http://127.0.0.1:<port>/latest.json with
// plain http allowed for that build only; a throwaway key pair made with
// tauri signer in --key-dir (made there if missing) or in a temporary folder
// removed afterwards, which signs the installer after the build as
// release.mjs signs a real one. It never uses the real key. It builds in
// src-tauri/target/update-test (its own Cargo target folder, so the real
// program and installer in src-tauri/target/release are never replaced; the
// first test build compiles every crate again, later ones only the shell),
// ships a copy of the stage in src-tauri/target/update-test/stage whose
// apps/server/package.json carries the test version (so the server's health
// answer names it) and which holds a file only that version has
// (update-test-only-in-<version>.txt, so verify-update.mjs can see that an
// update leaves nothing of the old server folder), and with --out copies the
// installer, its .sig and update-test.json there. It is marked: its product
// name is in the program (from the config compiled into it; no code of the
// shell names it, test/shell-wiring.test.mjs sees to that), the installer's
// file name starts with it, update-test.json says "updateTest": true, and
// the .sig checks out only against the throwaway key. A real build's scan
// refuses a program that carries the mark.
//
// A trial release (scripts/release.mjs --trial) can give a real build
// another repository and public key with --github and --update-key, so the
// whole release can be tried before the public repository exists.
//
// Usage: node scripts/build.mjs [--no-bundle] [--verbose]     (npm run build, npm run build:exe)
//        node scripts/build.mjs [--github <owner/name>] [--update-key <public key file>]   (release.mjs --trial)
//        node scripts/build.mjs --update-test --version <x.y.z> --update-port <port> [--key-dir <folder>] [--out <folder>] [--verbose]
// Exit code 0 when the build succeeded and holds nothing of this machine, 2
// when it refused to start.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { fileContains, localTexts, needlesOf } from "./lib/guard.mjs";
import { signFile, tauriCli, withoutSigning } from "./lib/sign.mjs";
import { listFiles, syncFolder } from "./lib/sync.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, "..");
const repo = path.resolve(desktop, "..", "..");
const tauriDir = path.join(desktop, "src-tauri");
const SEP = "\x1f";

/** What marks an update test build, and how it differs from the real one. */
export const UPDATE_TEST = {
  identifier: "com.jobhound.desktop.updatetest",
  productName: "Job Hound Update Test",
  /** Its own Cargo target folder, relative to src-tauri. */
  target: path.join("target", "update-test"),
  /** Its copy of the stage, relative to src-tauri (relative, so no folder of this machine is in the config). */
  stage: "target/update-test/stage",
  /** Written beside a test build's installer with --out. */
  markerFile: "update-test.json",
  /** A file at the top of a test build's server folder that only that version ships. */
  onlyIn: version => `update-test-only-in-${version}.txt`,
  /**
   * What marks a test build's program: its product name, which only a test
   * build's config puts in (the shell's code names the identifier, so the
   * identifier is in every build).
   */
  mark: "Job Hound Update Test"
};

/**
 * The flags for CARGO_ENCODED_RUSTFLAGS: the user's own (from
 * CARGO_ENCODED_RUSTFLAGS, else RUSTFLAGS, as Cargo reads them) and then a
 * remap each for the Cargo folder, rustup's folder and the repo.
 */
export function remapRustFlags({ env = process.env, home = os.homedir(), repo: repoDir = repo } = {}) {
  const own = env.CARGO_ENCODED_RUSTFLAGS
    ? env.CARGO_ENCODED_RUSTFLAGS.split(SEP).filter(Boolean)
    : String(env.RUSTFLAGS || "").trim().split(/\s+/).filter(Boolean);
  const abs = p => (path.isAbsolute(p) ? p : path.resolve(p));
  const cargoHome = env.CARGO_HOME ? abs(env.CARGO_HOME) : path.join(home, ".cargo");
  const rustupHome = env.RUSTUP_HOME ? abs(env.RUSTUP_HOME) : path.join(home, ".rustup");
  const remaps = [[cargoHome, "/cargo"], [rustupHome, "/rustup"], [repoDir, "/job-hound"]]
    .map(([from, to]) => `--remap-path-prefix=${from}=${to}`);
  return [...own, ...remaps.filter(r => !own.includes(r))].join(SEP);
}

/** The arguments for the Tauri CLI. Only a release build is made here. */
export function tauriArgs(argv) {
  const out = ["build"];
  for (const a of argv) {
    if (a === "--debug") throw new Error("build.mjs builds the release program only; for a debug build run cargo build in src-tauri.");
    if (a === "--no-bundle" || a === "--verbose") out.push(a);
    else throw new Error(`"${a}" is not an option of build.mjs (it takes --no-bundle, --verbose, --github and --update-key for a trial release, and --update-test with --version, --update-port, --key-dir, --out).`);
  }
  return out;
}

/**
 * All of build.mjs's options: the tauri ones, an update test build's, and the
 * two a trial release gives a real build in place of update-source.json and
 * update-key.pub (--github owner/name, --update-key <public key file>;
 * scripts/release.mjs --trial passes them, a real release never does).
 */
export function parseOptions(argv) {
  const plain = [];
  const test = { on: false, version: "", port: "", keyDir: "", out: "" };
  const named = { "--version": "version", "--update-port": "port", "--key-dir": "keyDir", "--out": "out" };
  const instead = { "--github": "github", "--update-key": "updateKey" };
  const inPlace = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
    if (flag === "--update-test") test.on = true;
    else if (named[flag] || instead[flag]) {
      const v = inline ?? argv[++i];
      if (!v || v.startsWith("--")) throw new Error(`${flag} needs a value after it.`);
      if (named[flag]) test[named[flag]] = v;
      else inPlace[instead[flag]] = v;
    } else plain.push(a);
  }
  const tauri = tauriArgs(plain);
  const given = Object.keys(named).filter(f => test[named[f]]);
  if (!test.on) {
    if (given.length) throw new Error(`${given.join(", ")} ${given.length > 1 ? "belong" : "belongs"} to an update test build: add --update-test.`);
    if (inPlace.github && !GITHUB.test(inPlace.github)) throw new Error(`--github must be a GitHub repository as owner/name, not ${JSON.stringify(inPlace.github)}.`);
    return {
      tauri, test: null,
      ...(inPlace.github ? { github: inPlace.github } : {}),
      ...(inPlace.updateKey ? { updateKey: path.resolve(inPlace.updateKey) } : {})
    };
  }
  if (Object.keys(inPlace).length) throw new Error("--github and --update-key are for a real build (a trial release); an update test build makes its own address and key.");
  if (!test.version) throw new Error("--update-test needs --version <x.y.z>: the version the test build says it is.");
  if (!test.port) throw new Error("--update-test needs --update-port <port>: where the test build looks for latest.json (http://127.0.0.1:<port>/latest.json).");
  if (tauri.includes("--no-bundle")) throw new Error("An update test build is made for its installer; leave out --no-bundle.");
  return {
    tauri,
    test: { version: test.version, port: Number(test.port), keyDir: test.keyDir ? path.resolve(test.keyDir) : "", out: test.out ? path.resolve(test.out) : "" }
  };
}

const GITHUB = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}$/;

/** update-source.json's text → "owner/name", or "" for no updates. A file that is neither stops the build. */
export function readUpdateSource(text) {
  let data;
  try { data = JSON.parse(String(text).replace(/^\ufeff/, "")); }
  catch (e) { throw new Error(`apps/desktop/update-source.json is not JSON (${e.message}).`); }
  if (!data || typeof data !== "object" || Array.isArray(data) || typeof data.github !== "string") {
    throw new Error('apps/desktop/update-source.json must be an object with "github": "owner/name", or "" for a build that never checks for updates.');
  }
  const github = data.github.trim();
  if (!github) return "";
  const name = github.split("/")[1];
  if (!GITHUB.test(github) || name === "." || name === "..") {
    throw new Error(`apps/desktop/update-source.json: "github" must be a public GitHub repository as owner/name (not an address), not ${JSON.stringify(data.github)}.`);
  }
  return github;
}

/** update-key.pub's text → the key, as tauri's updater takes it (base64 of minisign's two lines). */
export function readUpdateKey(text) {
  const key = String(text).replace(/^\ufeff/, "").trim();
  const lines = /^[A-Za-z0-9+/]+={0,2}$/.test(key) ? Buffer.from(key, "base64").toString("utf8").split(/\r?\n/) : [];
  if (!/^untrusted comment: /.test(lines[0] || "") || !/^RW[A-Za-z0-9+/]{40,}={0,2}$/.test(lines[1] || "")) {
    throw new Error("apps/desktop/update-key.pub is not a public key as `tauri signer generate` writes it (base64 of a minisign public key).");
  }
  return key;
}

/** The updater's settings, the same for a real build and a test one but for the address. */
function updaterPlugin({ pubkey, endpoint }) {
  return { pubkey, endpoints: [endpoint], requireSignedVersion: true, windows: { installMode: "passive" } };
}

/**
 * What a real build gets merged into tauri.conf.json: null when there is no
 * repository. createUpdaterArtifacts is false so tauri build never signs,
 * even if a signing variable got past buildEnvs: release.mjs signs.
 */
export function releaseUpdateConfig({ github, pubkey }) {
  if (!github) return null;
  return {
    bundle: { createUpdaterArtifacts: false },
    plugins: { updater: updaterPlugin({ pubkey, endpoint: `https://github.com/${github}/releases/latest/download/latest.json` }) }
  };
}

/**
 * The environments of stage.mjs and tauri build: `env` with no signing
 * variable, and for a test build (`test` { targetDir }) its own Cargo target
 * folder. The key is only ever in the signer's environment (lib/sign.mjs).
 */
export function buildEnvs(env, { test = null } = {}) {
  const stage = withoutSigning(env);
  const tauri = test ? { ...stage, CARGO_TARGET_DIR: test.targetDir } : { ...stage };
  return { stage, tauri };
}

/** What an update test build gets merged into tauri.conf.json. */
export function testUpdateConfig({ version, port, pubkey, stage }) {
  // NSIS takes only plain x.y.z versions.
  if (!/^\d+\.\d+\.\d+$/.test(String(version))) throw new Error(`An update test build's version must be x.y.z (numbers only), not ${JSON.stringify(version)}.`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`An update test build's port must be a whole number from 1 to 65535, not ${JSON.stringify(port)}.`);
  return {
    productName: UPDATE_TEST.productName,
    identifier: UPDATE_TEST.identifier,
    version,
    bundle: { createUpdaterArtifacts: false, resources: { "../staged/": null, [`${stage}/`]: "server/" } },
    plugins: {
      updater: { ...updaterPlugin({ pubkey, endpoint: `http://127.0.0.1:${port}/latest.json` }), dangerousInsecureTransportProtocol: true }
    }
  };
}

/** Whether a built program (a file) or a config is an update test build's. */
export function isUpdateTestBuild(fileOrConfig) {
  if (typeof fileOrConfig === "string") return fileContains(fileOrConfig, [{ label: "test", bytes: Buffer.from(UPDATE_TEST.mark) }]).length > 0;
  return fileOrConfig?.identifier === UPDATE_TEST.identifier || fileOrConfig?.productName === UPDATE_TEST.mark;
}

/**
 * Look in built files for this repo's folder and the user's name (guard.mjs's
 * needles), and, for a real build (`real`), for the update test build's mark.
 * → [{ file, problem }], empty when all are clean.
 */
export function scanBuilt(files, { repo: repoDir, home, names, real = false }) {
  const needles = needlesOf(localTexts({ repo: repoDir, home, names }));
  const out = [];
  for (const file of files) {
    if (!fs.existsSync(file)) { out.push({ file, problem: "was not built" }); continue; }
    for (const label of fileContains(file, needles)) out.push({ file, problem: `contains ${label}` });
    if (real && file.toLowerCase().endsWith(".exe") && !/-setup\.exe$/i.test(file) && isUpdateTestBuild(file)) out.push({ file, problem: "is an update test build" });
  }
  return out;
}

/** What this build makes: the program and, unless --no-bundle, the NSIS installer (and its .sig for a test build, signed after it). */
function builtFiles(args, env, conf, signed) {
  const target = env.CARGO_TARGET_DIR ? path.resolve(tauriDir, env.CARGO_TARGET_DIR) : path.join(tauriDir, "target");
  const release = path.join(target, "release");
  const exe = process.platform === "win32" ? ".exe" : "";
  const files = [path.join(release, `job-hound-desktop${exe}`)];
  if (!args.includes("--no-bundle") && process.platform === "win32") {
    const arch = { x64: "x64", arm64: "arm64", ia32: "x86" }[process.arch] || process.arch;
    const installer = path.join(release, "bundle", "nsis", `${conf.productName}_${conf.version}_${arch}-setup.exe`);
    files.push(installer);
    if (signed) files.push(`${installer}.sig`);
  }
  return files;
}

/**
 * The plan (syncFolder's: rel → { src } or { content }) of a test build's
 * stage: the stage's `files` from `from`, its server's package.json saying
 * `version`, and a file only that version has.
 */
export function testStagePlan({ from, files, pkgText, version }) {
  const plan = new Map(files.map(f => [f.rel, { src: path.join(from, ...f.rel.split("/")) }]));
  plan.set("apps/server/package.json", { content: JSON.stringify({ ...JSON.parse(pkgText), version }, null, 2) + "\n" });
  plan.set(UPDATE_TEST.onlyIn(version), { content: `Only the update test build ${version} ships this file. An update to another version must remove it.\n` });
  return plan;
}

/** The stage copied for a test build (testStagePlan). */
function testStage(version) {
  const from = path.join(desktop, "staged");
  const to = path.join(tauriDir, ...UPDATE_TEST.stage.split("/"));
  const pkgText = fs.readFileSync(path.join(from, "apps", "server", "package.json"), "utf8");
  syncFolder(to, testStagePlan({ from, files: listFiles(from), pkgText, version }));
}

/** The throwaway key pair, made with tauri signer: → { keyPath, password, pub, cleanup }. */
function testKey(cli, keyDir) {
  const made = !keyDir;
  const dir = keyDir || fs.mkdtempSync(path.join(os.tmpdir(), "jh-update-test-key-"));
  fs.mkdirSync(dir, { recursive: true });
  const keyFile = path.join(dir, "update-test.key");
  const pwFile = path.join(dir, "update-test.password");
  if (!fs.existsSync(keyFile)) {
    const password = crypto.randomBytes(18).toString("base64url");
    const made = spawnSync(process.execPath, [cli, "signer", "generate", "--ci", "--force", "-p", password, "-w", keyFile], { cwd: desktop, env: withoutSigning(process.env), encoding: "utf8" });
    if (made.status !== 0 || !fs.existsSync(`${keyFile}.pub`)) throw new Error(`tauri signer could not make a test key (exit ${made.status}).`);
    fs.writeFileSync(pwFile, password);
  }
  return {
    keyPath: keyFile,
    password: fs.readFileSync(pwFile, "utf8"),
    pub: readUpdateKey(fs.readFileSync(`${keyFile}.pub`, "utf8")),
    cleanup: () => { if (made) fs.rmSync(dir, { recursive: true, force: true }); }
  };
}

function main() {
  let opts;
  try { opts = parseOptions(process.argv.slice(2)); }
  catch (e) { console.error(e.message); return 2; }
  const cli = tauriCli();
  const baseConf = JSON.parse(fs.readFileSync(path.join(tauriDir, "tauri.conf.json"), "utf8"));
  const env = { ...process.env, CARGO_ENCODED_RUSTFLAGS: remapRustFlags() };
  const cargoBin = path.join(env.CARGO_HOME || path.join(os.homedir(), ".cargo"), "bin");
  const pathKey = Object.keys(env).find(k => k.toLowerCase() === "path") || "PATH";
  if (fs.existsSync(cargoBin) && !String(env[pathKey] || "").split(path.delimiter).includes(cargoBin)) env[pathKey] = [cargoBin, env[pathKey]].filter(Boolean).join(path.delimiter);

  // Where updates come from, and what is merged into tauri.conf.json.
  let merge = null;
  let key = null;
  const envs = buildEnvs(env, { test: opts.test ? { targetDir: path.join(tauriDir, UPDATE_TEST.target) } : null });
  const buildEnv = envs.tauri;
  try {
    if (opts.test) {
      key = testKey(cli, opts.test.keyDir);
      merge = testUpdateConfig({ version: opts.test.version, port: opts.test.port, pubkey: key.pub, stage: UPDATE_TEST.stage });
    } else {
      const github = opts.github ?? readUpdateSource(fs.readFileSync(path.join(desktop, "update-source.json"), "utf8"));
      merge = releaseUpdateConfig({ github, pubkey: github ? readUpdateKey(fs.readFileSync(opts.updateKey ?? path.join(desktop, "update-key.pub"), "utf8")) : "" });
      const given = [opts.github && "the repository", opts.updateKey && "the public key"].filter(Boolean);
      console.log(github ? `Updates: from https://github.com/${github} (latest.json of its newest release); scripts/release.mjs signs the installer after the build` : "Updates: none (update-source.json names no repository; this build never checks)");
      if (given.length) console.log(`   ${given.join(" and ")} given on the command line, for a trial release, in place of ${[opts.github && "update-source.json", opts.updateKey && "update-key.pub"].filter(Boolean).join(" and ")}`);
    }
  } catch (e) { console.error(e.message); key?.cleanup(); return 2; }
  const dropped = Object.keys(env).filter(k => /^TAURI_SIGNING_/i.test(k));
  if (dropped.length) console.log(`   ${dropped.join(", ")} ${dropped.length > 1 ? "are" : "is"} set; the build does not get ${dropped.length > 1 ? "them" : "it"} (a build never signs)`);

  try {
    console.log("1. Staging the server folder");
    const staged = spawnSync(process.execPath, [path.join(here, "stage.mjs")], { stdio: "inherit", env: envs.stage });
    if (staged.status !== 0) { console.error("Staging failed; nothing was built."); return 1; }
    if (opts.test) {
      testStage(opts.test.version);
      console.log(`   copied to src-tauri/${UPDATE_TEST.stage}, its server saying ${opts.test.version}`);
    }

    const args = [...opts.tauri];
    if (merge) {
      const confFile = path.join(path.resolve(tauriDir, buildEnv.CARGO_TARGET_DIR || "target"), opts.test ? "update-test.conf.json" : "update.conf.json");
      fs.mkdirSync(path.dirname(confFile), { recursive: true });
      fs.writeFileSync(confFile, JSON.stringify(merge, null, 2) + "\n");
      args.push("--config", confFile);
    }
    const what = opts.test ? `an update test build, ${UPDATE_TEST.productName} ${opts.test.version}, in src-tauri/${UPDATE_TEST.target.replace(/\\/g, "/")}` : "the Cargo, rustup and repo folders remapped";
    console.log(`2. tauri ${opts.tauri.join(" ")} (${what})`);
    const t = Date.now();
    const built = spawnSync(process.execPath, [cli, ...args], { cwd: desktop, stdio: "inherit", env: buildEnv });
    if (built.status !== 0) { console.error(`tauri build failed (exit code ${built.status ?? built.signal}).`); return 1; }
    console.log(`   built in ${Math.round((Date.now() - t) / 1000)} s`);

    const conf = { ...baseConf, ...(merge?.productName ? { productName: merge.productName, version: merge.version } : {}) };
    const files = builtFiles(args, buildEnv, conf, !!opts.test);
    if (opts.test) {
      // Signed as release.mjs signs a real installer: after the build, by tauri signer, with the throwaway key.
      const signed = signFile({ file: files[1], version: opts.test.version, signing: { keyPath: key.keyPath, password: key.password }, env, cli });
      if (!signed.ok) { console.error(signed.problem); return 1; }
      console.log(`   signed ${path.basename(files[1])} with the throwaway key`);
    }
    console.log("3. Looking in what was built for this repo's folder and the user's name");
    const user = (() => { try { return os.userInfo().username; } catch { return ""; } })();
    const problems = scanBuilt(files, { repo, home: os.homedir(), names: [user, process.env.USERNAME, process.env.USER, path.basename(os.homedir())], real: !opts.test });
    if (opts.test && !problems.length && !isUpdateTestBuild(files[0])) problems.push({ file: files[0], problem: "does not carry the update test build's mark" });
    for (const f of files) if (!problems.some(p => p.file === f)) console.log(`  clean: ${path.relative(desktop, f)} (${fs.statSync(f).size} bytes)`);
    for (const p of problems) console.error(`  ${path.relative(desktop, p.file)} ${p.problem}`);
    if (problems.length) return 1;

    if (opts.test?.out) {
      fs.mkdirSync(opts.test.out, { recursive: true });
      const [, installer, sig] = files;
      for (const f of [installer, sig]) fs.copyFileSync(f, path.join(opts.test.out, path.basename(f)));
      fs.writeFileSync(path.join(opts.test.out, UPDATE_TEST.markerFile), JSON.stringify({
        updateTest: true,
        note: "An update test build (scripts/build.mjs --update-test): never publish it. Its signature checks out only against a throwaway key.",
        productName: UPDATE_TEST.productName, identifier: UPDATE_TEST.identifier, version: opts.test.version,
        endpoint: merge.plugins.updater.endpoints[0], installer: path.basename(installer), signature: path.basename(sig)
      }, null, 2) + "\n");
      console.log(`4. Copied the installer, its signature and ${UPDATE_TEST.markerFile} to ${opts.test.out}`);
    }
    return 0;
  } finally {
    key?.cleanup();
  }
}

const startedDirectly = (() => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();
if (startedDirectly) process.exitCode = main();
