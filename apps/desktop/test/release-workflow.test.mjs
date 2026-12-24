// The release workflow of the public repository (.github/workflows/release.yml
// there; kept in this repository with the export tool's overlay). It is read
// as text: what matters is what it runs on, what it may do, where the
// signing key goes, and that every action is pinned to a commit.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { REPO } from "./release-helpers.mjs";

// In the public tree the overlay sits at the top; in this repository it is the export tool's.
const FILE = [
  path.join(REPO, ".github", "workflows", "release.yml"),
  path.join(REPO, "tools", "export", "overlay", ".github", "workflows", "release.yml")
].find(f => fs.existsSync(f));

const text = FILE ? fs.readFileSync(FILE, "utf8") : "";
// The YAML without its comments, so a word in a comment is not taken for a setting.
const code = text.split("\n").map(l => l.replace(/(^|\s)#.*$/, "")).join("\n");
const skip = FILE ? false : "release.yml is not in this tree";

/** The jobs, by name: the text of each, from its name to the next job's. */
function jobs(yaml) {
  const body = yaml.slice(yaml.indexOf("\njobs:\n") + 7);
  const out = {};
  for (const part of body.split(/\n(?= {2}[A-Za-z0-9_-]+:\n)/)) {
    const m = part.match(/^ {2}([A-Za-z0-9_-]+):\n/);
    if (m) out[m[1]] = part;
  }
  return out;
}
const steps = job => job.split(/\n(?= {6}- )/).slice(1);

test("it runs only for a pushed tag v*, never for a pull request, and not in a fork", { skip }, () => {
  assert.match(code, /^on:\n {2}push:\n {4}tags:\n {6}- "v\*"\n(?! )/m);
  assert.doesNotMatch(code, /pull_request|workflow_run|issue_comment|schedule:/);
  for (const [name, job] of Object.entries(jobs(code))) assert.match(job, /if: github\.event\.repository\.fork == false/, name);
});

test("one release at a time, whatever the tag: an older tag never runs beside a newer one", { skip }, () => {
  assert.match(code, /^concurrency:\n {2}group: release\n {2}cancel-in-progress: false\n/m);
});

test("two jobs: build, with no secret and read-only, then publish, in the release environment, which may write", { skip }, () => {
  const j = jobs(code);
  assert.deepEqual(Object.keys(j), ["build", "publish"]);
  assert.match(code, /^permissions: \{\}$/m);
  const granted = job => [...job.matchAll(/^ {4}permissions:\n((?: {6}.+\n)+)/gm)].map(m => m[1].trim());
  assert.deepEqual(granted(j.build), ["contents: read"]);
  assert.deepEqual(granted(j.publish), ["contents: write"]);
  assert.doesNotMatch(j.build, /secrets\.|github\.token|environment:/, "the build never sees the key or a token");
  assert.match(j.publish, /^ {4}needs: build$/m);
  assert.match(j.publish, /^ {4}environment: release$/m, "the key is an environment secret, which only this job can read");
});

test("build: Windows, Node 24, Rust stable, npm ci with no install scripts, npm test, then release.mjs --build-only, handed on as an artifact", { skip }, () => {
  const { build } = jobs(code);
  assert.match(build, /runs-on: windows-latest/);
  assert.match(build, /node-version: "?24\.\d+\.\d+"?/);
  assert.match(build, /rustup toolchain install stable/);
  const order = ["npm ci --ignore-scripts", "npm test", "node apps/desktop/scripts/release.mjs --build-only --tag", "actions/upload-artifact@"].map(s => build.indexOf(s));
  assert.ok(order.every(i => i > 0), `each step is there: ${order}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order, "in this order");
  assert.match(build, /retention-days: 1/);
});

test("publish: a fresh checkout, npm ci with no install scripts, the build downloaded, then release.mjs --from-build --publish", { skip }, () => {
  const { publish } = jobs(code);
  assert.doesNotMatch(publish, /rustup|cargo|npm test|release\.mjs --build-only/, "nothing is built where the key is");
  const order = ["actions/checkout@", "npm ci --ignore-scripts", "actions/download-artifact@", "node apps/desktop/scripts/release.mjs --from-build --publish --tag"].map(s => publish.indexOf(s));
  assert.ok(order.every(i => i > 0), `each step is there: ${order}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order, "in this order");
});

test("every npm ci runs no install scripts", { skip }, () => {
  const all = [...code.matchAll(/npm ci[^\n]*/g)].map(m => m[0]);
  assert.ok(all.length >= 2);
  for (const c of all) assert.match(c, /--ignore-scripts/, c);
});

/** The text of every run: step, one line or a block. */
function runScripts(yaml) {
  const lines = yaml.split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s+)(?:- )?run:\s*(.*)$/);
    if (!m) continue;
    if (m[2] && !/^[|>][-+]?$/.test(m[2])) { out.push(m[2]); continue; }
    const body = [];
    while (i + 1 < lines.length && (!lines[i + 1].trim() || lines[i + 1].search(/\S/) > m[1].length)) body.push(lines[++i]);
    out.push(body.join("\n"));
  }
  return out;
}

test("the tag reaches the commands through the environment, never pasted into a script", { skip }, () => {
  assert.match(code, /TAG: \$\{\{ github\.ref_name \}\}/);
  const scripts = runScripts(code);
  assert.ok(scripts.length >= 5);
  for (const s of scripts) assert.doesNotMatch(s, /\$\{\{/, `no \${{ }} inside a run script: ${s}`);
});

test("the signing key and its password reach only the sign-and-publish step, and are never echoed", { skip }, () => {
  const uses = [...code.matchAll(/secrets\.([A-Z_]+)/g)].map(m => m[1]);
  assert.deepEqual(uses, ["TAURI_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD"]);
  const all = Object.values(jobs(code)).flatMap(steps);
  const withKey = all.filter(s => s.includes("secrets."));
  assert.equal(withKey.length, 1);
  assert.match(withKey[0], /release\.mjs --from-build --publish/);
  assert.doesNotMatch(code, /echo|Write-Host|Write-Output|set -x|ACTIONS_STEP_DEBUG/i);
  // The token gh needs goes to that step only, and the checkouts keep no credentials for the steps after them.
  assert.equal([...code.matchAll(/github\.token/g)].length, 1);
  assert.match(withKey[0], /github\.token/);
  assert.equal([...code.matchAll(/persist-credentials: false/g)].length, 2);
});

test("every action is pinned to a full commit SHA, with its version in a comment", { skip }, () => {
  const uses = [...text.matchAll(/uses: ([^\s@]+)@(\S+)(.*)$/gm)];
  assert.ok(uses.length >= 4);
  for (const [, action, ref, rest] of uses) {
    assert.match(ref, /^[0-9a-f]{40}$/, `${action} is pinned to a commit`);
    assert.match(rest, /# v\d+\.\d+\.\d+/, `${action} names its version`);
  }
});
