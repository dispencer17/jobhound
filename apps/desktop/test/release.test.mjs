// scripts/release.mjs: everything one release needs, checked, and the gh
// command that would publish it. Each test runs on a made-up repository in a
// temporary folder (the version's places copied from this one), throwaway
// keys held in memory, a pretend build that writes an unsigned "installer"
// and a "program", and a pretend signer; the real build and signer run only
// in the trial the README describes. Nothing here uploads anything:
// --publish runs a fake gh.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { parseOptions } from "../scripts/build.mjs";
import {
  assetName, commandLine, ghArgs, latestJson, newerVersion, readPeVersion, scrubber, sha256sums
} from "../scripts/lib/release-parts.mjs";
import { readVersions, setVersion } from "../scripts/lib/versions.mjs";
import { parseReleaseOptions, release, RELEASE } from "../scripts/release.mjs";
import { tempDir } from "./helpers.mjs";
import { copyVersionPlaces, fakeGh, fakeProgram, REPO, throwawayKey } from "./release-helpers.mjs";

const RELEASE_MJS = path.join(REPO, "apps", "desktop", "scripts", "release.mjs");

/**
 * A made-up repository: the version's places, update-source.json and a
 * throwaway update-key.pub. With `keyFile`, a stand-in for the update key's
 * private half in a folder of its own outside the repository, with its public
 * half beside it as `tauri signer generate` writes them, named in
 * TAURI_SIGNING_PRIVATE_KEY_PATH (keyEnv) as the README says to.
 */
function fakeRepo(t, { github = "someone/job-hound", keyFile = true } = {}) {
  const repo = tempDir(t, "jh-release-");
  copyVersionPlaces(repo);
  const desktop = path.join(repo, "apps", "desktop");
  const key = throwawayKey();
  fs.writeFileSync(path.join(desktop, "update-source.json"), JSON.stringify({ github }, null, 2) + "\n");
  fs.writeFileSync(path.join(desktop, "update-key.pub"), `${key.pub}\n`);
  let keyPath = "";
  if (keyFile) {
    // Stands in for the private key's file: release.mjs only passes its path on, it never reads it.
    keyPath = path.join(tempDir(t, "jh-release-key-"), "updater.key");
    fs.writeFileSync(keyPath, "a stand-in: never read\n");
    fs.writeFileSync(`${keyPath}.pub`, key.pub);
  }
  return { repo, desktop, key, github, keyPath, keyEnv: keyPath ? { TAURI_SIGNING_PRIVATE_KEY_PATH: keyPath } : {}, version: readVersions(repo)[0].version };
}

/** A trial's own key: its public half in a file for --update-key, and a stand-in file for its private half. */
function trialKey(f) {
  const key = throwawayKey();
  const pubFile = path.join(f.repo, "trial.key.pub");
  const keyFile = path.join(f.repo, "trial.key");
  fs.writeFileSync(pubFile, key.pub);
  fs.writeFileSync(keyFile, "a stand-in: never read\n");
  return { ...key, pubFile, keyFile, env: { TAURI_SIGNING_PRIVATE_KEY_PATH: keyFile } };
}

/** The address a build for this made-up repository checks. */
const endpointOf = f => `https://github.com/${f.buildGithub ?? f.github}/releases/latest/download/latest.json`;

/**
 * A pretend build.mjs: writes what tauri build would into the target folder
 * release.mjs gives it, unsigned (a build never signs). Options make it go
 * wrong in one way each.
 */
function fakeBuild(f, { version, resourceVersion, texts, exit = 0 } = {}) {
  const calls = [];
  const build = async ({ args, env, targetDir }) => {
    calls.push({ args, env, targetDir });
    if (exit) return exit;
    const v = version ?? f.version;
    const rv = resourceVersion ?? v;
    const out = path.join(targetDir, "release");
    const pub = f.pubOverride ?? f.key.pub;
    fs.mkdirSync(path.join(out, "bundle", "nsis"), { recursive: true });
    fs.writeFileSync(path.join(out, "job-hound-desktop.exe"), fakeProgram({ version: rv, texts: texts ?? [endpointOf(f), pub] }));
    fs.writeFileSync(path.join(out, "bundle", "nsis", `Job Hound_${v}_x64-setup.exe`), fakeProgram({ version: rv, texts: ["Nullsoft Install System"] }));
    return 0;
  };
  return { build, calls };
}

/** A pretend lib/sign.mjs: signs as tauri signer would, with `signKey` (the repository's key by default). */
function fakeSign(f, { signKey, signedAs, tamper = false, fail = "" } = {}) {
  const calls = [];
  const sign = ({ file, version, signing, env }) => {
    calls.push({ file, version, signing, env });
    if (fail) return { ok: false, problem: fail };
    const data = fs.readFileSync(file);
    fs.writeFileSync(`${file}.sig`, (signKey ?? f.key).sign(data, { version: signedAs ?? version, file: path.basename(file) }));
    if (tamper) fs.appendFileSync(file, "x");
    return { ok: true, sig: `${file}.sig` };
  };
  return { sign, calls };
}

/** release() with the made-up repository, a clean tree, and its words collected. */
async function run(f, argv, { env = {}, git = () => ({ ok: true, lines: [], head: "c0ffee" }), build = fakeBuild(f).build, sign = fakeSign(f).sign, now } = {}) {
  const out = [];
  const err = [];
  // A release is given the update key's file as the README says; a trial gets only the key its test gives it.
  const keyEnv = argv.includes("--trial") ? {} : f.keyEnv;
  const code = await release(parseReleaseOptions(argv), {
    repo: f.repo, env: { PATH: "", ...keyEnv, ...env }, git, build, sign, now: now ?? new Date("2026-12-17T10:11:12.345Z"), platform: "win32",
    log: s => out.push(String(s)), error: s => err.push(String(s))
  });
  return { code, out: out.join("\n"), err: err.join("\n"), all: [...out, ...err].join("\n") };
}

const folderOf = (f, suffix = "") => path.join(f.desktop, RELEASE.outDir, `v${f.version}${suffix}`);
const list = dir => fs.readdirSync(dir).sort();
const creates = gh => gh.calls().filter(c => c.args[1] === "create");

// ---------- the parts ----------

test("the installer's asset name has no spaces (GitHub changes them) and keeps tauri's pattern", () => {
  assert.equal(assetName("Job Hound", "0.2.0"), "Job-Hound_0.2.0_x64-setup.exe");
  assert.equal(assetName("Job Hound", "1.10.3", "arm64"), "Job-Hound_1.10.3_arm64-setup.exe");
  assert.doesNotMatch(assetName("Job  Hound (beta)", "0.2.0"), /[\s()]/);
});

test("latest.json is what tauri-plugin-updater reads: version, notes, pub_date and the windows-x86_64 entry", () => {
  const data = latestJson({ version: "0.2.0", github: "someone/job-hound", asset: "Job-Hound_0.2.0_x64-setup.exe", signature: "c2ln", pubDate: new Date("2026-12-17T10:11:12.345Z") });
  assert.deepEqual(data, {
    version: "0.2.0",
    notes: "Job Hound 0.2.0. What changed: https://github.com/someone/job-hound/releases/tag/v0.2.0",
    pub_date: "2026-12-17T10:11:12Z",
    platforms: {
      "windows-x86_64": {
        signature: "c2ln",
        url: "https://github.com/someone/job-hound/releases/download/v0.2.0/Job-Hound_0.2.0_x64-setup.exe"
      }
    }
  });
});

test("SHA256SUMS.txt is sha256sum's format, one line per file", t => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "a.exe"), "aaa");
  fs.writeFileSync(path.join(dir, "latest.json"), "{}");
  const sum = s => crypto.createHash("sha256").update(s).digest("hex");
  assert.equal(sha256sums(dir, ["a.exe", "latest.json"]), `${sum("aaa")}  a.exe\n${sum("{}")}  latest.json\n`);
});

test("the version inside a Windows program is read from its version resource", () => {
  assert.deepEqual(readPeVersion(fakeProgram({ version: "1.2.3" })), { file: "1.2.3.0", product: "1.2.3.0" });
  assert.deepEqual(readPeVersion(fakeProgram({ version: "65535.0.40000" })), { file: "65535.0.40000.0", product: "65535.0.40000.0" });
  assert.equal(readPeVersion(Buffer.from("MZ no resource here")), null);
});

test("the gh command creates the release for the tag, in the repository named, with the files and the notes", () => {
  const args = ghArgs({ tag: "v0.2.0", github: "someone/job-hound", version: "0.2.0", upload: ["Job-Hound_0.2.0_x64-setup.exe", "Job-Hound_0.2.0_x64-setup.exe.sig", "latest.json", "SHA256SUMS.txt"] });
  assert.deepEqual(args, [
    "release", "create", "v0.2.0", "--repo", "someone/job-hound", "--title", "Job Hound 0.2.0", "--notes-file", "notes.md",
    "--verify-tag", "--latest", "Job-Hound_0.2.0_x64-setup.exe", "Job-Hound_0.2.0_x64-setup.exe.sig", "latest.json", "SHA256SUMS.txt"
  ]);
  assert.equal(commandLine(["gh", ...args.slice(0, 7)]), 'gh release create v0.2.0 --repo someone/job-hound --title "Job Hound 0.2.0"');
  // A Windows folder is quoted (bash would eat a bare backslash); "$" and "`" go in single quotes.
  assert.equal(commandLine(["cd", "release-out\\v0.2.0"]), 'cd "release-out\\v0.2.0"');
  assert.equal(commandLine(["cd", "C:\\a $b"]), "cd 'C:\\a $b'");
  assert.throws(() => commandLine(["it's \"$x\""]), /quoting/);
});

test("versions compare as numbers, part by part", () => {
  assert.equal(newerVersion("0.3.0", "0.2.9"), true);
  assert.equal(newerVersion("0.10.0", "0.9.0"), true, "10 is more than 9, though it sorts first as text");
  assert.equal(newerVersion("1.0.0", "1.0.0"), false);
  assert.equal(newerVersion("0.2.1", "0.3.0"), false);
});

test("the scrubber takes the signing variables' values out of every line, even across chunks", () => {
  const scrub = scrubber({ TAURI_SIGNING_PRIVATE_KEY: "SECRETKEYTEXT", TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "", GH_TOKEN: "ghp_token" });
  const out = [];
  const feed = scrub.stream(s => out.push(s));
  feed("building with SECRET");
  feed("KEYTEXT now\nand ghp_");
  feed("token\n");
  feed.end();
  assert.equal(out.join(""), "building with <TAURI_SIGNING_PRIVATE_KEY> now\nand <GH_TOKEN>\n");
  assert.equal(scrub("a SECRETKEYTEXT b"), "a <TAURI_SIGNING_PRIVATE_KEY> b");
  assert.equal(scrub("an empty password hides nothing"), "an empty password hides nothing");
});

// ---------- build.mjs's hooks ----------

test("build.mjs takes another repository and public key for a trial, for a real build only", () => {
  assert.deepEqual(parseOptions(["--github", "someone/trial", "--update-key", "k.pub"]), { tauri: ["build"], test: null, github: "someone/trial", updateKey: path.resolve("k.pub") });
  assert.deepEqual(parseOptions(["--github=someone/trial"]), { tauri: ["build"], test: null, github: "someone/trial" });
  assert.throws(() => parseOptions(["--github", "https://github.com/someone/trial"]), /owner\/name/);
  assert.throws(() => parseOptions(["--update-test", "--version", "0.9.2", "--update-port", "18999", "--github", "a/b"]), /update test build/);
  assert.throws(() => parseOptions(["--update-key"]), /needs a value/);
});

// ---------- options ----------

test("release.mjs's options: the trial's own ones need --trial, a trial needs its own key and is never published", () => {
  assert.deepEqual(parseReleaseOptions([]), { publish: false, trial: false, github: "", updateKey: "", notes: "", tag: "", verbose: false, phase: "all" });
  const o = parseReleaseOptions(["--trial", "--github", "someone/trial", "--update-key", "k.pub", "--notes", "n.md", "--verbose"]);
  assert.deepEqual(o, { publish: false, trial: true, github: "someone/trial", updateKey: path.resolve("k.pub"), notes: path.resolve("n.md"), tag: "", verbose: true, phase: "all" });
  assert.equal(parseReleaseOptions(["--publish", "--tag=v1.2.3"]).tag, "v1.2.3");
  assert.throws(() => parseReleaseOptions(["--github", "someone/trial"]), /--trial/);
  assert.throws(() => parseReleaseOptions(["--update-key", "k.pub"]), /--trial/);
  assert.throws(() => parseReleaseOptions(["--trial", "--update-key", "k.pub", "--publish"]), /never published/);
  assert.throws(() => parseReleaseOptions(["--trial"]), /--update-key/, "a trial is never signed with the real key, so it names its own");
  assert.throws(() => parseReleaseOptions(["--trial", "--update-key", "k.pub", "--github", "not a repo"]), /owner\/name/);
  assert.throws(() => parseReleaseOptions(["--tag", "1.2.3"]), /v<x\.y\.z>/);
  assert.throws(() => parseReleaseOptions(["--upload"]), /not an option/);
});

test("release.mjs's two halves: --build-only builds, --from-build signs and publishes what was built", () => {
  assert.equal(parseReleaseOptions(["--build-only", "--tag", "v1.2.3"]).phase, "build");
  assert.equal(parseReleaseOptions(["--from-build", "--publish"]).phase, "sign");
  assert.throws(() => parseReleaseOptions(["--build-only", "--from-build"]), /one of/);
  assert.throws(() => parseReleaseOptions(["--build-only", "--publish"]), /--from-build/);
  assert.throws(() => parseReleaseOptions(["--trial", "--update-key", "k.pub", "--build-only"]), /trial/);
});

// ---------- refusals ----------

test("with no repository named, the versions apart, a dirty tree, no key and a test build's name, every reason is given and nothing is built", async t => {
  const f = fakeRepo(t, { github: "", keyFile: false });
  fs.writeFileSync(path.join(f.desktop, "src-tauri", "Cargo.toml"), fs.readFileSync(path.join(f.desktop, "src-tauri", "Cargo.toml"), "utf8").replace(/^version = "[^"]*"/m, 'version = "8.8.8"'));
  const conf = path.join(f.desktop, "src-tauri", "tauri.conf.json");
  fs.writeFileSync(conf, fs.readFileSync(conf, "utf8").replace('"productName": "Job Hound"', '"productName": "Job Hound Update Test"'));
  const b = fakeBuild(f);
  const r = await run(f, [], { build: b.build, git: () => ({ ok: true, lines: [" M apps/server/src/app.mjs", "?? notes.txt"] }) });
  assert.equal(r.code, 2);
  assert.equal(b.calls.length, 0, "nothing was built");
  assert.match(r.err, /update-source\.json names no repository/);
  assert.match(r.err, /the version is not the same everywhere/);
  assert.match(r.err, /8\.8\.8\s+apps\/desktop\/src-tauri\/Cargo\.toml/);
  assert.match(r.err, /2 uncommitted changes/);
  assert.match(r.err, /--trial/);
  assert.match(r.err, /update test build/);
  assert.match(r.err, /no update signing key/i);
  assert.match(r.err, /nothing was built/i);
});

test("with neither key variable set, a release refuses and names both: there is no default key file to fall back to", async t => {
  const f = fakeRepo(t, { keyFile: false });
  const b = fakeBuild(f);
  const s = fakeSign(f);
  const r = await run(f, [], { build: b.build, sign: s.sign });
  assert.equal(r.code, 2, r.all);
  assert.match(r.err, /no update signing key/i);
  assert.match(r.err, /TAURI_SIGNING_PRIVATE_KEY\b(?!_)/);
  assert.match(r.err, /TAURI_SIGNING_PRIVATE_KEY_PATH/);
  assert.doesNotMatch(r.err, /updater\.key|in this repository/, "it names no place where a key would be looked for");
  assert.equal(b.calls.length, 0, "nothing was built");
  assert.equal(s.calls.length, 0, "nothing was signed");
});

test("a dirty tree is refused for a release, allowed for a trial; a tree git cannot read is refused too", async t => {
  const f = fakeRepo(t);
  const dirty = () => ({ ok: true, lines: [" M x"] });
  assert.equal((await run(f, [], { git: dirty })).code, 2);
  const broken = await run(f, [], { git: () => ({ ok: false, error: "not a git repository" }) });
  assert.equal(broken.code, 2);
  assert.match(broken.err, /could not ask git.*not a git repository/);
  const k = trialKey(f);
  f.pubOverride = k.pub;
  const trial = await run(f, ["--trial", "--update-key", k.pubFile], { git: dirty, env: k.env, sign: fakeSign(f, { signKey: k }).sign });
  assert.equal(trial.code, 0, trial.all);
});

test("a key file that is not there, a tag for another version, another repository in Actions, and a build folder of the update tests are refused", async t => {
  const f = fakeRepo(t);
  const missing = await run(f, [], { env: { TAURI_SIGNING_PRIVATE_KEY_PATH: path.join(f.repo, "nope.key") } });
  assert.equal(missing.code, 2);
  assert.match(missing.err, /TAURI_SIGNING_PRIVATE_KEY_PATH names no file/);

  const tag = await run(f, ["--tag", "v99.0.0"]);
  assert.equal(tag.code, 2);
  assert.match(tag.err, new RegExp(`--tag v99\\.0\\.0 is not v${f.version.replace(/\./g, "\\.")}`));

  const actions = await run(f, [], { env: { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "someone-else/job-hound" } });
  assert.equal(actions.code, 2);
  assert.match(actions.err, /someone-else\/job-hound/);
  assert.equal((await run(f, [], { env: { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "SomeOne/Job-Hound" } })).code, 0, "GitHub's names ignore case");

  const target = await run(f, [], { env: { CARGO_TARGET_DIR: path.join(f.desktop, "src-tauri", "target", "update-test") } });
  assert.equal(target.code, 2);
  assert.match(target.err, /update test build/);
});

test("--publish is refused before building when gh is not on PATH", async t => {
  const f = fakeRepo(t);
  const b = fakeBuild(f);
  const r = await run(f, ["--publish"], { build: b.build, env: { PATH: path.join(f.repo, "no-such-folder") } });
  assert.equal(r.code, 2);
  assert.match(r.err, /gh .*not on PATH/);
  assert.equal(b.calls.length, 0);
});

// ---------- the signing key ----------

test("the build gets no signing variable and no GitHub token; the installer is signed afterwards, by a signer given only the key", async t => {
  const f = fakeRepo(t);
  const env = {
    PATH: "", GH_TOKEN: "ghp_secret_token", GITHUB_TOKEN: "ghs_other_token",
    TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "pw-not-printed", tauri_signing_private_key_other: "odd case"
  };
  const b = fakeBuild(f);
  const s = fakeSign(f);
  const r = await run(f, [], { env, build: b.build, sign: s.sign });
  assert.equal(r.code, 0, r.all);
  const built = b.calls[0].env;
  assert.deepEqual(Object.keys(built).filter(k => /^TAURI_SIGNING_|^(GH|GITHUB)_TOKEN$/i.test(k)), [], "the build has neither the key nor a token");

  assert.equal(s.calls.length, 1);
  const signed = s.calls[0];
  assert.equal(signed.file, path.join(folderOf(f), `Job-Hound_${f.version}_x64-setup.exe`), "the installer is signed where it is uploaded from");
  assert.equal(signed.version, f.version);
  assert.deepEqual(signed.signing, { keyPath: f.keyPath, password: "pw-not-printed" }, "the file TAURI_SIGNING_PRIVATE_KEY_PATH names, by its path");
  assert.equal(signed.env.GH_TOKEN, undefined, "the signer never gets a GitHub token");
  assert.deepEqual(env, {
    PATH: "", GH_TOKEN: "ghp_secret_token", GITHUB_TOKEN: "ghs_other_token",
    TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "pw-not-printed", tauri_signing_private_key_other: "odd case"
  }, "this process's environment is not changed");
  assert.doesNotMatch(r.all, /ghp_secret_token|ghs_other_token|pw-not-printed/);
  assert.ok(!r.all.includes(f.keyPath) && !r.all.includes(path.dirname(f.keyPath)), "the log never shows the key file's full path");

  const content = "dW50cnVzdGVkIGNvbW1lbnQ6IHRoaXMgaXMgbm90IGEga2V5";
  const s2 = fakeSign(f);
  const r2 = await run(f, [], { env: { PATH: "", TAURI_SIGNING_PRIVATE_KEY: content }, sign: s2.sign });
  assert.equal(r2.code, 0, r2.all);
  assert.deepEqual(s2.calls[0].signing, { key: content, password: "" }, "a key given is used as it is; no password set means none");
  assert.doesNotMatch(r2.all, new RegExp(content));
  assert.ok(!fs.readdirSync(folderOf(f)).some(n => fs.statSync(path.join(folderOf(f), n)).isFile() && fs.readFileSync(path.join(folderOf(f), n)).includes(content)), "no file written holds the key");
});

test("a signer that fails stops the release, and leaves nothing to publish", async t => {
  const f = fakeRepo(t);
  const r = await run(f, [], { sign: fakeSign(f, { fail: "tauri signer could not sign it (wrong password)" }).sign });
  assert.equal(r.code, 1);
  assert.match(r.err, /wrong password/);
  assert.ok(!fs.existsSync(path.join(folderOf(f), "latest.json")));
});

// ---------- what a release writes ----------

test("a release writes the installer under a name with no spaces, its .sig, latest.json, SHA256SUMS.txt and notes, checks them and prints the gh command", async t => {
  const f = fakeRepo(t);
  const b = fakeBuild(f);
  const r = await run(f, [], { build: b.build });
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(b.calls[0].args, [], "a real release builds with update-source.json and update-key.pub as they are");
  assert.equal(b.calls[0].targetDir, path.join(f.desktop, "src-tauri", "target"));

  const dir = folderOf(f);
  const asset = `Job-Hound_${f.version}_x64-setup.exe`;
  assert.deepEqual(list(dir), [asset, `${asset}.sig`, "SHA256SUMS.txt", "build", "latest.json", "notes.md", "release.json"].sort());
  assert.deepEqual(list(path.join(dir, "build")), ["build.json", "job-hound-desktop.exe"], "the program, for the checks; not uploaded");
  for (const name of list(dir)) assert.doesNotMatch(name, /\s/);

  const latest = JSON.parse(fs.readFileSync(path.join(dir, "latest.json"), "utf8"));
  assert.deepEqual(Object.keys(latest), ["version", "notes", "pub_date", "platforms"]);
  assert.equal(latest.version, f.version);
  assert.equal(latest.pub_date, "2026-12-17T10:11:12Z");
  assert.deepEqual(Object.keys(latest.platforms), ["windows-x86_64"]);
  assert.equal(latest.platforms["windows-x86_64"].url, `https://github.com/${f.github}/releases/download/v${f.version}/${asset}`);
  assert.equal(latest.platforms["windows-x86_64"].signature, fs.readFileSync(path.join(dir, `${asset}.sig`), "utf8").trim());
  assert.equal(fs.readFileSync(path.join(dir, "SHA256SUMS.txt"), "utf8"), sha256sums(dir, [asset, `${asset}.sig`, "latest.json"]));
  assert.match(fs.readFileSync(path.join(dir, "notes.md"), "utf8"), new RegExp(asset.replace(/\./g, "\\.")));

  const record = JSON.parse(fs.readFileSync(path.join(dir, "release.json"), "utf8"));
  assert.equal(record.trial, false);
  assert.equal(record.version, f.version);
  assert.equal(record.tag, `v${f.version}`);
  assert.equal(record.github, f.github);
  assert.equal(record.commit, "c0ffee");
  assert.deepEqual(record.upload, [asset, `${asset}.sig`, "latest.json", "SHA256SUMS.txt"]);
  assert.ok(record.checks.length >= 8 && record.checks.every(c => c.ok), JSON.stringify(record.checks));

  for (const what of ["signature checks out", "latest.json", "SHA256SUMS.txt", "nothing of this machine", `version inside the program and the installer is ${f.version}`]) {
    assert.ok(r.out.includes(what), `the log says: ${what}\n${r.out}`);
  }
  assert.ok(r.out.includes(`gh release create v${f.version} --repo ${f.github} --title "Job Hound ${f.version}" --notes-file notes.md --verify-tag --latest ${asset} ${asset}.sig latest.json SHA256SUMS.txt`), r.out);
  assert.ok(!fs.existsSync(path.join(dir, "TRIAL.txt")));
});

test("--build-only needs no key and signs nothing; --from-build signs and checks what it built, without building", async t => {
  const f = fakeRepo(t, { keyFile: false });
  const b = fakeBuild(f);
  const s = fakeSign(f);
  const built = await run(f, ["--build-only", "--tag", `v${f.version}`], { build: b.build, sign: s.sign });
  assert.equal(built.code, 0, built.all);
  assert.equal(s.calls.length, 0, "nothing signed");
  const dir = folderOf(f);
  const asset = `Job-Hound_${f.version}_x64-setup.exe`;
  assert.deepEqual(list(dir), [asset, "build"]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "build", "build.json"), "utf8")).commit, "c0ffee");
  assert.doesNotMatch(built.all, /gh release create/);

  const b2 = fakeBuild(f);
  const k = { TAURI_SIGNING_PRIVATE_KEY: "dGhlIGtleSwgaW4gdGhlIHNpZ25pbmcgam9iIG9ubHk=" };
  const signed = await run(f, ["--from-build", "--tag", `v${f.version}`], { build: b2.build, sign: s.sign, env: k });
  assert.equal(signed.code, 0, signed.all);
  assert.equal(b2.calls.length, 0, "nothing built");
  assert.equal(s.calls.length, 1);
  assert.ok(fs.existsSync(path.join(dir, "latest.json")));
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, "release.json"), "utf8")).checks.every(c => c.ok));
});

test("--from-build refuses with no build, or a build of another commit or version", async t => {
  const f = fakeRepo(t);
  const none = await run(f, ["--from-build"]);
  assert.equal(none.code, 2);
  assert.match(none.err, /no build/i);

  assert.equal((await run(f, ["--build-only"])).code, 0);
  const other = await run(f, ["--from-build"], { git: () => ({ ok: true, lines: [], head: "deadbeef" }) });
  assert.equal(other.code, 2);
  assert.match(other.err, /commit c0ffee, not deadbeef/);

  const record = path.join(folderOf(f), "build", "build.json");
  fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(fs.readFileSync(record, "utf8")), version: "0.0.1" }));
  const version = await run(f, ["--from-build"]);
  assert.equal(version.code, 2);
  assert.match(version.err, /0\.0\.1/);
});

test("--notes puts the notes given in notes.md", async t => {
  const f = fakeRepo(t);
  const notes = path.join(f.repo, "my-notes.md");
  fs.writeFileSync(notes, "## What changed\n\n- Faster searches.\n");
  const r = await run(f, ["--notes", notes]);
  assert.equal(r.code, 0, r.all);
  assert.equal(fs.readFileSync(path.join(folderOf(f), "notes.md"), "utf8"), "## What changed\n\n- Faster searches.\n");
  assert.equal((await run(f, ["--notes", path.join(f.repo, "missing.md")])).code, 2);
});

test("a version bump is picked up: the release, its files and its tag follow the version's places", async t => {
  const f = fakeRepo(t);
  setVersion(f.repo, "7.3.1");
  f.version = "7.3.1";
  const r = await run(f, ["--tag", "v7.3.1"]);
  assert.equal(r.code, 0, r.all);
  assert.ok(fs.existsSync(path.join(folderOf(f), "Job-Hound_7.3.1_x64-setup.exe")));
});

// ---------- a trial ----------

test("a trial is marked as one: its own folder, names no release uses, TRIAL.txt, release.json, and no gh command at all", async t => {
  const f = fakeRepo(t);
  const k = trialKey(f);
  f.pubOverride = k.pub;
  const r = await run(f, ["--trial", "--update-key", k.pubFile], { env: k.env, sign: fakeSign(f, { signKey: k }).sign, git: () => ({ ok: true, lines: [" M a", " M b", "?? c"] }) });
  assert.equal(r.code, 0, r.all);
  const dir = folderOf(f, "-trial");
  const asset = `Job-Hound-TRIAL_${f.version}_x64-setup.exe`;
  assert.deepEqual(list(dir), [asset, `${asset}.sig`, "SHA256SUMS.txt", "TRIAL.txt", "build", "notes.md", "release.json", "trial-latest.json"].sort());
  assert.match(fs.readFileSync(path.join(dir, "TRIAL.txt"), "utf8"), /never publish/i);
  assert.match(fs.readFileSync(path.join(dir, "TRIAL.txt"), "utf8"), /3 uncommitted changes/);
  const latest = JSON.parse(fs.readFileSync(path.join(dir, "trial-latest.json"), "utf8"));
  assert.match(latest.platforms["windows-x86_64"].url, new RegExp(`/${asset.replace(/\./g, "\\.")}$`));
  const record = JSON.parse(fs.readFileSync(path.join(dir, "release.json"), "utf8"));
  assert.equal(record.trial, true);
  assert.equal(record.uncommittedChanges, 3);
  assert.equal(record.publish, null);
  assert.ok(!fs.existsSync(folderOf(f)), "no folder a real release would use");
  assert.doesNotMatch(r.all, /gh release/, "no command that publishes it, not even commented out");
});

test("a trial is never signed with the real key: no key given, the real key file, or update-key.pub's key is refused before building", async t => {
  const f = fakeRepo(t);
  const k = trialKey(f);
  const b = fakeBuild(f);
  const none = await run(f, ["--trial", "--update-key", k.pubFile], { build: b.build });
  assert.equal(none.code, 2, none.all);
  assert.match(none.err, /throwaway key/);

  // The real key's file is known by its public half beside it (<file>.pub, as tauri signer generate writes it).
  const real = await run(f, ["--trial", "--update-key", k.pubFile], { build: b.build, env: { TAURI_SIGNING_PRIVATE_KEY_PATH: path.join(path.dirname(f.keyPath), ".", path.basename(f.keyPath)) } });
  assert.equal(real.code, 2, real.all);
  assert.match(real.err, /the real update key/);
  assert.match(real.err, /updater\.key\.pub/);
  assert.ok(!real.all.includes(path.dirname(f.keyPath)), "the refusal names the file, not the folder it is in");

  const samePub = await run(f, ["--trial", "--update-key", path.join(f.desktop, "update-key.pub")], { build: b.build, env: k.env });
  assert.equal(samePub.code, 2, samePub.all);
  assert.match(samePub.err, /update-key\.pub/);
  assert.equal(b.calls.length, 0, "nothing was built");
});

// The real key is told by its key (id and bytes), not by the text of its
// .pub: the same key with another comment, as plain lines, or with Windows
// line endings is still the real key. A key file with no .pub beside it
// cannot be told apart from the real one, so a trial does not take it.
test("a trial refuses a key file with no public half beside it, or whose public half is the real key written another way", async t => {
  const f = fakeRepo(t);
  const k = trialKey(f);
  const b = fakeBuild(f);
  const lines = Buffer.from(f.key.pub, "base64").toString("utf8");
  const otherComment = lines.replace(/^untrusted comment: .*/, "untrusted comment: the key on my laptop");
  const keyDir = tempDir(t, "jh-release-key-");
  const tries = [
    ["no .pub beside it", null, /no public half beside it|is not beside it/],
    ["another untrusted comment", Buffer.from(otherComment).toString("base64"), /the real update key/],
    ["minisign's lines, not base64", lines, /the real update key/],
    ["Windows line endings inside", Buffer.from(lines.replace(/\n/g, "\r\n")).toString("base64"), /the real update key/]
  ];
  for (const [what, pub, said] of tries) {
    const keyPath = path.join(keyDir, `${tries.findIndex(x => x[0] === what)}.key`);
    fs.writeFileSync(keyPath, "a stand-in: never read\n");
    if (pub !== null) fs.writeFileSync(`${keyPath}.pub`, pub);
    const r = await run(f, ["--trial", "--update-key", k.pubFile], { build: b.build, env: { TAURI_SIGNING_PRIVATE_KEY_PATH: keyPath } });
    assert.equal(r.code, 2, `${what}: ${r.all}`);
    assert.match(r.err, said, what);
  }
  // --update-key with the real key under another comment is the real key too.
  const realOther = path.join(f.repo, "real-other.pub");
  fs.writeFileSync(realOther, Buffer.from(otherComment).toString("base64"));
  const r = await run(f, ["--trial", "--update-key", realOther], { build: b.build, env: k.env });
  assert.equal(r.code, 2, r.all);
  assert.match(r.err, /update-key\.pub's key, the real one/);
  assert.equal(b.calls.length, 0, "nothing was built");
});

test("a trial whose signature checks out against update-key.pub (the real key, given as text) is removed", async t => {
  const f = fakeRepo(t);
  const k = trialKey(f);
  f.pubOverride = k.pub;
  const r = await run(f, ["--trial", "--update-key", k.pubFile], { env: { TAURI_SIGNING_PRIVATE_KEY: "dGV4dCBvZiBzb21lIGtleQ==" }, sign: fakeSign(f, { signKey: f.key }).sign });
  assert.equal(r.code, 1, r.all);
  assert.match(r.err, /real update key/);
  assert.ok(!fs.existsSync(folderOf(f, "-trial")), "nothing of it is left");
});

test("a trial with another repository and key builds apart from the real build and checks against that key", async t => {
  const f = fakeRepo(t, { github: "" });
  const k = trialKey(f);
  f.pubOverride = k.pub;
  f.buildGithub = "someone/job-hound-trial";
  const b = fakeBuild(f);
  const r = await run(f, ["--trial", "--github", "someone/job-hound-trial", "--update-key", k.pubFile], { build: b.build, env: k.env, sign: fakeSign(f, { signKey: k }).sign });
  assert.equal(r.code, 0, r.all);
  assert.deepEqual(b.calls[0].args, ["--github", "someone/job-hound-trial", "--update-key", k.pubFile]);
  assert.equal(b.calls[0].env.CARGO_TARGET_DIR, path.join(f.desktop, "src-tauri", ...RELEASE.trialTarget.split("/")));
  const latest = JSON.parse(fs.readFileSync(path.join(folderOf(f, "-trial"), "trial-latest.json"), "utf8"));
  assert.match(latest.platforms["windows-x86_64"].url, /^https:\/\/github\.com\/someone\/job-hound-trial\/releases\/download\//);
  assert.match(r.out, new RegExp(`signature checks out against trial\\.key\\.pub \\(key ${k.keyId}\\)`));

  // Signed with another throwaway key than the one the program carries: the check fails.
  const wrong = fakeSign(f, { signKey: throwawayKey() });
  assert.equal((await run(f, ["--trial", "--github", "someone/job-hound-trial", "--update-key", k.pubFile], { env: k.env, sign: wrong.sign })).code, 1);
});

// ---------- release.mjs's own checks ----------

for (const [what, build, sign, said] of [
  ["an installer changed after it was signed", () => ({}), () => ({ tamper: true }), /does not match the file/],
  ["an installer signed for another version", () => ({}), () => ({ signedAs: "0.0.9" }), /signed for 0\.0\.9/],
  ["an installer signed with another key", () => ({}), () => ({ signKey: throwawayKey() }), /signed with another key/],
  ["a build that made no installer for this version", () => ({ version: "0.0.9" }), () => ({}), /was not built/],
  ["a program and installer whose version resource says another version", () => ({ resourceVersion: "0.0.9" }), () => ({}), /version inside .*0\.0\.9\.0/],
  ["a program that is an update test build", f => ({ texts: [endpointOf(f), f.key.pub, "Job Hound Update Test"] }), () => ({}), /update test build/],
  ["a program that does not check the repository's latest.json", f => ({ texts: [f.key.pub] }), () => ({}), /does not check https:\/\/github\.com\/someone\/job-hound\/releases\/latest\/download\/latest\.json/],
  ["a program that does not carry the update key", f => ({ texts: [endpointOf(f)] }), () => ({}), /does not carry the public key/]
]) {
  test(`release.mjs's checks fail ${what}, and nothing is published`, async t => {
    const f = fakeRepo(t);
    const gh = fakeGh(tempDir(t));
    const r = await run(f, ["--publish"], { build: fakeBuild(f, build(f)).build, sign: fakeSign(f, sign(f)).sign, env: { PATH: gh.dir, ...gh.env } });
    assert.equal(r.code, 1, r.all);
    assert.match(r.all, said);
    assert.deepEqual(creates(gh), [], "gh did not publish");
    assert.doesNotMatch(r.out, /^gh release create /m);
  });
}

test("a build that fails stops the release", async t => {
  const f = fakeRepo(t);
  const r = await run(f, [], { build: fakeBuild(f, { exit: 1 }).build });
  assert.equal(r.code, 1);
  assert.match(r.err, /build failed/);
});

// ---------- --publish ----------

test("--publish runs the gh command in the release's folder, with a GitHub token but never the signing key", async t => {
  const f = fakeRepo(t);
  const gh = fakeGh(tempDir(t), { latest: "v0.0.1" });
  const r = await run(f, ["--publish", "--tag", `v${f.version}`], {
    env: { PATH: gh.dir, ...gh.env, GH_TOKEN: "ghp_for_gh_only", TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "" }
  });
  assert.equal(r.code, 0, r.all);
  const calls = creates(gh);
  assert.equal(calls.length, 1);
  const asset = `Job-Hound_${f.version}_x64-setup.exe`;
  assert.deepEqual(calls[0].args, ghArgs({ tag: `v${f.version}`, github: f.github, version: f.version, upload: [asset, `${asset}.sig`, "latest.json", "SHA256SUMS.txt"] }));
  assert.equal(fs.realpathSync(calls[0].cwd), fs.realpathSync(folderOf(f)));
  assert.equal(calls[0].env.GH_TOKEN, "ghp_for_gh_only");
  for (const c of gh.calls()) assert.deepEqual(Object.keys(c.env).filter(k => /^TAURI/i.test(k)), [], "gh gets no signing variable");
  assert.match(r.out, /published/i);
  assert.doesNotMatch(r.all, /ghp_for_gh_only/);
});

test("--publish first asks GitHub for the newest release, and publishes only a newer version", async t => {
  const f = fakeRepo(t);
  const view = ["release", "view", "--repo", f.github, "--json", "tagName"];

  const first = fakeGh(tempDir(t));
  const r1 = await run(f, ["--publish"], { env: { PATH: first.dir, ...first.env } });
  assert.equal(r1.code, 0, r1.all);
  assert.deepEqual(first.calls().map(c => c.args.slice(0, 2).join(" ")), ["release view", "release create"], "no release yet: this is the first");
  assert.deepEqual(first.calls()[0].args, view);

  for (const latest of [`v${f.version}`, "v999.0.0"]) {
    const gh = fakeGh(tempDir(t), { latest });
    const r = await run(f, ["--publish"], { env: { PATH: gh.dir, ...gh.env } });
    assert.equal(r.code, 1, r.all);
    assert.match(r.err, new RegExp(`${latest.replace(/\./g, "\\.")}.*not older than v${f.version.replace(/\./g, "\\.")}`));
    assert.deepEqual(creates(gh), [], `nothing published over ${latest}`);
  }

  const broken = fakeGh(tempDir(t), { viewError: "HTTP 401: Bad credentials" });
  const r3 = await run(f, ["--publish"], { env: { PATH: broken.dir, ...broken.env } });
  assert.equal(r3.code, 1);
  assert.match(r3.err, /Bad credentials/);
  assert.deepEqual(creates(broken), []);
});

test("--publish says so when gh fails, and the folder stays for another try", async t => {
  const f = fakeRepo(t);
  const gh = fakeGh(tempDir(t), { exit: 1 });
  const r = await run(f, ["--publish"], { env: { PATH: gh.dir, ...gh.env } });
  assert.equal(r.code, 1);
  assert.match(r.err, /gh .*failed/);
  assert.equal(creates(gh).length, 1);
  assert.ok(fs.existsSync(path.join(folderOf(f), "latest.json")));
});

// ---------- the command itself ----------

test("release.mjs from the command line refuses before building, and never prints the key", () => {
  // A tag for another version and a key file that is not there: it refuses whatever this repository's state.
  const env = { ...process.env, TAURI_SIGNING_PRIVATE_KEY: "", TAURI_SIGNING_PRIVATE_KEY_PATH: path.join(REPO, "apps", "desktop", "test", "no-such.key"), TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "pw-never-shown" };
  const r = spawnSync(process.execPath, [RELEASE_MJS, "--tag", "v0.0.0"], { env, encoding: "utf8" });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /--tag v0\.0\.0 is not v/);
  assert.match(r.stderr, /names no file/);
  assert.match(r.stderr, /nothing was built/i);
  assert.doesNotMatch(r.stdout + r.stderr, /pw-never-shown/);
  assert.equal(spawnSync(process.execPath, [RELEASE_MJS, "--bogus"], { encoding: "utf8" }).status, 2);
});
