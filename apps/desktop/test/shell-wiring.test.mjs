// The shell's plugins, read from its sources. A Tauri plugin may put a script
// into every page, the app's own included, and the app's page may call no
// plugin (capabilities/shell-pages.json names only the shell's own windows).
// A plugin whose script replaces something the page uses breaks it in the
// desktop window only, which no browser test sees; scripts/verify.mjs sees it
// in the built program, and these lines keep it from coming back unnoticed.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src-tauri");
const read = rel => fs.readFileSync(path.join(SRC, ...rel.split("/")), "utf8");
// Code only: comments may name what is not used, and why.
const code = text => text.split("\n").map(l => l.replace(/\/\/.*$/, "").replace(/#.*$/, "")).join("\n");

test("the dialog plugin is not used: its script replaces the page's alert() and confirm()", () => {
  assert.doesNotMatch(code(read("Cargo.toml")), /tauri-plugin-dialog/);
  for (const file of fs.readdirSync(path.join(SRC, "src")).filter(f => f.endsWith(".rs"))) {
    assert.doesNotMatch(code(read(`src/${file}`)), /tauri_plugin_dialog/, `src/${file} uses tauri_plugin_dialog`);
  }
});

test("the opener plugin is registered without its link script (target=_blank links reach the shell)", () => {
  const main = code(read("src/main.rs"));
  assert.doesNotMatch(main, /tauri_plugin_opener::init\(\)/);
  assert.match(main, /tauri_plugin_opener::Builder::new\(\)\s*\.open_js_links_on_click\(false\)/);
});

test("Start when I sign in on Windows is the shell's own per-user entry: the autostart plugin is no Windows dependency", () => {
  // The plugin writes HKLM\...\Run when the program runs as administrator.
  const sections = code(read("Cargo.toml")).split(/^\[/m);
  const withPlugin = sections.filter(s => /tauri-plugin-autostart/.test(s));
  assert.ok(withPlugin.length > 0, "the plugin is still used on macOS and Linux");
  for (const s of withPlugin) assert.match(s, /^target\.'cfg\(not\(windows\)\)'\.dependencies\]/, `tauri-plugin-autostart is in [${s.split("\n")[0]}`);
  const autostart = code(read("src/autostart.rs"));
  assert.match(autostart, /CURRENT_USER/);
  assert.doesNotMatch(autostart, /LOCAL_MACHINE|HKLM/);
});

test("no capability names the main window or a remote address", () => {
  const dir = path.join(SRC, "capabilities");
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith(".json"))) {
    const cap = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    assert.equal(cap.remote, undefined, `${file} has a remote URL`);
    for (const label of cap.windows || []) assert.match(label, /^shell-/, `${file} names the window "${label}"`);
    assert.equal((cap.webviews || []).length, 0, `${file} names web views`);
  }
});

test("updates are driven from the shell's Rust only: no capability lets a page call the updater or the process plugin", () => {
  // The update is checked, downloaded and installed by src/updater.rs; a page
  // that could call the updater could install whatever it was handed.
  const dir = path.join(SRC, "capabilities");
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith(".json"))) {
    const cap = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    for (const p of cap.permissions || []) {
      const id = typeof p === "string" ? p : p.identifier;
      assert.doesNotMatch(String(id), /updater|process/, `${file} grants ${id}`);
    }
  }
  const conf = JSON.parse(read("tauri.conf.json"));
  assert.deepEqual(conf.app.security.capabilities, ["shell-pages"]);
  assert.equal(conf.plugins?.updater, undefined, "the update address and key come from scripts/build.mjs, never from tauri.conf.json");
  assert.doesNotMatch(code(read("Cargo.toml")), /tauri-plugin-process/);
});

test("the shell's code never names the update test build's product: that name is the test build's mark", () => {
  // scripts/build.mjs refuses a real build whose program holds the test
  // product name, which only a test build's config puts in.
  for (const file of fs.readdirSync(path.join(SRC, "src")).filter(f => f.endsWith(".rs"))) {
    assert.doesNotMatch(read(`src/${file}`), /Job Hound Update Test/, `src/${file} names the test product`);
  }
  assert.doesNotMatch(read("tauri.conf.json"), /Update Test|updatetest/);
});

// The shell's Rust, its tests left out (each file's `#[cfg(test)] mod tests`
// is its last part) and its `//` comments removed, strings kept.
const rust = rel => {
  const text = read(rel);
  const at = text.search(/^#\[cfg\(test\)\]\s*\nmod tests\b/m);
  return stripComments(at < 0 ? text : text.slice(0, at));
};
function stripComments(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (c === "\"") {
      let j = i + 1;
      while (j < text.length && text[j] !== "\"") j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c === "'") {
      // A char literal ('"', '\'', '\u{2026}'); anything else is a lifetime.
      const end = text[i + 1] === "\\" ? text.indexOf("'", i + 3) : text[i + 2] === "'" ? i + 2 : -1;
      if (end > 0) {
        out += text.slice(i, end + 1);
        i = end;
        continue;
      }
    }
    out += c;
  }
  return out;
}
const sources = () => fs.readdirSync(path.join(SRC, "src")).filter(f => f.endsWith(".rs")).map(f => ({ file: f, text: rust(`src/${f}`) }));
// The argument list of each call of `name(` in `text`, brackets balanced. A
// name without a dot is a function, not a method of the same name.
function calls(text, name) {
  const found = [];
  const lead = name.startsWith(".") ? "" : "(?<![\\w.])";
  const re = new RegExp(`${lead}${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\(`, "g");
  for (let m; (m = re.exec(text)); ) {
    let depth = 1;
    let j = m.index + m[0].length;
    for (; j < text.length && depth > 0; j++) {
      if (text[j] === "\"") {
        j++;
        while (j < text.length && text[j] !== "\"") j += text[j] === "\\" ? 2 : 1;
      } else if (text[j] === "(") depth++;
      else if (text[j] === ")") depth--;
    }
    found.push(text.slice(m.index + m[0].length, j - 1));
  }
  return found;
}

test("the tray offers Open in browser right under Open Job Hound, on Windows only, through a one-time link", () => {
  const tray = rust("src/tray.rs");
  const open = tray.indexOf(`"open", "Open Job Hound"`);
  const item = tray.indexOf(`"open-browser", "Open in browser"`);
  assert.ok(open > 0 && item > open, "the item is made after Open Job Hound");
  assert.match(tray.slice(open, item), /#\[cfg\(windows\)\]\s*let browser = MenuItem::with_id\(app, $/, "the item is made on Windows only");
  assert.match(tray, /vec!\[&open\];\s*#\[cfg\(windows\)\]\s*items\.push\(&browser\);\s*(\/\/[^\n]*\s*)*let restart_at = items\.len\(\);\s*items\.push\(&autostart\);/,
    "it is the menu's second item, and an update's restart item goes under it");
  assert.match(tray, /#\[cfg\(windows\)\]\s*"open-browser" => windows::browser_requested\(app\),/);
  const windows = rust("src/windows.rs");
  const requested = windows.slice(windows.indexOf("pub fn browser_requested"));
  assert.match(windows, /#\[cfg\(windows\)\]\s*pub fn browser_requested\(/);
  assert.match(requested.slice(0, requested.indexOf("\n}\n")), /Phase::Running \{ port, \.\. \} => browser_let_in\(app, port, None, nav::server_url\(port\)\),\s*_ => show_requested\(app\),/,
    "while running a one-time link; otherwise what Open does");
  const letIn = windows.slice(windows.indexOf("fn browser_let_in"));
  const body = letIn.slice(0, letIn.indexOf("\n}\n"));
  assert.match(body, /if !browser_allowed\(app\) \{\s*return;/, "counted against the browser's limit, before any link is made");
  assert.match(body, /shell\.open_address\(port, to\.as_deref\(\)\)/);
});

test("nothing in the shell puts anything on the clipboard", () => {
  assert.doesNotMatch(code(read("Cargo.toml")), /clipboard/i);
  for (const { file, text } of sources()) assert.doesNotMatch(text, /clipboard/i, `src/${file} uses the clipboard`);
});

test("the window always reaches the server through a fresh one-time link", () => {
  const windows = rust("src/windows.rs");
  assert.doesNotMatch(windows, /\.reload\(\)/, "a reload would not go through a ticket");
  // One place sends the window anywhere, and what it sends comes from a ticket.
  assert.equal(calls(windows, ".navigate").length, 1, "only send() navigates");
  assert.match(windows, /fn send\(shell: &Shell, w: &WebviewWindow, url: Url\) \{\s*if w\.navigate\(url\)\.is_err\(\)/);
  for (const sent of calls(windows, "send")) {
    if (sent.startsWith("shell: &Shell")) continue;
    assert.match(sent, /^&shell, &w, (entry\(&shell, port, (None|place\.as_deref\(\))\)|url)$/, `send(${sent})`);
  }
  assert.match(windows, /let first_url = entry\(&shell, port, None\);[\s\S]*WebviewUrl::External\(first_url\)/, "the window is made on a ticket address");
  assert.match(windows, /fn entry\([^)]*\) -> Url \{\s*match shell\.open_address\(port, to\)/);
  // The bare /open in the window: a ticket, limited by a limit of its own.
  assert.match(windows, /Nav::Ticket => \{\s*let_in_again\(/);
  assert.match(windows, /fn let_in_again[\s\S]*?shell\.ticket_limit\.lock\(\)[\s\S]*?shell\.open_address\(port, None\)/);
  assert.match(rust("src/main.rs"), /ticket_limit: Mutex::new\(nav::Limit::new\(\)\)/);
  // A new window on the server's own address: the default browser, through a ticket.
  assert.match(windows, /NewWindow::Ticket => \{[\s\S]*?browser_let_in\(&new_app, port, nav::place_of\(&url, &server\), url\.clone\(\)\);/);
});

test("Open Job Hound renews a window pass that is nearly used up, through a fresh one-time link back to the same page", () => {
  const windows = rust("src/windows.rs");
  const open = /pub fn open_main[\s\S]*?\n\}/.exec(windows)[0];
  assert.match(open, /else if shell\.let_in_due\(\) \{[\s\S]*?let place = w\.url\(\)\.ok\(\)\.and_then\(\|u\| nav::place_of\(&u, &server\)\);[\s\S]*?send\(&shell, &w, entry\(&shell, port, place\.as_deref\(\)\)\);/);
  // Every one-time link the window is sent through is noted, so the age is known.
  assert.match(windows, /fn entry\([^)]*\) -> Url \{\s*match shell\.open_address\(port, to\) \{\s*Ok\(url\) => \{\s*shell\.note_let_in\(\);/);
  assert.match(windows, /fn let_in_again[\s\S]*?Ok\(url\) => \{\s*shell\.note_let_in\(\);/);
  assert.match(rust("src/main.rs"), /let_in_at: Mutex::new\(None\)/);
  assert.match(rust("src/shell.rs"), /pub fn let_in_due\(&self\) -> bool \{[\s\S]*?nav::pass_due_for_renewal\(/);
});

test("the program header is made in one place and sent only to the server the shell started", () => {
  const where = name => sources().filter(s => calls(s.text, name).length > 0).map(s => s.file);
  assert.deepEqual(where(".local_header"), ["supervisor.rs"], "made only for ask_tasks");
  assert.deepEqual(where("probe_counting"), ["health.rs", "supervisor.rs"]);
  assert.deepEqual(where("ask_tasks").sort(), ["supervisor.rs", "updater.rs"]);
  const sup = rust("src/supervisor.rs");
  const askTasks = sup.slice(sup.indexOf("pub fn ask_tasks"));
  assert.match(askTasks.slice(0, askTasks.indexOf("\n}\n")), /shell\.local_header\(port\)[\s\S]*health::probe_counting\(port, /);
  // The quit question and the update's ask the server this app started, on its own port.
  for (const [file, text] of [["supervisor.rs", sup], ["updater.rs", rust("src/updater.rs")]]) {
    assert.match(text, /let owned_port = shell\.server\.lock\(\)[^\n]*\n\s*if let Some\(port\) = owned_port \{\s*let asked = match ask::before_quit\(&(supervisor::)?ask_tasks\(&shell, port\)\)/, file);
    assert.match(text, /Before::Unknown => \{/, `${file} asks when the counts are unknown`);
  }
  for (const { file, text } of sources()) {
    if (file !== "health.rs") assert.doesNotMatch(text, /X-Job-Hound-Local/, `src/${file} names the header`);
  }
});

test("no log line holds a one-time link, the header or an error that may hold them", () => {
  // What a log line is made of: the names a format text captures
  // ("{url}") and the arguments after it. The words of the text are fixed.
  const secretish = /\b\w*(url|address|ticket|header|link)\w*\b(?!\.scheme\(\))/i;
  const madeOf = args => args.replace(/"(?:[^"\\]|\\.)*"/g, s => [...s.matchAll(/\{(\w+)[^}]*\}/g)].map(m => ` ${m[1]} `).join(""));
  assert.match(madeOf(`&format!("at {url} and {}", e)`), secretish, "the check sees a captured name");
  assert.match(madeOf(`&format!("at {}", url.as_str())`), secretish, "and an argument");
  assert.doesNotMatch(madeOf(`&format!("a link to the {}: address", url.scheme())`), secretish, "a scheme is fine");
  let seen = 0;
  for (const { file, text } of sources()) {
    for (const name of [".log", ".line"]) {
      for (const args of calls(text, name)) {
        seen++;
        assert.doesNotMatch(madeOf(args), secretish, `src/${file}: ${name}(${args.slice(0, 160)})`);
      }
    }
  }
  assert.ok(seen > 50, `only ${seen} log calls were found`);
  const windows = rust("src/windows.rs");
  assert.match(windows, /\.log\("the default browser could not be opened"\)/, "the opener's error is not logged: off Windows it holds the address");
  assert.doesNotMatch(windows, /could not be opened: \{/);
  assert.match(windows, /b\.build\(\)\.map_err\(\|_\| "the window could not be made"\.to_string\(\)\)/, "the main window's builder error is not logged");
  assert.match(rust("src/logfile.rs"), /without_links\(text\.trim_end_matches/, "and every line goes through the backstop");
});
