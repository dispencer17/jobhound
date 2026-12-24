// Profile proposals — run with: node --test apps/server/test/domain/proposals.test.mjs
//
// These pin the rule that
// matters (three consistent decisions before anything is said, and never the
// same question twice) and that the date on a proposal comes from the clock
// the caller passes in.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { buildProposals, dismissedKeys, isDismissed } from "../../src/domain/proposals.mjs";
import { jobIdFor } from "../../src/domain/search-prompts.mjs";

const NOW = new Date("2026-12-08T12:00:00Z");
const profile = {
  target_total_comp_usd: { min: 125000 }, run: { min_fit_to_add: 6 },
  locations: { preferred: ["Richmond"] }, avoid: ["contract"]
};
const kept = (over = {}) => ({ decision: "accepted", company: "Acme", role: "Process Engineer", loc: "Richmond, VA", rolefit: 8, ...over });

describe("buildProposals", () => {
  test("two overrides say nothing; the third files one proposal", () => {
    const two = { items: [kept({ salary: "$100K–$120K" }), kept({ salary: "$110K" })] };
    assert.deepEqual(buildProposals(two, profile, NOW), []);
    const three = { items: [...two.items, kept({ company: "Beta", salaryQuote: "$95,000 - $118,000" })] };
    const out = buildProposals(three, profile, NOW);
    assert.equal(out.length, 1);
    assert.deepEqual([out[0].kind, out[0].id, out[0].filed, out[0].decision], ["comp_floor", "pr-comp-2026-12-08", "2026-12-08", null]);
    assert.deepEqual(out[0].suggest, { path: "target_total_comp_usd.min", from: 125000, to: 110000 });
  });

  test("a question that is already open is not asked again", () => {
    const d = {
      items: [kept({ salary: "$100K" }), kept({ salary: "$110K" }), kept({ salary: "$118K" })],
      proposals: [{ kind: "comp_floor", decision: null }]
    };
    assert.deepEqual(buildProposals(d, profile, NOW), []);
  });

  test("it only ever proposes — the profile passed in is untouched", () => {
    const d = { items: [kept({ rolefit: 4 }), kept({ rolefit: 5 }), kept({ rolefit: 5 })] };
    const before = JSON.stringify(profile);
    const out = buildProposals(d, profile, NOW);
    assert.deepEqual(out.map(p => [p.kind, p.suggest.to]), [["min_fit", 4]]);
    assert.equal(JSON.stringify(profile), before);
  });

  test("a metro that keeps coming up, and an avoid term that keeps being kept", () => {
    const d = { items: [
      kept({ loc: "Milwaukee, WI", role: "Contract Process Engineer" }),
      kept({ loc: "Milwaukee, WI", role: "Contract Packaging Engineer" }),
      kept({ loc: "Milwaukee, WI", role: "Contract Engineer" })
    ] };
    const out = buildProposals(d, profile, NOW);
    assert.deepEqual(out.map(p => p.kind), ["location", "avoid"]);
    assert.deepEqual(out[0].suggest.to, ["Richmond", "Milwaukee, WI"]);
    assert.deepEqual(out[1].suggest.to, []);
  });

  test("dismissed roles are not evidence of anything", () => {
    const d = { items: Array.from({ length: 5 }, () => ({ ...kept({ salary: "$90K" }), decision: "dismissed" })) };
    assert.deepEqual(buildProposals(d, profile, NOW), []);
  });

  // The app writes suggest.to straight into the profile when the user says
  // yes. Built from the long terms only, "drop contract" also dropped "SAP"
  // and "IT", which the user never agreed to.
  test("dropping one avoid term keeps every other term, short ones included", () => {
    const withShort = { ...profile, avoid: ["SAP", "contract", "IT", "night shift"] };
    const d = { items: [
      kept({ role: "Contract Process Engineer" }), kept({ role: "Contract Packaging Engineer" }), kept({ role: "Contract Engineer" })
    ] };
    const [p] = buildProposals(d, withShort, NOW).filter(x => x.kind === "avoid");
    assert.deepEqual(p.suggest, { path: "avoid", from: ["SAP", "contract", "IT", "night shift"], to: ["SAP", "IT", "night shift"] });
    // …and a short term is still never the evidence for a proposal.
    const sap = { ...profile, avoid: ["SAP"] };
    const sapKept = { items: Array.from({ length: 5 }, () => kept({ role: "SAP Engineer" })) };
    assert.deepEqual(buildProposals(sapKept, sap, NOW).filter(x => x.kind === "avoid"), []);
  });

  test("settings in the wrong shape read as empty rather than stopping the run", () => {
    const odd = { ...profile, locations: { preferred: "Richmond" }, avoid: "contract" };
    const d = { items: [kept({ rolefit: 4 }), kept({ rolefit: 5 }), kept({ rolefit: 5 })] };
    assert.deepEqual(buildProposals(d, odd, NOW).map(p => p.kind), ["min_fit"]);
    assert.deepEqual(buildProposals({ items: { a: kept() }, proposals: "x" }, profile, NOW), []);
    // A non-text entry on the preferred list is skipped for matching, and kept
    // in the list the proposal would write back.
    const mixed = { ...profile, locations: { preferred: [null, "Richmond", 7] } };
    const keptHere = { items: [kept({ loc: "Milwaukee, WI" }), kept({ loc: "Milwaukee, WI" }), kept({ loc: "Milwaukee, WI" })] };
    const [loc] = buildProposals(keptHere, mixed, NOW).filter(x => x.kind === "location");
    assert.deepEqual(loc.suggest.to, [null, "Richmond", 7, "Milwaukee, WI"]);
  });

  test("with no clock passed it still works (today's date)", () => {
    const d = { items: [kept({ rolefit: 4 }), kept({ rolefit: 5 }), kept({ rolefit: 5 })] };
    assert.match(buildProposals(d, profile)[0].filed, /^\d{4}-\d{2}-\d{2}$/);
  });
});

// The day a proposal is filed on is the UTC day — the way the app stamps the
// dates it writes beside it (new Date().toISOString().slice(0, 10)). An earlier version of these tests
// compared against the machine's own clock and failed every evening west of Greenwich,
// once UTC had moved on to tomorrow.
describe("which day a proposal is filed on", () => {
  const d = { items: [kept({ rolefit: 4 }), kept({ rolefit: 5 }), kept({ rolefit: 5 })] };
  const filedAt = now => { const [p] = buildProposals(d, profile, now); return [p.filed, p.id]; };

  test("one second before midnight UTC is still that day", () => {
    assert.deepEqual(filedAt(new Date("2026-12-08T23:59:59Z")), ["2026-12-08", "pr-fit-2026-12-08"]);
  });

  test("midnight UTC starts the next day", () => {
    assert.deepEqual(filedAt(new Date("2026-12-09T00:00:00Z")), ["2026-12-09", "pr-fit-2026-12-09"]);
  });

  test("the clock may be a Date, milliseconds, or the server's () => Date", () => {
    const at = Date.parse("2026-12-08T23:59:59Z");
    for (const now of [new Date(at), at, () => new Date(at)]) assert.equal(filedAt(now)[0], "2026-12-08");
  });

  // The machine's time zone must not come into it. Each instant below is a
  // different calendar day locally in one of these zones than it is in UTC.
  test("…whatever time zone the machine is in", t => {
    const before = Date.parse("2026-12-08T23:59:59Z"), after = Date.parse("2026-12-09T00:00:00Z");
    const saved = process.env.TZ;
    try {
      process.env.TZ = "Pacific/Kiritimati";   // UTC+14: already the 9th at both instants
      const eastDay = new Date(before).getDate();
      process.env.TZ = "Pacific/Honolulu";     // UTC-10: still the 8th at both instants
      const westDay = new Date(after).getDate();
      if (eastDay !== 9 || westDay !== 8) return t.skip("this platform ignores TZ changes at run time");
      for (const tz of ["Pacific/Kiritimati", "Pacific/Honolulu", "UTC"]) {
        process.env.TZ = tz;
        assert.equal(filedAt(new Date(before))[0], "2026-12-08", tz);
        assert.equal(filedAt(new Date(after))[0], "2026-12-09", tz);
      }
    } finally {
      if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
    }
  });
});

describe("dismissedKeys", () => {
  test("the ids the user said no to", () => {
    const d = { items: [{ id: "a", decision: "dismissed" }, { id: "b", decision: "accepted" }, { decision: "dismissed" }, null] };
    assert.deepEqual([...dismissedKeys(d)], ["a"]);
    assert.deepEqual([...dismissedKeys(null)], []);
    assert.deepEqual([...dismissedKeys({ items: { a: { id: "a", decision: "dismissed" } } })], []);
  });
});

// A role's id is a hash of its link as written. The same
// req found again under another form of the link (boards. vs job-boards.,
// a ?gh_jid= tail) has another id — and used to be offered again.
describe("a \"not for me\" holds whatever form the link comes back in", () => {
  const OLD = "https://boards.greenhouse.io/acme/jobs/93";
  const NEW = "https://job-boards.greenhouse.io/acme/jobs/93?gh_jid=93";

  test("the two forms really are different ids (the reason for the req key)", () => {
    assert.notEqual(jobIdFor(OLD), jobIdFor(NEW));
  });

  test("a dismissal that carries its link matches the req under any form", () => {
    const keys = dismissedKeys({ items: [{ id: jobIdFor(OLD), decision: "dismissed", link: OLD }] });
    assert.equal(isDismissed(keys, OLD), true);
    assert.equal(isDismissed(keys, NEW), true);
    assert.equal(isDismissed(keys, "https://job-boards.greenhouse.io/acme/jobs/94"), false);
  });

  test("a dismissal without a link is matched through the tracked row it was made on", () => {
    const d = { items: [{ id: "my-own-id", decision: "dismissed" }] };
    const rows = [{ id: "my-own-id", link: OLD, deleted: true }, { id: "kept", link: "https://job-boards.greenhouse.io/acme/jobs/95" }];
    const keys = dismissedKeys(d, rows);
    assert.equal(isDismissed(keys, NEW), true);
    assert.equal(isDismissed(keys, "https://job-boards.greenhouse.io/acme/jobs/95"), false);
    // A row passed as the store lists it ({ id, payload }) counts the same.
    assert.equal(isDismissed(dismissedKeys(d, [{ id: "my-own-id", payload: { link: OLD } }]), NEW), true);
  });

  test("ids alone still match, and nothing odd breaks it", () => {
    const keys = dismissedKeys({ items: [{ id: jobIdFor(NEW), decision: "dismissed" }] }, "not a list");
    assert.equal(isDismissed(keys, NEW), true);
    assert.equal(isDismissed(keys, ""), false);
    assert.equal(isDismissed(keys, "not a url"), false);
    assert.equal(isDismissed(null, NEW), false);
  });
});

// The same evidence used to file the same proposal again on the
// very next run after the user said no to it.
describe("a proposal the user said no to is not asked again from the same evidence", () => {
  const three = { items: [kept({ rolefit: 4 }), kept({ rolefit: 5 }), kept({ rolefit: 5 })] };
  const said = (decidedAt, over = {}) => ({
    id: "pr-fit-old", kind: "min_fit", suggest: { path: "run.min_fit_to_add", from: 6, to: 4 },
    filed: "2026-11-01", decision: "dismissed", decidedAt, ...over
  });

  test("within 60 days of the no, the same suggestion is not filed", () => {
    assert.deepEqual(buildProposals({ ...three, proposals: [said("2026-11-20")] }, profile, NOW), []);
  });

  test("a different suggestion of the same kind is a new question", () => {
    const lower = { items: [...three.items, kept({ rolefit: 3 })] };
    const out = buildProposals({ ...lower, proposals: [said("2026-11-20")] }, profile, NOW);
    assert.deepEqual(out.map(p => [p.kind, p.suggest.to]), [["min_fit", 3]]);
  });

  test("after 60 days it may be asked once more", () => {
    assert.deepEqual(buildProposals({ ...three, proposals: [said("2026-10-01")] }, profile, NOW).map(p => p.kind), ["min_fit"]);
  });

  test("with no decision date, the day it was filed is used", () => {
    assert.deepEqual(buildProposals({ ...three, proposals: [said(undefined, { filed: "2026-12-01" })] }, profile, NOW), []);
    assert.deepEqual(buildProposals({ ...three, proposals: [said(undefined, { filed: "" })] }, profile, NOW).map(p => p.kind), ["min_fit"]);
  });

  test("a metro said no to is not proposed again, even after the list changed", () => {
    const keptHere = { items: [kept({ loc: "Milwaukee, WI" }), kept({ loc: "Milwaukee, WI" }), kept({ loc: "Milwaukee, WI" })] };
    const no = { kind: "location", suggest: { path: "locations.preferred", from: ["Richmond"], to: ["Richmond", "Milwaukee, WI"] }, decision: "dismissed", decidedAt: "2026-12-01" };
    const moved = { ...profile, locations: { preferred: ["Richmond", "Tulsa"] } };
    assert.deepEqual(buildProposals({ ...keptHere, proposals: [no] }, moved, NOW).filter(p => p.kind === "location"), []);
  });

  test("an avoid term said no to is skipped, and the next term is weighed instead", () => {
    const two = { ...profile, avoid: ["contract", "night shift"] };
    const d = { items: [
      kept({ role: "Contract Night Shift Engineer" }), kept({ role: "Contract Night Shift Tech" }), kept({ role: "Contract Night Shift Lead" })
    ] };
    const no = { kind: "avoid", suggest: { path: "avoid", from: ["contract", "night shift"], to: ["night shift"] }, decision: "dismissed", decidedAt: "2026-12-01" };
    const [p] = buildProposals({ ...d, proposals: [no] }, two, NOW).filter(x => x.kind === "avoid");
    assert.deepEqual(p.suggest.to, ["contract"]);
  });

  test("an accepted proposal does not hold anything back", () => {
    assert.deepEqual(buildProposals({ ...three, proposals: [said("2026-11-20", { decision: "accepted" })] }, profile, NOW).map(p => p.kind), ["min_fit"]);
  });
});
