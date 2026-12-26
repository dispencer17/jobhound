// Where Job Hound's one version lives, and how it is read and set.
//
// The installer and the shell compare tauri.conf.json's version with
// latest.json's to decide whether an update is newer; the server's health
// answer reports apps/server/package.json's; the web page shows that one,
// and its own copy until the server answers. Cargo and npm keep copies in
// their lock files. If any two disagree, an update is offered forever or
// never, or the page shows the wrong number, so scripts/version.mjs sets
// them all at once and a test fails when they differ.
//
// Left alone on purpose: the workspace root's version (package.json and the
// root of package-lock.json) and the two libraries' (packages/*), which are
// not the app's.
//
// Each place is found where it is and only its characters are replaced, so
// every file keeps its own layout and line endings.
import fs from "node:fs";
import path from "node:path";

/** Plain x.y.z, each part a number Windows' version resources and NSIS can hold (0 to 65535), no leading zeros. */
export const VERSION = /^(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})$/;

export function isVersion(v) {
  return typeof v === "string" && VERSION.test(v) && v.split(".").every(n => Number(n) <= 65535);
}

/**
 * The places, "/"-separated from the top of the repository. `json` is the
 * keys to a string in a JSON file; the others find the version themselves.
 */
export const PLACES = [
  { file: "apps/desktop/src-tauri/tauri.conf.json", where: "version (the installer's, which updates compare)", json: ["version"] },
  { file: "apps/desktop/src-tauri/Cargo.toml", where: "[package] version", find: cargoTomlVersion },
  { file: "apps/desktop/src-tauri/Cargo.lock", where: "job-hound-desktop's entry", find: text => cargoLockVersion(text, "job-hound-desktop") },
  { file: "apps/server/package.json", where: "version (the server's health answer reports it)", json: ["version"] },
  { file: "apps/desktop/package.json", where: "version", json: ["version"] },
  { file: "package-lock.json", where: 'packages["apps/server"].version', json: ["packages", "apps/server", "version"] },
  { file: "package-lock.json", where: 'packages["apps/desktop"].version', json: ["packages", "apps/desktop", "version"] },
  { file: "apps/web/js/version.js", where: "PRODUCT_VERSION (the page's until the server answers)", find: text => matchSpan(text, /^export const PRODUCT_VERSION = "([^"\n]*)";/m) },
  { file: "apps/web/index.html", where: "the footer (#verline) before the page's script runs", find: text => matchSpan(text, /id="verline">Job Hound ([^ <\n]*)</) }
];

/** Where the first group of `re` is in `text`, from `from` on: { start, end }, or null. */
function matchSpan(text, re, from = 0) {
  const withIndices = new RegExp(re.source, re.flags.replace("d", "") + "d");
  const m = withIndices.exec(text.slice(from));
  return m ? { start: from + m.indices[1][0], end: from + m.indices[1][1] } : null;
}

/** Cargo.toml: `version = "..."` in the [package] table, before the next table. */
function cargoTomlVersion(text) {
  const head = /^\[package\][ \t]*\r?$/m.exec(text);
  if (!head) return null;
  const from = head.index + head[0].length;
  const next = text.slice(from).search(/^\[/m);
  return matchSpan(next < 0 ? text : text.slice(0, from + next), /^version[ \t]*=[ \t]*"([^"\n]*)"/m, from);
}

/** Cargo.lock: the version line of the [[package]] entry named `name`. */
function cargoLockVersion(text, name) {
  const quoted = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return matchSpan(text, new RegExp(`^\\[\\[package\\]\\]\\r?\\nname = "${quoted}"\\r?\\nversion = "([^"\\n]*)"`, "m"));
}

/**
 * Where the string at `keys` sits in a JSON text: { start, end } around its
 * characters (inside the quotes), or null when there is none. A small
 * reader, so that writing the version back changes nothing else.
 */
export function jsonStringSpan(text, keys) {
  let i = 0;
  const ws = () => { while (i < text.length && /\s/.test(text[i])) i++; };
  const string = () => {
    if (text[i] !== '"') throw new Error(`a string was expected at ${i}`);
    const start = ++i;
    while (text[i] !== '"') {
      if (i >= text.length) throw new Error("a string does not end");
      i += text[i] === "\\" ? 2 : 1;
    }
    const end = i++;
    return { start, end, value: JSON.parse(text.slice(start - 1, end + 1)) };
  };
  const skip = () => {
    ws();
    const open = text[i];
    if (open === '"') { string(); return; }
    if (open === "{" || open === "[") {
      const close = open === "{" ? "}" : "]";
      i++;
      ws();
      if (text[i] === close) { i++; return; }
      for (;;) {
        if (open === "{") { ws(); string(); ws(); i++; }
        skip();
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === close) { i++; return; }
        throw new Error(`"," or "${close}" was expected at ${i}`);
      }
    }
    while (i < text.length && !/[\s,}\]]/.test(text[i])) i++;
  };
  const find = depth => {
    ws();
    if (depth === keys.length) return text[i] === '"' ? string() : null;
    if (text[i] !== "{") return null;
    i++;
    ws();
    if (text[i] === "}") return null;
    for (;;) {
      ws();
      const key = string();
      ws();
      i++;
      if (key.value === keys[depth]) return find(depth + 1);
      skip();
      ws();
      if (text[i] !== ",") return null;
      i++;
    }
  };
  const found = find(0);
  return found && { start: found.start, end: found.end };
}

function spanOf(place, text) {
  return place.json ? jsonStringSpan(text, place.json) : place.find(text);
}

const fileOf = (repo, rel) => path.join(repo, ...rel.split("/"));

/** Every place's version: [{ file, where, version, problem }], version null where it could not be read. */
export function readVersions(repo) {
  const texts = new Map();
  return PLACES.map(place => {
    const out = { file: place.file, where: place.where, version: null, problem: "" };
    try {
      if (!texts.has(place.file)) texts.set(place.file, fs.readFileSync(fileOf(repo, place.file), "utf8"));
      const text = texts.get(place.file);
      const span = spanOf(place, text);
      if (!span) out.problem = `no ${place.where} in it`;
      else out.version = text.slice(span.start, span.end);
    } catch (e) {
      out.problem = e.code === "ENOENT" ? "the file is missing" : e.message;
    }
    return out;
  });
}

/** -1, 0 or 1, comparing x.y.z versions by number. */
export function compareVersions(a, b) {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let k = 0; k < 3; k++) if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  return 0;
}

/** What readVersions found, summed up: the one version (or "" when they disagree), the highest, and the problems. */
export function summarize(found) {
  const problems = found.filter(p => p.problem);
  const versions = [...new Set(found.filter(p => p.version !== null).map(p => p.version))];
  const valid = versions.filter(isVersion);
  return {
    agreed: !problems.length && versions.length === 1 ? versions[0] : "",
    highest: valid.sort(compareVersions).at(-1) || "",
    problems,
    versions
  };
}

/**
 * Set `version` in every place. Every file is worked out before any is
 * written, and each is checked afterwards (for JSON, that nothing but the
 * version changed); a place that cannot be found throws with its file's
 * name and nothing is written.
 */
export function setVersion(repo, version) {
  if (!isVersion(version)) throw new Error(`${JSON.stringify(version)} is not a version as x.y.z (numbers from 0 to 65535, no leading zeros).`);
  const byFile = new Map();
  for (const place of PLACES) byFile.set(place.file, [...(byFile.get(place.file) || []), place]);
  const writes = [];
  for (const [file, places] of byFile) {
    const before = fs.readFileSync(fileOf(repo, file), "utf8");
    const spans = places.map(place => {
      const span = spanOf(place, before);
      if (!span) throw new Error(`${file}: no ${place.where} found; nothing was written.`);
      return span;
    }).sort((a, b) => b.start - a.start);
    let after = before;
    for (const s of spans) after = after.slice(0, s.start) + version + after.slice(s.end);
    if (file.endsWith(".json")) {
      const want = JSON.parse(before);
      for (const place of places) {
        let at = want;
        for (const k of place.json.slice(0, -1)) at = at[k];
        at[place.json.at(-1)] = version;
      }
      if (JSON.stringify(JSON.parse(after)) !== JSON.stringify(want)) throw new Error(`${file}: setting the version would change more than the version; nothing was written.`);
    }
    writes.push([file, after]);
  }
  for (const [file, text] of writes) fs.writeFileSync(fileOf(repo, file), text);
  const now = summarize(readVersions(repo));
  if (now.agreed !== version) throw new Error(`After writing, the places do not all say ${version}: check them with scripts/version.mjs.`);
  return writes.map(([file]) => file);
}
