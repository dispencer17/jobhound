// People you know or could write to: the rules, with no page and no storage.
// kv.js keeps the records, peopleui.js draws them.
//
// A person: { id, name, title, company, email, phone, links[{name,url}], how,
//   warmth: "well" | "met" | "stranger", roles[] (ids of roles they are linked
//   to), canIntroduce[] (companies), notes, next { date, what } | null,
//   log[] { id, at, dir: "out" | "in" | "met", text }, updatedAt, deleted }
import { httpUrl, todayISO } from "./util.js";

export const WARMTH = { well: "Know well", met: "Have met", stranger: "Don't know yet" };
const DIRS = ["out", "in", "met"];

const isObj = v => !!v && typeof v === "object" && !Array.isArray(v);
const line = (v, max = 200) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
const block = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const lines = (v, max = 100) => (Array.isArray(v) ? [...new Set(v.map(x => line(x, 120)).filter(Boolean))].slice(0, max) : []);
const isDay = v => typeof v === "string" && /^\d{4}-\d\d-\d\d$/.test(v) && Number.isFinite(Date.parse(v));

/**
 * One employer, however its name was typed. The same rule as companyKey in
 * the server's pipelines/enrich.mjs; people-model.test.mjs checks they agree.
 */
export function companyKey(name) {
  const plain = line(name, 120).normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
  let key = plain.replace(/^the\s+(?=\S)/, "");
  for (let was = ""; key !== was;) { was = key; key = key.replace(/\s+(inc|incorporated|llc|ltd|limited|corp|corporation|co|company|plc|gmbh|lp)$/, "").trim(); }
  return key || plain;
}

/** A stored or imported record as the app can show it: every field present and of its kind. */
export function normalizePerson(raw) {
  const p = isObj(raw) ? raw : {};
  return {
    id: line(p.id, 60), name: line(p.name, 120), title: line(p.title), company: line(p.company, 120),
    email: line(p.email), phone: line(p.phone, 60),
    links: (Array.isArray(p.links) ? p.links : []).filter(isObj).map(l => ({ name: line(l.name, 80), url: httpUrl(l.url) })).filter(l => l.url).slice(0, 10),
    how: line(p.how, 300), warmth: Object.hasOwn(WARMTH, p.warmth) ? p.warmth : "stranger",
    roles: lines(p.roles), canIntroduce: lines(p.canIntroduce), notes: block(p.notes, 4000),
    next: isObj(p.next) && isDay(p.next.date) ? { date: p.next.date, what: line(p.next.what) } : null,
    log: (Array.isArray(p.log) ? p.log : []).filter(x => isObj(x) && x.id && !x.gone && DIRS.includes(x.dir) && Number.isFinite(Date.parse(x.at)))
      .map(x => ({ id: String(x.id), at: new Date(x.at).toISOString(), dir: x.dir, text: line(x.text, 500) })).sort(byTime),
    updatedAt: line(p.updatedAt, 40)
  };
}

const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const byTime = (a, b) => order(String(a.at || ""), String(b.at || "")) || order(String(a.id), String(b.id));
const newer = (a, b) => (order(String(a.updatedAt || ""), String(b.updatedAt || "")) || order(JSON.stringify(a), JSON.stringify(b))) > 0;

function mergeLog(a, b) {
  const out = new Map();
  // The newer record's entries come last, so they win over the older copy's.
  for (const x of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
    if (!isObj(x) || !x.id) continue;
    if (x.gone || out.get(x.id)?.gone) out.set(x.id, { id: x.id, gone: true });
    else out.set(x.id, x);
  }
  return [...out.values()].sort(byTime);
}

/**
 * Two copies of the people row's items → one. Not "the newer copy whole", as
 * the other rows do: two devices may log on one person, so logs are joined.
 * A removed entry stays removed, and a deleted person stays deleted even when
 * a device that was offline edited them later. The result does not depend on
 * which copy comes first, so devices settle instead of saving in turns.
 */
export function mergePeople(a = {}, b = {}) {
  const out = {};
  for (const id of [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])].sort()) {
    const x = isObj(a?.[id]) ? a[id] : null, y = isObj(b?.[id]) ? b[id] : null;
    if (!x && !y) continue;
    const [top, low] = !y || (x && newer(x, y)) ? [x, y] : [y, x];
    out[id] = x?.deleted || y?.deleted ? { id, deleted: true, updatedAt: String(top.updatedAt || "") }
      : { ...top, log: mergeLog(low?.log, top.log) };
  }
  return out;
}

// ---------- whose turn ----------
const dayOf = iso => { const d = new Date(iso); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const daysSince = (iso, today) => Math.max(0, Math.round((Date.parse(today) - Date.parse(dayOf(iso))) / 86400000));
/** "today", "3 days ago", or the date once it is more than two weeks back. */
export function ago(iso, today = todayISO()) {
  const n = daysSince(iso, today);
  return n === 0 ? "today" : n === 1 ? "yesterday" : n <= 14 ? `${n} days ago`
    : "on " + new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(dayOf(iso).slice(0, 4) === today.slice(0, 4) ? {} : { year: "numeric" }) });
}

/**
 * Where the conversation stands, from the newest log entry:
 * none, yours (they wrote last), waiting (you wrote, under a week ago),
 * quiet (a week without an answer to the first message), stop (the same after
 * a second one: never suggest another), thank (you talked in the last three
 * days), talked.
 */
export function turnOf(p, today = todayISO()) {
  const last = p.log.at(-1);
  if (!last) return { state: "none" };
  const days = daysSince(last.at, today);
  if (last.dir === "in") return { state: "yours", at: last.at, days };
  if (last.dir === "met") return { state: days <= 3 ? "thank" : "talked", at: last.at, days };
  let sent = 0;
  while (p.log.at(-1 - sent)?.dir === "out") sent++;
  return { state: days < 7 ? "waiting" : sent > 1 ? "stop" : "quiet", at: last.at, days, sent };
}
export const isDue = (p, today = todayISO()) => !!p.next && p.next.date <= today;
/** Something here is the user's to do: an answer, a thank-you, or their own reminder. */
export const needsYou = (p, today = todayISO()) => isDue(p, today) || ["yours", "thank"].includes(turnOf(p, today).state);

export function turnLine(p, today = todayISO()) {
  const t = turnOf(p, today);
  return { none: () => "Not written to yet", yours: () => `Replied ${ago(t.at, today)}. Your turn.`, waiting: () => `You wrote ${ago(t.at, today)}`,
    quiet: () => `No answer in ${t.days} days. One follow-up is normal.`, stop: () => `No answer to ${t.sent} messages`,
    thank: () => `You talked ${ago(t.at, today)}. Say thank you.`, talked: () => `You talked ${ago(t.at, today)}` }[t.state]();
}

// ---------- the Trail ----------
/** How a person leads to a role: "here" (works at the company), "intro" (could introduce you there), "linked" (only linked to it by you), or "". */
export function kindOf(p, job) {
  const key = companyKey(job.company);
  if (key && companyKey(p.company) === key) return "here";
  if (key && p.canIntroduce.some(c => companyKey(c) === key)) return "intro";
  return p.roles.includes(job.id) ? "linked" : "";
}

/** Every way into a role, best first: who you know best, then who is closest to the role. Someone who left two messages unanswered comes last. */
export function routesTo(job, people, today = todayISO()) {
  const worth = ({ person: p, kind }) => ({ well: 20, met: 10, stranger: 0 }[p.warmth]) + (kind === "intro" ? 0 : 5)
    + (p.roles.includes(job.id) ? 2 : 0) + (p.log.some(e => e.dir !== "out") ? 3 : 0) - (turnOf(p, today).state === "stop" ? 100 : 0);
  return people.map(person => ({ person, kind: kindOf(person, job) })).filter(r => r.kind)
    .sort((a, b) => worth(b) - worth(a) || a.person.name.localeCompare(b.person.name));
}

/** One sentence: what to do next on this route. */
export function nextStep({ person: p, kind }, job, today = todayISO()) {
  if (isDue(p, today)) return `Your reminder for ${p.name}: ${p.next.what || "get in touch"}.`.replace(/([.!?])\.$/, "$1");
  const t = turnOf(p, today);
  const ask = kind === "intro" ? `Ask ${p.name} to introduce you at ${job.company}`
    : p.warmth === "stranger" ? `Send ${p.name} a short note about the role` : `Ask ${p.name} about the role and the team`;
  return { none: () => ask.replace(/\.?$/, "."), yours: () => `${p.name} replied ${ago(t.at, today)}. Your turn.`,
    waiting: () => `You wrote to ${p.name} ${ago(t.at, today)}. Give it a week before you write again.`,
    quiet: () => `No answer from ${p.name} in ${t.days} days. One follow-up is normal.`,
    stop: () => `${p.name} hasn't answered ${t.sent} messages. Try someone else.`,
    thank: () => `You talked with ${p.name} ${ago(t.at, today)}. Say thank you.`,
    talked: () => `You last talked with ${p.name} ${ago(t.at, today)}.` }[t.state]();
}
