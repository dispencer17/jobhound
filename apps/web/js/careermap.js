// What a chosen career adds to the job map (map.js): a circle for each
// metropolitan area, the panel beside it, and the search that picks one.
// Pure HTML from the figures careers.js reads.
import { esc } from "./util.js";
import { feelsLike, rankPay } from "./careers.js";

const nf = new Intl.NumberFormat("en-US");
const plural = (n, one) => `${nf.format(n)} ${one}${n === 1 ? "" : "s"}`;
const short = (v, hourly) => (hourly ? `$${v.toFixed(2)}` : `$${Math.round(v / 1000)}K`);
/** "$126K", "$55.29 an hour" or "$239K or more"; words for a figure that was not published. */
export const payShort = (a, hourly) => (a.pay == null ? `${a.paid == null ? "pay" : "prices"} not published` : `${short(a.pay, hourly)}${hourly ? " an hour" : ""}${a.more ? " or more" : ""}`);
// Adjusted pay is no more exact than the pay it comes from, which is in hundreds.
const payLong = (a, hourly) => (a.pay == null ? "pay not published" : `${hourly ? `$${a.pay.toFixed(2)} an hour` : `$${nf.format(Math.round(a.pay / 100) * 100)} a year`}${a.more ? " or more" : ""}`);
const jobsOf = a => (a.jobs == null ? "number of jobs not published" : plural(a.jobs, "job"));

/** Three pay levels that split the areas in quarters, from the areas of the whole country so they hold still while the map moves. */
const cutsOf = c => {
  const p = c.areas.filter(a => a.pay != null && !a.more).map(a => a.pay).sort((a, b) => a - b);
  return p.length < 8 ? [] : [...new Set([0.25, 0.5, 0.75].map(q => p[Math.floor(q * p.length)]))];
};
const scales = new WeakMap();
const scaleOf = c => scales.get(c) || scales.set(c, { cuts: cutsOf(c), most: c.areas.reduce((m, a) => Math.max(m, a.jobs || 0), 0) }).get(c);
// With too few areas to compare, all share the middle shade.
const level = (cuts, a) => (a.pay == null ? "none" : !cuts.length ? 2 : 1 + cuts.filter(x => rankPay(a) >= x).length);

/** An area with what is paid there, whichever pay is shown. */
const asPaid = ({ paid, ...a }) => (paid === undefined ? a : { ...a, pay: paid });
/** The figure beside an area's pay: what it feels like, or, next to adjusted pay, what is paid. */
const other = (a, hourly) => {
  const is = "paid" in a, v = is ? a.paid : feelsLike(a);
  return v == null ? "" : `, ${is ? "paid" : "feels like"} ${short(v, hourly)}${a.more ? "+" : ""}${is && a.pay == null ? ", prices not published" : ""}`;
};

/** How large an area's circle is: its surface, not its width, follows the number of jobs. */
export function radius(c, a, z, width) {
  const { most } = scaleOf(c), full = Math.max(13, Math.min(30, width * 0.032)) * (1 + 0.3 * Math.log2(z));
  return a.jobs == null || !most ? 3 : Math.max(2.5, full * Math.sqrt(a.jobs / most));
}

const mainCity = a => a.name.split(",")[0].split(/--|-(?=[A-Z])/)[0];
/** The circles and, where `room(x, y, words)` finds some, their names. Largest first, so small ones stay on top. */
export function circles(c, { z, width, at, room, pick }) {
  const h = width * 0.63 + 16, { cuts } = scaleOf(c), shown = [], named = [];
  for (const a of c.areas) {
    const [x, y] = at(a), r = radius(c, a, z, width);
    if (x > -r && x < width + r && y > -r && y < h + r) shown.push({ a, x, y, r });
  }
  shown.sort((p, q) => q.r - p.r);
  const html = shown.map(({ a, x, y, r }) => {
    const said = asPaid(a);
    const words = `${a.name}: ${jobsOf(a)}, ${said.pay == null ? "" : "typically "}${payLong(said, c.hourly)}${other(said, c.hourly)}`, on = a.name === pick;
    return `<g class="marea${on ? " on" : ""}" data-area="${esc(a.name)}" transform="translate(${x.toFixed(1)},${y.toFixed(1)})"><circle class="hit" r="${Math.max(r, 9).toFixed(1)}"/><circle class="ring p${level(cuts, a)}${a.jobs == null ? " few" : ""}" r="${r.toFixed(1)}"/><title>${esc(words)}</title></g>`;
  }).join("");
  const most = 10 + Math.round(8 * Math.log2(z));
  const wanted = [...shown.filter(s => s.a.name === pick), ...shown.filter(s => s.a.name !== pick)];
  let names = "";
  for (const { a, x, y, r } of wanted) {
    if (named.length >= most) break;
    const city = mainCity(a);
    if (named.includes(city) || !room(x, y + r + 12, city)) continue;
    named.push(city);
    names += `<text x="${x.toFixed(1)}" y="${(y + r + 12).toFixed(1)}">${esc(city)}</text>`;
  }
  return { html: `<g class="mareas">${html}</g><g class="manames" aria-hidden="true">${names}</g>`, named };
}

/** What the circles mean, for the line under the map. */
export function keyHTML(c) {
  const { cuts } = scaleOf(c), s = v => short(v, c.hourly), known = c.areas.some(a => a.pay != null);
  const steps = !cuts.length ? (known ? [[2, "Pay published"]] : [])
    : [[1, `Under ${s(cuts[0])}`], ...cuts.map((v, i) => [i + 2, cuts[i + 1] == null ? `${s(v)} or more` : `${s(v)} to ${s(cuts[i + 1])}`])];
  return `<span>Circle: larger means more jobs</span><span>${c.real ? "Pay adjusted for living costs:" : "Pay:"}</span>${steps.map(([n, words]) => `<span><i class="p${n}"></i>${words}</span>`).join("")}${c.areas.some(a => a.pay == null) ? `<span><i class="pnone"></i>Pay not published</span>` : ""}`;
}

// What O*NET's job zones say about most jobs of the kind.
const ZONES = ["", "Usually takes little or no preparation", "Usually takes a high school diploma or some training", "Usually takes training after high school, such as a trade school, an apprenticeship or an associate's degree",
  "Most of these jobs ask for a bachelor's degree", "Most of these jobs ask for a graduate degree"];
/** "12% more", "8% less" or "about the same" as `than`. */
export function against(v, than) {
  const p = Math.round((v / than - 1) * 100);
  return Math.abs(p) < 3 ? "about the same" : `${Math.abs(p)}% ${p > 0 ? "more" : "less"}`;
}

/** "15% above", "8% below" or "about": prices next to the country's 100. */
const level100 = v => (Math.abs(v - 100) < 1.5 ? "about" : `${Math.round(Math.abs(v - 100))}% ${v > 100 ? "above" : "below"}`);
/** What prices do to the pay in one area, in words. */
function pricesHTML(a, c) {
  if (!a.prices) return " Prices there are not published.";
  const like = feelsLike(a), rents = a.rents == null ? "" : `, and rents ${level100(a.rents) === "about" ? "about average too" : `${level100(a.rents)} it`}`;
  const than = like == null || a.more || c.more || c.pay == null ? "" : `, ${against(like, c.pay)}${Math.abs(like / c.pay - 1) < 0.03 ? " as" : " than"} the country's typical pay`;
  return ` Prices there are ${level100(a.prices)} the national average${rents}.${like == null ? "" : ` <b>Feels like ${payLong({ ...a, pay: like }, c.hourly)}</b>${than}.`}`;
}
/** Which pay the map shades and lists: what is paid, or what it buys. */
export const payChoiceHTML = real => `<div class="cpay" role="group" aria-label="Pay to show">Show pay ${[["paid", "as paid", !real], ["real", "adjusted for living costs", real]].map(([k, words, on]) => `<button type="button" class="btn" data-careerpay="${k}" aria-pressed="${on}">${words}</button>`).join("")}</div>`;

/** The steps taken from career to career, each a way back. */
export const pathHTML = path => (path.length < 2 ? "" : `<nav class="cpath" aria-label="The careers you came through">${path.map((c, i) => (i === path.length - 1 ? `<span aria-current="page">${esc(c.title)}</span>`
  : `<button type="button" class="maplink" data-careerback="${i}">${esc(c.title)}</button><span aria-hidden="true">›</span>`)).join("")}</nav>`);

/**
 * The panel beside the map for one career.
 * @param {{career: object, get: Function, area?: string, by?: string, inView: Function, zoomed: boolean, from: string, pricesFrom: string}} o
 *   career, get: as careerReader gives them, or all of them `adjusted`;
 *   area: the picked area's name; by: "jobs" or "pay"; from: when the figures are from
 */
export function panelHTML({ career: c, get, area, by, inView, zoomed, from, pricesFrom }) {
  const all = [...c.areas, ...c.rural], here = all.find(a => a.name === area);
  const row = a => `<li><button type="button" class="maprole carea" data-area="${esc(a.name)}" aria-pressed="${a === here}"><span class="mr-top"><b>${esc(a.name)}</b><span class="mr-m">${a.pay == null ? "—" : `${short(a.pay, c.hourly)}${a.more ? "+" : ""}`}</span></span><span class="mr-sub">${jobsOf(a)}${other(a, c.hourly)}</span></button></li>`;
  const most = (a, b) => (b.jobs || 0) - (a.jobs || 0);
  const order = by === "pay" ? (a, b) => (rankPay(b) === rankPay(a) ? (b.pay || 0) - (a.pay || 0) : rankPay(b) - rankPay(a)) || most(a, b) : most;
  const shown = c.areas.filter(inView).sort(order);

  const got = here && asPaid(here);
  // Beside a picked area, the related careers are compared there: what else pays in the same place.
  const base = here ?? c;
  const near = c.related.map(get).filter(Boolean).map(r => ({ r, a: here ? [...r.areas, ...r.rural].find(a => a.name === area) || { pay: null, jobs: 0 } : r }));
  const nearRow = ({ r, a }) => {
    const none = here && !a.jobs && a.pay == null;
    const how = a.pay == null ? "" : r.hourly !== c.hourly || base.pay == null || a.more || base.more ? "" : `, ${against(a.pay, base.pay)}`;
    return `<li><button type="button" class="maprole" data-career="${r.code}"><span class="mr-top"><b>${esc(r.title)}</b></span><span class="mr-sub">${none ? "no figures here" : `${esc(payShort(a, r.hourly))}${how}`}</span></button></li>`;
  };
  return `<h3 tabindex="-1">${esc(c.title)}</h3>
    ${c.about ? `<p>${esc(c.about)}</p>` : c.covers ? `<p>Counted together: ${esc(c.covers)}.</p>` : ""}
    <p class="cfacts"><span><b>${c.pay == null ? "Not published" : `${short(c.pay, c.hourly)}${c.more ? "+" : ""}`}</b>typical ${c.hourly ? "hourly " : ""}pay</span><span><b>${nf.format(c.jobs)}</b>jobs, estimated</span></p>
    ${c.zone ? `<p>${ZONES[c.zone]}.</p>` : ""}
    ${here ? `<div class="chere"><h4>${esc(here.name)}</h4><p>${here.jobs == null ? "The number of jobs is not published" : plural(here.jobs, "job")}. ${got.pay == null ? "Pay is not published." : `Typical pay ${payLong(got, c.hourly)}${c.pay == null || got.more || c.more ? "" : `, ${against(got.pay, c.pay)}${Math.abs(got.pay / c.pay - 1) < 0.03 ? " as" : " than"} across the country`}.`}${pricesHTML(got, c)}</p>
      <p class="mapacts">${here.x == null ? "" : `<button type="button" class="maplink" data-areazoom>Zoom in here</button>`}<button type="button" class="maplink" data-area="${esc(here.name)}" aria-pressed="true">Back to the whole country's figures</button></p></div>` : ""}
    ${near.length ? `<h4>Careers close to it${here ? `, in ${esc(mainCity(here))}` : ""}</h4><p>Typical pay${here && c.real ? " adjusted for living costs" : ""}, next to ${here ? "this career there" : "this career"}. Pick one to see it on the map.</p><ul class="cnear">${near.map(nearRow).join("")}</ul>` : ""}
    <h4>${zoomed ? "Areas in this view" : "Where the jobs are"}</h4>
    <p>${c.real ? "Pay here is adjusted: what it would buy at the country's average prices." : "“Feels like” is what the pay would buy at the country's average prices."}</p>
    ${shown.length ? `<p class="csort">Show first: <button type="button" class="maplink" data-careersort="jobs" aria-pressed="${by !== "pay"}">most jobs</button> <button type="button" class="maplink" data-careersort="pay" aria-pressed="${by === "pay"}">highest pay</button></p><ul>${shown.slice(0, 40).map(row).join("")}</ul>` : "<p>No figures are published for the areas in view.</p>"}
    ${c.rural.length ? `<details><summary>Outside the metropolitan areas (${c.rural.length})</summary><p>These regions are too wide for one spot on the map.</p><ul>${[...c.rural].sort(order).map(row).join("")}</ul></details>` : ""}
    <p class="ccredit">Jobs and pay are estimates by the U.S. Bureau of Labor Statistics, ${esc(from)}. They leave out the self-employed, and the pay for the whole country is worked out from the areas. Prices are the regional price parities of the U.S. Bureau of Economic Analysis, ${esc(pricesFrom)}: goods, services and rents for the average household. Taxes and the price of buying a home are not in them. Regions outside the metropolitan areas have the average prices of all such regions in their state. Descriptions, titles and related careers include information from the O*NET 31.1 Database by the U.S. Department of Labor, Employment and Training Administration (USDOL/ETA), used under the <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">CC BY 4.0</a> license. O*NET® is a trademark of USDOL/ETA. Job Hound has modified the information; USDOL/ETA has not approved, endorsed, or tested these modifications.</p>`;
}

/** The rows under the search box: `{code, title, as}` each; `active` is the one the arrow keys are on. */
export const optionsHTML = (list, active, empty) => (list.length ? list.map((c, i) => `<li role="option" id="mapcareer-${i}" data-careerpick="${esc(c.code)}" aria-selected="${i === active}"><b>${esc(c.title)}</b>${c.as ? `<span>${esc(c.as)}</span>` : ""}</li>`).join("") : `<li class="none" role="option" aria-disabled="true" aria-selected="false">${esc(empty)}</li>`);
