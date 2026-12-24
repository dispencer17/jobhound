// http/util.mjs: the small helpers every route and the auth layer share.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { parseCookies, cookieValues } from "../../src/http/util.mjs";

describe("parseCookies", () => {
  test("reads each name once, the first one sent winning", () => {
    assert.deepEqual({ ...parseCookies("a=1; b=two%20words; a=3") }, { a: "1", b: "two words" });
    assert.deepEqual({ ...parseCookies("") }, {});
    assert.deepEqual({ ...parseCookies(undefined) }, {});
    assert.deepEqual({ ...parseCookies("novalue; =x; c=%E0%A4%A") }, {}, "malformed parts are skipped");
  });

  test("names that exist on every object are cookies like any other", () => {
    const out = parseCookies("constructor=c; toString=t; __proto__=p; hasOwnProperty=h; jh_session=s");
    assert.equal(out.constructor, "c");
    assert.equal(out.toString, "t");
    assert.equal(out.hasOwnProperty, "h");
    assert.equal(Object.hasOwn(out, "__proto__"), true);
    assert.equal(out.__proto__, "p");
    assert.equal(out.jh_session, "s");
  });

  test("an unknown name reads as undefined, never as something inherited", () => {
    const out = parseCookies("jh_session=s");
    assert.equal(out.constructor, undefined);
    assert.equal(out.toString, undefined);
    assert.equal(out.valueOf, undefined);
  });
});

describe("cookieValues", () => {
  test("every value sent under one name, in the order sent, as sent", () => {
    assert.deepEqual(cookieValues("a=1; b=2; a=3;a=4", "a"), ["1", "3", "4"]);
    assert.deepEqual(cookieValues("a=%31; a= x ", "a"), ["%31", "x"], "values are not decoded, only trimmed");
    assert.deepEqual(cookieValues("ab=1; A=2; a =3", "a"), ["3"], "the name must match exactly (spaces around it aside)");
    assert.deepEqual(cookieValues("a=", "a"), [""]);
    assert.deepEqual(cookieValues("a=1=2", "a"), ["1=2"]);
  });

  test("nothing for no header, no name, or a name that is not there", () => {
    for (const [header, name] of [[undefined, "a"], ["", "a"], ["a=1", ""], ["a=1", undefined], ["b=1", "a"], [null, "a"]]) {
      assert.deepEqual(cookieValues(header, name), [], `${header} ${name}`);
    }
  });
});
