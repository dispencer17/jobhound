// Bidirectional JSON-RPC 2.0 client over newline-delimited JSON (NDJSON) stdio.
// Shared transport for both:
//   - Agent Client Protocol (ACP: `agy acp`, `gemini --acp`, etc.)
//   - OpenAI Codex App Server (`codex app-server`)
//
// The child is always started through spawnCli() (binary.mjs), so an .exe and a
// Windows .cmd shim are both launched correctly, and always stopped through
// killProcessTree(), so nothing the CLI started is left behind.
import { existsSync } from "node:fs";
import { spawnCli, killProcessTree } from "../binary.mjs";

/**
 * The server answered a request with a JSON-RPC error object. `code` and
 * `data` are the server's own (e.g. ACP's -32000 "Authentication required").
 * An error that came with no code has `code` undefined: no default is put in
 * its place, because a driver reads meaning from the code (in ACP, -32000
 * means "not signed in").
 */
export class JsonRpcError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: number, data?: any }} [opts]
   */
  constructor(message, { code, data } = {}) {
    super(message);
    this.name = "JsonRpcError";
    this.code = code;
    this.data = data;
  }
}

// After 'exit', output the child wrote just before dying can still be in the
// pipe. Pending requests are failed when the pipes close, or after this long if
// something the child started is holding them open.
const EXIT_DRAIN_MS = 250;

// A request promise is returned to the caller AND observed here, so a rejection
// nobody is awaiting yet (a cancel that lands while the caller is busy with
// something else) is never an "unhandled rejection", which would end the host.
function observed(promise) {
  promise.catch(() => { /* the caller still gets the rejection from the same promise */ });
  return promise;
}

/**
 * One provider CLI process spoken to as JSON-RPC 2.0 over newline-delimited
 * stdio, in both directions (requests, notifications, and the server's own
 * requests such as permission prompts).
 */
export class JsonRpcStdioClient {
  /**
   * Starts `command` at once. A program that cannot be started does not throw
   * here: the first request rejects with "failed to start ...".
   *
   * @param {{
   *   command: string,
   *   args?: string[],
   *   cwd?: string,
   *   env?: Record<string, string>,
   *   onNotification?: (method: string, params: any) => void,
   *   onRequest?: (method: string, params: any) => Promise<any> | any,
   *   onStderr?: (line: string) => void,
   *   onExit?: (info: { code: number | null, signal: string | null, error: Error | null }) => void
   * }} opts
   */
  constructor(opts) {
    this._opts = opts;
    this._nextId = 1;
    this._pending = new Map();
    this._notificationHandlers = [];
    this._exitHandlers = [];
    this._requestHandler = opts.onRequest || null;
    if (opts.onNotification) this._notificationHandlers.push(opts.onNotification);
    if (opts.onExit) this._exitHandlers.push(opts.onExit);
    this._stderr = [];
    this._closed = false;      // no more requests can be sent
    this._closing = null;      // the promise of a close() in progress
    this._exitInfo = null;     // { code, signal, error } once the process is gone
    this._startError = null;
    this._buf = "";
    this._drainTimer = null;

    /**
     * Resolves (never rejects) with { code, signal, error } when the process
     * has gone, however that happened: it exited, it could not be started, or
     * close() stopped it. A driver waiting on a long turn races against this so
     * a CLI that dies mid-turn fails the turn at once instead of at the timeout.
     * @type {Promise<{ code: number | null, signal: string | null, error: Error | null }>}
     */
    this.exited = new Promise(resolve => { this._resolveExited = resolve; });

    const cwd = opts.cwd || process.cwd();
    try {
      /**
       * The child process (for a .cmd shim on Windows this is cmd.exe; the CLI
       * is its child). null when the arguments could not be passed safely.
       * Stop it with close(), never proc.kill().
       * @type {import("node:child_process").ChildProcess | null}
       */
      this.proc = spawnCli(opts.command, opts.args || [], { cwd, env: opts.env || process.env });
    } catch (err) {
      // spawnCli throws only for arguments that cannot be passed safely.
      this.proc = null;
      this._markGone({ code: null, signal: null, error: new Error(`failed to start ${opts.command}: ${err.message}`) });
      return;
    }

    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", chunk => this._onStdout(chunk));
    this.proc.stdout.on("end", () => this._flushStdout());

    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", chunk => {
      const text = String(chunk);
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        this._stderr.push(trimmed);
        if (this._stderr.length > 80) this._stderr.shift();
        if (this._opts.onStderr) {
          try { this._opts.onStderr(trimmed); } catch { /* isolate handler errors */ }
        }
      }
    });

    // A stream 'error' with no listener is an uncaught exception that ends the
    // host process. It really happens: a write still queued in the pipe (any
    // message over the ~64 KB pipe buffer) when the child exits or is killed
    // surfaces as EPIPE / "write EOF" on stdin.
    this.proc.stdin.on("error", err => {
      this._failAll(new Error(`could not write to ${opts.command} (${err.code || err.message}): the process is not reading its input`));
    });
    this.proc.stdout.on("error", () => { /* the 'exit' handler reports the failure */ });
    this.proc.stderr.on("error", () => { /* same */ });

    this.proc.on("error", err => {
      // Spawn failed (or the process could not be signalled). ENOENT is also
      // what Node reports for a working folder that does not exist, so say which.
      const why = err.code === "ENOENT" && !existsSync(cwd)
        ? `the working folder does not exist: ${cwd}`
        : err.message;
      const error = new Error(`failed to start ${opts.command}: ${why}`);
      if (this.proc.pid === undefined) this._markGone({ code: null, signal: null, error });
      else this._failAll(error);
    });

    this.proc.on("exit", (code, signal) => {
      this._closed = true;
      const info = { code, signal, error: null };
      // Let output already in the pipe be read before failing what is pending.
      const finish = () => this._markGone(info);
      this._drainTimer = setTimeout(finish, EXIT_DRAIN_MS);
      this.proc.once("close", finish);
    });
  }

  /** Subscribe to server notifications. Returns a function that unsubscribes. */
  onNotification(fn) {
    this._notificationHandlers.push(fn);
    return () => {
      const i = this._notificationHandlers.indexOf(fn);
      if (i >= 0) this._notificationHandlers.splice(i, 1);
    };
  }

  /**
   * Be told when the process has gone (see `exited`). Called at once if it
   * already has. Returns a function that unsubscribes.
   * @param {(info: { code: number | null, signal: string | null, error: Error | null }) => void} fn
   */
  onExit(fn) {
    if (this._exitInfo) {
      try { fn(this._exitInfo); } catch { /* isolate handler errors */ }
      return () => {};
    }
    this._exitHandlers.push(fn);
    return () => {
      const i = this._exitHandlers.indexOf(fn);
      if (i >= 0) this._exitHandlers.splice(i, 1);
    };
  }

  /**
   * Answer server-to-client requests (ACP session/request_permission, Codex
   * approvals). The handler's return value is sent as the result; a throw is
   * sent as a JSON-RPC error. Without a handler the client answers -32601.
   * @param {((method: string, params: any) => Promise<any> | any) | null} fn
   */
  setRequestHandler(fn) {
    this._requestHandler = fn;
  }

  /** True once no further request can be sent (closed, exited or never started). */
  get closed() {
    return this._closed;
  }

  /**
   * The last stderr lines (at most 80 are kept), joined with " | ", for error messages.
   * @param {number} [lines=10]
   * @returns {string}
   */
  stderrTail(lines = 10) {
    return this._stderr.slice(-lines).join(" | ");
  }

  // Record that the process is gone, fail whatever is still waiting, tell listeners. Runs once.
  _markGone(info) {
    if (this._exitInfo) return;
    if (this._drainTimer) { clearTimeout(this._drainTimer); this._drainTimer = null; }
    this._closed = true;
    this._exitInfo = info;
    if (info.error) {
      this._startError = info.error;
      this._failAll(info.error);
    } else {
      const tail = this.stderrTail(5);
      const detail = tail ? ` — ${tail}` : "";
      this._failAll(new Error(`process exited (code=${info.code ?? "null"}, signal=${info.signal ?? "none"})${detail}`));
    }
    this._resolveExited(info);
    for (const fn of this._exitHandlers.splice(0)) {
      try { fn(info); } catch { /* isolate handler errors */ }
    }
  }

  _send(obj) {
    if (this._closed || !this.proc || !this.proc.stdin.writable) {
      throw new Error("cannot write to closed JSON-RPC stdio process");
    }
    this.proc.stdin.write(JSON.stringify(obj) + "\n");
  }

  /**
   * Send a JSON-RPC request and await its response.
   *
   * The promise rejects when the server answers with an error (JsonRpcError),
   * the timeout passes, `signal` aborts (an Error with `cancelled: true`), or
   * the process exits, cannot be started or is closed. A rejection that nobody
   * awaits is harmless: it never becomes an unhandled rejection.
   *
   * @param {string} method
   * @param {any} [params]
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [opts] timeoutMs 0 = no limit
   * @returns {Promise<any>}
   */
  request(method, params = undefined, { timeoutMs = 120000, signal } = {}) {
    if (this._startError) return observed(Promise.reject(this._startError));
    if (this._closed) return observed(Promise.reject(new Error(`JSON-RPC process already closed before ${method}`)));
    if (signal?.aborted) return observed(Promise.reject(Object.assign(new Error("cancelled"), { cancelled: true })));

    const id = this._nextId++;
    return observed(new Promise((resolve, reject) => {
      let timer = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        this._pending.delete(id);
      };
      const onAbort = () => {
        cleanup();
        reject(Object.assign(new Error("cancelled"), { cancelled: true }));
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          cleanup();
          reject(new Error(`JSON-RPC timeout after ${timeoutMs}ms waiting for ${method}`));
        }, timeoutMs);
      }

      this._pending.set(id, {
        resolve: val => { cleanup(); resolve(val); },
        reject: err => { cleanup(); reject(err); }
      });

      try {
        const msg = { jsonrpc: "2.0", id, method };
        if (params !== undefined) msg.params = params;
        this._send(msg);
      } catch (err) {
        cleanup();
        reject(err);
      }
    }));
  }

  /** Send a one-way JSON-RPC notification. */
  notify(method, params = undefined) {
    if (this._closed) return;
    const msg = { jsonrpc: "2.0", method };
    if (params !== undefined) msg.params = params;
    try { this._send(msg); } catch { /* closing */ }
  }

  _onStdout(chunk) {
    this._buf += chunk;
    let idx;
    while ((idx = this._buf.indexOf("\n")) >= 0) {
      const line = this._buf.slice(0, idx).trim();
      this._buf = this._buf.slice(idx + 1);
      this._handleLine(line);
    }
  }

  // A last message with no newline after it is still a message.
  _flushStdout() {
    const line = this._buf.trim();
    this._buf = "";
    this._handleLine(line);
  }

  _handleLine(line) {
    if (!line) return;
    let msg;
    try { msg = JSON.parse(line); }
    catch {
      // Some CLIs print a non-JSON startup line to stdout; ignore gracefully.
      return;
    }
    this._dispatch(msg);
  }

  _dispatch(msg) {
    if (!msg || typeof msg !== "object") return;

    // 1. Response to one of our requests
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this._pending.get(msg.id);
      if (!p) return;
      if (msg.error) {
        p.reject(new JsonRpcError(msg.error.message || "JSON-RPC error", {
          code: msg.error.code, data: msg.error.data
        }));
      } else {
        p.resolve(msg.result);
      }
      return;
    }

    // 2. Server-initiated request (expects a response with matching id)
    if (msg.id !== undefined && typeof msg.method === "string") {
      this._handleServerRequest(msg);
      return;
    }

    // 3. Server notification
    if (typeof msg.method === "string") {
      for (const fn of [...this._notificationHandlers]) {
        try { fn(msg.method, msg.params); } catch { /* isolate handler errors */ }
      }
    }
  }

  async _handleServerRequest(msg) {
    if (!this._requestHandler) {
      try {
        this._send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Method not implemented by client: ${msg.method}` }
        });
      } catch { /* closed */ }
      return;
    }
    try {
      const result = await this._requestHandler(msg.method, msg.params);
      this._send({ jsonrpc: "2.0", id: msg.id, result: result ?? null });
    } catch (err) {
      // A handler that gives no code failed inside this client: -32603
      // "Internal error". Not -32000, which ACP defines as "Authentication
      // required" and which would tell the agent something untrue.
      try {
        this._send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: Number.isInteger(err?.code) ? err.code : -32603, message: err?.message || String(err) }
        });
      } catch { /* closed */ }
    }
  }

  _failAll(err) {
    for (const p of [...this._pending.values()]) p.reject(err);
    this._pending.clear();
  }

  /**
   * Stop the process and everything it started. Pending requests are rejected
   * with "client closed". Safe to call more than once and after the process
   * has already gone; never rejects.
   *
   * Order: close the child's stdin (a healthy CLI exits by itself on end of
   * input), wait `graceMs` for that, then kill the whole process tree. A hung
   * CLI behind a Windows .cmd shim is therefore stopped too, not just cmd.exe.
   *
   * @param {{ graceMs?: number }} [opts] default 1000; pass 0 to kill at once
   * @returns {Promise<void>}
   */
  close({ graceMs = 1000 } = {}) {
    if (this._closing) return this._closing;
    this._closing = (async () => {
      this._closed = true;
      this._failAll(new Error("client closed"));
      if (!this.proc || this._exitInfo) return;
      try { this.proc.stdin.end(); } catch { /* ignore */ }
      await killProcessTree(this.proc, { graceMs });
    })();
    return this._closing;
  }
}
