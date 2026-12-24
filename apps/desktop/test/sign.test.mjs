// scripts/lib/sign.mjs: the installer is signed after the build, by `tauri
// signer sign` in a process of its own, so the private key is never in the
// environment of the build (stage.mjs, tauri, cargo, every crate's build
// script). The keys here are throwaway ones made in a temporary folder.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { verifySignature } from "../scripts/lib/minisign.mjs";
import { signerEnv, signFile, signingFrom, tauriCli, withoutSigning } from "../scripts/lib/sign.mjs";
import { tempDir } from "./helpers.mjs";

const DATA = Buffer.from("MZ pretend installer bytes \0\x01\x02");

test("withoutSigning drops every TAURI_SIGNING_ variable, whatever its case, and changes nothing else", () => {
  const env = { PATH: "p", TAURI_SIGNING_PRIVATE_KEY: "k", tauri_signing_private_key_path: "f", Tauri_Signing_Private_Key_Password: "pw", TAURI_OTHER: "kept" };
  assert.deepEqual(withoutSigning(env), { PATH: "p", TAURI_OTHER: "kept" });
  assert.equal(env.TAURI_SIGNING_PRIVATE_KEY, "k", "the environment given is not changed");
});

test("the signer gets the key it is given and its password, and no other signing variable or GitHub token", () => {
  const env = { PATH: "p", TAURI_SIGNING_PRIVATE_KEY: "other", TAURI_SIGNING_PRIVATE_KEY_PATH: "other.key", TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "other-pw", GH_TOKEN: "t", GITHUB_TOKEN: "t", gh_enterprise_token: "t" };
  assert.deepEqual(signerEnv(env, { keyPath: "k.key" }), { PATH: "p", TAURI_SIGNING_PRIVATE_KEY_PATH: "k.key", TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "" });
  assert.deepEqual(signerEnv(env, { key: "content", password: "pw" }), { PATH: "p", TAURI_SIGNING_PRIVATE_KEY: "content", TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "pw" });
});

test("signingFrom reads how the key is given, without reading the key", t => {
  const dir = tempDir(t, "jh-sign-");
  const file = path.join(dir, "k.key");
  fs.writeFileSync(file, "a stand-in: never read\n");
  assert.deepEqual(signingFrom({ TAURI_SIGNING_PRIVATE_KEY: "content", TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "pw" }), { key: "content", password: "pw" });
  assert.deepEqual(signingFrom({ TAURI_SIGNING_PRIVATE_KEY_PATH: file }), { keyPath: file, password: "" });
  // tauri build took a path in TAURI_SIGNING_PRIVATE_KEY; tauri signer does not, so it is passed on as a path.
  assert.deepEqual(signingFrom({ TAURI_SIGNING_PRIVATE_KEY: file }), { keyPath: file, password: "" });
  assert.equal(signingFrom({ PATH: "p" }), null);
});

/** A throwaway key pair made with tauri signer in `dir`, with a password. */
function makeKey(t, cli) {
  const dir = tempDir(t, "jh-sign-");
  const keyPath = path.join(dir, "throwaway.key");
  const password = "throwaway-pw";
  const made = spawnSync(process.execPath, [cli, "signer", "generate", "--ci", "-p", password, "-w", keyPath], { cwd: dir, env: withoutSigning(process.env), encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  return { dir, keyPath, password, pub: fs.readFileSync(`${keyPath}.pub`, "utf8") };
}

function cliOrSkip(t) {
  try { return tauriCli(); } catch { t.skip("the Tauri CLI is not installed (npm install)"); return null; }
}

test("signFile signs a file in its own process, naming the version the app requires", t => {
  const cli = cliOrSkip(t);
  if (!cli) return;
  const key = makeKey(t, cli);
  const file = path.join(key.dir, "Job-Hound_4.5.6_x64-setup.exe");
  fs.writeFileSync(file, DATA);
  fs.writeFileSync(`${file}.sig`, "an old signature, replaced");
  // The process's own signing variables are not the ones used: only `signing` is.
  const r = signFile({ file, version: "4.5.6", signing: { keyPath: key.keyPath, password: key.password }, env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY: "not a key" }, cli });
  assert.equal(r.ok, true, r.problem);
  assert.equal(r.sig, `${file}.sig`);
  const v = verifySignature(DATA, fs.readFileSync(r.sig, "utf8"), key.pub);
  assert.equal(v.ok, true, v.problem);
  assert.equal(v.version, "4.5.6");
  assert.match(v.trustedComment, /\tfile:Job-Hound_4\.5\.6_x64-setup\.exe\t/);
});

test("a key that will not sign leaves no signature, and says why", t => {
  const cli = cliOrSkip(t);
  if (!cli) return;
  const key = makeKey(t, cli);
  const file = path.join(key.dir, "a.exe");
  fs.writeFileSync(file, DATA);
  fs.writeFileSync(`${file}.sig`, "an old signature");
  const r = signFile({ file, version: "4.5.6", signing: { keyPath: key.keyPath, password: "wrong" }, cli });
  assert.equal(r.ok, false);
  assert.match(r.problem, /tauri signer/);
  assert.equal(fs.existsSync(`${file}.sig`), false, "the old signature is gone too");
  assert.throws(() => signFile({ file, version: "v4.5.6", signing: { keyPath: key.keyPath }, cli }), /x\.y\.z/);
});
