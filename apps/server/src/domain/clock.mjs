// What time is it, and what day — asked of a clock the caller passes in.
//
// Nothing in the domain folder looks at the wall clock on its own account when
// a caller hands it one: the server's ctx.now is `() => Date`, tests freeze a
// Date or a millisecond count, and old call sites pass nothing at all. All
// three mean the same thing here.
//
// THE DAY IS THE UTC DAY. The app stamps the dates it writes (decidedAt,
// filed, review.since) with new Date().toISOString().slice(0, 10), so the
// server does the same, and the two always agree on what "today" is. A
// local-day stamp would disagree with them every evening west of Greenwich:
// a proposal filed at 7pm in Kansas City would carry tomorrow's date in one
// place and today's in another.
//
// A CLOCK THAT ISN'T ONE IS THE WALL CLOCK. An invalid Date, NaN, a string
// nobody can read: all of these would otherwise come out as NaN, and every
// rule that asks "has enough time passed?" compares against it — NaN makes
// each of those comparisons false. A search would never be due and a
// deprecated role never re-checked, with no error anywhere to say why.

/** The instant a clock names. @param {Date|number|string|(() => Date|number)|undefined} now  @returns {number} milliseconds since the epoch — always a real number */
export function toMs(now) {
  if (typeof now === "function") now = now();
  const ms = now instanceof Date ? now.getTime() : typeof now === "string" ? Date.parse(now) : now;
  return Number.isFinite(ms) ? ms : Date.now();
}

/** The UTC calendar day, "YYYY-MM-DD". */
export const utcDay = now => new Date(toMs(now)).toISOString().slice(0, 10);

/** The instant as an ISO timestamp. */
export const isoNow = now => new Date(toMs(now)).toISOString();
