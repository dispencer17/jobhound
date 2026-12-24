// The tests clean up after themselves: a test file that starts the proxy
// leaves none of its own folders in the temp folder once it ends.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("a test file that starts the proxy leaves no folder of its own in the temp folder", { timeout: 120000 }, () => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "jh-leftovers-")));
  try {
    const env = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp };
    delete env.NODE_TEST_CONTEXT;              // a test run of its own, not a part of this one
    const file = fileURLToPath(new URL("./proxy.test.mjs", import.meta.url));
    const r = spawnSync(process.execPath, ["--test", "--test-name-pattern=passes initialize through", file], { env, encoding: "utf8", timeout: 100000 });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /pass 1/, "the proxy test ran");
    assert.deepEqual(readdirSync(temp).filter(name => name.startsWith("jh-gate")), []);
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});
