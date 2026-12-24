// The proxy's own line to the browser process (src/upstream.mjs): request ids
// it owns, cancellation that names those ids, and what happens to messages
// the browser process starts by itself.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { UpstreamClient } from "../src/upstream.mjs";
import { sleep } from "./helpers.mjs";

// A scripted peer: plain JSON-RPC 2.0 over lines, nothing MCP-specific.
const PEER = `
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = o => process.stdout.write(JSON.stringify(o) + "\\n");
const timers = new Map();
rl.on("line", line => {
  const m = JSON.parse(line);
  if (m.method === "echo") return send({ jsonrpc: "2.0", id: m.id, result: { id: m.id, params: m.params ?? null } });
  if (m.method === "slow") { timers.set(m.id, setTimeout(() => send({ jsonrpc: "2.0", id: m.id, result: "late" }), 3000)); return; }
  if (m.method === "fail") return send({ jsonrpc: "2.0", id: m.id, error: { code: -32001, message: "nope", data: { a: 1 } } });
  if (m.method === "die") process.exit(7);
  if (m.method === "ask-me") {
    send({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "hello" } });
    send({ jsonrpc: "2.0", id: "srv-ping", method: "ping" });
    send({ jsonrpc: "2.0", id: "srv-roots", method: "roots/list" });
    send({ jsonrpc: "2.0", id: "srv-elicit", method: "elicitation/create", params: { message: "hi" } });
    process.stdout.write("this line is not JSON\\n");
    return send({ jsonrpc: "2.0", id: m.id, result: "asked" });
  }
  if (m.method === "notifications/cancelled") { clearTimeout(timers.get(m.params.requestId)); process.stderr.write("CANCELLED " + JSON.stringify(m.params) + "\\n"); return; }
  if (m.id === undefined) { process.stderr.write("NOTE " + m.method + "\\n"); return; }
  if (m.method === undefined) { process.stderr.write("REPLY " + JSON.stringify(m) + "\\n"); return; }
});
rl.on("close", () => process.exit(0));
`;

function start(extra = {}) {
  const stderr = [];
  const notes = [];
  const exits = [];
  const client = new UpstreamClient({
    command: process.execPath, args: ["-e", PEER],
    onStderr: l => stderr.push(l), onNotification: (method, params) => notes.push({ method, params }), onExit: info => exits.push(info), ...extra
  });
  return { client, stderr, notes, exits };
}

describe("the proxy's line to the browser process", () => {
  it("answers come back to the right request, errors keep their code", async () => {
    const { client } = start();
    try {
      const [a, b] = await Promise.all([client.request("echo", { n: 1 }), client.request("echo", { n: 2 })]);
      assert.deepEqual(a.params, { n: 1 });
      assert.deepEqual(b.params, { n: 2 });
      assert.notEqual(a.id, b.id);
      await assert.rejects(client.request("fail"), e => e.code === -32001 && e.message === "nope");
    } finally { await client.close(); }
  });

  it("aborting a request tells the peer which of ITS ids to stop, and rejects as cancelled", async () => {
    const { client, stderr } = start();
    try {
      const first = await client.request("echo");
      const ac = new AbortController();
      const slow = client.request("slow", undefined, { signal: ac.signal });
      await sleep(150);
      ac.abort("user stop");
      await assert.rejects(slow, e => e.cancelled === true);
      await client.request("echo");
      const line = stderr.find(l => l.startsWith("CANCELLED "));
      assert.ok(line, "the peer was told");
      const params = JSON.parse(line.slice(10));
      assert.equal(params.requestId, first.id + 1);
      assert.equal(params.reason, "user stop");
    } finally { await client.close(); }
  });

  it("a signal that is already aborted sends nothing", async () => {
    const { client, stderr } = start();
    try {
      const ac = new AbortController();
      ac.abort();
      await assert.rejects(client.request("slow", undefined, { signal: ac.signal }), e => e.cancelled === true);
      await client.request("echo");
      assert.equal(stderr.some(l => l.startsWith("CANCELLED ")), false);
    } finally { await client.close(); }
  });

  it("a request that runs out of time is cancelled at the peer and rejects as a timeout", async () => {
    const { client, stderr } = start();
    try {
      await assert.rejects(client.request("slow", undefined, { timeoutMs: 150 }), e => e.timeout === true);
      await client.request("echo");
      assert.ok(stderr.some(l => l.startsWith("CANCELLED ")));
    } finally { await client.close(); }
  });

  it("notifications are handed on; the peer's own requests are answered here (ping) or refused (-32601)", async () => {
    const { client, notes, stderr } = start();
    try {
      assert.equal(await client.request("ask-me"), "asked");
      await client.request("echo");
      await sleep(100);
      assert.deepEqual(notes, [{ method: "notifications/message", params: { level: "info", data: "hello" } }]);
      const replies = stderr.filter(l => l.startsWith("REPLY ")).map(l => JSON.parse(l.slice(6)));
      assert.deepEqual(replies.find(r => r.id === "srv-ping").result, {});
      assert.equal(replies.find(r => r.id === "srv-roots").error.code, -32601);
      assert.equal(replies.find(r => r.id === "srv-elicit").error.code, -32601);
    } finally { await client.close(); }
  });

  it("when the peer dies, requests in flight fail and onExit says how it ended", async () => {
    const { client, exits } = start();
    await assert.rejects(client.request("die"), e => e.exited === true);
    await sleep(100);
    assert.equal(exits.length, 1);
    assert.equal(exits[0].code, 7);
    assert.equal(exits[0].expected, false);
    await assert.rejects(client.request("echo"), e => e.exited === true);
    assert.equal(client.closed, true);
  });

  it("close() ends the peer and is not reported as a crash", async () => {
    const { client, exits } = start();
    await client.request("echo");
    await client.close();
    await sleep(50);
    assert.equal(exits.length, 1);
    assert.equal(exits[0].expected, true);
  });

  it("a command that can't be started fails the request instead of hanging", async () => {
    const exits = [];
    const client = new UpstreamClient({ command: "definitely-not-a-real-program-jh", args: [], onExit: i => exits.push(i) });
    await assert.rejects(client.request("echo", undefined, { timeoutMs: 5000 }), e => e.exited === true);
    assert.equal(exits.length, 1);
    assert.equal(exits[0].expected, false);
  });
});
