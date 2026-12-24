// http/routes/internal.mjs: the two addresses this server's own helper
// programs use, and the token that guards them.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { request } from "./core-helpers.mjs";
import { createInternal } from "../../src/http/routes/internal.mjs";

const NOT_FOUND = { ok: false, error: "There is nothing at that address." };

// Wait (in short sleeps) until `check()` is truthy: a connection closing is
// seen by the server a few event-loop turns after the client acts.
async function until(check) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting");
}

// A request that never touched a socket: the only way to pretend to arrive
// from another computer.
function fakeExchange({ method = "GET", pathname, headers = {}, remoteAddress = "127.0.0.1" }) {
  const req = { method, url: pathname, headers: { host: "127.0.0.1:8787", ...headers }, socket: { remoteAddress } };
  const res = {
    status: 0, body: null, headersSent: false, destroyed: false, writableEnded: false,
    writeHead(status) { this.status = status; this.headersSent = true; },
    end(text) { this.body = text ? JSON.parse(text) : null; this.writableEnded = true; }
  };
  return { req, res, url: new URL(`http://localhost${pathname}`) };
}

describe("createInternal", () => {
  test("a token is 32 random bytes in hex, minted once per task", () => {
    const internal = createInternal();
    const a = internal.tokenFor("apply-abc-123");
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.equal(internal.tokenFor("apply-abc-123"), a);
    const b = internal.tokenFor("apply-other");
    assert.notEqual(a, b);
    assert.notEqual(createInternal().tokenFor("apply-abc-123"), a, "another server mints its own");
  });

  test("an id that could not be a task is refused", () => {
    const internal = createInternal();
    for (const bad of ["", "a/b", "../x", "a b", null, undefined, 5, {}]) {
      assert.throws(() => internal.tokenFor(bad), TypeError);
      assert.throws(() => internal.registerTool(bad, () => ""), TypeError);
      assert.throws(() => internal.setApproved(bad, true), TypeError);
    }
    assert.throws(() => internal.registerTool("t1", "not a function"), TypeError);
  });

  test("only a real true approves, and release forgets everything", () => {
    const internal = createInternal();
    assert.equal(internal.isApproved("t1"), false);
    for (const notYes of ["yes", 1, {}, undefined, null, "true"]) {
      internal.setApproved("t1", notYes);
      assert.equal(internal.isApproved("t1"), false, String(notYes));
    }
    internal.setApproved("t1", true);
    assert.equal(internal.isApproved("t1"), true);
    assert.equal(internal.isApproved("t2"), false, "approval is per task");
    internal.setApproved("t1", false);
    assert.equal(internal.isApproved("t1"), false);

    internal.setApproved("t1", true);
    const token = internal.tokenFor("t1");
    internal.release("t1");
    assert.equal(internal.isApproved("t1"), false);
    assert.notEqual(internal.tokenFor("t1"), token, "a released token is never handed out again");
    internal.release("never-existed");      // harmless
  });

  test("it starts with port 0 for app.mjs to fill in", () => {
    assert.equal(createInternal().port, 0);
  });

  test("it has a place for the listener's own address too, empty until app.mjs fills it in", () => {
    // The apply pipeline builds the helpers' address from it when it is set
    // (an IPv6-only listener is not on 127.0.0.1), from the port when not.
    const internal = createInternal();
    assert.equal(internal.url, "");
    assert.equal(internal.baseUrl, "", "its other name");
    internal.url = "http://[::1]:8787";
    assert.equal(internal.url, "http://[::1]:8787");
  });

  test("an address that is not internal is left for the other routes", async () => {
    const internal = createInternal();
    for (const pathname of ["/", "/api/tasks", "/internals", "/internal-tasks/x", "/api/internal/tasks/x/tool"]) {
      const { req, res, url } = fakeExchange({ pathname });
      assert.equal(await internal.handle(req, res, url), false, pathname);
      assert.equal(res.headersSent, false);
    }
  });

  test("a caller from another computer gets the same 404, even with the right token", async () => {
    const internal = createInternal();
    const token = internal.tokenFor("t1");
    internal.setApproved("t1", true);
    for (const remoteAddress of ["192.168.1.20", "100.101.102.103", "::ffff:10.0.0.4", "", null]) {
      const { req, res, url } = fakeExchange({
        pathname: "/internal/tasks/t1/approved", remoteAddress, headers: { authorization: `Bearer ${token}` }
      });
      assert.equal(await internal.handle(req, res, url), true);
      assert.equal(res.status, 404, String(remoteAddress));
      assert.deepEqual(res.body, NOT_FOUND);
    }
  });

  test("traffic a tunnel forwards from this machine under another host name is refused too", async () => {
    const internal = createInternal();
    const token = internal.tokenFor("t1");
    for (const host of ["my-pc.example-tailnet.ts.net", "100.101.102.103:8787", "evil.example", ""]) {
      const { req, res, url } = fakeExchange({
        pathname: "/internal/tasks/t1/approved", headers: { host, authorization: `Bearer ${token}` }
      });
      await internal.handle(req, res, url);
      assert.equal(res.status, 404, host);
    }
    // The same request naming this machine is let in.
    for (const host of ["127.0.0.1:8787", "localhost:8787", "[::1]:8787"]) {
      const { req, res, url } = fakeExchange({
        pathname: "/internal/tasks/t1/approved", headers: { host, authorization: `Bearer ${token}` }
      });
      await internal.handle(req, res, url);
      assert.equal(res.status, 200, host);
    }
  });
});

describe("the internal routes over a real connection", () => {
  let internal, server, port;
  const call = (method, pathname, init) => request(port, method, pathname, init);
  const bearer = token => ({ authorization: `Bearer ${token}` });

  before(async () => {
    internal = createInternal();
    server = http.createServer(async (req, res) => {
      const handled = await internal.handle(req, res, new URL(`http://localhost${req.url}`));
      if (!handled) { res.writeHead(599); res.end("not internal"); }
    });
    // An idle limit far shorter than a person takes to answer: the tool route
    // must switch it off for its own request (see the slow-answer test).
    server.timeout = 60;
    await new Promise(resolve => server.listen({ host: "127.0.0.1", port: 0 }, resolve));
    port = server.address().port;
  });
  after(() => new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));

  test("without the task's token every answer is the same 404", async () => {
    const token = internal.tokenFor("task-a");
    const other = internal.tokenFor("task-b");
    internal.registerTool("task-a", async () => "never reached");
    const attempts = [
      ["GET", "/internal/tasks/task-a/approved", {}],                                       // no token
      ["GET", "/internal/tasks/task-a/approved", { authorization: "Bearer " }],              // empty token
      ["GET", "/internal/tasks/task-a/approved", { authorization: `Bearer ${"0".repeat(64)}` }],   // wrong token
      ["GET", "/internal/tasks/task-a/approved", { authorization: `Bearer ${token.slice(0, 63)}` }], // nearly right
      ["GET", "/internal/tasks/task-a/approved", { authorization: `Basic ${token}` }],       // wrong scheme
      ["GET", "/internal/tasks/task-a/approved", bearer(other)],                             // another task's token
      ["GET", "/internal/tasks/no-such-task/approved", bearer(token)],                       // unknown task
      ["GET", "/internal/tasks/no-such-task/approved", {}],
      ["POST", "/internal/tasks/task-a/tool", {}],
      ["POST", "/internal/tasks/no-such-task/tool", bearer(token)],
      ["GET", "/internal/tasks/task-a/other", bearer(token)],                                // not a route
      ["GET", "/internal/tasks/task-a", bearer(token)],
      ["GET", "/internal/tasks/..%2Ftask-a/approved", bearer(token)],
      ["GET", "/internal", bearer(token)]
    ];
    const answers = new Set();
    for (const [method, pathname, headers] of attempts) {
      const res = await call(method, pathname, { headers, json: method === "POST" ? { name: "ask_user", args: {} } : undefined });
      assert.equal(res.status, 404, `${method} ${pathname}`);
      answers.add(res.text);
    }
    assert.deepEqual([...answers], [JSON.stringify(NOT_FOUND)], "a caller cannot tell which check failed");
    internal.release("task-a");
    internal.release("task-b");
  });

  test("approved reports the flag the pipeline set", async () => {
    const token = internal.tokenFor("task-c");
    const ask = () => call("GET", "/internal/tasks/task-c/approved", { headers: bearer(token) });
    assert.deepEqual((await ask()).json, { ok: true, approved: false });
    internal.setApproved("task-c", true);
    assert.deepEqual((await ask()).json, { ok: true, approved: true });
    internal.setApproved("task-c", false);
    assert.deepEqual((await ask()).json, { ok: true, approved: false });
    // Once the task is over the token is dead, approved or not.
    internal.setApproved("task-c", true);
    internal.release("task-c");
    const after = await ask();
    assert.equal(after.status, 404);
    assert.deepEqual(after.json, NOT_FOUND);
  });

  test("a tool call reaches the task's handler and its text comes back", async () => {
    const token = internal.tokenFor("task-d");
    const calls = [];
    internal.registerTool("task-d", async (name, args) => { calls.push({ name, args }); return `answer to ${args.question}`; });
    const res = await call("POST", "/internal/tasks/task-d/tool", {
      headers: bearer(token), json: { name: "ask_user", args: { question: "visa?" } }
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, text: "answer to visa?" });
    assert.deepEqual(calls, [{ name: "ask_user", args: { question: "visa?" } }]);

    // No args at all is an empty object for the handler.
    await call("POST", "/internal/tasks/task-d/tool", { headers: bearer(token), json: { name: "finish" } });
    assert.deepEqual(calls[1], { name: "finish", args: {} });
    internal.release("task-d");
  });

  test("whatever the handler returns is sent as text", async () => {
    const token = internal.tokenFor("task-e");
    for (const [returned, text] of [[undefined, ""], [null, ""], [42, "42"], ["", ""]]) {
      internal.registerTool("task-e", async () => returned);
      const res = await call("POST", "/internal/tasks/task-e/tool", { headers: bearer(token), json: { name: "x" } });
      assert.deepEqual(res.json, { ok: true, text });
    }
    internal.release("task-e");
  });

  test("a task with no handler registered answers 409", async () => {
    const token = internal.tokenFor("task-f");
    const res = await call("POST", "/internal/tasks/task-f/tool", { headers: bearer(token), json: { name: "ask_user", args: {} } });
    assert.equal(res.status, 409);
    assert.equal(res.json.ok, false);
    assert.match(res.json.error, /not taking tool calls/);
    internal.release("task-f");
  });

  test("a handler that throws becomes the tool's error text, on one line", async () => {
    const token = internal.tokenFor("task-g");
    internal.registerTool("task-g", async () => { throw new Error("The user is still answering an earlier question (ask_user).\n    at somewhere"); });
    const res = await call("POST", "/internal/tasks/task-g/tool", { headers: bearer(token), json: { name: "ask_user", args: {} } });
    assert.equal(res.status, 500);
    assert.deepEqual(res.json, { ok: false, error: "The user is still answering an earlier question (ask_user)." });
    internal.release("task-g");
  });

  test("a malformed tool call is a 400 and never reaches the handler", async () => {
    const token = internal.tokenFor("task-h");
    let reached = 0;
    internal.registerTool("task-h", async () => { reached++; return "x"; });
    for (const init of [
      { body: "{oops" },
      { json: {} },
      { json: { name: "" } },
      { json: { name: 5 } },
      { json: ["ask_user"] },
      { json: { name: "ask_user", args: "text" } },
      { json: { name: "ask_user", args: [1] } }
    ]) {
      const res = await call("POST", "/internal/tasks/task-h/tool", { ...init, headers: { ...bearer(token), "content-type": "application/json" } });
      assert.equal(res.status, 400, JSON.stringify(init));
      assert.equal(res.json.ok, false);
    }
    assert.equal(reached, 0);
    internal.release("task-h");
  });

  test("each address answers only its own method", async () => {
    const token = internal.tokenFor("task-i");
    internal.registerTool("task-i", async () => "x");
    assert.equal((await call("GET", "/internal/tasks/task-i/tool", { headers: bearer(token) })).status, 405);
    assert.equal((await call("POST", "/internal/tasks/task-i/approved", { headers: bearer(token), json: {} })).status, 405);
    internal.release("task-i");
  });

  test("a tool call may wait far longer than the server's idle limit", async () => {
    const token = internal.tokenFor("task-slow");
    let answer;
    internal.registerTool("task-slow", () => new Promise(resolve => { answer = resolve; }));
    const pending = call("POST", "/internal/tasks/task-slow/tool", { headers: bearer(token), json: { name: "ask_user", args: {} } });
    // Five times the idle limit set in before(): an ordinary request would
    // have been cut off long ago.
    await new Promise(resolve => setTimeout(resolve, 300));
    answer("took my time");
    const res = await pending;
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, text: "took my time" });
    internal.release("task-slow");
  });

  test("the handler is told, through a signal, when the helper gives up on the call", async () => {
    const token = internal.tokenFor("task-abandon");
    const seen = [];
    let answer;
    const reached = Promise.withResolvers();
    internal.registerTool("task-abandon", (name, args, signal) => {
      seen.push(signal);
      return new Promise(resolve => { answer = resolve; reached.resolve(); });
    });
    const body = JSON.stringify({ name: "request_review", args: {} });
    const req = http.request({
      host: "127.0.0.1", port, method: "POST", path: "/internal/tasks/task-abandon/tool", agent: false,
      headers: { ...bearer(token), "content-type": "application/json", "content-length": Buffer.byteLength(body) }
    });
    req.on("error", () => {});
    req.end(body);
    await reached.promise;
    assert.ok(seen[0] instanceof AbortSignal, "a third argument, an AbortSignal");
    assert.equal(seen[0].aborted, false, "nobody has given up yet");
    const aborted = new Promise(resolve => seen[0].addEventListener("abort", resolve, { once: true }));
    req.destroy();
    await aborted;
    assert.equal(seen[0].aborted, true);
    answer("too late");
    internal.release("task-abandon");
  });

  test("an answered call's signal never fires, and a retry gets a signal of its own", async () => {
    const token = internal.tokenFor("task-retry");
    const signals = [];
    const open = [];
    internal.registerTool("task-retry", (name, args, signal) => {
      signals.push(signal);
      const p = Promise.withResolvers();
      open.push(p);
      return p.promise;
    });
    const body = JSON.stringify({ name: "ask_user", args: { question: "Start date?" } });
    // The first call is given up by its helper, the retry stays.
    const first = http.request({
      host: "127.0.0.1", port, method: "POST", path: "/internal/tasks/task-retry/tool", agent: false,
      headers: { ...bearer(token), "content-type": "application/json", "content-length": Buffer.byteLength(body) }
    });
    first.on("error", () => {});
    first.end(body);
    await until(() => signals.length === 1);
    first.destroy();
    await until(() => signals[0].aborted);
    const retry = call("POST", "/internal/tasks/task-retry/tool", { headers: bearer(token), json: { name: "ask_user", args: { question: "Start date?" } } });
    await until(() => signals.length === 2);
    assert.notEqual(signals[1], signals[0]);
    assert.equal(signals[1].aborted, false);
    open[1].resolve("March");
    const res = await retry;
    assert.deepEqual(res.json, { ok: true, text: "March" });
    // The connection closing after a full answer is not "giving up".
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(signals[1].aborted, false);
    open[0].resolve("unused");
    internal.release("task-retry");
  });

  test("a helper that goes away while the user is thinking does not break the server", async () => {
    const token = internal.tokenFor("task-gone");
    let answer;
    let asked;
    const reached = new Promise(resolve => { asked = resolve; });
    internal.registerTool("task-gone", () => new Promise(resolve => { answer = resolve; asked(); }));
    const body = JSON.stringify({ name: "ask_user", args: {} });
    const req = http.request({
      host: "127.0.0.1", port, method: "POST", path: "/internal/tasks/task-gone/tool", agent: false,
      headers: { ...bearer(token), "content-type": "application/json", "content-length": Buffer.byteLength(body) }
    });
    req.on("error", () => {});
    req.end(body);
    await reached;
    req.destroy();
    await new Promise(resolve => setTimeout(resolve, 30));
    answer("too late");
    await new Promise(resolve => setImmediate(resolve));
    // Still answering.
    const next = internal.tokenFor("task-next");
    assert.equal((await call("GET", "/internal/tasks/task-next/approved", { headers: bearer(next) })).status, 200);
    internal.release("task-gone");
    internal.release("task-next");
  });
});
