// Careers on the job map: for any occupation, how many people hold it and what
// it typically pays in each part of the country, and which careers are close
// to it. All of it comes from files of the app (us-careers.js, us-career-pay.js,
// us-career-regions.js, us-career-titles.js and us-prices.js), so nobody learns
// which careers someone looks at.
//
// The figures are estimates the Bureau of Labor Statistics publishes for each
// metropolitan area, and for the country between them. Where it published none
// this says so: a missing figure is never shown as zero.

const DROP = new Set(["a", "an", "and", "the", "of", "for", "or", "in", "to", "except", "all", "other"]);
// "Managers" and "manager", "secretaries" and "secretary" are one word.
const stem = w => (w.length > 4 && w.endsWith("ies") ? `${w.slice(0, -3)}y` : w.length > 3 && w.endsWith("s") && !/(?:ss|us|is)$/.test(w) ? w.slice(0, -1) : w);
/** The words of a job title that say which job it is, in one form each. */
export const wordsOf = s => String(s ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/['’.]/g, "")
  .split(/[^a-z0-9+#]+/).filter(w => w && !DROP.has(w)).map(stem);

// Words that say how senior a job is, not which job.
const RANK = new Set(["senior", "sr", "junior", "jr", "principal", "staff", "lead", "entry", "level", "i", "ii", "iii", "iv", "v", "1", "2", "3", "4", "5"]);

/** How well a title's words answer what was typed: 0 is not at all. */
export function matchTitle(title, asked) {
  if (!asked.length || !title.length) return 0;
  const last = asked.length - 1;
  // The last word may still be being typed.
  const has = (w, i) => title.some(t => t === w || (i === last && w.length > 1 && t.startsWith(w)));
  const hits = asked.filter(has).length;
  if (hits === asked.length) {
    const whole = asked.every(w => title.includes(w));
    if (title.length === asked.length) return whole ? 100 : 90;
    return (title[0].startsWith(asked[0]) ? 75 : 65) - Math.min(20, 4 * (title.length - asked.length));
  }
  // Every word of the title is in what was typed: "senior plant manager" is a plant manager.
  if (title.every(w => asked.includes(w))) return title.length > 1 ? 60 - 8 * (asked.length - title.length) : 0;
  return 0;
}

const n36 = s => (s ? parseInt(s, 36) : null);
/** Pay to sort and shade by. "Or more" is only a floor, and stands for the highest there is: some areas publish more than it. */
export const rankPay = a => (a.pay == null ? -1 : a.more ? Infinity : a.pay);
/** What an area's pay buys, as pay in a place with the country's average prices; null when either is not published. */
export const feelsLike = a => (a.pay == null || !a.prices ? null : a.pay / a.prices * 100);
const levelled = new WeakMap();
/** The same career with every area's pay as what it buys. What is paid there stays in `paid`. */
export function adjusted(c) {
  const real = a => ({ ...a, pay: feelsLike(a), paid: a.pay });
  return levelled.get(c) || levelled.set(c, { ...c, real: true, areas: c.areas.map(real), rural: c.rural.map(real) }).get(c);
}
/** The middle of `list` by `value`, each counted `weight` times. */
function middle(list, value, weight) {
  const sorted = [...list].sort((a, b) => value(a) - value(b)), half = sorted.reduce((n, x) => n + weight(x), 0) / 2;
  let n = 0;
  for (const x of sorted) { n += weight(x); if (n >= half) return value(x); }
  return null;
}

/**
 * @param {{AREAS: string, CAREERS: any[][], PAY: Record<string, string>, REGIONS: Record<string, string>, TITLES: Record<string, string>, PRICES?: string, PRICES_FROM?: string}} data  the data files
 */
export function careerReader({ AREAS, CAREERS, PAY, REGIONS, TITLES, PRICES = "", PRICES_FROM = "" }) {
  const dear = PRICES.split(";");
  const areas = AREAS.split(";").map((row, id) => {
    // Prices and rents next to the country's, which are 100.
    const [name, x, y] = row.split("|"), [prices, rents] = (dear[id] || "").split(",").map(n => (n ? n / 10 : null));
    return { id, name, prices, rents: rents ?? null, ...(x ? { x: Number(x), y: Number(y) } : {}) };
  });
  const drawn = areas.filter(a => a.x != null).length;   // those on the map come first
  const base = new Map(CAREERS.map(([code, title, zone, related, about, covers]) => [code, { code, title, zone: zone || null, related: related ? related.split(" ") : [], about, covers: covers || "" }]));
  let index = null;
  const titles = () => (index ||= [...base.values()].map(c => ({
    code: c.code, own: wordsOf(c.title), other: (TITLES[c.code] || "").split(";").filter(Boolean).map(t => { const said = t.startsWith("*"), name = said ? t.slice(1) : t; return [name, wordsOf(name), said]; })
  })));

  const cache = new Map();
  /** One career with its figures; null for a code this list does not have. */
  function get(code) {
    if (cache.has(code)) return cache.get(code);
    const c = base.get(code);
    if (!c) return null;
    const lists = [PAY[code] || "", REGIONS[code] || ""], hourly = lists.some(l => l.startsWith("h:"));
    let id = -1;
    const rows = l => l.replace("h:", "").split(";").filter(Boolean).map(row => {
      const [step, jobs, pay] = row.split(",");
      id += n36(step) ?? 1;
      const more = pay?.endsWith("+") || false, p = n36(more ? pay.slice(0, -1) : pay);
      // Yearly pay is kept in hundreds of dollars, hourly pay in cents.
      return { ...areas[id], jobs: jobs ? n36(jobs) * 10 : null, pay: p == null ? null : hourly ? p / 100 : p * 100, more };
    });
    const on = rows(lists[0]);
    id = drawn - 1;
    const at = [...on, ...rows(lists[1])];
    const known = at.filter(a => a.pay != null && a.jobs != null);
    const out = { ...c, hourly, areas: at.filter(a => a.x != null), rural: at.filter(a => a.x == null),
      jobs: at.reduce((n, a) => n + (a.jobs || 0), 0),
      pay: known.length ? middle(known, rankPay, a => a.jobs) : null };
    out.more = out.pay === Infinity;
    if (out.more) out.pay = known.find(a => a.more).pay;
    cache.set(code, out);
    return out;
  }
  const sizeOf = code => get(code).jobs;

  /** The careers a typed title may mean, best first: `{code, title, as}`, `as` the everyday title that matched. */
  function find(text, limit = 8) {
    const asked = wordsOf(text);
    const out = [];
    for (const c of titles()) {
      // Many careers claim the same everyday title: one whose own name shares its words comes first.
      const shares = 2 * asked.filter(w => c.own.includes(w)).length;
      let best = matchTitle(c.own, asked), as = "";
      if (best) best += 5 + shares;
      for (const [t, w, said] of c.other) {
        const fits = matchTitle(w, asked), m = fits && fits + (said ? 2 : 0) + shares;
        if (m > best) { best = m; as = t; }
      }
      if (best > 0) out.push({ code: c.code, title: base.get(c.code).title, as, best });
    }
    out.sort((a, b) => b.best - a.best || sizeOf(b.code) - sizeOf(a.code));
    return out.slice(0, limit).map(({ best, ...r }) => r);
  }
  /** The career a role's title plainly names, or null: "Senior Process Engineer II, Night Shift" is a process engineer. */
  function named(title) {
    const whole = String(title ?? ""), first = whole.split(/\s*(?:,|\(|\||:|\s[-–—])\s*/)[0];
    return exactly(wordsOf(whole)) || exactly(wordsOf(first)) || exactly(wordsOf(first).filter(w => !RANK.has(w)));
  }
  function exactly(asked) {
    const same = w => w.length === asked.length && w.every(x => asked.includes(x)) && asked.every(x => w.includes(x));
    let hit = null, best = 0;
    if (asked.length) for (const c of titles()) {
      const shares = asked.filter(w => c.own.includes(w)).length;
      const m = same(c.own) ? 99 : c.other.reduce((n, [, w, said]) => Math.max(n, same(w) ? 1 + (said ? 1 : 0) + shares : 0), 0);
      if (m > best || (m && m === best && sizeOf(c.code) > sizeOf(hit))) { hit = c.code; best = m; }
    }
    return hit;
  }
  return { get, find, named, areas, pricesFrom: PRICES_FROM };
}
