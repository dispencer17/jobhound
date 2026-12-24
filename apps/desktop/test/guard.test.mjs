// The "nothing that must not ship" guard, on made-up stages. The texts it
// looks for here are invented; the real ones are read from the machine when
// stage.mjs runs.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { fileContains, guardStage, localTexts, needlesOf, readNever } from "../scripts/lib/guard.mjs";
import { tempDir, writeTree } from "./helpers.mjs";

const CLEAN = {
  "node.exe": "MZ",
  "staged.json": "{}",
  "THIRD-PARTY-LICENSES.txt": "licences",
  "apps/server/package.json": { name: "@job-hound/server" },
  "apps/server/src/index.mjs": "export {};",
  "apps/web/index.html": "<title>Job Hound</title>",
  "node_modules/@job-hound/agent-runtime/package.json": { name: "@job-hound/agent-runtime" },
  "node_modules/@job-hound/agent-runtime/src/index.mjs": "",
  "node_modules/a/package.json": { name: "a" },
  "node_modules/a/index.js": "module.exports = 1;",
  "node_modules/b/package.json": { name: "b", main: "lib/index.js" },
  "node_modules/b/lib/index.js": `require("./mcp/test/helper");`,
  "node_modules/b/lib/mcp/test/helper.js": "",
  "node_modules/b/lib/mcp/test/deeper/test/x.js": ""
};

const problemsOf = (t, extra = {}, opts) => {
  const stage = writeTree(tempDir(t), { ...CLEAN, ...extra });
  return guardStage(stage, opts).map(p => `${p.path}: ${p.problem}`);
};

test("a clean stage passes, including a test folder its own package loads", t => {
  assert.deepEqual(problemsOf(t), []);
});

test("anything at the top or in apps/ but what a stage holds, secrets, .git, tests and .env files are caught", t => {
  const found = problemsOf(t, {
    "notes/plan.md": "",
    "extras/run.mjs": "",
    "secrets.txt": "",
    "apps/web-test/smoke.mjs": "",
    "apps/server/test/x.test.mjs": "",
    "apps/server/src/.env": "KEY=1",
    "apps/server/src/.env.local": "KEY=1",
    "apps/server/src/mine.local.json": "{}",
    "node_modules/a/secrets/key.txt": "",
    "node_modules/a/.git/HEAD": "",
    "node_modules/a/test/a.test.js": "",
    "node_modules/@job-hound/agent-runtime/test/x.test.mjs": "",
    "node_modules/@job-hound/agent-runtime/src/__tests__/y.mjs": ""
  });
  const expect = [
    /^notes: is not part of a stage/,
    /^extras: is not part of a stage/,
    /^secrets\.txt: is not part of a stage/,
    /^apps\/web-test: is not part of a stage/,
    /^apps\/server\/test: is a test folder/,
    /^apps\/server\/src\/\.env: is a settings file/,
    /^apps\/server\/src\/\.env\.local: is a settings file/,
    /^apps\/server\/src\/mine\.local\.json: is a settings file/,
    /^node_modules\/a\/secrets: is a secrets folder/,
    /^node_modules\/a\/\.git: is a \.git folder/,
    /^node_modules\/a\/test: is a test folder/,
    /^node_modules\/@job-hound\/agent-runtime\/test: is a test folder/,
    /^node_modules\/@job-hound\/agent-runtime\/src\/__tests__: is a test folder/
  ];
  for (const re of expect) assert.ok(found.some(f => re.test(f)), `expected ${re} in:\n${found.join("\n")}`);
  assert.equal(found.length, expect.length, found.join("\n"));
});

test("a package named test is a package; a test folder of a package nested in ours is judged as that package's", t => {
  const found = problemsOf(t, {
    "node_modules/test/package.json": { name: "test" },
    "node_modules/test/index.js": "",
    "node_modules/@job-hound/agent-runtime/node_modules/c/package.json": { name: "c", main: "index.js" },
    "node_modules/@job-hound/agent-runtime/node_modules/c/index.js": `require("./test/loaded");`,
    "node_modules/@job-hound/agent-runtime/node_modules/c/test/loaded.js": "",
    "node_modules/@job-hound/agent-runtime/node_modules/d/package.json": { name: "d" },
    "node_modules/@job-hound/agent-runtime/node_modules/d/tests/unused.js": ""
  });
  assert.deepEqual(found, ["node_modules/@job-hound/agent-runtime/node_modules/d/tests: is a test folder"]);
});

test("a file holding the repo's folder or the user's name is caught; a longer word is not the name", t => {
  const repo = "C:\\Example\\Code\\job-hound";
  const needles = needlesOf(localTexts({ repo, home: "C:\\Users\\qzuser", names: ["qzuser", "qzuser", ""] }));
  const found = problemsOf(t, {
    "apps/server/src/a.mjs": `const where = "C:/Example/Code/job-hound/apps";`,
    "apps/server/src/b.json": JSON.stringify({ at: "C:\\Example\\Code\\job-hound\\x" }),
    "apps/server/src/c.mjs": `import x from "file:///C:/Example/Code/job-hound/y.mjs";`,
    "apps/server/src/d.txt": "made by C:\\Users\\Qzuser\\Desktop",
    "apps/server/src/e.txt": "by qzuser.",
    "apps/web/f.txt": "qzusers and xqzuser and qzuser_2 are other words",
    "node_modules/a/g.js": "c:\\example\\code\\job-hound"
  }, { needles });
  assert.deepEqual(found.sort(), [
    "apps/server/src/a.mjs: contains this repo's folder",
    "apps/server/src/b.json: contains this repo's folder",
    "apps/server/src/c.mjs: contains this repo's folder",
    "apps/server/src/d.txt: contains the user's name",
    "apps/server/src/e.txt: contains the user's name",
    "node_modules/a/g.js: contains this repo's folder"
  ]);
});

test("localTexts writes the repo's folder in every form a program uses, and falls back to the home folder for a short name", () => {
  const texts = localTexts({ repo: "C:\\R\\job-hound", home: "C:\\Users\\ab", names: ["ab"] });
  const forms = texts.filter(x => x.label === "this repo's folder").map(x => x.text);
  assert.deepEqual(forms.sort(), ["C:/R/job-hound", "C:\\R\\job-hound", "C:\\\\R\\\\job-hound", "file:///C:/R/job-hound"].sort());
  assert.ok(!texts.some(x => x.text === "ab"), "a two-letter name is not looked for on its own");
  assert.ok(texts.some(x => x.label === "the user's home folder" && x.text === "C:\\Users\\ab"));
  const posix = localTexts({ repo: "/home/someone/job-hound", home: "/home/someone", names: ["someone"] });
  assert.ok(posix.some(x => x.text === "/home/someone/job-hound") && posix.some(x => x.text === "file:///home/someone/job-hound"));
  assert.ok(posix.some(x => x.text === "someone" && x.word === true));
});

test("fileContains finds a text that straddles two of the pieces it reads", t => {
  const dir = tempDir(t);
  const file = path.join(dir, "big.bin");
  const piece = 8 * 1024 * 1024;
  const buf = Buffer.alloc(piece + 64, 0x2e);
  Buffer.from("/qzuser/").copy(buf, piece - 4);
  fs.writeFileSync(file, buf);
  const needles = needlesOf([{ text: "qzuser", label: "the name", word: true }]);
  assert.deepEqual(fileContains(file, needles), ["the name"]);

  // A letter just before the piece boundary still counts as part of a longer word.
  const buf2 = Buffer.alloc(piece + 64, 0x2e);
  Buffer.from("xqzuser").copy(buf2, piece - 1 - 7);
  fs.writeFileSync(file, buf2);
  assert.deepEqual(fileContains(file, needles), []);
  assert.deepEqual(fileContains(file, []), []);
});

test("a project's own never-ship names are caught anywhere, in any case, and only when they are given", t => {
  const extra = {
    "apps/server/src/Diary/notes.txt": "",
    "node_modules/a/diary/x.txt": "",
    "apps/web/Login-Details.json": "{}",
    "apps/web/diary.txt": ""
  };
  assert.deepEqual(problemsOf(t, extra), []);
  const found = problemsOf(t, extra, { never: { folders: ["diary"], files: ["login-details.json"] } });
  assert.deepEqual(found.sort(), [
    "apps/server/src/Diary: is a Diary folder",
    "apps/web/Login-Details.json: is a file this project never ships",
    "node_modules/a/diary: is a diary folder"
  ]);
});

test("readNever: no file is no list; a list is read in lower case; a broken one stops the build", t => {
  const dir = tempDir(t);
  assert.deepEqual(readNever(path.join(dir, "none.json")), { folders: [], files: [] });
  const file = path.join(dir, "never.json");
  fs.writeFileSync(file, JSON.stringify({ about: "x", folders: ["Diary"], files: ["Login-Details.json"] }));
  assert.deepEqual(readNever(file), { folders: ["diary"], files: ["login-details.json"] });
  fs.writeFileSync(file, JSON.stringify({ folders: ["Diary"] }));
  assert.deepEqual(readNever(file), { folders: ["diary"], files: [] });
  for (const bad of ["not json", "[]", JSON.stringify({ folders: "diary" }), JSON.stringify({ files: ["a/b.json"] }), JSON.stringify({ folders: [""] })]) {
    fs.writeFileSync(file, bad);
    assert.throws(() => readNever(file), /never\.json/);
  }
});

// A misspelt key ("folder", "Files") would otherwise read as no list at all,
// and the build would ship what the list was written to keep out.
test("readNever: a key other than about, folders and files stops the build", t => {
  const file = path.join(tempDir(t), "never.json");
  for (const bad of [{ folder: ["diary"] }, { Files: ["login-details.json"] }, { about: "x", folders: [], files: [], extra: [] }]) {
    fs.writeFileSync(file, JSON.stringify(bad));
    assert.throws(() => readNever(file), e => /never\.json/.test(e.message) && new RegExp(`"${Object.keys(bad).at(-1)}"`).test(e.message), JSON.stringify(bad));
  }
});
