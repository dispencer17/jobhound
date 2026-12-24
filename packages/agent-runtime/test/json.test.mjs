import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  extractJSON,
  extractJSONCandidates,
  extractJSONForSchema,
  validateJsonSchema,
  assertSchemaSupported,
  findUnsupportedSchemaKeywords,
  buildRepairPrompt,
  S
} from "../src/index.mjs";

describe("extractJSON", () => {
  it("parses raw JSON directly", () => {
    assert.deepEqual(extractJSON('{"a": 1, "b": "hi"}'), { a: 1, b: "hi" });
  });

  it("extracts JSON from markdown code fences", () => {
    const raw = 'Sure! Here you go:\n```json\n{"score": 8, "ok": true}\n```\nHope that helps.';
    assert.deepEqual(extractJSON(raw), { score: 8, ok: true });
  });

  it("extracts balanced JSON surrounded by prose with braces inside strings", () => {
    const raw = 'Note: use {braces} carefully.\nResult: {"note": "use {braces} safely", "items": [1, 2]} done.';
    assert.deepEqual(extractJSON(raw), { note: "use {braces} safely", items: [1, 2] });
  });

  it("throws on empty or non-JSON text", () => {
    assert.throws(() => extractJSON(""), /empty/i);
    assert.throws(() => extractJSON("no json here"), /no valid JSON/i);
  });

  it("the final answer wins over an earlier, longer draft", () => {
    const raw = 'Draft: {"score": 3, "why": "first guess before reading the posting"}\nAfter research, final: {"score": 8, "why": "fits"}';
    assert.deepEqual(extractJSON(raw), { score: 8, why: "fits" });
  });

  it("an echoed schema before the answer does not beat the answer", () => {
    const raw = 'The schema is {"type":"object","properties":{"picked":{"type":"string"}},"required":["picked"],"additionalProperties":false}. My answer: {"picked":"x"}';
    assert.deepEqual(extractJSON(raw), { picked: "x" });
  });

  it("footnote markers like [1] are not mistaken for the answer", () => {
    assert.deepEqual(extractJSON('I searched the web [1][2].\n{"score": 8}\nSources: [1] and [2]'), { score: 8 });
    // ...but a list of numbers that is the only JSON there is, is the answer.
    assert.deepEqual(extractJSON("The ids are [3, 5, 8]"), [3, 5, 8]);
  });

  it("candidates are listed in document order, top level only", () => {
    const raw = 'a {"x": {"inner": [1, 2]}} b ```json\n{"y": 2}\n``` c [true]';
    const list = extractJSONCandidates(raw);
    assert.deepEqual(list.map(c => c.value), [{ x: { inner: [1, 2] } }, { y: 2 }, [true]]);
    assert.deepEqual(list.map(c => c.source), ["span", "fence", "span"]);
    assert.ok(list[0].start < list[1].start && list[1].start < list[2].start);
    assert.deepEqual(extractJSONCandidates(""), []);
    assert.deepEqual(extractJSONCandidates("prose only"), []);
  });

  it("a piece of a broken answer is never returned as the answer", () => {
    // A trailing comma: the whole value does not parse, so nothing inside it counts.
    assert.throws(() => extractJSON('{"a": 1, "b": {"c": 2},}'), /no valid JSON.*malformed/i);
    // Cut off part-way: the complete objects inside are pieces, not answers.
    assert.throws(() => extractJSON('{"results": [{"score": 1}, {"score": 2}, {"sco'), /no valid JSON.*cut off/i);
    assert.deepEqual(extractJSONCandidates('[{"score": 1}, {"score": 2}, {"sco'), []);
    assert.deepEqual(extractJSONCandidates('```json\n{"list": [{"a": 1},]}\n```'), []);
  });

  it("a broken draft does not hide a complete answer after it", () => {
    assert.deepEqual(extractJSON('Draft: {"score": 3,} Final: {"score": 8}'), { score: 8 });
    // Brackets in ordinary prose are not JSON and hide nothing, closed or not.
    assert.deepEqual(extractJSON('I read [the posting and {some notes. Result: {"score": 8}'), { score: 8 });
    assert.deepEqual(extractJSON('He wrote "see {this} and [that" then {"score": 8}'), { score: 8 });
  });
});

describe("extractJSONForSchema: the last value that VALIDATES", () => {
  const schema = S.obj({ real: S.bool() });

  it("an example block after the answer does not replace the answer", () => {
    const raw = '```json\n{"real":true}\n```\nYou can post it like:\n```json\n{"example":true}\n```';
    assert.deepEqual(extractJSONForSchema(raw, schema), { ok: true, found: true, value: { real: true }, errors: [] });
  });

  it("of two valid values the later one is the answer", () => {
    const raw = 'Draft {"real": false}. On reflection: {"real": true}';
    assert.deepEqual(extractJSONForSchema(raw, schema).value, { real: true });
  });

  it("a stray citation plus a cut-off answer is reported as cut off, not as 'got array'", () => {
    const res = extractJSONForSchema('See [1] for details. {"real": tru', schema);
    assert.equal(res.ok, false);
    assert.equal(res.found, false, "there is no complete answer to correct");
    assert.match(res.errors[0], /cut off/);
  });

  it("a piece of a cut-off or malformed answer is not accepted even when it fits the schema", () => {
    const item = S.obj({ score: S.int(), why: S.str() });
    const cut = extractJSONForSchema('{"results":[{"score":1,"why":"a"},{"score":2,"why":"b"},{"score":', item);
    assert.deepEqual({ ok: cut.ok, found: cut.found, value: cut.value }, { ok: false, found: false, value: undefined });
    assert.match(cut.errors[0], /cut off/);

    // All of it is there but it does not parse: found, so a repair can fix it in place.
    const comma = extractJSONForSchema('{"score": 8, "why": "fits",}', item);
    assert.deepEqual({ ok: comma.ok, found: comma.found }, { ok: false, found: true });
    assert.match(comma.errors[0], /malformed/);
    const nested = extractJSONForSchema('{"best": {"score": 8, "why": "fits"}, "others": [],}', item);
    assert.equal(nested.ok, false);

    // A complete answer after a broken draft is still the answer.
    const later = extractJSONForSchema('Draft {"score": 1, "why": "x",} then {"score": 8, "why": "fits"}', item);
    assert.deepEqual(later.value, { score: 8, why: "fits" });
    // A complete but wrong value AFTER the broken one is what gets reported.
    const wrong = extractJSONForSchema('{"score": 1,} then {"score": "eight", "why": "fits"}', item);
    assert.equal(wrong.found, true);
    assert.match(wrong.errors[0], /expected integer, got string/);
  });

  it("with an array schema, a footnote marker after the answer is not taken for the answer", () => {
    // "[1]" validates against an array-of-integers schema, so "last value that
    // validates" alone would pick the footnote.
    const ids = S.arr(S.int());
    assert.deepEqual(extractJSONForSchema("The ids are [3, 5, 8, 13, 21]. Source: [1]", ids).value, [3, 5, 8, 13, 21]);
    assert.deepEqual(extractJSONForSchema('Picked: ["a", "b"] [2]', S.arr(S.str())).value, ["a", "b"]);
    // When the footnote-shaped value is all there is, it is still the answer.
    assert.deepEqual(extractJSONForSchema("[1]", ids).value, [1]);
  });

  it("says so when there is nothing to check", () => {
    assert.deepEqual(extractJSONForSchema("", schema), { ok: false, found: false, value: undefined, errors: ["the response was empty"] });
    assert.equal(extractJSONForSchema("I could not find it.", schema).found, false);
    // The literal null is a JSON value; it is found and judged against the schema.
    const nul = extractJSONForSchema("null", schema);
    assert.equal(nul.found, true);
    assert.match(nul.errors[0], /expected object, got null/);
  });
});

describe("validateJsonSchema", () => {
  const schema = S.obj({
    title: S.str(),
    score: S.num(),
    verdict: S.enumOf(["strong", "weak"]),
    tags: S.arr(S.str()),
    salary: S.nullable(S.str())
  });

  it("accepts a conforming object", () => {
    const r = validateJsonSchema({
      title: "Process Engineer",
      score: 8,
      verdict: "strong",
      tags: ["CNC", "HVAC"],
      salary: null
    }, schema);
    assert.equal(r.ok, true);
    assert.deepEqual(r.errors, []);
  });

  it("reports missing required properties, enum mismatches, bad item types, and extra fields", () => {
    const r = validateJsonSchema({
      title: "Process Engineer",
      score: "not a number",
      verdict: "amazing",
      tags: ["CNC", 42],
      extraField: true
    }, schema);
    assert.equal(r.ok, false);
    assert.ok(r.errors.some(e => e.includes("$.salary: missing required")));
    assert.ok(r.errors.some(e => e.includes("$.score: expected number")));
    assert.ok(r.errors.some(e => e.includes("$.verdict: value")));
    assert.ok(r.errors.some(e => e.includes("$.tags[1]: expected string")));
    assert.ok(r.errors.some(e => e.includes("$.extraField: unexpected property")));
  });

  const bad = (value, sch, pattern) => {
    const r = validateJsonSchema(value, sch);
    assert.equal(r.ok, false, `expected ${JSON.stringify(value)} to be rejected`);
    if (pattern) assert.match(r.errors.join("; "), pattern);
  };
  const good = (value, sch) => assert.deepEqual(validateJsonSchema(value, sch), { ok: true, errors: [] });

  it("number bounds are enforced (a 1-10 score cannot be 99)", () => {
    const score = { type: "integer", minimum: 1, maximum: 10 };
    good(1, score); good(10, score);
    bad(99, score, /above the maximum 10/);
    bad(0, score, /below the minimum 1/);
    bad(1, { type: "number", exclusiveMinimum: 1 }, /must be above 1/);
    bad(5, { type: "number", exclusiveMaximum: 5 }, /must be below 5/);
    good(0.3, { type: "number", multipleOf: 0.1 });
    bad(7, { type: "integer", multipleOf: 5 }, /multiple of 5/);
  });

  it("array and string sizes are enforced", () => {
    const tags = { type: "array", items: { type: "string" }, minItems: 1, maxItems: 3 };
    good(["a"], tags);
    bad([], tags, /at least 1/);
    bad(["a", "b", "c", "d", "e"], tags, /at most 3/);
    bad(["a", "a"], { type: "array", uniqueItems: true }, /repeats/);
    bad("", { type: "string", minLength: 1 }, /shorter than 1/);
    bad("abcdef", { type: "string", maxLength: 3 }, /longer than 3/);
    good("2026-12-08", { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" });
    bad("8 Dec", { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" }, /pattern/);
    bad({}, { type: "object", minProperties: 1 }, /at least 1/);
  });

  it("const, and enum members that are objects or arrays", () => {
    good("yes", { const: "yes" });
    bad("nope", { const: "yes" }, /must be exactly "yes"/);
    good({ a: 1 }, { enum: [{ a: 1 }, [1, 2]] });
    good([1, 2], { enum: [{ a: 1 }, [1, 2]] });
    bad({ a: 2 }, { enum: [{ a: 1 }] }, /not in enum/);
    good({ b: 2, a: 1 }, { const: { a: 1, b: 2 } });
  });

  it("anyOf / oneOf / allOf / not and tuple prefixItems", () => {
    const strOrNull = { anyOf: [{ type: "string" }, { type: "null" }] };
    good("x", strOrNull); good(null, strOrNull);
    bad(12345, strOrNull, /none of the 2 allowed shapes/);
    const one = { oneOf: [{ type: "number", minimum: 5 }, { type: "number", maximum: 7 }] };
    good(3, one);
    bad(6, one, /exactly one/);
    bad(3, { allOf: [{ type: "number" }, { minimum: 5 }] }, /below the minimum/);
    bad("x", { not: { type: "string" } }, /not allowed/);
    const tuple = { type: "array", prefixItems: [{ type: "string" }, { type: "number" }], items: false };
    good(["a", 1], tuple);
    bad([1, "a"], tuple, /\$\[0\]: expected string/);
    bad(["a", 1, true], tuple, /no value is allowed/);
  });

  it("a keyword the validator cannot enforce is refused loudly, never skipped", () => {
    const refused = [
      [{ $ref: "#/$defs/x", $defs: { x: { type: "string" } } }, /\$ref/],
      [{ type: "object", patternProperties: { "^x": { type: "string" } } }, /patternProperties/],
      [{ type: "object", properties: { a: { type: "string", minLenght: 2 } } }, /#\/properties\/a: unsupported keyword "minLenght"/],
      [{ type: "array", items: [{ type: "string" }, { type: "number" }] }, /tuple/],
      [{ type: "int" }, /unknown type "int"/],
      [{ if: { type: "string" }, then: { minLength: 1 } }, /"if"/],
      [{ type: "string", pattern: "(" }, /not a valid regular expression/],
      [{ type: "number", minimum: "1" }, /minimum: must be a number/],
      [{ type: "object", properties: { a: { nullable: true, type: "string" } } }, /nullable/]
    ];
    for (const [sch, pattern] of refused) {
      assert.throws(() => validateJsonSchema("anything", sch), pattern, JSON.stringify(sch));
      assert.throws(() => assertSchemaSupported(sch), err => err.code === "UNSUPPORTED_SCHEMA");
      assert.ok(findUnsupportedSchemaKeywords(sch).length >= 1);
    }
  });

  it("a schema changed after its first use is checked again (a keyword added later is not skipped)", () => {
    const sch = { type: "object", properties: { v: { type: "string" } } };
    assert.equal(validateJsonSchema({ v: "x" }, sch).ok, true);
    assertSchemaSupported(sch);
    sch.properties.v.$ref = "#/$defs/elsewhere";
    assert.throws(() => validateJsonSchema({ v: "x" }, sch), /\$ref/);
    assert.throws(() => assertSchemaSupported(sch), err => err.code === "UNSUPPORTED_SCHEMA");
    delete sch.properties.v.$ref;
    sch.patternProperties = { "^x": { type: "number" } };
    assert.throws(() => validateJsonSchema({ v: "x" }, sch), /patternProperties/);
  });

  it("annotations and every S.* shape are accepted", () => {
    const sch = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      title: "Entry",
      type: "object",
      description: "d",
      properties: {
        when: { type: "string", format: "date", examples: ["2026-12-08"], default: "" },
        note: { type: "string", "x-ui-hint": "textarea", deprecated: false }
      },
      required: ["when"]
    };
    assert.deepEqual(findUnsupportedSchemaKeywords(sch), []);
    assert.deepEqual(findUnsupportedSchemaKeywords(schema), []);
    good({ when: "not checked: format is an annotation" }, sch);
    // No schema at all means there is nothing to check.
    assert.deepEqual(validateJsonSchema(1, undefined), { ok: true, errors: [] });
  });

  it("S.nullable(S.enumOf(...)) accepts null and its listed values, nothing else", () => {
    const sch = S.obj({ v: S.nullable(S.enumOf(["a", "b"])) });
    good({ v: null }, sch);
    good({ v: "a" }, sch);
    bad({ v: "c" }, sch, /not in enum/);
    assert.deepEqual(sch.properties.v.enum, ["a", "b", null]);
    // The enum handed in is not changed.
    const values = ["a", "b"];
    S.nullable(S.enumOf(values));
    assert.deepEqual(values, ["a", "b"]);
  });

  it("S.nullable is safe to apply twice and to a schema with no type", () => {
    const twice = S.nullable(S.nullable(S.enumOf(["a"])));
    assert.deepEqual(twice.type, ["string", "null"]);
    assert.deepEqual(twice.enum, ["a", null]);
    const wrapped = S.nullable({ const: "yes" });
    good(null, wrapped);
    good("yes", wrapped);
    bad("no", wrapped);
  });

  it("S.nullable of a typed `const` accepts null too (const is checked apart from type, like enum)", () => {
    const typed = S.nullable({ type: "string", const: "yes" });
    good(null, typed);
    good("yes", typed);
    bad("no", typed);
    bad(5, typed);
    // The original is not modified, and a const that is already null needs nothing.
    assert.deepEqual(S.nullable({ type: "null", const: null }), { type: ["null"], const: null });
  });
});

describe("buildRepairPrompt", () => {
  it("shows the model its rejected answer and the validator's reason", () => {
    const { prompt, truncated } = buildRepairPrompt({
      prompt: "Score this posting.",
      previousOutput: '{"score": 99}',
      reason: "$.score: 99 is above the maximum 10"
    });
    assert.equal(truncated, false);
    assert.ok(prompt.startsWith("Score this posting."));
    assert.ok(prompt.includes('{"score": 99}'));
    assert.ok(prompt.includes("$.score: 99 is above the maximum 10"));
    assert.match(prompt, /do not research again/i);
  });

  it("an empty answer still gets a reason, never '()'", () => {
    const { prompt } = buildRepairPrompt({ prompt: "P", previousOutput: "", reason: "" });
    assert.match(prompt, /PREVIOUS OUTPUT WAS INVALID: the response was empty or was not JSON\./);
    assert.ok(!prompt.includes("()"));
  });

  it("a very long answer is cut and flagged, so the caller knows it cannot simply be reformatted", () => {
    const long = "x".repeat(500);
    const { prompt, truncated } = buildRepairPrompt({ prompt: "P", previousOutput: long, reason: "r", limit: 100 });
    assert.equal(truncated, true);
    assert.ok(prompt.includes("x".repeat(100)));
    assert.ok(!prompt.includes("x".repeat(101)));
  });
});
