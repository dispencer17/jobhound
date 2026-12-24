// scripts/version.mjs and scripts/lib/versions.mjs: one version for the whole
// app, set in one step. The installer and the shell compare it to decide
// whether an update is newer, the server's health answer reports it, and the
// web page shows it; if two of them disagree, an update is offered forever
// or never, or the page shows the wrong number. The places are copied into a
// temporary folder for every test that writes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { compareVersions, jsonStringSpan, PLACES, readVersions, setVersion, VERSION } from "../scripts/lib/versions.mjs";
import { tempDir } from "./helpers.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const VERSION_MJS = path.join(REPO, "apps", "desktop", "scripts", "version.mjs");
const FILES = [...new Set(PLACES.map(p => p.file))];

const read = (dir, rel) => fs.readFileSync(path.join(dir, ...rel.split("/")), "utf8");
const write = (dir, rel, text) => fs.writeFileSync(path.join(dir, ...rel.split("/")), text);
const run = args => spawnSync(process.execPath, [VERSION_MJS, ...args], { encoding: "utf8" });

/** The files the version lives in, copied from this repository into a temporary one. */
function copyRepo(t) {
  const dir = tempDir(t, "jh-version-");
  for (const rel of FILES) {
    fs.mkdirSync(path.dirname(path.join(dir, ...rel.split("/"))), { recursive: true });
    fs.copyFileSync(path.join(REPO, ...rel.split("/")), path.join(dir, ...rel.split("/")));
  }
  return dir;
}

/** The lines of `after` that differ from `before` (the files keep their line count). */
function changedLines(before, after) {
  const a = before.split("\n");
  const b = after.split("\n");
  assert.equal(b.length, a.length, "the number of lines stayed the same");
  return a.map((line, i) => [line, b[i]]).filter(([x, y]) => x !== y);
}

test("every place the version lives agrees in this repository", () => {
  const found = readVersions(REPO);
  assert.deepEqual(found.filter(p => p.problem).map(p => `${p.file}: ${p.problem}`), []);
  const versions = new Set(found.map(p => p.version));
  assert.equal(versions.size, 1, `the places disagree:\n${found.map(p => `  ${p.version}  ${p.file} (${p.where})`).join("\n")}`);
  assert.match([...versions][0], VERSION);
});

test("the places cover the installer, the shell's crate and its lock, the server, the desktop package, the lock file and the web page", () => {
  assert.deepEqual(FILES, [
    "apps/desktop/src-tauri/tauri.conf.json",
    "apps/desktop/src-tauri/Cargo.toml",
    "apps/desktop/src-tauri/Cargo.lock",
    "apps/server/package.json",
    "apps/desktop/package.json",
    "package-lock.json",
    "apps/web/js/version.js",
    "apps/web/index.html"
  ]);
  // The lock file's workspace entries, not its root (the workspace's own version) or the libraries'.
  assert.deepEqual(PLACES.filter(p => p.file === "package-lock.json").map(p => p.json), [
    ["packages", "apps/server", "version"],
    ["packages", "apps/desktop", "version"]
  ]);
});

test("version.mjs sets a higher version in every place and changes nothing else", t => {
  const dir = copyRepo(t);
  const old = readVersions(dir)[0].version;
  const before = Object.fromEntries(FILES.map(f => [f, read(dir, f)]));

  const r = run(["9.8.7", "--repo", dir]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, new RegExp(`${old.replace(/\./g, "\\.")} → 9\\.8\\.7`));
  for (const p of readVersions(dir)) assert.equal(p.version, "9.8.7", `${p.file} (${p.where})`);

  for (const f of FILES) {
    const places = PLACES.filter(p => p.file === f).length;
    const changed = changedLines(before[f], read(dir, f));
    assert.equal(changed.length, places, `${f}: one line per place changed, no more`);
    for (const [was, now] of changed) assert.equal(now.replace("9.8.7", old), was, `${f}: only the version changed`);
  }
  // Another crate at the same version in Cargo.lock, the workspace root and the libraries in package-lock.json are left alone.
  const lock = JSON.parse(read(dir, "package-lock.json"));
  assert.equal(lock.version, JSON.parse(before["package-lock.json"]).version);
  assert.equal(lock.packages["packages/agent-runtime"].version, JSON.parse(before["package-lock.json"]).packages["packages/agent-runtime"].version);
});

test("version.mjs refuses a version that is not higher than the current one unless --force is given", t => {
  const dir = copyRepo(t);
  assert.equal(run(["3.0.0", "--repo", dir]).status, 0);

  for (const v of ["3.0.0", "2.9.9", "0.0.1"]) {
    const r = run([v, "--repo", dir]);
    assert.equal(r.status, 2, v);
    assert.match(r.stderr, /not higher than 3\.0\.0/, v);
    assert.match(r.stderr, /--force/);
  }
  for (const p of readVersions(dir)) assert.equal(p.version, "3.0.0", "nothing was written");

  const forced = run(["2.9.9", "--force", "--repo", dir]);
  assert.equal(forced.status, 0, forced.stderr);
  for (const p of readVersions(dir)) assert.equal(p.version, "2.9.9");
});

test("version.mjs takes plain x.y.z only: NSIS and Windows' version resources hold nothing else", t => {
  const dir = copyRepo(t);
  for (const v of ["1.2", "v1.2.3", "1.2.3-beta.1", "1.2.3+build", "01.2.3", "1.2.3.4", "1.70000.0", " 1.2.3", "1..3"]) {
    const r = run([v, "--repo", dir]);
    assert.equal(r.status, 2, v);
    assert.match(r.stderr, /x\.y\.z/, v);
  }
  assert.equal(run(["--repo", dir, "--nope"]).status, 2);
  assert.equal(run(["1.2.3", "4.5.6", "--repo", dir]).status, 2);
});

test("version.mjs alone lists every place, and fails when they disagree; setting a version brings them together", t => {
  const dir = copyRepo(t);
  const shown = run(["--repo", dir]);
  assert.equal(shown.status, 0, shown.stderr);
  for (const f of FILES) assert.ok(shown.stdout.includes(f), f);

  write(dir, "apps/desktop/src-tauri/Cargo.toml", read(dir, "apps/desktop/src-tauri/Cargo.toml").replace(/^version = "[^"]*"/m, 'version = "5.5.5"'));
  const split = run(["--repo", dir]);
  assert.equal(split.status, 1);
  assert.match(split.stdout + split.stderr, /disagree/);
  assert.match(split.stdout, /5\.5\.5\s+apps\/desktop\/src-tauri\/Cargo\.toml/);

  // The highest version found is the current one.
  assert.equal(run(["5.5.5", "--repo", dir]).status, 2);
  const fixed = run(["5.6.0", "--repo", dir]);
  assert.equal(fixed.status, 0, fixed.stderr);
  assert.deepEqual([...new Set(readVersions(dir).map(p => p.version))], ["5.6.0"]);
  assert.equal(run(["--repo", dir]).status, 0);
});

test("a place that cannot be found stops version.mjs before it writes anything", t => {
  const dir = copyRepo(t);
  const conf = read(dir, "apps/desktop/src-tauri/tauri.conf.json");
  write(dir, "apps/web/index.html", read(dir, "apps/web/index.html").replace('id="verline"', 'id="headline"'));
  const r = run(["9.9.9", "--repo", dir]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /apps\/web\/index\.html/);
  assert.equal(read(dir, "apps/desktop/src-tauri/tauri.conf.json"), conf, "no file was written");
  assert.throws(() => setVersion(dir, "9.9.9"), /index\.html/);
});

test("compareVersions orders x.y.z by number, not by text", () => {
  assert.equal(compareVersions("0.10.0", "0.9.9"), 1);
  assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
  assert.equal(compareVersions("1.2.3", "1.10.0"), -1);
  assert.equal(compareVersions("2.0.0", "10.0.0"), -1);
});

test("jsonStringSpan finds a string by its keys, so a JSON file keeps its own layout", () => {
  const text = '{\n  "a": [1, 2, {"version": "no"}],\n  "packages": {\n    "x\\"y": {"version": "1.0.0"},\n    "apps/server": { "name": "s", "deps": {"version": "^2"}, "version": "0.1.0" }\n  },\n  "version": "7.7.7"\n}\n';
  const at = (keys) => { const s = jsonStringSpan(text, keys); return s && text.slice(s.start, s.end); };
  assert.equal(at(["version"]), "7.7.7");
  assert.equal(at(["packages", "apps/server", "version"]), "0.1.0");
  assert.equal(at(["packages", "x\"y", "version"]), "1.0.0");
  assert.equal(at(["packages", "nope", "version"]), null);
  assert.equal(at(["a", "version"]), null);
});
