#!/usr/bin/env node
// Job Hound's one version, shown or set in every place it lives at once
// (the places and why each matters: scripts/lib/versions.mjs).
//
//   node scripts/version.mjs                    show the version in every place; exit 1 if they disagree
//   node scripts/version.mjs <x.y.z>            set it everywhere
//   node scripts/version.mjs <x.y.z> --force    ...even when it is not higher than the current one
//   --repo <folder>                             another copy of the repository (the tests use a temporary one)
//
// A new version must be higher than the current one (the highest found, if
// the places disagree): installed copies only take an update whose version
// is newer than their own, so a release that is not higher reaches no one.
// --force is for putting a mistake right before anything was released.
//
// Exit code 0 when done (or the places agree), 1 when they disagree, 2 when
// it refused or was used wrongly. It writes nothing when it refuses.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { compareVersions, isVersion, readVersions, setVersion, summarize } from "./lib/versions.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function parse(argv) {
  const out = { version: "", force: false, repo: REPO };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--force") out.force = true;
    else if (a === "--repo" || a.startsWith("--repo=")) {
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      if (!v) throw new Error("--repo needs a folder after it.");
      out.repo = path.resolve(v);
    } else if (a.startsWith("--")) throw new Error(`"${a}" is not an option of version.mjs (it takes a version, --force and --repo <folder>).`);
    else if (out.version) throw new Error(`One version at a time: "${out.version}" and "${a}".`);
    else out.version = a;
  }
  if (out.version !== "" && !isVersion(out.version)) {
    throw new Error(`"${out.version}" is not a version as x.y.z: three whole numbers from 0 to 65535 with no leading zeros, nothing before or after (no "v", no "-beta"). The Windows installer takes nothing else.`);
  }
  return out;
}

function table(found) {
  const width = Math.max(...found.map(p => (p.version ?? "?").length));
  return found.map(p => `  ${(p.version ?? "?").padEnd(width)}  ${p.file}  ${p.problem ? `(${p.problem})` : p.where}`).join("\n");
}

function main(argv) {
  let opts;
  try { opts = parse(argv); }
  catch (e) { console.error(e.message); return 2; }
  if (!fs.existsSync(path.join(opts.repo, "apps", "desktop"))) { console.error(`${opts.repo} is not a copy of the repository (no apps/desktop in it).`); return 2; }

  const found = readVersions(opts.repo);
  const now = summarize(found);

  if (!opts.version) {
    console.log(`The version in each place:\n${table(found)}`);
    if (now.agreed) { console.log(`\nAll ${found.length} agree: ${now.agreed}.`); return 0; }
    console.error(`\nThe places disagree${now.problems.length ? " or cannot be read" : ""}. Set one version everywhere: node scripts/version.mjs <x.y.z>.`);
    return 1;
  }

  const unreadable = found.filter(p => p.problem);
  if (unreadable.length) {
    console.error(`Cannot set the version: ${unreadable.map(p => `${p.file} (${p.problem})`).join(", ")}. Nothing was written.`);
    return 2;
  }
  const current = now.agreed || now.highest;
  if (current && compareVersions(opts.version, current) <= 0 && !opts.force) {
    console.error(`${opts.version} is not higher than ${current}${now.agreed ? "" : " (the highest version found)"}: installed copies only take a newer version. ` +
      "Choose a higher one, or add --force to set it anyway (only to put a mistake right before it was released). Nothing was written.");
    return 2;
  }
  let files;
  try { files = setVersion(opts.repo, opts.version); }
  catch (e) { console.error(e.message); return 2; }
  console.log(`${now.agreed || now.versions.join(" / ")} → ${opts.version} in ${found.length} places (${files.length} files):\n${table(readVersions(opts.repo))}`);
  console.log("\nNext: run the tests, commit, then make the release (apps/desktop/README.md, Making a release).");
  return 0;
}

process.exitCode = main(process.argv.slice(2));
