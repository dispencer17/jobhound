// Pairing codes: one code, ten minutes, one use, five wrong guesses in total.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { PAIRING_TTL_MS, MAX_WRONG_GUESSES } from "../../src/http/auth.mjs";
import { setup, fakeReq, phoneReq, wrongCodeFor, T0 } from "./auth-helpers.mjs";

const COOKIE = /^jh_session=([0-9a-f]{64}); HttpOnly; SameSite=Lax; Path=\/; Max-Age=31536000$/;
const deviceRows = h => h.db.prepare("SELECT * FROM devices").all();

describe("startPairing", () => {
  test("a 6-digit code as text, good for 10 minutes", t => {
    const h = setup();
    t.after(h.close);
    const started = h.auth.startPairing();
    assert.deepEqual(Object.keys(started), ["code", "expiresAt"]);
    assert.match(started.code, /^\d{6}$/);
    assert.equal(typeof started.code, "string");
    assert.equal(started.expiresAt, "2026-12-08T10:10:00.000Z");
    assert.equal(PAIRING_TTL_MS, 600_000);
    assert.equal(MAX_WRONG_GUESSES, 5);
  });

  test("codes are always 6 digits (leading zeros kept) and not the same one over and over", t => {
    const h = setup();
    t.after(h.close);
    const seen = new Set();
    for (let i = 0; i < 400; i++) {
      const { code } = h.auth.startPairing();
      assert.match(code, /^\d{6}$/);
      seen.add(code);
    }
    assert.ok(seen.size > 390, `400 draws from a million gave only ${seen.size} different codes`);
  });

  test("a new code replaces the earlier one", t => {
    const h = setup();
    t.after(h.close);
    const first = h.auth.startPairing().code;
    let second = h.auth.startPairing().code;
    while (second === first) second = h.auth.startPairing().code;

    const old = h.auth.claimPairing(first, "Old", phoneReq());
    assert.equal(old.ok, false);
    assert.equal(old.status, 403, "the replaced code is just a wrong guess now");
    assert.equal(h.auth.claimPairing(second, "New", phoneReq()).ok, true);
    assert.deepEqual(h.auth.listDevices().map(d => d.name), ["New"]);
  });

  test("a new code starts with a clean count of wrong guesses", t => {
    const h = setup();
    t.after(h.close);
    const first = h.auth.startPairing().code;
    for (let i = 0; i < 4; i++) h.auth.claimPairing(wrongCodeFor(first), "x", phoneReq());
    const second = h.auth.startPairing().code;
    for (let i = 0; i < 4; i++) assert.equal(h.auth.claimPairing(wrongCodeFor(second), "x", phoneReq()).status, 403);
    assert.equal(h.auth.claimPairing(second, "x", phoneReq()).ok, true);
  });
});

describe("claimPairing: the happy path", () => {
  test("the right code creates a device and returns the cookie to set", t => {
    const h = setup();
    t.after(h.close);
    const { code } = h.auth.startPairing();
    const claim = h.auth.claimPairing(code, "Kitchen iPad", phoneReq());

    assert.equal(claim.ok, true);
    assert.deepEqual(Object.keys(claim), ["ok", "device", "setCookie"]);
    assert.equal(claim.device.name, "Kitchen iPad");
    assert.equal(typeof claim.device.id, "string");
    assert.ok(claim.device.id.length >= 16);
    assert.equal(claim.device.created_at, T0);
    assert.equal(claim.device.last_seen_at, null);
    assert.deepEqual(Object.keys(claim.device), ["id", "name", "created_at", "last_seen_at"]);
    assert.match(claim.setCookie, COOKIE);

    const token = COOKIE.exec(claim.setCookie)[1];
    assert.deepEqual(h.auth.classify(phoneReq({ cookie: `jh_session=${token}` })).device, { id: claim.device.id, name: "Kitchen iPad" });
    assert.deepEqual(h.auth.listDevices(), [{ id: claim.device.id, name: "Kitchen iPad", created_at: T0, last_seen_at: T0 }]);
  });

  test("cookie flags: HttpOnly, SameSite=Lax, Path=/, one year; Secure only when the browser used HTTPS", t => {
    const h = setup();
    t.after(h.close);
    const plain = h.auth.claimPairing(h.auth.startPairing().code, "a", phoneReq());
    assert.match(plain.setCookie, COOKIE);
    assert.ok(!/secure/i.test(plain.setCookie));

    const https = h.auth.claimPairing(h.auth.startPairing().code, "b", fakeReq({ host: "my-pc.tail1234.ts.net", proto: "https" }));
    assert.match(https.setCookie, /^jh_session=[0-9a-f]{64}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=31536000; Secure$/);

    const http = h.auth.claimPairing(h.auth.startPairing().code, "c", fakeReq({ proto: "http" }));
    assert.match(http.setCookie, COOKIE);

    const tokens = [plain, https, http].map(c => /=([0-9a-f]{64});/.exec(c.setCookie)[1]);
    assert.equal(new Set(tokens).size, 3, "every device gets its own token");
    assert.equal(new Set(h.auth.listDevices().map(d => d.id)).size, 3);
  });

  test("a code typed with spaces or a dash still works", t => {
    const h = setup();
    t.after(h.close);
    const a = h.auth.startPairing().code;
    assert.equal(h.auth.claimPairing(` ${a.slice(0, 3)} ${a.slice(3)} `, "a", phoneReq()).ok, true);
    const b = h.auth.startPairing().code;
    assert.equal(h.auth.claimPairing(`${b.slice(0, 3)}-${b.slice(3)}`, "b", phoneReq()).ok, true);
  });

  test("the name is tidied, cut to 60 characters, and defaults to Device", t => {
    const h = setup();
    t.after(h.close);
    const nameFor = name => {
      const claim = h.auth.claimPairing(h.auth.startPairing().code, name, phoneReq());
      assert.equal(claim.ok, true);
      return claim.device.name;
    };
    assert.equal(nameFor("  My  phone \n"), "My phone");
    assert.equal(nameFor("x".repeat(100)), "x".repeat(60));
    assert.equal(nameFor(" " + "y".repeat(59) + " zzz"), "y".repeat(59), "no trailing space left by the cut");
    assert.equal(Array.from(nameFor("😀".repeat(80))).length, 60, "counted in whole characters, none cut in half");
    assert.equal(nameFor("tab\tand\u0000nul\u007f"), "tab and nul");
    for (const empty of ["", "   ", "\n\t", undefined, null, 42, {}, ["Pixel"], true]) {
      assert.equal(nameFor(empty), "Device", JSON.stringify(empty));
    }
    assert.equal(nameFor("<b>Bob's</b>"), "<b>Bob's</b>", "stored as given; whoever shows it must escape it");
  });
});

describe("claimPairing: refusals", () => {
  test("no code was started → 410 with what to do", t => {
    const h = setup();
    t.after(h.close);
    const claim = h.auth.claimPairing("123456", "x", phoneReq());
    assert.deepEqual(Object.keys(claim), ["ok", "error", "status"]);
    assert.equal(claim.ok, false);
    assert.equal(claim.status, 410);
    assert.match(claim.error, /new code on the computer/);
    assert.equal(deviceRows(h).length, 0);
  });

  test("a wrong code → 403, and the right one still works afterwards", t => {
    const h = setup();
    t.after(h.close);
    const { code } = h.auth.startPairing();
    const wrong = h.auth.claimPairing(wrongCodeFor(code), "x", phoneReq());
    assert.equal(wrong.ok, false);
    assert.equal(wrong.status, 403);
    assert.match(wrong.error, /isn't right/);
    assert.equal(wrong.setCookie, undefined);
    assert.equal(deviceRows(h).length, 0);
    assert.equal(h.auth.claimPairing(code, "x", phoneReq()).ok, true);
  });

  test("four wrong guesses leave the code alive", t => {
    const h = setup();
    t.after(h.close);
    const { code } = h.auth.startPairing();
    for (let i = 0; i < 4; i++) assert.equal(h.auth.claimPairing(wrongCodeFor(code), "x", phoneReq()).status, 403);
    assert.equal(h.auth.claimPairing(code, "x", phoneReq()).ok, true);
  });

  test("the fifth wrong guess kills the code: 429, and even the right code is refused after that", t => {
    const h = setup();
    t.after(h.close);
    const { code } = h.auth.startPairing();
    const statuses = [];
    for (let i = 0; i < 5; i++) statuses.push(h.auth.claimPairing(wrongCodeFor(code), "x", phoneReq()).status);
    assert.deepEqual(statuses, [403, 403, 403, 403, 429]);

    const right = h.auth.claimPairing(code, "x", phoneReq());
    assert.equal(right.ok, false);
    assert.equal(right.status, 429);
    assert.match(right.error, /new code on the computer/i);
    assert.equal(h.auth.claimPairing(wrongCodeFor(code), "x", phoneReq()).status, 429);
    assert.equal(deviceRows(h).length, 0);

    const fresh = h.auth.startPairing().code;
    assert.equal(h.auth.claimPairing(fresh, "x", phoneReq()).ok, true, "a new code from the computer works");
  });

  test("the five guesses are shared by everyone: different callers do not get five each", t => {
    const h = setup();
    t.after(h.close);
    const { code } = h.auth.startPairing();
    const callers = ["100.90.80.70", "100.90.80.71", "192.168.1.9", "127.0.0.1", "203.0.113.4"];
    const statuses = callers.map(socket => h.auth.claimPairing(wrongCodeFor(code), "x", fakeReq({ socket, host: "100.101.102.103:8787" })).status);
    assert.deepEqual(statuses, [403, 403, 403, 403, 429]);
    assert.equal(h.auth.claimPairing(code, "x", fakeReq({ socket: "100.90.80.99" })).status, 429);
  });

  test("input that is not six digits is not a guess and does not use up a try", t => {
    const h = setup();
    t.after(h.close);
    const { code } = h.auth.startPairing();
    for (const bad of ["", "12345", "1234567", "abcdef", "12345a", "١٢٣٤٥٦", undefined, null, {}, [code], true, 12.5, code + code]) {
      const claim = h.auth.claimPairing(bad, "x", phoneReq());
      assert.equal(claim.status, 400, JSON.stringify(bad));
      assert.match(claim.error, /6-digit code/);
    }
    assert.equal(h.auth.claimPairing(code, "x", phoneReq()).ok, true);
  });

  test("expiry: good until the last millisecond of the 10 minutes, then 410", t => {
    const h = setup();
    t.after(h.close);
    const a = h.auth.startPairing().code;
    h.clock.ms += PAIRING_TTL_MS - 1;
    assert.equal(h.auth.claimPairing(a, "x", phoneReq()).ok, true);

    const b = h.auth.startPairing().code;
    h.clock.ms += PAIRING_TTL_MS;
    const late = h.auth.claimPairing(b, "x", phoneReq());
    assert.equal(late.ok, false);
    assert.equal(late.status, 410);
    assert.match(late.error, /expired/);
    assert.match(late.error, /new code on the computer/);
    h.clock.ms += 24 * 60 * 60 * 1000;
    assert.equal(h.auth.claimPairing(b, "x", phoneReq()).status, 410);
    assert.equal(deviceRows(h).length, 1);
  });

  test("code reuse: a code pairs exactly one device", t => {
    const h = setup();
    t.after(h.close);
    const { code } = h.auth.startPairing();
    assert.equal(h.auth.claimPairing(code, "First", phoneReq()).ok, true);
    const again = h.auth.claimPairing(code, "Second", phoneReq());
    assert.equal(again.ok, false);
    assert.equal(again.status, 410);
    assert.match(again.error, /new code on the computer/);
    assert.deepEqual(h.auth.listDevices().map(d => d.name), ["First"]);
  });

  test("if the device cannot be saved, the code is not used up", t => {
    const h = setup();
    t.after(h.close);
    const { code } = h.auth.startPairing();
    const add = h.store.addDevice;
    h.store.addDevice = () => { throw new Error("disk full"); };
    assert.throws(() => h.auth.claimPairing(code, "x", phoneReq()), /disk full/);
    h.store.addDevice = add;
    assert.equal(h.auth.claimPairing(code, "x", phoneReq()).ok, true);
  });

  test("every refusal is a full sentence a person can act on", t => {
    const h = setup();
    t.after(h.close);
    const errors = [h.auth.claimPairing("123456", "x", phoneReq()).error, h.auth.claimPairing("12", "x", phoneReq()).error];
    const { code } = h.auth.startPairing();
    for (let i = 0; i < 5; i++) errors.push(h.auth.claimPairing(wrongCodeFor(code), "x", phoneReq()).error);
    const b = h.auth.startPairing().code;
    h.clock.ms += PAIRING_TTL_MS;
    errors.push(h.auth.claimPairing(b, "x", phoneReq()).error);
    for (const error of errors) {
      assert.match(error, /^[A-Z].*\.$/s, error);
      assert.ok(!/\b(401|403|410|429|token|hash|cookie|null|undefined)\b/i.test(error), error);
    }
  });
});
