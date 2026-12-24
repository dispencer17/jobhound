import { test, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter, once } from "node:events";

import { createEvents, sseFrame } from "../../src/core/events.mjs";

// The few things the hub needs from an http.ServerResponse, recorded.
class FakeResponse extends EventEmitter {
  constructor() {
    super();
    this.headersSent = false;
    this.status = 0;
    this.headers = {};
    this.chunks = [];
    this.writableEnded = false;
    this.destroyed = false;
    this.writableLength = 0;
  }
  writeHead(status, headers) {
    this.status = status;
    for (const [k, v] of Object.entries(headers || {})) this.headers[k.toLowerCase()] = v;
    this.headersSent = true;
    return this;
  }
  write(chunk) { this.chunks.push(String(chunk)); return true; }
  end() { this.writableEnded = true; this.emit("close"); }
  destroy() { this.destroyed = true; this.emit("close"); }
  get text() { return this.chunks.join(""); }
}

// Split what a subscriber received into parsed events, the way EventSource would.
function parse(text) {
  return text.split("\n\n").filter(Boolean).map(block => {
    const ev = { comments: [], data: [] };
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) ev.comments.push(line.slice(1).trim());
      else if (line.startsWith("id: ")) ev.id = line.slice(4);
      else if (line.startsWith("event: ")) ev.event = line.slice(7);
      else if (line.startsWith("data: ")) ev.data.push(line.slice(6));
      else if (line.startsWith("retry: ")) ev.retry = line.slice(7);
      else ev.unknown = line;
    }
    return ev;
  });
}
const eventsOf = res => parse(res.text).filter(e => e.event);

describe("sseFrame", () => {
  test("frames id, event and data, ending with a blank line", () => {
    assert.equal(sseFrame({ id: 7, event: "job", data: "{\"a\":1}" }), "id: 7\nevent: job\ndata: {\"a\":1}\n\n");
  });

  test("multi-line data becomes one data: line per line, whatever the line ending", () => {
    assert.equal(sseFrame({ id: 1, event: "note", data: "one\ntwo\r\nthree\rfour" }),
      "id: 1\nevent: note\ndata: one\ndata: two\ndata: three\ndata: four\n\n");
    assert.equal(sseFrame({ event: "note", data: "trailing\n" }), "event: note\ndata: trailing\ndata: \n\n");
    assert.equal(sseFrame({ event: "note", data: "" }), "event: note\ndata: \n\n");
  });

  test("id and event are optional and cannot smuggle in extra lines", () => {
    assert.equal(sseFrame({ data: "x" }), "data: x\n\n");
    assert.equal(sseFrame({ id: "3\nevent: evil", event: "job\ndata: injected", data: "x" }),
      "id: 3event: evil\nevent: jobdata: injected\ndata: x\n\n");
  });
});

describe("subscribe", () => {
  test("sends the SSE response headers", () => {
    const hub = createEvents();
    const res = new FakeResponse();
    hub.subscribe(res);
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-type"], "text/event-stream");
    assert.equal(res.headers["cache-control"], "no-cache");
    assert.equal(res.headers["x-accel-buffering"], "no");
    hub.close();
  });

  test("does not send headers twice when the route already did", () => {
    const hub = createEvents();
    const res = new FakeResponse();
    res.headersSent = true;
    res.writeHead = () => { throw new Error("headers were already sent"); };
    hub.subscribe(res);
    assert.equal(eventsOf(res)[0].event, "hello");
    hub.close();
  });

  test("greets a new subscriber with hello, to that subscriber only", () => {
    const hub = createEvents();
    const first = new FakeResponse();
    hub.subscribe(first);
    const second = new FakeResponse();
    hub.subscribe(second, {});
    assert.deepEqual(eventsOf(first).map(e => e.event), ["hello"]);
    assert.deepEqual(eventsOf(second).map(e => e.event), ["hello"]);
    assert.deepEqual(JSON.parse(eventsOf(first)[0].data[0]), { reconnect: false, lastEventId: null, latest: 0 });
    hub.close();
  });

  test("a reconnect with Last-Event-ID gets hello marked as a reconnect, so the client re-pulls", () => {
    const hub = createEvents();
    hub.publish("job", { id: "a" });
    hub.publish("job", { id: "b" });
    const res = new FakeResponse();
    hub.subscribe(res, { lastEventId: "1" });
    const [hello] = eventsOf(res);
    assert.equal(hello.event, "hello");
    assert.equal(hello.id, "2");
    assert.deepEqual(JSON.parse(hello.data[0]), { reconnect: true, lastEventId: "1", latest: 2 });
    hub.close();
  });

  test("count follows subscribers in and out, and unsubscribe is safe to call twice", () => {
    const hub = createEvents();
    assert.equal(hub.count(), 0);
    const a = new FakeResponse();
    const b = new FakeResponse();
    const offA = hub.subscribe(a);
    const offB = hub.subscribe(b);
    assert.equal(typeof offA, "function");
    assert.equal(hub.count(), 2);
    offA();
    offA();
    assert.equal(hub.count(), 1);
    hub.publish("job", { id: "x" });
    assert.deepEqual(eventsOf(a).map(e => e.event), ["hello"]);
    assert.deepEqual(eventsOf(b).map(e => e.event), ["hello", "job"]);
    offB();
    assert.equal(hub.count(), 0);
    // Unsubscribing does not end the response — that is the route's call.
    assert.equal(a.writableEnded, false);
    assert.equal(a.listenerCount("close"), 0);
    assert.equal(a.listenerCount("error"), 0);
  });

  test("a response that is already finished is not subscribed", () => {
    const hub = createEvents();
    const ended = new FakeResponse();
    ended.writableEnded = true;
    const off = hub.subscribe(ended);
    assert.equal(hub.count(), 0);
    assert.deepEqual(ended.chunks, []);
    off();
    const destroyed = new FakeResponse();
    destroyed.destroyed = true;
    hub.subscribe(destroyed);
    assert.equal(hub.count(), 0);
  });
});

describe("publish", () => {
  test("every subscriber gets id, event and JSON data, with ids counting up", () => {
    const hub = createEvents();
    const a = new FakeResponse();
    const b = new FakeResponse();
    hub.subscribe(a);
    hub.subscribe(b);
    const row = { id: "ac-process", payload: { company: "Acme", note: "line one\nline two" }, updated_at: "2026-12-08T10:00:00.000Z", deleted: false };
    assert.equal(hub.publish("job", row), 1);
    assert.equal(hub.publish("setting", { key: "weights", payload: [1, 2] }), 2);
    assert.equal(hub.publish("providers"), 3);

    for (const res of [a, b]) {
      const got = eventsOf(res).slice(1);
      assert.deepEqual(got.map(e => [e.id, e.event]), [["1", "job"], ["2", "setting"], ["3", "providers"]]);
      // JSON keeps a newline inside a string escaped, so each event is a single data line.
      assert.equal(got[0].data.length, 1);
      assert.deepEqual(JSON.parse(got[0].data[0]), row);
      assert.deepEqual(JSON.parse(got[1].data[0]), { key: "weights", payload: [1, 2] });
      assert.equal(got[2].data[0], "null");
    }
    assert.ok(a.text.endsWith("\n\n"));
    assert.ok(a.text.includes("id: 1\nevent: job\ndata: {"));
    hub.close();
  });

  test("a subscriber with a view gets each event as its view shows it; the others get it as published", () => {
    const logged = [];
    const hub = createEvents({ log: line => logged.push(line) });
    const full = new FakeResponse();
    const phone = new FakeResponse();
    const seen = [];
    hub.subscribe(full);
    hub.subscribe(phone, {
      view(type, data) {
        seen.push(type);
        if (type === "secret") return undefined;               // not for this subscriber at all
        if (type === "broken") throw new Error("view failed");
        return type === "setting" ? { ...data, payload: "trimmed" } : data;
      }
    });
    const row = { key: "providers", payload: { alpha: { binaryPath: "C:/x.exe" } } };
    hub.publish("setting", row);
    hub.publish("secret", { a: 1 });
    hub.publish("broken", { b: 2 });
    hub.publish("job", { id: "j" });

    assert.deepEqual(eventsOf(full).slice(1).map(e => [e.id, e.event, JSON.parse(e.data[0])]),
      [["1", "setting", row], ["2", "secret", { a: 1 }], ["3", "broken", { b: 2 }], ["4", "job", { id: "j" }]]);
    // The ids stay the published ones: a skipped event leaves a gap, never a renumbering.
    assert.deepEqual(eventsOf(phone).slice(1).map(e => [e.id, e.event, JSON.parse(e.data[0])]),
      [["1", "setting", { key: "providers", payload: "trimmed" }], ["4", "job", { id: "j" }]]);
    assert.deepEqual(seen, ["setting", "secret", "broken", "job"]);
    assert.deepEqual(row.payload, { alpha: { binaryPath: "C:/x.exe" } }, "the published data itself is not changed");
    assert.ok(logged.some(line => /view failed/.test(line)), "a view that fails is reported and that event is not sent");
    assert.equal(hub.count(), 2, "a failing view does not cut the subscriber off");
    hub.close();
  });

  test("ids keep counting with nobody listening", () => {
    const hub = createEvents();
    assert.equal(hub.publish("job", {}), 1);
    assert.equal(hub.publish("job", {}), 2);
    const res = new FakeResponse();
    hub.subscribe(res);
    assert.equal(hub.publish("job", {}), 3);
    assert.deepEqual(eventsOf(res).map(e => e.id), ["2", "3"]);
    hub.close();
  });

  test("a subscriber whose write throws is dropped; publish does not throw and the others still get the event", () => {
    const hub = createEvents();
    const dead = new FakeResponse();
    const alive = new FakeResponse();
    hub.subscribe(dead);
    hub.subscribe(alive);
    dead.write = () => { throw new Error("write after end"); };
    assert.doesNotThrow(() => hub.publish("job", { id: "a" }));
    assert.equal(hub.count(), 1);
    assert.equal(dead.destroyed, true);
    assert.deepEqual(eventsOf(alive).map(e => e.event), ["hello", "job"]);
    assert.doesNotThrow(() => hub.publish("job", { id: "b" }));
    hub.close();
  });

  test("a subscriber that is already destroyed or ended is dropped quietly", () => {
    const hub = createEvents();
    const gone = new FakeResponse();
    hub.subscribe(gone);
    gone.destroyed = true;
    gone.write = () => { throw new Error("must not be written to"); };
    hub.publish("job", {});
    assert.equal(hub.count(), 0);
  });

  test("a slow subscriber is cut off once its backlog passes the limit, instead of buffering forever", () => {
    const hub = createEvents({ maxBufferedBytes: 1000 });
    const slow = new FakeResponse();
    const fast = new FakeResponse();
    hub.subscribe(slow);
    hub.subscribe(fast);
    // A stalled socket: writes are accepted into memory and never drain.
    slow.write = function (chunk) { this.chunks.push(String(chunk)); this.writableLength += Buffer.byteLength(String(chunk)); return false; };
    const big = { blob: "x".repeat(400) };
    for (let i = 0; i < 10; i++) hub.publish("job", big);
    assert.equal(slow.destroyed, true);
    assert.equal(hub.count(), 1);
    assert.ok(slow.writableLength < 2000, "the backlog stops growing once the subscriber is dropped");
    assert.equal(eventsOf(fast).filter(e => e.event === "job").length, 10);
    hub.close();
  });

  test("a subscriber that errors while being dropped still cannot throw into publish", () => {
    const hub = createEvents();
    const nasty = new FakeResponse();
    hub.subscribe(nasty);
    nasty.write = () => { throw new Error("boom"); };
    nasty.destroy = () => { throw new Error("destroy also fails"); };
    assert.doesNotThrow(() => hub.publish("job", {}));
    assert.equal(hub.count(), 0);
  });

  test("an event type cannot break the framing", () => {
    const hub = createEvents();
    const res = new FakeResponse();
    hub.subscribe(res);
    hub.publish("job\nevent: evil\n\ndata: x", { a: 1 });
    const got = eventsOf(res).slice(1);
    assert.equal(got.length, 1);
    assert.equal(got[0].event, "jobevent: evildata: x");
    hub.close();
  });
});

describe("cleanup", () => {
  test("a response that closes or errors is removed", () => {
    const hub = createEvents();
    const closing = new FakeResponse();
    const erroring = new FakeResponse();
    hub.subscribe(closing);
    hub.subscribe(erroring);
    assert.equal(hub.count(), 2);
    closing.emit("close");
    assert.equal(hub.count(), 1);
    erroring.emit("error", new Error("ECONNRESET"));
    assert.equal(hub.count(), 0);
    assert.equal(closing.listenerCount("close"), 0);
    assert.equal(erroring.listenerCount("error"), 0);
    assert.doesNotThrow(() => hub.publish("job", {}));
  });

  test("close() ends every subscriber and stops the heartbeat; the hub can be used again", () => {
    const timers = [];
    const cleared = [];
    const hub = createEvents({
      setInterval: (fn, ms) => { const t = { fn, ms, unref() { this.unrefd = true; return this; } }; timers.push(t); return t; },
      clearInterval: t => cleared.push(t)
    });
    const a = new FakeResponse();
    const b = new FakeResponse();
    hub.subscribe(a);
    hub.subscribe(b);
    hub.close();
    assert.equal(hub.count(), 0);
    assert.equal(a.writableEnded, true);
    assert.equal(b.writableEnded, true);
    assert.deepEqual(cleared, [timers[0]]);
    const c = new FakeResponse();
    hub.subscribe(c);
    assert.equal(hub.count(), 1);
    assert.equal(timers.length, 2);
    hub.close();
  });
});

describe("heartbeat", () => {
  test("one unref'd 25 s timer runs while there are subscribers and stops with the last one", () => {
    const timers = [];
    const cleared = [];
    const hub = createEvents({
      setInterval: (fn, ms) => { const t = { fn, ms, unrefd: false, unref() { this.unrefd = true; return this; } }; timers.push(t); return t; },
      clearInterval: t => cleared.push(t)
    });
    assert.equal(timers.length, 0, "no timer before anyone subscribes");
    const a = new FakeResponse();
    const b = new FakeResponse();
    const offA = hub.subscribe(a);
    const offB = hub.subscribe(b);
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 25000);
    assert.equal(timers[0].unrefd, true);

    timers[0].fn();
    for (const res of [a, b]) {
      const beats = parse(res.text).filter(e => e.comments.length);
      assert.equal(beats.length, 1);
      assert.equal(beats[0].event, undefined);
      assert.deepEqual(beats[0].data, []);
    }
    assert.match(a.text, /\n\n: [^\n]*\n\n$/);

    offA();
    assert.deepEqual(cleared, []);
    offB();
    assert.deepEqual(cleared, [timers[0]]);
  });

  test("a heartbeat to a dead subscriber drops it instead of throwing out of the timer", () => {
    const timers = [];
    const hub = createEvents({
      setInterval: (fn, ms) => { const t = { fn, ms, unref() { return this; } }; timers.push(t); return t; },
      clearInterval: () => {}
    });
    const dead = new FakeResponse();
    hub.subscribe(dead);
    dead.write = () => { throw new Error("EPIPE"); };
    assert.doesNotThrow(() => timers[0].fn());
    assert.equal(hub.count(), 0);
  });

  test("the real timer is unref'd, so an idle hub never keeps the process alive", () => {
    let made = null;
    const hub = createEvents({
      heartbeatMs: 60000,
      setInterval: (fn, ms) => (made = setInterval(fn, ms))
    });
    hub.subscribe(new FakeResponse());
    // close() in finally: if the assertion fails, a live timer must not hang the test run.
    try { assert.equal(made.hasRef(), false); }
    finally { hub.close(); }
  });

  test("with real timers a comment arrives on schedule", async () => {
    const hub = createEvents({ heartbeatMs: 15 });
    const res = new FakeResponse();
    hub.subscribe(res);
    // The timer is unref'd, so hold the loop open ourselves while we wait for it.
    const deadline = Date.now() + 2000;
    while (!parse(res.text).some(e => e.comments.length) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10));
    }
    assert.ok(parse(res.text).some(e => e.comments.length), "expected a heartbeat comment");
    hub.close();
  });
});

describe("over a real loopback connection", () => {
  test("a client reads framed events, and hanging up unsubscribes it", async () => {
    const hub = createEvents();
    const server = http.createServer((req, res) => {
      hub.subscribe(res, { lastEventId: req.headers["last-event-id"] });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const { port } = server.address();
      const req = http.get({ host: "127.0.0.1", port, path: "/api/events", headers: { "Last-Event-ID": "41" } });
      const [res] = await once(req, "response");
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers["content-type"], "text/event-stream");
      assert.equal(res.headers["cache-control"], "no-cache");
      assert.equal(res.headers["x-accel-buffering"], "no");

      res.setEncoding("utf8");
      let text = "";
      res.on("data", chunk => { text += chunk; });
      const until = async check => {
        const deadline = Date.now() + 5000;
        while (!check() && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
        assert.ok(check(), `timed out; got: ${JSON.stringify(text)}`);
      };

      await until(() => eventsOf({ text }).length === 1);
      assert.equal(hub.count(), 1);
      assert.deepEqual(JSON.parse(eventsOf({ text })[0].data[0]), { reconnect: true, lastEventId: "41", latest: 0 });

      hub.publish("task", { id: "tailor-1", state: "waiting" });
      await until(() => eventsOf({ text }).length === 2);
      const task = eventsOf({ text })[1];
      assert.deepEqual([task.id, task.event, JSON.parse(task.data[0])], ["1", "task", { id: "tailor-1", state: "waiting" }]);

      req.destroy();
      await until(() => hub.count() === 0);
      assert.doesNotThrow(() => hub.publish("task", { id: "tailor-1", state: "done" }));
    } finally {
      hub.close();
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    }
  });

  test("close() lets server.close() finish while a client is still connected, and leaves no listeners on the response", async () => {
    const hub = createEvents();
    let response = null;
    const server = http.createServer((req, res) => {
      response = res;
      hub.subscribe(res);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address();
    const req = http.get({ host: "127.0.0.1", port, path: "/api/events", agent: false });
    const [res] = await once(req, "response");
    res.resume();
    const ended = once(res, "end");
    assert.equal(hub.count(), 1);

    hub.close();
    assert.equal(hub.count(), 0);
    await ended;                       // the client sees a clean end of stream, so it reconnects later
    assert.equal(response.listenerCount("close"), 0);
    server.close();
    // Without close() ending the stream this would wait for the client forever.
    await once(server, "close");
  });
});

// Probes for the ways this layer could break.
describe("hardening", () => {
  test("a socket error that arrives after close() or after a drop cannot crash the process", () => {
    const hub = createEvents();
    const closed = new FakeResponse();
    // A response whose connection lingers after end(), as a real one does until the socket is flushed.
    closed.end = function () { this.writableEnded = true; };
    hub.subscribe(closed);
    hub.close();
    assert.equal(hub.count(), 0);
    // An EventEmitter with no "error" listener throws on emit("error") — in a server, that is a crash.
    assert.doesNotThrow(() => closed.emit("error", new Error("ECONNRESET")));

    const dropped = new FakeResponse();
    dropped.destroy = function () { this.destroyed = true; };
    hub.subscribe(dropped);
    dropped.write = () => { throw new Error("EPIPE"); };
    hub.publish("job", {});
    assert.equal(hub.count(), 0);
    assert.doesNotThrow(() => dropped.emit("error", new Error("ECONNRESET")));
  });

  test("data that cannot be sent as JSON is skipped and logged; publish never throws into the write that caused it", () => {
    const logged = [];
    const hub = createEvents({ log: line => logged.push(String(line)) });
    const res = new FakeResponse();
    hub.subscribe(res);
    const circular = { id: "a" };
    circular.self = circular;
    assert.doesNotThrow(() => hub.publish("job", circular));
    assert.doesNotThrow(() => hub.publish("task", { costMicros: 10n }));
    assert.deepEqual(eventsOf(res).map(e => e.event), ["hello"], "a broken event must not reach subscribers half-made");
    assert.equal(logged.length, 2);
    assert.match(logged[0], /job/);

    // The hub still works, and ids still only go up.
    const id = hub.publish("job", { id: "b" });
    const got = eventsOf(res).at(-1);
    assert.deepEqual([got.event, got.id, JSON.parse(got.data[0])], ["job", String(id), { id: "b" }]);
    assert.ok(id >= 1);
    hub.close();
  });

  test("unsubscribing twice, or after close(), is harmless and never stops a heartbeat that others still need", () => {
    const timers = [];
    const cleared = [];
    const hub = createEvents({
      setInterval: (fn, ms) => { const t = { fn, ms, unref() { return this; } }; timers.push(t); return t; },
      clearInterval: t => cleared.push(t)
    });
    const a = new FakeResponse();
    const offA = hub.subscribe(a);
    hub.close();
    assert.deepEqual(cleared, [timers[0]]);
    const b = new FakeResponse();
    hub.subscribe(b);
    assert.equal(timers.length, 2);
    offA();                             // a stale unsubscribe from before the close
    offA();
    assert.equal(hub.count(), 1);
    assert.deepEqual(cleared, [timers[0]], "b's heartbeat must still be running");
    timers[1].fn();
    assert.equal(parse(b.text).filter(e => e.comments.length).length, 1);
    hub.close();
  });

  test("many subscribers coming and going leave nothing behind", () => {
    const timers = [];
    const cleared = [];
    const hub = createEvents({
      setInterval: (fn, ms) => { const t = { fn, ms, unref() { return this; } }; timers.push(t); return t; },
      clearInterval: t => cleared.push(t)
    });
    const all = [];
    for (let i = 0; i < 50; i++) {
      const res = new FakeResponse();
      all.push(res);
      hub.subscribe(res);
      if (i % 3 === 0) res.emit("close");
      else if (i % 3 === 1) res.destroyed = true;      // found dead at the next publish
    }
    hub.publish("job", { id: "x" });
    assert.equal(hub.count(), all.filter((_, i) => i % 3 === 2).length);
    hub.close();
    assert.equal(hub.count(), 0);
    assert.equal(timers.length, cleared.length, "every heartbeat timer that was started was stopped");
    for (const res of all) assert.equal(res.listenerCount("close"), 0);
  });
});

// The server's own listeners: the scheduler looks again when the providers
// change, which the providers route announces on this feed.
describe("listen", () => {
  test("a listener hears every event published after it started, with the data as published", () => {
    const hub = createEvents({ log: () => {} });
    const heard = [];
    hub.publish("job", { id: "before" });
    const off = hub.listen((type, data) => heard.push([type, data]));
    const data = { changed: "models" };
    hub.publish("providers", data);
    hub.publish("job", { id: "a" });
    assert.deepEqual(heard.map(([type]) => type), ["providers", "job"]);
    assert.equal(heard[0][1], data, "the very object published");
    off();
    hub.publish("providers", { changed: "catalog" });
    assert.equal(heard.length, 2, "nothing after it stopped");
    assert.doesNotThrow(() => off(), "stopping twice is harmless");
    hub.close();
  });

  test("subscribers are sent the event first, and a listener that throws is logged, not thrown, and stops no one", () => {
    const logged = [];
    const hub = createEvents({ log: line => logged.push(String(line)) });
    const res = new FakeResponse();
    hub.subscribe(res);
    const order = [];
    hub.listen(type => { order.push(`first ${type} after ${eventsOf(res).length} frames`); throw new Error("listener broke"); });
    hub.listen(type => order.push(`second ${type}`));
    assert.doesNotThrow(() => hub.publish("providers", { changed: "providers", id: "alpha" }));
    assert.deepEqual(order, ["first providers after 2 frames", "second providers"]);
    assert.equal(logged.length, 1);
    assert.match(logged[0], /listener of "providers" events failed \(listener broke\)/);
    hub.close();
  });

  test("an event that cannot be sent as JSON reaches no listener either", () => {
    const hub = createEvents({ log: () => {} });
    const heard = [];
    hub.listen(type => heard.push(type));
    hub.publish("task", { big: 1n });
    assert.deepEqual(heard, []);
    assert.throws(() => hub.listen("not a function"), TypeError);
    hub.close();
  });
});
