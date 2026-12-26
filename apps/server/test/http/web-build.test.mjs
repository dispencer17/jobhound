// http/web-build.mjs: the build number of the web app being served, read from
// the app's own version.js. Made-up web folders in a temporary folder.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readWebBuild } from "../../src/http/web-build.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "jh-web-build-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

function webFolder(name, versionJs) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, "js"), { recursive: true });
  if (versionJs !== undefined) fs.writeFileSync(path.join(dir, "js", "version.js"), versionJs);
  return dir;
}

test("the number version.js gives, and the new one once the file is replaced", async () => {
  const dir = webFolder("app", '// note\nexport const PRODUCT_VERSION = "0.1.0";\nexport const APP_BUILD = "41";\nexport const APP_DATE = "2026-01-02";\n');
  assert.equal(await readWebBuild(dir), "41");
  assert.equal(await readWebBuild(`  ${dir} `), "41", "as the static files find the folder");
  webFolder("app", 'export const PRODUCT_VERSION = "0.1.0";\r\nexport const APP_BUILD = "42";\r\n');
  assert.equal(await readWebBuild(dir), "42", "an update replaces the file while nothing else changes, not even the version");
});

test("nothing when there is no web folder, no version.js, or no plain number in it", async () => {
  for (const none of ["", undefined, null, path.join(root, "not-there"), webFolder("bare")]) assert.equal(await readWebBuild(none), "", String(none));
  for (const [i, text] of ["", 'export const APP_BUILD = "x1";', "export const APP_BUILD = build();", '// export const APP_BUILD = "7";', `export const APP_BUILD = "${"9".repeat(40)}";`].entries()) {
    assert.equal(await readWebBuild(webFolder(`odd${i}`, text)), "", text);
  }
});
