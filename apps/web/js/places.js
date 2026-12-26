// Where on the job map a role's location text falls. A location is whatever a
// person, a job board or an agent wrote, so this reads the forms they use and
// says nothing about the rest: a wrong dot is worse than none.
//
// "<city>, <state>" is read the way the server's research reads it
// (domain/validate-jobs.mjs metrosIn; apps/web-test/map-view.test.mjs checks
// the two agree). Beyond that, a city known well enough may stand alone.

// "San José" and "San Jose", "St. Louis" and "Saint Louis", "Winston-Salem"
// and "Winston Salem" are one place.
const cityKey = s => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[.'’]/g, "").replace(/-/g, " ")
  .replace(/\s+/g, " ").trim().replace(/^saint /, "st ").replace(/^ft /, "fort ").replace(/^mt /, "mount ");
const AROUND = /^(?:the\s+)?(?:greater|downtown|metro)\s+|\s+(?:metro(?:politan)?(?:\s+area)?|area)$/gi;
const HOW = /^(?:hybrid|on-?site|in-?office)\b[\s:–—-]*/i;
// Words that may stand beside a lone city without changing where it is.
const NOISE = /^(?:|hybrid|on-?site|in-?office|united states(?: of america)?|usa?|u\.s\.(?:a\.)?)$/i;

/**
 * @param {Record<string, [string, string]>} places  us-places.js PLACES
 * @returns {((loc: unknown) => {spots: Array<{name:string, x:number, y:number}>, remote: boolean}) & {
 *   states: Array<{code:string, name:string, box:number[], x:number, y:number}>, towns: Array<{name:string, x:number, y:number, size:number}>}}
 *   states: what each one covers ([left, top, right, bottom]) and its middle; towns: places with a size, biggest first
 */
export function placeReader(places) {
  const states = new Map();   // "ohio" and "oh" → "OH"
  const cities = new Map();   // "columbus|OH" → spot
  const alone = new Map();    // "chicago" → spot
  const covers = [], towns = [];
  for (const [code, [state, list]] of Object.entries(places)) {
    states.set(code.toLowerCase(), code).set(state.toLowerCase(), code);
    const xs = [], ys = [];
    for (const row of list.split(";")) {
      const [raw, x, y, size] = row.split(",");
      const name = raw.replace(/^\*/, "");
      const spot = { name: `${name}, ${code}`, x: Number(x), y: Number(y) };
      cities.set(`${cityKey(name)}|${code}`, spot);
      if (raw !== name) alone.set(cityKey(name), spot);
      if (size) towns.push({ name, x: spot.x, y: spot.y, size: Number(size) });
      xs.push(spot.x); ys.push(spot.y);
    }
    xs.sort((a, b) => a - b); ys.sort((a, b) => a - b);
    covers.push({ code, name: state, box: [xs[0], ys[0], xs.at(-1), ys.at(-1)], x: xs[xs.length >> 1], y: ys[ys.length >> 1] });
  }
  const stateOf = s => states.get(s.replace(/\s+\d{5}(?:-\d{4})?$/, "").replace(/\./g, "").trim().toLowerCase());
  const cityIn = (text, state) => {
    const city = text.replace(HOW, "").trim();
    return cities.get(`${cityKey(city)}|${state}`) || cities.get(`${cityKey(city.replace(AROUND, ""))}|${state}`);
  };
  const spotIn = part => {
    const pieces = part.split(",").map(s => s.trim());
    for (let i = 0; i + 1 < pieces.length; i++) {
      const state = stateOf(pieces[i + 1]);
      const spot = state && cityIn(pieces[i], state);
      if (spot) return spot;
    }
    const left = pieces.map(p => p.replace(HOW, "").trim()).filter(p => !NOISE.test(p));
    if (left.length !== 1) return null;
    const tail = /^(.+)\s([A-Z]{2})$/.exec(left[0]);          // "Columbus OH"
    return (tail && states.has(tail[2].toLowerCase()) && cityIn(tail[1], tail[2]))
      || alone.get(cityKey(left[0])) || alone.get(cityKey(left[0].replace(AROUND, ""))) || null;
  };

  const seen = new Map();
  const read = loc => {
    const text = typeof loc === "string" ? loc.replace(/\s+/g, " ").trim().slice(0, 200) : "";
    if (seen.has(text)) return seen.get(text);
    const spots = new Map();
    for (const part of text.replace(/\([^)]*\)/g, " ").split(/\s*[;|/]\s*|\s+or\s+|\s+and\s+/)) {
      const spot = spotIn(part);
      if (spot) spots.set(spot.name, spot);
    }
    const said = text.replace(/\b(?:not|non|no)[\s-]+remote\b/gi, " ");
    const out = { spots: [...spots.values()], remote: /\bremote\b/i.test(said) && !/\bhybrid\b/i.test(said) };
    seen.set(text, out);
    return out;
  };
  return Object.assign(read, { states: covers.sort((a, b) => (a.name < b.name ? -1 : 1)), towns: towns.sort((a, b) => a.size - b.size) });
}
