// The smaller parts of staging: the Node version rule, the folder sync that
// makes staging repeatable, the command line, and the --check helpers that
// need no running server.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { cleanEnv, nodeModulesAbove, precacheList } from "../scripts/lib/check.mjs";
import { satisfies } from "../scripts/lib/engines.mjs";
import { findNodeLicence } from "../scripts/lib/licences.mjs";
import { syncFolder } from "../scripts/lib/sync.mjs";
import { parseArgs, stage } from "../scripts/stage.mjs";
import { filesUnder, tempDir, writeTree } from "./helpers.mjs";

test("satisfies reads the engines ranges npm writes", () => {
  const yes = [
    ["24.14.0", ">=22.5.0"], ["v22.5.0", ">=22.5.0"], ["24.1.0", "^24"], ["24.9.9", "^24.1.0"], ["22.5.3", "~22.5"],
    ["22.1.0", ">=18 <23"], ["22.0.0", "20 || 22"], ["22.11.0", "22.x"], ["1.2.3", "*"], ["1.2.3", ""], ["20.0.0", "18.0.0 - 22.9.0"],
    ["0.2.5", "^0.2.3"], ["24.0.0", ">= 22"], ["23.0.0", ">22"]
  ];
  const no = [
    ["22.4.0", ">=22.5.0"], ["20.11.0", ">=22.5.0"], ["25.0.0", "^24"], ["22.6.0", "~22.5"], ["23.0.0", ">=18 <23"],
    ["21.0.0", "20 || 22"], ["22.9.1", "18.0.0 - 22.9.0"], ["0.3.0", "^0.2.3"], ["22.99.0", ">22"], ["22.0.0", "<22"]
  ];
  for (const [v, r] of yes) assert.equal(satisfies(v, r), true, `${v} in ${r}`);
  for (const [v, r] of no) assert.equal(satisfies(v, r), false, `${v} not in ${r}`);
  assert.throws(() => satisfies("not a version", ">=1"), /is not a version/);
});

test("syncFolder copies, then leaves alone what is current, and removes what is stale", t => {
  const root = tempDir(t);
  const src = writeTree(path.join(root, "src"), { "a.js": "a", "lib/b.js": "b", "lib/c.json": "{}" });
  const out = path.join(root, "out");
  const plan = () => new Map([
    ["a.js", { src: path.join(src, "a.js") }],
    ["lib/b.js", { src: path.join(src, "lib/b.js") }],
    ["deep/er/c.json", { src: path.join(src, "lib/c.json") }],
    ["made.json", { content: '{"x":1}\n' }]
  ]);

  assert.deepEqual(syncFolder(out, plan()), { copied: 3, written: 1, unchanged: 0, removed: 0 });
  const first = filesUnder(out);
  assert.deepEqual(first, ["a.js", "deep/er/c.json", "lib/b.js", "made.json"]);

  assert.deepEqual(syncFolder(out, plan()), { copied: 0, written: 0, unchanged: 4, removed: 0 }, "a second run changes nothing");
  assert.deepEqual(filesUnder(out), first);

  // A changed source is copied again; a stray file and a stray folder go; a dropped entry goes with its empty folders.
  fs.writeFileSync(path.join(src, "a.js"), "a, longer now");
  writeTree(out, { "stray.txt": "x", "old/folder/y.js": "y" });
  const smaller = plan();
  smaller.delete("deep/er/c.json");
  smaller.set("made.json", { content: '{"x":2}\n' });
  const counts = syncFolder(out, smaller);
  assert.equal(counts.copied, 1);
  assert.equal(counts.written, 1);
  assert.equal(counts.removed, 3, "stray.txt, old/ and deep/");
  assert.deepEqual(filesUnder(out), ["a.js", "lib/b.js", "made.json"]);
  assert.equal(fs.readFileSync(path.join(out, "a.js"), "utf8"), "a, longer now");
  assert.equal(fs.readFileSync(path.join(out, "made.json"), "utf8"), '{"x":2}\n');
});

test("syncFolder replaces a folder where a file is planned", t => {
  const root = tempDir(t);
  const src = writeTree(path.join(root, "src"), { "f.txt": "f" });
  const out = writeTree(path.join(root, "out"), { "f.txt/inner.txt": "was a folder" });
  syncFolder(out, new Map([["f.txt", { src: path.join(src, "f.txt") }]]));
  assert.equal(fs.readFileSync(path.join(out, "f.txt"), "utf8"), "f");
});

test("stage.mjs's command line: known flags, --out with a folder, and a sentence for anything else", () => {
  const o = parseArgs(["--with-claude", "--check", "--quiet", "--out", "x"]);
  assert.equal(o.withClaude, true);
  assert.equal(o.check, true);
  assert.equal(o.quiet, true);
  assert.equal(o.out, path.resolve("x"));
  assert.equal(parseArgs(["--out=y"]).out, path.resolve("y"));
  assert.equal(parseArgs([]).withClaude, false, "the Claude program is left out unless asked for");
  assert.throws(() => parseArgs(["--out"]), /--out needs a folder/);
  assert.throws(() => parseArgs(["--out", "--check"]), /--out needs a folder/);
  assert.throws(() => parseArgs(["--omit-claude-binary"]), /is not an option of stage\.mjs/);
});

test("staging refuses, with a sentence and before touching anything, when Node does not fit the server's engines", t => {
  const out = path.join(tempDir(t), "never-made");
  assert.throws(() => stage({ out, nodeVersion: "20.0.0", log: () => {}, warn: () => {} }), err =>
    /^The server needs Node .+ \(the "engines" field of apps\/server\/package\.json\), but this is Node 20\.0\.0 \(major version 20\)/.test(err.message));
  assert.equal(fs.existsSync(out), false);
});

test("staging refuses to empty a folder it did not make, or one inside the repo", t => {
  const full = writeTree(tempDir(t), { "keep-me.txt": "mine" });
  assert.throws(() => stage({ out: full, log: () => {}, warn: () => {} }), /is not empty and was not made by this script/);
  assert.equal(fs.readFileSync(path.join(full, "keep-me.txt"), "utf8"), "mine");
  const inRepo = fileURLToPath(new URL("../not-a-stage", import.meta.url));
  assert.throws(() => stage({ out: inRepo, log: () => {}, warn: () => {} }), /Inside the repo the stage goes only to apps\/desktop\/staged/);
  assert.equal(fs.existsSync(inRepo), false);
});

test("staging refuses, before touching anything, when Node's licence text is nowhere to be found", t => {
  if (findNodeLicence(process.execPath, { licenceDir: tempDir(t) })) return t.skip("this machine keeps Node's licence beside the binary");
  const out = path.join(tempDir(t), "never-made");
  assert.throws(() => stage({ out, licenceDir: tempDir(t), log: () => {}, warn: () => {} }), err =>
    /Node's licence text for v[\d.]+ is not beside this Node and not in apps\/desktop\/licences/.test(err.message) &&
    /raw\.githubusercontent\.com\/nodejs\/node\/v[\d.]+\/LICENSE/.test(err.message));
  assert.equal(fs.existsSync(out), false);
});

test("staging refuses, before touching anything, a not-permissive package licence-approvals.json does not list", t => {
  const root = tempDir(t);
  const approvalsFile = path.join(writeTree(root, { "approvals.json": { packages: [] } }), "approvals.json");
  const out = path.join(root, "never-made");
  assert.throws(() => stage({ out, approvalsFile, log: () => {}, warn: () => {} }), err =>
    /not on the permissive list and not approved in licence-approvals\.json/.test(err.message) &&
    /@anthropic-ai\/claude-agent-sdk \S+ \(SEE LICENSE IN README\.md\): not in licence-approvals\.json/.test(err.message));
  assert.equal(fs.existsSync(out), false);
});

// The never-ship list is read before anything is copied: a broken one must
// stop staging with a sentence, not a stack trace after the copy is made.
test("staging refuses, with one line and before touching anything, a never-ship list it cannot read", t => {
  const root = tempDir(t);
  for (const [bad, said] of [["not json", /is not JSON/], [JSON.stringify({ folder: ["diary"] }), /"folder" is not a key it takes/]]) {
    const neverFile = path.join(root, "never.json");
    fs.writeFileSync(neverFile, bad);
    const out = path.join(root, "never-made");
    assert.throws(() => stage({ out, neverFile, log: () => {}, warn: () => {} }), err =>
      err.constructor.name === "Refusal" && !err.message.includes("\n") && /never\.json/.test(err.message) && said.test(err.message), bad);
    assert.equal(fs.existsSync(out), false);
  }
});

test("precacheList reads the service worker's SHELL list", () => {
  const sw = `const VERSION = "1";\nconst SHELL = [\n  "./", "index.html",\n  'js/app.js', "icons/i.png"\n];\nconst LIVE = ["/api"];`;
  assert.deepEqual(precacheList(sw), ["./", "index.html", "js/app.js", "icons/i.png"]);
  assert.throws(() => precacheList("const X = [];"), /no SHELL list/);
});

test("cleanEnv drops what could reach outside the copy, and the repo's folders on PATH", t => {
  const repo = tempDir(t);
  const outside = path.resolve(repo, "..", "elsewhere-bin");
  const env = cleanEnv({
    Path: [path.join(repo, "node_modules", ".bin"), outside, path.join(repo, "apps", "desktop", "node_modules", ".bin")].join(path.delimiter),
    NODE_PATH: "x", NODE_OPTIONS: "--import y", JOB_HOUND_DATA_DIR: "z", JOB_HOUND_WEB_ROOT: "w", npm_config_prefix: "p", INIT_CWD: "c",
    KEEP_ME: "1"
  }, repo);
  assert.deepEqual(Object.keys(env).sort(), ["KEEP_ME", "Path"]);
  assert.equal(env.Path, outside);
});

test("nodeModulesAbove finds a node_modules folder in any folder above", t => {
  const root = writeTree(tempDir(t), { "a/node_modules/x/package.json": "{}", "a/b/c/file.txt": "" });
  assert.deepEqual(nodeModulesAbove(path.join(root, "a", "b", "c")).filter(d => d.startsWith(root)), [path.join(root, "a")]);
});
