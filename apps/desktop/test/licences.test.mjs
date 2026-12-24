// Licence collection: declared licences, licence files, the permissive check
// and THIRD-PARTY-LICENSES.txt, on made-up packages.
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildLicenceText, checkApprovals, declaredLicence, findNodeLicence, isPermissive, licenceFilesOf, readApprovals } from "../scripts/lib/licences.mjs";
import { tempDir, writeTree } from "./helpers.mjs";

test("declaredLicence reads the modern and the old package.json forms", () => {
  assert.equal(declaredLicence({ license: "MIT" }), "MIT");
  assert.equal(declaredLicence({ license: { type: "ISC", url: "x" } }), "ISC");
  assert.equal(declaredLicence({ licenses: [{ type: "MIT" }, { type: "Apache-2.0" }] }), "(MIT OR Apache-2.0)");
  assert.equal(declaredLicence({ licenses: [{ type: "BSD-3-Clause" }] }), "BSD-3-Clause");
  assert.equal(declaredLicence({ license: "SEE LICENSE IN LICENSE.md" }), "SEE LICENSE IN LICENSE.md");
  assert.equal(declaredLicence({}), "");
});

test("isPermissive accepts only the permissive list, and reads OR, AND and brackets", () => {
  for (const ok of ["MIT", "ISC", "BSD-2-Clause", "BSD-3-Clause", "0BSD", "Apache-2.0", "BlueOak-1.0.0", "CC0-1.0", "Unlicense", "Python-2.0",
    "(MIT OR Apache-2.0)", "(MIT OR GPL-3.0-or-later)", "MIT AND ISC", "(MIT AND (BSD-3-Clause OR GPL-2.0))", "mit"]) {
    assert.equal(isPermissive(ok), true, ok);
  }
  for (const no of ["GPL-3.0", "LGPL-2.1", "MPL-2.0", "MIT AND GPL-3.0", "SEE LICENSE IN README.md", "UNLICENSED", "", "MIT-0",
    "Apache-2.0 WITH LLVM-exception", "(MIT", "MIT OR"]) {
    assert.equal(isPermissive(no), false, no);
  }
});

test("licenceFilesOf finds top-level files first, deeper ones after, and the SEE LICENSE IN file; never in nested packages", t => {
  const dir = writeTree(tempDir(t), {
    "package.json": { name: "p", license: "SEE LICENSE IN TERMS.md" },
    "TERMS.md": "terms",
    "LICENSE": "top",
    "ThirdPartyNotices.txt": "notices",
    "lib/bundle.js.LICENSE": "bundled",
    "lib/a/b/COPYING": "deep",
    "node_modules/dep/LICENSE": "not mine"
  });
  assert.deepEqual(licenceFilesOf(dir, { license: "SEE LICENSE IN TERMS.md" }), ["LICENSE", "TERMS.md", "ThirdPartyNotices.txt", "lib/bundle.js.LICENSE", "lib/a/b/COPYING"]);
});

test("THIRD-PARTY-LICENSES.txt names each package, its licence and its licence texts, with Node first", t => {
  const root = tempDir(t);
  const a = writeTree(path.join(root, "a"), { "LICENSE": "Copyright A\r\nMIT text\r\n", "package.json": "{}" });
  const b = writeTree(path.join(root, "b"), { "index.js": "", "package.json": "{}" });
  const c = writeTree(path.join(root, "c"), { "LICENSE.bin": Buffer.from([0, 1, 2]), "LICENSE": "﻿GPL text", "package.json": "{}" });
  const packages = [
    { name: "zeta", version: "2.0.0", dir: c, pkg: { license: "GPL-3.0" } },
    { name: "alpha", version: "1.0.0", dir: a, pkg: { license: "MIT" } },
    { name: "beta", version: "1.2.3", dir: b, pkg: {} }
  ];
  const node = { version: "v24.1.0", file: "node.exe", licenceText: null, licenceSource: "" };
  const { text, summary } = buildLicenceText({ title: "Test title", packages, node });

  assert.ok(text.startsWith("Test title\n"));
  assert.ok(text.indexOf("Node.js v24.1.0 (node.exe)") < text.indexOf("alpha 1.0.0"), "Node comes first");
  assert.match(text, /Node\.js is released under the MIT licence/);
  assert.match(text, /https:\/\/github\.com\/nodejs\/node\/blob\/v24\.1\.0\/LICENSE/);
  assert.ok(text.indexOf("alpha 1.0.0") < text.indexOf("beta 1.2.3") && text.indexOf("beta 1.2.3") < text.indexOf("zeta 2.0.0"), "sorted by name");
  assert.match(text, /alpha 1\.0\.0\nDeclared licence: MIT\n\n--- LICENSE ---\n\nCopyright A\nMIT text\n/);
  assert.match(text, /beta 1\.2\.3\nDeclared licence: none declared in package\.json\n\nThis package comes with no licence file\./);
  assert.match(text, /--- LICENSE ---\n\nGPL text\n/, "a byte-order mark is dropped");
  assert.match(text, /--- LICENSE\.bin ---\n\n\(not a text file/);
  assert.ok(!text.includes("\r"), "line endings are LF");
  assert.deepEqual(summary.map(s => [s.name, s.licence, s.permissive]), [["alpha", "MIT", true], ["beta", "", false], ["zeta", "GPL-3.0", false]]);

  const again = buildLicenceText({ title: "Test title", packages: [...packages].reverse(), node });
  assert.equal(again.text, text, "the same packages in another order give the same text");

  const withNode = buildLicenceText({ title: "T", packages: [], node: { ...node, licenceText: "Node.js is licensed for use as follows: ...", licenceSource: "LICENSE beside the Node binary" } });
  assert.match(withNode.text, /From LICENSE beside the Node binary:\n\nNode\.js is licensed for use as follows/);
});

test("findNodeLicence looks beside the binary and one folder up, and names the place without a full path", t => {
  const root = writeTree(tempDir(t), {
    "nodejs-a/bin/node": "",
    "nodejs-a/LICENSE": "Node.js is licensed for use as follows:\n\nCopyright Node.js contributors.",
    "nodejs-b/node.exe": "",
    "nodejs-b/LICENSE": "Some other project's licence",
    "nodejs-c/node.exe": ""
  });
  const found = findNodeLicence(path.join(root, "nodejs-a/bin/node"));
  assert.equal(found.source, "LICENSE in the Node install folder");
  assert.match(found.text, /^Node\.js is licensed/);
  assert.equal(findNodeLicence(path.join(root, "nodejs-b/node.exe"), { licenceDir: path.join(root, "nowhere") }), null, "a LICENSE that is not Node's is not taken");
  assert.equal(findNodeLicence(path.join(root, "nodejs-c/node.exe"), { licenceDir: path.join(root, "nowhere") }), null);
});

test("findNodeLicence takes the copy vendored for exactly this Node version when the machine has none", t => {
  const root = writeTree(tempDir(t), {
    "nodejs/node.exe": "",
    "licences/node-v24.1.0-LICENSE": "Node.js is licensed for use as follows:\n\nv24.1.0 text",
    "licences/node-v22.0.0-LICENSE": "Node.js is licensed for use as follows:\n\nv22 text",
    "licences/node-v9.9.9-LICENSE": "Not Node's"
  });
  const found = findNodeLicence(path.join(root, "nodejs/node.exe"), { version: "v24.1.0", licenceDir: path.join(root, "licences") });
  assert.equal(found.source, "the Node.js v24.1.0 source (kept in apps/desktop/licences/node-v24.1.0-LICENSE)");
  assert.match(found.text, /v24\.1\.0 text$/);
  assert.equal(findNodeLicence(path.join(root, "nodejs/node.exe"), { version: "v24.2.0", licenceDir: path.join(root, "licences") }), null, "another version's copy is not taken");
  assert.equal(findNodeLicence(path.join(root, "nodejs/node.exe"), { version: "v9.9.9", licenceDir: path.join(root, "licences") }), null, "a file that is not Node's licence is not taken");
});

test("the Node that runs the stage is the one that ships, so its licence text is in the repo", () => {
  const found = findNodeLicence(process.execPath, { version: process.version });
  assert.ok(found, `apps/desktop/licences/node-${process.version}-LICENSE is missing (and no licence is beside this Node)`);
  assert.match(found.text, /^Node\.js is licensed for use as follows:/);
});

test("licence approvals: a not-permissive package ships only when listed with the same name, version and licence", () => {
  const approvals = {
    packages: [
      { name: "sdk", version: "1.0.0", licence: "SEE LICENSE IN README.md", decision: "pending", note: "terms" },
      { name: "ok", version: "2.0.0", licence: "MPL-2.0", decision: "ship", note: "read" },
      { name: "old", version: "1.0.0", licence: "GPL-3.0", decision: "ship", note: "x" }
    ]
  };
  const v = checkApprovals([
    { name: "sdk", version: "1.0.0", licence: "SEE LICENSE IN README.md" },
    { name: "ok", version: "2.0.0", licence: "MPL-2.0" },
    { name: "old", version: "1.1.0", licence: "GPL-3.0" },
    { name: "new", version: "0.1.0", licence: "(none declared)" }
  ], approvals);
  assert.deepEqual(v.ship.map(p => p.name), ["ok"]);
  assert.deepEqual(v.pending.map(p => p.name), ["sdk"]);
  assert.deepEqual(v.unapproved.map(p => [p.name, p.why]), [
    ["old", "licence-approvals.json lists old 1.0.0 (GPL-3.0); this is 1.1.0 (GPL-3.0)"],
    ["new", "not in licence-approvals.json"]
  ]);
  assert.deepEqual(checkApprovals([], approvals), { ship: [], pending: [], unapproved: [] });
});

test("licence approvals: the file is read strictly, and a missing file approves nothing", t => {
  const dir = tempDir(t);
  assert.deepEqual(readApprovals(path.join(dir, "missing.json")), { packages: [] });
  const bad = [
    ["not json", /is not JSON/],
    [JSON.stringify({ packages: {} }), /"packages" must be a list/],
    [JSON.stringify({ packages: [{ name: "a", version: "1", licence: "X" }] }), /entry 1 \(a\).*decision.*"ship" or "pending"/],
    [JSON.stringify({ packages: [{ name: "a", licence: "X", decision: "ship" }] }), /entry 1 \(a\) needs "version"/]
  ];
  for (const [text, re] of bad) {
    const f = path.join(dir, "approvals.json");
    writeTree(dir, { "approvals.json": text });
    assert.throws(() => readApprovals(f), re, text);
  }
});

test("the repo's licence-approvals.json is well formed and decides nothing for the owner", () => {
  const file = fileURLToPath(new URL("../licence-approvals.json", import.meta.url));
  const { packages } = readApprovals(file);
  for (const p of packages) assert.ok(p.note && p.note.length > 20, `${p.name} says why it is listed`);
});
