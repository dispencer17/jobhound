// JSON-RPC stdio transport: starting, talking to and stopping a provider CLI.
// A stdin 'error' never crashes the host, a .cmd shim starts, close() stops
// the whole process tree, and a cancelled request is never an unhandled
// rejection.
//
// The child processes here are tiny Node scripts written to the OS temp dir.
// They stand in for "a CLI that hangs", "a CLI that dies" and so on; none of
// them imitates a provider's protocol beyond newline-delimited JSON-RPC.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonRpcStdioClient, JsonRpcError, createDeferred } from "../src/index.mjs";

const onWindows = process.platform === "win32";
const wait = ms => new Promise(r => setTimeout(r, ms));

const SERVER = `
const mode = process.argv[2];
const reply = (id, result, newline = "\\n") => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + newline);
if (mode === "never-read") {
  // A hung CLI: alive, but it never takes anything from its input.
  setInterval(() => {}, 1000);
} else {
  let buf = "";
  let askedBy = null;
  const send = obj => process.stdout.write(JSON.stringify(obj) + "\\n");
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", chunk => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id === undefined) continue;
      // The client's answer to a request this side sent: hand it back whole.
      if (msg.method === undefined) { if (askedBy !== null) { reply(askedBy, { got: msg }); askedBy = null; } continue; }
      if (msg.method === "whoami") reply(msg.id, { pid: process.pid, argv: process.argv.slice(3) });
      else if (msg.method === "errnocode") send({ jsonrpc: "2.0", id: msg.id, error: { message: "something went wrong" } });
      else if (msg.method === "askback") { askedBy = msg.id; send({ jsonrpc: "2.0", id: "srv-1", method: "client/thing", params: {} }); }
      else if (msg.method === "die") { reply(msg.id, "dying"); process.stdin.pause(); process.stdin.destroy(); setTimeout(() => process.exit(3), 50); }
      else if (msg.method === "crash") { process.stderr.write("fatal: the engine fell over\\n"); process.exit(7); }
      else if (msg.method === "lastword") { reply(msg.id, "goodbye"); process.exit(0); }
      else if (msg.method === "nonewline") { reply(msg.id, "unterminated", ""); process.stdin.destroy(); }
      else if (msg.method === "silent") { /* never answers */ }
      else reply(msg.id, { method: msg.method, bytes: line.length });
    }
  });
  if (mode === "ignore-eof") {
    // A CLI that does not shut down when its input closes.
    process.stdin.on("end", () => {});
    setInterval(() => {}, 1000);
  }
}
`;

let dir;
let serverFile;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "jh-core-transport-"));
  serverFile = join(dir, "server.mjs");
  writeFileSync(serverFile, SERVER);
});
after(() => {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* a just-killed child may still hold it */ }
});

function start(mode, extra = {}) {
  return new JsonRpcStdioClient({ command: process.execPath, args: [serverFile, mode], ...extra });
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// Collect process-level failures while `fn` runs, then for a moment after.
async function watchProcess(fn, settleMs = 300) {
  const seen = [];
  const onException = err => seen.push(`uncaughtException: ${err?.message}`);
  const onRejection = err => seen.push(`unhandledRejection: ${err?.message}`);
  process.on("uncaughtException", onException);
  process.on("unhandledRejection", onRejection);
  try {
    await fn();
    await wait(settleMs);
  } finally {
    process.removeListener("uncaughtException", onException);
    process.removeListener("unhandledRejection", onRejection);
  }
  return seen;
}

describe("stdin errors never crash the host", () => {
  it("a hung child with a large request queued, then close(): no uncaught exception", async () => {
    const seen = await watchProcess(async () => {
      const client = start("never-read");
      const big = "x".repeat(400 * 1024); // well past the pipe buffer, so the write stays queued
      await assert.rejects(client.request("session/prompt", { text: big }, { timeoutMs: 300 }), /timeout/);
      await client.close({ graceMs: 100 });
    });
    assert.deepEqual(seen, []);
  });

  it("a child that dies while a large request is being written: the request rejects, nothing is thrown", async () => {
    const seen = await watchProcess(async () => {
      const client = start("echo");
      assert.equal(await client.request("die"), "dying");
      const big = "x".repeat(2 * 1024 * 1024);
      await assert.rejects(client.request("session/prompt", { text: big }, { timeoutMs: 5000 }));
      await client.close();
    });
    assert.deepEqual(seen, []);
  });
});

describe("cancelled and dropped requests", () => {
  it("a request cancelled while nobody is awaiting it is not an unhandled rejection", async () => {
    const client = start("echo");
    try {
      const seen = await watchProcess(async () => {
        const ac = new AbortController();
        client.request("silent", {}, { signal: ac.signal }); // promise deliberately dropped
        ac.abort();
      });
      assert.deepEqual(seen, []);
    } finally {
      await client.close();
    }
  });

  it("the caller who does await still sees the cancellation", async () => {
    const client = start("echo");
    try {
      const ac = new AbortController();
      const p = client.request("silent", {}, { signal: ac.signal });
      ac.abort();
      await assert.rejects(p, err => err.cancelled === true && err.message === "cancelled");
      // An already-aborted signal is refused before anything is sent.
      await assert.rejects(client.request("silent", {}, { signal: ac.signal }), err => err.cancelled === true);
    } finally {
      await client.close();
    }
  });

  it("requests dropped on the floor when the client closes or the child dies are harmless too", async () => {
    const seen = await watchProcess(async () => {
      const a = start("echo");
      a.request("silent");
      await a.close({ graceMs: 0 });
      const b = start("echo");
      b.request("crash");
      b.request("silent");
      await b.exited;
      b.request("after-exit");
    });
    assert.deepEqual(seen, []);
  });

  it("createDeferred() can be rejected before anyone awaits it, and still rejects for whoever does", async () => {
    let turnDone;
    const seen = await watchProcess(async () => {
      turnDone = createDeferred();
      turnDone.reject(Object.assign(new Error("cancelled"), { cancelled: true }));
    });
    assert.deepEqual(seen, []);
    await assert.rejects(turnDone.promise, /cancelled/);
    const ok = createDeferred();
    ok.resolve(42);
    assert.equal(await ok.promise, 42);
  });
});

describe("error codes are the peer's own, never invented", () => {
  it("an error reply that carries no code keeps no code (ACP reads -32000 as 'not signed in')", async () => {
    const client = start("echo");
    try {
      await assert.rejects(client.request("errnocode"), err =>
        err instanceof JsonRpcError && err.code === undefined && err.message === "something went wrong");
    } finally {
      await client.close();
    }
  });

  it("a request handler that throws with no code is answered -32603 (internal error); a code it gives is kept", async () => {
    const plain = start("echo", { onRequest: async () => { throw new Error("boom"); } });
    try {
      const { got } = await plain.request("askback");
      assert.equal(got.id, "srv-1");
      assert.deepEqual(got.error, { code: -32603, message: "boom" });
    } finally {
      await plain.close();
    }
    const coded = start("echo", { onRequest: async () => { throw Object.assign(new Error("no such method"), { code: -32601 }); } });
    try {
      const { got } = await coded.request("askback");
      assert.deepEqual(got.error, { code: -32601, message: "no such method" });
    } finally {
      await coded.close();
    }
  });
});

describe("when the child goes away", () => {
  it("pending requests are rejected with the exit code and the last stderr lines", async () => {
    const client = start("echo");
    const pending = client.request("silent", {}, { timeoutMs: 10000 });
    client.request("crash").catch(() => {});
    await assert.rejects(pending, /process exited \(code=7.*the engine fell over/);
    await client.close();
  });

  it("`exited` and onExit() report the exit, so a driver can stop waiting at once", async () => {
    const client = start("echo");
    const calls = [];
    const off = client.onExit(() => calls.push("removed"));
    off();
    client.onExit(info => calls.push(info));
    client.request("crash").catch(() => {});
    const info = await client.exited;
    assert.deepEqual(info, { code: 7, signal: null, error: null });
    assert.deepEqual(calls, [info]);
    assert.equal(client.closed, true);
    // Subscribing after the fact still tells you.
    let late = null;
    client.onExit(i => { late = i; });
    assert.deepEqual(late, info);
    await assert.rejects(client.request("anything"), /already closed/);
  });

  it("a response written just before the child exits is delivered, not lost", async () => {
    for (let i = 0; i < 5; i++) {
      const client = start("echo");
      assert.equal(await client.request("lastword"), "goodbye");
      await client.close();
    }
  });

  it("a final message with no newline after it is still delivered", async () => {
    const client = start("echo");
    assert.equal(await client.request("nonewline", {}, { timeoutMs: 5000 }), "unterminated");
    await client.close();
  });

  it("a program that does not exist: the request says so, later requests too, and close() returns", async () => {
    const missing = join(dir, onWindows ? "no-such-cli.exe" : "no-such-cli");
    const client = new JsonRpcStdioClient({ command: missing, args: [] });
    await assert.rejects(client.request("initialize"), /failed to start .*no-such-cli/);
    await assert.rejects(client.request("again"), /failed to start .*no-such-cli/);
    const info = await client.exited;
    assert.match(info.error.message, /failed to start/);
    await client.close();
  });

  it("a working folder that does not exist is named as the cause, not the program", async () => {
    const client = start("echo", { cwd: join(dir, "no", "such", "folder") });
    await assert.rejects(client.request("initialize"), /working folder does not exist/);
    await client.close();
  });
});

describe("close() stops the whole process tree", () => {
  it("a healthy child is allowed to shut down by itself when its input closes", async () => {
    const client = start("echo");
    await client.request("ping");
    await client.close();
    assert.deepEqual(await client.exited, { code: 0, signal: null, error: null });
  });

  it("a child that ignores end-of-input is killed", async () => {
    const client = start("ignore-eof");
    const { pid } = await client.request("whoami");
    assert.equal(isAlive(pid), true);
    await client.close({ graceMs: 200 });
    assert.equal(isAlive(pid), false);
  });

  it("close() rejects what is pending, can be called twice, and never rejects itself", async () => {
    const client = start("ignore-eof");
    const pending = client.request("silent");
    const first = client.close({ graceMs: 0 });
    const second = client.close();
    assert.equal(first, second);
    await assert.rejects(pending, /client closed/);
    await first;
    await client.close();
  });

  it("behind a .cmd shim the real CLI is killed, not just cmd.exe", { skip: !onWindows && "Windows only" }, async () => {
    const bin = join(dir, "dir with space", "npm");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "fakecli.cmd"), `@node "${serverFile}" %*\r\n`);
    const client = new JsonRpcStdioClient({ command: join(bin, "fakecli.cmd"), args: ["ignore-eof"] });
    const { pid } = await client.request("whoami", {}, { timeoutMs: 10000 });
    assert.notEqual(pid, client.proc.pid, "the process we hold is cmd.exe; the CLI is its child");
    assert.equal(isAlive(pid), true);
    await client.close({ graceMs: 200 });
    assert.equal(isAlive(pid), false, "the CLI behind the shim must not be left running");
  });
});

describe("starting a .cmd shim through the client", { skip: !onWindows && "Windows only" }, () => {
  it("shim under a path with a space, arguments with spaces and cmd metacharacters", async () => {
    const bin = join(dir, "John Smith", "npm");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "fakecli.cmd"), `@node "${serverFile}" %*\r\n`);
    const args = ["echo", "--config", "model=my model", "--note", "a&echo INJECTED>&2", 'q"uote'];
    const stderr = [];
    const client = new JsonRpcStdioClient({ command: join(bin, "fakecli.cmd"), args, onStderr: l => stderr.push(l) });
    try {
      const who = await client.request("whoami", {}, { timeoutMs: 10000 });
      assert.deepEqual(who.argv, args.slice(1));
      assert.deepEqual(stderr, [], "nothing may run as a separate cmd command");
    } finally {
      await client.close();
    }
  });

  it("an argument that cannot be passed safely fails the first request with a clear sentence", async () => {
    const bin = join(dir, "refuse");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "fakecli.cmd"), `@node "${serverFile}" %*\r\n`);
    const client = new JsonRpcStdioClient({ command: join(bin, "fakecli.cmd"), args: ["echo", "two\nlines"] });
    await assert.rejects(client.request("whoami"), /failed to start .*line break/);
    await client.close();
  });
});
