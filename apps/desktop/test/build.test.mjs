// scripts/build.mjs: the release build keeps this machine's folders out of
// the program. Rust writes the source path of every crate that can panic into
// the program, and crates come from the Cargo folder under the user's home,
// so without a remap the program carries the user's name.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildEnvs, isUpdateTestBuild, parseOptions, readUpdateKey, readUpdateSource, releaseUpdateConfig, remapRustFlags, scanBuilt,
  tauriArgs, testStagePlan, testUpdateConfig, UPDATE_TEST
} from "../scripts/build.mjs";
import { tempDir, writeTree } from "./helpers.mjs";

const SEP = "\x1f";
const DESKTOP = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
// A public key in the shape `tauri signer generate` writes (base64 of minisign's two lines); made up.
const KEY = Buffer.from("untrusted comment: minisign public key: 0123456789ABCDEF\nRWTvzauJZ0VFAQEjRWeJq83vASNFZ4mrze8BI0VniavN7wEjRWeJq83v\n").toString("base64");

test("the Cargo folder, rustup's folder and the repo are remapped, and the user's own flags are kept", () => {
  const home = path.join(path.sep, "home", "someone");
  const repo = path.join(home, "code", "job-hound");
  const flags = remapRustFlags({ env: {}, home, repo }).split(SEP);
  assert.deepEqual(flags, [
    `--remap-path-prefix=${path.join(home, ".cargo")}=/cargo`,
    `--remap-path-prefix=${path.join(home, ".rustup")}=/rustup`,
    `--remap-path-prefix=${repo}=/job-hound`
  ]);

  const custom = remapRustFlags({ env: { CARGO_HOME: path.join(path.sep, "tools", "cargo"), RUSTUP_HOME: path.join(path.sep, "tools", "rustup") }, home, repo }).split(SEP);
  assert.equal(custom[0], `--remap-path-prefix=${path.join(path.sep, "tools", "cargo")}=/cargo`);
  assert.equal(custom[1], `--remap-path-prefix=${path.join(path.sep, "tools", "rustup")}=/rustup`);

  assert.deepEqual(remapRustFlags({ env: { RUSTFLAGS: "  -C  target-cpu=native " }, home, repo }).split(SEP).slice(0, 3),
    ["-C", "target-cpu=native", `--remap-path-prefix=${path.join(home, ".cargo")}=/cargo`], "RUSTFLAGS are split on spaces and kept first");
  assert.deepEqual(remapRustFlags({ env: { CARGO_ENCODED_RUSTFLAGS: `-C${SEP}opt-level=3`, RUSTFLAGS: "ignored" }, home, repo }).split(SEP).slice(0, 2),
    ["-C", "opt-level=3"], "CARGO_ENCODED_RUSTFLAGS wins over RUSTFLAGS, as in Cargo");

  const twice = remapRustFlags({ env: { CARGO_ENCODED_RUSTFLAGS: remapRustFlags({ env: {}, home, repo }) }, home, repo });
  assert.equal(twice.split(SEP).length, 3, "running it again adds nothing");
});

test("a folder with a space stays one flag, which is why the flags go in CARGO_ENCODED_RUSTFLAGS", () => {
  const home = path.join(path.sep, "Users", "Some One");
  const flags = remapRustFlags({ env: {}, home, repo: path.join(home, "repo") }).split(SEP);
  assert.equal(flags.length, 3);
  assert.ok(flags[0].includes("Some One"));
});

test("build.mjs passes its arguments on to tauri build", () => {
  assert.deepEqual(tauriArgs([]), ["build"]);
  assert.deepEqual(tauriArgs(["--no-bundle"]), ["build", "--no-bundle"]);
  assert.throws(() => tauriArgs(["--debug"]), /builds the release program only/);
});

test("scanBuilt names each built file that holds this machine's folders or the user's name", t => {
  const dir = writeTree(tempDir(t), {
    "clean.exe": Buffer.concat([Buffer.from("MZ\0\0/cargo/registry/src/index.crates.io/tauri-2.13.0/src/app.rs\0"), Buffer.alloc(64)]),
    "dirty.exe": Buffer.from("MZ\0\0C:\\Users\\jdoe\\.cargo\\registry\\src\\x.rs\0")
  });
  const hits = scanBuilt([path.join(dir, "clean.exe"), path.join(dir, "dirty.exe"), path.join(dir, "missing.exe")], {
    repo: "C:\\code\\job-hound", home: "C:\\Users\\jdoe", names: ["jdoe"]
  });
  assert.deepEqual(hits, [
    { file: path.join(dir, "dirty.exe"), problem: "contains the user's name" },
    { file: path.join(dir, "missing.exe"), problem: "was not built" }
  ]);
  assert.ok(fs.existsSync(path.join(dir, "clean.exe")));
});

// ---------- updates: what build.mjs puts into the build ----------

test("update-source.json: empty means no updates, owner/name means that repository", () => {
  assert.equal(readUpdateSource(JSON.stringify({ about: "where updates come from", github: "" })), "");
  assert.equal(readUpdateSource(JSON.stringify({ github: "someone/job-hound-releases" })), "someone/job-hound-releases");
  assert.equal(readUpdateSource(JSON.stringify({ github: "  Some-One/job.hound_2  " })), "Some-One/job.hound_2");
  assert.equal(readUpdateSource("\ufeff" + JSON.stringify({ github: "" })), "", "a byte order mark is tolerated");
});

test("a malformed update-source.json stops the build with the file's name", () => {
  for (const bad of [
    "not json", "[]", "null", "{}", JSON.stringify({ github: 5 }), JSON.stringify({ github: null }),
    JSON.stringify({ github: "https://github.com/someone/job-hound" }), JSON.stringify({ github: "someone" }),
    JSON.stringify({ github: "some/one/job-hound" }), JSON.stringify({ github: "-someone/job-hound" }),
    JSON.stringify({ github: "someone/.." }), JSON.stringify({ github: "someone/job hound" })
  ]) {
    assert.throws(() => readUpdateSource(bad), /update-source\.json/, bad);
  }
});

test("update-key.pub must be a minisign public key as tauri signer writes it", () => {
  assert.equal(readUpdateKey(`${KEY}\n`), KEY);
  for (const bad of ["", "hello", Buffer.from("hello world").toString("base64"), Buffer.from("untrusted comment: x\nnot a key\n").toString("base64")]) {
    assert.throws(() => readUpdateKey(bad), /update-key\.pub/, bad);
  }
});

test("the files in the repo parse: no repository yet, and a key", () => {
  assert.equal(typeof readUpdateSource(fs.readFileSync(path.join(DESKTOP, "update-source.json"), "utf8")), "string");
  assert.ok(readUpdateKey(fs.readFileSync(path.join(DESKTOP, "update-key.pub"), "utf8")).length > 40);
});

test("with no repository the build gets nothing: no address, no key", () => {
  assert.equal(releaseUpdateConfig({ github: "", pubkey: KEY }), null);
});

test("with a repository the build gets its latest.json address, the key and passive installs, and signs nothing", () => {
  assert.deepEqual(releaseUpdateConfig({ github: "someone/job-hound-releases", pubkey: KEY }), {
    // The installer is signed after the build, in a process of its own (lib/sign.mjs): tauri build
    // never signs, even if a signing variable were set.
    bundle: { createUpdaterArtifacts: false },
    plugins: {
      updater: {
        pubkey: KEY,
        endpoints: ["https://github.com/someone/job-hound-releases/releases/latest/download/latest.json"],
        requireSignedVersion: true,
        windows: { installMode: "passive" }
      }
    }
  });
});

test("no signing variable reaches the build: not stage.mjs, not tauri, cargo or any build script they start", () => {
  const env = {
    PATH: "p", CARGO_ENCODED_RUSTFLAGS: "flags",
    TAURI_SIGNING_PRIVATE_KEY: "real", TAURI_SIGNING_PRIVATE_KEY_PATH: "real.key", TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "real-pw",
    // Windows keeps a variable's name as it was set; it is the same variable whatever its case.
    tauri_signing_private_key: "lower", Tauri_Signing_Anything_New: "x"
  };
  const before = JSON.stringify(env);
  for (const test of [null, { targetDir: path.join("src-tauri", "target", "update-test") }]) {
    const { stage, tauri } = buildEnvs(env, { test });
    for (const e of [stage, tauri]) {
      assert.deepEqual(Object.keys(e).filter(k => /^tauri_signing_/i.test(k)), [], JSON.stringify(e));
      assert.equal(e.PATH, "p");
      assert.equal(e.CARGO_ENCODED_RUSTFLAGS, "flags");
    }
    assert.equal(tauri.CARGO_TARGET_DIR, test ? test.targetDir : undefined, "a test build builds apart from the real one");
  }
  assert.equal(JSON.stringify(env), before, "this process's environment is not changed");
});

test("a test build's stage says its version, and carries a file only that version has", () => {
  const files = [{ rel: "apps/server/package.json" }, { rel: "apps/server/src/app.mjs" }, { rel: "node_modules/express/index.js" }];
  const plan = testStagePlan({ from: path.join("x", "staged"), files, pkgText: JSON.stringify({ name: "@job-hound/server", version: "0.2.0" }), version: "0.9.1" });
  assert.equal(JSON.parse(plan.get("apps/server/package.json").content).version, "0.9.1");
  assert.equal(plan.get("apps/server/src/app.mjs").src, path.join("x", "staged", "apps", "server", "src", "app.mjs"));
  // scripts/verify-update.mjs looks for it after an update: an update that copies over the old
  // server folder, rather than replacing it, would leave 0.9.1's file in 0.9.2's install.
  assert.match(plan.get(UPDATE_TEST.onlyIn("0.9.1")).content, /0\.9\.1/);
  assert.equal(UPDATE_TEST.onlyIn("0.9.1"), "update-test-only-in-0.9.1.txt");
  assert.equal(plan.size, files.length + 1);
});

test("an update test build is another product, checks a local address over plain http, and ships its own stage", () => {
  const conf = testUpdateConfig({ version: "0.9.2", port: 18999, pubkey: KEY, stage: "target/update-test/stage" });
  assert.equal(conf.identifier, "com.jobhound.desktop.updatetest");
  assert.equal(conf.identifier, UPDATE_TEST.identifier);
  assert.equal(conf.productName, "Job Hound Update Test");
  assert.equal(conf.productName, UPDATE_TEST.mark);
  assert.equal(conf.version, "0.9.2");
  assert.deepEqual(conf.plugins.updater.endpoints, ["http://127.0.0.1:18999/latest.json"]);
  assert.equal(conf.plugins.updater.dangerousInsecureTransportProtocol, true);
  assert.equal(conf.plugins.updater.requireSignedVersion, true);
  assert.equal(conf.plugins.updater.pubkey, KEY);
  assert.equal(conf.bundle.createUpdaterArtifacts, false, "signed after the build, with the throwaway key, by lib/sign.mjs");
  // JSON merge: null takes the real stage out, the test stage goes in its place.
  assert.deepEqual(conf.bundle.resources, { "../staged/": null, "target/update-test/stage/": "server/" });
  for (const version of ["0.9", "1.0.0-beta.1", "v1.0.0", "", "1.0.0.0"]) {
    assert.throws(() => testUpdateConfig({ version, port: 18999, pubkey: KEY, stage: "s" }), /version/, version);
  }
  for (const port of [0, 65536, "x", 8787.5]) {
    assert.throws(() => testUpdateConfig({ version: "0.9.2", port, pubkey: KEY, stage: "s" }), /port/, String(port));
  }
});

test("a test build is recognised from its program or its config, a real one is not", t => {
  const dir = writeTree(tempDir(t), {
    "test.exe": Buffer.concat([Buffer.from("MZ\0\0"), Buffer.alloc(100), Buffer.from("Job Hound Update Test"), Buffer.alloc(10)]),
    // The real program names the test identifier too (the shell compares with it): that is no mark.
    "real.exe": Buffer.concat([Buffer.from("MZ\0\0"), Buffer.alloc(100), Buffer.from("com.jobhound.desktop\0Job Hound\0com.jobhound.desktop.updatetest\0")])
  });
  assert.equal(isUpdateTestBuild(path.join(dir, "test.exe")), true);
  assert.equal(isUpdateTestBuild(path.join(dir, "real.exe")), false);
  assert.equal(isUpdateTestBuild(testUpdateConfig({ version: "0.9.2", port: 18999, pubkey: KEY, stage: "s" })), true);
  assert.equal(isUpdateTestBuild({ identifier: "com.jobhound.desktop", ...releaseUpdateConfig({ github: "a/b", pubkey: KEY }) }), false);
  // A real build's scan refuses a program that is a test build.
  const hits = scanBuilt([path.join(dir, "test.exe"), path.join(dir, "real.exe")], { repo: "C:\\code\\job-hound", home: "C:\\Users\\jdoe", names: ["jdoe"], real: true });
  assert.deepEqual(hits, [{ file: path.join(dir, "test.exe"), problem: "is an update test build" }]);
});

test("build.mjs options: an update test build needs a version and a port and makes the installer", () => {
  assert.deepEqual(parseOptions([]), { tauri: ["build"], test: null });
  assert.deepEqual(parseOptions(["--no-bundle", "--verbose"]), { tauri: ["build", "--no-bundle", "--verbose"], test: null });
  assert.deepEqual(parseOptions(["--update-test", "--version", "0.9.2", "--update-port", "18999", "--key-dir", "k", "--out", "o"]), {
    tauri: ["build"], test: { version: "0.9.2", port: 18999, keyDir: path.resolve("k"), out: path.resolve("o") }
  });
  assert.deepEqual(parseOptions(["--update-test", "--version=0.9.2", "--update-port=18999"]).test, { version: "0.9.2", port: 18999, keyDir: "", out: "" });
  assert.throws(() => parseOptions(["--update-test", "--update-port", "18999"]), /--version/);
  assert.throws(() => parseOptions(["--update-test", "--version", "0.9.2"]), /--update-port/);
  assert.throws(() => parseOptions(["--version", "0.9.2"]), /--update-test/);
  assert.throws(() => parseOptions(["--update-test", "--version", "0.9.2", "--update-port", "18999", "--no-bundle"]), /installer/);
  assert.throws(() => parseOptions(["--debug"]), /release program only/);
  assert.throws(() => parseOptions(["--sign"]), /not an option/);
});
