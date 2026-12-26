// The page shown while the user's main computer cannot be reached. The shell
// asks that computer again every few seconds and puts the app's window in
// this page's place once it answers; this page only shows how it stands,
// which it asks the shell for once a second.
// It may call four commands: main_computer, retry, change_address,
// use_this_computer.
"use strict";

(function () {
  const $ = id => document.getElementById(id);
  // What stands in the way, each with a part of the page of its own.
  const PARTS = { away: "checks", off: "off", home: "home", else: "else" };
  const NETWORK = {
    tailscale: "has Tailscale connected, and so does this one",
    home: "is on the same network as this one",
    either: "has Tailscale connected, and so does this one, or is on the same home network as this one"
  };
  const STILL = { away: "Still no answer.", off: "Tailscale still isn't connected here.", home: "Still on a home network.", else: "Still something else." };
  // How many looks had ended when Try again was pressed; null when no press
  // waits for an answer.
  let pressed = null;
  let looks = 0;

  const invoke = command => {
    const ipc = window.__TAURI_INTERNALS__;
    if (!ipc || typeof ipc.invoke !== "function") return Promise.reject("This page cannot reach the app. Quit Job Hound from the tray icon and start it again.");
    return ipc.invoke(command);
  };
  const say = text => { if ($("status").textContent !== text) $("status").textContent = text; };
  const call = command => invoke(command).catch(e => say(`That did not work: ${e && e.message ? e.message : e}`));

  function show(now) {
    const looking = now.state === "looking";
    $("title").textContent = looking ? "Looking for your main computer…" : "Can't reach your main computer";
    if (typeof now.address === "string" && now.address) $("address").textContent = now.address;
    for (const [state, part] of Object.entries(PARTS)) $(part).hidden = now.state !== state;
    $("again").hidden = looking || now.state === "off";
    $("network").textContent = NETWORK[now.network] || NETWORK.either;
    looks = Number(now.looks) || 0;
    if (pressed !== null && looks > pressed) {
      pressed = null;
      $("retry").disabled = false;
      say(STILL[now.state] || "");
    }
  }

  async function ask() {
    try { show(await invoke("main_computer")); }
    catch { /* the page's own words stay */ }
    setTimeout(ask, 1000);
  }

  $("retry").addEventListener("click", () => {
    pressed = looks;
    $("retry").disabled = true;
    say("Asking again…");
    call("retry");
  });
  $("change").addEventListener("click", () => call("change_address"));
  $("own").addEventListener("click", () => call("use_this_computer"));
  ask();
})();
