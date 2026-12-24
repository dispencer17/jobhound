// Where the proxy learns that the candidate approved: the local server's
// approval route for the task, or — only when no URL is
// configured — a file that is bound to this task.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { join } from "node:path";
import { writeFileSync, rmSync, mkdirSync, symlinkSync, linkSync, utimesSync } from "node:fs";
import { createApprovalSource, ApprovalConfigError, APPROVAL_TIMEOUT_MS } from "../src/approval.mjs";
import { tempDir, startApprovalServer, sleep } from "./helpers.mjs";

const TOKEN = "test-token-0123456789abcdef";
const NONCE = "nonce-0123456789abcdef0123456789";

function urlSource(url, over = {}) {
  const logs = [];
  const taskDir = tempDir("jh-gate-appr-");
  const source = createApprovalSource({
    env: { BROWSER_GATE_APPROVAL_URL: url, BROWSER_GATE_TOKEN: TOKEN, ...over.env },
    taskDir, browserDirs: [taskDir], log: l => logs.push(l), ...over.opts
  });
  return { source, logs, cleanup: () => rmSync(taskDir, { recursive: true, force: true }) };
}

describe("approval comes from the local server's route, asked before every gated action", () => {
  it("GETs the URL with the bearer token and accepts only 200 { approved: true }", async () => {
    const srv = await startApprovalServer(TOKEN);
    const { source, cleanup } = urlSource(srv.url);
    try {
      assert.equal(source.kind, "url");
      assert.equal(await source.ask(), false, "not approved yet");
      srv.state.approved = true;
      assert.equal(await source.ask(), true);
      assert.equal(srv.state.requests.length, 2);
      for (const r of srv.state.requests) {
        assert.equal(r.method, "GET");
        assert.equal(r.url, "/internal/tasks/t1/approved");
        assert.equal(r.authorization, `Bearer ${TOKEN}`);
      }
    } finally { await srv.close(); cleanup(); }
  });

  it("the answer is never remembered: every ask is a new request, and a withdrawn approval locks again", async () => {
    const srv = await startApprovalServer(TOKEN);
    const { source, cleanup } = urlSource(srv.url);
    try {
      srv.state.approved = true;
      assert.equal(await source.ask(), true);
      assert.equal(await source.ask(), true);
      srv.state.approved = false;
      assert.equal(await source.ask(), false);
      assert.equal(srv.state.requests.length, 3);
      await srv.close();
      assert.equal(await source.ask(), false, "server gone -> not approved, even though the last answer was yes once");
    } finally { await srv.close().catch(() => {}); cleanup(); }
  });

  const bodies = [
    ["the string \"true\"", 200, JSON.stringify({ approved: "true" })],
    ["the number 1", 200, JSON.stringify({ approved: 1 })],
    ["approved: false", 200, JSON.stringify({ ok: true, approved: false })],
    ["no approved field", 200, JSON.stringify({ ok: true })],
    ["an array", 200, JSON.stringify([{ approved: true }])],
    ["bare true", 200, "true"],
    ["null", 200, "null"],
    ["text that is not JSON", 200, "approved: true"],
    ["an empty body", 200, ""],
    ["JSON with trailing junk", 200, "{\"approved\":true} extra"],
    ["status 201 with approved true", 201, JSON.stringify({ approved: true })],
    ["status 204", 204, ""],
    ["status 401", 401, JSON.stringify({ approved: true })],
    ["status 403", 403, JSON.stringify({ approved: true })],
    ["status 404", 404, JSON.stringify({ approved: true })],
    ["status 500", 500, JSON.stringify({ approved: true })]
  ];
  for (const [what, status, body] of bodies) {
    it(`not approved when the server answers ${what}`, async () => {
      const srv = await startApprovalServer(TOKEN);
      srv.state.respond = (req, res) => { res.writeHead(status, { "content-type": "application/json" }); res.end(body); };
      const { source, cleanup } = urlSource(srv.url);
      try { assert.equal(await source.ask(), false); }
      finally { await srv.close(); cleanup(); }
    });
  }

  it("approved when the body is exactly the server's wire format { ok: true, approved: true }", async () => {
    const srv = await startApprovalServer(TOKEN);
    srv.state.respond = (req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, approved: true })); };
    const { source, cleanup } = urlSource(srv.url);
    try { assert.equal(await source.ask(), true); }
    finally { await srv.close(); cleanup(); }
  });

  it("a redirect is not followed and is not approval", async () => {
    const yes = await startApprovalServer(TOKEN);
    yes.state.approved = true;
    const srv = await startApprovalServer(TOKEN);
    // Closed in finally: a server left open after a failed check keeps the
    // test process alive, and the run hangs instead of reporting the failure.
    try {
      for (const status of [301, 302, 303, 307, 308]) {
        srv.state.respond = (req, res) => { res.writeHead(status, { location: yes.url }); res.end(JSON.stringify({ approved: true })); };
        const { source, cleanup } = urlSource(srv.url);
        try { assert.equal(await source.ask(), false, `status ${status}`); }
        finally { cleanup(); }
      }
      assert.equal(yes.state.requests.length, 0, "the redirect target was never contacted");
    } finally { await srv.close(); await yes.close(); }
  });

  it("a wrong token is the server's 401, so not approved", async () => {
    const srv = await startApprovalServer("the-real-token-0123456789");
    srv.state.approved = true;
    const { source, cleanup } = urlSource(srv.url);
    try { assert.equal(await source.ask(), false); }
    finally { await srv.close(); cleanup(); }
  });

  it("nothing listening means not approved", async () => {
    const srv = await startApprovalServer(TOKEN);
    const url = srv.url;
    await srv.close();
    const { source, cleanup } = urlSource(url);
    try { assert.equal(await source.ask(), false); }
    finally { cleanup(); }
  });

  it("an answer that takes longer than the limit is not approval (the limit is 5 s)", async () => {
    assert.equal(APPROVAL_TIMEOUT_MS, 5000);
    const srv = await startApprovalServer(TOKEN);
    const a = urlSource(srv.url, { opts: { timeoutMs: 150 } });
    try {
      // Slow to answer at all.
      srv.state.respond = (req, res) => { setTimeout(() => { res.writeHead(200); res.end(JSON.stringify({ approved: true })); }, 700); };
      const t0 = Date.now();
      assert.equal(await a.source.ask(), false);
      assert.ok(Date.now() - t0 < 650, "gave up at the limit instead of waiting for the answer");
      // Headers at once, body dribbled out past the limit: the limit is for the whole answer.
      srv.state.respond = (req, res) => { res.writeHead(200); res.write("{\"approved\":"); setTimeout(() => res.end("true}"), 700); };
      const t1 = Date.now();
      assert.equal(await a.source.ask(), false);
      assert.ok(Date.now() - t1 < 650);
    } finally { await sleep(750); await srv.close(); a.cleanup(); }
  });

  it("an oversized answer is not approval", async () => {
    const srv = await startApprovalServer(TOKEN);
    srv.state.respond = (req, res) => { res.writeHead(200); res.end(JSON.stringify({ approved: true, pad: "x".repeat(200000) })); };
    const { source, cleanup } = urlSource(srv.url);
    try { assert.equal(await source.ask(), false); }
    finally { await srv.close(); cleanup(); }
  });

  it("a half-configured URL is a start-up error, not a silently locked gate", () => {
    const taskDir = tempDir("jh-gate-appr-");
    const make = env => createApprovalSource({ env, taskDir, browserDirs: [taskDir], log: () => {} });
    try {
      assert.throws(() => make({ BROWSER_GATE_APPROVAL_URL: "http://127.0.0.1:1/x" }), ApprovalConfigError);
      assert.throws(() => make({ BROWSER_GATE_TOKEN: TOKEN }), ApprovalConfigError);
      assert.throws(() => make({ BROWSER_GATE_APPROVAL_URL: "not a url", BROWSER_GATE_TOKEN: TOKEN }), ApprovalConfigError);
      assert.throws(() => make({ BROWSER_GATE_APPROVAL_URL: "file:///C:/approved.json", BROWSER_GATE_TOKEN: TOKEN }), ApprovalConfigError);
      assert.throws(() => make({ BROWSER_GATE_APPROVAL_URL: "ftp://127.0.0.1/x", BROWSER_GATE_TOKEN: TOKEN }), ApprovalConfigError);
      // A token that can't travel in a header would make every ask fail
      // quietly; that is a host bug, so it stops the proxy instead.
      for (const token of ["two words", "line\nbreak", "tab\there", "é-accent", " lead"]) {
        assert.throws(() => make({ BROWSER_GATE_APPROVAL_URL: "http://127.0.0.1:1/x", BROWSER_GATE_TOKEN: token }), ApprovalConfigError, JSON.stringify(token));
      }
    } finally { rmSync(taskDir, { recursive: true, force: true }); }
  });

  it("BROWSER_GATE_PREAPPROVED=1 means review is switched off; any other value does not", async () => {
    const taskDir = tempDir("jh-gate-appr-");
    const make = env => createApprovalSource({ env, taskDir, browserDirs: [taskDir], log: () => {} });
    try {
      const on = make({ BROWSER_GATE_PREAPPROVED: "1" });
      assert.equal(on.kind, "preapproved");
      assert.equal(await on.ask(), true);
      for (const v of ["true", "yes", "0", " 1", "01", ""]) {
        const off = make({ BROWSER_GATE_PREAPPROVED: v });
        assert.equal(off.kind, "none", `PREAPPROVED=${JSON.stringify(v)}`);
        assert.equal(await off.ask(), false);
      }
    } finally { rmSync(taskDir, { recursive: true, force: true }); }
  });

  it("with nothing configured the gate stays locked and says so once", async () => {
    const taskDir = tempDir("jh-gate-appr-");
    const logs = [];
    try {
      const none = createApprovalSource({ env: {}, taskDir, browserDirs: [taskDir], log: l => logs.push(l) });
      assert.equal(none.kind, "none");
      assert.equal(await none.ask(), false);
      assert.equal(logs.length, 1);
      assert.match(logs[0], /locked/i);
    } finally { rmSync(taskDir, { recursive: true, force: true }); }
  });

  it("when a URL is configured the approval file is ignored", async () => {
    const srv = await startApprovalServer(TOKEN);
    const outside = tempDir("jh-gate-appr-out-");
    const file = join(outside, "approval.json");
    const { source, cleanup } = urlSource(srv.url, { env: { BROWSER_GATE_APPROVAL_FILE: file, BROWSER_GATE_TASK_ID: "t1", BROWSER_GATE_APPROVAL_NONCE: NONCE } });
    try {
      writeFileSync(file, JSON.stringify({ approved: true, taskId: "t1", nonce: NONCE }));
      assert.equal(source.kind, "url");
      assert.equal(await source.ask(), false, "the server says no; the file does not count");
    } finally { await srv.close(); cleanup(); rmSync(outside, { recursive: true, force: true }); }
  });
});

describe("the approval file, kept only as a fallback", () => {
  function fileSetup({ place } = {}) {
    const taskDir = tempDir("jh-gate-appr-task-");
    const outside = tempDir("jh-gate-appr-out-");
    const outputDir = join(taskDir, ".browser-output");
    const file = place ? place({ taskDir, outside, outputDir }) : join(outside, "approval.json");
    const logs = [];
    const env = { BROWSER_GATE_APPROVAL_FILE: file, BROWSER_GATE_TASK_ID: "task-42", BROWSER_GATE_APPROVAL_NONCE: NONCE };
    const make = (over = {}) => createApprovalSource({ env: { ...env, ...over }, taskDir, browserDirs: [taskDir, outputDir], log: l => logs.push(l) });
    const cleanup = () => { rmSync(taskDir, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); };
    return { taskDir, outside, outputDir, file, logs, make, cleanup };
  }
  const good = { approved: true, taskId: "task-42", nonce: NONCE };

  it("a file inside a folder the browser can write to is refused at start-up", () => {
    const places = [
      ({ taskDir }) => join(taskDir, "approval.json"),
      ({ taskDir }) => join(taskDir, "sub", "approval.json"),
      ({ outputDir }) => join(outputDir, "approval.json"),
      ({ taskDir }) => join(taskDir, ".playwright-mcp", "approval.json"),
      ({ taskDir }) => taskDir + "/sub/../approval.json"
    ];
    // Windows folders ignore case, so a differently-cased spelling is the same folder.
    if (process.platform === "win32") places.push(({ taskDir }) => join(taskDir.toUpperCase(), "approval.json"), ({ taskDir }) => join(taskDir.toLowerCase(), "approval.json"));
    for (const place of places) {
      const s = fileSetup({ place });
      try {
        assert.throws(() => s.make(), ApprovalConfigError, `approval file at ${s.file} must be refused`);
      } finally { s.cleanup(); }
    }
  });

  it("a relative path is refused", () => {
    const s = fileSetup({ place: () => "approval.json" });
    try { assert.throws(() => s.make(), ApprovalConfigError); } finally { s.cleanup(); }
  });

  it("a folder link from outside into the task folder is refused", () => {
    const s = fileSetup();
    try {
      // The folder holding the approval file is really the task folder. A
      // junction on Windows: it needs no extra rights, unlike a symlink.
      const linkDir = join(s.outside, "linked");
      symlinkSync(s.taskDir, linkDir, process.platform === "win32" ? "junction" : "dir");
      assert.throws(() => s.make({ BROWSER_GATE_APPROVAL_FILE: join(linkDir, "approval.json") }), ApprovalConfigError);
    } finally { s.cleanup(); }
  });

  it("an approval file that is a symlink to something the browser wrote is not approval", async t => {
    const s = fileSetup();
    try {
      const planted = join(s.taskDir, "planted.json");
      writeFileSync(planted, JSON.stringify(good));
      const source = s.make();
      try { symlinkSync(planted, s.file, "file"); } catch (err) {
        if (err.code === "EPERM") { t.skip("creating a file symlink needs Developer Mode or admin rights on Windows"); return; }
        throw err;
      }
      assert.equal(await source.ask(), false);
    } finally { s.cleanup(); }
  });

  it("an approval file that is a hard link (a second name for a file the browser can overwrite) is not approval", async () => {
    const s = fileSetup();
    try {
      const source = s.make();
      // The browser saves a download over <output>/approval.json; a hard link
      // outside would show the page's bytes under the approval name.
      mkdirSync(s.outputDir, { recursive: true });
      const inOutput = join(s.outputDir, "approval.json");
      writeFileSync(inOutput, JSON.stringify(good));
      linkSync(inOutput, s.file);
      assert.equal(await source.ask(), false);
      // The same content as a file of its own is fine.
      rmSync(s.file);
      writeFileSync(s.file, JSON.stringify(good));
      assert.equal(await source.ask(), true);
    } finally { s.cleanup(); }
  });

  it("the file needs a task id and a nonce to be configured at all", () => {
    const s = fileSetup();
    try {
      assert.throws(() => s.make({ BROWSER_GATE_TASK_ID: "" }), ApprovalConfigError);
      assert.throws(() => s.make({ BROWSER_GATE_APPROVAL_NONCE: "" }), ApprovalConfigError);
      assert.throws(() => s.make({ BROWSER_GATE_APPROVAL_NONCE: "short" }), ApprovalConfigError);
    } finally { s.cleanup(); }
  });

  it("a file left over from before start-up is not honoured", async () => {
    const s = fileSetup();
    try {
      writeFileSync(s.file, JSON.stringify(good)); // right task, right nonce — but it was already there
      const source = s.make();
      assert.equal(source.kind, "file");
      assert.equal(await source.ask(), false);
      assert.ok(s.logs.some(l => /already there|left over/i.test(l)), "the leftover is reported");
      // The host writing it again after start-up is a real approval.
      await sleep(30);
      writeFileSync(s.file, JSON.stringify(good));
      const later = new Date(Date.now() + 5000);
      utimesSync(s.file, later, later);
      assert.equal(await source.ask(), true);
    } finally { s.cleanup(); }
  });

  it("the file must name this task and carry this task's nonce", async () => {
    const s = fileSetup();
    try {
      const source = s.make();
      assert.equal(await source.ask(), false, "no file yet");
      const tries = [
        { approved: true },
        { approved: true, taskId: "task-42" },
        { approved: true, nonce: NONCE },
        { approved: true, taskId: "task-41", nonce: NONCE },
        { approved: true, taskId: "task-42", nonce: NONCE + "x" },
        { approved: true, taskId: "task-42", nonce: NONCE.toUpperCase() },
        { approved: "true", taskId: "task-42", nonce: NONCE },
        { approved: 1, taskId: "task-42", nonce: NONCE },
        { approved: false, taskId: "task-42", nonce: NONCE },
        [good],
        "not json at all"
      ];
      for (const body of tries) {
        writeFileSync(s.file, typeof body === "string" ? body : JSON.stringify(body));
        assert.equal(await source.ask(), false, `file ${JSON.stringify(body)} must not approve`);
      }
      writeFileSync(s.file, JSON.stringify(good));
      assert.equal(await source.ask(), true);
      rmSync(s.file);
      assert.equal(await source.ask(), false, "removing the file locks again");
      mkdirSync(s.file);
      assert.equal(await source.ask(), false, "a folder at that path is not approval");
    } finally { s.cleanup(); }
  });
});
