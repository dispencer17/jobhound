// Robust JSON extraction + lightweight JSON Schema validation.
// Used by AgentRuntime.structured() so every provider (native json_schema OR
// prompt-guided text/ACP output) guarantees schema-valid JSON to the caller.

// Does the bracket at `i` open something written as JSON, as opposed to
// brackets in ordinary prose ("{braces}", "[the posting", "[sic]")? JSON after
// "{" is a quoted key or "}"; after "[" it is a value or "]".
const JSON_OBJECT_START = /\{\s*["}]/y;
const JSON_ARRAY_START = /\[\s*(?:["{[\]\-\d]|true\b|false\b|null\b)/y;
function looksLikeJsonStart(raw, i) {
  const re = raw[i] === "{" ? JSON_OBJECT_START : JSON_ARRAY_START;
  re.lastIndex = i;
  return re.test(raw);
}

// One pass over model output. `candidates` are the complete top-level JSON
// values; `broken` are stretches that are written as JSON but do not parse:
// cut off (never closed) or malformed (a trailing comma, an unescaped quote).
// Nothing INSIDE a broken stretch is a candidate: a complete object inside a
// cut-off list is a piece of the answer, and must never be taken for the answer.
function scanJSON(text) {
  const raw = String(text ?? "").trim();
  const candidates = [];
  const broken = [];
  if (!raw) return { candidates, broken };

  try {
    candidates.push({ value: JSON.parse(raw), start: 0, end: raw.length, source: "whole" });
    return { candidates, broken };
  } catch { /* not pure JSON; look inside */ }

  // Fenced blocks whose whole content is JSON, keyed by where the fence starts.
  const fences = new Map();
  for (const m of raw.matchAll(/```[a-zA-Z0-9_-]*[ \t]*\r?\n?([\s\S]*?)```/g)) {
    try {
      fences.set(m.index, { value: JSON.parse(m[1].trim()), end: m.index + m[0].length });
    } catch { /* the scan below still looks for JSON inside this block */ }
  }

  let i = 0;
  while (i < raw.length) {
    const fence = fences.get(i);
    if (fence) {
      candidates.push({ value: fence.value, start: i, end: fence.end, source: "fence" });
      i = fence.end;
      continue;
    }
    const ch = raw[i];
    if (ch === "{" || ch === "[") {
      const close = findMatchingClose(raw, i);
      if (close > i) {
        try {
          candidates.push({ value: JSON.parse(raw.slice(i, close + 1)), start: i, end: close + 1, source: "span" });
          i = close + 1;
          continue;
        } catch { /* balanced but not JSON */ }
      }
      if (looksLikeJsonStart(raw, i)) {
        // Skip all of it (to the end of the text when it never closes).
        const end = close > i ? close + 1 : raw.length;
        broken.push({ start: i, end, closed: close > i });
        i = end;
        continue;
      }
      // Brackets in prose: step inside, the answer may follow.
    }
    i++;
  }
  return { candidates, broken };
}

const describeBroken = (b) => (b.closed
  ? "the JSON answer is malformed: it does not parse (look for a trailing comma, an unescaped quote or a comment)"
  : "the JSON answer is cut off: it opens but never closes");

/**
 * Every complete JSON value found in model output, in the order it appears:
 * the whole text if it is pure JSON, otherwise each fenced block that parses
 * and each balanced {...} / [...] span that parses. Top-level values only: a
 * value inside an accepted one is not listed again, and a value inside JSON
 * that is cut off or malformed is not listed at all (it is a piece of a broken
 * answer, not an answer).
 *
 * @param {string} text
 * @returns {Array<{ value: any, start: number, end: number, source: "whole" | "fence" | "span" }>}
 */
export function extractJSONCandidates(text) {
  return scanJSON(text).candidates;
}

// "[1]" or "[2, 3]" in prose is a footnote marker far more often than an
// answer, and "[ ]" is a to-do checkbox.
function looksLikeCitation(value) {
  return Array.isArray(value) && value.length <= 4 &&
    value.every(v => Number.isInteger(v) && v >= 0);
}

/**
 * Extract the model's JSON answer from its output when there is no schema to
 * check against: the LAST complete top-level JSON value in the text (the final
 * answer comes after drafts and after an echoed schema). Footnote markers such
 * as "[1]" are passed over when anything else is present. Handles bare JSON,
 * fenced blocks and prose around the value. A piece of a cut-off or malformed
 * value is never returned.
 *
 * With a schema, use extractJSONForSchema(): it picks the last value that
 * actually validates.
 *
 * @param {string} text
 * @returns {any}
 * @throws {Error} "empty model response", or "no valid JSON found in model
 *   response" (with the reason when JSON was there but cut off or malformed).
 */
export function extractJSON(text) {
  if (!String(text ?? "").trim()) throw new Error("empty model response");
  const { candidates, broken } = scanJSON(text);
  const real = candidates.filter(c => !looksLikeCitation(c.value));
  if (!real.length && broken.length) {
    throw new Error(`no valid JSON found in model response: ${describeBroken(broken.at(-1))}`);
  }
  if (!candidates.length) throw new Error("no valid JSON found in model response");
  const pool = real.length ? real : candidates;
  return pool[pool.length - 1].value;
}

/**
 * Pick the model's answer for a known schema: the LAST complete JSON value in
 * the text that validates against it. A footnote marker such as "[1]" that
 * happens to validate (an array-of-integers schema accepts it) loses to any
 * other value that validates. When none validates, report the last value
 * found and why it failed, so a repair prompt can say what was wrong.
 * A value inside JSON that is cut off or malformed is never accepted, even if
 * that piece happens to fit the schema.
 *
 * @param {string} text
 * @param {object} schema
 * @returns {{ ok: boolean, found: boolean, value: any, errors: string[] }}
 *   ok: a value validated (it is in `value`).
 *   found: the text holds an answer that could be corrected in place — a
 *     complete JSON value, or JSON that is all there but malformed. False when
 *     the text is empty, holds no JSON, or the JSON is cut off.
 *   errors: the validator's reasons for the value in `value`, or why nothing
 *     usable was found.
 */
export function extractJSONForSchema(text, schema) {
  if (!String(text ?? "").trim()) {
    return { ok: false, found: false, value: undefined, errors: ["the response was empty"] };
  }
  const { candidates, broken } = scanJSON(text);
  // Checked once here rather than once per candidate. No schema checks nothing,
  // as in validateJsonSchema().
  const noSchema = schema === undefined || schema === null;
  if (!noSchema) assertSchemaSupported(schema);
  const valid = candidates.filter(c => noSchema || passes(c.value, schema, "$").length === 0);
  const pick = valid.filter(c => !looksLikeCitation(c.value)).at(-1) || valid.at(-1);
  if (pick) return { ok: true, found: true, value: pick.value, errors: [] };
  const lastReal = candidates.filter(c => !looksLikeCitation(c.value)).at(-1) || null;
  const lastBroken = broken.at(-1) || null;
  if (!lastReal && lastBroken) {
    return { ok: false, found: lastBroken.closed, value: undefined, errors: [describeBroken(lastBroken)] };
  }
  const last = lastReal || candidates.at(-1);
  if (!last) {
    return { ok: false, found: false, value: undefined, errors: ["no valid JSON found in model response"] };
  }
  const errors = validateJsonSchema(last.value, schema).errors;
  // Broken JSON after the last complete value may be the real (failed) answer.
  if (lastBroken && lastBroken.start > last.start) errors.push(`later in the response, ${describeBroken(lastBroken)}`);
  return { ok: false, found: true, value: last.value, errors };
}

function findMatchingClose(str, start) {
  const open = str[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < str.length; i++) {
    const c = str[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') { inString = true; continue; }
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// ─── Schema validation ───────────────────────────────────────────────────────

const TYPE_NAMES = ["null", "boolean", "string", "number", "integer", "array", "object"];

// Keywords check() enforces. Anything else must be an annotation below, or the
// schema is refused: a constraint that looks enforced but is not is worse than
// an error, because for prompt-guided providers this validator is the only check.
const SUBSCHEMA_KEYWORDS = ["items", "additionalProperties", "not"];
const SUBSCHEMA_LIST_KEYWORDS = ["anyOf", "oneOf", "allOf", "prefixItems"];
const VALUE_KEYWORDS = [
  "type", "enum", "const",
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
  "minLength", "maxLength", "pattern",
  "minItems", "maxItems", "uniqueItems",
  "required", "properties", "minProperties", "maxProperties"
];
// Keywords that describe rather than constrain. `format` is an annotation in
// JSON Schema unless a validator opts in, and this one does not. `$defs` and
// `definitions` only hold schemas for `$ref`, which is refused, so they are inert.
const ANNOTATION_KEYWORDS = [
  "description", "title", "default", "examples", "$comment", "$schema", "$id",
  "deprecated", "readOnly", "writeOnly", "format", "contentMediaType", "contentEncoding",
  "$defs", "definitions"
];
const KNOWN_KEYWORDS = new Set([
  ...SUBSCHEMA_KEYWORDS, ...SUBSCHEMA_LIST_KEYWORDS, ...VALUE_KEYWORDS, ...ANNOTATION_KEYWORDS
]);

/**
 * List what this validator cannot enforce in a schema: unknown or unimplemented
 * keywords ($ref, patternProperties, if/then/else, ...), unknown type names and
 * malformed keyword values. An empty list means every constraint in the schema
 * is really checked by validateJsonSchema().
 *
 * @param {object | boolean} schema
 * @returns {string[]} one line per problem, each starting with its path in the schema
 */
export function findUnsupportedSchemaKeywords(schema) {
  const problems = [];
  walkSchema(schema, "#", problems, new Set());
  return problems;
}

/**
 * Throw (Error with code "UNSUPPORTED_SCHEMA") when a schema holds something
 * validateJsonSchema() cannot enforce. AgentRuntime.structured() calls this
 * before contacting a provider, so a bad schema costs nothing.
 *
 * The schema is walked on every call, never remembered as "checked": a host
 * that adds a keyword to the same object later must not have it skipped. (A
 * schema is small; the walk costs far less than parsing the model's answer.)
 * @param {object | boolean} schema
 * @returns {void}
 */
export function assertSchemaSupported(schema) {
  const problems = findUnsupportedSchemaKeywords(schema);
  if (problems.length) {
    const err = new Error(
      `JSON Schema uses something this runtime cannot enforce: ${problems.slice(0, 6).join("; ")}` +
      (problems.length > 6 ? `; and ${problems.length - 6} more` : "")
    );
    err.code = "UNSUPPORTED_SCHEMA";
    err.problems = problems;
    throw err;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function walkSchema(schema, path, problems, seen) {
  if (schema === true || schema === false) return;
  if (!isPlainObject(schema)) {
    problems.push(`${path}: a schema must be an object or a boolean`);
    return;
  }
  if (seen.has(schema)) return; // the same object reused in two places, or a cycle
  seen.add(schema);

  for (const key of Object.keys(schema)) {
    if (!KNOWN_KEYWORDS.has(key) && !key.startsWith("x-")) {
      problems.push(`${path}: unsupported keyword "${key}"`);
    }
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    for (const t of types) {
      if (!TYPE_NAMES.includes(t)) problems.push(`${path}/type: unknown type ${JSON.stringify(t)}`);
    }
  }
  if (schema.enum !== undefined && !Array.isArray(schema.enum)) problems.push(`${path}/enum: must be an array`);
  if (schema.required !== undefined && !(Array.isArray(schema.required) && schema.required.every(k => typeof k === "string"))) {
    problems.push(`${path}/required: must be an array of property names`);
  }
  for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"]) {
    // Draft-04 wrote exclusiveMinimum as a boolean; that form is not enforced here.
    if (schema[key] !== undefined && !(typeof schema[key] === "number" && Number.isFinite(schema[key]))) {
      problems.push(`${path}/${key}: must be a number`);
    }
  }
  if (typeof schema.multipleOf === "number" && !(schema.multipleOf > 0)) problems.push(`${path}/multipleOf: must be above 0`);
  for (const key of ["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"]) {
    if (schema[key] !== undefined && !(Number.isInteger(schema[key]) && schema[key] >= 0)) {
      problems.push(`${path}/${key}: must be a whole number, 0 or more`);
    }
  }
  if (schema.uniqueItems !== undefined && typeof schema.uniqueItems !== "boolean") problems.push(`${path}/uniqueItems: must be true or false`);
  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== "string") problems.push(`${path}/pattern: must be a string`);
    else if (!compilePattern(schema.pattern)) problems.push(`${path}/pattern: not a valid regular expression`);
  }

  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) problems.push(`${path}/properties: must be an object`);
    else for (const [k, sub] of Object.entries(schema.properties)) walkSchema(sub, `${path}/properties/${k}`, problems, seen);
  }
  for (const key of SUBSCHEMA_KEYWORDS) {
    if (schema[key] === undefined) continue;
    if (key === "items" && Array.isArray(schema.items)) {
      problems.push(`${path}/items: the list (tuple) form is not supported, use "prefixItems"`);
      continue;
    }
    walkSchema(schema[key], `${path}/${key}`, problems, seen);
  }
  for (const key of SUBSCHEMA_LIST_KEYWORDS) {
    if (schema[key] === undefined) continue;
    if (!Array.isArray(schema[key]) || (key !== "prefixItems" && schema[key].length === 0)) {
      problems.push(`${path}/${key}: must be a non-empty array of schemas`);
      continue;
    }
    schema[key].forEach((sub, i) => walkSchema(sub, `${path}/${key}/${i}`, problems, seen));
  }
}

const patternCache = new Map();
function compilePattern(source) {
  if (patternCache.has(source)) return patternCache.get(source);
  let re = null;
  try { re = new RegExp(source, "u"); } catch { re = null; }
  patternCache.set(source, re);
  return re;
}

/**
 * Validate a parsed JSON value against a JSON Schema subset.
 *
 * Enforced: type, enum and const (compared by value, so objects and arrays
 * work), minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf,
 * minLength, maxLength, pattern, items, prefixItems, minItems, maxItems,
 * uniqueItems, properties, required, additionalProperties, minProperties,
 * maxProperties, anyOf, oneOf, allOf, not, and boolean schemas.
 * Ignored on purpose (annotations): description, title, default, examples,
 * format, $schema, $id, $comment, $defs, definitions, x-* keys.
 * Anything else — $ref, patternProperties, if/then/else, a tuple-form `items`,
 * an unknown type name — THROWS (see assertSchemaSupported) rather than being
 * skipped, so a constraint can never look enforced when it is not.
 *
 * @param {any} value
 * @param {object | boolean} schema a missing schema (null/undefined) checks nothing
 * @param {string} [path="$"]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateJsonSchema(value, schema, path = "$") {
  if (schema === undefined || schema === null) return { ok: true, errors: [] };
  assertSchemaSupported(schema);
  const errors = [];
  check(value, schema, path, errors);
  return { ok: errors.length === 0, errors };
}

function matchesType(value, type) {
  if (type === "null") return value === null;
  if (type === "boolean") return typeof value === "boolean";
  if (type === "string") return typeof value === "string";
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  if (type === "array") return Array.isArray(value);
  if (type === "object") return isPlainObject(value);
  return false;
}

// Equality by value, as JSON Schema defines it for enum / const / uniqueItems:
// object key order does not matter, array order does.
function jsonEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    return a.length === b.length && a.every((v, i) => jsonEqual(v, b[i]));
  }
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length &&
    ka.every(k => Object.prototype.hasOwnProperty.call(b, k) && jsonEqual(a[k], b[k]));
}

const show = (v) => {
  const s = JSON.stringify(v);
  return s === undefined ? String(v) : s.length > 80 ? `${s.slice(0, 77)}...` : s;
};

function passes(value, schema, path) {
  const errs = [];
  check(value, schema, path, errs);
  return errs;
}

function check(value, schema, path, errors) {
  if (schema === true) return;
  if (schema === false) { errors.push(`${path}: no value is allowed here`); return; }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some(t => matchesType(value, t))) {
      const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
      errors.push(`${path}: expected ${allowed.join("|")}, got ${actual}`);
      return;
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.some(v => jsonEqual(v, value))) {
    errors.push(`${path}: value ${show(value)} not in enum [${schema.enum.map(show).join(", ")}]`);
    return;
  }
  if (Object.prototype.hasOwnProperty.call(schema, "const") && !jsonEqual(schema.const, value)) {
    errors.push(`${path}: value ${show(value)} must be exactly ${show(schema.const)}`);
    return;
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) check(value, sub, path, errors);
  }
  if (Array.isArray(schema.anyOf)) {
    const tries = schema.anyOf.map(sub => passes(value, sub, path));
    if (!tries.some(e => e.length === 0)) {
      const closest = tries.reduce((a, b) => (b.length < a.length ? b : a));
      errors.push(`${path}: matches none of the ${tries.length} allowed shapes (closest: ${closest[0]})`);
    }
  }
  if (Array.isArray(schema.oneOf)) {
    const hits = schema.oneOf.filter(sub => passes(value, sub, path).length === 0).length;
    if (hits !== 1) errors.push(`${path}: must match exactly one of ${schema.oneOf.length} shapes, matched ${hits}`);
  }
  if (schema.not !== undefined && passes(value, schema.not, path).length === 0) {
    errors.push(`${path}: matches a shape that is not allowed`);
  }

  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: ${value} is below the minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: ${value} is above the maximum ${schema.maximum}`);
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) errors.push(`${path}: ${value} must be above ${schema.exclusiveMinimum}`);
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) errors.push(`${path}: ${value} must be below ${schema.exclusiveMaximum}`);
    if (schema.multipleOf !== undefined) {
      const q = value / schema.multipleOf;
      // Tolerate floating-point noise (0.3 / 0.1 is not exactly 3).
      if (Math.abs(q - Math.round(q)) > 1e-9) errors.push(`${path}: ${value} is not a multiple of ${schema.multipleOf}`);
    }
  }

  if (typeof value === "string") {
    // Length in characters, not UTF-16 units, as the spec says.
    const needsLength = schema.minLength !== undefined || schema.maxLength !== undefined;
    const length = needsLength ? [...value].length : 0;
    if (schema.minLength !== undefined && length < schema.minLength) errors.push(`${path}: text is shorter than ${schema.minLength} characters`);
    if (schema.maxLength !== undefined && length > schema.maxLength) errors.push(`${path}: text is longer than ${schema.maxLength} characters`);
    if (schema.pattern !== undefined && !compilePattern(schema.pattern).test(value)) {
      errors.push(`${path}: text does not match the pattern ${schema.pattern}`);
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path}: has ${value.length} items, needs at least ${schema.minItems}`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path}: has ${value.length} items, at most ${schema.maxItems} allowed`);
    if (schema.uniqueItems === true) {
      for (let i = 1; i < value.length; i++) {
        if (value.slice(0, i).some(v => jsonEqual(v, value[i]))) {
          errors.push(`${path}[${i}]: repeats an earlier item`);
          break;
        }
      }
    }
    const prefix = Array.isArray(schema.prefixItems) ? schema.prefixItems : [];
    for (let i = 0; i < value.length; i++) {
      if (i < prefix.length) check(value[i], prefix[i], `${path}[${i}]`, errors);
      else if (schema.items !== undefined) check(value[i], schema.items, `${path}[${i}]`, errors);
    }
    return;
  }

  if (isPlainObject(value)) {
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) {
          errors.push(`${path}.${key}: missing required property`);
        }
      }
    }
    const count = Object.keys(value).length;
    if (schema.minProperties !== undefined && count < schema.minProperties) errors.push(`${path}: has ${count} properties, needs at least ${schema.minProperties}`);
    if (schema.maxProperties !== undefined && count > schema.maxProperties) errors.push(`${path}: has ${count} properties, at most ${schema.maxProperties} allowed`);
    const props = schema.properties || {};
    for (const [key, val] of Object.entries(value)) {
      if (Object.prototype.hasOwnProperty.call(props, key)) {
        check(val, props[key], `${path}.${key}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key}: unexpected property`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        check(val, schema.additionalProperties, `${path}.${key}`, errors);
      }
    }
  }
}

/**
 * Format a strict structured-output instruction block for providers that don't
 * accept a native json_schema outputFormat parameter.
 */
export function structuredPromptEnvelope({ system = "", prompt, schema }) {
  const parts = [];
  if (system) parts.push(`SYSTEM INSTRUCTIONS:\n${system}`);
  parts.push(prompt);
  parts.push(
    "OUTPUT FORMAT REQUIREMENT:\n" +
    "Return ONLY a single raw JSON value (no prose before or after, no markdown fences) " +
    "that strictly conforms to this JSON Schema:\n" +
    JSON.stringify(schema)
  );
  return parts.join("\n\n");
}

/** How much of a rejected answer a repair prompt carries (characters). */
export const REPAIR_OUTPUT_LIMIT = 24000;

/**
 * Build the prompt for a repair attempt. Every provider call is a fresh
 * session, so the model can only fix its answer if it is shown that answer and
 * the validator's reason. The original task stays in so the answer still makes
 * sense; the instructions tell the model to reuse what it already found instead
 * of researching again.
 *
 * @param {{ prompt: string, previousOutput?: string, reason?: string, limit?: number }} opts
 *   previousOutput: the rejected answer ("" when the model returned nothing).
 *   reason: the validator's errors. limit: cut previousOutput to this many
 *   characters (default REPAIR_OUTPUT_LIMIT).
 * @returns {{ prompt: string, truncated: boolean }} truncated: the previous
 *   answer did not fit, so the model cannot rebuild it from the prompt alone.
 */
export function buildRepairPrompt({ prompt, previousOutput = "", reason = "", limit = REPAIR_OUTPUT_LIMIT }) {
  const previous = String(previousOutput ?? "").trim();
  const why = String(reason ?? "").trim() || "the response was empty or was not JSON";
  if (!previous) {
    return {
      truncated: false,
      prompt:
        `${prompt}\n\n` +
        `PREVIOUS OUTPUT WAS INVALID: ${why}.\n` +
        "Answer again and return ONLY valid JSON that conforms strictly to the schema."
    };
  }
  const truncated = previous.length > limit;
  const shown = truncated ? `${previous.slice(0, limit)}\n[... cut: the rest did not fit ...]` : previous;
  return {
    truncated,
    prompt:
      `${prompt}\n\n` +
      "PREVIOUS OUTPUT WAS INVALID.\n" +
      `Reason: ${why}\n\n` +
      "Your previous answer, exactly as you gave it:\n" +
      "<previous_answer>\n" +
      `${shown}\n` +
      "</previous_answer>\n\n" +
      "Correct that answer so it conforms strictly to the schema. Keep the facts you already " +
      "found; do not research again unless a required value is missing. " +
      "Return ONLY the corrected JSON value."
  };
}
