// The prune rules, on made-up packages.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { entryPoints, isLicenceFile, listPackage, planPackage, seeLicenceIn } from "../scripts/lib/prune.mjs";
import { tempDir, writeTree } from "./helpers.mjs";

function plan(t, files) {
  const dir = writeTree(tempDir(t), files);
  const r = planPackage(dir);
  return { ...r, kept: r.keep.map(f => f.rel).sort(), gone: Object.fromEntries(r.pruned.map(f => [f.rel, f.why])) };
}

test("what never runs is left behind; what runs, licences and notices stay", t => {
  const r = plan(t, {
    "package.json": {
      name: "demo", version: "1.0.0", main: "lib/index.js",
      exports: { ".": { types: "./lib/index.d.ts", default: "./lib/index.js" }, "./fixtures-entry": "./fixtures/entry.js", "./data/*": "./data/*" },
      bin: { demo: "bin/demo.js" }
    },
    "lib/index.js": `const helper = require("./mcp/test/helper");\n// see https://example.com/docs/x and "//cdn.example.com/examples/y"\nmodule.exports = helper;\n`,
    "lib/index.d.ts": "export {};",
    "lib/index.d.ts.map": "{}",
    "lib/index.js.map": "{}",
    "lib/types.d.mts": "export {};",
    "lib/data.json": "{}",
    "lib/worker.cjs": "",
    "lib/codec.wasm": Buffer.from([0, 97, 115, 109]),
    "lib/native.node": Buffer.from([1, 2, 3]),
    "lib/template.html": "<p></p>",
    "lib/mcp/test/helper.js": "module.exports = 1;",
    "lib/agents/prompt.md": "# a prompt the package reads",
    "lib/bundle.js.LICENSE": "bundled code's licence",
    "src/index.ts": "export const a = 1;",
    "src/other.mts": "",
    "README.md": "# demo",
    "CHANGELOG.md": "",
    "LICENSE": "MIT",
    "NOTICE.txt": "notice",
    "docs/guide.md": "",
    "docs/LICENSE-docs": "CC-BY",
    "test/a.test.js": "",
    "test/package.json": { name: "fixture" },
    "examples/demo.js": "",
    "fixtures/entry.js": "",
    "data/x.json": "{}",
    "data/examples/y.json": "{}",
    ".eslintrc.json": "{}",
    ".npmignore": "",
    "eslint.config.mjs": `export default [{ files: ["test/**/*.js"], ignores: ["./examples/demo.js"] }];`,
    "tsconfig.tsbuildinfo": "",
    "bin/demo.js": "#!/usr/bin/env node",
    "node_modules/inner/package.json": { name: "inner" },
    "node_modules/inner/index.js": ""
  });

  assert.deepEqual(r.kept, [
    "LICENSE", "NOTICE.txt", "bin/demo.js", "data/x.json", "docs/LICENSE-docs", "fixtures/entry.js",
    "lib/agents/prompt.md", "lib/bundle.js.LICENSE", "lib/codec.wasm", "lib/data.json", "lib/index.js",
    "lib/mcp/test/helper.js", "lib/native.node", "lib/template.html", "lib/worker.cjs", "package.json"
  ]);
  assert.equal(r.gone["lib/index.d.ts"], "type declarations");
  assert.equal(r.gone["lib/index.d.ts.map"], "type declarations");
  assert.equal(r.gone["lib/types.d.mts"], "type declarations");
  assert.equal(r.gone["lib/index.js.map"], "source map");
  assert.equal(r.gone["src/index.ts"], "TypeScript source");
  assert.equal(r.gone["src/other.mts"], "TypeScript source");
  assert.equal(r.gone["README.md"], "the package's documents");
  assert.equal(r.gone["CHANGELOG.md"], "the package's documents");
  assert.equal(r.gone["docs/guide.md"], "in docs/");
  assert.equal(r.gone["test/a.test.js"], "in test/");
  assert.equal(r.gone["test/package.json"], "in test/", "a fixture's package.json goes with its folder");
  assert.equal(r.gone["examples/demo.js"], "in examples/", "a tool's settings file does not count as code that loads it");
  assert.equal(r.gone["data/examples/y.json"], "in data/examples/", "a wildcard export protects its own folder, not every folder below");
  assert.equal(r.gone[".eslintrc.json"], "tool settings");
  assert.equal(r.gone[".npmignore"], "tool settings");
  assert.equal(r.gone["eslint.config.mjs"], "tool settings");
  assert.equal(r.gone["tsconfig.tsbuildinfo"], "TypeScript build info");
  assert.ok(!r.kept.some(f => f.startsWith("node_modules/")) && !Object.keys(r.gone).some(f => f.startsWith("node_modules/")), "nested packages are not part of the package");

  assert.deepEqual(r.keptDirs.map(k => k.dir), ["fixtures", "lib/mcp/test"]);
  assert.match(r.keptDirs.find(k => k.dir === "lib/mcp/test").why, /lib\/index\.js refers to it/);
  assert.match(r.keptDirs.find(k => k.dir === "fixtures").why, /entry point/);
});

test("a folder built into a path from the package's own folder stays", t => {
  const r = plan(t, {
    "package.json": { name: "reads-docs", version: "1.0.0" },
    "index.js": `const path = require("path");\nmodule.exports = path.join(__dirname, "docs", "schema.json");\n`,
    "docs/schema.json": "{}",
    "test/x.js": ""
  });
  assert.ok(r.kept.includes("docs/schema.json"));
  assert.equal(r.gone["test/x.js"], "in test/");
});

test("a bare folder name in a file that never builds paths does not keep the folder", t => {
  const r = plan(t, {
    "package.json": { name: "mentions-test", version: "1.0.0" },
    "index.js": `module.exports = process.env.NODE_ENV === "test";\n`,
    "test/x.js": ""
  });
  assert.equal(r.gone["test/x.js"], "in test/");
});

test("a relative path to another folder of the same name does not keep this one", t => {
  const r = plan(t, {
    "package.json": { name: "two-tests", version: "1.0.0" },
    "lib/index.js": `require("./runner/test/helper");\n`,
    "lib/runner/test/helper.js": "",
    "test/x.js": ""
  });
  assert.ok(r.kept.includes("lib/runner/test/helper.js"));
  assert.equal(r.gone["test/x.js"], "in test/");
});

test("folders kept by a kept folder's code are kept too", t => {
  const r = plan(t, {
    "package.json": { name: "chain", version: "1.0.0", main: "index.js" },
    "index.js": `require("./spec/a");\n`,
    "spec/a.js": `require("../fixtures/b");\n`,
    "fixtures/b.js": "",
    "examples/c.js": ""
  });
  assert.deepEqual(r.keptDirs.map(k => k.dir), ["fixtures", "spec"]);
  assert.equal(r.gone["examples/c.js"], "in examples/");
});

test("a folder package.json \"files\" names explicitly stays", t => {
  const r = plan(t, {
    "package.json": { name: "ships-examples", version: "1.0.0", files: ["index.js", "examples", "test/**"] },
    "index.js": "",
    "examples/a.js": "",
    "test/b.js": ""
  });
  assert.ok(r.kept.includes("examples/a.js"));
  assert.equal(r.gone["test/b.js"], "in test/", "a pattern in files does not protect a test folder");
});

test("the file a \"SEE LICENSE IN\" licence names stays, even a top-level .md", t => {
  const r = plan(t, {
    "package.json": { name: "custom-terms", version: "1.0.0", license: "SEE LICENSE IN TERMS.md" },
    "TERMS.md": "terms",
    "README.md": "readme",
    "index.js": ""
  });
  assert.ok(r.kept.includes("TERMS.md"));
  assert.equal(r.gone["README.md"], "the package's documents");
});

test("entryPoints reads main, exports (every condition but types), imports and bin", () => {
  const e = entryPoints({
    main: "lib/main.js",
    exports: {
      ".": { types: "./index.d.ts", import: "./esm/index.mjs", require: ["./cjs/index.cjs"] },
      "./sub/*": { default: "./dist/sub/*.js" },
      "./package.json": "./package.json"
    },
    imports: { "#internal": "./src/internal.js", "#dep": "other-package" },
    bin: "cli.js"
  });
  assert.deepEqual([...e.files].sort(), ["cjs/index.cjs", "cli.js", "esm/index.mjs", "lib/main.js", "package.json", "src/internal.js"]);
  assert.deepEqual([...e.prefixes], ["dist/sub"]);
  assert.deepEqual([...entryPoints({ bin: { a: "./a.js", b: "bin/b.js" } }).files].sort(), ["a.js", "bin/b.js"]);
});

test("licence and notice files are known by name, in any case and with any extension", () => {
  for (const name of ["LICENSE", "license", "LICENSE.md", "LICENCE.txt", "License-MIT", "MIT-LICENSE", "COPYING", "copying.lib", "NOTICE", "notice.md", "ThirdPartyNotices.txt", "utilsBundle.js.LICENSE", "webp_codec.LICENSE"]) {
    assert.equal(isLicenceFile(name), true, name);
  }
  for (const name of ["index.js", "README.md", "package.json", "CHANGELOG.md"]) assert.equal(isLicenceFile(name), false, name);
  assert.equal(seeLicenceIn({ license: "SEE LICENSE IN ./LICENSE.md" }), "LICENSE.md");
  assert.equal(seeLicenceIn({ license: "MIT" }), "");
});

test("a link inside a package is refused: the bundler copies files", t => {
  const dir = writeTree(tempDir(t), { "package.json": { name: "linked" }, "real/a.js": "" });
  fs.symlinkSync(path.join(dir, "real"), path.join(dir, "alias"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => listPackage(dir), /A link inside a package cannot be staged/);
});
