// What the shell's own pages do with what the shell tells them, run in a
// small stand-in for a page: the elements a page's HTML names by id, and the
// commands it calls. scripts/verify.mjs sees them in the built program.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const UI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src-tauri", "ui");

/** ui/<name>.html's elements with ui/<name>.js run on them. `commands`: name → what the shell does with it. */
function page(name, commands, given = {}) {
  const html = fs.readFileSync(path.join(UI, `${name}.html`), "utf8");
  const all = {};
  for (const [tag, id] of html.matchAll(/<\w+\b[^>]*\bid="([\w-]+)"[^>]*>/g)) {
    const on = {};
    all[id] = {
      textContent: "", value: "", className: "", disabled: false, readOnly: false, hidden: / hidden[ >]/.test(tag),
      addEventListener: (type, what) => { on[type] = what; },
      setAttribute() {}, focus() {}, select() {},
      fire: (type, event = {}) => on[type]({ preventDefault() {}, ...event })
    };
  }
  const called = [];
  const timers = [];
  const onDocument = {};
  const window = {
    ...given,
    __TAURI_INTERNALS__: { invoke: async (command, args) => { called.push(command); return commands[command](args); } }
  };
  const document = {
    getElementById: id => all[id] || assert.fail(`${name}.html has no #${id}`),
    addEventListener: (type, what) => { onDocument[type] = what; }
  };
  vm.runInNewContext(fs.readFileSync(path.join(UI, `${name}.js`), "utf8"), { window, document, setTimeout: what => timers.push(what) });
  return { all, called, key: key => onDocument.keydown({ key }), later: () => timers.shift()() };
}
const settled = () => new Promise(done => setImmediate(done));

test("Cancel and Escape work while the connect page is connecting; Connect and the other way out wait", async () => {
  for (const press of [p => p.all.cancel.fire("click"), p => p.key("Escape")]) {
    let answer;
    const p = page("connect", { connect: () => new Promise((_, no) => { answer = no; }), cancel_connect: () => null },
      { __JH_CONNECT__: { address: "100.64.0.10:8787" } });
    assert.equal(p.all.address.value, "100.64.0.10:8787");
    p.all.form.fire("submit");
    await settled();
    assert.equal(p.all.connect.textContent, "Connecting…");
    assert.deepEqual([p.all.connect.disabled, p.all.own.disabled, p.all.cancel.disabled], [true, true, false]);
    press(p);
    await settled();
    assert.deepEqual(p.called, ["connect", "cancel_connect"]);
    answer("Not connected.");
    await settled();
    assert.equal(p.all.connect.disabled, false);
  }
});

test("a Cancel that comes too late says so, and the page goes on waiting", async () => {
  const p = page("connect", { connect: () => new Promise(() => {}), cancel_connect: () => Promise.reject("Too late.") });
  p.all.form.fire("submit");
  p.all.cancel.fire("click");
  await settled();
  assert.equal(p.all.status.textContent, "Too late.");
  assert.equal(p.all.connect.disabled, true);
});

test("the page that says the main computer cannot be reached shows the one thing that stands in the way", async () => {
  const PARTS = ["checks", "off", "home", "else"];
  const cases = [
    ["looking", [], "Looking for your main computer…"],
    ["away", ["checks"], "Can't reach your main computer"],
    ["off", ["off"], "Can't reach your main computer"],
    ["home", ["home"], "Can't reach your main computer"],
    ["else", ["else"], "Can't reach your main computer"]
  ];
  for (const [state, shown, title] of cases) {
    const p = page("unreachable", { main_computer: () => ({ state, address: "main-pc:8787", network: "either", looks: 1 }) });
    await settled();
    assert.deepEqual(PARTS.filter(id => !p.all[id].hidden), shown, state);
    assert.equal(p.all.title.textContent, title, state);
    assert.equal(p.all.address.textContent, "main-pc:8787");
  }
  const html = fs.readFileSync(path.join(UI, "unreachable.html"), "utf8");
  assert.match(html, /<p id="off" hidden>Tailscale isn't connected on this computer/);
});

test("the network line fits the address: a name may stand for Tailscale or for the home network", async () => {
  const line = async network => {
    const p = page("unreachable", { main_computer: () => ({ state: "away", address: "x:8787", network, looks: 1 }) });
    await settled();
    return p.all.network.textContent;
  };
  assert.equal(await line("tailscale"), "has Tailscale connected, and so does this one");
  assert.equal(await line("home"), "is on the same network as this one");
  const either = await line("either");
  assert.match(either, /Tailscale/);
  assert.match(either, /home network/);
});

test("the problem page offers this computer's own list only when the shell says so, and says when that did not work", async () => {
  for (const own of [undefined, false, "yes"]) assert.equal(page("problem", {}, { __JH_PROBLEM__: { message: "x", lines: [], own } }).all.own.hidden, true);
  const p = page("problem", { use_this_computer: () => Promise.reject("Nothing was changed.") }, { __JH_PROBLEM__: { message: "x", lines: [], own: true } });
  assert.equal(p.all.own.hidden, false);
  p.all.own.fire("click");
  await settled();
  assert.deepEqual(p.called, ["use_this_computer"]);
  assert.match(p.all.status.textContent, /Nothing was changed\.$/);
});
