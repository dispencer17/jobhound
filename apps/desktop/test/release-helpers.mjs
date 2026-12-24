// Made-up releases for the release tooling's tests. The throwaway update key
// lives only in memory: its private half is never written anywhere, and the
// real key is never used. Files are signed the way tauri build signs an
// installer (minisign, the BLAKE2b hash of the file, the version in the
// trusted comment), and a "program" carries a Windows version resource.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { keyIdText } from "../scripts/lib/minisign.mjs";
import { PLACES } from "../scripts/lib/versions.mjs";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** A throwaway Ed25519 key in minisign's shapes: its public half as update-key.pub holds it, and a signer. */
export function throwawayKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  const id = crypto.randomBytes(8);
  const lines = `untrusted comment: minisign public key: ${keyIdText(id)}\n${Buffer.concat([Buffer.from("Ed"), id, raw]).toString("base64")}\n`;
  return {
    pub: Buffer.from(lines).toString("base64"),
    keyId: keyIdText(id),
    /**
     * The .sig text tauri build writes for `data`: base64 of minisign's four
     * lines. `prehashed` false makes a legacy signature (of the file itself),
     * `trusted` replaces the whole trusted comment.
     */
    sign(data, { version, file = "Job Hound_0.0.0_x64-setup.exe", prehashed = true, trusted } = {}) {
      const comment = trusted ?? `timestamp:1700000000\tfile:${file}${version ? `\tversion:${version}` : ""}`;
      const message = prehashed ? crypto.createHash("blake2b512").update(data).digest() : data;
      const sig = crypto.sign(null, message, privateKey);
      const global = crypto.sign(null, Buffer.concat([sig, Buffer.from(comment, "utf8")]), privateKey);
      const text = "untrusted comment: signature from tauri secret key\n" +
        `${Buffer.concat([Buffer.from(prehashed ? "ED" : "Ed"), id, sig]).toString("base64")}\n` +
        `trusted comment: ${comment}\n${global.toString("base64")}\n`;
      return Buffer.from(text).toString("base64");
    }
  };
}

/** A Windows version resource's start: VS_VERSIONINFO's header and key, then VS_FIXEDFILEINFO with `version` (x.y.z). */
export function versionResource(version) {
  const [a, b, c] = version.split(".").map(Number);
  const fixed = Buffer.alloc(52);
  fixed.writeUInt32LE(0xfeef04bd, 0);
  fixed.writeUInt32LE(0x00010000, 4);
  for (const at of [8, 16]) {
    fixed.writeUInt32LE(((a << 16) | b) >>> 0, at);
    fixed.writeUInt32LE((c << 16) >>> 0, at + 4);
  }
  const head = Buffer.alloc(6);
  head.writeUInt16LE(52, 2);
  // 6 bytes of header and 32 of key: two bytes of padding bring the fixed part to a 4-byte boundary.
  return Buffer.concat([head, Buffer.from("VS_VERSION_INFO\0", "utf16le"), Buffer.alloc(2), fixed]);
}

/** A made-up Windows program: MZ, a version resource and the given texts, as tauri build's would hold them. */
export function fakeProgram({ version, texts = [] }) {
  return Buffer.concat([Buffer.from("MZ"), Buffer.alloc(126), versionResource(version), ...texts.map(s => Buffer.from(`${s}\0`)), Buffer.alloc(32)]);
}

/** The files the version lives in, copied from this repository into `dir`. */
export function copyVersionPlaces(dir) {
  for (const rel of new Set(PLACES.map(p => p.file))) {
    const to = path.join(dir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(REPO, ...rel.split("/")), to);
  }
  return dir;
}

/**
 * A gh that records how it was run: a copy of this Node named gh(.exe) in
 * its own folder, and a script Node loads first (NODE_OPTIONS --require)
 * that writes its arguments, working folder and environment to `log` and
 * exits with `exit`, before Node would look for a script named "release".
 * `gh release view` answers with `latest` (the newest release's tag), or as
 * gh does when there is none ("release not found", exit code 1), or with
 * `viewError` and exit code 1.
 * → { dir, env: what to add to the environment, calls(): what it recorded }
 */
export function fakeGh(root, { exit = 0, latest = null, viewError = "" } = {}) {
  const dir = path.join(root, "fake-gh");
  fs.mkdirSync(dir, { recursive: true });
  const exe = path.join(dir, process.platform === "win32" ? "gh.exe" : "gh");
  try { fs.linkSync(process.execPath, exe); } catch { fs.copyFileSync(process.execPath, exe); }
  if (process.platform !== "win32") fs.chmodSync(exe, 0o755);
  const log = path.join(root, "fake-gh.jsonl");
  const preload = path.join(root, "fake-gh.cjs");
  fs.writeFileSync(preload, [
    "// Only in the copy named gh: the tests' own Node carries NODE_OPTIONS too.",
    "const path = require('node:path');",
    "if (/^gh(\\.exe)?$/i.test(path.basename(process.execPath))) {",
    "  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(TAURI_|GH_|GITHUB_TOKEN)/i.test(k)));",
    "  // Node made the first argument a path (it took it for a script): give back its name.",
    "  const args = [path.basename(process.argv[1]), ...process.argv.slice(2)];",
    "  require('node:fs').appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ args, cwd: process.cwd(), env }) + '\\n');",
    "  if (args[0] === 'release' && args[1] === 'view') {",
    `    const latest = ${JSON.stringify(latest)};`,
    `    const viewError = ${JSON.stringify(viewError)};`,
    "    if (viewError) { process.stderr.write(viewError + '\\n'); process.exit(1); }",
    "    if (!latest) { process.stderr.write('release not found\\n'); process.exit(1); }",
    "    process.stdout.write(JSON.stringify({ tagName: latest }) + '\\n');",
    "    process.exit(0);",
    "  }",
    "  process.stdout.write('https://github.com/fake/release\\n');",
    `  process.exit(${Number(exit)});`,
    "}",
    ""
  ].join("\n"));
  return {
    dir,
    // NODE_OPTIONS reads a backslash in quotes as an escape: the path goes in with forward slashes.
    env: { FAKE_GH_LOG: log, NODE_OPTIONS: `--require "${preload.replace(/\\/g, "/")}"` },
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) : [])
  };
}
