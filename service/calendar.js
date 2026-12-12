// Trading calendar: turns a market's local close time, weekdays and holidays into UTC session closes.
// It never guesses. A session is only "verified" when the market's calendar is verified up to that date.

function tzOffsetSeconds(tsMs, tz) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const p = Object.fromEntries(f.formatToParts(new Date(tsMs)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((asUtc - Math.floor(tsMs / 1000) * 1000) / 1000);
}

/** Local wall-clock date and time in a zone to a UTC timestamp in seconds. */
function localToUtc(dateStr, hhmm, tz) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const [hh, mm] = hhmm.split(":").map(Number);
  const guessMs = Date.UTC(y, m - 1, d, hh, mm, 0);
  let off = tzOffsetSeconds(guessMs, tz);
  let ts = guessMs / 1000 - off;
  off = tzOffsetSeconds(ts * 1000, tz); // settle across a DST change
  return guessMs / 1000 - off;
}

function pad(n) { return String(n).padStart(2, "0"); }

/** Session closes for a market between two UTC timestamps (seconds), oldest first. */
function sessions(market, fromTs, toTs) {
  const out = [];
  const start = new Date((fromTs - 2 * 86400) * 1000);
  const end = new Date((toTs + 2 * 86400) * 1000);
  for (let t = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()); t <= end.getTime(); t += 86400000) {
    const d = new Date(t);
    const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
    if (!market.days.includes(d.getUTCDay())) continue; // weekday of the local date
    let closeAt = market.close;
    if (Object.prototype.hasOwnProperty.call(market.holidays || {}, date)) {
      const h = market.holidays[date];
      if (h === null) continue; // closed
      closeAt = h;              // early close
    }
    const close = localToUtc(date, closeAt, market.tz);
    out.push({ date, close, verified: !!market.verifiedThrough && date <= market.verifiedThrough });
  }
  return out.filter((s) => s.close >= fromTs - 86400 && s.close <= toTs + 86400).sort((a, b) => a.close - b.close);
}

/** The session that closed immediately before `closeTs`, or null. */
function previousSession(market, closeTs) {
  const list = sessions(market, closeTs - 10 * 86400, closeTs);
  const before = list.filter((s) => s.close < closeTs);
  return before.length ? before[before.length - 1] : null;
}

module.exports = { localToUtc, sessions, previousSession };
