// Job Hound ends without a goodbye (a crash, a closed terminal, a restart of
// the computer) while a task is waiting for the user, and is started again on
// the same data folder.
//
// The first app runs in a child process (fixtures/boot-child.mjs) so it can
// be killed outright: no stop(), no last save. Only what the engine had
// already written survives — which is the point.
//
// Run: node --test "apps/server/test/integration/*.test.mjs"
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { boot, fakeRuntime, request, resumeDocx, tempDir, removeDir, until, PHONE_TAILNET } from "./helpers.mjs";

const CHILD = fileURLToPath(new URL("./fixtures/boot-child.mjs", import.meta.url));
const LINK = "https://careers.betafoods.example/jobs/77";
const RESTARTED = "Job Hound restarted while this was in progress. Nothing was submitted after that point — start it again from the app.";

/** Start the killable app → { port, flush(), kill() }. */
async function startChild(dataDir) {
  const child = spawn(process.execPath, [CHILD, dataDir], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const lines = [];
  let err = "";
  let buffered = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    buffered += chunk;
    for (let nl; (nl = buffered.indexOf("\n")) >= 0;) { lines.push(buffered.slice(0, nl).trim()); buffered = buffered.slice(nl + 1); }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => { err += chunk; });
  const exited = new Promise(resolve => child.on("exit", resolve));
  let gone = false;
  exited.then(() => { gone = true; });
  const first = await until(() => lines.find(l => l.startsWith("{")) || (gone && Promise.reject(new Error(`the child app ended: ${err}`))), "the child app to listen");
  return {
    port: JSON.parse(first).port,
    phonePort: JSON.parse(first).phonePort,
    async flush() {
      const seen = lines.length;
      child.stdin.write("flush\n");
      await until(() => lines.slice(seen).includes("flushed"), "the child to flush");
    },
    async kill() {
      if (!gone) child.kill("SIGKILL");
      await exited;
    }
  };
}

describe("restart", () => {
  test("a task waiting when Job Hound died is failed with the restart sentence; jobs, settings, documents and paired devices survive", async () => {
    const dataDir = tempDir();
    let child;
    try {
      child = await startChild(dataDir);
      // The computer itself: the program header from the child's own key and run.json.
      const call = (method, path, init) => request(child.port, method, path, { key: dataDir, ...init });

      assert.equal((await call("POST", "/api/jobs", { json: { rows: [{ id: "j1", payload: { company: "Beta Foods", role: "Process Engineer", link: LINK }, updated_at: "2026-12-08T09:00:00.000Z" }] } })).status, 200);
      assert.equal((await call("PUT", "/api/settings/profile", { json: { payload: { target_titles: ["Process Engineer"] } } })).status, 200);
      assert.equal((await call("PUT", "/api/documents/Alex%20Resume.docx", { body: resumeDocx() })).status, 200);

      // A paired phone, through the child's phone door.
      const code = (await call("POST", "/api/pair/start", { json: {} })).json.code;
      const claim = await request(child.phonePort, "POST", "/api/pair/claim", { headers: { host: `${PHONE_TAILNET}:${child.port}` }, json: { code, name: "Test phone" } });
      assert.equal(claim.status, 200, claim.text);
      const cookie = [].concat(claim.headers["set-cookie"]).find(c => /^jh_session=/.test(c)).split(";")[0];

      // A tailoring run that stops to ask the user.
      const started = await call("POST", "/api/tasks", { json: { kind: "tailor", job: { id: "j1", company: "Beta Foods", role: "Process Engineer", link: LINK } } });
      assert.equal(started.status, 202, started.text);
      const id = started.json.task.id;
      await until(async () => (await call("GET", `/api/tasks/${id}`)).json.task.waiting?.type === "low-fit", "the low-fit question");

      // What the engine has saved is what a crash leaves; then the plug is pulled.
      await child.flush();
      await child.kill();
      child = null;

      const h = await boot({ dataDir, runtime: fakeRuntime() });
      try {
        const task = await h.task(id);
        assert.equal(task.state, "failed");
        assert.equal(task.error, RESTARTED);
        assert.equal(task.waiting, null);
        assert.ok(h.logged.some(l => /^tasks: 1 earlier task restored$/.test(l)), h.logged.join("\n"));
        // The question it was asking can no longer be answered.
        assert.equal((await h.answer(id, { type: "low-fit", decision: "proceed" })).status, 409);

        const jobs = (await h.get("/api/jobs")).json.rows;
        assert.deepEqual(jobs.map(r => [r.id, r.payload.company]), [["j1", "Beta Foods"]]);
        assert.deepEqual((await h.get("/api/settings/profile")).json.row.payload, { target_titles: ["Process Engineer"] });
        const resume = await h.get("/api/documents/Alex%20Resume.docx");
        assert.equal(resume.status, 200);
        assert.ok(resume.buffer.equals(resumeDocx()));

        // The phone is still paired: its cookie reads the jobs on the new server.
        const phone = await h.phone("GET", "/api/jobs", { headers: { cookie } });
        assert.equal(phone.status, 200);
        assert.equal((await h.get("/api/devices")).json.devices.length, 1);
      } finally { await h.app.stop(); }
    } finally {
      await child?.kill();
      removeDir(dataDir);
    }
  });
});
