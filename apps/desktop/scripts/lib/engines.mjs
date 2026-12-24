// Does a Node version fit a package.json "engines" range? Enough of npm's
// range language for an engines field: comparators (>=, <=, >, <, =), ^ and ~,
// x / * / missing parts, "a - b", spaces for AND and || for OR.
// Pre-release tags are ignored.

const parse = text => {
  const m = /^v?(\d+|x|\*)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?/i.exec(String(text).trim());
  if (!m) return null;
  const n = s => (s === undefined || /^[x*]$/i.test(s) ? null : Number(s));
  return [n(m[1]), n(m[2]), n(m[3])];
};

const cmp = (a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
const low = v => v.map(x => x ?? 0);

// One comparator → a list of [op, version] tests that must all pass.
function tests(token) {
  const m = /^(>=|<=|>|<|=|\^|~)?\s*(.*)$/.exec(token);
  const op = m[1] || "";
  const v = parse(m[2]);
  if (!v) throw new Error(`"${token}" is not a version range`);
  const [major, minor, patch] = v;
  if (major === null) return [];                                   // "*" or "x": anything
  const exact = low(v);
  const nextOf = () => (minor === null ? [major + 1, 0, 0] : patch === null ? [major, minor + 1, 0] : null);
  switch (op) {
    case ">=": return [[">=", exact]];
    case ">": { const up = nextOf(); return up ? [[">=", up]] : [[">", exact]]; }
    case "<": return [["<", exact]];
    case "<=": { const up = nextOf(); return up ? [["<", up]] : [["<=", exact]]; }
    case "^": {
      const upper = major > 0 || minor === null ? [major + 1, 0, 0] : minor > 0 || patch === null ? [0, minor + 1, 0] : [0, 0, patch + 1];
      return [[">=", exact], ["<", upper]];
    }
    case "~": return [[">=", exact], ["<", minor === null ? [major + 1, 0, 0] : [major, minor + 1, 0]]];
    default: {
      const up = nextOf();
      return up ? [[">=", exact], ["<", up]] : [["=", exact]];
    }
  }
}

const pass = (version, [op, v]) => {
  const c = cmp(version, v);
  return op === ">=" ? c >= 0 : op === ">" ? c > 0 : op === "<" ? c < 0 : op === "<=" ? c <= 0 : c === 0;
};

/** True when `version` (like "24.14.0" or "v24.14.0") is inside `range`. An empty range allows anything. */
export function satisfies(version, range) {
  const v = parse(version);
  if (!v || v.some(x => x === null)) throw new Error(`"${version}" is not a version`);
  const text = String(range ?? "").trim();
  if (!text) return true;
  return text.split("||").some(alt => {
    const a = alt.trim();
    if (!a) return true;
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(a);
    const list = hyphen
      ? [...tests(`>=${hyphen[1]}`), ...tests(`<=${hyphen[2]}`)]
      : a.replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1").split(/\s+/).flatMap(tests);
    return list.every(t => pass(v, t));
  });
}
