// The real program (node apps/server/src/index.mjs), run as separate
// processes on one data folder: the first writes <data folder>/run.json once
// it listens; a second one refuses to start (exit code 20, one line naming the
// first one's port) and leaves the file alone; once the first has been killed
// the file is stale and the next start replaces it; a clean stop removes it.
// Two started at the same moment on a new data folder: one runs, the other
// refuses (run.lock closes the gap between checking run.json and writing it).
//
// Run: node --test "apps/server/test/integration/one-server-per-folder.test.mjs"
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { request, tempDir, removeDir, cleanEnv, until, sleep } from "./helpers.mjs";
import { proofFor } from "../../src/core/runfile.mjs";

const INDEX = fileURLToPath(new URL("../../src/index.mjs", import.meta.url));

const started = [];
const dataDir = tempDir("jh-one-");
const raceDir = tempDir("jh-race-");
after(async () => {
  for (const p of started) {
    if (p.child.exitCode === null && p.child.signalCode === null) {
      p.child.kill();
      await p.exited;
    }
  }
  removeDir(dataDir);
  removeDir(raceDir);
});

/** Start the program on a data folder (the shared one unless given) and port 0. → { child, exited, output(), port } once it runs or ends. */
async function start(dir = dataDir) {
  const child = spawn(process.execPath, [INDEX], {
    env: cleanEnv({ JOB_HOUND_DATA_DIR: dir, JOB_HOUND_PORT: "0", JOB_HOUND_EXIT_WITH_PARENT: "1" }),
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true
  });
  let out = "";
  let err = "";
  child.stdout.setEncoding("utf8").on("data", d => { out += d; });
  child.stderr.setEncoding("utf8").on("data", d => { err += d; });
  child.stdin.on("error", () => {});
  const p = { child, exited: once(child, "exit"), out: () => out, err: () => err, port: 0 };
  started.push(p);
  await until(() => out.includes("Job Hound is running at") || child.exitCode !== null, "the program to start or end", 30000);
  if (child.exitCode === null) p.port = Number(/127\.0\.0\.1:(\d+)/.exec(out)[1]);
  return p;
}

const runFile = () => path.join(dataDir, "run.json");
const readRun = () => JSON.parse(fs.readFileSync(runFile(), "utf8"));

test("one server per data folder, as separate processes", async () => {
  // 1. The first server writes run.json, and proves itself with it.
  const first = await start();
  assert.ok(first.port, first.out() + first.err());
  const saved = readRun();
  assert.equal(saved.port, first.port);
  assert.equal(saved.pid, first.child.pid);
  const nonce = "a1b2c3d4".repeat(8);
  const health = await request(first.port, "GET", `/api/health?proof=${nonce}`);
  assert.equal(health.json.proof, proofFor(saved.secret, nonce));
  assert.ok(!first.out().includes(saved.secret) && !first.err().includes(saved.secret), "the secret is in none of its output");

  // 2. A second one on the same folder refuses, with exit code 20 and one line.
  const before = fs.readFileSync(runFile(), "utf8");
  const second = await start();
  const [code] = await second.exited;
  assert.equal(code, 20, second.out() + second.err());
  const lines = second.err().trim().split(/\r?\n/);
  assert.equal(lines.length, 1, second.err());
  assert.match(lines[0], new RegExp(`already running on this data folder.*127\\.0\\.0\\.1:${first.port}\\. Run npm run open -- --data-dir "[^"]+" to open it`));
  assert.equal(second.out(), "");
  assert.equal(fs.readFileSync(runFile(), "utf8"), before, "the first server's file is untouched");
  assert.equal((await request(first.port, "GET", "/api/health")).status, 200);

  // 3. Killed outright, the first leaves its file behind: stale, so the next start replaces it.
  first.child.kill();
  await first.exited;
  assert.ok(fs.existsSync(runFile()));
  const t = Date.now();
  const third = await start();
  assert.ok(third.port, third.out() + third.err());
  assert.ok(Date.now() - t < 20000);
  const replaced = readRun();
  assert.equal(replaced.port, third.port);
  assert.equal(replaced.pid, third.child.pid);
  assert.notEqual(replaced.secret, saved.secret);

  // 4. A clean stop (here: the parent's pipe closing) removes it, and lets go
  // of the data folder.
  assert.ok(fs.existsSync(path.join(dataDir, "run.lock")));
  third.child.stdin.end();
  const [thirdCode] = await Promise.race([third.exited, sleep(20000).then(() => [null])]);
  assert.equal(thirdCode, 0, third.out() + third.err());
  assert.equal(fs.existsSync(runFile()), false);
  assert.equal(fs.existsSync(path.join(dataDir, "run.lock")), false);
});

test("two servers started at the same moment on one data folder: one runs, the other refuses and names its port", async () => {
  const both = await Promise.all([start(raceDir), start(raceDir)]);
  const running = both.filter(p => p.port);
  const refused = both.filter(p => !p.port);
  const said = both.map((p, i) => `#${i} exit ${p.child.exitCode}: ${p.out()}${p.err()}`).join("\n");
  assert.equal(running.length, 1, said);
  assert.equal(refused.length, 1, said);
  const [winner] = running;
  const [loser] = refused;
  const [code] = await loser.exited;
  assert.equal(code, 20, said);
  assert.match(loser.err().trim(), new RegExp(`already running on this data folder.*127\\.0\\.0\\.1:${winner.port}\\. Run npm run open -- --data-dir "[^"]+" to open it`), said);
  const saved = JSON.parse(fs.readFileSync(path.join(raceDir, "run.json"), "utf8"));
  assert.equal(saved.port, winner.port);
  assert.equal(saved.pid, winner.child.pid);
  winner.child.stdin.end();
  const [winnerCode] = await Promise.race([winner.exited, sleep(20000).then(() => [null])]);
  assert.equal(winnerCode, 0, winner.out() + winner.err());
});
