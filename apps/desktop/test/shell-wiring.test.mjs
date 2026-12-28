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

test("the app's page is told of an update as data only, and can answer only through the two addresses", () => {
  const updater = rust("src/updater.rs");
  assert.equal(updater.split("eval_with_callback(").length - 1, 1, "one place speaks to the page");
  assert.match(updater, /let call = update::page_call\([^;]*;\s*w\.eval_with_callback\(call, /, "through page_call, which puts everything through JSON");
  const page = read("../../web/js/appupdate.js");
  for (const name of ["UPDATE_RESTART_PATH", "UPDATE_CHECK_PATH"]) {
    const at = new RegExp(`pub const ${name}: &str = "([^"]+)"`).exec(rust("src/nav.rs"))[1];
    assert.ok(page.includes(`"${at}"`), `the page goes to ${at}`);
  }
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
  // The menu is what order() says (its own tests cover every mode), and Open
  // in browser is in it only where this system has it and this computer's own
  // server is the one shown.
  const order = tray.slice(tray.indexOf("pub fn order("), tray.indexOf("pub enum Change"));
  assert.match(order, /\(Open, true\),\s*\(Browser, s\.browser && !s\.connected\),\s*\(Restart, /, "the menu's second item, and an update's restart item goes under it");
  assert.match(tray, /Shows \{ browser: cfg!\(windows\), connected: app\.state::<Shell>\(\)\.connected\(\)/, "on Windows only");
  assert.match(tray, /let browser = MenuItem::with_id\(app, "open-browser", "Open in browser"/);
  assert.match(tray, /\(Entry::Browser, Box::new\(browser\)\)/);
  assert.match(tray, /let entries = order\(shows\(handle, false\)\);\s*for entry in &entries \{/, "made from order()");
  assert.match(tray, /let want = order\(shows\(app, has\.restart\)\);\s*for change in changes\(&has\.entries, &want\)/, "and kept to it");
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
  assert.deepEqual(where("ask_tasks").sort(), ["supervisor.rs", "switch.rs", "updater.rs"]);
  const sup = rust("src/supervisor.rs");
  const askTasks = sup.slice(sup.indexOf("pub fn ask_tasks"));
  assert.match(askTasks.slice(0, askTasks.indexOf("\n}\n")), /shell\.local_header\(port\)[\s\S]*health::probe_counting\(port, /);
  // The quit question, the update's and the one before another computer's Job
  // Hound is opened ask the server this app started, on its own port.
  for (const [file, text] of [["supervisor.rs", sup], ["switch.rs", rust("src/switch.rs")], ["updater.rs", rust("src/updater.rs")]]) {
    assert.match(text, /let owned_port = shell\.server\.lock\(\)[^\n]*\n\s*if let Some\(port\) = owned_port \{\s*let asked = match ask::before_quit\(&(supervisor::)?ask_tasks\(&shell, port\)\)/, file);
    assert.match(text, /Before::Unknown => \{/, `${file} asks when the counts are unknown`);
  }
  for (const { file, text } of sources()) {
    if (file !== "health.rs") assert.doesNotMatch(text, /X-Job-Hound-Local/, `src/${file} names the header`);
  }
});

test("no log line holds a one-time link, a pairing code, the header or an error that may hold them", () => {
  // What a log line is made of: the names a format text captures
  // ("{url}") and the arguments after it. The words of the text are fixed.
  const secretish = /\b\w*(url|address|ticket|header|link|code|typed)\w*\b(?!\.scheme\(\))/i;
  const madeOf = args => args.replace(/"(?:[^"\\]|\\.)*"/g, s => [...s.matchAll(/\{(\w+)[^}]*\}/g)].map(m => ` ${m[1]} `).join(""));
  assert.match(madeOf(`&format!("at {url} and {}", e)`), secretish, "the check sees a captured name");
  assert.match(madeOf(`&format!("at {}", url.as_str())`), secretish, "and an argument");
  assert.doesNotMatch(madeOf(`&format!("a link to the {}: address", url.scheme())`), secretish, "a scheme is fine");
  // Another computer's address may be named, always as `computer` or
  // `there.with_port()`: host and port, never a page of it.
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

// ---- a computer that opens another one's Job Hound

const PAGES = ["starting", "problem", "connect", "unreachable"];
const ui = name => fs.readFileSync(path.join(SRC, "ui", name), "utf8");
// Each command and the shell pages it answers to, as src/commands.rs has it.
function commandPages() {
  const text = rust("src/commands.rs");
  const found = {};
  for (const m of text.matchAll(/#\[tauri::command\]\s*pub (?:async )?fn (\w+)\(([^)]*)\)[^{]*\{\s*([^\n]*)/g)) {
    assert.match(m[2], /webview: Webview/, `${m[1]} knows which page calls it`);
    const checked = /^from_a_shell_page\(&webview, &\[([A-Z_, ]+)\]\)\?;$/.exec(m[3]);
    assert.ok(checked, `${m[1]} checks its page before anything else`);
    found[m[1]] = checked[1].split(",").map(p => p.trim().replace(/_PAGE$/, "").toLowerCase()).sort();
  }
  return found;
}

test("every command is declared, handled and granted to the shell's own windows, and each answers only to its own pages", () => {
  const pages = commandPages();
  const names = Object.keys(pages).sort();
  assert.deepEqual(pages, {
    retry: ["problem", "unreachable"],
    open_log_folder: ["problem"],
    quit: ["problem"],
    connect: ["connect"],
    cancel_connect: ["connect"],
    change_address: ["unreachable"],
    use_this_computer: ["connect", "problem", "unreachable"],
    main_computer: ["unreachable"],
  });
  const declared = [.../commands\(&\[([\s\S]*?)\]\)/.exec(code(read("build.rs")))[1].matchAll(/"(\w+)"/g)].map(m => m[1]);
  assert.deepEqual(declared.sort(), names, "build.rs");
  const handled = [.../generate_handler!\[([\s\S]*?)\]/.exec(rust("src/main.rs"))[1].matchAll(/commands::(\w+)/g)].map(m => m[1]);
  assert.deepEqual(handled.sort(), names, "main.rs");
  const cap = JSON.parse(read("capabilities/shell-pages.json"));
  assert.deepEqual(cap.windows, ["shell-*"]);
  assert.deepEqual([...cap.permissions].sort(), names.map(n => `allow-${n.replaceAll("_", "-")}`).sort(), "the capability grants them and nothing else");
  for (const n of names) assert.match(read(`permissions/autogenerated/${n}.toml`), new RegExp(`commands\\.allow = \\["${n}"\\]`));
  assert.equal(rust("src/commands.rs").split("#[tauri::command]").length - 1, names.length, "no command was missed here");
});

test("the shell's pages call only the commands that answer to them, and load only their own files", () => {
  const pages = commandPages();
  const constants = [...rust("src/windows.rs").matchAll(/pub const \w+_PAGE: &str = "(\w+)\.html";/g)].map(m => m[1]);
  assert.deepEqual(constants.sort(), [...PAGES].sort());
  for (const page of PAGES) {
    const html = ui(`${page}.html`);
    assert.doesNotMatch(html, /https?:|\son\w+=|<style|style="/i, `${page}.html names no address and holds no script or style of its own`);
    const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map(m => m[0]);
    if (page === "starting") { assert.deepEqual(scripts, []); continue; }
    assert.deepEqual(scripts, [`<script src="${page}.js" defer>`]);
    const js = stripComments(ui(`${page}.js`));
    const own = Object.keys(pages).filter(n => pages[n].includes(page)).sort();
    const called = [...new Set([...js.matchAll(/(?:invoke|call|leave)\("(\w+)"/g)].map(m => m[1]))].sort();
    assert.deepEqual(called, own, `${page}.js`);
    assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|document\.write|eval\(|fetch\(/, `${page}.js shows text only`);
  }
});

test("while desktop.json names another computer, no code can start, attach to or read this computer's own server", () => {
  // The server is started in one place, which needs a settings::Local, and a
  // Local is made only by Settings::mode() for a file without `connect`.
  const starts = sources().filter(s => s.text.includes("ServerProcess::start(")).map(s => s.file);
  assert.deepEqual(starts, ["supervisor.rs"]);
  const sup = rust("src/supervisor.rs");
  assert.equal(calls(sup, "ServerProcess::start").length, 1);
  assert.match(calls(sup, "ServerProcess::start")[0], /^local, /);
  assert.match(rust("src/server.rs"), /pub fn start\(_: &Local, /);
  for (const f of ["boot(app: &AppHandle, local: &Local", "fallback(app: &AppHandle, local: &Local", "start_and_wait(app: &AppHandle, local: &Local", "attach_running(app: &AppHandle, _: &Local"]) {
    assert.ok(sup.includes(`fn ${f}`), `${f}…`);
  }
  assert.match(sup, /Step::Boot \{ restart \} => match shell\.mode\(\) \{\s*Mode::Other => Step::Remote\(Go::Look\),\s*Mode::Unknown/);
  const settings = rust("src/settings.rs");
  assert.match(settings, /pub struct Local\(\(\)\);/, "no other file can make one");
  assert.match(settings, /\(None, None\) => Mode::Own\(Local\(\(\)\)\),/);
  assert.equal(settings.split("Local(())").length - 1, 2, "and settings.rs makes one in one place (the other is its definition)");
  for (const { file, text } of sources()) {
    if (file !== "settings.rs") assert.doesNotMatch(text, /Local\(\(\)\)/, `src/${file}`);
  }
  // What the program does instead knows nothing of this computer's server.
  for (const file of ["remote.rs", "connect.rs"]) {
    assert.doesNotMatch(rust(`src/${file}`), /ServerProcess|run_file|runfile|local_header|open_address|dirs\.|attach|\bboot\b|\.data\(\)|localkey/, `src/${file}`);
  }
  // The data folder is given out only without a `connect`.
  assert.match(rust("src/shell.rs"), /pub fn data\(&self\) -> Option<&Path> \{\s*self\.local\(\)\?;/);
});

test("only this computer's own page is told that the program can connect, and another computer's window gets no word and no one-time link", () => {
  const windows = rust("src/windows.rs");
  assert.match(windows, /Site::Own\(_\) => \{\s*let load_app = app\.clone\(\);\s*b\.initialization_script\(DESKTOP_WORD\)\./);
  assert.equal(windows.split("DESKTOP_WORD").length - 1, 2, "named where it is made and there");
  assert.match(/const DESKTOP_WORD: &str = "([\s\S]*?)";/.exec(windows)[1], /window\.top === window && location\.protocol === 'http:' && location\.hostname === '127\.0\.0\.1'/);
  const remote = /pub fn open_remote[\s\S]*?\n\}/.exec(windows)[0];
  assert.match(remote, /build_window\(app, address\.first_page\(code\), Site::Other \{/);
  assert.doesNotMatch(remote, /entry\(|open_address/);
});

test("each time before the window goes to another computer, the way there is checked again", () => {
  const remote = rust("src/remote.rs");
  const open = /\nfn open\([\s\S]*?\n\}/.exec(remote)[0];
  assert.match(open, /^\nfn open\([^)]*\) \{\s*if let Err\(trouble\) = connect::may_open\(there, shell\.own_port\(\), connect::FIND\) \{[\s\S]*?return;\s*\}/, "first of all");
  assert.match(open, /windows::open_remote\(/);
  assert.equal(sources().reduce((n, s) => n + s.text.split("open_remote(").length - 1, 0), 2, "called only there (the other is its definition)");
  // What the page itself loads again (a reload, the app after an update).
  const windows = rust("src/windows.rs");
  assert.match(windows, /Nav::Allow => nav_site\.may_go\(&nav_app\),/);
  assert.match(windows, /fn may_go\([^)]*\) -> bool \{\s*let Site::Other \{ there, n \} = self else \{ return true \};[\s\S]*?connect::may_open\(there, /);
});

test("a cancelled Connect is stopped before desktop.json is written, wherever the change is made", () => {
  const sup = rust("src/supervisor.rs");
  const leave = /fn leave_own\([\s\S]*?\n\}/.exec(sup)[0];
  assert.match(leave, /if !press\.make\(\) \{[\s\S]*?return None;\s*\}\s*if let Err\(e\) = shell\.save_connect\(Some\(/);
  assert.match(rust("src/remote.rs"), /if !press\.make\(\)\) \{[\s\S]*?continue;\s*\}\s*let saved = shell\.save_connect\(/);
  // The page's X stops it as Cancel does.
  assert.match(rust("src/windows.rs"), /WindowEvent::CloseRequested \{ \.\. \} = e \{\s*let shell = [^\n]*\n\s*if page == CONNECT_PAGE \{\s*switch::stop_connecting\(&shell\);/);
});

test("a window is forced to the front in one place, and one that comes by itself does not go through it", () => {
  const windows = rust("src/windows.rs");
  assert.equal(calls(windows, ".set_focus").length, 1);
  assert.match(windows, /fn bring_forward\([^)]*\) \{[^}]*\.set_focus\(\);/);
  assert.match(windows, /if focus \{\s*bring_forward\(&w\);\s*\} else \{\s*show_quietly\(&w\);/);
  const remote = rust("src/remote.rs");
  assert.match(remote, /windows::open_remote\(app, there, turn\.code\.as_ref\(\), !turn\.quiet\)/);
  assert.match(remote, /windows::show_unreachable\(app, !turn\.quiet\)/);
});

test("on quit, before an update and before another computer is opened, what the server started is let go of", () => {
  const sup = rust("src/supervisor.rs");
  assert.match(/pub fn on_exit\([\s\S]*?\n\}/.exec(sup)[0], /p\.stop\(STOP_GRACE\)[\s\S]*server::end_leftovers\(LEFTOVERS, true\)/, "after the server has ended");
  assert.match(/pub fn stop_for_update\([\s\S]*?\n\}/.exec(sup)[0], /stop_own\([\s\S]*server::end_leftovers\(LEFTOVERS, false\)/);
  assert.match(/fn leave_own\([\s\S]*?\n\}/.exec(sup)[0], /stop_own\([\s\S]*server::end_leftovers\(LEFTOVERS, false\)/);
});
