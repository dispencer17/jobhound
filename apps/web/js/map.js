// The job map: the roles the search and filters show, on the United States.
// Every role is a dot of its own, brighter for a better match; roles in one
// place sit together, and places split apart as the map comes closer. The
// outline, the counties and the place list are files of the app, so no map
// service learns where anyone is looking. The big ones are fetched when the
// map is first opened, the counties when it is first zoomed, and the careers
// (careers.js, careermap.js) when someone first looks for one.
import { esc } from "./util.js";
import { placeReader } from "./places.js";
import { adjusted, careerReader } from "./careers.js";
import { circles, keyHTML, panelHTML, pathHTML, payChoiceHTML, optionsHTML } from "./careermap.js";

const plural = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;
const companies = jobs => { const n = new Set(jobs.map(j => j.company)).size; return n === 1 ? "one company" : `${n} companies`; };

/** Each role by where it is: places on the map, remote, or nowhere the map knows. */
export function sortOnMap(list, read) {
  const places = new Map(), remote = [], nowhere = [];
  for (const j of list) {
    const at = read(j.loc);
    const isRemote = at.remote || j.remote === true;
    if (isRemote) remote.push(j);
    if (!isRemote && !at.spots.length) nowhere.push(j);
    for (const s of at.spots) {
      if (!places.has(s.name)) places.set(s.name, { ...s, jobs: [] });
      places.get(s.name).jobs.push(j);
    }
  }
  return { places: [...places.values()], remote, nowhere };
}

// ---------- the view ----------
const W = 975, H = 610;      // the drawing us-map.js is made on
const MAX_ZOOM = 40;
const DETAIL = 1.6;          // from this zoom on, the finer lines
const COUNTIES = 3;
/** The part of the map shown: `z` times as close as the whole country, around the point x, y. */
export function clampView(v) {
  const z = Math.min(MAX_ZOOM, Math.max(1, Number(v?.z) || 1)), w = W / 2 / z, h = H / 2 / z;
  const mid = (n, half, max, was) => Math.min(max - half, Math.max(half, Number.isFinite(n) ? n : was));
  return { z, x: mid(v?.x, w, W, W / 2), y: mid(v?.y, h, H, H / 2) };
}
/** The view that shows a box of the map, with some room around it. */
export const viewOf = ([l, t, r, b]) => clampView({ z: Math.min(14, W / (r - l + 1) / 1.2, H / (b - t + 1) / 1.2), x: (l + r) / 2, y: (t + b) / 2 });
/** `by` times closer, with the point at px, py of the screen kept where it is. */
export function zoomAt(v, by, width, px = width / 2, py = (width / W) * H / 2) {
  const z = Math.min(MAX_ZOOM, Math.max(1, v.z * by)), k = width / W, dx = px - width / 2, dy = py - (k * H) / 2;
  return clampView({ z, x: v.x + dx / k / v.z - dx / k / z, y: v.y + dy / k / v.z - dy / k / z });
}
const onScreen = (v, width) => { const k = width / W; return p => [(p.x - v.x) * k * v.z + width / 2, (p.y - v.y) * k * v.z + (k * H) / 2]; };

// ---------- dots ----------
// Dots are laid like the seeds of a sunflower: each a fixed turn from the last,
// a little further out, so any number of them packs evenly.
const TURN = Math.PI * (3 - Math.sqrt(5));
function swarm(n, r, most) {
  const step = q => (2 * q + 1) / 1.65, reach = q => (n === 1 ? q : step(q) * Math.sqrt(n - 0.5) + q);
  const q = Math.max(1.6, reach(r) > most ? r * most / reach(r) : r);
  return { r: q, R: reach(q), at: i => (n === 1 ? [0, 0] : [Math.cos(i * TURN) * step(q) * Math.sqrt(i + 0.5), Math.sin(i * TURN) * step(q) * Math.sqrt(i + 0.5)]) };
}
const dots = (n, z, width) => {
  const size = Math.min(1, Math.max(0.7, width / 800));   // smaller on a phone, with the map
  return swarm(n, Math.min(9, 4.2 + 1.3 * Math.log2(z)) * size, Math.min(60, width * 0.07) * (1 + 0.25 * Math.log2(z)));
};

/** Places whose dots would run into each other at zoom `z`, joined where most roles are. */
export function groupSpots(places, z = 1, width = W) {
  const k = (width / W) * z;
  let groups = [...places].sort((a, b) => b.jobs.length - a.jobs.length || (a.name < b.name ? -1 : 1))
    .map(p => ({ name: p.name, x: p.x, y: p.y, places: [p], jobs: p.jobs, R: dots(p.jobs.length, z, width).R }));
  for (let was = -1; was !== groups.length;) {
    was = groups.length;
    const out = [];
    for (const g of groups) {
      const near = out.find(o => Math.hypot(o.x - g.x, o.y - g.y) * k < o.R + g.R + 2);
      if (!near) { out.push(g); continue; }
      near.places.push(...g.places);
      near.jobs = [...new Set([...near.jobs, ...g.jobs])];
      near.R = dots(near.jobs.length, z, width).R;
    }
    groups = out;
  }
  return groups;
}

const cityOf = name => name.replace(/, [A-Z]{2}$/, "");
const title = g => (g.places.length === 1 ? g.name
  : g.places.length === 2 ? `${cityOf(g.places[0].name)} and ${cityOf(g.places[1].name)}`
    : `${cityOf(g.name)} and ${g.places.length - 1} places nearby`);
const best = (jobs, score) => jobs.reduce((m, j) => { const v = score(j); return v != null && (m == null || v > m) ? v : m; }, null);
const shade = m => (m == null ? "none" : m >= 75 ? "high" : m >= 65 ? "mid" : "low");
const isNew = (j, today) => {
  const days = (Date.parse(today) - Date.parse(j.addedDate || "")) / 86400000;
  return days >= 0 && days <= 7;
};

// ---------- what is drawn ----------
const NAMED_FROM = { 1: 1.8, 2: 5, 3: 10 };   // the zoom from which a town of that size is named
const f1 = n => n.toFixed(1);

// What changes with every frame of a move: the dots, and the names between them.
function marks({ list, read, width, view, pick, open, score, known, today, chosen, area, signals }) {
  const h = Math.round(H * width / W) + 16, at = onScreen(view, width);
  const { places } = sortOnMap(list, read);
  const groups = groupSpots(places, view.z, width);
  const inView = p => { const [x, y] = at(p); return x > -5 && x < width + 5 && y > -5 && y < h + 5; };
  const shown = groups.filter(g => { const [x, y] = at(g); return x > -g.R && x < width + g.R && y > -g.R && y < h + g.R; });

  // Names go where there is room: first beside dots, those with most roles first, then towns, then states.
  const taken = shown.map(g => { const [x, y] = at(g); return [x - g.R, y - g.R, x + g.R, y + g.R]; });
  const room = (x, y, words, own = -1) => {
    const w = words.length * 3.6 + 2, box = [x - w, y - 11, x + w, y + 3];
    if (box[0] < 0 || box[2] > width || box[1] < 0 || box[3] > h) return false;
    if (taken.some((t, n) => n !== own && box[0] < t[2] && box[2] > t[0] && box[1] < t[3] && box[3] > t[1])) return false;
    taken.push(box);
    return true;
  };
  // Growing companies are diamonds. Several in one town stand in a row under its dots.
  const row = new Map(), growing = signals.map(s => ({ s, spot: s.place && read(s.place).spots[0] })).filter(g => g.spot).map(({ s, spot }) => {
    const [x, y] = at(spot), n = row.get(spot.name) || 0, home = shown.find(g => g.places.some(p => p.name === spot.name));
    row.set(spot.name, n + 1);
    return { s, x: x + n * 15, y: home ? at(home)[1] + home.R + 25 : y };
  }).filter(({ x, y }) => x > 0 && x < width && y > 0 && y < h);
  for (const { x, y } of growing) taken.push([x - 8, y - 8, x + 8, y + 8]);
  const named = new Set();
  const dotsHTML = shown.map((g, i) => {
    const n = g.jobs.length, on = g.places.some(p => p.name === pick), m = best(g.jobs, score), star = g.jobs.some(known);
    const fresh = g.jobs.filter(j => isNew(j, today)).length, s = dots(n, view.z, width), [x, y] = at(g), city = cityOf(g.name);
    const label = `${title(g)}: ${plural(n, "role")}, ${m == null ? "not scored yet" : `best match ${m}`}${fresh ? `, ${fresh} new this week` : ""}${star ? ", you know someone at a company here" : ""}`;
    const sorted = [...g.jobs].sort((a, b) => (score(b) ?? -1) - (score(a) ?? -1) || (a.id < b.id ? -1 : 1));
    const hasRoom = room(x, y + g.R + 14, city, i);
    if (hasRoom) named.add(city);
    return `<g class="mspot${on ? " on" : ""}" data-spot="${esc(g.name)}" tabindex="0" role="button" aria-pressed="${on}" aria-label="${esc(label)}" transform="translate(${f1(x)},${f1(y)})">
      <circle class="hit" r="${f1(Math.max(16, g.R + 4))}"><title>${esc(label)}</title></circle>${sorted.map((j, d) => {
        const [dx, dy] = s.at(d), v = score(j);
        return `<circle class="dot ${shade(v)}${isNew(j, today) ? " fresh" : ""}${j.id === open ? " open" : ""}" data-maprole="${esc(j.id)}" cx="${f1(dx)}" cy="${f1(dy)}" r="${f1(s.r)}"><title>${esc(`${j.role}, ${j.company}${v == null ? "" : `, match ${v}`}`)}</title></circle>`;
      }).join("")}${hasRoom ? `<text y="${f1(g.R + 14)}">${esc(city)}${n > 1 ? ` <tspan class="n">${n}</tspan>` : ""}</text>` : ""}${star ? `<text class="star" x="${f1(g.R * 0.75 + 5)}" y="${f1(-g.R * 0.6)}">★</text>` : ""}</g>`;
  }).join("");

  const signalsHTML = growing.map(({ s, x, y }) => {
    const on = pick === `sig:${s.id}`, label = `${s.company}, ${s.place}: may hire soon`;
    return `<g class="msig${on ? " on" : ""}" data-spot="sig:${esc(s.id)}" tabindex="0" role="button" aria-pressed="${on}" aria-label="${esc(label)}" transform="translate(${f1(x)},${f1(y)})"><circle class="hit" r="13"><title>${esc(label)}</title></circle><path d="M0,-6.5L6.5,0L0,6.5L-6.5,0Z"/>${room(x, y + 19, s.company) ? `<text y="19">${esc(s.company)}</text>` : ""}</g>`;
  }).join("");
  const jobs = chosen && circles(chosen, { z: view.z, width, at, room, pick: area });
  for (const n of jobs?.named || []) named.add(n);
  let names = "", count = 0;
  for (const t of read.towns || []) {
    if (count >= 45) break;
    if (view.z < NAMED_FROM[t.size]) break;      // biggest first: the rest are smaller still
    if (!inView(t) || named.has(t.name)) continue;
    const [x, y] = at(t);
    if (room(x, y - 5, t.name)) { count++; names += `<circle cx="${f1(x)}" cy="${f1(y)}" r="1.6"/><text x="${f1(x)}" y="${f1(y - 5)}">${esc(t.name)}</text>`; }
  }
  if (view.z < 6) for (const s of read.states || []) {
    const [x, y] = at(s), words = view.z < 2.5 ? s.code : s.name;
    if (inView(s) && room(x, y + 4, words)) names += `<text class="st" x="${f1(x)}" y="${f1(y + 4)}">${esc(words)}</text>`;
  }
  return { html: `<g class="mnames" aria-hidden="true">${names}</g>${jobs?.html || ""}${dotsHTML}${signalsHTML}`, groups, inView, growing: growing.length };
}
const place = (view, width) => { const k = width / W; return `translate(${(width / 2 - view.x * k * view.z).toFixed(2)},${((k * H) / 2 - view.y * k * view.z).toFixed(2)}) scale(${(k * view.z).toFixed(4)})`; };

/** The map in parts, each replaced on its own when it changes. */
function parts(o) {
  const { list, read, outline, detail, view, pick, open, score, known, today, chosen } = o;
  const near = !!detail && view.z >= DETAIL, lines = near ? detail : outline;
  const { html, groups, inView, growing } = marks(o);
  const signal = pick.startsWith("sig:") && o.signals.find(s => `sig:${s.id}` === pick);
  const { places, remote, nowhere } = sortOnMap(list, read);
  const picked = groups.find(g => g.places.some(p => p.name === pick));

  const inState = new Map();
  for (const p of places) { const st = p.name.slice(-2); for (const j of p.jobs) (inState.get(st) || inState.set(st, new Set()).get(st)).add(j.id); }
  const option = s => `<option value="${s.code}">${esc(s.name)}${inState.has(s.code) ? ` (${inState.get(s.code).size})` : ""}</option>`;
  const states = read.states || [], withRoles = states.filter(s => inState.has(s.code)), others = states.filter(s => !inState.has(s.code));

  const off = (id, words, jobs) => (jobs.length ? `<button class="btn" type="button" data-spot="${id}" aria-pressed="${pick === id}">${words}: ${jobs.length}</button>` : "");
  const here = [...new Set(places.filter(inView).flatMap(p => p.jobs))].sort((a, b) => (score(b) ?? -1) - (score(a) ?? -1));
  const side = picked ? { name: title(picked), jobs: picked.jobs, many: picked.places.length > 1, at: picked.name, closer: picked.places.length > 1 && view.z < MAX_ZOOM }
    : pick === "remote" && remote.length ? { name: "Remote", jobs: remote, at: pick }
      : pick === "nowhere" && nowhere.length ? { name: "No U.S. city given", jobs: nowhere, many: true, at: pick }
        : chosen ? null : view.z > 1.05 ? { name: "In this view", jobs: here, many: true } : null;
  const row = j => {
    const m = score(j);
    return `<li><button type="button" class="maprole" data-maprole="${esc(j.id)}" aria-pressed="${j.id === open}">
      <span class="mr-top"><b>${esc(j.role)}</b><span class="mr-m">${m == null ? "—" : m}</span></span>
      <span class="mr-sub">${esc(j.company)}${side.many ? `, ${esc(j.loc)}` : ""}</span>
      <span class="mr-sub">${esc(j.status)}${j.salary ? `, ${esc(j.salary)}` : ""}${isNew(j, today) ? `, <span class="mr-new">new this week</span>` : ""}${known(j) ? ", you know someone there" : ""}</span></button></li>`;
  };
  const top = [...groups].sort((a, b) => b.jobs.length - a.jobs.length)[0];
  return {
    tools: `<label for="mapgo">Look at</label> <select class="edit" id="mapgo"><option value="">Choose a state…</option><option value="*">The whole country</option>${withRoles.length ? `<optgroup label="Where your roles are">${withRoles.map(option).join("")}</optgroup>` : ""}<optgroup label="${withRoles.length ? "Other states" : "States"}">${others.map(option).join("")}</optgroup></select>`,
    base: `<path class="land" d="${lines.LAND}"/>${near && view.z >= COUNTIES ? `<path class="counties" d="${detail.COUNTY_LINES}"/>` : ""}<path class="lines" d="${lines.STATE_LINES}"/>`,
    marks: html,
    off: off("remote", "Remote", remote) + off("nowhere", "No U.S. city given", nowhere),
    path: chosen ? pathHTML(o.path) + payChoiceHTML(!!chosen.real) : o.careersFailed ? `<p class="cpath">The careers could not be loaded. Check that Job Hound is running, then refresh this page.</p>` : "",
    key: `${chosen ? `<div>${keyHTML(chosen)}</div>` : ""}<div><span>Each dot is one role</span><span><i class="high"></i>Match 75 or more</span><span><i class="mid"></i>65 to 74</span><span><i class="low"></i>Under 65</span><span><i class="none"></i>Not scored yet</span><span><i class="fresh"></i>New this week</span>${list.some(known) ? "<span><b>★</b>You know someone at a company here</span>" : ""}${growing ? `<span><i class="grow"></i>May hire soon</span>` : ""}</div>`,
    side: signal ? `${o.signalHTML(signal)}<p class="mapacts"><button type="button" class="maplink" data-spot="sig:${esc(signal.id)}" aria-pressed="true">Close</button></p>`
      : side
      ? `<h3>${esc(side.name)}</h3><p>${side.jobs.length ? `${plural(side.jobs.length, "role")} at ${companies(side.jobs)}. Pick one to open it below the map.` : "None of your roles are here."}</p>
        ${side.at ? `<p class="mapacts">${side.closer ? `<button type="button" class="maplink" data-mapzoom="here">Zoom in to split these up</button>` : ""}<button type="button" class="maplink" data-spot="${esc(side.at)}" aria-pressed="true">${chosen ? `Back to ${esc(chosen.title)}` : view.z > 1.05 ? "Show everything in view" : "Clear"}</button></p>` : ""}
        ${side.jobs.length ? `<ul>${side.jobs.map(row).join("")}</ul>` : ""}`
      : chosen ? panelHTML({ career: chosen, get: o.get, pricesFrom: o.careers.pricesFrom, area: o.area, by: o.by, inView, zoomed: view.z > 1.05, from: o.from })
        : `<h3>Pick a dot</h3>${list.length ? "" : "<p>No roles match your filters. You can still explore careers.</p>"}<p>Each dot is one of your roles. Brighter means a better match. Scroll, pinch or use + to zoom in, and drag to move.</p>${top ? `<p>Most of your roles in one place: <button type="button" class="maplink" data-spot="${esc(top.name)}">${esc(title(top))}</button>, ${top.jobs.length}.</p>` : ""}<p>Or type a job title above the map to see where that career is, what it pays there, and where it could take you.</p>`
  };
}
const NONE = { LAND: "", STATE_LINES: "" };
/** The careers on the way to the one shown (`path`, the last of them), as far as this list knows them. */
function withDefaults(o) {
  const get = code => { const c = o.careers.get(code); return c && o.career.real === true ? adjusted(c) : c; };
  const path = (o.careers && Array.isArray(o.career?.path) ? o.career.path : []).map(get).filter(Boolean);
  return { outline: NONE, detail: null, pick: "", open: "", known: () => false, signals: [], ...o, view: clampView(o.view), path, get, chosen: path.at(-1) || null, area: o.career?.area || "", by: o.career?.by || "jobs" };
}

/**
 * The map and the roles beside it, as HTML.
 * @param {{list: object[], read: Function, outline?: object, detail?: object|null, width: number, view?: {z:number, x:number, y:number},
 *   pick?: string, open?: string, score: (j: object) => number|null, known?: (j: object) => boolean, today: string}} o
 *   outline, detail: us-map.js and us-detail.js; pick: a place name, "remote", "nowhere" or "";
 *   open: the role whose card is shown; known: you have met someone at that role's company;
 *   careers: what careerReader gives, once loaded; career: `{path: string[], area: string, by: "jobs"|"pay", real: boolean}`, real for pay adjusted for living costs, the last of `path` is on the map;
 *   from: when the careers' figures are from;
 *   signals, signalHTML: companies that may hire soon and how one is shown (signals.js); picked as "sig:<id>"
 */
export function mapHTML(o) {
  const d = withDefaults(o), p = parts(d), h = Math.round(H * d.width / W) + 16;
  return `<div class="maplay"><div class="mapmain"><div class="maptools"><div class="mapcareer"><label for="mapcareer">Explore a career</label>
        <div class="cbox"><input class="edit" id="mapcareer" type="text" autocomplete="off" spellcheck="false" placeholder="Any job title" role="combobox" aria-expanded="false" aria-autocomplete="list" aria-controls="mapcareers"><ul id="mapcareers" role="listbox" aria-label="Careers" hidden></ul></div>
        <button type="button" class="btn" data-careeroff${d.chosen ? "" : " hidden"}>Clear career</button></div><span data-part="tools">${p.tools}</span>
      <div class="mapzoom"><button type="button" class="btn" data-mapzoom="in" aria-label="Zoom in">+</button><button type="button" class="btn" data-mapzoom="out" aria-label="Zoom out">−</button><button type="button" class="btn" data-mapzoom="all" aria-label="Show the whole country" title="The whole country">⤢</button></div></div>
    <div data-part="path">${p.path}</div>
    <div class="mapstage${d.view.z > 1 ? " close" : ""}"><svg width="${d.width}" height="${h}" viewBox="0 0 ${d.width} ${h}" role="group" aria-label="Your roles, and the career you chose, on a map of the United States">
      <g class="mbase" data-part="base" transform="${place(d.view, d.width)}" aria-hidden="true">${p.base}</g><g data-part="marks">${p.marks}</g></svg></div>
    <div class="mapoff" data-part="off">${p.off}</div><div class="mapkey" data-part="key">${p.key}</div>
  </div><div class="mapside" data-part="side" aria-live="polite">${p.side}</div></div>`;
}

// ---------- on the page ----------
let ready = null, loading = null, last = null, wired = null;
let view = clampView(), drawn = null;   // drawn: what each part on the page was made from
let detailAsked = false, frame = 0, settle = 0, flying = 0;

async function load() {
  const [{ PLACES }, outline] = await Promise.all([import("./us-places.js"), import("./us-map.js")]);
  ready = { read: placeReader(PLACES), outline, detail: null };
}
// Without the finer lines the map still works, only coarser: a failure is tried again at the next zoom.
function wantDetail() {
  if (detailAsked || !ready || ready.detail || view.z < DETAIL) return;
  detailAsked = true;
  import("./us-detail.js").then(m => { ready.detail = m; draw(); }, () => { detailAsked = false; });
}

/** The careers, fetched the first time someone looks for one, or comes back to one. */
let careersLoading = null;
function wantCareers() {
  if (!ready || ready.careers) return Promise.resolve();
  return (careersLoading ||= Promise.all(["./us-careers.js", "./us-career-pay.js", "./us-career-regions.js", "./us-career-titles.js", "./us-prices.js"].map(f => import(f))).then(([list, pay, regions, titles, prices]) => {
    Object.assign(ready, { careers: careerReader({ ...list, ...pay, ...regions, ...titles, ...prices }), from: list.FIGURES_FROM, careersFailed: false });
    draw();
  }, () => { if (ready) ready.careersFailed = true; draw(); }).finally(() => { careersLoading = null; }));
}

const widthOf = el => { const full = el.clientWidth || 900; return full > 820 ? full - 320 : full; };
const input = () => withDefaults({ ...ready, ...last.data, view, width: widthOf(last.el) });
const FOCUS = "g[data-spot], button[data-spot], button[data-maprole], [data-mapzoom], #mapgo, button[data-area], [data-career], [data-careersort], [data-careerpay], [data-careerback]";
const keyOf = e => e.id || e.dataset.mapzoom || e.dataset.maprole || (e.dataset.area ? `area ${e.dataset.area}` : "") || e.dataset.careersort || e.dataset.careerpay || (e.dataset.career ? `to ${e.dataset.career}` : "") || (e.dataset.careerback ? `back ${e.dataset.careerback}` : "") || `${e.tagName}${e.dataset.spot}`;

/** Put the parts that changed on the page, keeping the keyboard's place and the list's scroll. */
function put(fresh) {
  const { el } = last, at = document.activeElement, held = at && el.contains(at) && at.matches(FOCUS) ? keyOf(at) : null;
  for (const [name, html] of Object.entries(fresh)) {
    if (drawn[name] === html) continue;
    const part = el.querySelector(`[data-part="${name}"]`), scroll = part.querySelector("ul")?.scrollTop || 0;
    const samePick = drawn.pick === last.data.pick && drawn.career === last.data.career?.path?.at(-1);
    part.innerHTML = html;
    drawn[name] = html;
    const ul = part.querySelector("ul");
    if (ul && samePick) ul.scrollTop = scroll;
    if (name === "side" && !samePick) part.scrollTop = 0;
  }
  if (held && document.activeElement !== at) [...el.querySelectorAll(FOCUS)].find(e => keyOf(e) === held)?.focus({ preventScroll: true });
}
function draw() {
  if (!last || !ready) return;
  const { el } = last, o = input(), h = Math.round(H * o.width / W) + 16;
  if (!drawn || !el.querySelector(".maplay")) { el.innerHTML = mapHTML(o); drawn = { ...parts(o) }; }
  else {
    const svg = el.querySelector(".mapstage svg");
    svg.setAttribute("width", o.width); svg.setAttribute("height", h); svg.setAttribute("viewBox", `0 0 ${o.width} ${h}`);
    move(o);
    put(parts(o));
  }
  el.querySelector("[data-careeroff]").hidden = !o.chosen;
  drawn.pick = last.data.pick;
  drawn.career = last.data.career?.path?.at(-1);
}
function move(o) {
  const { el } = last;
  el.querySelector(".mbase").setAttribute("transform", place(o.view, o.width));
  el.querySelector(".mapstage").classList.toggle("close", o.view.z > 1);
}
// While the map moves only the lines, dots and names follow; the list beside it when it comes to rest.
function show(next) {
  view = clampView(next);
  wantDetail();
  frame ||= requestAnimationFrame(() => {
    frame = 0;
    if (!last || !drawn) return;
    const o = input();
    move(o);
    put({ marks: marks(o).html });
  });
  clearTimeout(settle);
  settle = setTimeout(() => { if (!last || !drawn) return; draw(); last.data.onView?.(view); }, 140);
}
function fly(to) {
  cancelAnimationFrame(flying);
  to = clampView(to);
  if (globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return show(to);
  const from = view, start = performance.now();
  // Zoom evenly to the eye, and keep the point both views share still.
  const step = now => {
    const t = Math.min(1, (now - start) / 320), e = 1 - (1 - t) ** 3, z = from.z * (to.z / from.z) ** e;
    const s = Math.abs(to.z - from.z) < 1e-6 ? e : (1 / from.z - 1 / z) / (1 / from.z - 1 / to.z);
    show(t === 1 ? to : { z, x: from.x + (to.x - from.x) * s, y: from.y + (to.y - from.y) * s });
    if (t < 1) flying = requestAnimationFrame(step);
  };
  flying = requestAnimationFrame(step);
}

function wire(el) {
  wired = el;
  let was = el.clientWidth;
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => { if (el.clientWidth && el.clientWidth !== was) { was = el.clientWidth; draw(); } }).observe(el);
  const stage = e => e.target.closest?.(".mapstage")?.querySelector("svg");
  const local = (svg, e) => { const b = svg.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; };
  const width = () => widthOf(el);

  el.addEventListener("wheel", e => {
    const svg = stage(e);
    // Already the whole country, or as close as it goes: the page scrolls as usual.
    if (!svg || (e.deltaY > 0 ? view.z <= 1 : view.z >= MAX_ZOOM)) return;
    e.preventDefault();
    cancelAnimationFrame(flying);
    const lines = e.deltaMode === 1 ? 33 : 1;
    show(zoomAt(view, Math.exp(-Math.max(-150, Math.min(150, e.deltaY * lines)) * (e.ctrlKey ? 0.01 : 0.0025)), width(), ...local(svg, e)));
  }, { passive: false });

  // One finger or the mouse drags, two fingers pinch. A press that did not move is a click.
  const down = new Map();
  let dragged = false;
  el.addEventListener("pointerdown", e => {
    const svg = stage(e);
    if (!svg || e.button > 0) return;
    if (!down.size) dragged = false;
    down.set(e.pointerId, local(svg, e));
    cancelAnimationFrame(flying);
  });
  el.addEventListener("pointermove", e => {
    const was = down.get(e.pointerId), svg = el.querySelector(".mapstage svg");
    if (!was || !svg) return;
    const now = local(svg, e), k = (width() / W) * view.z;
    if (!dragged && down.size === 1 && Math.hypot(now[0] - was[0], now[1] - was[1]) < 5) return;
    if (!dragged) { dragged = true; try { svg.setPointerCapture(e.pointerId); } catch { /* the press is already over */ } }
    const other = [...down].find(([id]) => id !== e.pointerId)?.[1];
    down.set(e.pointerId, now);
    if (other) {
      const far = (a, b) => Math.max(10, Math.hypot(a[0] - b[0], a[1] - b[1])), mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const m0 = mid(was, other), m1 = mid(now, other), v = zoomAt(view, far(now, other) / far(was, other), width(), ...m0), k1 = (width() / W) * v.z;
      show({ ...v, x: v.x - (m1[0] - m0[0]) / k1, y: v.y - (m1[1] - m0[1]) / k1 });
    } else show({ ...view, x: view.x - (now[0] - was[0]) / k, y: view.y - (now[1] - was[1]) / k });
  });
  const up = e => down.delete(e.pointerId);
  addEventListener("pointerup", up);
  addEventListener("pointercancel", up);
  el.addEventListener("click", e => { if (dragged && stage(e)) { dragged = false; e.stopImmediatePropagation(); e.preventDefault(); } }, true);
  el.addEventListener("dblclick", e => { const svg = stage(e); if (svg && !e.target.closest("[data-spot]")) fly(zoomAt(view, 2.2, width(), ...local(svg, e))); });

  wireCareers(el, width);
  el.addEventListener("click", e => {
    const how = e.target.closest?.("[data-mapzoom]")?.dataset.mapzoom;
    if (how === "in" || how === "out") fly(zoomAt(view, how === "in" ? 1.8 : 1 / 1.8, width()));
    else if (how === "all") fly({ z: 1 });
    else if (how === "here") {
      const g = groupSpots(sortOnMap(last.data.list, ready.read).places, view.z, width()).find(x => x.places.some(p => p.name === last.data.pick));
      if (!g) return;
      const xs = g.places.map(p => p.x), ys = g.places.map(p => p.y), box = viewOf([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
      fly({ ...box, z: Math.max(box.z, view.z * 1.8) });
    }
  });
  el.addEventListener("change", e => {
    if (e.target.id !== "mapgo") return;
    const s = ready.read.states.find(x => x.code === e.target.value), all = e.target.value === "*";
    e.target.value = "";
    if (all) fly({ z: 1 }); else if (s) fly(viewOf(s.box));
  });
  el.addEventListener("keydown", e => {
    if (!stage(e) || e.ctrlKey || e.metaKey || e.altKey) return;
    const step = 60 / view.z, go = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (e.key === "+" || e.key === "=") show(zoomAt(view, 1.5, width()));
    else if (e.key === "-") show(zoomAt(view, 1 / 1.5, width()));
    else if (go && view.z > 1) show({ ...view, x: view.x + go[0], y: view.y + go[1] });
    else return;
    e.preventDefault();
  });
}

// ---------- careers ----------
const MOST_STEPS = 6;
function wireCareers(el, width) {
  let options = [], active = -1, asked = 0;
  const box = () => el.querySelector("#mapcareer"), listEl = () => el.querySelector("#mapcareers");
  const now = () => ({ path: [], area: "", by: "jobs", ...last.data.career });
  // Another career, or another area of it. The keyboard's place goes to the panel when what was pressed is gone.
  const choose = next => {
    const held = el.querySelector(".mapside")?.contains(document.activeElement);
    last.data.onCareer?.({ ...now(), ...next });
    if (held && !el.contains(document.activeElement)) el.querySelector(".mapside h3")?.focus({ preventScroll: true });
  };
  const close = () => { const b = box(); if (!b) return; listEl().hidden = true; b.setAttribute("aria-expanded", "false"); b.removeAttribute("aria-activedescendant"); active = -1; };
  const list = () => {
    const b = box();
    if (!b || !ready?.careers) return;
    const text = b.value.trim(), ul = listEl();
    // Before anything is typed: the careers of the roles already saved.
    options = text ? ready.careers.find(text) : [...new Set(last.data.list.map(j => ready.careers.named(j.role)).filter(Boolean))].slice(0, 8).map(c => ({ code: c, title: ready.careers.get(c).title, as: "" }));
    if (active >= options.length) active = -1;
    ul.innerHTML = (text || !options.length ? "" : `<li class="none" role="presentation">From your roles</li>`) + optionsHTML(options, active, text ? "No career by that name. Try a shorter or more common title." : "Type a job title, such as nurse or plant manager.");
    ul.hidden = false;
    b.setAttribute("aria-expanded", "true");
    if (active >= 0) { b.setAttribute("aria-activedescendant", `mapcareer-${active}`); ul.querySelector(`#mapcareer-${active}`)?.scrollIntoView({ block: "nearest" }); } else b.removeAttribute("aria-activedescendant");
  };
  const open = async () => {
    const mine = ++asked;
    if (!ready?.careers) { const ul = listEl(); ul.innerHTML = `<li class="none">Loading the careers…</li>`; ul.hidden = false; await wantCareers(); }
    if (mine !== asked || document.activeElement !== box()) return;
    if (ready?.careers) list(); else close();
  };
  const take = code => { const b = box(); b.value = ""; close(); choose({ path: [code], area: "" }); b.blur(); };

  el.addEventListener("focusin", e => { if (e.target.id === "mapcareer") { e.target.select(); open(); } });
  el.addEventListener("focusout", e => { if (e.target.id === "mapcareer") { asked++; close(); } });
  el.addEventListener("input", e => { if (e.target.id === "mapcareer") { active = -1; open(); } });
  el.addEventListener("keydown", e => {
    if (e.target.id !== "mapcareer") return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!options.length) return;
      active = e.key === "ArrowDown" ? (active + 1) % options.length : active <= 0 ? options.length - 1 : active - 1;
      list();
    } else if (e.key === "Enter") {
      e.preventDefault();
      const pick = options[active >= 0 ? active : box().value.trim() ? 0 : -1];
      if (pick && !listEl().hidden) take(pick.code);
    } else if (e.key === "Escape") { if (listEl().hidden) box().value = ""; else { e.stopPropagation(); close(); } }
  });
  // A press on the list must not take the keyboard from the box before the click arrives.
  el.addEventListener("pointerdown", e => { if (e.target.closest?.("#mapcareers")) e.preventDefault(); });
  el.addEventListener("mousedown", e => { if (e.target.closest?.("#mapcareers")) e.preventDefault(); });

  el.addEventListener("click", e => {
    const hit = name => e.target.closest?.(`[data-${name}]`), { path, area } = now();
    const picked = hit("careerpick"), career = hit("career"), back = hit("careerback"), at = hit("area"), sort = hit("careersort"), pay = hit("careerpay");
    if (e.target.id === "mapcareer" && listEl().hidden) open();
    if (picked) take(picked.dataset.careerpick);
    else if (career) choose({ path: [...path.filter(c => c !== career.dataset.career), career.dataset.career].slice(-MOST_STEPS) });
    else if (back) choose({ path: path.slice(0, Number(back.dataset.careerback) + 1) });
    else if (sort) choose({ by: sort.dataset.careersort });
    else if (pay) choose({ real: pay.dataset.careerpay === "real" });
    else if (hit("careeroff")) { choose({ path: [], area: "" }); box().focus(); }
    else if (hit("areazoom")) {
      const a = ready.careers.areas.find(x => x.name === area);
      if (a?.x != null) fly({ z: Math.max(view.z * 1.5, 7), x: a.x, y: a.y });
    } else if (at && !e.target.closest("[data-spot]")) choose({ area: at.dataset.area === area ? "" : at.dataset.area });
  });
}

/** Draw into `el`; `data` is mapHTML's list, pick, open, score, known, today and career, the view to start from, and onView(view) and onCareer(career), called when they change. */
export function renderMap(el, data) {
  if (!last) view = clampView(data.view);
  last = { el, data };
  if (!ready) {
    el.innerHTML = `<div class="empty">Loading the map…</div>`;
    drawn = null;
    // A failed load is forgotten, so opening the map again tries again.
    loading ||= load().then(() => { if (last) renderMap(last.el, last.data); }, () => {
      last?.el && (last.el.innerHTML = `<div class="empty">The map could not be loaded. Check that Job Hound is running, then refresh this page.</div>`);
    }).finally(() => { loading = null; });
    return;
  }
  if (wired !== el) wire(el);
  wantDetail();
  if (data.career?.path?.length && !ready.careers && !ready.careersFailed) wantCareers();
  draw();
}

/** The map is not showing: nothing to redraw when its files arrive or the window changes. */
export function leaveMap() { if (!last) return; last = null; drawn = null; clearTimeout(settle); cancelAnimationFrame(flying); }
