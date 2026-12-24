// The licences of what the stage ships, collected into one text file
// (THIRD-PARTY-LICENSES.txt) and summed up for the report.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isLicenceFile, seeLicenceIn } from "./prune.mjs";

/** The licence a package.json declares, as an SPDX-style expression, or "" when it declares none. */
export function declaredLicence(pkg) {
  const one = v => (typeof v === "string" ? v.trim() : typeof v?.type === "string" ? v.type.trim() : "");
  const direct = one(pkg?.license);
  if (direct) return direct;
  // The old form: "licenses": [{ "type": "MIT" }, { "type": "Apache-2.0" }] meant a choice.
  const list = (Array.isArray(pkg?.licenses) ? pkg.licenses : [pkg?.licenses]).map(one).filter(Boolean);
  if (list.length > 1) return `(${list.join(" OR ")})`;
  return list[0] || "";
}

const PERMISSIVE = /^(?:MIT|ISC|BSD|BSD-2-Clause|BSD-3-Clause|0BSD|Apache-2\.0|BlueOak-1\.0\.0|CC0-1\.0|Unlicense|Python-2\.0)$/i;

/**
 * Is a licence expression permissive? Each single licence must be one of
 * MIT, ISC, BSD (-2/-3-Clause), 0BSD, Apache-2.0, BlueOak-1.0.0, CC0-1.0,
 * Unlicense, Python-2.0. "A OR B" needs one side to be, "A AND B" both. An
 * exception ("WITH ..."), a custom text ("SEE LICENSE IN ...") or nothing at
 * all is not.
 */
export function isPermissive(expression) {
  const tokens = String(expression || "").replace(/[()]/g, m => ` ${m} `).trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  let i = 0;
  const atom = () => {
    const t = tokens[i++];
    if (t === "(") { const v = or(); if (tokens[i++] !== ")") throw new Error("unbalanced"); return v; }
    if (t === undefined || /^(AND|OR|WITH|\))$/i.test(t)) throw new Error("unexpected");
    if (/^WITH$/i.test(tokens[i] || "")) { i += 2; return false; }
    return PERMISSIVE.test(t.replace(/\+$/, ""));
  };
  const and = () => { let v = atom(); while (/^AND$/i.test(tokens[i] || "")) { i++; v = atom() && v; } return v; };
  const or = () => { let v = and(); while (/^OR$/i.test(tokens[i] || "")) { i++; v = and() || v; } return v; };
  try { const v = or(); return i === tokens.length && v; }
  catch { return false; }
}

/**
 * The licence and notice files of a package folder, top-level first, then
 * deeper ones (Playwright ships one beside each bundle it builds from others'
 * code), plus the file a "SEE LICENSE IN" licence names. Nested node_modules
 * folders are not looked in. → "/"-separated paths relative to the folder.
 */
export function licenceFilesOf(dir, pkg) {
  const found = [];
  const walk = rel => {
    let entries;
    try { entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (e.name !== "node_modules") walk(r); }
      else if (e.isFile() && isLicenceFile(e.name)) found.push(r);
    }
  };
  walk("");
  const target = seeLicenceIn(pkg);
  if (target && !found.includes(target) && fs.existsSync(path.join(dir, target))) found.push(target);
  const depth = p => p.split("/").length;
  return found.sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : 1));
}

const RULE = "=".repeat(78);

function readText(file) {
  const buf = fs.readFileSync(file);
  if (buf.includes(0)) return null;
  return buf.toString("utf8").replace(/^﻿/, "").replace(/\r\n?/g, "\n").trimEnd();
}

/**
 * The text of THIRD-PARTY-LICENSES.txt.
 *
 * @param {object} o
 * @param {{name: string, version: string, dir: string, pkg: object}[]} o.packages
 *        the shipped third-party packages; `dir` is where their licence files are
 * @param {{version: string, file: string, licenceText: string | null, licenceSource: string}} o.node
 *        the Node binary: its licence text when found on this machine, else null
 * @param {string} o.title   one line naming what this is for
 * @returns {{ text: string, summary: {name: string, version: string, licence: string, files: string[], permissive: boolean}[] }}
 */
export function buildLicenceText({ packages, node, title }) {
  const parts = [
    title,
    "",
    "Job Hound ships the programs and packages below. Each is listed with its",
    "version, the licence its package.json declares, and the text of every",
    "licence and notice file it comes with.",
    ""
  ];

  parts.push(RULE, `Node.js ${node.version} (${node.file})`, "Declared licence: MIT (Node.js itself), together with the licences of the libraries it includes", "");
  if (node.licenceText) {
    parts.push(`From ${node.licenceSource}:`, "", node.licenceText, "");
  } else {
    parts.push(
      "The Node.js licence text was not found beside the Node binary on the machine",
      "that built this folder. Node.js is released under the MIT licence; the full",
      "text, with the licences of the libraries Node.js includes, is the LICENSE",
      `file of the Node.js source for this version: https://github.com/nodejs/node/blob/${node.version}/LICENSE`,
      `(also inside https://nodejs.org/download/release/${node.version}/node-${node.version}.tar.gz).`,
      ""
    );
  }

  const summary = [];
  const sorted = [...packages].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : a.version > b.version ? 1 : 0));
  for (const p of sorted) {
    const licence = declaredLicence(p.pkg);
    const files = licenceFilesOf(p.dir, p.pkg);
    summary.push({ name: p.name, version: p.version, licence, files, permissive: isPermissive(licence) });
    parts.push(RULE, `${p.name} ${p.version}`, `Declared licence: ${licence || "none declared in package.json"}`, "");
    if (!files.length) {
      parts.push("This package comes with no licence file. Its declared licence is the one above.", "");
      continue;
    }
    for (const f of files) {
      const text = readText(path.join(p.dir, f));
      parts.push(`--- ${f} ---`, "", text === null ? "(not a text file; it ships in the package unchanged)" : text, "");
    }
  }
  parts.push(RULE, "");
  return { text: parts.join("\n"), summary };
}

/** Where the repo keeps Node's licence text, one file per Node version: node-<version>-LICENSE. */
export const LICENCE_DIR = fileURLToPath(new URL("../../licences/", import.meta.url));

/**
 * Node's licence text: beside the binary when the machine has it (the macOS
 * and Linux downloads put LICENSE one folder up from bin/node; distributions
 * use a doc folder), else the copy the repo keeps for exactly this version in
 * apps/desktop/licences/ (the Windows installer of Node ships no LICENSE
 * file). → { text, source } or null. `source` names the file by its name and
 * place, never by full path.
 */
export function findNodeLicence(execPath = process.execPath, { version = process.version, licenceDir = LICENCE_DIR } = {}) {
  const dir = path.dirname(execPath);
  const candidates = [
    [path.join(dir, "LICENSE"), "LICENSE beside the Node binary"],
    [path.join(dir, "../LICENSE"), "LICENSE in the Node install folder"],
    [path.join(dir, "../share/doc/node/LICENSE"), "share/doc/node/LICENSE in the Node install folder"],
    [path.join(dir, "../share/licenses/nodejs/LICENSE"), "share/licenses/nodejs/LICENSE in the Node install folder"],
    [path.join(licenceDir, `node-${version}-LICENSE`), `the Node.js ${version} source (kept in apps/desktop/licences/node-${version}-LICENSE)`]
  ];
  for (const [file, source] of candidates) {
    try {
      if (!fs.statSync(file).isFile()) continue;
      const text = readText(file);
      if (text && /^Node\.js is licensed for use as follows/i.test(text)) return { text, source };
    } catch { /* not there */ }
  }
  return null;
}

const DECISIONS = new Set(["ship", "pending"]);

/**
 * apps/desktop/licence-approvals.json: the packages whose licence is not on
 * the permissive list that may ship anyway, each with the exact name, version
 * and licence it was looked at for, a decision ("ship" once the owner has read
 * the terms and agreed; "pending" ships with a warning until they have) and a
 * note saying why. A missing file approves nothing. Throws an Error whose
 * message is a sentence when the file is not well formed.
 */
export function readApprovals(file) {
  let raw;
  try { raw = fs.readFileSync(file, "utf8"); }
  catch (e) { if (e.code === "ENOENT") return { packages: [] }; throw e; }
  let data;
  try { data = JSON.parse(raw); }
  catch (e) { throw new Error(`${path.basename(file)} is not JSON (${e.message}).`); }
  if (!Array.isArray(data?.packages)) throw new Error(`${path.basename(file)}: "packages" must be a list.`);
  data.packages.forEach((p, i) => {
    const which = `${path.basename(file)}: entry ${i + 1} (${p?.name || "no name"})`;
    for (const k of ["name", "version", "licence"]) if (typeof p?.[k] !== "string" || !p[k]) throw new Error(`${which} needs "${k}".`);
    if (!DECISIONS.has(p.decision)) throw new Error(`${which}: "decision" must be "ship" or "pending".`);
  });
  return { packages: data.packages };
}

/**
 * Sort the not-permissive packages by what licence-approvals.json says of
 * them. → { ship, pending, unapproved }; each unapproved one carries `why`.
 */
export function checkApprovals(notPermissive, approvals) {
  const out = { ship: [], pending: [], unapproved: [] };
  for (const p of notPermissive) {
    const listed = approvals.packages.filter(a => a.name === p.name);
    const same = listed.find(a => a.version === p.version && a.licence === p.licence);
    if (same) { out[same.decision].push({ ...p, note: same.note || "" }); continue; }
    const why = listed.length
      ? `licence-approvals.json lists ${listed.map(a => `${a.name} ${a.version} (${a.licence})`).join(", ")}; this is ${p.version} (${p.licence})`
      : "not in licence-approvals.json";
    out.unapproved.push({ ...p, why });
  }
  return out;
}
