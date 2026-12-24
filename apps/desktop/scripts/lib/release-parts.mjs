// The parts of a release that scripts/release.mjs puts together: the names
// and contents of the files that go on the GitHub release, the gh command
// that puts them there, the version inside a built Windows program, and the
// scrubbing of the signing key from what is logged.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * The installer's name on the release. tauri names it "<productName>_<v>_<arch>-setup.exe";
 * GitHub turns a space in an asset's name into a dot, so the address in
 * latest.json would not match what was uploaded. Anything but letters,
 * digits, ".", "_" and "-" becomes "-".
 */
export function assetName(productName, version, arch = "x64") {
  return `${productName.replace(/[^A-Za-z0-9._-]+/g, "-")}_${version}_${arch}-setup.exe`;
}

/** Where a file of the release for `tag` is downloaded from. */
export function downloadUrl(github, tag, file) {
  return `https://github.com/${github}/releases/download/${tag}/${encodeURIComponent(file)}`;
}

/**
 * latest.json as tauri-plugin-updater reads it. The notes point at the
 * release's page, which holds the notes written for it (they may be edited
 * there after publishing); the app does not show them. "windows-x86_64" is
 * the key the plugin falls back to for an NSIS install ("windows-x86_64-nsis"
 * would win if both were there). pub_date is RFC 3339, to the second.
 */
export function latestJson({ version, github, asset, signature, pubDate }) {
  const tag = `v${version}`;
  return {
    version,
    notes: `Job Hound ${version}. What changed: https://github.com/${github}/releases/tag/${tag}`,
    pub_date: new Date(pubDate).toISOString().replace(/\.\d{3}Z$/, "Z"),
    platforms: {
      "windows-x86_64": { signature, url: downloadUrl(github, tag, asset) }
    }
  };
}

/** SHA256SUMS.txt for the files `names` in `dir`, in sha256sum's format ("<hex>  <name>"). */
export function sha256sums(dir, names) {
  return names.map(n => `${crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, n))).digest("hex")}  ${n}\n`).join("");
}

const VS_KEY = Buffer.from("VS_VERSION_INFO\0", "utf16le");
const FIXED_SIGNATURE = Buffer.from([0xbd, 0x04, 0xef, 0xfe]);

/**
 * The version in a Windows program's version resource (VS_FIXEDFILEINFO,
 * just after the "VS_VERSION_INFO" key): { file, product } as "a.b.c.d", or
 * null when it has none. tauri build writes the config's version there, in
 * the program and in the NSIS installer alike.
 */
export function readPeVersion(buf) {
  const at = buf.indexOf(VS_KEY);
  if (at < 0) return null;
  const sig = buf.indexOf(FIXED_SIGNATURE, at + VS_KEY.length);
  if (sig < 0 || sig - at > VS_KEY.length + 8 || sig + 24 > buf.length) return null;
  const four = (ms, ls) => `${ms >>> 16}.${ms & 0xffff}.${ls >>> 16}.${ls & 0xffff}`;
  return {
    file: four(buf.readUInt32LE(sig + 8), buf.readUInt32LE(sig + 12)),
    product: four(buf.readUInt32LE(sig + 16), buf.readUInt32LE(sig + 20))
  };
}

/** The files that go on the release, in the order they are uploaded (a trial's latest file has its own name). */
export function uploads(asset, latest = "latest.json") {
  return [asset, `${asset}.sig`, latest, "SHA256SUMS.txt"];
}

/** Whether version a (x.y.z) is newer than b, comparing each part as a number. */
export function newerVersion(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] > pb[i];
  return false;
}

/**
 * gh's arguments to publish the release, run in the release's folder (so the
 * files are named alone). --repo names the public repository, whatever
 * repository the folder is in; --verify-tag refuses unless the tag is
 * already on GitHub, so a release is always of a pushed commit; --latest
 * makes it the release whose latest.json installed copies read, which is
 * right only because release.mjs first checks that no release on GitHub
 * has this version or a newer one.
 */
export function ghArgs({ tag, github, version, upload }) {
  return ["release", "create", tag, "--repo", github, "--title", `Job Hound ${version}`, "--notes-file", "notes.md", "--verify-tag", "--latest", ...upload];
}

/**
 * Arguments as one line to copy into PowerShell, cmd or a POSIX shell. An
 * argument with anything but plain characters goes in double quotes, which
 * all three read alike while it holds no '"', '$', '`' or '\' (a Windows
 * folder's backslash is kept literally in double quotes by all three, but
 * not bare by bash); one that holds '$' or '`' goes in single quotes
 * instead (PowerShell and bash). release.mjs's arguments are a checked
 * version, a checked owner/name, fixed words, file names and a folder.
 */
export function commandLine(args) {
  return args.map(a => {
    if (/^[A-Za-z0-9._/:=@+,-]+$/.test(a)) return a;
    if (!/["`$]/.test(a)) return `"${a}"`;
    if (!a.includes("'")) return `'${a}'`;
    throw new Error(`An argument no shell quoting fits: ${a}`);
  }).join(" ");
}

/** The full path of `name` (a program) on `env`'s PATH, or "". On Windows only name.exe counts: gh is gh.exe. */
export function findOnPath(name, env) {
  const key = Object.keys(env).find(k => k.toLowerCase() === "path");
  const file = process.platform === "win32" ? `${name}.exe` : name;
  for (const dir of String((key && env[key]) || "").split(path.delimiter).filter(Boolean)) {
    const full = path.join(dir.replace(/^"(.*)"$/, "$1"), file);
    try {
      if (fs.statSync(full).isFile()) return full;
    } catch { /* not in this folder */ }
  }
  return "";
}

/** The variables whose values are never shown: the signing key, its password, its file, and GitHub tokens. */
export const SECRET_VARIABLES = ["TAURI_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD", "TAURI_SIGNING_PRIVATE_KEY_PATH", "GH_TOKEN", "GITHUB_TOKEN"];

/**
 * A function that replaces the values of `vars` (name → value) with
 * "<NAME>" in a text; its .stream(write) does the same for output that comes
 * in pieces, a whole line at a time, so a value split across two pieces is
 * still found. Longest values first, so a value inside another is not
 * replaced first. Empty values hide nothing.
 */
export function scrubber(vars) {
  const pairs = Object.entries(vars).filter(([, v]) => typeof v === "string" && v.length > 0).sort((a, b) => b[1].length - a[1].length);
  const scrub = text => pairs.reduce((s, [name, value]) => s.split(value).join(`<${name}>`), String(text));
  scrub.stream = write => {
    let held = "";
    const feed = chunk => {
      held += String(chunk);
      const end = held.lastIndexOf("\n");
      if (end < 0) return;
      write(scrub(held.slice(0, end + 1)));
      held = held.slice(end + 1);
    };
    feed.end = () => { if (held) write(scrub(held)); held = ""; };
    return feed;
  };
  return scrub;
}
