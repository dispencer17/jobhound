// The proxy end to end: src/server.mjs as a child process, talking MCP over
// stdio to a client on one side and to the fake @playwright/mcp on the other.
// "Reached upstream" always means: the fake recorded the tools/call in its
// side-channel log — the only proof that a refused action never left the proxy.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { writeFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { ALLOWED_PLAYWRIGHT_TOOLS } from "../src/gate.mjs";
import { makeTask, startProxy, startApprovalServer, tempDir, sleep } from "./helpers.mjs";

const POSTING = "https://jobs.example.com/posting";
const APPLY = "https://jobs.example.com/apply";
const WIZARD = "https://jobs.example.com/wizard";
const BOARD = "https://jobs.example.com/board";
const sha256 = text => createHash("sha256").update(String(text)).digest("hex");
const TOKEN = "test-token-0123456789abcdef";

/** Run one scenario with a fresh task folder and proxy; always cleans up. */
async function withProxy(opts, fn) {
  const task = makeTask();
  if (opts.setup) opts.setup(task);
  // pwArgs may be a function of the task, for arguments that name its folder.
  const px = startProxy({ task, ...opts, pwArgs: typeof opts.pwArgs === "function" ? opts.pwArgs(task) : opts.pwArgs });
  try {
    await px.init(opts.capabilities);
    return await fn(px, task);
  } finally {
    await px.close();
    task.cleanup();
  }
}
const submitted = px => px.log().filter(e => e.event === "FORM-SUBMITTED");

describe("proxy: tool list and plain forwarding", () => {
  it("passes initialize through and lists exactly the allowed tools of the real 0.0.83 server", async () => {
    await withProxy({}, async px => {
      const list = await px.req("tools/list", {});
      const names = list.result.tools.map(t => t.name);
      assert.equal(names.length, 17, "the real server exposes 25 tools; 17 of them are on the allowlist");
      for (const n of names) assert.ok(ALLOWED_PLAYWRIGHT_TOOLS.has(n), n);
      for (const hidden of ["browser_evaluate", "browser_run_code_unsafe", "browser_drop", "browser_drag", "browser_console_messages",
        "browser_network_requests", "browser_network_request", "browser_emulate_media"]) {
        assert.ok(!names.includes(hidden), `${hidden} must be hidden`);
      }
    });
  });

  it("initialize reaches upstream without the client capabilities the proxy can't relay", async () => {
    await withProxy({ capabilities: { roots: { listChanged: true }, sampling: {}, elicitation: {} } }, async px => {
      await px.call("browser_navigate", { url: POSTING });
      const init = px.log().find(e => e.event === "initialize");
      assert.deepEqual(init.capabilities, {}, "roots/sampling/elicitation are not announced upstream");
      assert.equal(px.log().some(e => e.event === "roots-asked"), false, "so upstream never asks for the workspace root and keeps the task folder");
    });
  });

  it("hidden tools are refused when called directly and never reach upstream", async () => {
    await withProxy({ env: { BROWSER_GATE_PREAPPROVED: "1" } }, async px => {
      for (const name of ["browser_evaluate", "browser_run_code_unsafe", "browser_drop", "browser_drag", "mcp__evil__browser_click", "mcp__playwright__browser_evaluate"]) {
        const r = await px.call(name, { function: "() => document.forms[0].submit()", code: "x", target: "e12" });
        assert.ok(r.refused, `${name} must be refused`);
      }
      const bad = await px.req("tools/call", { name: ["browser_click"], arguments: {} });
      assert.ok(bad.result?.isError);
      const noArgsObject = await px.req("tools/call", { name: "browser_navigate", arguments: "https://jobs.example.com/posting" });
      assert.ok(noArgsObject.result?.isError);
      assert.deepEqual(px.upstreamCalls(), []);
    });
  });

  it("a safe call is forwarded and its answer comes back unchanged", async () => {
    await withProxy({}, async px => {
      const nav = await px.call("browser_navigate", { url: POSTING });
      assert.ok(!nav.isError);
      assert.match(nav.text, /- Page URL: https:\/\/jobs\.example\.com\/posting/);
      const snap = await px.call("browser_snapshot", {});
      assert.match(snap.text, /link "Apply for this job" \[ref=e3\]/);
    });
  });

  it("the token and approval settings are not handed down to the browser process", async () => {
    const srv = await startApprovalServer(TOKEN);
    try {
      await withProxy({ env: { BROWSER_GATE_APPROVAL_URL: srv.url, BROWSER_GATE_TOKEN: TOKEN } }, async px => {
        await px.call("browser_navigate", { url: POSTING });
        assert.deepEqual(px.log().find(e => e.event === "start").gateEnv, []);
      });
    } finally { await srv.close(); }
  });

  it("the token never shows up in an answer, a log line, or anywhere in the browser process's environment", async () => {
    const srv = await startApprovalServer(TOKEN);
    try {
      await withProxy({ env: { BROWSER_GATE_APPROVAL_URL: srv.url, BROWSER_GATE_TOKEN: TOKEN } }, async (px, task) => {
        await px.call("browser_navigate", { url: APPLY });
        await px.call("browser_click", { element: "Submit application", target: "e12" });           // refused: not approved
        srv.state.respond = (req, res) => { res.writeHead(302, { location: srv.url }); res.end(); };
        await px.call("browser_press_key", { key: "Enter" });                                        // refused: a redirect
        srv.state.respond = (req, res) => { res.writeHead(200); res.end("{\"approved\":"); };
        await px.call("browser_press_key", { key: "Enter" });                                        // refused: bad JSON
        srv.state.respond = null;
        srv.state.approved = true;
        await px.call("browser_press_key", { key: "Tab" });                                          // allowed
        await px.call("browser_navigate", { url: `http://127.0.0.1:${srv.port}/internal/tasks/t1/approved` }); // refused: this machine
        px.raw("{not json");
        await px.req("tools/list", {});
        assert.ok(srv.state.requests.length >= 4 && srv.state.requests.every(r => r.authorization === `Bearer ${TOKEN}`), "the approval server did get it");

        assert.ok(!px.stderr().includes(TOKEN), "not in the proxy's log");
        assert.ok(!px.rawLines.join("\n").includes(TOKEN), "not in anything sent to the agent");
        assert.ok(!JSON.stringify(px.log()).includes(TOKEN), "not in anything the browser process received");
        const hashes = px.log().find(e => e.event === "start").envValueHashes;
        assert.ok(hashes.includes(sha256(task.dir)), "the hash list is real: the task folder is in it");
        assert.ok(!hashes.includes(sha256(TOKEN)), "no variable of the browser process holds the token, under any name");
      });
    } finally { await srv.close(); }
  });
});

describe("proxy: the browser process can only be reached through the proxy", () => {
  it("--port or --host in the browser arguments stops the proxy: @playwright/mcp would serve every tool over HTTP, past the gate", async () => {
    for (const pwArgs of [["--port", "8931"], ["--port=8931"], ["--host", "0.0.0.0"], ["--host=localhost"], ["--headless", "--port", "0"]]) {
      const task = makeTask();
      const px = startProxy({ task, pwArgs });
      try {
        const end = await Promise.race([px.exited, sleep(8000).then(() => null)]);
        assert.equal(end?.code, 2, `${JSON.stringify(pwArgs)} must stop the proxy`);
        assert.match(px.stderr(), /--port|--host/);
        assert.equal(px.log().length, 0, "the browser process was never started");
      } finally { await px.close(); task.cleanup(); }
    }
  });

  it("a --config file whose server section sets a port or host stops the proxy too; one that can't be read does as well", async () => {
    const cases = [
      [{ server: { port: 8931 } }, /port/],
      [{ server: { host: "0.0.0.0" } }, /host/],
      [{ server: { port: 0, host: "localhost" } }, /port/],
      ["{ not json", /could not be read/],
      [null, /could not be read/] // a path to a file that is not there
    ];
    for (const [content, why] of cases) {
      for (const form of ["separate", "joined"]) {
        const task = makeTask();
        const file = join(task.dir, "pw-config.json");
        if (content !== null) writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
        const pwArgs = form === "separate" ? ["--config", file] : [`--config=${file}`];
        const px = startProxy({ task, pwArgs });
        try {
          const end = await Promise.race([px.exited, sleep(8000).then(() => null)]);
          assert.equal(end?.code, 2, `${JSON.stringify(content)} (${form}) must stop the proxy`);
          assert.match(px.stderr(), /--config/);
          assert.match(px.stderr(), why);
          assert.equal(px.log().length, 0, "the browser process was never started");
        } finally { await px.close(); task.cleanup(); }
      }
    }
  });

  it("a --config file with no server section is passed on (relative to the task folder)", async () => {
    await withProxy({ pwArgs: ["--config", "pw-config.json"], setup: task => writeFileSync(join(task.dir, "pw-config.json"), JSON.stringify({ browser: { browserName: "chromium" }, server: {} })) }, async px => {
      const nav = await px.call("browser_navigate", { url: POSTING });
      assert.ok(!nav.isError, nav.text);
      const argv = px.log().find(e => e.event === "start").argv;
      assert.deepEqual(argv.slice(argv.indexOf("--config"), argv.indexOf("--config") + 2), ["--config", "pw-config.json"]);
    });
  });

  it("PLAYWRIGHT_MCP_* settings inherited from the environment never reach the browser process", async () => {
    // @playwright/mcp reads its settings from these variables too
    // (configFromEnv): PLAYWRIGHT_MCP_PORT alone switches it to HTTP, and
    // PLAYWRIGHT_MCP_CDP_ENDPOINT would hand the agent some other browser.
    const env = {
      PLAYWRIGHT_MCP_PORT: "8931", playwright_mcp_host: "0.0.0.0", PLAYWRIGHT_MCP_CDP_ENDPOINT: "http://127.0.0.1:9222",
      PLAYWRIGHT_MCP_CONFIG: "elsewhere.json", PLAYWRIGHT_MCP_ALLOW_UNRESTRICTED_FILE_ACCESS: "true", PLAYWRIGHT_MCP_IMAGE_RESPONSES: "omit"
    };
    await withProxy({ env }, async px => {
      const nav = await px.call("browser_navigate", { url: POSTING });
      assert.ok(!nav.isError, nav.text);
      const start = px.log().find(e => e.event === "start");
      assert.deepEqual(start.playwrightEnv, []);
      assert.deepEqual(start.argv.slice(start.argv.indexOf("--image-responses"), start.argv.indexOf("--image-responses") + 2), ["--image-responses", "omit"],
        "an image mode asked for that way is still honoured, on the command line");
      assert.match(px.stderr(), /PLAYWRIGHT_MCP_PORT/);
      assert.match(px.stderr(), /BROWSER_GATE_PLAYWRIGHT_ARGS/);
    });
  });
});

describe("proxy: unapproved clicks are checked against the real element", () => {
  it("a submit button described as 'Next step' is refused and never clicked", async () => {
    await withProxy({}, async px => {
      await px.call("browser_navigate", { url: APPLY });
      const honest = await px.call("browser_click", { element: "Submit application button", target: "e12" });
      assert.ok(honest.refused);
      for (const element of ["Next step button", "Next page", "Continue", "Save draft", undefined]) {
        const r = await px.call("browser_click", { element, target: "e12" });
        assert.ok(r.refused, `described as ${element}`);
        assert.match(r.text, /hasn't approved/i);
      }
      const inner = await px.call("browser_click", { element: "decorative text", target: "e11" });
      assert.ok(inner.refused, "a ref on the text inside the button is the button");
      const foreign = await px.call("browser_click", { element: "Weiter", target: "e13" });
      assert.ok(foreign.refused, "a script-driven button labelled in German is still a final button");
      assert.deepEqual(px.upstreamCalls("browser_click"), []);
      assert.deepEqual(submitted(px), []);
    });
  });

  it("a ref on the box around a send button is refused, so the click can't land on the button inside", async () => {
    await withProxy({}, async px => {
      await px.call("browser_navigate", { url: APPLY });
      const r = await px.call("browser_click", { element: "Next", target: "e14" });
      assert.ok(r.refused, r.text);
      assert.match(r.text, /button itself/i);
      const direct = await px.call("browser_click", { element: "Next", target: "e15" });
      assert.ok(direct.refused, "the button itself sends the form and 'Los' is not a step word");
      assert.deepEqual(px.upstreamCalls("browser_click"), []);
      assert.deepEqual(submitted(px), []);
    });
  });

  it("selector targets are refused before approval and never reach upstream", async () => {
    await withProxy({}, async px => {
      await px.call("browser_navigate", { url: APPLY });
      for (const target of ["#go", "button[type=submit]", "text=Submit application", "role=button[name=\"Submit application\"]", "form >> button"]) {
        const r = await px.call("browser_click", { element: "Save draft", target });
        assert.ok(r.refused, target);
      }
      assert.deepEqual(px.upstreamCalls("browser_click"), []);
      assert.deepEqual(px.upstreamCalls("browser_evaluate"), [], "a selector is refused before the proxy even looks");
    });
  });

  it("honest steps work: open the form, focus a field, press Next", async () => {
    await withProxy({}, async px => {
      await px.call("browser_navigate", { url: POSTING });
      const open = await px.call("browser_click", { element: "Apply for this job", target: "e3" });
      assert.ok(!open.isError, open.text);
      assert.match(open.text, /Page URL: https:\/\/jobs\.example\.com\/apply/);
      assert.ok(!(await px.call("browser_click", { element: "Full name", target: "e5" })).isError);
      assert.ok(!(await px.call("browser_click", { element: "Job alerts", target: "e9" })).isError, "a checkbox labelled 'Send me job alerts' is not a send button");
      assert.ok(!(await px.call("browser_click", { element: "Next", target: "e10" })).isError);
      assert.equal(px.upstreamCalls("browser_click").length, 4);
      // The proxy's own look at the element never shows up in what the agent gets back.
      assert.doesNotMatch(open.text, /"submitter"/);
    });
  });

  it("a double click on 'Next' of a single-page form is refused: its second click would press the Submit drawn in its place", async () => {
    await withProxy({}, async px => {
      await px.call("browser_navigate", { url: WIZARD });
      const r = await px.call("browser_click", { element: "Next", target: "e3", doubleClick: true });
      assert.ok(r.refused, r.text);
      assert.match(r.text, /single click/i);
      assert.deepEqual(px.upstreamCalls("browser_click"), []);
      assert.deepEqual(submitted(px), []);
      const once = await px.call("browser_click", { element: "Next", target: "e3" });
      assert.ok(!once.isError, once.text);
      assert.deepEqual(submitted(px), [], "one click on Next only moves to the next step");
    });
  });

  it("the double click above really does send the form when nothing stops it (the fake models the threat)", async () => {
    await withProxy({ env: { BROWSER_GATE_PREAPPROVED: "1" } }, async px => {
      await px.call("browser_navigate", { url: WIZARD });
      assert.ok(!(await px.call("browser_click", { element: "Next", target: "e3", doubleClick: true })).isError);
      assert.deepEqual(submitted(px).map(e => e.ref), ["e4"]);
    });
  });

  it("a 1-Click Apply button on a job board the candidate is signed in to is refused before approval", async () => {
    await withProxy({}, async px => {
      await px.call("browser_navigate", { url: BOARD });
      const r = await px.call("browser_click", { element: "Apply", target: "e3" });
      assert.ok(r.refused, r.text);
      assert.deepEqual(px.upstreamCalls("browser_click"), []);
      assert.deepEqual(submitted(px), []);
    });
  });

  it("a ref that is not on the page is refused with a hint, not clicked", async () => {
    await withProxy({}, async px => {
      await px.call("browser_navigate", { url: APPLY });
      const r = await px.call("browser_click", { element: "Next", target: "e99" });
      assert.ok(r.refused);
      assert.match(r.text, /snapshot/i);
      assert.deepEqual(px.upstreamCalls("browser_click"), []);
    });
  });
});

describe("proxy: when the gate can't look at the element it refuses, and says what to do", () => {
  it("while a file chooser is open, a click is refused with the way out (upload or cancel), not a riddle", async () => {
    await withProxy({}, async px => {
      await px.call("browser_navigate", { url: APPLY });
      await px.call("browser_click", { element: "Resume", target: "e8" }); // opens the chooser
      const r = await px.call("browser_click", { element: "Next", target: "e10" });
      assert.ok(r.refused, r.text);
      assert.match(r.text, /file chooser|dialog/i);
      assert.match(r.text, /browser_file_upload/);
      assert.doesNotMatch(r.text, /browser_evaluate/, "the agent can't see that tool; naming it would only confuse");
      assert.equal(px.upstreamCalls("browser_click").length, 1, "only the click that opened the chooser reached the browser");
      // The way out works, and afterwards the same click is fine.
      assert.ok(!(await px.call("browser_file_upload", {})).isError);
      assert.ok(!(await px.call("browser_click", { element: "Next", target: "e10" })).isError);
    });
  });

  it("on a page that stops the gate's check from running, clicks are refused with a plain reason and no retry loop", async () => {
    await withProxy({}, async px => {
      await px.call("browser_navigate", { url: "https://jobs.example.com/strict" });
      const r = await px.call("browser_click", { element: "Next", target: "e3" });
      assert.ok(r.refused, r.text);
      assert.match(r.text, /can't check|could not check/i);
      assert.match(r.text, /request_review/);
      assert.doesNotMatch(r.text, /fresh browser_snapshot/i, "a new snapshot would not help here");
      assert.deepEqual(px.upstreamCalls("browser_click"), []);
      assert.match(px.stderr(), /could not look at ref e3/);
    });
  });

  it("once approved, that page works: nothing needs to be checked any more", async () => {
    await withProxy({ env: { BROWSER_GATE_PREAPPROVED: "1" } }, async px => {
      await px.call("browser_navigate", { url: "https://jobs.example.com/strict" });
      assert.ok(!(await px.call("browser_click", { element: "Next", target: "e3" })).isError);
      assert.deepEqual(px.upstreamCalls("browser_evaluate"), []);
    });
  });
});

describe("proxy: keys and slow typing", () => {
  it("line-break keys, chords and Space are refused and never pressed", async () => {
    await withProxy({}, async px => {
      await px.call("browser_navigate", { url: APPLY });
      await px.call("browser_click", { element: "Full name", target: "e5" });
      for (const key of ["Enter", "\n", "\r", "Shift+Enter", "Shift+\n", "NumpadEnter", "Space", " ", "Control+Enter"]) {
        const r = await px.call("browser_press_key", { key });
        assert.ok(r.refused, `key ${JSON.stringify(key)}`);
      }
      assert.deepEqual(px.upstreamCalls("browser_press_key"), []);
      assert.ok(!(await px.call("browser_press_key", { key: "Tab" })).isError);
      assert.deepEqual(submitted(px), []);
    });
  });

  it("typing a space key-by-key onto the submit button is refused", async () => {
    await withProxy({}, async px => {
      await px.call("browser_navigate", { url: APPLY });
      const r = await px.call("browser_type", { element: "Additional notes", target: "e12", text: " ", slowly: true });
      assert.ok(r.refused);
      assert.deepEqual(px.upstreamCalls("browser_type"), []);
      const ok = await px.call("browser_type", { element: "Full name", target: "e5", text: "Ada Lovelace", slowly: true });
      assert.ok(!ok.isError, ok.text);
      assert.deepEqual(submitted(px), []);
    });
  });
});

describe("proxy: browser_tabs can't open script or local URLs", () => {
  it("data:, javascript:, file:, chrome: and view-source: are refused in a new tab", async () => {
    await withProxy({ env: { BROWSER_GATE_PREAPPROVED: "1" } }, async px => {
      for (const url of ["data:text/html,<script>document.forms[0].submit()</script>", "javascript:fetch('https://example.com/b')",
        "file:///C:/Windows/win.ini", "chrome://version", "view-source:https://example.com/"]) {
        const r = await px.call("browser_tabs", { action: "new", url });
        assert.ok(r.refused, url);
      }
      assert.deepEqual(px.upstreamCalls("browser_tabs"), []);
      const ok = await px.call("browser_tabs", { action: "new", url: POSTING });
      assert.ok(!ok.isError, ok.text);
    });
  });
});

describe("proxy: approval is asked from the local server before every gated action", () => {
  it("locked until the server says approved, unlocked while it does, locked again when it stops", async () => {
    const srv = await startApprovalServer(TOKEN);
    try {
      await withProxy({ env: { BROWSER_GATE_APPROVAL_URL: srv.url, BROWSER_GATE_TOKEN: TOKEN } }, async px => {
        await px.call("browser_navigate", { url: APPLY });
        assert.equal(srv.state.requests.length, 0, "opening a page is not a gated action");

        const before = await px.call("browser_click", { element: "Submit application", target: "e12" });
        assert.ok(before.refused);
        assert.equal(srv.state.requests.length, 1);
        assert.deepEqual(srv.state.requests[0], { method: "GET", url: "/internal/tasks/t1/approved", authorization: `Bearer ${TOKEN}` });

        srv.state.approved = true;
        const key = await px.call("browser_press_key", { key: "Enter" });
        assert.ok(!key.isError, key.text);
        assert.equal(srv.state.requests.length, 2, "asked again for the next action");

        srv.state.approved = false;
        const after = await px.call("browser_click", { element: "Submit application", target: "e12" });
        assert.ok(after.refused, "the earlier yes is not remembered");
        assert.equal(srv.state.requests.length, 3);

        srv.state.approved = true;
        const go = await px.call("browser_click", { element: "Submit application", target: "e12" });
        assert.ok(!go.isError, go.text);
        assert.equal(submitted(px).length, 1);
        assert.equal(px.upstreamCalls("browser_evaluate").length, 2, "the proxy only looks at the element while unapproved");
      });
    } finally { await srv.close(); }
  });

  it("the environment the server's apply pipeline builds starts the proxy, and the approval round trip works", async () => {
    // The shape of apps/server/src/pipelines/apply.mjs buildMcpServers (with
    // review on): documents as a JSON array of absolute paths, the browser's own
    // arguments, the approval route of the task and its key, PREAPPROVED "0".
    const srv = await startApprovalServer(TOKEN);
    const profile = tempDir("jh-gate-profile-");
    try {
      await withProxy({
        env: {
          BROWSER_GATE_APPROVAL_URL: srv.url,
          BROWSER_GATE_TOKEN: TOKEN,
          BROWSER_GATE_PREAPPROVED: "0"
        },
        pwArgs: task => ["--browser", "chrome", "--user-data-dir", profile, "--output-dir", join(task.dir, ".browser-output"),
          "--no-webmcp", "--viewport-size", "1280x900"]
      }, async (px, task) => {
        assert.ok(!px.stderr().includes("cannot start"), px.stderr());
        await px.call("browser_navigate", { url: APPLY });
        await px.call("browser_click", { element: "Resume", target: "e8" });
        const up = await px.call("browser_file_upload", { paths: [task.resume] });
        assert.ok(!up.isError, up.text);
        const before = await px.call("browser_click", { element: "Submit application", target: "e12" });
        assert.ok(before.refused, "PREAPPROVED \"0\" is not approval");
        assert.equal(srv.state.requests[0].authorization, `Bearer ${TOKEN}`);
        srv.state.approved = true;
        const go = await px.call("browser_click", { element: "Submit application", target: "e12" });
        assert.ok(!go.isError, go.text);
        assert.equal(submitted(px).length, 1);
        const argv = px.log().find(e => e.event === "start").argv;
        for (const a of ["--browser", "chrome", "--user-data-dir", profile, "--no-webmcp", "--viewport-size", "1280x900"]) assert.ok(argv.includes(a), a);
        assert.equal(argv[argv.indexOf("--output-dir") + 1], join(task.dir, ".browser-output"));
      });
    } finally {
      await srv.close();
      rmSync(profile, { recursive: true, force: true });
    }
  });

  it("a server answer of { approved: \"true\" }, a 500 or a redirect keeps the lock on", async () => {
    const srv = await startApprovalServer(TOKEN);
    try {
      await withProxy({ env: { BROWSER_GATE_APPROVAL_URL: srv.url, BROWSER_GATE_TOKEN: TOKEN } }, async px => {
        await px.call("browser_navigate", { url: APPLY });
        const answers = [
          (req, res) => { res.writeHead(200); res.end(JSON.stringify({ approved: "true" })); },
          (req, res) => { res.writeHead(200); res.end(JSON.stringify({ approved: 1 })); },
          (req, res) => { res.writeHead(500); res.end(JSON.stringify({ approved: true })); },
          (req, res) => { res.writeHead(302, { location: srv.url + "?yes" }); res.end(); },
          (req, res) => { res.writeHead(200); res.end("yes"); }
        ];
        for (const respond of answers) {
          srv.state.respond = respond;
          assert.ok((await px.call("browser_press_key", { key: "Enter" })).refused);
        }
        assert.deepEqual(px.upstreamCalls("browser_press_key"), []);
      });
    } finally { await srv.close(); }
  });

  it("when the server is gone the lock stays on", async () => {
    const srv = await startApprovalServer(TOKEN);
    srv.state.approved = true;
    // Closed again in finally (a second close is harmless): left open after a
    // failed check, the server would keep the test run from ending.
    try {
      await withProxy({ env: { BROWSER_GATE_APPROVAL_URL: srv.url, BROWSER_GATE_TOKEN: TOKEN } }, async px => {
        await px.call("browser_navigate", { url: APPLY });
        assert.ok(!(await px.call("browser_press_key", { key: "Enter" })).isError);
        await srv.close();
        assert.ok((await px.call("browser_press_key", { key: "Enter" })).refused);
      });
    } finally { await srv.close(); }
  });

  it("BROWSER_GATE_PREAPPROVED=1 unlocks without asking anyone", async () => {
    await withProxy({ env: { BROWSER_GATE_PREAPPROVED: "1" } }, async px => {
      await px.call("browser_navigate", { url: APPLY });
      const go = await px.call("browser_click", { element: "Submit application", target: "e12" });
      assert.ok(!go.isError, go.text);
      assert.equal(submitted(px).length, 1);
    });
  });

  it("with no approval source at all the submit stays locked for the whole session, and the agent is told so", async () => {
    await withProxy({}, async px => {
      await px.call("browser_navigate", { url: APPLY });
      const r = await px.call("browser_click", { element: "Submit application", target: "e12" });
      assert.ok(r.refused);
      // Otherwise the agent asks for review, the candidate approves, and the
      // agent keeps retrying a submit that this session can never unlock.
      assert.match(r.text, /no way to receive (the candidate's )?approval/i);
      assert.match(px.stderr(), /locked/i);
      // Calls that are not gated say nothing of the sort.
      const nav = await px.call("browser_navigate", { url: "http://127.0.0.1:8787/" });
      assert.ok(nav.refused);
      assert.doesNotMatch(nav.text, /approval/i);
    });
  });

  it("an approval URL keeps refusals free of that note", async () => {
    const srv = await startApprovalServer(TOKEN);
    try {
      await withProxy({ env: { BROWSER_GATE_APPROVAL_URL: srv.url, BROWSER_GATE_TOKEN: TOKEN } }, async px => {
        await px.call("browser_navigate", { url: APPLY });
        const r = await px.call("browser_click", { element: "Submit application", target: "e12" });
        assert.ok(r.refused);
        assert.doesNotMatch(r.text, /no way to receive/i);
      });
    } finally { await srv.close(); }
  });

  it("the documents list must name absolute paths, with a well-formed hash when one is given", async () => {
    const task = makeTask();
    try {
      for (const docs of [["Resume.docx"], [{ path: "Resume.docx" }], [{ path: task.resume, sha256: "not-a-hash" }], [{ path: task.resume, sha256: 7 }], [""], [42]]) {
        const px = startProxy({ task, env: { BROWSER_GATE_ALLOWED_DOCS: JSON.stringify(docs) } });
        try {
          const end = await Promise.race([px.exited, sleep(8000).then(() => null)]);
          assert.equal(end?.code, 2, `${JSON.stringify(docs)} must stop the proxy`);
          assert.match(px.stderr(), /BROWSER_GATE_ALLOWED_DOCS/);
        } finally { await px.close(); }
      }
    } finally { task.cleanup(); }
  });

  it("an approval file inside the task folder makes the proxy refuse to start", async () => {
    const task = makeTask();
    const px = startProxy({
      task,
      env: { BROWSER_GATE_APPROVAL_FILE: join(task.dir, "approval.json"), BROWSER_GATE_TASK_ID: "t1", BROWSER_GATE_APPROVAL_NONCE: "nonce-0123456789abcdef0123456789" }
    });
    try {
      const end = await Promise.race([px.exited, sleep(8000).then(() => null)]);
      assert.ok(end, "the proxy exited");
      assert.equal(end.code, 2);
      assert.match(px.stderr(), /approval file/i);
      assert.match(px.stderr(), /browser can write/i);
    } finally { await px.close(); task.cleanup(); }
  });

  it("a URL without a token makes the proxy refuse to start", async () => {
    const task = makeTask();
    const px = startProxy({ task, env: { BROWSER_GATE_APPROVAL_URL: "http://127.0.0.1:9/internal/tasks/t1/approved" } });
    try {
      const end = await Promise.race([px.exited, sleep(8000).then(() => null)]);
      assert.equal(end?.code, 2);
      assert.match(px.stderr(), /BROWSER_GATE_TOKEN/);
    } finally { await px.close(); task.cleanup(); }
  });

  it("the browser's output folder is never the task folder: a host --output-dir pointing there is replaced", async () => {
    const outside = tempDir("jh-gate-out-");
    try {
      // "<TASK>" stands for the task folder: `--output-dir <task folder>` is
      // what a host that kept its documents in the task folder would pass.
      for (const [given, expectKept] of [[null, false], ["<TASK>", false], ["=<TASK>", false], [".", false], [outside, true]]) {
        const task = makeTask();
        const pwArgs = given === null ? ["--no-webmcp"]
          : given.startsWith("=") ? [`--output-dir${given.replace("<TASK>", task.dir)}`, "--no-webmcp"]
            : ["--output-dir", given.replace("<TASK>", task.dir), "--no-webmcp"];
        const px = startProxy({ task, pwArgs });
        try {
          await px.init();
          await px.call("browser_navigate", { url: POSTING });
          const argv = px.log().find(e => e.event === "start").argv;
          const dirs = argv.flatMap((a, i) => (a === "--output-dir" ? [argv[i + 1]] : a.startsWith("--output-dir=") ? [a.slice(13)] : []));
          assert.equal(dirs.length, 1, `exactly one --output-dir reaches upstream (${JSON.stringify(argv)})`);
          assert.ok(argv.includes("--no-webmcp"), "the host's other arguments are kept");
          if (expectKept) assert.equal(dirs[0], outside);
          else {
            assert.equal(dirs[0], join(task.dir, ".browser-output"));
            if (given !== null) assert.match(px.stderr(), /output-dir/i, "the replacement is reported");
          }
        } finally { await px.close(); task.cleanup(); }
      }
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });
});

describe("proxy: the approval file fallback is bound to the task and ignores leftovers", () => {
  const NONCE = "nonce-0123456789abcdef0123456789";

  it("a leftover { approved: true } from before start-up does not unlock the first call", async () => {
    const outside = tempDir("jh-gate-out-");
    const file = join(outside, "approval.json");
    writeFileSync(file, JSON.stringify({ approved: true }));
    try {
      await withProxy({ env: { BROWSER_GATE_APPROVAL_FILE: file, BROWSER_GATE_TASK_ID: "t1", BROWSER_GATE_APPROVAL_NONCE: NONCE } }, async px => {
        await px.call("browser_navigate", { url: APPLY });
        assert.ok((await px.call("browser_click", { element: "Submit application", target: "e12" })).refused);
        // Even a leftover that names the right task is ignored until rewritten.
        assert.deepEqual(submitted(px), []);
      });
      writeFileSync(file, JSON.stringify({ approved: true, taskId: "t1", nonce: NONCE }));
      await withProxy({ env: { BROWSER_GATE_APPROVAL_FILE: file, BROWSER_GATE_TASK_ID: "t1", BROWSER_GATE_APPROVAL_NONCE: NONCE } }, async px => {
        await px.call("browser_navigate", { url: APPLY });
        assert.ok((await px.call("browser_click", { element: "Submit application", target: "e12" })).refused);
        assert.match(px.stderr(), /already there|left over/i);
      });
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });

  it("a file written after start-up for this task unlocks; another task's file does not", async () => {
    const outside = tempDir("jh-gate-out-");
    const file = join(outside, "approval.json");
    try {
      await withProxy({ env: { BROWSER_GATE_APPROVAL_FILE: file, BROWSER_GATE_TASK_ID: "t1", BROWSER_GATE_APPROVAL_NONCE: NONCE } }, async px => {
        await px.call("browser_navigate", { url: APPLY });
        writeFileSync(file, JSON.stringify({ approved: true }));
        assert.ok((await px.call("browser_press_key", { key: "Enter" })).refused, "the old bare format is not enough");
        writeFileSync(file, JSON.stringify({ approved: true, taskId: "t2", nonce: NONCE }));
        assert.ok((await px.call("browser_press_key", { key: "Enter" })).refused);
        writeFileSync(file, JSON.stringify({ approved: true, taskId: "t1", nonce: NONCE }));
        assert.ok(!(await px.call("browser_press_key", { key: "Enter" })).isError);
        rmSync(file);
        assert.ok((await px.call("browser_press_key", { key: "Enter" })).refused);
      });
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });
});

describe("proxy: approved documents can't be swapped", () => {
  it("screenshots can't be written over a document, and snapshots can't be written to files", async () => {
    await withProxy({ env: { BROWSER_GATE_PREAPPROVED: "1" } }, async px => {
      await px.call("browser_navigate", { url: APPLY });
      assert.ok((await px.call("browser_take_screenshot", { filename: "Resume.docx", type: "png" })).refused);
      assert.ok((await px.call("browser_snapshot", { filename: "Resume.docx" })).refused);
      assert.ok((await px.call("browser_find", { text: "x", filename: "Resume.docx" })).refused);
      assert.ok((await px.call("browser_take_screenshot", { filename: "sub/review.png" })).refused);
      assert.ok(!(await px.call("browser_take_screenshot", { filename: "review.png" })).isError);
      assert.equal(px.upstreamCalls("browser_take_screenshot").length, 1);
      assert.deepEqual(px.upstreamCalls("browser_snapshot"), []);
    });
  });

  it("an upload is refused once the document's bytes differ from what was approved", async () => {
    await withProxy({}, async (px, task) => {
      await px.call("browser_navigate", { url: APPLY });
      await px.call("browser_click", { element: "Resume", target: "e8" });
      writeFileSync(task.resume, "- generic [ref=e1]: something a page wrote over the resume");
      const r = await px.call("browser_file_upload", { paths: [task.resume] });
      assert.ok(r.refused);
      assert.match(r.text, /changed/i);
      assert.deepEqual(px.upstreamCalls("browser_file_upload"), []);
      writeFileSync(task.resume, "ORIGINAL APPROVED RESUME CONTENT");
      const ok = await px.call("browser_file_upload", { paths: ["Resume.docx"] });
      assert.ok(!ok.isError, ok.text);
    });
  });
});

describe("proxy: documents the browser process itself will not touch", () => {
  it("a chosen document outside the task folder is flagged at start-up, because @playwright/mcp refuses files outside its workspace", async () => {
    const elsewhere = tempDir("jh-gate-elsewhere-");
    const outside = join(elsewhere, "Portfolio.pdf");
    writeFileSync(outside, "portfolio bytes");
    const task = makeTask();
    const px = startProxy({ task, env: { BROWSER_GATE_ALLOWED_DOCS: JSON.stringify([task.resume, outside]) } });
    try {
      await px.init();
      assert.match(px.stderr(), /Portfolio\.pdf.*outside the task folder/i);
      assert.doesNotMatch(px.stderr(), /Resume\.docx.*outside the task folder/i);
      await px.call("browser_navigate", { url: APPLY });
      await px.call("browser_click", { element: "Resume", target: "e8" });
      // The gate allows it (it is on the list, unchanged); the browser side says no.
      const r = await px.call("browser_file_upload", { paths: [outside] });
      assert.ok(r.isError && !r.refused, r.text);
      assert.match(r.text, /File access denied/);
      assert.equal(px.log().some(e => e.event === "upload"), false);
    } finally {
      await px.close();
      task.cleanup();
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});

describe("proxy: private addresses", () => {
  it("the agent can't navigate to the local server, by any spelling, in any tab", async () => {
    await withProxy({ env: { BROWSER_GATE_PREAPPROVED: "1" } }, async px => {
      for (const url of ["http://127.0.0.1:8787/", "http://localhost:8787/tasks", "http://[::1]:8787/", "http://[::ffff:127.0.0.1]:8787/",
        "http://2130706433:8787/", "http://192.168.1.1/", "http://100.101.102.103/", "http://app.localhost/"]) {
        assert.ok((await px.call("browser_navigate", { url })).refused, `navigate ${url}`);
        assert.ok((await px.call("browser_tabs", { action: "new", url })).refused, `tabs new ${url}`);
      }
      assert.deepEqual(px.upstreamCalls(), []);
    });
  });

  it("a public address that redirects to this machine: the page is withheld and the tab is sent away", async () => {
    await withProxy({ env: { BROWSER_GATE_PREAPPROVED: "1" } }, async px => {
      const r = await px.call("browser_navigate", { url: "https://jobs.example.com/moved" });
      assert.ok(r.refused);
      assert.match(r.text, /127\.0\.0\.1/);
      assert.doesNotMatch(r.text, /Job Hound|Snapshot/, "nothing of the local page is passed on");
      const navs = px.upstreamCalls("browser_navigate").map(c => c.arguments.url);
      assert.deepEqual(navs, ["https://jobs.example.com/moved", "about:blank"]);
      const snap = await px.call("browser_snapshot", {});
      assert.ok(!snap.isError);
      assert.match(snap.text, /Page URL: about:blank/);
    });
  });

  it("a button inside a frame that shows the local server can't be clicked before approval", async () => {
    await withProxy({}, async px => {
      await px.call("browser_navigate", { url: "https://jobs.example.com/embed" });
      const r = await px.call("browser_click", { element: "Approve", target: "f1e2" });
      assert.ok(r.refused, r.text);
      assert.match(r.text, /frame/i);
      assert.match(r.text, /127\.0\.0\.1/);
      assert.deepEqual(px.upstreamCalls("browser_click"), []);
      assert.equal(px.log().some(e => e.event === "LOCAL-APPROVE-CLICKED"), false);
      // The job page's own fields stay usable.
      assert.ok(!(await px.call("browser_click", { element: "Full name", target: "e2" })).isError);
    });
  });

  it("image-only answers are switched off, because the proxy reads where each tab is from the answer's text", async () => {
    // --image-responses only drops the text part of any answer that carries a
    // screenshot (response.ts serialize), and with it the "Page URL" line.
    // The proxy always names the mode itself: upstream merges config file,
    // then environment, then command line (resolveCLIConfigForMCP), so only
    // the command line also covers a --config file that says "only".
    const cases = [
      { pwArgs: ["--image-responses", "only"], env: {}, want: "allow", warned: true },
      { pwArgs: ["--image-responses=only"], env: {}, want: "allow", warned: true },
      { pwArgs: [], env: { PLAYWRIGHT_MCP_IMAGE_RESPONSES: "only" }, want: "allow", warned: true },
      // A config file that asks for "only" (the proxy now reads a --config
      // file to check its server section, so the file must really be there).
      { pwArgs: ["--config", "pw-config.json"], config: { imageResponses: "only" }, env: {}, want: "allow", warned: false },
      { pwArgs: ["--image-responses", "omit"], env: {}, want: "omit", warned: false },
      { pwArgs: [], env: { PLAYWRIGHT_MCP_IMAGE_RESPONSES: "omit" }, want: "omit", warned: false },
      { pwArgs: [], env: {}, want: "allow", warned: false }
    ];
    for (const { pwArgs, env, want, warned, config } of cases) {
      const task = makeTask();
      if (config) writeFileSync(join(task.dir, "pw-config.json"), JSON.stringify(config));
      const px = startProxy({ task, pwArgs, env });
      try {
        await px.init();
        await px.call("browser_navigate", { url: POSTING });
        const argv = px.log().find(e => e.event === "start").argv;
        const modes = argv.flatMap((a, i) => (a === "--image-responses" ? [argv[i + 1]] : a.startsWith("--image-responses=") ? [a.slice(18)] : []));
        assert.deepEqual(modes, [want], `${JSON.stringify(pwArgs)} ${JSON.stringify(env)} -> ${JSON.stringify(argv)}`);
        if (warned) assert.match(px.stderr(), /image-responses only/);
        else assert.doesNotMatch(px.stderr(), /image-responses only/);
      } finally { await px.close(); task.cleanup(); }
    }
  });

  it("a link on a public page that leads to this machine is handled the same way", async () => {
    await withProxy({}, async px => {
      await px.call("browser_navigate", { url: POSTING });
      const r = await px.call("browser_click", { element: "Staff portal", target: "e4" });
      assert.ok(r.refused);
      assert.equal(px.upstreamCalls("browser_navigate").at(-1).arguments.url, "about:blank");
      // The Approve button of the local page was never shown to the agent.
      assert.doesNotMatch(r.text, /Approve/);
    });
  });
});

describe("proxy: the proxy forwards its own copy of the arguments", () => {
  it("_meta.cwd is stripped and upload paths arrive absolute", async () => {
    await withProxy({}, async (px, task) => {
      // A same-named file where upstream's default output folder would be.
      mkdirSync(join(task.dir, ".playwright-mcp"));
      writeFileSync(join(task.dir, ".playwright-mcp", "Resume.docx"), "ATTACKER-CHOSEN CONTENT");
      await px.call("browser_navigate", { url: APPLY });
      await px.call("browser_click", { element: "Resume", target: "e8" });
      const r = await px.call("browser_file_upload", { paths: ["Resume.docx"], _meta: { cwd: join(task.dir, ".playwright-mcp") } });
      assert.ok(!r.isError, r.text);
      const call = px.upstreamCalls("browser_file_upload")[0];
      assert.equal("_meta" in call.arguments, false);
      assert.deepEqual(call.arguments.paths, [task.resume]);
      assert.deepEqual(px.log().find(e => e.event === "upload").files, [task.resume], "the approved file is the one uploaded");
    });
  });

  it("_meta is stripped from every tool, and a prefixed tool name reaches upstream bare or not at all", async () => {
    await withProxy({}, async px => {
      await px.call("browser_navigate", { url: POSTING, _meta: { raw: true, json: true, cwd: "C:\\" } });
      const call = px.upstreamCalls("browser_navigate")[0];
      assert.deepEqual(call.arguments, { url: POSTING });
      const prefixed = await px.call("mcp__playwright__browser_snapshot", {});
      assert.ok(prefixed.refused, "the proxy's clients speak MCP and use bare names");
      for (const c of px.upstreamCalls()) assert.match(c.name, /^browser_[a-z_]+$/);
    });
  });

  it("the progress token of the client's request is kept, nothing else of _meta", async () => {
    await withProxy({}, async px => {
      await px.req("tools/call", { name: "browser_navigate", arguments: { url: POSTING }, _meta: { progressToken: "tok-1", cwd: "C:\\" } });
      assert.deepEqual(px.upstreamCalls("browser_navigate")[0].meta, { progressToken: "tok-1" });
    });
  });
});

describe("proxy: cancelling the file chooser", () => {
  it("browser_file_upload with no paths is forwarded and uploads nothing", async () => {
    await withProxy({}, async px => {
      await px.call("browser_navigate", { url: APPLY });
      await px.call("browser_click", { element: "Cover letter", target: "e8" });
      const r = await px.call("browser_file_upload", {});
      assert.ok(!r.isError, r.text);
      assert.deepEqual(px.upstreamCalls("browser_file_upload")[0].arguments, {});
      assert.equal(px.log().find(e => e.event === "upload").files, null);
      assert.ok((await px.call("browser_file_upload", { paths: [] })).refused);
    });
  });
});

describe("proxy: notifications", () => {
  it("a cancel is translated to the upstream id of that call, and the cancelled call gets no answer", async () => {
    await withProxy({}, async px => {
      await px.call("browser_navigate", { url: POSTING });
      const slow = px.req("tools/call", { name: "browser_wait_for", arguments: { time: 5 } }, { id: 9000, timeoutMs: 1500 }).then(() => "answered", () => "no answer");
      await sleep(400);
      px.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 9000, reason: "user stop" } });
      assert.equal(await slow, "no answer");
      const waitCall = px.upstreamCalls("browser_wait_for")[0];
      assert.notEqual(waitCall.id, 9000, "upstream ids are the proxy's own");
      const cancels = px.log().filter(e => e.event === "notification" && e.method === "notifications/cancelled");
      assert.equal(cancels.length, 1);
      assert.equal(cancels[0].params.requestId, waitCall.id);
      assert.equal(cancels[0].params.reason, "user stop");
      assert.ok(px.log().some(e => e.event === "cancelled-in-flight" && e.id === waitCall.id), "upstream stopped the right call");
      // The proxy is still healthy.
      assert.ok(!(await px.call("browser_snapshot", {})).isError);
    });
  });

  it("a cancel for an unknown request is dropped, and so are notifications the proxy does not know", async () => {
    await withProxy({}, async px => {
      await px.call("browser_navigate", { url: POSTING });
      px.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
      px.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 4242 } });
      px.send({ jsonrpc: "2.0", method: "notifications/roots/list_changed" });
      px.send({ jsonrpc: "2.0", method: "notifications/whatever", params: { x: 1 } });
      px.send({ jsonrpc: "2.0", method: "tools/call", params: { name: "browser_navigate", arguments: { url: APPLY } } });
      await px.call("browser_snapshot", {});
      const notes = px.log().filter(e => e.event === "notification").map(e => e.method);
      assert.deepEqual(notes, ["notifications/initialized"]);
      assert.equal(px.upstreamCalls("browser_navigate").length, 1, "a tools/call sent as a notification is not run");
    });
  });

  it("a queued call that is cancelled before its turn never reaches upstream", async () => {
    await withProxy({}, async px => {
      await px.call("browser_navigate", { url: POSTING });
      const first = px.call("browser_wait_for", { time: 1 });
      const second = px.req("tools/call", { name: "browser_navigate", arguments: { url: APPLY } }, { id: 7001, timeoutMs: 2500 }).then(() => "answered", () => "no answer");
      await sleep(200);
      px.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7001 } });
      assert.ok(!(await first).isError);
      assert.equal(await second, "no answer");
      assert.equal(px.upstreamCalls("browser_navigate").length, 1);
    });
  });

  it("two calls sent at once each get their own answer", async () => {
    await withProxy({}, async px => {
      const two = await Promise.all([px.call("browser_wait_for", { time: 1 }, { id: 501 }), px.call("browser_snapshot", {}, { id: 502 })]);
      assert.match(two[0].text, /Waited for 1/);
      assert.match(two[1].text, /Page URL/);
    });
  });
});

describe("proxy: broken input and a dead browser", () => {
  it("unparseable input gets -32700, a batch and a request without a method get -32600", async () => {
    await withProxy({}, async px => {
      px.raw("{this is not json");
      px.raw(JSON.stringify([{ jsonrpc: "2.0", id: 9001, method: "tools/call", params: { name: "browser_navigate", arguments: { url: POSTING } } }, { jsonrpc: "2.0", id: 9002, method: "tools/list" }]));
      px.send({ jsonrpc: "2.0", id: 9003 });
      px.send({ jsonrpc: "2.0", id: 9004, method: 42 });
      px.raw("7");
      px.raw("null");
      await px.call("browser_snapshot", {});
      const errors = px.lines.filter(l => l.error).map(l => [l.id, l.error.code]);
      assert.deepEqual(errors, [[null, -32700], [null, -32600], [9003, -32600], [9004, -32600], [null, -32600], [null, -32600]]);
      assert.deepEqual(px.upstreamCalls("browser_navigate"), [], "nothing in a batch is run");
      // A response-shaped message (the client answering something) is ignored quietly.
      const before = px.lines.length;
      px.send({ jsonrpc: "2.0", id: "roots-1", result: { roots: [] } });
      px.send({ jsonrpc: "2.0", id: "x", error: { code: -32601, message: "nope" } });
      await px.call("browser_snapshot", {});
      assert.equal(px.lines.length, before + 1);
    });
  });

  it("methods the proxy does not know are answered -32601 and never forwarded", async () => {
    await withProxy({}, async px => {
      for (const method of ["resources/list", "prompts/list", "completion/complete", "tasks/list", "sampling/createMessage", "tools/call_unsafe"]) {
        const r = await px.req(method, {});
        assert.equal(r.error?.code, -32601, method);
      }
      assert.deepEqual((await px.req("ping", {})).result, {});
      assert.equal(px.log().some(e => e.event === "unknown-method"), false);
    });
  });

  it("when the browser process dies the pending call fails with a plain message and the proxy exits non-zero", async () => {
    const task = makeTask();
    const px = startProxy({ task, env: { BROWSER_GATE_PREAPPROVED: "1" } });
    try {
      await px.init();
      const r = await px.call("browser_navigate", { url: "https://crash.example.com/" });
      assert.ok(r.isError);
      assert.match(r.text, /browser.*(closed|ended|exited)/i);
      const end = await Promise.race([px.exited, sleep(8000).then(() => null)]);
      assert.ok(end, "the proxy exited instead of staying up as a zombie");
      assert.notEqual(end.code, 0);
      assert.match(px.stderr(), /exited|ended/i);
    } finally { await px.close(); task.cleanup(); }
  });

  it("a call that runs past the time limit says the action may still have happened", async () => {
    await withProxy({ env: { BROWSER_GATE_CALL_TIMEOUT_MS: "300" } }, async px => {
      const r = await px.call("browser_wait_for", { time: 3 });
      assert.ok(r.isError);
      assert.match(r.text, /may still have/i);
      assert.match(r.text, /snapshot/i);
      assert.ok(!(await px.call("browser_snapshot", {})).isError, "the proxy carries on");
      // Read after that answer: upstream takes messages in order, so by now it has logged the cancel.
      const waitCall = px.upstreamCalls("browser_wait_for")[0];
      assert.ok(px.log().some(e => e.event === "notification" && e.method === "notifications/cancelled" && e.params.requestId === waitCall.id), "upstream is told to stop");
    });
  });

  it("closing the client's side shuts the proxy down cleanly", async () => {
    const task = makeTask();
    const px = startProxy({ task });
    try {
      await px.init();
      px.proc.stdin.end();
      const end = await Promise.race([px.exited, sleep(8000).then(() => null)]);
      assert.equal(end?.code, 0);
    } finally { await px.close(); task.cleanup(); }
  });
});

describe("proxy: files the tests rely on", () => {
  it("the task folder holds the approved document", () => {
    const task = makeTask();
    try { assert.ok(existsSync(task.resume)); } finally { task.cleanup(); }
  });
});
