// The clock the domain modules are handed — run with:
//   node --test apps/server/test/domain/clock.test.mjs
//
// Every time-dependent rule here (is a search due? is a deprecated role still
// inside its 60 days? how long has this sat in review?) is a comparison against
// this value. A clock that came back NaN would make every one of them quietly
// false: no search ever due, nothing ever re-checked, and no error anywhere.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { toMs, utcDay, isoNow } from "../../src/domain/clock.mjs";
import { isDue } from "../../src/domain/search-prompts.mjs";
import { shouldRecheck } from "../../src/domain/lanes.mjs";

const AT = Date.parse("2026-12-08T03:30:00Z");

describe("toMs", () => {
  test("milliseconds, a Date, the server's () => Date, or an ISO string — all the same instant", () => {
    for (const now of [AT, new Date(AT), () => new Date(AT), () => AT, "2026-12-08T03:30:00Z"]) assert.equal(toMs(now), AT);
  });

  test("nothing passed → the wall clock", () => {
    const before = Date.now();
    const got = toMs();
    assert.ok(got >= before && got <= Date.now());
  });

  test("a clock that isn't one (an invalid Date, NaN, nonsense) is the wall clock, never NaN", () => {
    for (const bad of [new Date("not a date"), NaN, "yesterday-ish", {}, null, () => new Date(NaN)]) {
      assert.ok(Number.isFinite(toMs(bad)), String(bad));
    }
  });
});

describe("the day is the UTC day", () => {
  // 9:30pm on the 7th in Kansas City is already the 8th in UTC — and the 8th is what
  // the app stamps on what it writes at that moment.
  test("utcDay and isoNow", () => {
    assert.equal(utcDay(AT), "2026-12-08");
    assert.equal(utcDay(new Date("2026-12-07T23:59:59Z")), "2026-12-07");
    assert.equal(isoNow(() => new Date(AT)), "2026-12-08T03:30:00.000Z");
  });
});

describe("a broken clock or a broken stamp never switches a rule off", () => {
  test("isDue with an invalid Date for a clock still answers from the wall clock", () => {
    assert.equal(isDue({ last_run: "2020-01-01T00:00:00Z" }, new Date(NaN)), true);
  });

  // "Never run" and "ran at a time nobody can read" are the same thing to a
  // scheduler. Read as a date, garbage is NaN, NaN >= 6 is false, and the
  // search is never due again.
  test("isDue: a last_run that can't be read as a date counts as never run", () => {
    assert.equal(isDue({ last_run: "garbage" }, AT), true);
    assert.equal(isDue({ last_run: "garbage", cadence: "biweekly" }, AT), true);
    assert.equal(isDue({ last_run: "garbage", cadence: "daily" }, AT), true);
  });

  test("shouldRecheck with an invalid Date for a clock still applies the 60 days", () => {
    const old = { link: "https://x.test/1", listing: "deprecated", updated_at: "2020-01-01T00:00:00Z" };
    const recent = { ...old, updated_at: new Date(Date.now() - 5 * 86400000).toISOString() };
    assert.equal(shouldRecheck(old, new Date(NaN)), false);
    assert.equal(shouldRecheck(recent, new Date(NaN)), true);
  });
});
