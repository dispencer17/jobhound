// scripts/lib/minisign.mjs: release.mjs checks an installer's signature the
// way the installed app will (tauri-plugin-updater, with minisign-verify),
// before anything is published: the key's id, the signature of the file's
// BLAKE2b hash, the global signature over the trusted comment, and the
// version that comment names.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";

import { keyIdText, readPublicKey, readSignature, signedVersion, verifySignature } from "../scripts/lib/minisign.mjs";
import { tempDir } from "./helpers.mjs";
import { REPO, throwawayKey } from "./release-helpers.mjs";

const DATA = Buffer.from("MZ pretend installer bytes \0\x01\x02");

test("a file signed as tauri build signs it checks out, and names its version", () => {
  const key = throwawayKey();
  const r = verifySignature(DATA, key.sign(DATA, { version: "1.2.3" }), key.pub);
  assert.equal(r.ok, true, r.problem);
  assert.equal(r.version, "1.2.3");
  assert.equal(r.keyId, key.keyId);
  assert.equal(r.prehashed, true);
  assert.match(r.trustedComment, /^timestamp:\d+\tfile:.+\tversion:1\.2\.3$/);
});

test("the signature and key are taken as Tauri writes them (base64 of the text) or as plain text", () => {
  const key = throwawayKey();
  const sig = key.sign(DATA, { version: "1.2.3" });
  const plain = s => Buffer.from(s, "base64").toString("utf8");
  assert.equal(verifySignature(DATA, plain(sig), plain(key.pub)).ok, true);
  assert.equal(verifySignature(DATA, `${sig}\n`, `\ufeff${key.pub}\r\n`).ok, true);
});

test("a legacy signature of the file itself checks out too, as the app allows it", () => {
  const key = throwawayKey();
  const r = verifySignature(DATA, key.sign(DATA, { version: "1.2.3", prehashed: false }), key.pub);
  assert.equal(r.ok, true, r.problem);
  assert.equal(r.prehashed, false);
});

test("a changed file, another key, or a changed trusted comment is refused, each with its reason", () => {
  const key = throwawayKey();
  const other = throwawayKey();
  const sig = key.sign(DATA, { version: "1.2.3" });

  const changed = verifySignature(Buffer.concat([DATA, Buffer.from("!")]), sig, key.pub);
  assert.equal(changed.ok, false);
  assert.match(changed.problem, /does not match the file/);

  const wrongKey = verifySignature(DATA, sig, other.pub);
  assert.equal(wrongKey.ok, false);
  assert.match(wrongKey.problem, new RegExp(`signed with another key \\(${key.keyId}, not ${other.keyId}\\)`));

  // Swap the version in the trusted comment: the global signature no longer covers it.
  const lines = Buffer.from(sig, "base64").toString("utf8").split("\n");
  lines[2] = lines[2].replace("version:1.2.3", "version:9.9.9");
  const swapped = verifySignature(DATA, Buffer.from(lines.join("\n")).toString("base64"), key.pub);
  assert.equal(swapped.ok, false);
  assert.match(swapped.problem, /trusted comment/);
});

test("text that is not a signature or a key is refused, not thrown", () => {
  const key = throwawayKey();
  for (const [sig, pub] of [["", key.pub], ["hello", key.pub], [key.sign(DATA), ""], [key.sign(DATA), Buffer.from("untrusted comment: x\nAAAA\n").toString("base64")]]) {
    const r = verifySignature(DATA, sig, pub);
    assert.equal(r.ok, false);
    assert.equal(typeof r.problem, "string");
  }
  assert.throws(() => readSignature(Buffer.from("untrusted comment: x\nAAAA\ntrusted comment: y\nAAAA\n").toString("base64")), /signature/);
});

test("a signature with no version is read as such (requireSignedVersion refuses it in the app)", () => {
  const key = throwawayKey();
  const r = verifySignature(DATA, key.sign(DATA), key.pub);
  assert.equal(r.ok, true);
  assert.equal(r.version, null);
  assert.equal(signedVersion("timestamp:1\tfile:app-version:2.zip"), null, "a field that only ends in version: is not the version");
  assert.equal(signedVersion("timestamp:1\tfile:a.exe\tversion:0.2.0"), "0.2.0");
});

test("the key id is shown as minisign shows it: update-key.pub's own comment names the same id", () => {
  const text = fs.readFileSync(path.join(REPO, "apps", "desktop", "update-key.pub"), "utf8");
  const shown = Buffer.from(text.trim(), "base64").toString("utf8").split("\n")[0].match(/([0-9A-F]{16})$/)[1];
  assert.equal(keyIdText(readPublicKey(text).keyId), shown);
});

test("a signature made by the Tauri CLI's own signer checks out (throwaway key made in a temporary folder)", t => {
  let cli;
  try {
    const require = createRequire(path.join(REPO, "apps", "desktop", "package.json"));
    const pkgFile = require.resolve("@tauri-apps/cli/package.json");
    const bin = JSON.parse(fs.readFileSync(pkgFile, "utf8")).bin;
    cli = path.join(path.dirname(pkgFile), typeof bin === "string" ? bin : bin.tauri);
  } catch {
    t.skip("the Tauri CLI is not installed (npm install)");
    return;
  }
  const dir = tempDir(t, "jh-minisign-");
  // The signing variables of this environment are left out, so only the throwaway key can be used.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^TAURI_(SIGNING_)?PRIVATE_KEY/i.test(k)));
  const keyFile = path.join(dir, "throwaway.key");
  const made = spawnSync(process.execPath, [cli, "signer", "generate", "--ci", "-w", keyFile], { cwd: dir, env, encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  const file = path.join(dir, "Job Hound_4.5.6_x64-setup.exe");
  fs.writeFileSync(file, DATA);
  const signed = spawnSync(process.execPath, [cli, "signer", "sign", "-f", keyFile, "-p", "", "--app-version", "4.5.6", file], { cwd: dir, env, encoding: "utf8" });
  assert.equal(signed.status, 0, signed.stderr);

  const r = verifySignature(DATA, fs.readFileSync(`${file}.sig`, "utf8"), fs.readFileSync(`${keyFile}.pub`, "utf8"));
  assert.equal(r.ok, true, r.problem);
  assert.equal(r.version, "4.5.6");
  assert.match(r.trustedComment, /\tfile:Job Hound_4\.5\.6_x64-setup\.exe\t/);
  assert.equal(verifySignature(Buffer.from("other"), fs.readFileSync(`${file}.sig`, "utf8"), fs.readFileSync(`${keyFile}.pub`, "utf8")).ok, false);
});
