// The setup row end to end, against the real app with its real sign-in and
// phone pairing: the computer saves it, every open window and paired phone
// hears about it on the live feed like any other setting, and a phone can
// read it and the catalogue but not change it.
//
// Run: node --test "apps/server/test/integration/setup.test.mjs"
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { boot, openFeed, PHONE_TAILNET } from "./helpers.mjs";
import { checkSetup } from "../../src/domain/setup.mjs";

const gym = { key: "gym", kind: "place", label: " Climbing gym ", look_for: "the nearest indoor climbing gym", reach: "town" };

async function pairPhone(h) {
  const start = await h.post("/api/pair/start", {});
  assert.equal(start.status, 200, start.text);
  const headers = { host: `${PHONE_TAILNET}:${h.port}` };
  const claim = await h.phone("POST", "/api/pair/claim", { headers, json: { code: start.json.code, name: "Test phone" } });
  assert.equal(claim.status, 200, claim.text);
  const cookie = [].concat(claim.headers["set-cookie"]).find(c => /^jh_session=/.test(c)).split(";")[0];
  return { ...headers, cookie };
}

describe("the setup row in the real app", () => {
  test("a save on the computer reaches every open window and paired phone as a setting event, normalised", async () => {
    const h = await boot();
    let computer, phoneFeed;
    try {
      const phone = await pairPhone(h);
      computer = await h.feed();
      phoneFeed = await openFeed(h.phonePort, { headers: phone });
      await computer.next("hello");
      await phoneFeed.next("hello");

      const sent = { housing: { bedrooms: 2, tenure: "rent" }, off: ["airport"], custom: [gym] };
      const put = await h.put("/api/settings/setup", { payload: sent });
      assert.equal(put.status, 200, put.text);
      const stored = checkSetup(sent).setup;
      assert.equal(stored.custom[0].label, "Climbing gym");
      assert.deepEqual(put.json.row.payload, stored);

      const seen = await computer.next("setting", d => d.key === "setup");
      assert.deepEqual(seen.data, put.json.row);
      const heard = await phoneFeed.next("setting", d => d.key === "setup");
      assert.deepEqual(heard.data, put.json.row, "a phone hears the whole row: nothing in it is the computer's alone");

      // A refused save is not news.
      const bad = await h.put("/api/settings/setup", { payload: { ...sent, housing: { bedrooms: 9 } } });
      assert.equal(bad.status, 400);
      assert.match(bad.json.error, /^Bedrooms must be a whole number from 1 to 5/);
      const later = await h.put("/api/settings/agent", { payload: { enabled: false } });
      assert.equal(later.status, 200);
      await computer.next("setting", d => d.key === "agent");
      assert.equal(computer.events.filter(e => e.event === "setting" && e.data?.key === "setup").length, 1);
    } finally {
      computer?.close();
      phoneFeed?.close();
      await h.cleanup();
    }
  });

  test("a paired phone reads the setup and the catalogue, and is refused when it tries to change the setup", async () => {
    const h = await boot();
    try {
      const phone = await pairPhone(h);
      await h.put("/api/settings/setup", { payload: { custom: [gym] } });
      const before = (await h.get("/api/settings/setup")).json.row;

      const read = await h.phone("GET", "/api/settings/setup", { headers: phone });
      assert.equal(read.status, 200);
      assert.deepEqual(read.json.row, before);

      const catalog = await h.phone("GET", "/api/setup/catalog", { headers: phone });
      assert.equal(catalog.status, 200);
      assert.ok(catalog.json.factors.some(f => f.key === "comp"));
      assert.ok(catalog.json.packs.length >= 2);

      const write = await h.phone("PUT", "/api/settings/setup", { headers: phone, json: { payload: { done: true } } });
      assert.equal(write.status, 403);
      assert.match(write.json.error, /only be changed on the computer/);
      assert.deepEqual((await h.get("/api/settings/setup")).json.row, before);

      // A stranger gets neither.
      assert.equal((await h.phone("GET", "/api/setup/catalog")).status, 401);
      assert.equal((await h.phone("GET", "/api/settings/setup")).status, 401);
    } finally { await h.cleanup(); }
  });
});
