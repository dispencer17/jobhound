// Sign one file with the update key, in a process of its own.
//
// tauri build can sign the installer itself (bundle.createUpdaterArtifacts),
// but then the private key has to be in the environment of the whole build:
// stage.mjs, the Tauri CLI, cargo, and every build script and proc macro of
// the hundreds of crates in Cargo.lock, any of which could read it and with
// it sign its own program for every installed Job Hound. So builds never
// sign (build.mjs strips the signing variables and turns the update files
// off), and the installer is signed afterwards here, by `tauri signer sign`,
// whose environment is the only one that holds the key.
//
// --app-version writes the version into the signature's trusted comment,
// which the app requires (requireSignedVersion). Nothing here reads the key:
// it is passed on as a path (TAURI_SIGNING_PRIVATE_KEY_PATH) or as the text
// it was given in (TAURI_SIGNING_PRIVATE_KEY).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const SIGNING = /^TAURI_SIGNING_/i;
const GITHUB_TOKEN = /^(GH|GITHUB)(_ENTERPRISE)?_TOKEN$/i;

const isFile = f => { try { return fs.statSync(f).isFile(); } catch { return false; } };

/** `env` without any TAURI_SIGNING_ variable (Windows keeps a name's case as it was set, so any case). */
export function withoutSigning(env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !SIGNING.test(k)));
}

/**
 * How `env` gives the key, without reading it: { key } (its text) or
 * { keyPath }, with { password } ("" when none is set), or null. tauri build
 * took a path in TAURI_SIGNING_PRIVATE_KEY too, and `tauri signer sign` does
 * not, so a value there that names a file is passed on as a path.
 */
export function signingFrom(env) {
  const password = env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? "";
  if (env.TAURI_SIGNING_PRIVATE_KEY) {
    return isFile(env.TAURI_SIGNING_PRIVATE_KEY) ? { keyPath: env.TAURI_SIGNING_PRIVATE_KEY, password } : { key: env.TAURI_SIGNING_PRIVATE_KEY, password };
  }
  if (env.TAURI_SIGNING_PRIVATE_KEY_PATH) return { keyPath: env.TAURI_SIGNING_PRIVATE_KEY_PATH, password };
  return null;
}

/** The signer's environment: `env` with no signing variable and no GitHub token, then the key given and its password. */
export function signerEnv(env, { key, keyPath, password = "" }) {
  const out = Object.fromEntries(Object.entries(withoutSigning(env)).filter(([k]) => !GITHUB_TOKEN.test(k)));
  if (keyPath) out.TAURI_SIGNING_PRIVATE_KEY_PATH = keyPath;
  else out.TAURI_SIGNING_PRIVATE_KEY = key;
  out.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = password;
  return out;
}

/** The Tauri CLI's script, from this repository's node_modules. Throws when it is not installed. */
export function tauriCli() {
  const require = createRequire(import.meta.url);
  const pkgFile = require.resolve("@tauri-apps/cli/package.json");
  const bin = JSON.parse(fs.readFileSync(pkgFile, "utf8")).bin;
  return path.join(path.dirname(pkgFile), typeof bin === "string" ? bin : bin.tauri);
}

/**
 * Sign `file` for `version` with the key `signing` gives ({ key } or
 * { keyPath }, and { password }): → { ok: true, sig } (the .sig beside it)
 * or { ok: false, problem }. A .sig already there is removed first, so a
 * failure never leaves an old signature that looks like this file's.
 */
export function signFile({ file, version, signing, env = process.env, cli = tauriCli() }) {
  if (!/^\d+\.\d+\.\d+$/.test(String(version))) throw new Error(`An installer is signed for a version x.y.z, not ${JSON.stringify(version)}.`);
  const sig = `${file}.sig`;
  fs.rmSync(sig, { force: true });
  const r = spawnSync(process.execPath, [cli, "signer", "sign", "--app-version", version, file], {
    cwd: path.dirname(file), env: signerEnv(env, signing), encoding: "utf8", windowsHide: true,
    // No stdin: a key that wants a password it was not given fails instead of waiting for one.
    stdio: ["ignore", "pipe", "pipe"]
  });
  if (r.status === 0 && isFile(sig)) return { ok: true, sig };
  fs.rmSync(sig, { force: true });
  const why = String(r.error?.message || r.stderr || r.stdout || "").trim().split(/\r?\n/).filter(Boolean).pop() || `exit code ${r.status}`;
  return { ok: false, problem: `tauri signer could not sign ${path.basename(file)} (${why.trim()})` };
}
