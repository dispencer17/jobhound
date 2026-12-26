// The problem page. The shell puts what went wrong in window.__JH_PROBLEM__
// ({ message, lines, own }) before this page loads; it is shown as text only.
// `own`: the shell's settings cannot be read, so this computer's own list is
// offered too.
// The buttons are the only shell commands this page (and only the shell's own
// pages) may call: retry, use_this_computer, open_log_folder, quit.
"use strict";

(function () {
  const problem = window.__JH_PROBLEM__ || {};
  const $ = id => document.getElementById(id);
  if (typeof problem.message === "string" && problem.message) $("message").textContent = problem.message;
  if (Array.isArray(problem.lines) && problem.lines.length) {
    $("lines").textContent = problem.lines.map(String).join("\n");
    $("lines").scrollTop = $("lines").scrollHeight;
  } else {
    $("lines").textContent = "(the server wrote nothing)";
  }

  $("own").hidden = problem.own !== true;

  const call = async (command, busy) => {
    const ipc = window.__TAURI_INTERNALS__;
    if (!ipc || typeof ipc.invoke !== "function") {
      $("status").textContent = "This page cannot reach the app. Quit Job Hound from the tray icon instead.";
      return;
    }
    if (busy) $("status").textContent = busy;
    try {
      await ipc.invoke(command);
    } catch (e) {
      $("status").textContent = `That did not work: ${e && e.message ? e.message : e}`;
    }
  };

  $("retry").addEventListener("click", () => {
    $("retry").disabled = true;
    call("retry", "Trying again…");
  });
  $("own").addEventListener("click", () => call("use_this_computer"));
  $("logs").addEventListener("click", () => call("open_log_folder"));
  $("quit").addEventListener("click", () => call("quit", "Quitting…"));
})();
