// The slow one: stage the real repo into a temporary folder, prove the copy
// runs on its own (--check), then stage again and see that nothing changes.
// Set JOB_HOUND_SKIP_SLOW=1 to skip it.
//
// Also, fast: how the check (and the desktop's verify scripts) prove to a
// server that they are this computer's own program. The server answers
// "where is your data" only to a caller that sends the header made from the
// data folder's key and the running server's run.json.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { createLocalKey } from "../../server/src/core/local-key.mjs";
import { newSecret, runIdFor } from "../../server/src/core/runfile.mjs";
import { programHeader, runFileNames } from "../scripts/lib/check.mjs";
import { filesUnder } from "./helpers.mjs";

const run = promisify(execFile);
const script = fileURLToPath(new URL("../scripts/stage.mjs", import.meta.url));
const SKIP = process.env.JOB_HOUND_SKIP_SLOW === "1"
  ? "JOB_HOUND_SKIP_SLOW=1: the real stage and its --check run are skipped"
  : false;

const tempFolder = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jh-stage-key-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
};
const writeRun = (dir, port, secret = newSecret()) => {
  fs.writeFileSync(path.join(dir, "run.json"), JSON.stringify({ port, pid: process.pid, secret, startedAt: new Date().toISOString() }));
  return secret;
};

test("the program header: none without the data folder's key file and a run.json naming the port", t => {
  const dir = tempFolder(t);
  assert.deepEqual(programHeader(dir, 18101), {}, "nothing in the folder");
  createLocalKey({ root: dir });
  assert.deepEqual(programHeader(dir, 18101), {}, "a key, but no run.json");
  writeRun(dir, 18102);
  assert.deepEqual(programHeader(dir, 18101), {}, "run.json names another port");
  assert.deepEqual(programHeader(path.join(dir, "missing"), 18102), {}, "a folder that is not there");
});

test("the program header is the one the server accepts, for that port and that run only", t => {
  const dir = tempFolder(t);
  const key = createLocalKey({ root: dir });
  const secret = writeRun(dir, 18103);
  const header = programHeader(dir, 18103);
  assert.deepEqual(Object.keys(header), ["X-Job-Hound-Local"]);
  const value = header["X-Job-Hound-Local"];
  assert.match(value, /^1\.\d+\.[0-9a-f]{64}$/);
  assert.equal(key.headerOk(value, 18103, runIdFor(secret)), true, "this port, this run");
  assert.equal(key.headerOk(value, 18104, runIdFor(secret)), false, "another port");
  assert.equal(key.headerOk(value, 18103, runIdFor(newSecret())), false, "the next run of the server");
});

test("runFileNames waits for run.json to name the port, and gives up after its time", async t => {
  const dir = tempFolder(t);
  assert.equal(await runFileNames(dir, 18105, 300), false, "no run.json");
  writeRun(dir, 18106);
  assert.equal(await runFileNames(dir, 18105, 300), false, "run.json names another port");
  const waiting = runFileNames(dir, 18105, 5000);
  setTimeout(() => writeRun(dir, 18105), 300);
  const t0 = Date.now();
  assert.equal(await waiting, true, "written while it waits");
  assert.ok(Date.now() - t0 < 4000, "it does not wait out the whole time");
});

test("the real stage runs on its own from a temporary copy (stage.mjs --check)", { skip: SKIP, timeout: 9 * 60 * 1000 }, async t => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "jh-stage-test-"));
  t.after(() => fs.rmSync(out, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

  let first;
  try {
    first = await run(process.execPath, [script, "--out", out, "--check", "--quiet"], { timeout: 8 * 60 * 1000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  } catch (e) {
    assert.fail(`stage.mjs --check failed (exit code ${e.code}):\n${e.stdout}\n${e.stderr}`);
  }
  assert.match(first.stdout, /Check passed: (\d+) of \1\./, first.stdout);
  assert.match(first.stdout, /pass {2}GET \/api\/health answered \d+ ms after the start \(app job-hound, api 2\)/);
  assert.match(first.stdout, /pass {2}the server keeps its data in the temporary data folder/, "health read with the program header names the data folder");
  assert.match(first.stdout, /pass {2}the Claude agent SDK loads from the copy/, "the SDK imports without its program");
  assert.match(first.stdout, /pass {2}MCP helper browser answered "initialize"/);
  assert.match(first.stdout, /pass {2}MCP helper job_hound answered "initialize"/);

  const record = JSON.parse(fs.readFileSync(path.join(out, "staged.json"), "utf8"));
  assert.equal(record.withClaude, false);
  assert.deepEqual(record.flags, []);
  assert.equal(record.platform, process.platform);
  assert.equal(record.arch, process.arch);
  assert.equal(record.node.version, process.version);
  assert.ok(!record.packages.some(p => /^@anthropic-ai\/claude-agent-sdk-(darwin|linux|win32)-/.test(p.name)), "the Claude program is left out by default");
  assert.ok(record.packages.some(p => p.name === "@anthropic-ai/claude-agent-sdk"), "the SDK itself ships");
  assert.ok(!JSON.stringify(record).includes(out) && !JSON.stringify(record).includes(JSON.stringify(out).slice(1, -1)), "staged.json holds no absolute path");
  assert.ok(fs.statSync(path.join(out, "THIRD-PARTY-LICENSES.txt")).size > 1000);
  assert.ok(!fs.existsSync(path.join(out, "desktop")), "the spike's preload folder is gone");

  // Staging again gives the same tree. (Only a source file edited in the
  // meantime may be copied again, so the counts are not asserted to be zero.)
  const before = filesUnder(out);
  const second = await run(process.execPath, [script, "--out", out], { timeout: 5 * 60 * 1000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  const counts = / (\d+) copied, (\d+) written, (\d+) unchanged, (\d+) removed;/.exec(second.stdout);
  assert.ok(counts, second.stdout);
  assert.equal(Number(counts[4]), 0, "nothing removed");
  assert.ok(Number(counts[3]) > before.length * 0.95, `almost everything unchanged: ${counts[0]}`);
  assert.deepEqual(filesUnder(out), before);
});
