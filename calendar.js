// Interactive availability calendar (Europe/Zurich). Shared by the booking and manage pages.
const WD = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function zurichToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Zurich', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function monthLabel(ym) {
  const [y, m] = ym.split('-').map(Number);
  return new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, 1)));
}

function shiftMonth(ym, delta) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return d.toISOString().slice(0, 7);
}

export function dayLabel(date) {
  const [y, m, d] = date.split('-').map(Number);
  return new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, d)));
}

/**
 * @param {HTMLElement} root
 * @param {{ load: (month: string) => Promise<{dates: Record<string, {time:string,start:string}[]>, lastDate?: string}>, onSelect: (slot|null) => void }} opts
 */
export function createCalendar(root, { load, onSelect }) {
  const today = zurichToday();
  let month = today.slice(0, 7);
  let data = { dates: {} };
  let selectedDate = null;
  let selectedStart = null;
  let firstLoad = true;

  root.innerHTML = `<div class="cal">
    <div>
      <div class="cal-head"><button type="button" data-prev aria-label="Previous month">‹</button><strong aria-live="polite"></strong><button type="button" data-next aria-label="Next month">›</button></div>
      <div class="cal-grid" role="grid"></div>
    </div>
    <div class="cal-times"><h4>Available times</h4><div class="list"></div></div>
  </div>`;
  const grid = root.querySelector('.cal-grid');
  const head = root.querySelector('.cal-head strong');
  const prev = root.querySelector('[data-prev]');
  const next = root.querySelector('[data-next]');
  const timesTitle = root.querySelector('.cal-times h4');
  const timesList = root.querySelector('.cal-times .list');

  prev.addEventListener('click', () => go(shiftMonth(month, -1)));
  next.addEventListener('click', () => go(shiftMonth(month, 1)));

  async function go(m, autoAdvance = false) {
    month = m;
    head.textContent = monthLabel(month);
    grid.innerHTML = '<p class="bk-loading" style="grid-column:1/-1">Loading available days…</p>';
    timesList.innerHTML = '';
    try {
      data = await load(month);
    } catch (err) {
      grid.innerHTML = `<p class="cal-empty" style="grid-column:1/-1">${err.message || 'Could not load availability.'}</p>`;
      return;
    }
    const hasAny = Object.keys(data.dates).length > 0;
    const lastMonth = (data.lastDate || '').slice(0, 7);
    if (autoAdvance && !hasAny && lastMonth && month < lastMonth) return go(shiftMonth(month, 1), true);
    prev.disabled = month <= today.slice(0, 7);
    next.disabled = Boolean(lastMonth) && month >= lastMonth;
    render();
    if (selectedDate && data.dates[selectedDate]) showTimes(selectedDate);
    else if (hasAny && (firstLoad || autoAdvance)) showTimes(Object.keys(data.dates).sort()[0]);
    else showTimes(null);
    firstLoad = false;
  }

  function render() {
    const [y, m] = month.split('-').map(Number);
    const first = new Date(Date.UTC(y, m - 1, 1));
    const offset = (first.getUTCDay() + 6) % 7;
    const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
    let html = WD.map((w) => `<div class="cal-wd" aria-hidden="true">${w}</div>`).join('');
    for (let i = 0; i < offset; i++) html += '<span></span>';
    for (let d = 1; d <= days; d++) {
      const date = `${month}-${String(d).padStart(2, '0')}`;
      const avail = Boolean(data.dates[date]);
      const cls = ['cal-day', avail ? 'avail' : '', date === selectedDate ? 'sel' : '', date === today ? 'today' : ''].join(' ');
      html += `<button type="button" class="${cls}" data-date="${date}" ${avail ? '' : 'disabled'} aria-label="${dayLabel(date)}${avail ? ', available' : ', not available'}">${d}</button>`;
    }
    grid.innerHTML = html;
    grid.querySelectorAll('.cal-day.avail').forEach((b) => b.addEventListener('click', () => showTimes(b.dataset.date)));
    if (!Object.keys(data.dates).length) {
      grid.insertAdjacentHTML('beforeend', '<p class="cal-empty" style="grid-column:1/-1;margin-top:8px">No free times this month. Please try the next month.</p>');
    }
  }

  function showTimes(date) {
    if (date !== selectedDate) {
      selectedStart = null;
      onSelect(null);
    }
    selectedDate = date;
    grid.querySelectorAll('.cal-day').forEach((b) => b.classList.toggle('sel', b.dataset.date === date));
    if (!date) {
      timesTitle.textContent = 'Available times';
      timesList.innerHTML = '<p class="cal-empty">Choose a highlighted day to see the available times.</p>';
      return;
    }
    timesTitle.textContent = dayLabel(date);
    const slots = data.dates[date] || [];
    timesList.innerHTML = slots.map((s) => `<button type="button" class="cal-time${s.start === selectedStart ? ' sel' : ''}" data-start="${s.start}">${s.time}</button>`).join('');
    timesList.querySelectorAll('.cal-time').forEach((b) =>
      b.addEventListener('click', () => {
        selectedStart = b.dataset.start;
        timesList.querySelectorAll('.cal-time').forEach((x) => x.classList.toggle('sel', x === b));
        onSelect({ date, time: b.textContent, start: b.dataset.start });
      })
    );
  }

  return {
    reload: () => go(month),
    start: () => go(month, true),
    clear: () => { selectedStart = null; showTimes(selectedDate); },
  };
}

export async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  let data = {};
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) {
    const err = new Error(data.error || 'Something went wrong. Please try again.');
    err.code = data.code;
    err.status = res.status;
    throw err;
  }
  return data;
}

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function chf(cents) {
  return 'CHF ' + (cents / 100).toFixed(2).replace(/\.00$/, '');
}
