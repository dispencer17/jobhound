// The proxy's line to the browser process (@playwright/mcp): JSON-RPC 2.0
// over newline-delimited JSON on stdio.
//
// The proxy keeps its own client instead of the shared one in
// @job-hound/agent-runtime because it needs three things that one does not
// offer: the id each request got (the agent's "cancel request 7" has to be
// turned into the id THIS side gave that request), a cancel that is actually
// sent to the peer, and a callback when the process ends so the proxy can end
// too instead of answering every later call with the same error.
import { spawn } from "node:child_process";

export class UpstreamError extends Error {
  constructor(message, fields = {}) {
    super(message);
    this.name = "UpstreamError";
    Object.assign(this, fields);
  }
}

export class UpstreamClient {
  /**
   * @param {{
   *   command: string,
   *   args?: string[],
   *   cwd?: string,
   *   env?: Record<string, string | undefined>,
   *   onNotification?: (method: string, params: any) => void,
   *   onStderr?: (line: string) => void,
   *   onExit?: (info: { code: number | null, signal: string | null, expected: boolean, reason: string }) => void
   * }} opts
   */
  constructor(opts) {
    this._opts = opts;
    this._nextId = 1;
    this._pending = new Map();
    this._buf = "";
    this._errBuf = "";
    this._stderrTail = [];
    this._ended = null;      // { code, signal, expected, reason } once the process is gone
    this._closing = false;

    // The command is node itself plus a script path, so no shell: nothing in
    // the arguments is ever read by cmd.exe.
    this.proc = spawn(opts.command, opts.args || [], {
      cwd: opts.cwd || process.cwd(),
      env: opts.env || process.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });

    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", chunk => this._onStdout(chunk));
    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", chunk => this._onStderr(chunk));
    // A write to a pipe whose reader has gone raises 'error' on the stream;
    // unhandled, that would crash the proxy. The exit handler reports it.
    this.proc.stdin.on("error", () => {});

    this.proc.on("error", err => this._end({ code: null, signal: null, reason: `could not start: ${err.message}` }));
    this.proc.on("exit", (code, signal) => {
      const tail = this._stderrTail.slice(-5).join(" | ");
      this._end({ code, signal, reason: `exited (code=${code ?? "none"}, signal=${signal ?? "none"})${tail ? ` — ${tail}` : ""}` });
    });
  }

  get closed() {
    return this._ended !== null || this._closing;
  }

  _end({ code, signal, reason }) {
    if (this._ended) return;
    this._ended = { code, signal, expected: this._closing, reason };
    const err = new UpstreamError(`the browser process ${reason}`, { exited: true });
    for (const p of [...this._pending.values()]) p.fail(err);
    this._pending.clear();
    try { this._opts.onExit?.(this._ended); } catch { /* the owner's problem */ }
  }

  _write(obj) {
    if (this._ended || !this.proc.stdin.writable) return false;
    try { this.proc.stdin.write(JSON.stringify(obj) + "\n"); return true; } catch { return false; }
  }

  /**
   * Send a request and wait for its answer.
   * Rejects with an UpstreamError carrying one of: `cancelled` (the signal
   * fired — the peer was told to stop), `timeout` (ditto), `exited` (the
   * process is gone), or `code` (the peer answered with a JSON-RPC error).
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [opts]
   */
  request(method, params = undefined, { timeoutMs = 120000, signal } = {}) {
    if (this._ended || this._closing) {
      return Promise.reject(new UpstreamError(`the browser process ${this._ended?.reason || "is closing"}`, { exited: true }));
    }
    if (signal?.aborted) return Promise.reject(new UpstreamError("cancelled", { cancelled: true }));

    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        this._pending.delete(id);
      };
      // Tell the peer, by OUR id, that nobody is waiting any more. Per MCP
      // the peer then sends no answer for it, so the entry is dropped here.
      const giveUp = (reason, error) => {
        cleanup();
        this._write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason } });
        reject(error);
      };
      const onAbort = () => {
        const reason = typeof signal.reason === "string" && signal.reason ? signal.reason : "cancelled";
        giveUp(reason, new UpstreamError("cancelled", { cancelled: true }));
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs > 0) {
        timer = setTimeout(() => giveUp("timed out", new UpstreamError(`no answer to ${method} after ${timeoutMs} ms`, { timeout: true })), timeoutMs);
      }
      this._pending.set(id, {
        done: value => { cleanup(); resolve(value); },
        fail: err => { cleanup(); reject(err); }
      });
      const msg = { jsonrpc: "2.0", id, method };
      if (params !== undefined) msg.params = params;
      if (!this._write(msg)) {
        cleanup();
        reject(new UpstreamError("the browser process is not accepting input", { exited: true }));
      }
    });
  }

  /** Send a one-way notification. */
  notify(method, params = undefined) {
    const msg = { jsonrpc: "2.0", method };
    if (params !== undefined) msg.params = params;
    this._write(msg);
  }

  _onStderr(chunk) {
    this._errBuf += chunk;
    let i;
    while ((i = this._errBuf.indexOf("\n")) >= 0) {
      const line = this._errBuf.slice(0, i).trim();
      this._errBuf = this._errBuf.slice(i + 1);
      if (!line) continue;
      this._stderrTail.push(line);
      if (this._stderrTail.length > 40) this._stderrTail.shift();
      try { this._opts.onStderr?.(line); } catch { /* ignore */ }
    }
  }

  _onStdout(chunk) {
    this._buf += chunk;
    let i;
    while ((i = this._buf.indexOf("\n")) >= 0) {
      const line = this._buf.slice(0, i).trim();
      this._buf = this._buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; } // not protocol; ignore
      if (msg && typeof msg === "object" && !Array.isArray(msg)) this._dispatch(msg);
    }
  }

  _dispatch(msg) {
    // An answer to one of our requests.
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this._pending.get(msg.id);
      if (!p) return; // late answer to something we gave up on
      if (msg.error) p.fail(new UpstreamError(String(msg.error.message || "JSON-RPC error"), { code: msg.error.code, data: msg.error.data }));
      else p.done(msg.result);
      return;
    }
    if (typeof msg.method !== "string") return;
    // A request the browser process starts by itself. The proxy answers the
    // harmless one (ping) and refuses the rest: roots, sampling and
    // elicitation would let the browser side ask the agent for things, and
    // the proxy never announces those capabilities upstream.
    if (msg.id !== undefined) {
      if (msg.method === "ping") this._write({ jsonrpc: "2.0", id: msg.id, result: {} });
      else this._write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
      return;
    }
    try { this._opts.onNotification?.(msg.method, msg.params); } catch { /* isolate the owner's errors */ }
  }

  /** End the process: close its stdin (the MCP way to stop a stdio server), then insist. */
  async close() {
    if (this._ended) return;
    this._closing = true;
    const gone = new Promise(resolve => this.proc.once("exit", resolve));
    try { this.proc.stdin.end(); } catch { /* ignore */ }
    const wait = ms => new Promise(resolve => { const t = setTimeout(() => resolve(false), ms); gone.then(() => { clearTimeout(t); resolve(true); }); });
    // @playwright/mcp closes the browser when its stdin ends; give it a
    // moment before killing, or Chrome is left without its profile flushed.
    if (await wait(3000)) return;
    try { this.proc.kill(); } catch { /* ignore */ }
    if (await wait(1500)) return;
    try { this.proc.kill("SIGKILL"); } catch { /* ignore */ }
    await wait(500);
  }
}
