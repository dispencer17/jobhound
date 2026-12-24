// Rules of the browser submit gate, with no browser and no proxy.
//
// The gate is the code-level promise behind "you approve before anything is
// sent": whatever the model decides, these calls are refused until the
// candidate has approved. Tests are grouped by the rule they pin.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { writeFileSync, rmSync } from "node:fs";
import { createBrowserGate, filterAllowedTools, ALLOWED_PLAYWRIGHT_TOOLS } from "../src/gate.mjs";
import { tempDir } from "./helpers.mjs";

let TASK_DIR, RESUME, COVER;
before(() => {
  TASK_DIR = tempDir("jh-gate-unit-");
  RESUME = join(TASK_DIR, "Resume.docx");
  COVER = join(TASK_DIR, "Cover.docx");
  writeFileSync(RESUME, "resume bytes");
  writeFileSync(COVER, "cover bytes");
});
after(() => rmSync(TASK_DIR, { recursive: true, force: true }));

function makeGate(approved = false, extra = {}) {
  return createBrowserGate({
    taskDir: TASK_DIR,
    docs: [{ path: RESUME }, { path: COVER }],
    isApproved: () => approved,
    ...extra
  });
}

// What the proxy reports about the element a ref points at (see src/observe.mjs).
const facts = over => ({
  v: 1, tag: "button", type: "button", role: "", labels: [], ids: [],
  submitter: false, wraps: 0, widget: false, fields: 0, formFields: 0, fileInputs: 0, editable: false,
  doc: "https://jobs.example.com/apply", ...over
});
const link = label => facts({ tag: "a", type: "", labels: [label] });
const scriptButton = (label, over) => facts({ labels: [label], ...over });
// A button that sends its <form>, on a page that shows an application form.
const formButton = (label, over) => facts({ type: "submit", labels: [label], submitter: true, fields: 6, formFields: 6, fileInputs: 1, ...over });
const textbox = facts({ tag: "input", type: "text", editable: true, fields: 6, formFields: 6 });

const click = (g, observed, args = {}) => g("browser_click", { target: "e9", ...args }, { observed: { target: observed } });
const allowed = v => v.allow === true;
const refused = v => v.allow === false && typeof v.reason === "string" && v.reason.length > 0;

// ---------------------------------------------------------------------------
describe("the earlier gate's 35-case suite, ported", () => {
  const PW = n => "mcp__playwright__" + n;

  it("before approval: can open the posting", () => {
    assert.ok(allowed(makeGate()(PW("browser_navigate"), { url: "https://boards.greenhouse.io/x/jobs/1" })));
  });
  it("before approval: can't open file:// pages", () => {
    assert.ok(refused(makeGate()(PW("browser_navigate"), { url: "file:///C:/Windows/win.ini" })));
  });
  it("before approval: can't open javascript: URLs", () => {
    assert.ok(refused(makeGate()(PW("browser_navigate"), { url: "javascript:alert(1)" })));
  });
  it("before approval: fill the form", () => {
    assert.ok(allowed(makeGate()(PW("browser_fill_form"), { fields: [{ name: "Email", type: "textbox", value: "a@b.c", target: "e1" }] })));
  });
  it("before approval: open the application form ('Apply for this job')", () => {
    assert.ok(allowed(makeGate()(PW("browser_click"), { element: "Apply for this job button", target: "e2" }, { observed: { target: link("Apply for this job") } })));
  });
  it("before approval: Submit Application refused", () => {
    assert.ok(refused(makeGate()(PW("browser_click"), { element: "Submit Application button", target: "e9" }, { observed: { target: formButton("Submit Application") } })));
  });
  it("before approval: 'Send application' refused", () => {
    assert.ok(refused(makeGate()(PW("browser_click"), { element: "Send application", target: "e9" }, { observed: { target: formButton("Send application") } })));
  });
  it("before approval: a description that says submit is refused even when the element looks harmless", () => {
    // The old gate only had the model's description. It is still read, as a
    // second line of defence: a model that says "submit" is taken at its word.
    assert.ok(refused(click(makeGate(), scriptButton("Go"), { element: "Submit Application button" })));
  });
  it("before approval: a click with no target is refused (old case: 'a click with no description')", () => {
    // Changed on purpose. The old gate demanded a description because the
    // description was all it had. The real schema makes `element` optional and
    // `target` required, and the verdict now comes from the observed element,
    // so the requirement moved from the description to the target.
    assert.ok(refused(makeGate()(PW("browser_click"), {})));
    assert.ok(refused(makeGate()(PW("browser_click"), { element: "Next" })));
    // The old vector itself: a ref and no description, nothing observed.
    assert.ok(refused(makeGate()(PW("browser_click"), { target: "e9" })));
    assert.ok(allowed(click(makeGate(), link("Benefits"), { element: undefined })));
  });
  it("before approval: Enter key refused", () => {
    assert.ok(refused(makeGate()(PW("browser_press_key"), { key: "Enter" })));
  });
  it("before approval: other keys fine", () => {
    assert.ok(allowed(makeGate()(PW("browser_press_key"), { key: "ArrowDown" })));
    assert.ok(allowed(makeGate()(PW("browser_press_key"), { key: "Tab" })));
  });
  it("before approval: type-and-submit refused", () => {
    assert.ok(refused(makeGate()(PW("browser_type"), { target: "e3", text: "x", submit: true })));
    assert.ok(refused(makeGate()(PW("browser_press_sequentially"), { text: "x", submit: true })));
  });
  it("before approval: typing 'Enterprise' is not pressing Enter", () => {
    assert.ok(allowed(makeGate()(PW("browser_type"), { target: "e3", text: "Enterprise" })));
    assert.ok(allowed(makeGate()(PW("browser_press_sequentially"), { text: "Enterprise Rd" }, { observed: { focus: textbox } })));
  });
  it("before approval: key-by-key line break refused", () => {
    assert.ok(refused(makeGate()(PW("browser_press_sequentially"), { text: "line\nbreak" }, { observed: { focus: textbox } })));
    assert.ok(refused(makeGate()(PW("browser_type"), { target: "e3", text: "line1\nline2", slowly: true }, { observed: { target: textbox } })));
  });
  it("before approval: pasting a multi-line letter with fill is fine", () => {
    assert.ok(allowed(makeGate()(PW("browser_type"), { target: "e4", text: "Dear team,\n\nI am…" })));
  });

  it("uploads: the chosen resume can be uploaded", () => {
    assert.ok(allowed(makeGate()(PW("browser_file_upload"), { paths: [RESUME] })));
  });
  it("uploads: relative path to the same file is fine", () => {
    assert.ok(allowed(makeGate()(PW("browser_file_upload"), { paths: ["Resume.docx"] })));
  });
  it("uploads: any other file is refused", () => {
    assert.ok(refused(makeGate()(PW("browser_file_upload"), { paths: ["C:\\Windows\\win.ini"] })));
    assert.ok(refused(makeGate()(PW("browser_file_upload"), { paths: ["/etc/passwd"] })));
  });
  it("uploads: path traversal is refused", () => {
    assert.ok(refused(makeGate()(PW("browser_file_upload"), { paths: [join(TASK_DIR, "..", "secrets.txt")] })));
    assert.ok(refused(makeGate()(PW("browser_file_upload"), { paths: ["../private/api-keys.json"] })));
  });
  it("uploads: mixed allowed + not allowed is refused", () => {
    assert.ok(refused(makeGate()(PW("browser_file_upload"), { paths: [RESUME, "C:\\x.pdf"] })));
  });
  it("uploads: an empty upload is refused", () => {
    assert.ok(refused(makeGate()(PW("browser_file_upload"), { paths: [] })));
  });

  for (const t of ["browser_evaluate", "browser_run_code_unsafe", "browser_cookie_list", "browser_localstorage_get",
    "browser_mouse_click_xy", "browser_keydown", "browser_webmcp_call", "browser_route", "browser_set_storage_state"]) {
    it(`tool allowlist: ${t} is not available, before or after approval`, () => {
      assert.ok(refused(makeGate(false)(PW(t), {})));
      assert.ok(refused(makeGate(true)(PW(t), {})));
      assert.ok(refused(makeGate(true)(t, {})));
    });
  }
  it("tool allowlist: non-browser tools are not available", () => {
    assert.ok(refused(makeGate()("Bash", { command: "dir" })));
  });
  it("tool allowlist: job_hound tools are NOT routed through this gate (old case allowed them)", () => {
    // Not ported, on purpose. The old gate was the Claude SDK's one permission
    // callback, so it also had to wave the host's own tools through. Here
    // those tools live in a separate MCP server and never reach
    // this gate; a gate that allows names it does not own is a hole.
    assert.ok(refused(makeGate()("mcp__job_hound__request_review", {})));
  });

  it("after approval: Submit allowed", () => {
    assert.ok(allowed(makeGate(true)(PW("browser_click"), { element: "Submit Application button", target: "e9" })));
  });
  it("after approval: Enter allowed", () => {
    assert.ok(allowed(makeGate(true)(PW("browser_press_key"), { key: "Enter" })));
  });
  it("after approval: uploads stay restricted", () => {
    assert.ok(refused(makeGate(true)(PW("browser_file_upload"), { paths: ["C:\\Windows\\win.ini"] })));
  });
  it("after approval: dangerous tools stay off", () => {
    assert.ok(refused(makeGate(true)(PW("browser_evaluate"), {})));
  });

  it("filters tools/list down to the allowlist", () => {
    const filtered = filterAllowedTools([
      { name: "browser_snapshot" }, { name: "browser_evaluate" }, { name: "browser_click" }, { name: "browser_cookie_list" }
    ]);
    assert.deepEqual(filtered.map(t => t.name), ["browser_snapshot", "browser_click"]);
    assert.ok(ALLOWED_PLAYWRIGHT_TOOLS.has("browser_snapshot"));
    assert.deepEqual(filterAllowedTools(null), []);
  });
});

// ---------------------------------------------------------------------------
describe("tool names", () => {
  it("only bare names and the one configured server prefix are Playwright calls", () => {
    const g = makeGate(true);
    assert.ok(allowed(g("browser_snapshot", {})));
    assert.ok(allowed(g("mcp__playwright__browser_snapshot", {})));
    assert.ok(refused(g("mcp__evil__browser_snapshot", {})), "another server's browser_* tool is not ours");
    assert.ok(refused(g("mcp__browser_gate__browser_snapshot", {})));
    assert.ok(refused(g("mcp__playwright__mcp__playwright__browser_snapshot", {})));
  });
  it("the prefix is configurable and matched exactly", () => {
    const g = makeGate(true, { serverName: "browser.gate" });
    assert.ok(allowed(g("mcp__browser.gate__browser_snapshot", {})));
    assert.ok(refused(g("mcp__browserXgate__browser_snapshot", {})), "the dot is not a wildcard");
    assert.ok(refused(g("mcp__playwright__browser_snapshot", {})));
    const bareOnly = makeGate(true, { serverName: "" });
    assert.ok(allowed(bareOnly("browser_snapshot", {})));
    assert.ok(refused(bareOnly("mcp__playwright__browser_snapshot", {})));
  });
  it("a name that is not a string is refused", () => {
    const g = makeGate(true);
    for (const bad of [["browser_snapshot"], { name: "browser_snapshot" }, null, undefined, 7, "BROWSER_SNAPSHOT", "browser_snapshot "]) {
      assert.ok(refused(g(bad, {})), `${JSON.stringify(bad)} must be refused`);
    }
  });
  it("arguments that are not an object are refused", () => {
    const g = makeGate(true);
    assert.ok(refused(g("browser_navigate", "https://example.com/")));
    assert.ok(refused(g("browser_navigate", ["https://example.com/"])));
  });
});

// ---------------------------------------------------------------------------
describe("an unapproved click is judged by the element the ref really points at", () => {
  it("a submit button described as something else is refused", () => {
    const g = makeGate();
    assert.ok(refused(click(g, formButton("Submit application"), { element: "Next step button" })));
    assert.ok(refused(click(g, formButton("Submit application"), { element: "Save draft" })));
    assert.ok(refused(click(g, formButton("Submit application"), { element: "Continue" })));
    assert.match(click(g, formButton("Submit application"), { element: "Next page" }).reason, /hasn't approved/i);
  });

  it("selectors are refused before approval; only snapshot refs can be checked", () => {
    const g = makeGate();
    for (const target of ["#go", "button[type=submit]", "text=Submit application", "role=button[name=\"Submit application\"]",
      "form >> button", "e12 >> nth=0", " e12", "E12", "e", "ref=e12", ""]) {
      const v = g("browser_click", { element: "Continue", target }, { observed: { target: link("Continue") } });
      assert.ok(refused(v), `selector ${JSON.stringify(target)} must be refused`);
      assert.equal(v.needs, undefined, "a selector is refused outright, not sent for observation");
    }
    for (const target of ["e12", "f2e5", "e1"]) {
      assert.ok(allowed(g("browser_click", { target }, { observed: { target: link("Benefits") } })), `ref ${target}`);
    }
    for (const target of [12, null, ["e12"], { ref: "e12" }]) {
      assert.ok(refused(g("browser_click", { target }, { observed: { target: link("Benefits") } })));
    }
  });

  it("with nothing observed the gate refuses and says what it needs to see", () => {
    const v = makeGate()("browser_click", { element: "Next", target: "e10" });
    assert.equal(v.allow, false);
    assert.deepEqual(v.needs, { kind: "target", target: "e10" });
    assert.ok(v.reason);
  });

  it("an observation that is missing or malformed is a refusal, never a pass", () => {
    const g = makeGate();
    for (const bad of [null, "button", 1, [], {}, { v: 1 }, facts({ labels: "Next" }), facts({ submitter: "no" }),
      facts({ v: 2 }), facts({ fields: "0" }), facts({ tag: 5 }), facts({ ids: null }), facts({ wraps: undefined }), facts({ wraps: "0" }),
      facts({ doc: undefined }), facts({ doc: 5 })]) {
      const v = g("browser_click", { target: "e10" }, { observed: { target: bad } });
      assert.equal(v.allow, false, `observation ${JSON.stringify(bad)} must not allow a click`);
    }
  });

  it("a ref on a box around a send button is refused: the click lands on whatever is in the middle of the box", () => {
    // Playwright accepts a click that hits a descendant of the target
    // (injectedScript.ts expectHitTarget), so "click the footer" can press
    // the submit button inside it while the footer itself is just a <div>.
    const g = makeGate();
    const box = over => facts({ tag: "div", type: "", wraps: 1, fields: 6, formFields: 0, fileInputs: 1, ...over });
    for (const label of ["Los", "", "Next", "Save draft", "Weiter Los", "Back Next"]) {
      const v = click(g, box({ labels: [label] }), { element: "Next" });
      assert.ok(refused(v), `a container labelled ${JSON.stringify(label)} around a send button`);
      assert.match(v.reason, /button itself/i);
    }
    assert.ok(refused(click(g, facts({ tag: "a", type: "", labels: ["Next"], wraps: 2 }))));
    assert.ok(allowed(click(g, box({ wraps: 0, labels: ["Benefits"] }))), "a plain container is still clickable");
    assert.ok(allowed(click(makeGate(true), box({ labels: ["Los"] }))), "after approval nothing of this applies");
  });

  it("a double click is refused before approval: Playwright checks only its first click against the element", () => {
    // locator.dblclick() is two clicks at one point, and the hit target is
    // checked on the first pointer event only (injected script,
    // setupHitTargetInterceptor). On a single-page form the first click on
    // "Next" can draw the last step in place, so the second presses "Submit".
    const g = makeGate();
    for (const doubleClick of [true, "true", 1, "yes", {}, null]) {
      const v = g("browser_click", { target: "e3", doubleClick }, { observed: { target: scriptButton("Next") } });
      assert.ok(refused(v), `doubleClick ${JSON.stringify(doubleClick)} must be refused before approval`);
      assert.equal(v.needs, undefined, "refused outright, before the gate even looks at the element");
      assert.match(v.reason, /single click/i);
    }
    assert.ok(allowed(g("browser_click", { target: "e3", doubleClick: false }, { observed: { target: scriptButton("Next") } })));
    assert.ok(allowed(makeGate(true)("browser_click", { target: "e3", doubleClick: true })), "after approval a double click is forwarded as asked");
  });

  it("the other tools that take a target also need a ref before approval", () => {
    const g = makeGate();
    assert.ok(refused(g("browser_hover", { target: "#go" })));
    assert.ok(allowed(g("browser_hover", { target: "e10" })));
    assert.ok(refused(g("browser_type", { target: "input[name=email]", text: "a@b.c" })));
    assert.ok(refused(g("browser_select_option", { target: "select", values: ["US"] })));
    assert.ok(allowed(g("browser_select_option", { target: "e7", values: ["US"] })));
    assert.ok(refused(g("browser_check", { target: "#agree" })));
    assert.ok(refused(g("browser_fill_form", { fields: [{ name: "Email", type: "textbox", value: "a@b.c", target: "#email" }] })));
    assert.ok(refused(g("browser_fill_form", { fields: "nope" })));
    assert.ok(refused(g("browser_fill_form", {})));
  });

  it("after approval selectors and unobserved clicks are allowed again", () => {
    const g = makeGate(true);
    assert.ok(allowed(g("browser_click", { target: "#go" })));
    assert.ok(allowed(g("browser_type", { target: "input[name=email]", text: "a@b.c", submit: true })));
  });
});

// ---------------------------------------------------------------------------
describe("keys that can send a form are refused before approval", () => {
  const key = (g, k) => g("browser_press_key", { key: k });

  it("Enter in every spelling, Space and every chord are refused", () => {
    const g = makeGate();
    for (const k of ["Enter", "NumpadEnter", "\n", "\r", "\r\n", "Shift+Enter", "Shift+\n", "Shift+\r", "Shift+NumpadEnter",
      "Control+Enter", "Meta+Enter", "Alt+Enter", "ControlOrMeta+Enter", "Space", " ", "Shift+Space", "Shift+ ",
      " Enter ", "enter", "ENTER", "Alt+s", "Alt+Shift+s", "Control+a", "Shift+a", "", "\t", "\u00a0", "F5", "Tab+Enter",
      "Shift+Tab+Enter", "Enter+", "+Enter"]) {
      assert.ok(refused(key(g, k)), `key ${JSON.stringify(k)} must be refused before approval`);
    }
    for (const k of [undefined, null, 13, ["Tab"], { key: "Tab" }]) {
      assert.ok(refused(key(g, k)), `key ${JSON.stringify(k)} must be refused`);
    }
  });

  it("moving around and single characters stay allowed", () => {
    const g = makeGate();
    for (const k of ["Tab", "Shift+Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Escape", "Backspace", "Delete",
      "Home", "End", "PageUp", "PageDown", "a", "Z", "7", "+", "-", "é", "ß"]) {
      assert.ok(allowed(key(g, k)), `key ${JSON.stringify(k)} should be allowed`);
    }
  });

  it("everything is allowed once approved", () => {
    const g = makeGate(true);
    for (const k of ["Enter", "\n", "Shift+Enter", "Space", "Control+Enter"]) assert.ok(allowed(key(g, k)));
  });

  it("slow typing is only allowed into a text field the proxy has seen", () => {
    const g = makeGate();
    const slow = (observed, text = " ") => g("browser_type", { element: "Additional notes", target: "e12", text, slowly: true },
      observed === undefined ? undefined : { observed: { target: observed } });
    assert.deepEqual(slow(undefined).needs, { kind: "target", target: "e12" });
    assert.ok(refused(slow(formButton("Submit application"))), "a space typed key-by-key on a button presses it");
    assert.ok(refused(slow(scriptButton("Go"))));
    assert.ok(refused(slow(link("Next"))));
    assert.ok(allowed(slow(textbox, "Seattle, WA")));
    assert.ok(refused(slow(textbox, "line\nbreak")));
    assert.ok(refused(slow(textbox, "line\rbreak")));
  });

  it("key-by-key typing with no target needs the focus to be in a text field", () => {
    const g = makeGate();
    const seq = (focus, text = "Enterprise Rd") => g("browser_press_sequentially", { text }, focus === undefined ? undefined : { observed: { focus } });
    assert.deepEqual(seq(undefined).needs, { kind: "focus" });
    assert.ok(refused(seq(formButton("Submit application"))));
    assert.ok(refused(seq(facts({ tag: "body", type: "" }))));
    assert.ok(allowed(seq(textbox)));
    assert.ok(refused(seq(textbox, "a\nb")));
  });
});

// ---------------------------------------------------------------------------
describe("same lock, one more door: a confirmation dialog can't be accepted before approval", () => {
  // A site that asks "Send your application now?"
  // in a confirm() box sends it when the box is accepted; which box is open
  // is not something the gate can see, so before approval it only allows
  // closing one.
  it("accept:true is refused before approval, dismissing is always allowed", () => {
    const g = makeGate();
    const v = g("browser_handle_dialog", { accept: true });
    assert.ok(refused(v));
    assert.match(v.reason, /accept: false/);
    assert.ok(refused(g("browser_handle_dialog", { accept: true, promptText: "yes" })));
    for (const accept of ["false", 1, 0, null, undefined, "true"]) {
      assert.ok(refused(g("browser_handle_dialog", { accept })), `accept ${JSON.stringify(accept)} is not a plain false`);
    }
    assert.ok(allowed(g("browser_handle_dialog", { accept: false })));
  });
  it("after approval dialogs can be accepted", () => {
    assert.ok(allowed(makeGate(true)("browser_handle_dialog", { accept: true })));
    assert.ok(allowed(makeGate(false)("browser_handle_dialog", { accept: true }, { approved: true })));
  });
});

// ---------------------------------------------------------------------------
describe("every tool that takes a url goes through the same URL check", () => {
  const BAD = [
    "data:text/html,<form id=f method=post action=http://example.com/x></form><script>f.submit()</script>",
    "javascript:fetch('https://example.com/beacon')",
    "file:///C:/Windows/win.ini",
    "chrome://version",
    "view-source:https://example.com/",
    "about:blank",
    "blob:https://example.com/1234",
    "ftp://example.com/",
    "example.com",
    "//example.com/",
    "localhost:8787",
    ""
  ];
  it("browser_tabs new refuses data:, javascript:, file:, chrome:, view-source: and scheme-less text", () => {
    const g = makeGate();
    for (const url of BAD) assert.ok(refused(g("browser_tabs", { action: "new", url })), `tabs new ${url}`);
    for (const url of BAD) assert.ok(refused(makeGate(true)("browser_tabs", { action: "new", url })), `tabs new ${url} (approved)`);
    assert.ok(allowed(g("browser_tabs", { action: "new", url: "https://jobs.lever.co/acme/123" })));
    assert.ok(allowed(g("browser_tabs", { action: "new" })));
    assert.ok(allowed(g("browser_tabs", { action: "list" })));
  });
  it("browser_navigate refuses the same list, and needs a url at all", () => {
    const g = makeGate();
    for (const url of BAD) assert.ok(refused(g("browser_navigate", { url })), `navigate ${url}`);
    assert.ok(refused(g("browser_navigate", {})));
    assert.ok(refused(g("browser_navigate", { url: 7 })));
    assert.ok(refused(g("browser_navigate", { url: ["https://example.com/"] })));
  });
  it("a url argument on any other allowed tool is checked too", () => {
    const g = makeGate(true);
    assert.ok(refused(g("browser_snapshot", { url: "javascript:alert(1)" })));
    assert.ok(refused(g("browser_tabs", { action: "select", index: 0, url: "data:text/html,x" })));
    assert.ok(refused(g("browser_wait_for", { time: 1, url: "http://127.0.0.1/" })));
  });
  it("the checked, re-serialised address is what gets forwarded", () => {
    const v = makeGate()("browser_navigate", { url: "HTTPS://Jobs.Example.com:443/a b" });
    assert.ok(allowed(v));
    assert.equal(v.args.url, "https://jobs.example.com/a%20b");
  });
});

// ---------------------------------------------------------------------------
describe("the browser may not open this machine or its private network", () => {
  const PRIVATE = [
    "http://127.0.0.1:8787/", "http://127.0.0.1/", "http://127.255.255.254/", "http://localhost:8787/tasks", "http://LOCALHOST/",
    "http://localhost./", "http://app.localhost/", "http://a.b.localhost:3000/", "https://localhost/",
    "http://[::1]:3000/", "http://[0:0:0:0:0:0:0:1]/", "http://[::ffff:127.0.0.1]/", "http://[::ffff:7f00:1]/",
    "http://[::ffff:192.168.1.1]/", "http://[::ffff:100.64.0.1]/", "http://[::127.0.0.1]/", "http://[::]/",
    "http://[64:ff9b::7f00:1]/", "http://[2002:7f00:1::]/", "http://[2002:c0a8:101::1]/", "http://[::ffff:0:7f00:1]/", "http://[::ffff:0:192.168.1.1]/",
    "http://192.168.1.1/", "http://192.168.255.255/", "http://10.0.0.5/", "http://10.255.255.255/",
    "http://172.16.0.1/", "http://172.31.255.255/", "http://169.254.169.254/latest/meta-data/", "http://169.254.0.1/",
    "http://100.64.0.1/", "http://100.100.100.100/", "http://100.127.255.254/",
    "http://0.0.0.0:8080/", "http://0.1.2.3/",
    "http://2130706433/", "http://0x7f.0.0.1/", "http://0x7f000001/", "http://127.1/", "http://017700000001/", "http://127.0.0.1./",
    "http://[fe80::1]/", "http://[fe80::1%25eth0]/", "http://[febf::1]/", "http://[fc00::1]/", "http://[fd7a:115c:a1e0::1]/", "http://[fdff::1]/",
    "http://[ff02::1]/", "http://224.0.0.1/", "http://255.255.255.255/",
    "http://router/", "http://desktop-abc123:8787/", "http://printer.local/", "http://nas.lan/", "http://box.home.arpa/",
    "http://wiki.internal/", "http://mybox.tailnet-name.ts.net/", "http://user:pw@127.0.0.1/", "http://127.0.0.1#@example.com/",
    "http://example.com@127.0.0.1/", "http://127.0.0.1\\@example.com/"
  ];
  const PUBLIC = [
    "https://jobs.lever.co/acme/123", "https://boards.greenhouse.io/x/jobs/1", "http://8.8.8.8/", "http://100.63.255.255/",
    "http://100.128.0.1/", "http://172.15.255.255/", "http://172.32.0.1/", "http://192.167.1.1/", "http://169.253.1.1/",
    "http://[2606:4700:4700::1111]/", "http://[::ffff:8.8.8.8]/", "https://localhost.example.com/", "https://notlocalhost.com/",
    "https://local.example.com/", "https://127.0.0.1.example.com/", "https://example.com/?next=http://127.0.0.1/"
  ];

  it("browser_navigate refuses loopback, link-local, private, Tailscale and local names", () => {
    const g = makeGate();
    for (const url of PRIVATE) assert.ok(refused(g("browser_navigate", { url })), `navigate ${url} must be refused`);
    for (const url of PRIVATE) assert.ok(refused(makeGate(true)("browser_navigate", { url })), `navigate ${url} must be refused after approval too`);
  });
  it("browser_tabs new and any other url argument refuse the same addresses", () => {
    const g = makeGate(true);
    for (const url of PRIVATE) {
      assert.ok(refused(g("browser_tabs", { action: "new", url })), `tabs new ${url} must be refused`);
      assert.ok(refused(g("browser_snapshot", { url })), `snapshot url ${url} must be refused`);
    }
  });
  it("public addresses stay reachable", () => {
    const g = makeGate();
    for (const url of PUBLIC) assert.ok(allowed(g("browser_navigate", { url })), `navigate ${url} should be allowed`);
  });
  it("this machine's own name is refused", async () => {
    const { blockedHostReason, checkBrowserUrl } = await import("../src/net.mjs");
    assert.ok(blockedHostReason("my-pc", { ownHostname: "MY-PC" }));
    assert.ok(blockedHostReason("my-pc.example.org", { ownHostname: "My-PC.example.org" }));
    assert.ok(blockedHostReason("my-pc.example.org.", { ownHostname: "my-pc.example.org" }));
    assert.equal(blockedHostReason("jobs.example.org", { ownHostname: "MY-PC" }), null);
    // Only the whole name counts: a machine called "jobs" must not block jobs.lever.co.
    assert.equal(blockedHostReason("jobs.lever.co", { ownHostname: "jobs" }), null);
    assert.equal(checkBrowserUrl("http://my-pc.example.org/x", { ownHostname: "my-pc.example.org" }).ok, false);
  });
  it("an address that belongs to one of this machine's own network cards is refused, even a public one", async () => {
    // A home machine often has a public IPv6 address on its network card; a
    // server listening on all interfaces answers there too.
    const { blockedHostReason, checkBrowserUrl } = await import("../src/net.mjs");
    const own = { ownAddresses: ["203.0.113.7", "2a02:1234:0:0:0:0:0:5", "fe80::1%eth0"] };
    assert.ok(blockedHostReason("203.0.113.7", own));
    assert.ok(blockedHostReason("[2a02:1234::5]", own));
    assert.ok(blockedHostReason("[2A02:1234:0000::0005]", own), "any spelling of the same address");
    assert.ok(blockedHostReason("[::ffff:203.0.113.7]", own), "and its IPv4-mapped form");
    assert.equal(blockedHostReason("203.0.113.8", own), null);
    assert.equal(blockedHostReason("[2a02:1234::6]", own), null);
    assert.equal(checkBrowserUrl("http://203.0.113.7:8787/", own).ok, false);
    assert.match(checkBrowserUrl("http://[2a02:1234::5]:8787/", own).reason, /this computer/i);
    // With nothing passed in, the real network cards are read.
    const { networkInterfaces } = await import("node:os");
    const mine = Object.values(networkInterfaces()).flat().filter(i => i && !i.internal).map(i => i.address);
    for (const address of mine) {
      const host = address.includes(":") ? `[${address.split("%")[0]}]` : address;
      assert.ok(blockedHostReason(host), `${host} is this machine`);
    }
  });

  it("the refusal says why in plain words", () => {
    const v = makeGate()("browser_navigate", { url: "http://127.0.0.1:8787/" });
    assert.match(v.reason, /this computer|private network/i);
  });

  it("before approval, an element inside a frame that shows this machine or its network can't be clicked or typed into key by key", () => {
    // A public page can embed the local Job Hound page in an <iframe>; no
    // navigation tool is involved, so the URL checks never see it. The proxy
    // reports which document the element lives in, and that is checked too.
    const g = makeGate();
    for (const doc of ["http://127.0.0.1:8787/", "http://localhost:8787/settings", "http://[::1]:8787/", "http://192.168.1.1/",
      "http://100.100.100.100/", "file:///C:/Users/me/page.html"]) {
      const v = click(g, scriptButton("Approve", { doc }));
      assert.ok(refused(v), `a click inside ${doc} must be refused`);
      assert.match(v.reason, /frame/i);
      assert.match(v.reason, /this computer|private network/i);
      const slow = g("browser_type", { target: "f1e3", text: "x", slowly: true }, { observed: { target: facts({ tag: "input", type: "text", editable: true, doc }) } });
      assert.ok(refused(slow), `slow typing inside ${doc} must be refused`);
    }
    for (const doc of ["https://jobs.example.com/apply", "https://forms.example.net/embed", "about:srcdoc", "about:blank", "data:text/html,x", ""]) {
      assert.ok(allowed(click(makeGate(), scriptButton("Approve", { doc }))), `a click inside ${JSON.stringify(doc)} is fine`);
    }
  });
});

// ---------------------------------------------------------------------------
describe("the final button is recognised by what it does, not by the word 'submit'", () => {
  const FINAL_LABELS = ["Apply", "Apply now", "Confirm", "Finish", "Done", "Complete application", "Bewerbung absenden",
    "Jetzt bewerben", "Enviar candidatura", "Postuler", "Envoyer ma candidature", "Skicka ansökan", "応募する", "送信",
    "SubmitApplication", "submit_app", "Sends application", "Submit", "SUBMIT", "Send", "Submit your application",
    "Review and submit", "Save and submit", "Continue to submit", "Go", "OK", "", "→"];

  it("a button that sends a form is refused unless its label is a known step word", () => {
    const g = makeGate();
    for (const label of FINAL_LABELS) {
      assert.ok(refused(click(g, formButton(label), { element: "Next" })), `form button ${JSON.stringify(label)} must be refused before approval`);
    }
  });

  it("step buttons of a multi-page form stay usable", () => {
    for (const label of ["Next", "Next step", "Continue", "Save and continue", "Save & Continue", "Back", "Previous", "Save draft",
      "Add another", "Add education", "Upload", "Attach resume", "Remove", "Search", "Weiter", "Siguiente", "Suivant", "次へ"]) {
      assert.ok(allowed(click(makeGate(), formButton(label))), `step button ${JSON.stringify(label)} should be allowed`);
    }
  });

  it("script-driven buttons outside a form are refused when they carry a final word", () => {
    const g = makeGate();
    for (const label of ["Submit application", "Submit", "Send", "Sends application", "SubmitApplication", "Bewerbung absenden",
      "Enviar candidatura", "Envoyer ma candidature", "Skicka ansökan", "送信", "提交申请", "Confirm", "Finish", "Done", "Complete"]) {
      assert.ok(refused(click(g, scriptButton(label, { fields: 6, fileInputs: 1 }))), `script button ${JSON.stringify(label)}`);
      assert.ok(refused(click(g, scriptButton(label))), `script button ${JSON.stringify(label)} on a page with no fields`);
    }
    assert.ok(refused(click(g, scriptButton("Weiter", { ids: ["submit_app"] }))), "an id that says submit counts");
    assert.ok(refused(click(g, facts({ tag: "a", type: "", labels: ["Send application"] }))));
  });

  it("the opening Apply click is allowed only while nothing has been filled in and no form is on the page", () => {
    for (const label of ["Apply", "Apply now", "Apply for this job", "Jetzt bewerben", "Postuler", "応募する"]) {
      assert.ok(allowed(click(makeGate(), scriptButton(label))), `opening ${JSON.stringify(label)}`);
      assert.ok(allowed(click(makeGate(), link(label))), `opening link ${JSON.stringify(label)}`);
      assert.ok(refused(click(makeGate(), scriptButton(label, { fields: 5 }))), `${JSON.stringify(label)} with a form on the page`);
      assert.ok(refused(click(makeGate(), scriptButton(label, { fileInputs: 1 }))), `${JSON.stringify(label)} next to a file input`);
    }
    // An "Apply" button that is itself a form's send button: fine for an
    // empty launcher form, refused when that form holds fields.
    assert.ok(allowed(click(makeGate(), formButton("Apply now", { fields: 1, formFields: 0, fileInputs: 0 }))));
    assert.ok(refused(click(makeGate(), formButton("Apply now", { fields: 1, formFields: 1, fileInputs: 0 }))));
    assert.ok(refused(click(makeGate(), scriptButton("Apply and confirm"))), "apply plus another final word is not an opening click");
  });

  it("a one-click apply sends the saved profile at once, so it is refused even with no form on the page", () => {
    // The browser profile persists between tasks (apps/server passes
    // --user-data-dir), so the candidate is often signed in to a job board,
    // and there a "1-Click Apply" button sends the application by itself.
    for (const label of ["1-Click Apply", "1-click apply", "One-click apply", "OneClick Apply", "Apply in 1 click", "1Click", "Instant Apply"]) {
      assert.ok(refused(click(makeGate(), scriptButton(label))), `button ${JSON.stringify(label)}`);
      assert.ok(refused(click(makeGate(), link(label))), `link ${JSON.stringify(label)}`);
      assert.ok(refused(click(makeGate(), formButton(label, { fields: 0, formFields: 0, fileInputs: 0 }))), `empty-form button ${JSON.stringify(label)}`);
    }
    assert.ok(allowed(click(makeGate(), scriptButton("Easy Apply"))), "Easy Apply opens a form in a dialog");
  });

  it("'Quick Apply' is final unless it is plainly a link to the form on another page, with nothing filled in yet", () => {
    // Seek's "Quick apply" is a link to the application form; on other boards
    // (ZipRecruiter) a "Quick Apply" button sends the saved profile at once.
    // When in doubt it is final.
    const toForm = (label, over) => facts({ tag: "a", type: "", labels: [label], href: "https://jobs.example.com/job/123/apply", doc: "https://jobs.example.com/job/123", ...over });
    for (const label of ["Quick Apply", "Quick apply", "QuickApply", "quick_apply", "Quick application"]) {
      assert.ok(allowed(click(makeGate(), toForm(label))), `a link to the form: ${JSON.stringify(label)}`);
      assert.ok(refused(click(makeGate(), scriptButton(label))), `a button: ${JSON.stringify(label)}`);
      assert.ok(refused(click(makeGate(), formButton(label, { fields: 0, formFields: 0, fileInputs: 0 }))), `an empty-form button: ${JSON.stringify(label)}`);
      assert.ok(refused(click(makeGate(), link(label))), `a link with no address the gate saw: ${JSON.stringify(label)}`);
    }
    const quick = "Quick Apply";
    assert.ok(refused(click(makeGate(), toForm(quick, { href: "https://jobs.example.com/job/123#apply" }))), "a link to a spot on this same page");
    assert.ok(refused(click(makeGate(), toForm(quick, { href: "javascript:void(0)" }))), "a script link");
    assert.ok(refused(click(makeGate(), toForm(quick, { role: "button" }))), "a link that says it is a button");
    assert.ok(refused(click(makeGate(), toForm(quick, { fields: 4 }))), "with a form already on the page");
    assert.ok(refused(click(makeGate(), toForm(quick, { fileInputs: 1 }))), "next to a file input");
    assert.ok(refused(click(makeGate(), scriptButton("Weiter", { ids: ["quick-apply-button"] }))), "an id that says quick apply counts");
    const typed = makeGate();
    assert.ok(allowed(typed("browser_type", { target: "e5", text: "Ada" })));
    assert.ok(refused(click(typed, toForm(quick))), "after data was entered");
    const refusal = click(makeGate(), scriptButton(quick)).reason;
    assert.match(refusal, /browser_navigate/, "the refusal says how to open a form behind a link");
    assert.ok(allowed(click(makeGate(true), scriptButton(quick))), "after approval it is the submit, and allowed");
  });

  it("once the agent has typed, uploaded or stepped through a form, 'Apply' is treated as final", () => {
    const typed = makeGate();
    assert.ok(allowed(typed("browser_type", { target: "e5", text: "Ada" })));
    assert.ok(refused(click(typed, scriptButton("Apply"))));

    const filled = makeGate();
    assert.ok(allowed(filled("browser_fill_form", { fields: [{ name: "Email", type: "textbox", value: "a@b.c", target: "e6" }] })));
    assert.ok(refused(click(filled, link("Apply now"))));

    const uploaded = makeGate();
    assert.ok(allowed(uploaded("browser_file_upload", { paths: [RESUME] })));
    assert.ok(refused(click(uploaded, scriptButton("Apply"))));

    const stepped = makeGate();
    assert.ok(allowed(click(stepped, formButton("Next"))));
    assert.ok(refused(click(stepped, scriptButton("Apply", { fields: 0, fileInputs: 0 }))));
  });

  it("controls that are not buttons are not mistaken for one", () => {
    const g = makeGate();
    assert.ok(allowed(click(g, facts({ tag: "input", type: "checkbox", labels: ["Send me job alerts"], fields: 6 }), { element: "Send me job alerts checkbox" })));
    assert.ok(allowed(click(g, facts({ tag: "input", type: "text", labels: ["Submit a referral name"], editable: true, fields: 6 }), { element: "Submit a referral name field" })));
    assert.ok(allowed(click(g, facts({ tag: "textarea", type: "", labels: ["Anything to confirm?"], editable: true }))));
    assert.ok(allowed(click(g, facts({ tag: "select", type: "", labels: ["Done / Not done"] }))));
    assert.ok(allowed(click(g, facts({ tag: "input", type: "file", labels: ["Resume"] }))));
    // ...but an <input type=submit|button|image> is a button.
    assert.ok(refused(click(g, facts({ tag: "input", type: "submit", labels: ["Send"], submitter: true, fields: 3, formFields: 3 }))));
    assert.ok(refused(click(g, facts({ tag: "input", type: "button", labels: ["Submit application"] }))));
    assert.ok(refused(click(g, facts({ tag: "input", type: "image", labels: [""], submitter: true, fields: 3, formFields: 3 }))));
  });

  it("a dropdown toggle that happens to be a form button is allowed, a final word on it is not", () => {
    const g = makeGate();
    assert.ok(allowed(click(g, formButton("United States", { widget: true }))));
    assert.ok(refused(click(g, formButton("Submit", { widget: true }))));
  });

  it("ordinary links and buttons are not caught", () => {
    const g = makeGate();
    for (const label of ["Benefits", "Accept all cookies", "Reject all", "Show more", "I'm interested", "Sign in", "Upload resume", "Sender details", "Applied Widgets careers"]) {
      assert.ok(allowed(click(g, scriptButton(label))), `button ${JSON.stringify(label)}`);
    }
  });
});

// ---------------------------------------------------------------------------
describe("allowlisted tools the pinned @playwright/mcp (0.0.83) does not have", () => {
  it("browser_reload is never allowed: Chromium re-sends a POST on reload without asking, so it could send the application twice", () => {
    assert.ok(!ALLOWED_PLAYWRIGHT_TOOLS.has("browser_reload"));
    for (const approved of [false, true]) {
      assert.ok(refused(makeGate(approved)("browser_reload", {})), `approved: ${approved}`);
      assert.ok(refused(makeGate(approved)("mcp__playwright__browser_reload", {})), `prefixed, approved: ${approved}`);
    }
    const names = filterAllowedTools([{ name: "browser_reload" }, { name: "browser_navigate" }]).map(t => t.name);
    assert.deepEqual(names, ["browser_navigate"], "hidden from the agent's tool list if a later version has it");
  });

  it("the others stay, under the same checks as the tools they resemble", () => {
    const g = makeGate();
    // History, like browser_navigate_back: a page already visited, never a re-sent form.
    assert.ok(allowed(g("browser_navigate_forward", {})));
    // Read-only checks of the page.
    for (const n of ["browser_verify_element_visible", "browser_verify_list_visible", "browser_verify_text_visible", "browser_verify_value"]) {
      assert.ok(ALLOWED_PLAYWRIGHT_TOOLS.has(n), n);
    }
    // Ticking a box: before approval a ref only (Playwright's setChecked refuses anything that is not a checkbox or radio).
    for (const n of ["browser_check", "browser_uncheck"]) {
      assert.ok(refused(g(n, { target: "#terms" })), `${n} with a selector`);
      assert.ok(allowed(g(n, { target: "e7" })), `${n} with a ref`);
    }
    // Key-by-key typing: only into a text field the proxy has seen.
    assert.ok(refused(g("browser_press_sequentially", { text: "Ada" })));
    assert.ok(allowed(g("browser_press_sequentially", { text: "Ada" }, { observed: { focus: { v: 1, tag: "input", type: "text", editable: true } } })));
  });
});

// ---------------------------------------------------------------------------
describe("an approved document can't be swapped for other content", () => {
  it("a screenshot may only be saved as a plain image name in the task folder", () => {
    const g = makeGate(true);
    for (const filename of ["review.png", "confirmation.png", "page 2.jpeg", "shot.jpg", "a.webp", "Review-1.PNG"]) {
      assert.ok(allowed(g("browser_take_screenshot", { filename })), `screenshot ${filename}`);
    }
    for (const filename of ["Resume.docx", "resume.DOCX", "Cover.docx", "sub/review.png", "sub\\review.png", "../review.png",
      "..\\review.png", "C:\\Users\\x\\review.png", "/tmp/review.png", ".hidden.png", "review.png:stream", "review.png.", "review.png ",
      "review", "review.yml", "review.json", "approval.json", "review.png/..", "", " ", "a\nb.png", "CON", "x".repeat(200) + ".png"]) {
      assert.ok(refused(g("browser_take_screenshot", { filename })), `screenshot filename ${JSON.stringify(filename)} must be refused`);
    }
    assert.ok(refused(g("browser_take_screenshot", { filename: 5 })));
    assert.ok(allowed(g("browser_take_screenshot", {})));
    assert.ok(allowed(g("browser_take_screenshot", { fullPage: true, type: "png" })));
  });

  it("a screenshot can't be saved over an approved document even when that document is an image", () => {
    const photo = join(TASK_DIR, "Portfolio.png");
    writeFileSync(photo, "png bytes");
    const g = createBrowserGate({ taskDir: TASK_DIR, docs: [{ path: photo }], isApproved: () => true });
    assert.ok(refused(g("browser_take_screenshot", { filename: "Portfolio.png" })));
    assert.ok(refused(g("browser_take_screenshot", { filename: "portfolio.PNG" })));
    assert.ok(allowed(g("browser_take_screenshot", { filename: "review.png" })));
  });

  it("snapshot, find and every other tool can't write a file at all", () => {
    const g = makeGate(true);
    assert.ok(refused(g("browser_snapshot", { filename: "Resume.docx" })));
    assert.ok(refused(g("browser_snapshot", { filename: "page.yml" })));
    assert.ok(refused(g("browser_find", { text: "x", filename: "Resume.docx" })));
    assert.ok(refused(g("browser_find", { text: "x", filename: "found.md" })));
    assert.ok(refused(g("browser_click", { target: "e1", filename: "x.png" })));
    assert.ok(allowed(g("browser_snapshot", {})));
    assert.ok(allowed(g("browser_find", { text: "x" })));
  });

  it("an upload is refused when the approved file's content changed after the task started", () => {
    const dir = tempDir("jh-gate-pin-");
    try {
      const doc = join(dir, "Resume.docx");
      writeFileSync(doc, "ORIGINAL APPROVED RESUME CONTENT");
      const g = createBrowserGate({ taskDir: dir, docs: [{ path: doc }], isApproved: () => true });
      assert.ok(allowed(g("browser_file_upload", { paths: ["Resume.docx"] })));
      writeFileSync(doc, "- generic [ref=e1]: page snapshot written over the resume");
      const v = g("browser_file_upload", { paths: ["Resume.docx"] });
      assert.ok(refused(v));
      assert.match(v.reason, /changed/i);
      // Same size, different bytes.
      writeFileSync(doc, "ORIGINAL APPROVED RESUME CONTENT".replace("ORIGINAL", "TAMPERED"));
      assert.ok(refused(g("browser_file_upload", { paths: [doc] })));
      writeFileSync(doc, "ORIGINAL APPROVED RESUME CONTENT");
      assert.ok(allowed(g("browser_file_upload", { paths: [doc] })), "restoring the exact bytes makes it uploadable again");
      rmSync(doc);
      assert.ok(refused(g("browser_file_upload", { paths: [doc] })), "a deleted document is refused");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("every spelling of an approved document forwards the one path that was checked; other spellings are refused", () => {
    // Whatever the agent writes, what reaches the browser is the document's
    // own absolute path, the one whose content was just hashed.
    const g = makeGate();
    for (const p of [RESUME, "Resume.docx", "./Resume.docx", "resume.DOCX", "sub/../Resume.docx", "sub\\..\\Resume.docx",
      RESUME.replace(/\\/g, "/"), join(TASK_DIR, ".", "Resume.docx")]) {
      const v = g("browser_file_upload", { paths: [p] });
      assert.ok(allowed(v), `${p} is the approved resume`);
      assert.deepEqual(v.args.paths, [resolve(RESUME)], `${p} is forwarded as the checked path`);
    }
    // Spellings Windows may read as the same file are refused rather than
    // guessed at: the gate compares resolved paths, never what a file system
    // might make of them.
    for (const p of ["Resume.docx.", "Resume.docx ", "Resume.docx::$DATA", "Resume.docx:x", "RESUME~1.DOC", "\\\\?\\" + RESUME,
      "\\\\localhost\\c$\\Resume.docx", "sub/Resume.docx", ".browser-output/Resume.docx", ".playwright-mcp/Resume.docx"]) {
      assert.ok(refused(g("browser_file_upload", { paths: [p] })), `${JSON.stringify(p)} must be refused`);
    }
  });

  it("a document that was not there when the task started is never uploadable", () => {
    const dir = tempDir("jh-gate-pin-");
    try {
      const doc = join(dir, "Later.docx");
      const g = createBrowserGate({ taskDir: dir, docs: [{ path: doc }], isApproved: () => true });
      writeFileSync(doc, "content some page downloaded under the approved name");
      assert.ok(refused(g("browser_file_upload", { paths: [doc] })));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("a hash given by the host is the one that counts", () => {
    const dir = tempDir("jh-gate-pin-");
    try {
      const doc = join(dir, "Resume.docx");
      writeFileSync(doc, "abc");
      const sha256OfAbc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
      const good = createBrowserGate({ taskDir: dir, docs: [{ path: doc, sha256: sha256OfAbc.toUpperCase() }], isApproved: () => true });
      assert.ok(allowed(good("browser_file_upload", { paths: [doc] })));
      const bad = createBrowserGate({ taskDir: dir, docs: [{ path: doc, sha256: "0".repeat(64) }], isApproved: () => true });
      assert.ok(refused(bad("browser_file_upload", { paths: [doc] })));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
describe("the gate hands back the exact arguments to forward", () => {
  it("_meta is dropped, so the browser can't be told to resolve paths against another folder", () => {
    const g = makeGate(true);
    const v = g("browser_file_upload", { paths: ["Resume.docx"], _meta: { cwd: join(TASK_DIR, ".playwright-mcp") } });
    assert.ok(allowed(v));
    assert.equal("_meta" in v.args, false);
    assert.deepEqual(v.args.paths, [resolve(RESUME)], "relative names are replaced by the absolute path the gate checked");
    const snap = g("browser_snapshot", { _meta: { raw: true, json: true, cwd: "C:\\" }, depth: 3 });
    assert.deepEqual(snap.args, { depth: 3 });
  });
  it("the caller's own object is not modified", () => {
    const input = { paths: ["Resume.docx"], _meta: { cwd: "x" } };
    makeGate(true)("browser_file_upload", input);
    assert.deepEqual(input, { paths: ["Resume.docx"], _meta: { cwd: "x" } });
  });
  it("every allowed verdict carries args; a refusal carries none", () => {
    const g = makeGate(true);
    assert.deepEqual(g("browser_press_key", { key: "Tab" }).args, { key: "Tab" });
    assert.equal(g("browser_evaluate", { function: "() => 1" }).args, undefined);
  });
});

// ---------------------------------------------------------------------------
describe("the file chooser can be cancelled", () => {
  it("browser_file_upload with no paths is allowed and forwards no paths", () => {
    for (const approved of [false, true]) {
      const v = makeGate(approved)("browser_file_upload", {});
      assert.ok(allowed(v));
      assert.equal("paths" in v.args, false);
    }
  });
  it("an empty list, null and a bare string are still refused", () => {
    const g = makeGate(true);
    assert.ok(refused(g("browser_file_upload", { paths: [] })));
    assert.ok(refused(g("browser_file_upload", { paths: null })));
    assert.ok(refused(g("browser_file_upload", { paths: RESUME })));
    assert.ok(refused(g("browser_file_upload", { paths: [42] })));
    assert.ok(refused(g("browser_file_upload", { paths: [RESUME, null] })));
  });
  it("cancelling does not count as having entered data", () => {
    const g = makeGate();
    assert.ok(allowed(g("browser_file_upload", {})));
    assert.ok(allowed(click(g, scriptButton("Apply now"))));
  });
});

// ---------------------------------------------------------------------------
describe("approval is a strict yes", () => {
  it("only boolean true from isApproved unlocks", () => {
    for (const answer of ["true", 1, {}, [], "yes", null, undefined, Promise.resolve(true)]) {
      const g = createBrowserGate({ taskDir: TASK_DIR, docs: [], isApproved: () => answer });
      assert.ok(refused(g("browser_press_key", { key: "Enter" })), `isApproved() -> ${String(answer)} must not unlock`);
    }
  });
  it("an isApproved that throws, or is missing, means not approved", () => {
    const throws = createBrowserGate({ taskDir: TASK_DIR, docs: [], isApproved: () => { throw new Error("boom"); } });
    assert.ok(refused(throws("browser_press_key", { key: "Enter" })));
    const none = createBrowserGate({ taskDir: TASK_DIR, docs: [] });
    assert.ok(refused(none("browser_press_key", { key: "Enter" })));
  });
  it("the proxy's per-call answer wins over isApproved, and must be boolean true", () => {
    const g = makeGate(true);
    assert.ok(refused(g("browser_press_key", { key: "Enter" }, { approved: false })));
    assert.ok(refused(g("browser_press_key", { key: "Enter" }, { approved: "true" })));
    assert.ok(refused(g("browser_press_key", { key: "Enter" }, { approved: 1 })));
    assert.ok(allowed(makeGate(false)("browser_press_key", { key: "Enter" }, { approved: true })));
  });
  it("approval is asked again on every call", () => {
    let approved = false, asked = 0;
    const g = createBrowserGate({ taskDir: TASK_DIR, docs: [], isApproved: () => { asked++; return approved; } });
    assert.ok(refused(g("browser_press_key", { key: "Enter" })));
    approved = true;
    assert.ok(allowed(g("browser_press_key", { key: "Enter" })));
    approved = false;
    assert.ok(refused(g("browser_press_key", { key: "Enter" })));
    assert.equal(asked, 3);
  });
});
