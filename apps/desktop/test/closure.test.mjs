// The run-time dependency closure, on made-up node_modules trees.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { dependencyClosure, fitsPlatform, resolvePackageDir, stagedPathOf } from "../scripts/lib/closure.mjs";
import { linkDir, tempDir, writeTree } from "./helpers.mjs";

const pkg = (name, extra = {}) => ({ name, version: extra.version || "1.0.0", ...extra });
const names = result => result.packages.filter(p => !p.root).map(p => `${p.name}@${p.version}`).sort();
const here = { platform: "win32", arch: "x64", libc: "" };

test("dependencies are followed from each package's folder; devDependencies never", t => {
  const repo = writeTree(tempDir(t), {
    "apps/server/package.json": pkg("server", { dependencies: { a: "*" }, devDependencies: { dev: "*" } }),
    "node_modules/a/package.json": pkg("a", { dependencies: { b: "*" }, devDependencies: { "dev-of-a": "*" } }),
    "node_modules/b/package.json": pkg("b"),
    "node_modules/dev/package.json": pkg("dev"),
    "node_modules/dev-of-a/package.json": pkg("dev-of-a"),
    "node_modules/unrelated/package.json": pkg("unrelated")
  });
  const r = dependencyClosure({ roots: [{ dir: path.join(repo, "apps/server") }], ...here });
  assert.deepEqual(names(r), ["a@1.0.0", "b@1.0.0"]);
  assert.equal(r.packages.find(p => p.name === "b").requiredBy[0], "a");
});

test("a nested copy wins over the hoisted one, as Node resolves it", t => {
  const repo = writeTree(tempDir(t), {
    "apps/server/package.json": pkg("server", { dependencies: { a: "*", c: "*" } }),
    "node_modules/a/package.json": pkg("a", { dependencies: { c: "2" } }),
    "node_modules/a/node_modules/c/package.json": pkg("c", { version: "2.0.0" }),
    "node_modules/c/package.json": pkg("c", { version: "1.0.0" })
  });
  const r = dependencyClosure({ roots: [{ dir: path.join(repo, "apps/server") }], ...here });
  assert.deepEqual(names(r), ["a@1.0.0", "c@1.0.0", "c@2.0.0"]);
  const nested = r.packages.find(p => p.version === "2.0.0");
  assert.equal(nested.dir, fs.realpathSync(path.join(repo, "node_modules/a/node_modules/c")));
});

test("Node never looks in a node_modules/node_modules folder", t => {
  const repo = writeTree(tempDir(t), {
    "node_modules/a/package.json": pkg("a"),
    "node_modules/node_modules/x/package.json": pkg("x")
  });
  assert.equal(resolvePackageDir("x", path.join(repo, "node_modules/a")), "");
  assert.equal(resolvePackageDir("a", path.join(repo, "node_modules/a")), fs.realpathSync(path.join(repo, "node_modules/a")));
});

test("a workspace link and its folder are one package, found by its real path", t => {
  const repo = writeTree(tempDir(t), {
    "apps/server/package.json": pkg("@ws/server", { dependencies: { "@ws/lib": "*" } }),
    "packages/lib/package.json": pkg("@ws/lib", { dependencies: { d: "*" } }),
    "node_modules/d/package.json": pkg("d")
  });
  linkDir(path.join(repo, "packages/lib"), path.join(repo, "node_modules/@ws/lib"));
  const r = dependencyClosure({ roots: [{ dir: path.join(repo, "apps/server") }, { dir: path.join(repo, "packages/lib") }], ...here });
  assert.deepEqual(r.packages.map(p => p.name).sort(), ["@ws/lib", "@ws/server", "d"]);
  assert.equal(r.packages.filter(p => p.name === "@ws/lib").length, 1);
  assert.equal(r.packages.find(p => p.name === "@ws/lib").dir, fs.realpathSync(path.join(repo, "packages/lib")));
});

test("optional packages: taken when installed and made for this platform, left out otherwise", t => {
  const repo = writeTree(tempDir(t), {
    "apps/server/package.json": pkg("server", { optionalDependencies: { "plat-here": "*", "plat-other": "*", "plat-not-arm": "*", missing: "*" } }),
    "node_modules/plat-here/package.json": pkg("plat-here", { os: ["win32"], cpu: ["x64"] }),
    "node_modules/plat-other/package.json": pkg("plat-other", { os: ["darwin"], cpu: ["arm64"] }),
    "node_modules/plat-not-arm/package.json": pkg("plat-not-arm", { cpu: ["!x64"] })
  });
  const r = dependencyClosure({ roots: [{ dir: path.join(repo, "apps/server") }], ...here });
  assert.deepEqual(names(r), ["plat-here@1.0.0"]);
  const why = Object.fromEntries(r.leftOut.map(l => [l.name, l.reason]));
  assert.match(why["plat-other"], /another platform \(darwin, arm64\)/);
  assert.match(why["plat-not-arm"], /another platform/);
  assert.match(why.missing, /^not installed/);
});

test("a missing dependency stops the closure with a sentence that says what to do", t => {
  const repo = writeTree(tempDir(t), {
    "apps/server/package.json": pkg("server", { dependencies: { a: "*" } }),
    "node_modules/a/package.json": pkg("a", { dependencies: { gone: "*" } })
  });
  assert.throws(() => dependencyClosure({ roots: [{ dir: path.join(repo, "apps/server") }], ...here }), /a needs gone, which is not installed\. Run npm ci/);
});

test("leaveOut takes a package out with everything only it brings", t => {
  const repo = writeTree(tempDir(t), {
    "apps/server/package.json": pkg("server", { dependencies: { sdk: "*", shared: "*" } }),
    "node_modules/sdk/package.json": pkg("sdk", { optionalDependencies: { "sdk-program-win32-x64": "*", "sdk-program-linux-x64": "*" } }),
    "node_modules/sdk-program-win32-x64/package.json": pkg("sdk-program-win32-x64", { os: ["win32"], dependencies: { "only-program": "*", shared: "*" } }),
    "node_modules/only-program/package.json": pkg("only-program"),
    "node_modules/shared/package.json": pkg("shared")
  });
  const leaveOut = name => (/^sdk-program-/.test(name) ? "the big program" : null);
  const r = dependencyClosure({ roots: [{ dir: path.join(repo, "apps/server") }], leaveOut, ...here });
  assert.deepEqual(names(r), ["sdk@1.0.0", "shared@1.0.0"]);
  const out = r.leftOut.find(l => l.name === "sdk-program-win32-x64");
  assert.equal(out.reason, "the big program");
  // The one for another platform is reported as not installed, not as left out on purpose.
  assert.match(r.leftOut.find(l => l.name === "sdk-program-linux-x64").reason, /^not installed/);

  const all = dependencyClosure({ roots: [{ dir: path.join(repo, "apps/server") }], ...here });
  assert.deepEqual(names(all), ["only-program@1.0.0", "sdk-program-win32-x64@1.0.0", "sdk@1.0.0", "shared@1.0.0"]);
});

test("peers are not followed; the installed ones nothing else brings are reported", t => {
  const repo = writeTree(tempDir(t), {
    "apps/server/package.json": pkg("server", { dependencies: { a: "*", z: "*" } }),
    "node_modules/a/package.json": pkg("a", {
      peerDependencies: { p: "*", z: "*", absent: "*", opt: "*" },
      peerDependenciesMeta: { opt: { optional: true } }
    }),
    "node_modules/p/package.json": pkg("p", { version: "3.1.0", dependencies: { "p-dep": "*" } }),
    "node_modules/p-dep/package.json": pkg("p-dep"),
    "node_modules/opt/package.json": pkg("opt"),
    "node_modules/z/package.json": pkg("z")
  });
  const r = dependencyClosure({ roots: [{ dir: path.join(repo, "apps/server") }], ...here });
  assert.deepEqual(names(r), ["a@1.0.0", "z@1.0.0"]);
  assert.deepEqual(r.peers.map(p => `${p.name}@${p.version}${p.optional ? " optional" : ""}`).sort(), ["opt@1.0.0 optional", "p@3.1.0"]);
});

test("a cycle ends", t => {
  const repo = writeTree(tempDir(t), {
    "apps/server/package.json": pkg("server", { dependencies: { a: "*" } }),
    "node_modules/a/package.json": pkg("a", { dependencies: { b: "*" } }),
    "node_modules/b/package.json": pkg("b", { dependencies: { a: "*" } })
  });
  const r = dependencyClosure({ roots: [{ dir: path.join(repo, "apps/server") }], ...here });
  assert.deepEqual(names(r), ["a@1.0.0", "b@1.0.0"]);
});

test("fitsPlatform follows npm's os, cpu and libc rules", () => {
  assert.equal(fitsPlatform({}, here), true);
  assert.equal(fitsPlatform({ os: ["win32", "darwin"] }, here), true);
  assert.equal(fitsPlatform({ os: ["!win32"] }, here), false);
  assert.equal(fitsPlatform({ os: "win32", cpu: "arm64" }, here), false);
  assert.equal(fitsPlatform({ libc: ["musl"] }, here), true, "libc means nothing off Linux");
  assert.equal(fitsPlatform({ os: ["linux"], libc: ["musl"] }, { platform: "linux", arch: "x64", libc: "glibc" }), false);
  assert.equal(fitsPlatform({ os: ["linux"], libc: ["glibc"] }, { platform: "linux", arch: "x64", libc: "glibc" }), true);
});

test("stagedPathOf puts workspaces where the stage keeps them and npm packages at their node_modules path", t => {
  const repo = tempDir(t);
  const out = path.join(repo, "..", "stage-out");
  const workspaces = [
    { from: path.join(repo, "apps/server"), to: path.join(out, "apps/server") },
    { from: path.join(repo, "packages/lib"), to: path.join(out, "node_modules/@ws/lib") }
  ];
  const at = dir => path.relative(out, stagedPathOf(dir, { repo, out, workspaces })).split(path.sep).join("/");
  assert.equal(at(path.join(repo, "apps/server")), "apps/server");
  assert.equal(at(path.join(repo, "packages/lib/node_modules/x")), "node_modules/@ws/lib/node_modules/x");
  assert.equal(at(path.join(repo, "node_modules/a/node_modules/c")), "node_modules/a/node_modules/c");
  assert.throws(() => stagedPathOf(path.join(repo, "..", "elsewhere/node_modules/a"), { repo, out, workspaces }), /outside the repo's node_modules/);
  assert.throws(() => stagedPathOf(path.join(repo, "tools/a"), { repo, out, workspaces }), /outside the repo's node_modules/);
});
