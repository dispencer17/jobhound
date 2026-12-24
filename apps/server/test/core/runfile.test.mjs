// core/runfile.mjs: <data folder>/run.json, which says which server runs on
// a data folder and holds the secret it proves that with. The desktop app
// attaches only to a server that proves it (a loopback port is shared by every
// account on the computer), and a second server on the same data folder
// refuses to start.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import {
  RUN_FILE, LOCK_FILE, newSecret, proofFor, readRunFile, provesItself, createRunFile, pidAlive
} from "../../src/core/runfile.mjs";

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
const newDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "jh-run-")); dirs.push(d); return d; };

const HEX64 = /^[0-9a-f]{64}$/;
const SECRET = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const NONCE = "0123456789abcdef0123456789abcdef";
// Worked out with Node's crypto (and shared with the desktop app's own tests:
// apps/desktop/test/fixtures/server-identity.json).
const PROOF = "66fc66f2575a06af5f464345a49885beccb7cf1f922c7d126d3fe36c31683e0c";

const T = new Date("2026-12-17T09:30:00.000Z");

/** A stand-in for a server's health route: answers ?proof= with `answer(nonce)`. */
async function healthServer(answer, { silent = false } = {}) {
  const asked = [];
  const sockets = new Set();
  const s = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    asked.push({ path: url.pathname, nonce: url.searchParams.get("proof"), host: req.headers.host });
    if (silent) return; // never answers
    const body = { ok: true, app: "job-hound", api: 1 };
    const p = answer(url.searchParams.get("proof"));
    if (p !== undefined) body.proof = p;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  s.on("connection", c => { sockets.add(c); c.on("close", () => sockets.delete(c)); });
  await new Promise(resolve => s.listen({ host: "127.0.0.1", port: 0 }, resolve));
  return {
    port: s.address().port, asked,
    close: () => new Promise(resolve => { for (const c of sockets) c.destroy(); s.close(() => resolve()); })
  };
}

function writeRaw(root, value) {
  fs.writeFileSync(path.join(root, RUN_FILE), typeof value === "string" ? value : JSON.stringify(value));
}

describe("the secret and the proof", () => {
  test("a secret is 32 random bytes as 64 hex characters, new each time", () => {
    const a = newSecret();
    const b = newSecret();
    assert.match(a, HEX64);
    assert.match(b, HEX64);
    assert.notEqual(a, b);
  });

  test("the proof is hex(HMAC-SHA256(the secret's bytes, the nonce's text))", () => {
    assert.equal(proofFor(SECRET, NONCE), PROOF);
    const expected = crypto.createHmac("sha256", Buffer.from(SECRET, "hex")).update(NONCE.toUpperCase(), "ascii").digest("hex");
    assert.equal(proofFor(SECRET, NONCE.toUpperCase()), expected, "the nonce is used as sent, upper case included");
    assert.notEqual(proofFor(SECRET, NONCE.toUpperCase()), PROOF);
  });

  test("a nonce of 32 to 128 hex characters gets a proof; anything else gets none", () => {
    assert.match(proofFor(SECRET, "a".repeat(32)), HEX64);
    assert.match(proofFor(SECRET, "a".repeat(128)), HEX64);
    for (const bad of [undefined, null, 7, "", "a".repeat(31), "a".repeat(129), `${NONCE.slice(1)}g`, ` ${NONCE}`, `${NONCE}\n`, `0x${NONCE}`, ["a".repeat(32)]]) {
      assert.equal(proofFor(SECRET, bad), null, JSON.stringify(bad));
    }
  });

  test("without a usable secret there is no proof", () => {
    for (const bad of [undefined, "", "abc", SECRET.toUpperCase().slice(2), SECRET.slice(2), `${SECRET}00`]) {
      assert.equal(proofFor(bad, NONCE), null, JSON.stringify(bad));
    }
  });

  test("pidAlive: this process is, a process that ended is not", async () => {
    assert.equal(pidAlive(process.pid), true);
    assert.equal(pidAlive(0), false);
    assert.equal(pidAlive(-1), false);
    assert.equal(pidAlive(2 ** 31), false);
    // A real process, waited for: the stale-file rule depends on this answer.
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });
    const pid = child.pid;
    assert.ok(Number.isInteger(pid) && pid > 0);
    await once(child, "exit");
    assert.equal(pidAlive(pid), false, `process ${pid} has ended`);
  });
});

describe("writing and removing run.json", () => {
  test("write(port) puts port, pid, secret and startedAt in <data folder>/run.json, and nothing else", async () => {
    const root = newDir();
    const claim = createRunFile(root, { pid: 4242, now: () => T });
    assert.equal(claim.file, path.join(root, RUN_FILE));
    await claim.write(8787);
    const saved = JSON.parse(fs.readFileSync(claim.file, "utf8"));
    assert.deepEqual(Object.keys(saved).sort(), ["pid", "port", "secret", "startedAt"]);
    assert.equal(saved.port, 8787);
    assert.equal(saved.pid, 4242);
    assert.match(saved.secret, HEX64);
    assert.equal(saved.startedAt, T.toISOString());
    // Written whole, through a temporary file that is gone afterwards.
    assert.deepEqual(fs.readdirSync(root), [RUN_FILE]);
    // Its proofs are made with the secret in the file.
    assert.equal(claim.prove(NONCE), proofFor(saved.secret, NONCE));
    assert.equal(claim.prove("not a nonce"), null);
  });

  test("on macOS and Linux only its owner may read it (mode 0600)", { skip: process.platform === "win32" && "Windows: the user's own AppData folder keeps other accounts out" }, async () => {
    const root = newDir();
    const claim = createRunFile(root);
    await claim.write(8787);
    assert.equal(fs.statSync(claim.file).mode & 0o777, 0o600);
  });

  test("the claim never shows its secret: not as a property, not in JSON", async () => {
    const root = newDir();
    const claim = createRunFile(root);
    await claim.write(8787);
    const { secret } = JSON.parse(fs.readFileSync(claim.file, "utf8"));
    assert.ok(!JSON.stringify(claim).includes(secret));
    assert.ok(!Object.values(claim).some(v => v === secret));
  });

  test("a file left by an earlier server is replaced", async () => {
    const root = newDir();
    writeRaw(root, { port: 1, pid: 1, secret: SECRET, startedAt: "x" });
    const claim = createRunFile(root, { pid: 77 });
    await claim.write(9000);
    const saved = readRunFile(root);
    assert.equal(saved.port, 9000);
    assert.equal(saved.pid, 77);
    assert.notEqual(saved.secret, SECRET);
  });

  // Windows refuses to rename over a file that another program has open, even
  // only to read it (EPERM), and the desktop app reads run.json each time it
  // asks its server for a proof. A left-over run.json is common there (a kill,
  // a crash, a shutdown that ended the server before it cleaned up).
  test("a left-over run.json that another program has open for a moment is still replaced", async () => {
    const root = newDir();
    writeRaw(root, { port: 1, pid: 1, secret: SECRET, startedAt: "x" });
    const reader = fs.openSync(path.join(root, RUN_FILE), "r");
    const closed = new Promise(resolve => setTimeout(() => { fs.closeSync(reader); resolve(); }, 200));
    try {
      const claim = createRunFile(root, { pid: 77 });
      await claim.write(9000);
      assert.equal(readRunFile(root)?.port, 9000);
      assert.deepEqual(fs.readdirSync(root), [RUN_FILE], "no temporary file is left");
    } finally { await closed; }
  });

  test("one held open for longer than the retries is removed and the new one put in its place", async () => {
    const root = newDir();
    writeRaw(root, { port: 1, pid: 1, secret: SECRET, startedAt: "x" });
    const reader = fs.openSync(path.join(root, RUN_FILE), "r");
    try {
      const claim = createRunFile(root, { pid: 77, retryMs: 50 });
      await claim.write(9000);
      assert.equal(readRunFile(root)?.port, 9000);
      assert.deepEqual(fs.readdirSync(root), [RUN_FILE]);
    } finally { fs.closeSync(reader); }
  });

  test("a write that cannot be done throws, and leaves no temporary file", async () => {
    const root = newDir();
    // run.json is a folder here: nothing can be renamed over it.
    fs.mkdirSync(path.join(root, RUN_FILE));
    fs.writeFileSync(path.join(root, RUN_FILE, "x"), "");
    const claim = createRunFile(root, { retryMs: 50 });
    await assert.rejects(claim.write(9000));
    assert.deepEqual(fs.readdirSync(root), [RUN_FILE]);
  });

  test("remove() deletes the file only while it still holds this server's secret", async () => {
    const root = newDir();
    const mine = createRunFile(root);
    await mine.write(8787);
    assert.equal(mine.remove(), true);
    assert.equal(fs.existsSync(mine.file), false);
    assert.equal(mine.remove(), false, "nothing to remove the second time, and no error");

    // Another server on the same folder replaced it meanwhile: it is theirs now.
    await mine.write(8787);
    const theirs = createRunFile(root);
    await theirs.write(8788);
    const before = fs.readFileSync(mine.file, "utf8");
    assert.equal(mine.remove(), false);
    assert.equal(fs.readFileSync(mine.file, "utf8"), before);
    // A file that is not a run file at all is not this server's either.
    writeRaw(root, "garbage");
    assert.equal(mine.remove(), false);
    assert.equal(fs.readFileSync(mine.file, "utf8"), "garbage");
  });
});

describe("reading run.json", () => {
  test("a missing, broken or odd file is no run file", () => {
    const root = newDir();
    assert.equal(readRunFile(root), null);
    const good = { port: 8787, pid: 1234, secret: SECRET, startedAt: T.toISOString() };
    writeRaw(root, good);
    assert.deepEqual(readRunFile(root), good);
    writeRaw(root, `\ufeff${JSON.stringify(good)}`);
    assert.deepEqual(readRunFile(root), good, "a byte order mark is tolerated");
    for (const bad of [
      "", "{", "[]", "null", "8787",
      { ...good, port: 0 }, { ...good, port: 65536 }, { ...good, port: "8787" }, { ...good, port: 87.5 },
      { ...good, pid: 0 }, { ...good, pid: -3 }, { ...good, pid: "1234" },
      { ...good, secret: SECRET.slice(2) }, { ...good, secret: SECRET.toUpperCase() }, { ...good, secret: 5 },
      { port: 8787, pid: 1234 }
    ]) {
      writeRaw(root, bad);
      assert.equal(readRunFile(root), null, JSON.stringify(bad));
    }
  });
});

describe("is another server running on this data folder?", () => {
  test("no run.json: no", async () => {
    assert.equal(await createRunFile(newDir()).running(), null);
  });

  test("a server that proves itself with the file's secret: yes, on the port the file names", async () => {
    const root = newDir();
    const server = await healthServer(nonce => proofFor(SECRET, nonce));
    try {
      writeRaw(root, { port: server.port, pid: process.ppid, secret: SECRET, startedAt: T.toISOString() });
      const found = await createRunFile(root).running();
      assert.deepEqual(found, { port: server.port });
      // It asked with a fresh nonce of 64 hex characters, as this computer.
      assert.equal(server.asked.length, 1);
      assert.equal(server.asked[0].path, "/api/health");
      assert.match(server.asked[0].nonce, HEX64);
      assert.equal(server.asked[0].host, `127.0.0.1:${server.port}`);
      await createRunFile(root).running();
      assert.notEqual(server.asked[1].nonce, server.asked[0].nonce, "a new nonce each time");
    } finally { await server.close(); }
  });

  test("a wrong proof, no proof, or no answer at all: the file is stale", async () => {
    const offByOne = nonce => { const p = proofFor(SECRET, nonce); return p.slice(0, -1) + (p.at(-1) === "0" ? "1" : "0"); };
    for (const answer of [() => proofFor(newSecret(), NONCE), () => undefined, () => "zz", () => 42, offByOne]) {
      const root = newDir();
      const server = await healthServer(answer);
      try {
        writeRaw(root, { port: server.port, pid: process.ppid, secret: SECRET, startedAt: "" });
        assert.equal(await createRunFile(root).running(), null, String(answer));
        assert.equal(server.asked.length, 1);
      } finally { await server.close(); }
    }
    // A listener that never answers is given the time limit, then taken as stale.
    const root = newDir();
    const silent = await healthServer(() => undefined, { silent: true });
    try {
      writeRaw(root, { port: silent.port, pid: process.ppid, secret: SECRET, startedAt: "" });
      const t = Date.now();
      assert.equal(await createRunFile(root, { timeoutMs: 300 }).running(), null);
      assert.ok(Date.now() - t < 2000, `${Date.now() - t} ms`);
    } finally { await silent.close(); }
  });

  test("a file whose process has ended, or that names this very process, is stale without asking", async () => {
    const server = await healthServer(nonce => proofFor(SECRET, nonce));
    try {
      for (const [pid, alive] of [[999999, () => false], [process.pid, () => true]]) {
        const root = newDir();
        writeRaw(root, { port: server.port, pid, secret: SECRET, startedAt: "" });
        assert.equal(await createRunFile(root, { alive }).running(), null, String(pid));
      }
      assert.equal(server.asked.length, 0, "nobody was asked");
    } finally { await server.close(); }
  });

  test("claim() with no other server: this server holds the data folder", async () => {
    const root = newDir();
    const claim = createRunFile(root);
    assert.equal(await claim.claim(), null);
    claim.remove();
  });

  test("claim() and a server that runs on this data folder without holding it: refused, its port named", async () => {
    const root = newDir();
    const server = await healthServer(nonce => proofFor(SECRET, nonce));
    try {
      writeRaw(root, { port: server.port, pid: process.ppid, secret: SECRET, startedAt: "" });
      const claim = createRunFile(root);
      assert.deepEqual(await claim.claim(), { port: server.port, proved: true });
      // Refused: it lets go of the data folder again at once.
      assert.equal(await createRunFile(root, { pid: 5555, waitMs: 0 }).claim().then(c => c?.proved), true);
      assert.equal(fs.existsSync(path.join(root, LOCK_FILE)), false, "no run.lock is left by a refused start");
    } finally { await server.close(); }
  });

  test("provesItself: the same question on its own", async () => {
    const server = await healthServer(nonce => proofFor(SECRET, nonce));
    try {
      assert.equal(await provesItself(server.port, SECRET), true);
      assert.equal(await provesItself(server.port, newSecret()), false);
    } finally { await server.close(); }
    // Nothing listening: no.
    assert.equal(await provesItself(server.port, SECRET, { timeoutMs: 2500 }), false);
  });
});

// Checking run.json and writing it later leaves a gap: two servers started on
// one data folder at the same moment would both find no run.json and both
// start (two schedulers on one database). So claim() first takes a hold on the
// data folder, <data folder>/run.lock, kept for the life of the server.
// Windows: an open with no sharing at all, which the system lets go of however
// the process ends. Elsewhere: a file created only when it is not there,
// naming the process. Both ways are tested here (the second on every system).
describe("one server per data folder: the hold on it (run.lock)", () => {
  const ways = process.platform === "win32" ? [true, false] : [false];
  for (const exclusive of ways) {
    const way = exclusive ? "an exclusive open" : "a pid file";
    // `first` and `second` stand for two server processes: 4242 and 5555.
    const pair = (root, { waitMs = 3000, alive = p => p === 4242 } = {}) => ({
      first: createRunFile(root, { pid: 4242, exclusive, alive }),
      second: createRunFile(root, { pid: 5555, exclusive, alive, waitMs, pollMs: 25 })
    });

    test(`${way}: a second claim waits for the holder to prove itself, then names its port`, async () => {
      const root = newDir();
      const { first, second } = pair(root);
      assert.equal(await first.claim(), null, "the first holds the data folder");
      assert.ok(fs.existsSync(path.join(root, LOCK_FILE)));
      const server = await healthServer(nonce => first.prove(nonce));
      let wrote = null;
      try {
        // The first is still starting: it writes run.json a little later.
        setTimeout(() => { wrote = first.write(server.port); }, 200);
        const t = Date.now();
        assert.deepEqual(await second.claim(), { port: server.port, proved: true });
        assert.ok(Date.now() - t >= 150, `${Date.now() - t} ms`);
        await wrote;
      } finally {
        await server.close();
        first.remove();
      }
      assert.equal(fs.existsSync(path.join(root, LOCK_FILE)), false, "removed when the first stops");
    });

    test(`${way}: a holder that never proves itself: refused all the same, with no port to name`, async () => {
      const root = newDir();
      const { first, second } = pair(root, { waitMs: 200 });
      assert.equal(await first.claim(), null);
      try {
        assert.deepEqual(await second.claim(), { port: null, proved: false });
        // A run.json that names a port but does not prove itself: that port, unproved.
        writeRaw(root, { port: 1, pid: 4242, secret: SECRET, startedAt: "" });
        assert.deepEqual(await second.claim(), { port: 1, proved: false });
      } finally { first.remove(); }
    });

    test(`${way}: once the holder lets go, the next claim takes the data folder`, async () => {
      const root = newDir();
      const { first, second } = pair(root);
      assert.equal(await first.claim(), null);
      first.remove();
      assert.equal(await second.claim(), null);
      // ...and the first cannot take it back while the second holds it.
      const again = createRunFile(root, { pid: 4242, exclusive, alive: () => true, waitMs: 0 });
      assert.deepEqual(await again.claim(), { port: null, proved: false });
      second.remove();
    });

    test(`${way}: a claim that is let go of while another holds the data folder leaves that hold alone`, async () => {
      const root = newDir();
      const { first, second } = pair(root, { waitMs: 0 });
      assert.equal(await first.claim(), null);
      assert.equal((await second.claim()).proved, false);
      second.remove();
      assert.ok(fs.existsSync(path.join(root, LOCK_FILE)), "still the first's");
      const third = createRunFile(root, { pid: 6666, exclusive, alive: p => p === 4242, waitMs: 0 });
      assert.equal((await third.claim()).proved, false, "the first still holds it");
      first.remove();
    });
  }

  test("a pid file whose process has ended, or that names this very process, is taken over", async () => {
    for (const [owner, alive] of [["999999", () => false], [String(process.pid), () => true]]) {
      const root = newDir();
      fs.writeFileSync(path.join(root, LOCK_FILE), `${owner}\n`);
      const claim = createRunFile(root, { exclusive: false, alive, waitMs: 0 });
      assert.equal(await claim.claim(), null, owner);
      assert.equal(fs.readFileSync(path.join(root, LOCK_FILE), "utf8").trim(), String(process.pid));
      claim.remove();
      assert.equal(fs.existsSync(path.join(root, LOCK_FILE)), false);
    }
  });

  test("a pid file that names no process: held while it may be being written, stale once it is old", async () => {
    const root = newDir();
    const lock = path.join(root, LOCK_FILE);
    fs.writeFileSync(lock, "");
    const fresh = createRunFile(root, { exclusive: false, waitMs: 0 });
    assert.equal((await fresh.claim()).proved, false, "just made: another server may be writing its id into it");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    const later = createRunFile(root, { exclusive: false, waitMs: 0 });
    assert.equal(await later.claim(), null);
    later.remove();
  });

  test("on Windows the system lets go of the hold however the holder ends: a killed server leaves nothing that blocks", { skip: process.platform !== "win32" && "the exclusive open is Windows only" }, async () => {
    const root = newDir();
    const script = path.join(newDir(), "hold.mjs");
    const runfile = new URL("../../src/core/runfile.mjs", import.meta.url).href;
    fs.writeFileSync(script, `import { createRunFile } from ${JSON.stringify(runfile)};
const claim = createRunFile(process.argv[2]);
console.log(JSON.stringify(await claim.claim()));
setInterval(() => {}, 1000);
`);
    const child = spawn(process.execPath, [script, root], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const exited = once(child, "exit");
    let said = "";
    child.stderr.setEncoding("utf8").on("data", d => { said += d; });
    try {
      // Its first line, or its end if it fails before it says anything.
      const line = await Promise.race([once(child.stdout.setEncoding("utf8"), "data").then(([d]) => d), exited.then(() => `ended: ${said}`)]);
      assert.equal(line.trim(), "null", "the other process holds the data folder");
      assert.throws(() => fs.readFileSync(path.join(root, LOCK_FILE)), { code: "EBUSY" }, "nobody else can even read run.lock");
      assert.deepEqual(await createRunFile(root, { waitMs: 0 }).claim(), { port: null, proved: false });
    } finally {
      child.kill();
      await exited;
    }
    const claim = createRunFile(root, { waitMs: 0 });
    assert.equal(await claim.claim(), null, "killed: the hold went with it");
    claim.remove();
  });
});
