// Europe/Zurich time-zone helpers built on Intl (no dependencies).
export const TZ = 'Europe/Zurich';

const partsFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  weekday: 'short',
});

const WEEKDAYS = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

/** Wall-clock parts in Zurich for a Date/ISO string. */
export function zurichParts(date) {
  const d = date instanceof Date ? date : new Date(date);
  const p = {};
  for (const { type, value } of partsFmt.formatToParts(d)) p[type] = value;
  return {
    year: +p.year,
    month: +p.month,
    day: +p.day,
    hour: +p.hour,
    minute: +p.minute,
    second: +p.second,
    weekday: WEEKDAYS[p.weekday],
    date: `${p.year}-${p.month}-${p.day}`,
    time: `${p.hour}:${p.minute}`,
  };
}

/** Offset of Zurich from UTC in minutes at a given instant (60 in winter, 120 in summer). */
export function zurichOffsetMinutes(date) {
  const p = zurichParts(date);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const d = date instanceof Date ? date : new Date(date);
  return Math.round((asUtc - Math.floor(d.getTime() / 1000) * 1000) / 60000);
}

/** Convert Zurich wall-clock date ("YYYY-MM-DD") + time ("HH:MM") to a UTC Date. */
export function zurichToUtc(dateStr, timeStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = timeStr.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  // Two passes handle DST transitions correctly.
  let ts = guess - zurichOffsetMinutes(new Date(guess)) * 60000;
  ts = guess - zurichOffsetMinutes(new Date(ts)) * 60000;
  return new Date(ts);
}

export function todayInZurich() {
  return zurichParts(new Date()).date;
}

/** Add days to a YYYY-MM-DD string (calendar arithmetic, time-zone independent). */
export function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
}

export function weekdayOf(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return wd === 0 ? 7 : wd;
}

export function timeToMinutes(t) {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

export function minutesToTime(min) {
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

const LOCALES = { en: 'en-GB', de: 'de-CH', hu: 'hu-HU' };

export function formatDate(iso, lang = 'en') {
  return new Intl.DateTimeFormat(LOCALES[lang] || 'en-GB', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(iso));
}

export function formatTime(iso, lang = 'en') {
  return new Intl.DateTimeFormat(LOCALES[lang] || 'en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));
}

export function formatDateTime(iso, lang = 'en') {
  return `${formatDate(iso, lang)}, ${formatTime(iso, lang)}`;
}
