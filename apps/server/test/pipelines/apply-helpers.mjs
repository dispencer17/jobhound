// Shared setup for the apply pipeline tests. Not a test file itself (no
// ".test." in the name).
//
// Everything real that is cheap stays real: the store on an in-memory
// database, the documents store and the task folders in a temp directory, and
// the task engine — so a "task" here pauses, answers and cancels exactly as it
// does in the app. What is faked is what must never run in a test: the model
// (ctx.llm.runAgent is a script the test writes), the browser (nothing is
// spawned) and the server's internal routes (ctx.internal records its calls).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openDb, closeDb } from "../../src/core/db.mjs";
import { createStore } from "../../src/core/store.mjs";
import { createDocuments } from "../../src/core/documents.mjs";
import { resolvePaths, ensurePaths } from "../../src/core/paths.mjs";
import { createEngine } from "../../src/tasks/engine.mjs";
import { writeZip } from "../../src/domain/zip.mjs";

export const T0 = "2026-12-08T10:00:00.000Z";
export const PORT = 48123;

export const JOB = { id: "j1", company: "Acme Drinks", role: "Quality Engineer", link: "https://boards.example.com/acme/jobs/1", loc: "Tulsa, OK" };

/** A minimal Word file whose paragraphs are the given lines. */
export function docx(lines = ["Jane Doe", "Ten years of plant quality work."]) {
  const body = lines.map(t => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`).join("");
  return writeZip([
    { name: "[Content_Types].xml", data: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>' },
    { name: "_rels/.rels", data: '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>' },
    { name: "word/document.xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>` }
  ]);
}

export const b64 = data => Buffer.from(data).toString("base64");

/** The documents a task carries, the way the app (or fillInputs) sends them. */
export const DOCS = () => ({
  resume: { name: "Jane Doe - Resume - Acme.docx", b64: b64(docx()) },
  cover: { name: "Jane Doe - Cover letter - Acme.docx", b64: b64(docx(["Dear team,"])) }
});

/**
 * Stand-in for http/routes/internal.mjs. It keeps what the real
 * one keeps — token, handler and flag per task — and writes down every call
 * in order, so a test can say "approval was set before the text came back".
 */
export function fakeInternal(port = PORT) {
  const calls = [];
  const tokens = new Map();
  const handlers = new Map();
  const approved = new Map();
  return {
    port,
    calls,
    tokenFor(id) {
      calls.push(["tokenFor", id]);
      if (!tokens.has(id)) tokens.set(id, `tok-${"ab".repeat(30)}-${tokens.size}`);
      return tokens.get(id);
    },
    registerTool(id, fn) { calls.push(["registerTool", id]); handlers.set(id, fn); },
    setApproved(id, value) { calls.push(["setApproved", id, value]); approved.set(id, value); },
    isApproved(id) { return approved.get(id) === true; },
    release(id) { calls.push(["release", id]); tokens.delete(id); handlers.delete(id); approved.delete(id); },
    // What the agent's tool call does once it has passed the route's checks.
    call(id, name, args) {
      const fn = handlers.get(id);
      if (!fn) throw new Error(`no tool handler is registered for ${id}`);
      return fn(name, args);
    },
    names: () => calls.map(c => c[0]),
    approvals: id => calls.filter(c => c[0] === "setApproved" && c[1] === id).map(c => c[2])
  };
}

/**
 * A fake model. `script(agent)` plays the agent's part: it may call the
 * job_hound tools (agent.tool), speak (agent.say), and returns what the
 * runtime would return — or throws what the runtime would throw.
 */
export function fakeLlm(internal) {
  const llm = {
    calls: [],
    script: null,
    async runAgent(args) {
      llm.calls.push(args);
      const id = args.mcpServers.find(s => s.name === "job_hound").env.JOB_HOUND_TASK_ID;
      const agent = {
        args,
        tool: (name, input) => internal.call(id, name, input),
        say: text => args.onEvent?.({ type: "text", text }),
        event: ev => args.onEvent?.(ev)
      };
      if (!llm.script) return { text: "", costUsd: 0 };
      return llm.script(agent);
    }
  };
  return llm;
}

export function setup({ start = T0 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jh-"));
  const paths = ensurePaths(resolvePaths(root));
  const db = openDb(":memory:");
  const clock = { ms: Date.parse(start) };
  const now = () => new Date(clock.ms);
  const logged = [];
  const log = line => logged.push(String(line));
  const store = createStore(db, { now, log });
  const documents = createDocuments(paths.documents, { now });
  const engine = createEngine({ store, documents, paths, now, log });
  const internal = fakeInternal();
  const llm = fakeLlm(internal);
  const ctx = { paths, store, documents, engine, llm, log, now, internal };
  engine.setContext(ctx);

  return {
    root, paths, db, store, documents, clock, now, logged, engine, internal, llm, ctx,
    /** Start an apply task with the given pipeline. */
    start(pipeline, { job = JOB, options = {} } = {}) {
      return engine.start("apply", { job, options }, pipeline);
    },
    /**
     * A task that stays running until the test lets it go — for testing the
     * tool handler on its own, against a task that can really pause.
     */
    liveTask({ job = JOB, options = {} } = {}) {
      const gate = Promise.withResolvers();
      const task = engine.start("apply", { job, options }, () => gate.promise);
      return { task, end: (result = {}) => gate.resolve(result) };
    },
    // Flush first so no timer writes to a closed database, and close the
    // database before deleting: Windows refuses to delete an open file.
    close() {
      for (const task of engine.list()) if (["queued", "running", "waiting"].includes(task.state)) task.cancel();
      engine.flush();
      closeDb(db);
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

/** Wait (in event-loop turns, then in short sleeps) until `check()` is truthy. */
export async function until(check, what = "condition") {
  for (let i = 0; i < 400; i++) {
    const got = check();
    if (got) return got;
    await new Promise(resolve => (i < 100 ? setImmediate(resolve) : setTimeout(resolve, 5)));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/**
 * The promise's value, or `otherwise` after `ms`. The timer is cleared either
 * way, so a test that passes quickly does not keep the process alive.
 */
export function within(promise, ms, otherwise) {
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(() => resolve(otherwise), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** Wait until the task is asking the user something of this type. */
export const asked = (task, type) => until(() => task.waiting?.type === type && task.waiting, `the "${type}" question`);

/** Wait until the task is over. */
export const ended = task => until(() => ["done", "failed", "cancelled"].includes(task.state), "the task to end");

export const lines = task => task.progress.map(p => p.line);
