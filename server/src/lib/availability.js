// Availability: turns weekly rules, blocked periods, existing bookings and Google Calendar busy
// times into bookable start times (Europe/Zurich).
import { zurichToUtc, zurichParts, addDays, weekdayOf, timeToMinutes, minutesToTime, todayInZurich } from './time.js';
import { parseJson } from './util.js';
import { googleBusy } from './gcal.js';

export const UNIT_MS = 5 * 60000;
export const ACTIVE_STATUSES = ['held', 'pending_payment', 'confirmed', 'completed'];

/** Range of 5-minute lock units an appointment occupies, including the break afterwards. */
export function lockUnits(startIso, durationMin, bufferMin) {
  const start = new Date(startIso).getTime();
  const end = start + (durationMin + bufferMin) * 60000;
  return { first: Math.floor(start / UNIT_MS), last: Math.ceil(end / UNIT_MS) - 1 };
}

/** Pick the rules that apply to this type + format: the most specific matching set wins. */
export function selectRules(rules, typeId, formatKey) {
  const matching = rules.filter(
    (r) => (r.appointment_type_id == null || r.appointment_type_id === typeId) && (r.format_key == null || r.format_key === formatKey)
  );
  const score = (r) => (r.appointment_type_id != null ? 2 : 0) + (r.format_key != null ? 1 : 0);
  const best = matching.reduce((m, r) => Math.max(m, score(r)), -1);
  return matching.filter((r) => score(r) === best);
}

/**
 * Compute available start times.
 * @returns {Promise<Record<string, {time:string,start:string}[]>>} keyed by Zurich date
 */
export async function computeSlots(db, env, settings, { type, formatKey, fromDate, toDate, hostId = 1, excludeBookingId = null, ignoreNotice = false }) {
  const now = Date.now();
  const earliest = ignoreNotice ? now : now + settings.min_notice_hours * 3600000;
  const lastDate = addDays(todayInZurich(), settings.max_advance_days);
  if (toDate > lastDate) toDate = lastDate;
  const result = {};
  if (fromDate > toDate) return result;

  const formats = parseJson(type.formats, []);
  if (!formats.includes(formatKey)) return result;

  const rangeStart = zurichToUtc(fromDate, '00:00');
  const rangeEnd = zurichToUtc(addDays(toDate, 1), '00:00');

  const [rulesRes, blockedRes, locksRes, dayCountRes] = await Promise.all([
    db.prepare('SELECT * FROM availability_rules WHERE host_id = ?').bind(hostId).all(),
    db.prepare('SELECT start_at, end_at FROM blocked_periods WHERE host_id = ? AND end_at > ? AND start_at < ?')
      .bind(hostId, rangeStart.toISOString(), rangeEnd.toISOString()).all(),
    db.prepare('SELECT unit FROM slot_locks WHERE host_id = ? AND unit BETWEEN ? AND ? AND booking_id IS NOT ?')
      .bind(hostId, Math.floor(rangeStart.getTime() / UNIT_MS) - 100, Math.ceil(rangeEnd.getTime() / UNIT_MS) + 100, excludeBookingId).all(),
    db.prepare(`SELECT start_at FROM bookings WHERE host_id = ? AND start_at >= ? AND start_at < ? AND status IN (${ACTIVE_STATUSES.map(() => '?').join(',')}) AND id IS NOT ?`)
      .bind(hostId, rangeStart.toISOString(), rangeEnd.toISOString(), ...ACTIVE_STATUSES, excludeBookingId).all(),
  ]);

  const rules = selectRules(rulesRes.results, type.id, formatKey);
  const lockedUnits = new Set(locksRes.results.map((r) => r.unit));
  const blocked = blockedRes.results.map((b) => [new Date(b.start_at).getTime(), new Date(b.end_at).getTime()]);
  const busy = await googleBusy(env, settings, rangeStart.toISOString(), rangeEnd.toISOString());
  for (const b of busy) blocked.push([new Date(b.start).getTime(), new Date(b.end).getTime()]);

  const perDay = {};
  for (const b of dayCountRes.results) {
    const d = zurichParts(b.start_at).date;
    perDay[d] = (perDay[d] || 0) + 1;
  }

  const duration = type.duration_min;
  const step = settings.slot_interval_min;
  const buffer = settings.buffer_min;

  for (let date = fromDate; date <= toDate; date = addDays(date, 1)) {
    if ((perDay[date] || 0) >= settings.max_daily_appointments) continue;
    const wd = weekdayOf(date);
    const dayRules = rules.filter((r) => r.weekday === wd);
    const times = new Set();
    for (const r of dayRules) {
      const open = timeToMinutes(r.start_time);
      const close = timeToMinutes(r.end_time);
      for (let m = open; m + duration <= close; m += step) times.add(m);
    }
    const slots = [];
    for (const m of [...times].sort((a, b) => a - b)) {
      const time = minutesToTime(m);
      const start = zurichToUtc(date, time);
      const startMs = start.getTime();
      if (startMs < earliest) continue;
      const endMs = startMs + duration * 60000;
      if (blocked.some(([bs, be]) => bs < endMs && be > startMs)) continue;
      const { first, last } = lockUnits(start.toISOString(), duration, buffer);
      let free = true;
      for (let u = first; u <= last; u++) if (lockedUnits.has(u)) { free = false; break; }
      // (the break before an existing booking is protected by this slot's own trailing break units)
      if (!free) continue;
      slots.push({ time, start: start.toISOString() });
    }
    if (slots.length) result[date] = slots;
  }
  return result;
}

/** Is a specific start time currently bookable? */
export async function isSlotAvailable(db, env, settings, { type, formatKey, startIso, hostId = 1, excludeBookingId = null }) {
  const date = zurichParts(startIso).date;
  const slots = await computeSlots(db, env, settings, { type, formatKey, fromDate: date, toDate: date, hostId, excludeBookingId });
  return (slots[date] || []).some((s) => s.start === new Date(startIso).toISOString());
}

/**
 * SQL that claims the lock units for a booking. Fails as a whole (primary-key violation) if any
 * unit is already taken, so two overlapping bookings can never both be stored.
 * `bookingRef` is either { id } or { holdHash } (for use inside a batch right after the INSERT).
 */
export function lockStatement(db, hostId, first, last, bookingRef) {
  const idSql = bookingRef.id != null ? '?' : '(SELECT id FROM bookings WHERE hold_token_hash = ?)';
  const sql = `WITH RECURSIVE u(x) AS (SELECT ? UNION ALL SELECT x + 1 FROM u WHERE x < ?)
    INSERT INTO slot_locks (host_id, unit, booking_id) SELECT ?, x, ${idSql} FROM u`;
  return db.prepare(sql).bind(first, last, hostId, bookingRef.id != null ? bookingRef.id : bookingRef.holdHash);
}
