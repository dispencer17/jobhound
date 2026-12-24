// The real program (node apps/server/src/index.mjs) as its own process, the
// way the desktop shell starts it: a pipe for stdin that the shell holds open
// and never writes to. With JOB_HOUND_EXIT_WITH_PARENT=1 (or
// --exit-with-parent) the pipe closing is the server's sign to stop, through
// its normal shutdown. Without it, stdin means nothing to the server: closed,
// never connected, or the null device, it keeps running.
//
// Each program gets a temp data folder and port 0 (the address is read from
// the line it prints), and is stopped by the test if it is still running.
//
// Run: node --test "apps/server/test/integration/exit-with-parent.test.mjs"
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

import { request, tempDir, removeDir, cleanEnv, until, sleep } from "./helpers.mjs";

const INDEX = fileURLToPath(new URL("../../src/index.mjs", import.meta.url));

const started = [];
after(async () => {
  for (const p of started) {
    if (p.child.exitCode === null && p.child.signalCode === null) {
      p.child.kill();
      await p.exited;
    }
    removeDir(p.dataDir);
  }
});

/**
 * Start the program and wait until it says it is running and health answers.
 * → { child, port, output(), exited }
 */
async function startServer({ args = [], env = {}, stdin = "pipe" } = {}) {
  const dataDir = tempDir("jh-parent-");
  const child = spawn(process.execPath, [INDEX, ...args], {
    env: cleanEnv({ JOB_HOUND_DATA_DIR: dataDir, JOB_HOUND_PORT: "0", ...env }),
    stdio: [stdin, "pipe", "pipe"], windowsHide: true
  });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", d => { output += d; });
  child.stderr.setEncoding("utf8").on("data", d => { output += d; });
  child.stdin?.on("error", () => {});
  const exited = once(child, "exit");
  const p = { child, dataDir, exited, output: () => output, port: 0 };
  started.push(p);
  await until(() => output.includes("Job Hound is running at") || child.exitCode !== null, "the program to say it is running", 20000);
  assert.equal(child.exitCode, null, `it stopped instead of starting:\n${output}`);
  p.port = Number(/127\.0\.0\.1:(\d+)/.exec(output)[1]);
  const health = await request(p.port, "GET", "/api/health");
  assert.equal(health.status, 200, health.text);
  assert.equal(health.json.ok, true);
  return p;
}

/** Wait up to `ms` for the process to end → [code, signal], or null if it is still running. */
async function exitWithin(p, ms) {
  return Promise.race([p.exited, sleep(ms).then(() => null)]);
}

/** Still running and still answering. */
async function stillServing(p) {
  assert.equal(p.child.exitCode, null, p.output());
  assert.equal((await request(p.port, "GET", "/api/health")).status, 200);
}

describe("JOB_HOUND_EXIT_WITH_PARENT=1: the program stops when its stdin closes", () => {
  for (const [label, opts] of [
    ["set by the environment variable", { env: { JOB_HOUND_EXIT_WITH_PARENT: "1" } }],
    ["set by --exit-with-parent", { args: ["--exit-with-parent"] }]
  ]) {
    test(label, async () => {
      const p = await startServer(opts);
      // It does not stop on its own while the pipe is open.
      await sleep(300);
      await stillServing(p);
      const closedAt = Date.now();
      p.child.stdin.end();
      const result = await exitWithin(p, 8000);
      const took = Date.now() - closedAt;
      assert.ok(result, `still running 8 s after its stdin closed:\n${p.output()}`);
      assert.deepEqual(result, [0, null], p.output());
      assert.ok(took < 5000, `took ${took} ms to stop`);
      assert.match(p.output(), /Job Hound is closing…/);
      await assert.rejects(request(p.port, "GET", "/api/health"), /ECONNREFUSED|ECONNRESET|socket hang up/);
    });
  }

  test("the parent going away without closing anything (its end of the pipe destroyed) stops it too", async () => {
    const p = await startServer({ env: { JOB_HOUND_EXIT_WITH_PARENT: "1" } });
    p.child.stdin.destroy();
    const result = await exitWithin(p, 8000);
    assert.deepEqual(result, [0, null], p.output());
    assert.match(p.output(), /Job Hound is closing…/);
  });
});

describe("without the flag stdin means nothing to the program", () => {
  test("closing its stdin pipe does not stop it", async () => {
    const p = await startServer();
    p.child.stdin.end();
    assert.equal(await exitWithin(p, 1500), null, `it stopped when its stdin closed:\n${p.output()}`);
    await stillServing(p);
    assert.doesNotMatch(p.output(), /closing/);
    p.child.kill();
    await p.exited;
  });

  test("started with stdin not connected (the null device) it keeps running", async () => {
    const p = await startServer({ stdin: "ignore" });
    assert.equal(await exitWithin(p, 1500), null, `it stopped by itself:\n${p.output()}`);
    await stillServing(p);
    p.child.kill();
    await p.exited;
  });

  test("JOB_HOUND_EXIT_WITH_PARENT=0 is the same as not set", async () => {
    const p = await startServer({ env: { JOB_HOUND_EXIT_WITH_PARENT: "0" } });
    p.child.stdin.end();
    assert.equal(await exitWithin(p, 1500), null, p.output());
    await stillServing(p);
    p.child.kill();
    await p.exited;
  });
});
