// The connect page: opens the Job Hound of the user's main computer. The
// shell puts what it knows in window.__JH_CONNECT__ ({ address, message,
// stuck }) before this page loads; it is shown as text only. `stuck`: this
// computer is to open another one's Job Hound, but the address saved is no
// good, so there is no app to go back to.
// It may call three commands: connect, cancel_connect, use_this_computer.
// The shell does every check; a refusal comes back as a sentence, and
// { state: "warn", text } asks for a second press. Cancel works meanwhile
// too, until the shell begins to change over.
"use strict";

(function () {
  const given = window.__JH_CONNECT__ || {};
  const $ = id => document.getElementById(id);
  const address = $("address");
  const code = $("code");
  const status = $("status");
  let busy = false;
  // The address the user was warned about; the next press goes on with it.
  let warned = null;

  const say = (text, kind = "") => {
    status.textContent = text;
    status.className = kind;
  };
  const invoke = (command, args) => {
    const ipc = window.__TAURI_INTERNALS__;
    if (!ipc || typeof ipc.invoke !== "function") return Promise.reject("This page cannot reach the app. Quit Job Hound from the tray icon and start it again.");
    return ipc.invoke(command, args);
  };
  const words = e => String(e && e.message ? e.message : e);

  function setBusy(on) {
    busy = on;
    $("form").setAttribute("aria-busy", String(on));
    for (const el of [address, code]) el.readOnly = on;
    for (const id of ["connect", "own"]) $(id).disabled = on;
    $("connect").textContent = on ? "Connecting…" : warned === null ? "Connect" : "Connect anyway";
  }

  async function connect() {
    if (busy) return;
    const typed = address.value;
    const anyway = warned !== null && warned === typed;
    setBusy(true);
    say("Asking your main computer…");
    let answer = null;
    try {
      answer = await invoke("connect", { address: typed, code: code.value, anyway });
    } catch (e) {
      warned = null;
      setBusy(false);
      say(words(e), "bad");
      address.focus();
      return;
    }
    if (answer && answer.state === "warn") {
      warned = typed;
      setBusy(false);
      say(String(answer.text || ""), "warn");
      $("connect").focus();
      return;
    }
    // Done: the app's window comes and this one closes.
    say("Connected. Opening Job Hound…");
  }

  async function leave(command) {
    try { await invoke(command); }
    catch (e) { say(words(e), "bad"); }
  }

  $("form").addEventListener("submit", e => {
    e.preventDefault();
    connect();
  });
  address.addEventListener("input", () => {
    if (warned === null) return;
    // Another address: another question.
    warned = null;
    say("");
    $("connect").textContent = "Connect";
  });
  $("cancel").addEventListener("click", () => leave("cancel_connect"));
  $("own").addEventListener("click", () => leave("use_this_computer"));
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && given.stuck !== true) leave("cancel_connect");
  });

  if (typeof given.address === "string") address.value = given.address;
  if (typeof given.message === "string" && given.message) say(given.message, "bad");
  if (given.stuck === true) {
    $("cancel").hidden = true;
    $("own").hidden = false;
  }
  address.focus();
  address.select();
})();
