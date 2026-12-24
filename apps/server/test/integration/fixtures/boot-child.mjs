// A Job Hound that can be killed: the real app on a data folder, in a process
// of its own, so restart.test.mjs can end it the way a crash or a closed
// terminal does — with no stop() at all.
//
//   node boot-child.mjs <data folder>
//
// Prints one line of JSON with the port (and the phone door's, see
// ../helpers.mjs) once it is listening. Each line
// "flush" on standard input writes the pending task rows now and answers
// "flushed": the parent then knows what is on disk before it pulls the plug.
//
// Everything is real except the model (a script: the fit is weak, so a
// tailoring run stops and waits for the user) and the network (one posting).
import readline from "node:readline";

import { boot, fakeRuntime, stubFetch, page, postingPage } from "../helpers.mjs";

export const LINK = "https://careers.betafoods.example/jobs/77";

const dataDir = process.argv[2];
if (!dataDir) {
  process.stderr.write("boot-child needs the data folder as its argument.\n");
  process.exit(2);
}

const runtime = fakeRuntime({
  answer: () => ({
    fit: { score: 3, verdict: "weak", summary: "Little overlap.", strengths: [], gaps: ["aseptic"], dealbreakers: [] },
    requirements: [], questions: [], keywords: [], comment: "A stretch."
  })
});
const h = await boot({ dataDir, runtime, fetch: stubFetch(page(LINK, postingPage())) });

readline.createInterface({ input: process.stdin }).on("line", async line => {
  if (line.trim() !== "flush") return;
  await h.ctx.engine.flush();
  process.stdout.write("flushed\n");
});
process.stdout.write(JSON.stringify({ port: h.port, phonePort: h.phonePort }) + "\n");
