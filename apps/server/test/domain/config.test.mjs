// Search tunables and the board roster. The point of these tests is mostly
// what is NOT here: nothing about a database, an API key or a model name —
// and that every tunable can still be set by the same environment variable
// as before, through readConfig(env) and never as a side effect of importing
// the file.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as config from "../../src/domain/config.mjs";
import { readConfig, BOARDS, PACKS, rosterFor } from "../../src/domain/config.mjs";
import { boardByName } from "../../src/domain/boards.mjs";

describe("readConfig", () => {
  test("the defaults", () => {
    assert.deepEqual(readConfig({}), {
      SCHEMA_VERSION: 3, BUBBLE_BAND: 2, DEAD_STRIKES_REQUIRED: 2,
      MAX_EXTRACT: 30, MAX_NEW: 10,
      DISCOVER: true, MAX_DISCOVER_SEARCHES: 12, MAX_DISCOVERED: 20, MAX_DISCOVERED_BOARDS: 40,
      MAX_BLOCKED_CHECKS: 10, MAX_PAGE_CHECKS: 60, MAX_LOCATION_REFRESH: 10, MAX_WORKDAY_REQUESTS: 24
    });
  });

  // The 60 page reads per run used to be a constant in the search
  // pipeline; now it is a tunable like the others, under its own name.
  test("the page reads per run and the location refreshes per run are tunables too", () => {
    const c = readConfig({ MAX_PAGE_CHECKS: "15", MAX_LOCATION_REFRESH: "3" });
    assert.deepEqual([c.MAX_PAGE_CHECKS, c.MAX_LOCATION_REFRESH], [15, 3]);
    assert.deepEqual([readConfig({ MAX_PAGE_CHECKS: "many" }).MAX_PAGE_CHECKS], [60]);
  });

  test("each tunable is overridden by its old environment variable name", () => {
    const c = readConfig({
      BUBBLE_BAND: "3", DEAD_STRIKES_REQUIRED: "4", MAX_EXTRACT_PER_USER: "50", MAX_NEW_PER_USER: "5",
      DISCOVER: "0", MAX_DISCOVER_SEARCHES: "6", MAX_DISCOVERED_PER_USER: "8", MAX_BLOCKED_CHECKS: "2"
    });
    assert.deepEqual([c.BUBBLE_BAND, c.DEAD_STRIKES_REQUIRED, c.MAX_EXTRACT, c.MAX_NEW, c.DISCOVER, c.MAX_DISCOVER_SEARCHES, c.MAX_DISCOVERED, c.MAX_BLOCKED_CHECKS],
      [3, 4, 50, 5, false, 6, 8, 2]);
  });

  test("a value that isn't a number falls back to the default instead of becoming NaN", () => {
    const c = readConfig({ MAX_NEW_PER_USER: "lots", BUBBLE_BAND: "" });
    assert.deepEqual([c.MAX_NEW, c.BUBBLE_BAND], [10, 2]);
  });

  test("the named exports are the defaults", () => {
    const c = readConfig({});
    for (const k of Object.keys(c)) assert.deepEqual(config[k], c[k], k);
  });

  // Nothing in the server reads its surroundings at import time. Imported in a
  // process whose environment sets every tunable, the module still exports the
  // defaults — the environment is only ever read through readConfig(env).
  test("importing the module does not read the environment", () => {
    const file = fileURLToPath(new URL("../../src/domain/config.mjs", import.meta.url));
    const script = `import(${JSON.stringify(pathToFileURL(file).href)}).then(m => console.log(JSON.stringify([m.BUBBLE_BAND, m.DEAD_STRIKES_REQUIRED, m.MAX_NEW, m.DISCOVER, m.readConfig(process.env).MAX_NEW])))`;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, BUBBLE_BAND: "9", DEAD_STRIKES_REQUIRED: "9", MAX_NEW_PER_USER: "9", DISCOVER: "0" }, encoding: "utf8"
    });
    assert.deepEqual(JSON.parse(out), [2, 2, 10, true, 9]);
  });
});

describe("nothing provider-specific lives here", () => {
  test("no Supabase, API key or model exports", () => {
    const names = Object.keys(config).join(" ");
    assert.doesNotMatch(names, /SUPABASE|SERVICE_KEY|ANTHROPIC|MODEL|EFFORT|FALLBACK|assertConfig|KILL|MAX_USERS|BATCH/);
  });

  test("the source names no model or vendor", () => {
    const src = readFileSync(fileURLToPath(new URL("../../src/domain/config.mjs", import.meta.url)), "utf8");
    assert.doesNotMatch(src, /claude|sonnet|opus|haiku|anthropic|supabase|gpt|gemini/i);
  });
});

describe("the board roster", () => {
  test("every entry names a readable board type and an employer", () => {
    const types = new Set(["greenhouse", "lever", "ashby", "smartrecruiters", "workday", "jazzhr"]);
    for (const b of BOARDS) {
      assert.ok(types.has(b.type), `${b.name}: type ${b.type}`);
      assert.ok(b.name && (b.token || (b.tenant && b.site)), JSON.stringify(b));
      assert.ok(Number.isFinite(b.expectMin), `${b.name}: expectMin`);
    }
  });

  test("no board is listed twice", () => {
    const keys = BOARDS.map(b => `${b.type}:${b.token || b.tenant}`);
    assert.equal(new Set(keys).size, keys.length);
  });

  // The whole roster is checked in one pass, so every row carries the date of
  // that pass. A row with no date, or an older one, was never re-read: it may
  // point at a board that has moved, which reads as "no openings".
  test("every row was verified, all on the same date", () => {
    const dates = new Set(BOARDS.map(b => b.verified));
    assert.equal(dates.size, 1, [...dates].join(", "));
    const [date] = dates;
    assert.match(String(date), /^\d{4}-\d{2}-\d{2}$/);
    // A board read in full has a floor; a Workday read is a search by the
    // user's own titles, where finding nothing is an answer, so it has none.
    for (const b of BOARDS) {
      if (b.type === "workday") assert.equal(b.expectMin, 0, `${b.name}: a searched read has no floor`);
      else assert.ok(b.expectMin >= 1, `${b.name}: expectMin`);
    }
  });

  test("rows are grouped by pack, in the order of PACKS", () => {
    const order = PACKS.map(p => p.id);
    const seen = BOARDS.map(b => b.pack).filter((id, i, all) => i === 0 || all[i - 1] !== id);
    assert.deepEqual(seen, order);
  });

  // Without the flag, a board that lists jobs worldwide offers the user roles
  // on other continents.
  test("the boards that list jobs worldwide are flagged global", () => {
    assert.deepEqual(BOARDS.filter(b => b.global).map(b => `${b.type}:${b.token}`).sort(),
      ["greenhouse:asm", "greenhouse:crunchyroll", "greenhouse:hellofresh", "greenhouse:riotgames"]);
  });
});

// The built-in employers are starter packs a user
// chooses in setup. A new user starts with none; the search reads only the
// rows of the packs chosen (rosterFor), and a lookup by employer name still
// searches every row.
describe("starter packs", () => {
  test("every pack is { id, label } with a plain field name, once each, and cannot be changed", () => {
    assert.ok(PACKS.length >= 2);
    const ids = PACKS.map(p => p.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const p of PACKS) {
      assert.deepEqual(Object.keys(p).sort(), ["id", "label"]);
      assert.match(p.id, /^[a-z][a-z0-9-]{1,31}$/, p.id);
      // A field a person would name, written out: no acronyms, no "&".
      assert.match(p.label, /^[A-Z][a-z]+(?:[ ,]+[a-z]+)*$/, p.label);
      assert.ok(p.label.length <= 60, p.label);
      assert.ok(Object.isFrozen(p), p.id);
    }
    assert.ok(Object.isFrozen(PACKS));
  });

  // The packs serve people in any field, so none leads the list by being first.
  test("packs are listed alphabetically by label", () => {
    const labels = PACKS.map(p => p.label);
    assert.deepEqual(labels, [...labels].sort((a, b) => a.localeCompare(b, "en")));
  });

  test("every built-in board belongs to exactly one pack, and every pack has employers", () => {
    const ids = new Set(PACKS.map(p => p.id));
    for (const b of BOARDS) assert.ok(ids.has(b.pack), `${b.name}: pack ${b.pack}`);
    for (const p of PACKS) assert.ok(BOARDS.some(b => b.pack === p.id), `${p.id} has no employers`);
  });

  test("the roster is only the chosen packs' boards, in roster order", () => {
    const [first, second] = PACKS.map(p => p.id);
    assert.deepEqual(rosterFor({ packs: [] }), []);
    assert.deepEqual(rosterFor({ packs: [first] }), BOARDS.filter(b => b.pack === first));
    assert.deepEqual(rosterFor({ packs: [second, first] }), BOARDS.filter(b => b.pack === first || b.pack === second));
    assert.deepEqual(rosterFor({ packs: PACKS.map(p => p.id) }), BOARDS);
    // The rows are the roster's own, not copies: boards.mjs matches on them.
    assert.equal(rosterFor({ packs: [first] })[0], BOARDS.find(b => b.pack === first));
  });

  test("a pack nobody knows, or a damaged setup, adds nothing and throws nothing", () => {
    for (const setup of [undefined, null, 5, "chips", [], {}, { packs: "chips" }, { packs: [5, null] }, { packs: ["no-such-pack"] }]) {
      assert.deepEqual(rosterFor(setup), [], JSON.stringify(setup));
    }
  });

  test("works on another roster too; a row with no pack is never chosen", () => {
    const own = [
      { type: "lever", token: "a", name: "A", pack: "alpha" },
      { type: "lever", token: "b", name: "B" },
      { type: "lever", token: "c", name: "C", pack: "beta" }
    ];
    assert.deepEqual(rosterFor({ packs: ["alpha", "beta"] }, own).map(b => b.name), ["A", "C"]);
    assert.deepEqual(rosterFor({ packs: ["alpha"] }, null), []);
  });

  test("a lookup by employer name still finds every built-in board, chosen or not", () => {
    for (const b of BOARDS) assert.equal(boardByName(b.name), b, b.name);
  });
});
