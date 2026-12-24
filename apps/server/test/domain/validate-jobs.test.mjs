// The gate validator as a library. It began as a command-line
// script that read every user's jobs from Supabase; here it is the pure part
// only — the search pipeline calls it on everything it is about to write
// The gate rules themselves are tested in gates.test.mjs.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import * as mod from "../../src/domain/validate-jobs.mjs";
import { CHECKS, checkJob, gateErrors, repairJob, validateJobs, gateReviewReason } from "../../src/domain/validate-jobs.mjs";

const NOW = Date.parse("2026-12-08T12:00:00Z");
const clean = (over = {}) => ({
  id: "j1", company: "Acme", role: "Process Engineer", link: "https://boards.greenhouse.io/acme/jobs/1",
  listing: "active", ...over
});

describe("importing it does nothing", () => {
  test("no database or environment surface is exported", () => {
    assert.doesNotMatch(Object.keys(mod).join(" "), /main|SUPABASE|validateUser/i);
  });
});

describe("checkJob", () => {
  test("a clean job has no findings", () => assert.deepEqual(checkJob(clean()), []));

  test("findings carry the gate, the level and a message", () => {
    const f = checkJob(clean({ salary: "$120K–$145K", salarySource: null }));
    assert.equal(f.length, 1);
    assert.deepEqual([f[0].gate, f[0].level], ["B", "error"]);
    assert.match(f[0].msg, /has no salarySource/);
  });

  test("one check throwing on a malformed job does not hide the others", () => {
    const f = checkJob(clean({ salary: 12345, listing: "limbo" }));   // .trim() on a number throws inside Gate B
    assert.ok(f.some(x => x.gate === "lane"));
  });

  // …and a check that could not run is not a pass. The script swallowed the
  // throw, so a malformed field was a way past the gate it guarded.
  test("a check that cannot run fails its own gate (closed, not open)", () => {
    // A "posted" salary on an Indeed link, with a null in the sources list:
    // Gate C threw on the null and the salary went through as fact.
    const sneaky = clean({
      salary: "$120K–$145K", salarySource: "posted", salaryQuote: "$120,000 - $145,000",
      link: "https://www.indeed.com/viewjob?jk=1", sources: [null, { name: "posting", url: "https://www.indeed.com/viewjob?jk=1" }]
    });
    const errs = gateErrors(sneaky);
    assert.deepEqual(errs.map(f => [f.gate, f.check]), [["C", "gateC_primarySource"]]);
    assert.match(errs[0].msg, /could not be checked/);
    assert.doesNotMatch(errs[0].msg, /gate|undefined|TypeError|null/i);
    assert.equal(gateReviewReason(sneaky).code, "ambiguous-field");

    // A number where the salary text belongs: Gate B's "no salarySource" check
    // throws, and Gate B still fails.
    const f = gateErrors(clean({ salary: 12345 }));
    assert.ok(f.some(x => x.gate === "B" && x.check === "gateB_sourceRequired"));
    // …and the length check reads it as text rather than reporting
    // "salary is undefined chars".
    assert.ok(!f.some(x => /undefined/.test(x.msg)), JSON.stringify(f));
  });

  test("several checks tripping over one gate say so once", () => {
    // A salary that cannot even be read trips every check that looks at it:
    // two hard checks in Gate B and one in Gate B2. One finding per gate, not
    // per check.
    const j = clean({ salarySource: "posted", salaryQuote: "$120,000" });
    Object.defineProperty(j, "salary", { enumerable: true, get() { throw new Error("unreadable"); } });
    const f = gateErrors(j);
    assert.deepEqual(f.map(x => x.gate).sort(), ["B", "B2"]);
    assert.ok(f.every(x => x.check));
  });

  test("a check that only ever warns, failing to run, only warns", () => {
    // Gate E's clarifier check is a warning at worst: a role title that can't
    // be read must not start sending the role to the review lane.
    const j = clean();
    Object.defineProperty(j, "role", { enumerable: true, get() { throw new Error("unreadable"); } });
    const e = checkJob(j).filter(x => x.gate === "E");
    assert.deepEqual(e.map(x => [x.level, x.check]), [["warn", "gateE_noClarifier"]]);
    assert.deepEqual(gateErrors(j), []);
  });

  test("an entry that is not a role at all is one finding, not twenty", () => {
    for (const bad of [null, "x", 7, []]) {
      const f = checkJob(bad);
      assert.equal(f.length, 1, String(bad));
      assert.deepEqual([f[0].level, f[0].gate], ["error", "lane"]);
    }
    const r = validateJobs([null, clean()]);
    assert.equal(r.errors, 1);
  });

  test("gateErrors keeps only the hard failures", () => {
    const j = clean({ salary: "$120K (est.)", salarySource: "estimate", why: { comp: { note: "levels.fyi band" } }, role: "Engineer (R&D)" });
    assert.ok(checkJob(j).some(x => x.level === "warn"));
    assert.deepEqual(gateErrors(j), []);
  });

  test("how long a role has waited is measured from the clock passed in", () => {
    const waiting = clean({ listing: "review", review: { reasons: [{ code: "below-fit" }], since: "2026-10-01" } });
    assert.ok(checkJob(waiting, { now: NOW }).some(x => /awaiting a decision for 69 days/.test(x.msg)));
    assert.deepEqual(checkJob(waiting, { now: Date.parse("2026-10-20T00:00:00Z") }), []);
  });

  test("the clock may be milliseconds, a Date, or the server's () => Date", () => {
    const waiting = clean({ listing: "review", review: { reasons: [{ code: "below-fit" }], since: "2026-10-01" } });
    for (const now of [NOW, new Date(NOW), () => new Date(NOW)]) {
      assert.ok(checkJob(waiting, { now }).some(x => /for 69 days/.test(x.msg)));
    }
  });
});

describe("repairJob", () => {
  test("nothing repairable → null", () => {
    assert.equal(repairJob(clean()), null);
    assert.equal(repairJob(clean({ loc_: { rent: "broadly mid-market" } })), null);   // nobody can synthesise a rent
  });

  test("a posted range from a job board is downgraded to an estimate, on a copy, with the reason logged", () => {
    const j = clean({
      link: "https://jobright.ai/jobs/info/1", salary: "$140K–$180K (posted)", salarySource: "posted",
      salaryQuote: "$140,000 - $180,000", sources: [{ name: "posting", url: "https://jobright.ai/jobs/info/1" }]
    });
    const r = repairJob(j, { now: new Date(NOW) });
    assert.equal(r.job.salarySource, "estimate");
    // The display string is what salaryFields() would have written for an
    // estimate — not "$140K–$180K (posted) (est.)", which is what appending
    // the marker to a string that already says "(posted)" produced.
    assert.equal(r.job.salary, "$140K–$180K (est.)");
    assert.equal(r.job.updated_at, "2026-12-08T12:00:00.000Z");
    assert.deepEqual(r.job.dataHistory.at(-1).date, "2026-12-08");
    assert.match(r.job.dataHistory.at(-1).reason, /Gate C/);
    assert.equal(j.salarySource, "posted", "the original is untouched");
    assert.equal(r.repaired.length, 1);
  });

  test("the repaired copy is re-checked: what a fix leaves behind is counted", () => {
    // Downgrading to an estimate satisfies Gate C but an estimate needs a
    // why.comp note (Gate B) — the repair is honest that one error remains.
    const j = clean({ link: "https://jobright.ai/jobs/info/1", salary: "$140K–$180K", salarySource: "posted", salaryQuote: "$140,000 - $180,000" });
    assert.equal(repairJob(j, { now: new Date(NOW) }).remaining, 1);
  });

  // "posted" with no figure at all (a salary of "" or none). Marking it an
  // estimate used to append to the missing text and write the result back.
  test("a job with no salary text is never given \"undefined (est.)\" as one", () => {
    for (const salary of [undefined, "", "   "]) {
      const r = repairJob(clean({ salary, salarySource: "posted" }), { now: NOW });
      assert.equal(r.job.salarySource, "estimate");
      assert.equal(r.job.salary, salary, JSON.stringify(salary));
      assert.doesNotMatch(JSON.stringify(r.job), /undefined|null \(est/);
    }
  });

  // The field holds 39 characters. Appending the marker and THEN cutting to
  // length cut the marker off again: the job came out of the repair exactly as
  // it went in, was "repaired" on every run after, and never said "(est.)".
  test("a long salary keeps its \"(est.)\": the figure gives way, not the marker", () => {
    const j = clean({ salary: "$140,000 - $180,000 base plus 15% bonus", salarySource: "estimate", why: { comp: { note: "levels.fyi band" } } });
    const r = repairJob(j, { now: NOW });
    assert.match(r.job.salary, /^\$140,000 - \$180,000 base .* \(est\.\)$/);
    assert.ok(r.job.salary.length <= 39, `${r.job.salary.length} chars`);
    assert.equal(repairJob(r.job, { now: NOW }), null, "repaired once, it stays repaired");
  });
});

describe("validateJobs", () => {
  const jobs = [
    clean({ id: "ok" }),
    clean({ id: "b", salary: "$120K–$145K", salarySource: null, why: { comp: { note: "n" } } }),   // repairable
    clean({ id: "g", loc_: { rent: "broadly mid-market for a metro of its size" } }),             // needs a human
    clean({ id: "w", role: "Engineer (R&D)" })                                                     // warning only
  ];

  test("report only: counts errors, warnings and what a repair could fix", () => {
    const r = validateJobs(jobs, { now: NOW });
    assert.deepEqual(r.rows.map(x => x.job.id), ["b", "g", "w"]);
    assert.deepEqual([r.errors, r.warns, r.repairable, r.repairs.length], [3, 1, 1, 0]);
    assert.equal(r.unfixed, 3);
  });

  test("fix: returns repaired copies to write, and counts only what still needs a human", () => {
    const r = validateJobs(jobs, { fix: true, now: NOW });
    assert.deepEqual(r.repairs.map(j => j.id), ["b"]);
    assert.equal(r.repairs[0].salarySource, "estimate");
    assert.equal(r.unfixed, 2);   // the two Gate G errors on "g"
  });

  // The count of what a repair left standing was kept per job ID. Two jobs
  // with no id (or the same one) shared an entry, and the second job's
  // unrepairable errors were reported as the first job's: none.
  test("jobs without an id are still counted one by one", () => {
    const r = validateJobs([
      { company: "A", role: "R", listing: "weird" },                         // repairable, nothing left over
      { company: "B", role: "R", listing: "review", review: { reasons: [] } }  // needs a human
    ], { fix: true, now: NOW });
    assert.deepEqual([r.errors, r.repairs.length, r.unfixed], [2, 1, 1]);
  });

  test("the list passed in is never changed", () => {
    validateJobs(jobs, { fix: true, now: NOW });
    assert.equal(jobs[1].salarySource, null);
  });
});

describe("gateReviewReason — a job that fails a hard gate goes to the user, not into the list as fact", () => {
  test("no hard failure → null", () => {
    assert.equal(gateReviewReason(clean()), null);
    assert.equal(gateReviewReason(clean({ role: "Engineer (R&D)" })), null);
  });

  test("a hard failure becomes an ambiguous-field reason naming the gate", () => {
    const j = clean({ loc_: { rent: "broadly mid-market for a metro of its size" } });
    const r = gateReviewReason(j);
    assert.equal(r.code, "ambiguous-field");
    assert.match(r.detail, /^Gate G: /);
    assert.equal(r.src, j.link);
    assert.ok(r.detail.length <= 300);
  });
});

describe("CHECKS stays callable the old way", () => {
  test("every check is a function of the job alone", () => {
    for (const c of CHECKS) assert.equal(typeof c, "function");
    assert.deepEqual(CHECKS.map(c => c(clean())).filter(Boolean), []);
  });
});
