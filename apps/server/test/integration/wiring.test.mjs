// How the real parts are put together: what ctx carries, the listeners,
// start-up output, shutdown order, and the pipeline list.
//
// Run: node --test "apps/server/test/integration/*.test.mjs"
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";

import {
  createApp, waitLimitMsFrom, createHttpServer,
  DEFAULT_WAIT_HOURS, REQUEST_TIMEOUT_MS, HEADERS_TIMEOUT_MS
} from "../../src/app.mjs";
import { run } from "../../src/index.mjs";
import { PIPELINES } from "../../src/pipelines/index.mjs";
import { LIMITS } from "../../src/tasks/engine.mjs";
import {
  boot, fakeRuntime, stubFetch, tempDir, removeDir, request, openFeed, until, resumeDocx, page, postingPage
} from "./helpers.mjs";

const HOUR = 3600_000;

describe("the pipeline list", () => {
  test("PIPELINES names exactly the kinds the engine has limits for, each a function", () => {
    assert.deepEqual(Object.keys(PIPELINES).sort(), Object.keys(LIMITS).sort());
    for (const [kind, fn] of Object.entries(PIPELINES)) assert.equal(typeof fn, "function", kind);
    assert.ok(Object.isFrozen(PIPELINES));
  });

  test("the real app loads it when none is handed in, and /api/health lists every kind", async () => {
    const h = await boot({ pipelines: undefined });
    try {
      assert.equal(h.ctx.pipelines, PIPELINES);
      const health = await h.get("/api/health");
      assert.equal(health.status, 200);
      for (const kind of Object.keys(LIMITS)) assert.ok(health.json.capabilities.includes(kind), kind);
      // A kind the engine does not know is refused before anything starts.
      const bad = await h.post("/api/tasks", { kind: "constructor" });
      assert.equal(bad.status, 400);
    } finally { await h.cleanup(); }
  });
});

describe("what ctx carries", () => {
  test("applyWaitLimitMs: 3 hours by default, JOB_HOUND_WAIT_HOURS when it is a number, an option over both", async () => {
    assert.equal(DEFAULT_WAIT_HOURS, 3);
    assert.equal(waitLimitMsFrom(undefined), 3 * HOUR);
    assert.equal(waitLimitMsFrom(" 1.5 "), 1.5 * HOUR);
    const said = [];
    for (const bad of ["soon", "0", "-2", "Infinity"]) assert.equal(waitLimitMsFrom(bad, l => said.push(l)), 3 * HOUR, bad);
    assert.equal(said.length, 4);
    assert.match(said[0], /^JOB_HOUND_WAIT_HOURS is "soon", which is not a number of hours above 0, so questions wait 3 hours\.$/);

    const plain = await boot({ start: false });
    const fromEnv = await boot({ start: false, env: { JOB_HOUND_WAIT_HOURS: "0.5" } });
    const typo = await boot({ start: false, env: { JOB_HOUND_WAIT_HOURS: "three" } });
    const given = await boot({ start: false, env: { JOB_HOUND_WAIT_HOURS: "0.5" }, applyWaitLimitMs: 1234 });
    try {
      assert.equal(plain.ctx.applyWaitLimitMs, 3 * HOUR);
      assert.equal(fromEnv.ctx.applyWaitLimitMs, 0.5 * HOUR);
      assert.equal(typo.ctx.applyWaitLimitMs, 3 * HOUR);
      assert.ok(typo.logged.some(l => /JOB_HOUND_WAIT_HOURS is "three"/.test(l)), typo.logged.join("\n"));
      assert.equal(given.ctx.applyWaitLimitMs, 1234);
    } finally {
      for (const h of [plain, fromEnv, typo, given]) await h.cleanup();
    }
  });

  test("ctx.internal carries the helpers' base URL (url and baseUrl) beside the real port, on 127.0.0.1", async () => {
    const h = await boot();
    try {
      assert.equal(h.ctx.internal.port, h.port);
      assert.equal(h.ctx.internal.url, `http://127.0.0.1:${h.port}`);
      assert.equal(h.ctx.internal.baseUrl, `http://127.0.0.1:${h.port}`);
      // That address is the one the internal routes answer on.
      const token = h.ctx.internal.tokenFor("apply-x-abcdef");
      const r = await request(h.port, "GET", "/internal/tasks/apply-x-abcdef/approved", { headers: { authorization: `Bearer ${token}` } });
      assert.equal(r.status, 200);
      assert.deepEqual(r.json, { ok: true, approved: false });
    } finally { await h.cleanup(); }
  });

  test("whatever host the main listener is on, 127.0.0.1 answers on the same port, and stop() closes both", async t => {
    // An IPv6-only loopback listener is the case the helpers could not reach.
    const probe = net.createServer();
    const ipv6 = await new Promise(resolve => {
      probe.once("error", () => resolve(false));
      probe.listen({ host: "::1", port: 0 }, () => probe.close(() => resolve(true)));
    });
    if (!ipv6) { t.skip("this computer has no IPv6 loopback"); return; }

    const h = await boot({ host: "::1" });
    try {
      // The program header is bound to the port, not the address: it works on both.
      const v6 = await request(h.port, "GET", "/api/health", { host: "::1", headers: { host: `[::1]:${h.port}` }, key: h.root });
      assert.equal(v6.status, 200);
      assert.ok(v6.json.dataDir, "trusted on [::1]");
      const v4 = await request(h.port, "GET", "/api/health", { key: h.root });
      assert.equal(v4.status, 200);
      assert.ok(v4.json.dataDir, "trusted on 127.0.0.1 too");
      // Without it, locked on both.
      assert.equal((await request(h.port, "GET", "/api/health", { host: "::1", headers: { host: `[::1]:${h.port}` } })).json.locked, true);
      assert.equal((await request(h.port, "GET", "/api/health")).json.locked, true);
      assert.equal(h.ctx.internal.url, `http://127.0.0.1:${h.port}`);
    } finally { await h.cleanup(); }
    // Both closed: the port can be taken again on both addresses.
    for (const host of ["127.0.0.1", "::1"]) {
      const again = net.createServer();
      await new Promise((resolve, reject) => { again.once("error", reject); again.listen({ host, port: h.port }, resolve); });
      await new Promise(resolve => again.close(resolve));
    }
  });

  test("the listeners give a request half an hour to arrive (a 40 MB upload on a slow phone link) but the headers only a minute", async () => {
    assert.equal(REQUEST_TIMEOUT_MS, 30 * 60 * 1000);
    assert.equal(HEADERS_TIMEOUT_MS, 60 * 1000);
    const one = createHttpServer(() => {});
    assert.equal(one.requestTimeout, REQUEST_TIMEOUT_MS);
    assert.equal(one.headersTimeout, HEADERS_TIMEOUT_MS);

    // And they are what the app really listens with.
    const made = [];
    const original = http.createServer;
    http.createServer = (...args) => { const s = original.apply(http, args); made.push(s); return s; };
    let h;
    try { h = await boot(); }
    finally { http.createServer = original; }
    try {
      assert.ok(made.length >= 1);
      for (const s of made) {
        assert.equal(s.requestTimeout, REQUEST_TIMEOUT_MS);
        assert.equal(s.headersTimeout, HEADERS_TIMEOUT_MS);
      }
    } finally { await h.cleanup(); }
  });

  test("a phone listener gets the same upload timeouts as the main one", async () => {
    // A made-up Tailscale adapter, and every listener on its address moved to
    // a free loopback port: nothing outside this computer is opened.
    const TS = "100.100.1.2";
    const made = [];
    const originalCreate = http.createServer;
    const originalNics = os.networkInterfaces;
    os.networkInterfaces = () => ({ Tailscale: [{ family: "IPv4", address: TS, internal: false }] });
    http.createServer = (...args) => {
      const s = originalCreate.apply(http, args);
      const listen = s.listen;
      s.listen = function (opts, ...rest) {
        if (opts && typeof opts === "object" && opts.host === TS) { made.push(s); return listen.call(this, { ...opts, host: "127.0.0.1", port: 0 }, ...rest); }
        return listen.call(this, opts, ...rest);
      };
      return s;
    };
    let h;
    try {
      h = await boot({ start: false });
      h.ctx.store.setSetting("remote", { enabled: true, bind: "tailscale" });
      await h.app.start();
    } finally {
      http.createServer = originalCreate;
      os.networkInterfaces = originalNics;
    }
    try {
      assert.equal(made.length, 1, h.logged.join("\n"));
      assert.equal(made[0].listening, true);
      assert.equal(made[0].requestTimeout, REQUEST_TIMEOUT_MS);
      assert.equal(made[0].headersTimeout, HEADERS_TIMEOUT_MS);
    } finally { await h.cleanup(); }
    assert.equal(made[0].listening, false, "stop() closes the phone listener too");
  });

  test("the fetch pipelines get, when none is handed in, never reaches this computer or the local network", async () => {
    // Built directly: boot() always hands in a stub, and this is about the real default.
    const dataDir = tempDir();
    const app = await createApp({ dataDir, port: 0, env: {}, runtime: fakeRuntime(), scheduler: false, log: () => {} });
    try {
      assert.equal(typeof app.ctx.fetch, "function");
      assert.notEqual(app.ctx.fetch, globalThis.fetch);
      // Every one of these is refused before anything is sent (no network is touched).
      for (const url of ["http://127.0.0.1:8787/api/settings", "http://localhost/", "http://192.168.1.1/", "http://[::1]/", "http://2130706433/", "http://printer/", "http://nas.local/", "file:///C:/x"]) {
        await assert.rejects(app.ctx.fetch(url), err => err instanceof Error && /did not open it/.test(err.message), url);
      }
    } finally {
      await app.stop();
      removeDir(dataDir);
    }
  });
});

test("that fetch believes the certificates the computer trusts too, from the first request on and not at start", async t => {
  const did = [];
  t.mock.method(tls, "getCACertificates", kind => [kind]);
  t.mock.method(tls, "setDefaultCACertificates", list => { did.push(list); });
  t.mock.method(globalThis, "fetch", async url => { did.push(url); return new Response("ok"); });
  const dataDir = tempDir();
  const app = await createApp({ dataDir, port: 0, env: {}, runtime: fakeRuntime(), scheduler: false, log: () => {} });
  try {
    await app.start();
    assert.deepEqual(did, []);
    assert.equal(await (await app.ctx.fetch("https://jobs.example.com/1")).text(), "ok");
    await app.ctx.fetch("https://jobs.example.com/2");
    assert.deepEqual(did, [["default", "system"], "https://jobs.example.com/1", "https://jobs.example.com/2"]);
  } finally {
    await app.stop();
    removeDir(dataDir);
  }
});

describe("start-up output", () => {
  function harness(argv, create) {
    const out = [], err = [], signals = new Map();
    const { promise: exited, resolve } = Promise.withResolvers();
    return {
      out, err, signals, exited,
      // Not a terminal: no start-up link (it is printed only on Windows, in a terminal).
      run: () => run({ argv, env: {}, create, tty: false, out: l => out.push(l), err: l => err.push(l), onSignal: (n, fn) => signals.set(n, fn), exit: code => resolve(code) })
    };
  }
  // The real createApp with every real part except the model.
  const real = extra => opts => createApp({ ...opts, runtime: fakeRuntime(), scheduler: false, ...extra });

  test("a taken port is one line on standard error (no stack), nothing else is printed, and the exit code is 1", async () => {
    const blocker = http.createServer();
    await new Promise(resolve => blocker.listen({ host: "127.0.0.1", port: 0 }, resolve));
    const taken = blocker.address().port;
    const dataDir = tempDir();
    try {
      const h = harness(["--port", String(taken), "--data-dir", dataDir], real());
      assert.equal(await h.run(), 1);
      assert.equal(h.err.length, 1, h.err.join("\n"));
      assert.match(h.err[0], new RegExp(`^Port ${taken} is already in use[^\\n]*\\.$`));
      assert.doesNotMatch(h.err[0], /\bat \S+:\d+|EADDRINUSE|node:/);
      assert.deepEqual(h.out, []);
      assert.equal(h.signals.size, 0);
    } finally {
      await new Promise(resolve => blocker.close(resolve));
    }
    // Everything it opened was closed again: the folder can be deleted.
    removeDir(dataDir);
    assert.equal(fs.existsSync(dataDir), false);
  });

  test("a clean start with the real parts prints exactly two lines: the banner and how to open it", async () => {
    const dataDir = tempDir();
    const h = harness(["--port", "0", "--data-dir", dataDir], real());
    try {
      assert.equal(await h.run(), undefined);
      assert.equal(h.out.length, 2, h.out.join("\n"));
      assert.match(h.out[0], /^Job Hound is running at http:\/\/127\.0\.0\.1:\d+ — data folder: /);
      assert.equal(h.out[1], `Open it in a browser: npm run open -- --data-dir "${path.resolve(dataDir)}"`);
    } finally {
      h.signals.get("SIGINT")?.();
      await h.exited;
      removeDir(dataDir);
    }
  });

  test("--help names JOB_HOUND_WAIT_HOURS, the one setting with no flag", async () => {
    const h = harness(["--help"], real());
    assert.equal(await h.run(), 0);
    assert.match(h.out.join("\n"), /JOB_HOUND_WAIT_HOURS sets how long an application waits for your answer before going on without it \(default 3\)\./);
  });

  test("the banner itself is one line, and Ctrl+C closes everything", async () => {
    const dataDir = tempDir();
    const h = harness(["--port", "0", "--data-dir", dataDir], real());
    assert.equal(await h.run(), undefined);
    const banners = h.out.filter(l => l.startsWith("Job Hound is running"));
    assert.equal(banners.length, 1);
    assert.doesNotMatch(banners[0], /\n/);
    const port = Number(/127\.0\.0\.1:(\d+)/.exec(banners[0])[1]);
    assert.equal((await request(port, "GET", "/api/health")).status, 200);
    h.signals.get("SIGINT")();
    assert.equal(await h.exited, 0);
    await assert.rejects(request(port, "GET", "/api/health"));
    removeDir(dataDir);
  });
});

describe("shutdown", () => {
  test("stop() cancels every task, the feed hears it, and nothing logs a failed save", async () => {
    const runtime = fakeRuntime({
      // The fit analysis says "weak", so tailoring stops to ask the user.
      answer: () => ({
        fit: { score: 3, verdict: "weak", summary: "Little overlap.", strengths: [], gaps: ["aseptic"], dealbreakers: [] },
        requirements: [], questions: [], keywords: [], comment: "A stretch."
      })
    });
    const LINK = "https://careers.betafoods.example/jobs/77";
    const h = await boot({ runtime, fetch: stubFetch(page(LINK, postingPage())) });
    const dataDir = h.root;
    let feed;
    try {
      assert.equal((await h.request("PUT", "/api/documents/Alex%20Resume.docx", { body: resumeDocx() })).status, 200);
      // Three roles: a second tailor for the SAME role would be answered with
      // the first one (routes/tasks.mjs, `already`).
      const job = n => ({ id: `j${n}`, company: "Beta Foods", role: "Process Engineer", link: LINK });
      const id = await h.startTask({ kind: "tailor", job: job(1) });
      await h.waitingFor(id, "low-fit");
      const second = await h.startTask({ kind: "tailor", job: job(2) });
      await h.waitingFor(second, "low-fit");
      // Two tailoring runs at a time: the third waits in the queue.
      const queued = await h.startTask({ kind: "tailor", job: job(3) });
      assert.equal((await h.task(queued)).state, "queued");
      feed = await openFeed(h.port, { key: h.root });
      await feed.next("hello");

      await h.app.stop();
      // The feed was told about the cancel before it was closed.
      await until(() => feed.ended, "the feed to end");
      for (const one of [id, second, queued]) {
        const last = feed.events.filter(e => e.event === "task" && e.data.id === one).at(-1);
        assert.equal(last?.data.state, "cancelled", JSON.stringify(feed.events.map(e => [e.event, e.data?.id, e.data?.state])));
      }
      assert.ok(!h.logged.some(l => /couldn't save task|did not close cleanly/.test(l)), h.logged.join("\n"));

      // The same folder again: what stop() wrote is what is read back.
      const again = await boot({ dataDir, runtime: fakeRuntime() });
      try {
        for (const one of [id, second]) {
          const task = await again.task(one);
          assert.equal(task.state, "cancelled");
          assert.ok(task.progress.some(p => /Job Hound is closing, so this was stopped\. Start it again from the app\./.test(p.line)));
        }
        assert.equal((await again.task(queued)).state, "cancelled");
        assert.ok(!again.logged.some(l => /couldn't save task|restored/.test(l) && /couldn't/.test(l)), again.logged.join("\n"));
      } finally { await again.app.stop(); }
    } finally {
      feed?.close();
      await h.app.stop();
      removeDir(dataDir);
    }
  });
});

describe("the scheduler, wired to the real engine and store", () => {
  test("asking for a run (the app's Run now) starts a search task at once", async () => {
    const h = await boot({ scheduler: true, pipelines: undefined });
    try {
      const put = await h.put("/api/settings/agent", { payload: { enabled: true, run_requested: "2026-12-08T09:59:00.000Z" } });
      assert.equal(put.status, 200);
      const search = await until(async () => (await h.get("/api/tasks")).json.tasks.find(t => t.kind === "search"), "a search task");
      const done = await h.finished(search.id);
      // No profile yet: the search ends with a sentence saying what to do, and the request is answered.
      assert.equal(done.state, "done");
      assert.match(done.result.message, /no target job titles/);
      const agent = (await h.get("/api/settings/agent")).json.row.payload;
      assert.equal(agent.run_requested, null);
    } finally { await h.cleanup(); }
  });
});
