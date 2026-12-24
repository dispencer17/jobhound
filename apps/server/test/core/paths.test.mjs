import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolvePaths, ensurePaths, checkOwner } from "../../src/core/paths.mjs";

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "jh-"));

describe("resolvePaths", () => {
  test("an explicit folder wins over everything and gives the whole layout", () => {
    const dir = tempDir();
    try {
      const p = resolvePaths(dir, { env: { JOB_HOUND_DATA_DIR: path.join(dir, "ignored") } });
      assert.equal(p.root, path.resolve(dir));
      assert.equal(p.db, path.join(p.root, "job-hound.db"));
      assert.equal(p.documents, path.join(p.root, "documents"));
      assert.equal(p.tasks, path.join(p.root, "tasks"));
      assert.equal(p.browserProfile, path.join(p.root, "browser-profile"));
      assert.equal(p.tmp, path.join(p.root, "tmp"));
      assert.deepEqual(Object.keys(p).sort(), ["browserProfile", "db", "documents", "root", "tasks", "tmp"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a relative folder is made absolute", () => {
    const p = resolvePaths("some-data");
    assert.ok(path.isAbsolute(p.root));
    assert.equal(p.root, path.resolve("some-data"));
  });

  test("JOB_HOUND_DATA_DIR is used when no folder is passed", () => {
    const p = resolvePaths(undefined, {
      env: { JOB_HOUND_DATA_DIR: "/srv/jh-data", XDG_DATA_HOME: "/x" }, platform: "linux", home: "/home/u"
    });
    assert.equal(p.root, "/srv/jh-data");
    assert.equal(p.db, "/srv/jh-data/job-hound.db");
  });

  test("a blank JOB_HOUND_DATA_DIR counts as not set", () => {
    const p = resolvePaths("", { env: { JOB_HOUND_DATA_DIR: "   " }, platform: "linux", home: "/home/u" });
    assert.equal(p.root, "/home/u/.local/share/job-hound");
  });

  test("Windows default is %APPDATA%\\JobHound", () => {
    const p = resolvePaths(undefined, {
      env: { APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, platform: "win32", home: "C:\\Users\\u"
    });
    assert.equal(p.root, "C:\\Users\\u\\AppData\\Roaming\\JobHound");
    assert.equal(p.db, "C:\\Users\\u\\AppData\\Roaming\\JobHound\\job-hound.db");
    assert.equal(p.browserProfile, "C:\\Users\\u\\AppData\\Roaming\\JobHound\\browser-profile");
  });

  test("Windows without APPDATA falls back to the home folder's AppData\\Roaming", () => {
    const p = resolvePaths(undefined, { env: {}, platform: "win32", home: "C:\\Users\\u" });
    assert.equal(p.root, "C:\\Users\\u\\AppData\\Roaming\\JobHound");
  });

  test("macOS default is ~/Library/Application Support/JobHound", () => {
    const p = resolvePaths(undefined, { env: {}, platform: "darwin", home: "/Users/u" });
    assert.equal(p.root, "/Users/u/Library/Application Support/JobHound");
  });

  test("Linux default honours XDG_DATA_HOME, else ~/.local/share", () => {
    const xdg = resolvePaths(undefined, { env: { XDG_DATA_HOME: "/data/xdg" }, platform: "linux", home: "/home/u" });
    assert.equal(xdg.root, "/data/xdg/job-hound");
    const plain = resolvePaths(undefined, { env: {}, platform: "linux", home: "/home/u" });
    assert.equal(plain.root, "/home/u/.local/share/job-hound");
  });

  test("a relative XDG_DATA_HOME is ignored, as the XDG spec requires", () => {
    const p = resolvePaths(undefined, { env: { XDG_DATA_HOME: "relative/dir" }, platform: "linux", home: "/home/u" });
    assert.equal(p.root, "/home/u/.local/share/job-hound");
  });

  test("with no arguments it reads the real environment at call time, not at import time", () => {
    const dir = tempDir();
    const before = process.env.JOB_HOUND_DATA_DIR;
    try {
      process.env.JOB_HOUND_DATA_DIR = dir;
      assert.equal(resolvePaths().root, path.resolve(dir));
    } finally {
      if (before === undefined) delete process.env.JOB_HOUND_DATA_DIR;
      else process.env.JOB_HOUND_DATA_DIR = before;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolving never touches the disk", () => {
    const dir = tempDir();
    try {
      const root = path.join(dir, "not-created");
      resolvePaths(root);
      assert.equal(fs.existsSync(root), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ensurePaths", () => {
  test("creates every folder, leaves the database file alone, and can run twice", () => {
    const dir = tempDir();
    try {
      const p = resolvePaths(path.join(dir, "deep", "data"));
      assert.equal(ensurePaths(p), p);
      for (const key of ["root", "documents", "tasks", "browserProfile", "tmp"]) {
        assert.ok(fs.statSync(p[key]).isDirectory(), `${key} should be a folder`);
      }
      assert.equal(fs.existsSync(p.db), false);
      fs.writeFileSync(path.join(p.documents, "keep.txt"), "x");
      ensurePaths(p);
      assert.equal(fs.readFileSync(path.join(p.documents, "keep.txt"), "utf8"), "x");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The data folder holds the database and the key file (local-key.json):
// whoever can read it can use this Job Hound as its owner. So off Windows it is
// made private to its owner, and one another account owns is refused. On
// Windows the user's own AppData already is private; a folder somewhere else
// gets a warning. The account and the system are injected, so every rule runs
// on any computer.
describe("ensurePaths: a private data folder", () => {
  const escape = s => s.replace(/[\\.^$*+?()[\]{}|]/g, "\\$&");

  test("macOS and Linux: a new data folder is made 0700", { skip: process.platform === "win32" && "Windows: modes do not apply" }, () => {
    const dir = tempDir();
    try {
      const p = resolvePaths(path.join(dir, "data"));
      ensurePaths(p);
      assert.equal(fs.statSync(p.root).mode & 0o777, 0o700);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test("macOS and Linux: one that others may read or enter is made private, with one line", () => {
    const dir = tempDir();
    try {
      const p = resolvePaths(path.join(dir, "data"));
      fs.mkdirSync(p.root, { mode: 0o755 });
      fs.chmodSync(p.root, 0o755);
      const logged = [];
      ensurePaths(p, { platform: "linux", uid: fs.statSync(p.root).uid, log: l => logged.push(l) });
      assert.deepEqual(logged, [`The data folder ${p.root} could be read by other accounts on this computer, so Job Hound made it private.`]);
      if (process.platform !== "win32") assert.equal(fs.statSync(p.root).mode & 0o777, 0o700);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test("macOS and Linux: a data folder another account owns stops the start, before anything is made in it", () => {
    const dir = tempDir();
    try {
      const p = resolvePaths(dir);
      const owner = fs.statSync(dir).uid;
      const sentence = new RegExp(`^Error: Job Hound's data folder ${escape(p.root)} belongs to another account\\. Use a folder of your own\\.$`);
      assert.throws(() => checkOwner(p.root, { platform: "linux", uid: owner + 1 }), sentence);
      assert.throws(() => ensurePaths(p, { platform: "darwin", uid: owner + 1 }), sentence);
      assert.deepEqual(fs.readdirSync(dir), [], "no subfolder was made");
      // Its owner, a folder that is not there yet, and Windows: no objection.
      checkOwner(p.root, { platform: "linux", uid: owner });
      checkOwner(path.join(dir, "not-yet"), { platform: "linux", uid: owner + 1 });
      checkOwner(p.root, { platform: "win32", uid: owner + 1 });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test("Windows: a data folder outside the user's folder gets a warning line; inside it, none", () => {
    const dir = tempDir();
    try {
      const p = resolvePaths(path.join(dir, "data"));
      const logged = [];
      ensurePaths(p, { platform: "win32", env: { USERPROFILE: "C:\\Users\\someone" }, log: l => logged.push(l) });
      assert.deepEqual(logged, [`The data folder ${p.root} is outside your user folder. Job Hound can't check who else may read a folder there; if other accounts can, they can read your data and use your Job Hound. Keep the data folder inside your user folder.`]);
      const quiet = [];
      ensurePaths(p, { platform: "win32", env: { USERPROFILE: dir.toUpperCase() }, log: l => quiet.push(l) });
      ensurePaths(p, { platform: "win32", env: {}, log: l => quiet.push(l) });
      assert.deepEqual(quiet, [], "inside the user's folder (names compared as Windows does, whatever the case), or no USERPROFILE to compare with");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
