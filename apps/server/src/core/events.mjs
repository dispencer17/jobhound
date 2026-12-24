// The live feed: one hub that pushes changes to every open app window and
// paired phone over Server-Sent Events (GET /api/events).
//
// This replaces Supabase realtime. There is deliberately NO replay buffer:
// the feed says "this row changed", and the truth is always the data API.
// A client that connects — for the first time or after a drop — is sent
// `hello` and re-pulls jobs and settings, so a missed event can never leave
// it permanently out of date.
//
// The hub must never be the reason a write fails or stalls. publish() is
// called from inside the store's and the task engine's change events, so a
// phone that walked out of Wi-Fi range (a dead socket, or one that buffers
// forever) is dropped rather than allowed to throw or pile up memory.

const HEADERS = {
  "Content-Type": "text/event-stream",
  // A cached or "optimised" event stream is a frozen one.
  "Cache-Control": "no-cache",
  // nginx-style proxies (and `tailscale serve` setups behind one) buffer
  // responses by default, which would hold every event back until the buffer
  // fills. This header switches that off for this response.
  "X-Accel-Buffering": "no"
};

// Field values are one line each: a newline inside an id or event name would
// let a value start a new field (or a new event). NUL is dropped because the
// SSE spec makes clients ignore an id that contains one.
const oneLine = v => String(v).replace(/[\r\n\0]+/g, "");

/**
 * Build one SSE frame. `data` is text; each of its lines becomes its own
 * `data:` line, which is how SSE carries a multi-line value (the client joins
 * them back with "\n"). A blank line ends the frame.
 */
export function sseFrame({ id, event, data = "" } = {}) {
  let out = "";
  if (id !== undefined && id !== null && id !== "") out += `id: ${oneLine(id)}\n`;
  if (event) out += `event: ${oneLine(event)}\n`;
  for (const line of String(data).split(/\r\n|\r|\n/)) out += `data: ${line}\n`;
  return `${out}\n`;
}

/**
 * @param {object} [opts]
 * @param {number} [opts.heartbeatMs=25000]
 * @param {number} [opts.maxBufferedBytes=1048576]  backlog at which a subscriber is cut off
 * @param {Function} [opts.setInterval]  @param {Function} [opts.clearInterval]  for tests
 * @param {(line: string) => void} [opts.log]  where an event that could not be sent is reported
 */
export function createEvents({
  heartbeatMs = 25000,
  maxBufferedBytes = 1024 * 1024,
  setInterval: startTimer = setInterval,
  clearInterval: stopTimer = clearInterval,
  log = line => console.error(line)
} = {}) {
  const subs = new Set();
  const listeners = new Set();   // in-process listeners (listen()), not connections
  let seq = 0;          // id of the last published event; ids only ever go up
  let timer = null;

  function remove(sub) {
    if (!subs.delete(sub)) return false;
    sub.res.off?.("close", sub.off);
    sub.res.off?.("error", sub.off);
    if (subs.size === 0 && timer) {
      stopTimer(timer);
      timer = null;
    }
    return true;
  }

  // Cut a subscriber off. Its connection is destroyed (not left half-open) so
  // the client notices, reconnects, gets `hello` and re-pulls.
  function drop(sub) {
    remove(sub);
    try {
      // We just took our error listener off; a late socket error with no
      // listener at all would crash the process.
      sub.res.on?.("error", () => {});
      if (typeof sub.res.destroy === "function") sub.res.destroy();
      else sub.res.end?.();
    } catch { /* it is gone either way */ }
  }

  function send(sub, frame) {
    const { res } = sub;
    try {
      if (res.destroyed || res.writableEnded) return drop(sub);
      // write() never blocks: when the socket is full Node queues the bytes in
      // memory. For a stalled client that queue would grow with every event
      // for as long as the server runs, so past the limit it is cut off.
      if (res.writableLength > maxBufferedBytes) return drop(sub);
      res.write(frame);
    } catch {
      drop(sub);
    }
  }

  function startHeartbeat() {
    if (timer || !(heartbeatMs > 0)) return;
    // A comment line (starts with ":") that clients ignore. It keeps proxies
    // and phone networks from closing a quiet connection, and it is how a
    // dead socket gets noticed when nothing else is being published.
    timer = startTimer(() => {
      for (const sub of [...subs]) send(sub, ": ping\n\n");
    }, heartbeatMs);
    // unref: a heartbeat alone must never keep the process (or a test run) alive.
    timer?.unref?.();
  }

  /**
   * Attach an HTTP response to the feed. Sends the SSE headers (unless the
   * route already sent its own) and a `hello` event to this subscriber only.
   * @param {import("node:http").ServerResponse} res
   * @param {{lastEventId?: string, view?: (type: string, data: *) => *}} [opts]
   *   lastEventId: the request's Last-Event-ID header, if any.
   *   view: what this subscriber may see of each event (a paired phone is not
   *   shown where programs are installed on the computer). It returns the data
   *   to send, or undefined to leave the event out. It must not change `data`,
   *   which every other subscriber shares.
   * @returns {() => void} unsubscribe — stops the events; ending the response is the caller's choice
   */
  function subscribe(res, { lastEventId, view } = {}) {
    if (!res || res.destroyed || res.writableEnded) return () => {};
    if (!res.headersSent) res.writeHead(200, HEADERS);

    const sub = { res, off: null, view: typeof view === "function" ? view : null };
    sub.off = () => { remove(sub); };
    res.on("close", sub.off);       // the client went away
    res.on("error", sub.off);       // the socket broke
    subs.add(sub);
    startHeartbeat();

    // Events are not replayed, so there is nothing to resume from: whatever
    // the client last saw, it is told to pull the current state. `reconnect`
    // lets the app tell a first load from a recovery.
    const given = lastEventId === undefined || lastEventId === null || lastEventId === "" ? null : oneLine(lastEventId).slice(0, 64);
    send(sub, sseFrame({ id: seq, event: "hello", data: JSON.stringify({ reconnect: given !== null, lastEventId: given, latest: seq }) }));
    return sub.off;
  }

  /**
   * Send an event to everyone. → the event's id.
   * @param {string} type  hello | job | setting | task | providers
   * @param {*} data       anything JSON can carry
   */
  function publish(type, data) {
    const id = ++seq;
    let json;
    // Data with a loop in it, or a BigInt, cannot be written as JSON. That is
    // a bug in whoever built it, but publish() runs inside the store's and the
    // engine's change events: throwing here would fail a write that has
    // already been saved, or a task that is doing fine. The event is skipped
    // and reported; clients still catch up on their next pull.
    try { json = JSON.stringify(data) ?? "null"; }
    catch (err) {
      try { log(`events: a "${oneLine(type)}" event was not sent — its data cannot be written as JSON (${err?.message?.split("\n")[0] || err})`); }
      catch { /* a broken logger must not throw into a write either */ }
      return id;
    }
    const frame = sseFrame({ id, event: type, data: json });
    // A copy, because send() removes dead subscribers as it goes.
    for (const sub of [...subs]) {
      if (!sub.view) { send(sub, frame); continue; }
      const own = viewFrame(sub, id, type, data);
      if (own !== null) send(sub, own === data ? frame : own);
    }
    // The same rule for the server's own listeners: one that throws is a line
    // in the log, and neither the write that published nor the others notice.
    for (const fn of [...listeners]) {
      try { fn(type, data); }
      catch (err) {
        try { log(`events: a listener of "${oneLine(type)}" events failed (${err?.message?.split("\n")[0] || err})`); }
        catch { /* a broken logger must not throw into a write either */ }
      }
    }
    return id;
  }

  /**
   * Hear every event published from now on, inside the server (the scheduler
   * looks again when the providers change). `fn(type, data)` is called after
   * the connections were sent the event; `data` is shared and must not be
   * changed. → a function that stops it, safe to call twice.
   */
  function listen(fn) {
    if (typeof fn !== "function") throw new TypeError("listen() needs a function.");
    const entry = (type, data) => fn(type, data);    // its own entry, so the same fn twice is two listeners
    listeners.add(entry);
    return () => { listeners.delete(entry); };
  }

  // The frame one subscriber's view makes of an event: `data` itself when the
  // view hands it back unchanged (the shared frame is sent), another frame
  // when it changed it, or null to send nothing. A view that fails sends
  // nothing for that event — shown less, never more — and the feed goes on.
  function viewFrame(sub, id, type, data) {
    let shown;
    try {
      shown = sub.view(type, data);
      if (shown === undefined) return null;
      if (shown === data) return data;
      return sseFrame({ id, event: type, data: JSON.stringify(shown) ?? "null" });
    } catch (err) {
      try { log(`events: a "${oneLine(type)}" event was not sent to one subscriber — its view failed (${err?.message?.split("\n")[0] || err})`); }
      catch { /* a broken logger must not throw into a write either */ }
      return null;
    }
  }

  /** End every subscriber's response and stop the heartbeat (server shutdown — open streams would hold server.close() forever). */
  function close() {
    for (const sub of [...subs]) {
      remove(sub);
      try {
        // Same reason as in drop(): remove() took our error listener off, and
        // the connection lives on for a moment after end(). A socket error in
        // that moment, with no listener at all, would crash a server that is
        // only trying to shut down.
        sub.res.on?.("error", () => {});
        sub.res.end();
      } catch { /* already gone */ }
    }
  }

  return { publish, subscribe, listen, count: () => subs.size, close };
}
