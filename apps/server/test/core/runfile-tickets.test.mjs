// core/runfile.mjs: what else the run secret makes besides the proof. The run
// id binds a program's header to one run of the server; a ticket lets one
// browser in through GET /open/<ticket>, once, for a short time. Both are made
// with the secret in run.json, which is new on every start, so a restart ends
// every ticket made before it.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  runIdFor, openTicketFor, parseTicket, createTicketBook, createRunFile, proofFor, readRunFile, MAX_TICKET_LIFE_MS
} from "../../src/core/runfile.mjs";

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
const newDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "jh-ticket-")); dirs.push(d); return d; };

const S = "deb75be9d2be4f36a922d7b3d88225993961cb2fb89e5e506c7714228c4cf64f";
const NONCE = "0123456789abcdef0123456789abcdef";
const mac = (secret, text) => crypto.createHmac("sha256", Buffer.from(secret, "hex")).update(text, "ascii").digest("hex");

describe("the run id", () => {
  test("is mac(S, 'job-hound run 1'), and nothing for a secret that is not one", () => {
    assert.equal(runIdFor(S), "7f662c706fbb69bae69fb2857121b7fa41a973ad61bae01604a0fbdc885711b4");
    assert.equal(runIdFor(S), mac(S, "job-hound run 1"));
    for (const bad of [undefined, null, "", S.toUpperCase(), S.slice(1), `${S}0`, 42, Buffer.from(S, "hex")]) {
      assert.equal(runIdFor(bad), null, String(bad));
    }
  });

  test("no proof, whoever asks for it, is ever the run id or a ticket's mac: those texts hold characters that are not hex digits", () => {
    // A proof is made only for a nonce of hex digits.
    assert.equal(proofFor(S, "job-hound run 1"), null);
    assert.equal(proofFor(S, `job-hound open 1|1797508860000|${NONCE}`), null);
  });
});

describe("tickets", () => {
  test("a ticket is 1.<expires>.<nonce>.<mac(S, 'job-hound open 1|<expires>|<nonce>')>", () => {
    assert.equal(openTicketFor(S, 1797508860000, NONCE),
      "1.1797508860000.0123456789abcdef0123456789abcdef.a51c2959d8634446166c376f66d2628026ece20f58ac9a5bca04c60a9bdc5126");
  });

  test("a ticket is made only from a usable secret, a whole number of milliseconds and a 32-digit lowercase nonce", () => {
    for (const [secret, expires, nonce] of [
      ["", 1797508860000, NONCE], [S.toUpperCase(), 1797508860000, NONCE],
      [S, 1797508860000.5, NONCE], [S, -1, NONCE], [S, 0, NONCE], [S, 999_999_999_999, NONCE], [S, 10 ** 16, NONCE], [S, "1797508860000", NONCE],
      [S, 1797508860000, NONCE.toUpperCase()], [S, 1797508860000, NONCE.slice(1)], [S, 1797508860000, `${NONCE}0`], [S, 1797508860000, undefined]
    ]) {
      assert.equal(openTicketFor(secret, expires, nonce), null, `${secret.slice?.(0, 4)} ${expires} ${nonce}`);
    }
  });

  test("parseTicket gives the parts of a ticket that matches the pattern, and null for anything else", () => {
    const t = openTicketFor(S, 1797508860000, NONCE);
    assert.deepEqual(parseTicket(t), { expires: 1797508860000, nonce: NONCE, mac: t.split(".")[3] });
    for (const bad of [undefined, null, 7, "", "1", `2${t.slice(1)}`, `${t}.`, ` ${t}`, `${t} `, t.toUpperCase(), t.replace("1797508860000", "01797508860000"),
      t.replace("1797508860000", "999999999999"), t.replace("1797508860000", "12345678901234567")]) {
      assert.equal(parseTicket(bad), null, JSON.stringify(bad));
    }
  });
});

describe("the ticket book: one use each, for a short time", () => {
  const book = (start = 1797508800000) => {
    const clock = { ms: start };
    const b = createTicketBook({ mac: (expires, nonce) => mac(S, `job-hound open 1|${expires}|${nonce}`), clock: () => clock.ms });
    return { b, clock, ticket: (life, nonce = crypto.randomBytes(16).toString("hex")) => openTicketFor(S, clock.ms + life, nonce) };
  };

  test("a good ticket works once; the second time it is used", () => {
    const { b, ticket } = book();
    const t = ticket(60_000);
    assert.deepEqual(b.redeem(t), { ok: true });
    assert.deepEqual(b.redeem(t), { ok: false, why: "used" });
  });

  test("it works until the moment it expires, and not after", () => {
    const { b, clock, ticket } = book();
    const t = ticket(60_000);
    clock.ms += 60_000;
    assert.deepEqual(b.redeem(t), { ok: true }, "now = expires still counts");
    const late = ticket(60_000);
    clock.ms += 60_001;
    assert.deepEqual(b.redeem(late), { ok: false, why: "expired" });
  });

  test("a ticket that would live longer than ten minutes and five seconds is refused", () => {
    assert.equal(MAX_TICKET_LIFE_MS, 605_000);
    const { b, ticket } = book();
    assert.deepEqual(b.redeem(ticket(605_000)), { ok: true });
    assert.deepEqual(b.redeem(ticket(605_001)), { ok: false, why: "bad" });
    assert.deepEqual(b.redeem(ticket(24 * 3600_000)), { ok: false, why: "bad" });
  });

  test("a ticket made with another secret, or changed in any part, is bad; rubbish is bad and never stored", () => {
    const { b, clock } = book();
    const other = openTicketFor("00".repeat(32), clock.ms + 60_000, NONCE);
    assert.deepEqual(b.redeem(other), { ok: false, why: "bad" });
    const good = openTicketFor(S, clock.ms + 60_000, NONCE);
    const [, e, n, m] = good.split(".");
    for (const changed of [`1.${Number(e) + 1}.${n}.${m}`, `1.${e}.${n.replace(/^0/, "1")}.${m}`, `1.${e}.${n}.${m.replace(/.$/, c => (c === "0" ? "1" : "0"))}`, "nonsense", "", null]) {
      assert.deepEqual(b.redeem(changed), { ok: false, why: "bad" }, String(changed));
    }
    // None of those used the good ticket's nonce up.
    assert.deepEqual(b.redeem(good), { ok: true });
  });

  test("the order of the checks: pattern, time, mac, then whether it was used", () => {
    const { b, clock } = book();
    // A forged ticket that has also run out reads as expired: the time is
    // checked before any mac is made.
    const forgedLate = `1.${clock.ms - 1}.${NONCE}.${"0".repeat(64)}`;
    assert.deepEqual(b.redeem(forgedLate), { ok: false, why: "expired" });
    // A forged ticket with a nonce that was used reads as bad, not used.
    const t = openTicketFor(S, clock.ms + 60_000, NONCE);
    assert.deepEqual(b.redeem(t), { ok: true });
    assert.deepEqual(b.redeem(`1.${clock.ms + 60_000}.${NONCE}.${"0".repeat(64)}`), { ok: false, why: "bad" });
  });

  test("a used ticket is remembered until it expires, then forgotten; at a thousand live ones a new one waits", () => {
    const { b, clock, ticket } = book();
    for (let i = 0; i < 1000; i++) assert.deepEqual(b.redeem(ticket(60_000)), { ok: true }, `#${i}`);
    assert.equal(b.size(), 1000);
    assert.deepEqual(b.redeem(ticket(60_000)), { ok: false, why: "bad" }, "the thousand-and-first is refused while the others live");
    clock.ms += 60_001;
    assert.deepEqual(b.redeem(ticket(60_000)), { ok: true }, "a minute later there is room again");
    assert.equal(b.size(), 1);
  });

  test("the book reads the computer's own clock when none is given", () => {
    const b = createTicketBook({ mac: (expires, nonce) => mac(S, `job-hound open 1|${expires}|${nonce}`) });
    assert.deepEqual(b.redeem(openTicketFor(S, Date.now() + 60_000, NONCE)), { ok: true });
    assert.deepEqual(b.redeem(openTicketFor(S, Date.now() - 1, NONCE.replace(/^0/, "1"))), { ok: false, why: "expired" });
  });

  test("a book needs the mac function", () => {
    assert.throws(() => createTicketBook({}), /mac/);
    assert.throws(() => createTicketBook(), /mac/);
  });
});

describe("the claim's run id and tickets", () => {
  test("runId, openMac and openTicket use the secret run.json holds, which stays in the closure", async () => {
    const root = newDir();
    const claim = createRunFile(root);
    await claim.write(4321);
    const { secret } = readRunFile(root);
    assert.equal(claim.runId(), runIdFor(secret));
    assert.equal(claim.openMac(1797508860000, NONCE), mac(secret, `job-hound open 1|1797508860000|${NONCE}`));
    assert.equal(claim.openMac(1797508860000, "nope"), null);
    const before = Date.now();
    const t = claim.openTicket(60_000);
    const parsed = parseTicket(t);
    assert.ok(parsed, t);
    assert.ok(parsed.expires >= before + 60_000 && parsed.expires <= Date.now() + 60_000, String(parsed.expires));
    assert.equal(openTicketFor(secret, parsed.expires, parsed.nonce), t);
    assert.notEqual(claim.openTicket(60_000), claim.openTicket(60_000), "a new nonce each time");
    assert.equal(claim.openTicket(0), null);
    assert.equal(claim.openTicket(605_001), null, "no ticket outlives what the book accepts");
    for (const shown of [JSON.stringify(claim), Object.keys(claim).join(" "), String(claim.runId)]) assert.ok(!shown.includes(secret));
    claim.remove();
  });

  test("a restart is a new secret: a ticket from the first run is no good to the next", async () => {
    const root = newDir();
    const first = createRunFile(root);
    const second = createRunFile(root);
    const t = first.openTicket(60_000);
    const book = createTicketBook({ mac: second.openMac });
    assert.deepEqual(book.redeem(t), { ok: false, why: "bad" });
    assert.notEqual(first.runId(), second.runId());
  });

  test("the hold makes the data folder private on macOS and Linux (0700)", { skip: process.platform === "win32" && "Windows: modes do not apply" }, async () => {
    const root = path.join(newDir(), "made-by-the-claim");
    const claim = createRunFile(root);
    assert.equal(await claim.claim(), null);
    assert.equal(fs.statSync(root).mode & 0o777, 0o700);
    claim.remove();
  });
});
