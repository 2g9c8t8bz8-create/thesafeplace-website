// The Safe Place — admin dashboard (no framework, talks to /api/admin/*)
const app = document.getElementById('app');
let me = null;
let cache = { types: null, formats: null };

// ---------------------------------------------------------------------------
// Helpers

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const chf = (c) => 'CHF ' + ((c || 0) / 100).toFixed(2);
const chf0 = (c) => 'CHF ' + ((c || 0) / 100).toFixed(2).replace(/\.00$/, '');
const TZ = 'Europe/Zurich';
const fmtDate = (iso) => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(iso));
const fmtTime = (iso) => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));
const fmtDT = (iso) => (iso ? `${fmtDate(iso)}, ${fmtTime(iso)}` : '–');
const zDate = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(iso ? new Date(iso) : new Date());
const zTime = (iso) => fmtTime(iso);
const addDays = (d, n) => { const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const WEEKDAYS = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const STATUS = { pending_payment: 'Awaiting payment', confirmed: 'Confirmed', completed: 'Completed', cancelled: 'Cancelled', expired: 'Expired', no_show: 'No-show', held: 'Held' };
const PAY = { pending: 'Pending', paid: 'Paid', cancelled: 'Cancelled', refunded: 'Refunded', expired: 'Expired' };
const METHOD = { bank_transfer: 'Bank transfer', twint: 'TWINT', stripe: 'Card (Stripe)', cash: 'Cash', package: 'Package', other: 'Other' };
const pill = (key, label) => `<span class="pill p-${esc(key)}">${esc(label || key)}</span>`;

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, { method, credentials: 'same-origin', headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined });
  let data = {};
  try { data = await res.json(); } catch { /* not json */ }
  if (res.status === 401 && !path.includes('/login') && !path.includes('/setup')) {
    me = null;
    renderAuth();
    throw new Error(data.error || 'Please log in.');
  }
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

let toastTimer;
function toast(msg, err = false) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = 'show' + (err ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = ''), 3500);
}

function formData(form) {
  const out = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.type === 'checkbox') {
      if (form.querySelectorAll(`[name="${el.name}"]`).length > 1) {
        out[el.name] = out[el.name] || [];
        if (el.checked) out[el.name].push(el.value);
      } else out[el.name] = el.checked;
    } else if (el.type === 'radio') {
      if (el.checked) out[el.name] = el.value;
    } else out[el.name] = el.value;
  }
  return out;
}

/** Wire a form to an async handler with error display */
function onSubmit(form, handler) {
  if (!form) return;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = form.querySelector('[type=submit]');
    if (btn) btn.disabled = true;
    try {
      await handler(formData(form), form);
    } catch (err) {
      toast(err.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  });
}

async function types() {
  if (!cache.types) cache.types = (await api('/api/admin/types')).types;
  return cache.types;
}
async function formats() {
  if (!cache.formats) cache.formats = (await api('/api/admin/formats')).formats;
  return cache.formats;
}

// ---------------------------------------------------------------------------
// Auth

async function renderAuth() {
  const { needsSetup } = await api('/api/admin/setup-status');
  app.innerHTML = `<div class="auth"><form class="card" id="auth-form">
    <div class="brand">The Safe Place</div>
    <h1>${needsSetup ? 'Create your admin account' : 'Admin login'}</h1>
    ${needsSetup ? `<p class="muted">Welcome! Enter the one-time setup code (the ADMIN_SETUP_TOKEN secret) and choose your login.</p>
      <label for="a-code">Setup code</label><input id="a-code" name="setupToken" required autocomplete="off">
      <label for="a-name">Your name</label><input id="a-name" name="name" required autocomplete="name">` : ''}
    <label for="a-email">E-mail</label><input id="a-email" name="email" type="email" required autocomplete="username">
    <label for="a-pw">Password</label><input id="a-pw" name="password" type="password" required minlength="${needsSetup ? 12 : 1}" autocomplete="${needsSetup ? 'new-password' : 'current-password'}">
    ${needsSetup ? '<p class="help">At least 12 characters. A short sentence works well.</p>' : ''}
    <div class="form-actions"><button class="btn" type="submit">${needsSetup ? 'Create account' : 'Log in'}</button></div>
  </form></div>`;
  onSubmit(document.getElementById('auth-form'), async (d) => {
    await api(needsSetup ? '/api/admin/setup' : '/api/admin/login', { method: 'POST', body: d });
    await start();
  });
}

// ---------------------------------------------------------------------------
// Layout & routing

const NAV = [
  ['overview', 'Overview'],
  ['appointments', 'Appointments'],
  ['new', 'New appointment'],
  ['availability', 'Availability'],
  ['experiences', 'Experiences'],
  ['customers', 'Customers', true],
  ['payments', 'Payments & exports'],
  ['settings', 'Settings', true],
  ['team', 'Team', true],
];

function shell() {
  app.innerHTML = `<div class="topbar"><button id="menu" aria-label="Menu">☰</button><span>The Safe Place</span><span></span></div>
  <div class="layout">
    <aside class="side" id="side">
      <a class="brand" href="#overview">The Safe Place</a>
      <nav>${NAV.filter(([, , owner]) => !owner || me.role === 'owner').map(([k, l]) => `<a href="#${k}" data-nav="${k}">${l}</a>`).join('')}
        <a href="../book.html" target="_blank">View booking page ↗</a></nav>
      <div class="who">${esc(me.name)} · ${esc(me.role)}<br><a href="#password" style="color:#E7DCD3">Change password</a> · <button id="logout">Log out</button></div>
    </aside>
    <main class="main" id="view"></main>
  </div>`;
  document.getElementById('menu').addEventListener('click', () => document.getElementById('side').classList.toggle('open'));
  document.getElementById('logout').addEventListener('click', async () => {
    await api('/api/admin/logout', { method: 'POST', body: {} });
    me = null;
    renderAuth();
  });
}

const VIEWS = {};
async function route() {
  if (!me) return;
  const [name, arg] = (location.hash.slice(1) || 'overview').split('/');
  document.getElementById('side')?.classList.remove('open');
  document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === name || (name === 'booking' && a.dataset.nav === 'appointments') || (name === 'customer' && a.dataset.nav === 'customers')));
  const view = document.getElementById('view');
  view.innerHTML = '<p class="loading">Loading…</p>';
  try {
    await (VIEWS[name] || VIEWS.overview)(view, arg);
  } catch (err) {
    view.innerHTML = `<div class="alert bad">${esc(err.message)}</div>`;
  }
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', route);

// ---------------------------------------------------------------------------
// Overview

function bookingRows(list, { showPay = true } = {}) {
  if (!list.length) return '<p class="muted">Nothing here.</p>';
  return `<div class="table-wrap"><table><tbody>${list.map((b) => `<tr class="click" data-href="#booking/${b.id}">
    <td style="white-space:nowrap">${esc(fmtDate(b.start_at))}<br><span class="muted">${esc(fmtTime(b.start_at))}</span></td>
    <td><strong>${esc(b.first_name)} ${esc(b.last_name)}</strong><br><span class="muted">${esc(b.type_name)} · ${esc(b.reference)}</span></td>
    <td class="num">${pill(b.status, STATUS[b.status])}${showPay ? `<br><span class="muted">${esc(chf0(b.total_cents))}</span>` : ''}</td>
  </tr>`).join('')}</tbody></table></div>`;
}

function wireRowLinks(root) {
  root.querySelectorAll('tr[data-href]').forEach((tr) => tr.addEventListener('click', () => (location.hash = tr.dataset.href)));
}

VIEWS.overview = async (view) => {
  const d = await api('/api/admin/overview');
  const c = d.counts;
  const max = Math.max(1, ...d.revenue.map((r) => r.gross));
  const thisMonth = d.revenue.at(-1);
  const todo = d.setup.filter((s) => !s.ok);
  view.innerHTML = `<h1>Good ${new Date().getHours() < 12 ? 'morning' : 'day'}, ${esc(me.name.split(' ')[0])}</h1>
    ${todo.length ? `<div class="card mb"><h3>Finish setting up</h3><ul class="checklist">${d.setup.map((s) => `<li class="${s.ok ? 'ok' : 'todo'}">${esc(s.label)}</li>`).join('')}</ul></div>` : ''}
    <div class="grid g4 stats">
      <div class="card stat"><div class="n">${d.today.length}</div><div class="l">Today's appointments</div></div>
      <div class="card stat"><div class="n">${c.upcoming || 0}</div><div class="l">Upcoming</div><div class="s">${c.confirmed_upcoming || 0} confirmed</div></div>
      <div class="card stat"><div class="n">${c.pending_payments || 0}</div><div class="l">Pending payments</div><div class="s">${esc(chf0(c.pending_amount))} outstanding</div></div>
      <div class="card stat"><div class="n">${esc(chf0(thisMonth.net))}</div><div class="l">Net revenue this month</div><div class="s">${esc(chf0(thisMonth.gross))} gross</div></div>
      <div class="card stat"><div class="n">${c.new_customers || 0}</div><div class="l">New customers this month</div></div>
      <div class="card stat"><div class="n">${c.returning_customers || 0}</div><div class="l">Returning customers this month</div></div>
      <div class="card stat"><div class="n">${c.cancelled_month || 0}</div><div class="l">Cancelled / expired this month</div></div>
      <div class="card stat"><div class="n">${c.refunds_due || 0}</div><div class="l">Refunds to check</div><div class="s">Cancelled but paid</div></div>
    </div>
    <div class="grid g2 mt">
      <div class="card"><h2>Today</h2>${bookingRows(d.today)}</div>
      <div class="card"><h2>Pending payments</h2>${d.pending.length ? `<div class="table-wrap"><table><tbody>${d.pending.map((b) => `<tr>
          <td class="click" data-go="#booking/${b.id}"><strong>${esc(b.first_name)} ${esc(b.last_name)}</strong><br><span class="muted">${esc(b.reference)} · ${esc(fmtDate(b.start_at))}</span></td>
          <td class="num">${esc(chf0(b.total_cents))}<br><button class="btn small sage" data-quickpay="${b.id}">Mark paid</button></td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">No payments outstanding.</p>'}</div>
    </div>
    <div class="grid g2 mt">
      <div class="card"><h2>Upcoming</h2>${bookingRows(d.upcoming)}</div>
      <div class="card"><h2>Revenue (last 6 months)</h2>
        <div class="bars">${d.revenue.map((r) => `<div><span>${r.gross ? esc(chf0(r.gross).replace('CHF ', '')) : ''}</span><span class="b" style="height:${Math.round((r.gross / max) * 100)}%"></span>${esc(r.month.slice(5))}/${esc(r.month.slice(2, 4))}</div>`).join('')}</div>
        <h3 class="mt">Most popular experiences</h3>
        ${d.popular.length ? `<table><tbody>${d.popular.map((p) => `<tr><td>${esc(p.name)}</td><td class="num">${p.n}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No bookings yet.</p>'}
      </div>
    </div>`;
  wireRowLinks(view);
  view.querySelectorAll('[data-go]').forEach((el) => el.addEventListener('click', () => (location.hash = el.dataset.go)));
  view.querySelectorAll('[data-quickpay]').forEach((btn) => btn.addEventListener('click', async () => {
    if (!confirm('Mark this booking as paid (full amount) and send the confirmation e-mail?')) return;
    btn.disabled = true;
    try {
      await api(`/api/admin/bookings/${btn.dataset.quickpay}/confirm-payment`, { method: 'POST', body: {} });
      toast('Payment recorded, appointment confirmed.');
      route();
    } catch (err) { toast(err.message, true); btn.disabled = false; }
  }));
};

// ---------------------------------------------------------------------------
// Appointments list

VIEWS.appointments = async (view) => {
  const q = new URLSearchParams(sessionStorage.getItem('apptFilter') || `from=${zDate()}`);
  view.innerHTML = `<div class="row between mb"><h1 style="margin:0">Appointments</h1><a class="btn" href="#new">+ New appointment</a></div>
    <form class="card mb" id="filter"><div class="grid g4">
      <div><label>From</label><input type="date" name="from" value="${esc(q.get('from') || '')}"></div>
      <div><label>To</label><input type="date" name="to" value="${esc(q.get('to') || '')}"></div>
      <div><label>Status</label><select name="status"><option value="">All</option>${Object.entries(STATUS).filter(([k]) => k !== 'held').map(([k, l]) => `<option value="${k}"${q.get('status') === k ? ' selected' : ''}>${l}</option>`).join('')}</select></div>
      <div><label>Payment</label><select name="payment"><option value="">All</option>${Object.entries(PAY).map(([k, l]) => `<option value="${k}"${q.get('payment') === k ? ' selected' : ''}>${l}</option>`).join('')}</select></div>
      <div style="grid-column:1/-1"><label>Search</label><input name="q" placeholder="Name, e-mail or reference" value="${esc(q.get('q') || '')}"></div>
    </div><div class="form-actions"><button class="btn" type="submit">Filter</button><button class="btn ghost" type="button" id="all">Show everything</button></div></form>
    <div class="card" id="results"><p class="loading">Loading…</p></div>`;
  const load = async (params) => {
    sessionStorage.setItem('apptFilter', params.toString());
    const { bookings } = await api(`/api/admin/bookings?${params}`);
    const r = document.getElementById('results');
    r.innerHTML = bookings.length ? `<div class="table-wrap"><table><thead><tr><th>When</th><th>Customer</th><th class="hide-m">Experience</th><th>Status</th><th>Payment</th><th class="num">Total</th></tr></thead><tbody>
      ${bookings.map((b) => `<tr class="click" data-href="#booking/${b.id}">
        <td style="white-space:nowrap">${esc(fmtDate(b.start_at))}<br><span class="muted">${esc(fmtTime(b.start_at))}–${esc(fmtTime(b.end_at))}</span></td>
        <td><strong>${esc(b.first_name)} ${esc(b.last_name)}</strong><br><span class="muted">${esc(b.reference)}${b.source === 'admin' ? ' · manual' : ''}</span></td>
        <td class="hide-m">${esc(b.type_name)}<br><span class="muted">${esc(b.format_name)}</span></td>
        <td>${pill(b.status, STATUS[b.status])}</td>
        <td>${pill(b.payment_status, PAY[b.payment_status])}<br><span class="muted">${esc(METHOD[b.payment_method] || b.payment_method)}</span></td>
        <td class="num">${esc(chf0(b.total_cents))}</td></tr>`).join('')}
      </tbody></table></div><p class="muted mt">${bookings.length} appointment(s)</p>` : '<p class="muted">No appointments match.</p>';
    wireRowLinks(r);
  };
  onSubmit(document.getElementById('filter'), async (d) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(d)) if (v) p.set(k, v);
    await load(p);
  });
  document.getElementById('all').addEventListener('click', () => {
    const f = document.getElementById('filter');
    f.reset();
    f.from.value = '';
    f.to.value = '';
    load(new URLSearchParams('order=desc'));
  });
  await load(q);
};

// ---------------------------------------------------------------------------
// Booking detail

function slotPicker(container, { typeId, formatKey, exclude, onPick }) {
  const dateInput = container.querySelector('[name=date]');
  const timeInput = container.querySelector('[name=time]');
  const list = container.querySelector('.slots');
  const typeSel = container.querySelector('[name=typeId]');
  const fmtSel = container.querySelector('[name=formatKey]');
  const load = async () => {
    const t = typeSel ? typeSel.value : typeId;
    const f = fmtSel ? fmtSel.value : formatKey;
    if (!dateInput.value || !t || !f) { list.innerHTML = ''; return; }
    list.innerHTML = '<span class="muted">Checking availability…</span>';
    try {
      const { slots } = await api(`/api/admin/slots?typeId=${t}&format=${f}&date=${dateInput.value}${exclude ? `&exclude=${exclude}` : ''}`);
      list.innerHTML = slots.length ? slots.map((s) => `<button type="button" data-time="${s.time}"${s.time === timeInput.value ? ' class="sel"' : ''}>${s.time}</button>`).join('') : '<span class="muted">No free slots within your availability on this day. You can still type a time and tick "ignore availability".</span>';
      list.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
        timeInput.value = b.dataset.time;
        list.querySelectorAll('button').forEach((x) => x.classList.toggle('sel', x === b));
        onPick?.(b.dataset.time);
      }));
    } catch (err) { list.innerHTML = `<span class="muted">${esc(err.message)}</span>`; }
  };
  [dateInput, typeSel, fmtSel].forEach((el) => el?.addEventListener('change', load));
  load();
}

VIEWS.booking = async (view, id) => {
  const d = await api(`/api/admin/bookings/${id}`);
  const b = d.booking;
  const c = d.customer;
  const fmts = await formats();
  const upcoming = ['pending_payment', 'confirmed'].includes(b.status);
  const paid = d.payments.find((p) => p.kind === 'payment');
  const refunded = d.payments.filter((p) => p.kind === 'refund').reduce((s, p) => s + p.amount_cents, 0);
  view.innerHTML = `<p><a href="#appointments">← Appointments</a></p>
    <div class="row between"><h1 style="margin:0">${esc(c.first_name)} ${esc(c.last_name)}</h1><div class="row">${pill(b.status, STATUS[b.status])} ${pill(b.payment_status, 'Payment: ' + PAY[b.payment_status])}</div></div>
    <p class="muted mb">${esc(b.reference)} · booked ${esc(fmtDT(b.created_at))}${b.source === 'admin' ? ' (added manually)' : ''}</p>
    ${b.status === 'cancelled' && b.payment_status === 'paid' ? '<div class="alert warn">This booking was cancelled after payment. Record the refund (or keep a late-cancellation fee) below.</div>' : ''}
    ${b.late_cancellation ? '<div class="alert warn">Late cancellation by the customer: a fee may apply according to the terms they accepted.</div>' : ''}
    <div class="grid g2">
      <div class="card"><h2>Appointment</h2><dl class="kv">
        <dt>Experience</dt><dd>${esc(d.type.name)}${d.package ? ` <span class="muted">(package: ${d.package.used}/${d.package.total} booked, ${d.package.remaining} left${d.package.paid ? '' : ', unpaid'})</span>` : ''}</dd>
        <dt>Date</dt><dd>${esc(fmtDate(b.start_at))}</dd>
        <dt>Time</dt><dd>${esc(fmtTime(b.start_at))}–${esc(fmtTime(b.end_at))} (${b.duration_min} min)</dd>
        <dt>Format</dt><dd>${esc(d.format.name)}</dd>
        <dt>Language</dt><dd>${esc({ en: 'English', de: 'Deutsch', hu: 'Magyar' }[b.language] || b.language)}</dd>
        <dt>Intentions</dt><dd>${b.intentions.length ? b.intentions.map(esc).join('<br>') : '<span class="muted">None selected</span>'}</dd>
        <dt>Terms accepted</dt><dd>${b.terms_accepted_at ? esc(fmtDT(b.terms_accepted_at)) + ' · non-clinical acknowledged' : '<span class="muted">Added manually</span>'}</dd>
        ${b.cancelled_at ? `<dt>Cancelled</dt><dd>${esc(fmtDT(b.cancelled_at))} by ${esc(b.cancelled_by)}${b.cancel_reason ? ` · ${esc(b.cancel_reason)}` : ''}</dd>` : ''}
      </dl></div>
      <div class="card"><h2>Customer</h2><dl class="kv">
        <dt>E-mail</dt><dd><a href="mailto:${esc(c.email)}">${esc(c.email)}</a></dd>
        <dt>Phone</dt><dd>${c.phone ? `<a href="tel:${esc(c.phone)}">${esc(c.phone)}</a>` : '–'}</dd>
        <dt>Customer</dt><dd>${d.returning ? 'Returning' : 'First booking'} · <a href="#customer/${c.id}">history</a></dd>
      </dl>
      <h2 class="mt">Payment</h2><dl class="kv">
        <dt>Price</dt><dd>${esc(chf(b.price_cents))}${b.discount_cents ? ` – discount ${esc(chf(b.discount_cents))}` : ''}</dd>
        <dt>Total</dt><dd><strong>${esc(chf(b.total_cents))}</strong></dd>
        <dt>Method</dt><dd>${esc(METHOD[b.payment_method] || b.payment_method)}</dd>
        ${d.paymentReference ? `<dt>Reference</dt><dd>${esc(d.paymentReference)}</dd>` : ''}
        ${b.payment_due_at && b.payment_status === 'pending' ? `<dt>Due</dt><dd>${esc(fmtDT(b.payment_due_at))}</dd>` : ''}
        ${d.payments.map((p) => `<dt>${p.kind === 'refund' ? 'Refund' : 'Received'}</dt><dd>${esc(chf(p.amount_cents))} · ${esc(METHOD[p.method] || p.method)} · ${esc(fmtDate(p.paid_at))}${p.fee_cents ? ` · fee ${esc(chf(p.fee_cents))}` : ''}<br><span class="muted">by ${esc(p.recorded_by)}${p.note ? ` · ${esc(p.note)}` : ''}</span></dd>`).join('')}
      </dl>
      <p class="mt"><a href="${esc(d.links.invoice)}" target="_blank">Invoice / QR bill</a> · <a href="${esc(d.links.manage)}" target="_blank">Customer's booking page</a></p></div>
    </div>

    <div class="card mt"><h2>Actions</h2>
      ${b.payment_status === 'pending' && ['pending_payment', 'expired'].includes(b.status) ? `<details class="action" open><summary>Confirm payment received</summary>
        <form id="f-pay"><div class="form-grid">
          <div><label>Method</label><select name="method">${['bank_transfer', 'twint', 'cash', 'other', 'stripe'].map((m) => `<option value="${m}"${m === b.payment_method ? ' selected' : ''}>${METHOD[m]}</option>`).join('')}</select></div>
          <div><label>Amount received (CHF)</label><input name="amount" type="number" step="0.05" min="0" value="${(b.total_cents / 100).toFixed(2)}"></div>
          <div><label>Processing fee (CHF)</label><input name="fee" type="number" step="0.01" min="0" value="0"><p class="help">E.g. TWINT fee. Bank transfers usually have none.</p></div>
          <div><label>Date received</label><input name="paidAt" type="date" value="${zDate()}"></div>
          <div class="full"><label>Note</label><input name="note" maxlength="300"></div>
        </div><label class="inline"><input type="checkbox" name="notify" checked> Send confirmation e-mail to the customer</label>
        <div class="form-actions"><button class="btn sage" type="submit">Confirm payment</button></div></form></details>` : ''}
      ${paid && b.payment_status === 'paid' ? `<details class="action"><summary>Record a refund</summary><form id="f-refund"><div class="form-grid">
          <div><label>Amount refunded (CHF)</label><input name="amount" type="number" step="0.05" min="0.05" value="${((paid.amount_cents - refunded) / 100).toFixed(2)}"></div>
          <div><label>Note</label><input name="note" maxlength="300"></div></div>
          <p class="help">Make the refund in your banking app / TWINT first, then record it here.</p>
          <div class="form-actions"><button class="btn" type="submit">Record refund</button></div></form></details>
        <details class="action"><summary>Edit processing fee</summary><form id="f-fee"><div class="form-grid"><div><label>Fee (CHF)</label><input name="fee" type="number" step="0.01" min="0" value="${(paid.fee_cents / 100).toFixed(2)}"></div></div><div class="form-actions"><button class="btn ghost" type="submit">Save fee</button></div></form></details>` : ''}
      ${upcoming ? `<details class="action"><summary>Reschedule</summary><form id="f-res"><div class="form-grid">
          <div><label>Format</label><select name="formatKey">${fmts.map((f) => `<option value="${f.key}"${f.key === b.format_key ? ' selected' : ''}>${esc(f.name)}</option>`).join('')}</select></div>
          <div><label>New date</label><input type="date" name="date" required value="${zDate(b.start_at)}"></div>
          <div class="full"><label>Free times</label><div class="slots"></div></div>
          <div><label>Time</label><input name="time" type="time" required value="${zTime(b.start_at)}" step="300"></div>
        </div><label class="inline"><input type="checkbox" name="ignoreAvailability"> Ignore availability rules (existing bookings stay protected)</label>
        <label class="inline"><input type="checkbox" name="notify" checked> E-mail the customer</label>
        <div class="form-actions"><button class="btn" type="submit">Move appointment</button></div></form></details>
        <details class="action"><summary>Cancel appointment</summary><form id="f-cancel">
          <label>Reason (internal, optional)</label><input name="reason" maxlength="300">
          <label class="inline"><input type="checkbox" name="notify" checked> E-mail the customer (offers full refund or free rescheduling)</label>
          <div class="form-actions"><button class="btn danger" type="submit">Cancel appointment</button></div></form></details>` : ''}
      ${b.status === 'confirmed' || b.status === 'completed' || b.status === 'no_show' ? `<details class="action"><summary>Mark as completed / no-show</summary><div class="form-actions">
          <button class="btn ghost" data-status="completed">Completed</button><button class="btn ghost" data-status="no_show">No-show</button></div></details>` : ''}
      ${b.payment_status === 'pending' ? `<details class="action"><summary>Payment details, TWINT link &amp; price</summary><form id="f-edit"><div class="form-grid">
          <div><label>Payment method</label><select name="paymentMethod">${['bank_transfer', 'twint', 'cash', 'other'].map((m) => `<option value="${m}"${m === b.payment_method ? ' selected' : ''}>${METHOD[m]}</option>`).join('')}</select></div>
          <div><label>TWINT payment link</label><input name="twintLink" placeholder="https://…" value="${esc(b.twint_link)}"><p class="help">Create it in the TWINT Business app, paste it here, then send the payment e-mail.</p></div>
          <div><label>Price (CHF)</label><input name="price" type="number" step="0.05" min="0" value="${(b.price_cents / 100).toFixed(2)}"></div>
          <div><label>Discount (CHF)</label><input name="discount" type="number" step="0.05" min="0" value="${(b.discount_cents / 100).toFixed(2)}"></div>
          <div><label>Payment due</label><input name="paymentDue" type="datetime-local" value="${b.payment_due_at ? `${zDate(b.payment_due_at)}T${zTime(b.payment_due_at)}` : ''}"></div>
        </div><label class="inline"><input type="checkbox" name="sendPaymentInstructions"> Send the payment e-mail after saving</label>
        <div class="form-actions"><button class="btn" type="submit">Save</button></div></form></details>` : ''}
      <details class="action"><summary>Send an e-mail again</summary><form id="f-resend" class="row">
        <select name="template" style="max-width:320px">${[['booking_received', 'Booking received'], ['payment_instructions', 'Payment instructions'], ['confirmed', 'Confirmation'], ['reminder_24h', 'Reminder'], ['cancelled', 'Cancellation'], ['thank_you', 'Thank-you'], ['feedback_request', 'Feedback request']].map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select>
        <button class="btn ghost" type="submit">Send</button></form></details>
      <details class="action"><summary>Private note</summary><form id="f-note"><textarea name="adminNote" maxlength="1000" placeholder="Practical notes only (e.g. 'prefers mornings'). Please don't record conversation content.">${esc(b.admin_note)}</textarea>
        <div class="form-actions"><button class="btn ghost" type="submit">Save note</button></div></form></details>
      <details class="action"><summary>Security</summary><p class="muted">If the customer's booking link may have been shared with someone else, issue a new one (the old link stops working). Then send the confirmation again.</p>
        <div class="form-actions"><button class="btn ghost" id="rotate">Issue new booking link</button></div></details>
    </div>

    <div class="grid g2 mt">
      <div class="card"><h2>E-mails</h2>${d.emails.length ? `<table><tbody>${d.emails.map((e) => `<tr><td>${esc(e.template.replace(/_/g, ' '))}</td><td>${esc(e.status.replace('_', ' '))}${e.error ? `<br><span class="muted">${esc(e.error)}</span>` : ''}</td><td class="num muted">${esc(fmtDT(e.created_at))}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No e-mails yet.</p>'}</div>
      <div class="card"><h2>History</h2>${d.audit.length ? `<table><tbody>${d.audit.map((a) => `<tr><td>${esc(a.action.replace(/_/g, ' '))}<br><span class="muted">${esc(a.detail)}</span></td><td class="num muted">${esc(a.user_name || 'system')}<br>${esc(fmtDT(a.created_at))}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">–</p>'}</div>
    </div>`;

  const after = (msg) => { toast(msg); route(); };
  onSubmit(view.querySelector('#f-pay'), async (f) => {
    await api(`/api/admin/bookings/${id}/confirm-payment`, { method: 'POST', body: { ...f, notify: f.notify } });
    after('Payment recorded. The appointment is confirmed.');
  });
  onSubmit(view.querySelector('#f-refund'), async (f) => { await api(`/api/admin/bookings/${id}/refund`, { method: 'POST', body: f }); after('Refund recorded.'); });
  onSubmit(view.querySelector('#f-fee'), async (f) => { await api(`/api/admin/bookings/${id}/payment-fee`, { method: 'POST', body: f }); after('Fee saved.'); });
  const res = view.querySelector('#f-res');
  if (res) slotPicker(res, { typeId: b.appointment_type_id, exclude: b.id });
  onSubmit(res, async (f) => { await api(`/api/admin/bookings/${id}/reschedule`, { method: 'POST', body: f }); after('Appointment moved.'); });
  onSubmit(view.querySelector('#f-cancel'), async (f) => {
    if (!confirm('Cancel this appointment?')) return;
    await api(`/api/admin/bookings/${id}/cancel`, { method: 'POST', body: f });
    after('Appointment cancelled.');
  });
  onSubmit(view.querySelector('#f-edit'), async (f) => {
    const body = { ...f };
    if (body.paymentDue) body.paymentDue = new Date(body.paymentDue).toISOString(); else delete body.paymentDue;
    await api(`/api/admin/bookings/${id}`, { method: 'PATCH', body });
    after(f.sendPaymentInstructions ? 'Saved and payment e-mail sent.' : 'Saved.');
  });
  onSubmit(view.querySelector('#f-resend'), async (f) => {
    const r = await api(`/api/admin/bookings/${id}/resend`, { method: 'POST', body: f });
    after(r.status === 'sent' ? 'E-mail sent.' : `E-mail ${r.status.replace('_', ' ')}.`);
  });
  onSubmit(view.querySelector('#f-note'), async (f) => { await api(`/api/admin/bookings/${id}`, { method: 'PATCH', body: f }); toast('Note saved.'); });
  view.querySelectorAll('[data-status]').forEach((btn) => btn.addEventListener('click', async () => {
    try { await api(`/api/admin/bookings/${id}/status`, { method: 'POST', body: { status: btn.dataset.status } }); after('Updated.'); } catch (err) { toast(err.message, true); }
  }));
  view.querySelector('#rotate')?.addEventListener('click', async () => {
    if (!confirm('Issue a new booking link? The old one will stop working.')) return;
    await api(`/api/admin/bookings/${id}/new-link`, { method: 'POST', body: {} });
    after('New link issued. Send the confirmation again so the customer has it.');
  });
};

// ---------------------------------------------------------------------------
// New appointment

VIEWS.new = async (view) => {
  const [ts, fs] = await Promise.all([types(), formats()]);
  view.innerHTML = `<h1>New appointment</h1><p class="muted mb">For bookings made by phone, in person or at an event. Existing appointments are always protected from double booking.</p>
  <form class="card" id="f-new"><div class="form-grid">
    <div><label>First name</label><input name="firstName" required></div>
    <div><label>Last name</label><input name="lastName" required></div>
    <div><label>E-mail</label><input name="email" type="email" required></div>
    <div><label>Phone (optional)</label><input name="phone"></div>
    <div><label>Language</label><select name="language"><option value="en">English</option><option value="de">Deutsch</option><option value="hu">Magyar</option></select></div>
    <div><label>Experience</label><select name="typeId">${ts.map((t) => `<option value="${t.id}" data-price="${t.price_cents}">${esc(t.name)} (${t.duration_min} min, ${esc(chf0(t.price_cents))})${t.active ? '' : ' – inactive'}</option>`).join('')}</select></div>
    <div><label>Format</label><select name="formatKey">${fs.map((f) => `<option value="${f.key}">${esc(f.name)}</option>`).join('')}</select></div>
    <div><label>Date</label><input type="date" name="date" required value="${zDate()}"></div>
    <div class="full"><label>Free times</label><div class="slots"></div></div>
    <div><label>Time</label><input type="time" name="time" required step="300"></div>
    <div><label>Price (CHF, leave empty for the standard price)</label><input name="price" type="number" step="0.05" min="0"></div>
    <div><label>Discount (CHF)</label><input name="discount" type="number" step="0.05" min="0" value="0"></div>
    <div><label>Payment</label><select name="paymentStatus"><option value="pending">Not paid yet</option><option value="paid">Already paid</option></select></div>
    <div><label>Payment method</label><select name="paymentMethod">${['bank_transfer', 'twint', 'cash', 'other'].map((m) => `<option value="${m}">${METHOD[m]}</option>`).join('')}</select></div>
    <div class="full"><label>Private note</label><input name="adminNote" maxlength="1000"></div>
  </div>
  <label class="inline"><input type="checkbox" name="ignoreAvailability"> Ignore availability rules</label>
  <label class="inline"><input type="checkbox" name="sendEmail" checked> E-mail the customer (confirmation, or booking + payment details)</label>
  <div class="form-actions"><button class="btn" type="submit">Create appointment</button></div></form>`;
  const form = view.querySelector('#f-new');
  slotPicker(form, {});
  onSubmit(form, async (f) => {
    const { booking } = await api('/api/admin/bookings', { method: 'POST', body: f });
    toast('Appointment created.');
    location.hash = `#booking/${booking.id}`;
  });
};

// ---------------------------------------------------------------------------
// Availability

VIEWS.availability = async (view) => {
  const [{ rules }, { blocked }, ts, fs, settingsRes] = await Promise.all([
    api('/api/admin/rules'), api('/api/admin/blocked'), types(), formats(), me.role === 'owner' ? api('/api/admin/settings') : Promise.resolve(null),
  ]);
  const s = settingsRes?.settings;
  const tName = (id) => ts.find((t) => t.id === id)?.name;
  const fName = (k) => fs.find((f) => f.key === k)?.name;
  view.innerHTML = `<h1>Availability</h1>
  <div class="grid g2">
    <div class="card"><h2>Weekly hours</h2><p class="muted">Times are Zurich time. Hours for a specific experience or format replace the general hours for it.</p>
      ${rules.length ? `<table class="mt"><tbody>${rules.map((r) => `<tr><td><strong>${WEEKDAYS[r.weekday]}</strong></td><td>${esc(r.start_time)}–${esc(r.end_time)}</td>
        <td class="muted">${r.appointment_type_id ? esc(tName(r.appointment_type_id)) : 'All experiences'}<br>${r.format_key ? esc(fName(r.format_key)) : 'All formats'}</td>
        <td class="num"><button class="btn small danger" data-del-rule="${r.id}">Remove</button></td></tr>`).join('')}</tbody></table>` : '<div class="alert warn mt">No weekly hours yet, so nobody can book. Add your hours below.</div>'}
      <form id="f-rule" class="mt"><h3>Add hours</h3>
        <div>${[1, 2, 3, 4, 5, 6, 7].map((w) => `<label class="inline"><input type="checkbox" name="weekdays" value="${w}"> ${WEEKDAYS[w].slice(0, 3)}</label>`).join('')}</div>
        <div class="form-grid"><div><label>From</label><input type="time" name="startTime" required value="10:00"></div><div><label>To</label><input type="time" name="endTime" required value="18:00"></div>
        <div><label>Only for experience</label><select name="typeId"><option value="">All experiences</option>${ts.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join('')}</select></div>
        <div><label>Only for format</label><select name="formatKey"><option value="">All formats</option>${fs.map((f) => `<option value="${f.key}">${esc(f.name)}</option>`).join('')}</select></div></div>
        <div class="form-actions"><button class="btn" type="submit">Add hours</button></div></form>
    </div>
    <div class="card"><h2>Days off, holidays &amp; blocked times</h2>
      ${blocked.length ? `<table><tbody>${blocked.map((b) => `<tr><td>${esc(fmtDT(b.start_at))}<br>→ ${esc(fmtDT(b.end_at))}</td><td>${esc(b.reason)}</td><td class="num"><button class="btn small danger" data-del-block="${b.id}">Remove</button></td></tr>`).join('')}</tbody></table>` : '<p class="muted">Nothing blocked.</p>'}
      <form id="f-block" class="mt"><h3>Block time</h3><div class="form-grid">
        <div><label>From date</label><input type="date" name="startDate" required value="${zDate()}"></div>
        <div><label>To date</label><input type="date" name="endDate" value="${zDate()}"></div>
        <div class="full"><label class="inline"><input type="checkbox" name="allDay" checked> Whole days</label></div>
        <div><label>From time</label><input type="time" name="startTime" value="12:00"></div>
        <div><label>To time</label><input type="time" name="endTime" value="14:00"></div>
        <div class="full"><label>Reason (only you see this)</label><input name="reason" maxlength="120" placeholder="e.g. Holiday, Christmas"></div>
      </div><div class="form-actions"><button class="btn" type="submit">Block</button></div></form>
    </div>
  </div>
  ${s ? `<form class="card mt" id="f-sched"><h2>Booking rules</h2><div class="grid g3">
    <div><label>Break between appointments (min)</label><input type="number" name="buffer_min" min="0" max="240" value="${s.buffer_min}"></div>
    <div><label>Minimum notice (hours)</label><input type="number" name="min_notice_hours" min="0" max="720" value="${s.min_notice_hours}"></div>
    <div><label>Bookable up to (days ahead)</label><input type="number" name="max_advance_days" min="1" max="365" value="${s.max_advance_days}"></div>
    <div><label>Max appointments per day</label><input type="number" name="max_daily_appointments" min="1" max="50" value="${s.max_daily_appointments}"></div>
    <div><label>Start times every (min)</label><input type="number" name="slot_interval_min" min="5" max="240" step="5" value="${s.slot_interval_min}"></div>
    <div><label>Hold a slot during checkout (min)</label><input type="number" name="hold_minutes" min="5" max="60" value="${s.hold_minutes}"></div>
  </div><div class="form-actions"><button class="btn" type="submit">Save rules</button></div></form>` : ''}`;
  view.querySelectorAll('[data-del-rule]').forEach((b) => b.addEventListener('click', async () => { await api(`/api/admin/rules/${b.dataset.delRule}`, { method: 'DELETE', body: {} }); toast('Removed.'); route(); }));
  view.querySelectorAll('[data-del-block]').forEach((b) => b.addEventListener('click', async () => { await api(`/api/admin/blocked/${b.dataset.delBlock}`, { method: 'DELETE', body: {} }); toast('Removed.'); route(); }));
  onSubmit(view.querySelector('#f-rule'), async (f) => {
    if (!f.weekdays.length) throw new Error('Choose at least one day.');
    await api('/api/admin/rules', { method: 'POST', body: f });
    toast('Hours added.');
    route();
  });
  onSubmit(view.querySelector('#f-block'), async (f) => { await api('/api/admin/blocked', { method: 'POST', body: f }); toast('Time blocked.'); route(); });
  onSubmit(view.querySelector('#f-sched'), async (f) => { await api('/api/admin/settings', { method: 'PUT', body: f }); toast('Saved.'); });
};

// ---------------------------------------------------------------------------
// Experiences & formats

function typeForm(t, fs) {
  const fm = t?.formats || ['in_person', 'online', 'walk_talk'];
  return `<form class="card mt" data-type="${t?.id || ''}"><h2>${t ? esc(t.name) : 'New experience'} ${t ? (t.active ? pill('confirmed', 'Active') : pill('cancelled', 'Hidden')) : ''}</h2><div class="form-grid">
    <div><label>Name</label><input name="name" required maxlength="80" value="${esc(t?.name)}"></div>
    <div><label>Price (CHF, total)</label><input name="price" type="number" step="0.05" min="0" required value="${t ? (t.price_cents / 100).toFixed(2) : ''}"></div>
    <div><label>Duration per session (min)</label><input name="durationMin" type="number" min="15" max="480" step="5" required value="${t?.duration_min || 60}"></div>
    <div><label>Number of sessions</label><input name="sessionsCount" type="number" min="1" max="20" value="${t?.sessions_count || 1}"><p class="help">More than 1 makes it a package: the customer books the rest later from their link.</p></div>
    <div class="full"><label>Short description</label><textarea name="shortDescription" maxlength="300">${esc(t?.short_description)}</textarea></div>
    <div><label>Label (optional)</label><input name="badge" maxlength="40" value="${esc(t?.badge)}" placeholder="e.g. First time only"></div>
    <div><label>Display order</label><input name="sortOrder" type="number" min="0" value="${t?.sort_order ?? 10}"></div>
    <div class="full"><label>Standard TWINT payment link (optional)</label><input name="twintLink" value="${esc(t?.twint_link)}" placeholder="https://…"></div>
    <div class="full"><label>Formats</label>${fs.map((f) => `<label class="inline"><input type="checkbox" name="formats" value="${f.key}"${fm.includes(f.key) ? ' checked' : ''}> ${esc(f.name)}</label>`).join('')}</div>
    <div class="full"><label class="inline"><input type="checkbox" name="oncePerCustomer"${t?.once_per_customer ? ' checked' : ''}> Only once per customer</label>
      <label class="inline"><input type="checkbox" name="active"${!t || t.active ? ' checked' : ''}> Visible and bookable</label></div>
  </div><div class="form-actions"><button class="btn" type="submit">${t ? 'Save' : 'Add experience'}</button></div></form>`;
}

VIEWS.experiences = async (view) => {
  cache.types = null;
  cache.formats = null;
  const [ts, fs] = await Promise.all([types(), formats()]);
  const owner = me.role === 'owner';
  view.innerHTML = `<h1>Experiences</h1><p class="muted">Prices, descriptions and durations here are what customers see and pay. Changes apply to new bookings only.</p>
    <div class="card mt"><h2>Formats</h2>${fs.map((f) => `<form class="row mt" data-format="${f.key}" style="align-items:flex-end">
      <div style="flex:1;min-width:200px"><label>Name</label><input name="name" value="${esc(f.name)}"></div>
      <div style="flex:2;min-width:220px"><label>Description</label><input name="description" value="${esc(f.description)}"></div>
      <label class="inline"><input type="checkbox" name="enabled"${f.enabled ? ' checked' : ''}> Offered</label>
      ${owner ? '<button class="btn small" type="submit">Save</button>' : ''}</form>`).join('')}</div>
    ${ts.map((t) => typeForm(t, fs)).join('')}
    ${owner ? typeForm(null, fs) : ''}`;
  view.querySelectorAll('form[data-format]').forEach((f) => onSubmit(f, async (d) => {
    await api(`/api/admin/formats/${f.dataset.format}`, { method: 'PUT', body: d });
    cache.formats = null;
    toast('Format saved.');
  }));
  view.querySelectorAll('form[data-type]').forEach((f) => onSubmit(f, async (d) => {
    if (!owner) throw new Error('Only the owner can change experiences.');
    const id = f.dataset.type;
    await api(id ? `/api/admin/types/${id}` : '/api/admin/types', { method: id ? 'PUT' : 'POST', body: d });
    cache.types = null;
    toast('Saved.');
    route();
  }));
};

// ---------------------------------------------------------------------------
// Customers

VIEWS.customers = async (view) => {
  view.innerHTML = `<h1>Customers</h1><form class="row mb" id="f-q"><input name="q" placeholder="Search name or e-mail" style="max-width:360px"><button class="btn ghost" type="submit">Search</button></form><div class="card" id="list"></div>`;
  const load = async (q = '') => {
    const { customers } = await api(`/api/admin/customers?q=${encodeURIComponent(q)}`);
    const list = view.querySelector('#list');
    list.innerHTML = customers.length ? `<div class="table-wrap"><table><thead><tr><th>Name</th><th class="hide-m">E-mail</th><th>Bookings</th><th class="hide-m">Last appointment</th><th class="num">Paid</th></tr></thead><tbody>
      ${customers.map((c) => `<tr class="click" data-href="#customer/${c.id}"><td><strong>${esc(c.first_name)} ${esc(c.last_name)}</strong><br><span class="muted">${c.bookings > 1 ? 'Returning' : 'New'}</span></td><td class="hide-m">${esc(c.email)}</td><td>${c.bookings}</td><td class="hide-m">${c.last_start ? esc(fmtDate(c.last_start)) : '–'}</td><td class="num">${esc(chf0(c.paid_cents))}</td></tr>`).join('')}
      </tbody></table></div>` : '<p class="muted">No customers yet.</p>';
    wireRowLinks(list);
  };
  onSubmit(view.querySelector('#f-q'), (d) => load(d.q));
  await load();
};

VIEWS.customer = async (view, id) => {
  const d = await api(`/api/admin/customers/${id}`);
  const c = d.customer;
  view.innerHTML = `<p><a href="#customers">← Customers</a></p><h1>${esc(c.first_name)} ${esc(c.last_name)}</h1>
    <p class="muted mb">${d.returning ? 'Returning customer' : 'New customer'} · since ${esc(fmtDate(c.created_at))}${c.anonymized_at ? ' · anonymised' : ''}</p>
    <div class="grid g2">
      <form class="card" id="f-cust"><h2>Details</h2><div class="form-grid">
        <div><label>First name</label><input name="firstName" value="${esc(c.first_name)}" required></div>
        <div><label>Last name</label><input name="lastName" value="${esc(c.last_name)}" required></div>
        <div><label>E-mail</label><input name="email" type="email" value="${esc(c.email)}" required></div>
        <div><label>Phone</label><input name="phone" value="${esc(c.phone)}"></div>
        <div><label>Language</label><select name="language">${[['en', 'English'], ['de', 'Deutsch'], ['hu', 'Magyar']].map(([k, l]) => `<option value="${k}"${c.language === k ? ' selected' : ''}>${l}</option>`).join('')}</select></div>
        <div class="full"><label>Private note (practical only)</label><textarea name="adminNote">${esc(c.admin_note)}</textarea></div>
      </div><div class="form-actions"><button class="btn" type="submit">Save</button></div></form>
      <div class="card"><h2>Packages</h2>${d.packages.length ? d.packages.map((p) => `<p><strong>${esc(p.name)}</strong>: ${p.used}/${p.total} booked, <strong>${p.remaining} remaining</strong> ${pill(p.status, p.status)} ${p.paid ? '' : pill('pending', 'unpaid')}</p>`).join('') : '<p class="muted">None.</p>'}
        <h2 class="mt">Payments</h2>${d.payments.length ? `<table><tbody>${d.payments.map((p) => `<tr><td>${esc(fmtDate(p.paid_at))}</td><td>${esc(p.reference)}</td><td>${p.kind === 'refund' ? 'Refund' : esc(METHOD[p.method] || p.method)}</td><td class="num">${p.kind === 'refund' ? '–' : ''}${esc(chf(p.amount_cents))}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">None.</p>'}
      </div>
    </div>
    <div class="card mt"><h2>Bookings</h2>${d.bookings.length ? `<table><tbody>${d.bookings.map((b) => `<tr class="click" data-href="#booking/${b.id}"><td>${esc(fmtDT(b.start_at))}</td><td>${esc(b.type_name)}<br><span class="muted">${esc(b.format_name)} · ${esc(b.reference)}</span></td><td>${pill(b.status, STATUS[b.status])}</td><td>${pill(b.payment_status, PAY[b.payment_status])}</td><td class="num">${esc(chf0(b.total_cents))}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">None.</p>'}</div>
    <div class="card mt"><h2>Data protection</h2><p class="muted">Delete this person's personal details (name, e-mail, phone, notes, selected intentions). Booking and payment records stay for your accounts, without the personal details. This cannot be undone.</p>
      <div class="form-actions"><button class="btn danger" id="anon">Delete personal data</button></div></div>`;
  wireRowLinks(view);
  onSubmit(view.querySelector('#f-cust'), async (f) => { await api(`/api/admin/customers/${id}`, { method: 'PATCH', body: f }); toast('Saved.'); });
  view.querySelector('#anon').addEventListener('click', async () => {
    if (!confirm('Permanently delete this customer\'s personal data?')) return;
    try { await api(`/api/admin/customers/${id}/anonymize`, { method: 'POST', body: {} }); toast('Personal data deleted.'); location.hash = '#customers'; } catch (err) { toast(err.message, true); }
  });
};

// ---------------------------------------------------------------------------
// Payments & exports

VIEWS.payments = async (view) => {
  const month = sessionStorage.getItem('payMonth') || zDate().slice(0, 7);
  const d = await api(`/api/admin/payments?month=${month}`);
  const totals = d.revenue.reduce((a, r) => ({ gross: a.gross + r.gross, fees: a.fees + r.fees, refunds: a.refunds + r.refunds, discounts: a.discounts + r.discounts, net: a.net + r.net }), { gross: 0, fees: 0, refunds: 0, discounts: 0, net: 0 });
  const year = zDate().slice(0, 4);
  view.innerHTML = `<h1>Payments &amp; exports</h1>
  <div class="card"><h2>Revenue by month</h2><div class="table-wrap"><table><thead><tr><th>Month</th><th class="num">Payments</th><th class="num">Gross received</th><th class="num">Processing fees</th><th class="num">Discounts given</th><th class="num">Refunds</th><th class="num">Net</th></tr></thead><tbody>
    ${d.revenue.map((r) => `<tr><td>${esc(r.month)}</td><td class="num">${r.payments}</td><td class="num">${esc(chf(r.gross))}</td><td class="num">${esc(chf(r.fees))}</td><td class="num">${esc(chf(r.discounts))}</td><td class="num">${esc(chf(r.refunds))}</td><td class="num"><strong>${esc(chf(r.net))}</strong></td></tr>`).join('')}
    <tr><td><strong>12 months</strong></td><td></td><td class="num"><strong>${esc(chf(totals.gross))}</strong></td><td class="num">${esc(chf(totals.fees))}</td><td class="num">${esc(chf(totals.discounts))}</td><td class="num">${esc(chf(totals.refunds))}</td><td class="num"><strong>${esc(chf(totals.net))}</strong></td></tr>
  </tbody></table></div><p class="help">Net = gross received – processing fees – refunds. Discounts are shown for information (they were never charged).</p></div>
  <div class="card mt"><div class="row between"><h2 style="margin:0">Payments in</h2><input type="month" id="pm" value="${esc(month)}" style="max-width:200px"></div>
    ${d.payments.length ? `<div class="table-wrap mt"><table><thead><tr><th>Date</th><th>Booking</th><th>Customer</th><th>Method</th><th class="num">Amount</th><th class="num">Fee</th></tr></thead><tbody>
    ${d.payments.map((p) => `<tr class="click" data-href="#booking/${p.booking_id}"><td>${esc(fmtDate(p.paid_at))}</td><td>${esc(p.reference)}<br><span class="muted">${esc(p.type_name)}</span></td><td>${esc(p.first_name)} ${esc(p.last_name)}</td><td>${p.kind === 'refund' ? 'Refund' : esc(METHOD[p.method] || p.method)}</td><td class="num">${p.kind === 'refund' ? '–' : ''}${esc(chf(p.amount_cents))}</td><td class="num">${esc(chf(p.fee_cents))}</td></tr>`).join('')}
    </tbody></table></div>` : '<p class="muted mt">No payments this month.</p>'}</div>
  ${me.role === 'owner' ? `<form class="card mt" id="f-exp"><h2>Export</h2><p class="muted">CSV files open in Excel, Numbers or Google Sheets.</p><div class="grid g3">
    <div><label>From</label><input type="date" name="from" value="${year}-01-01"></div><div><label>To</label><input type="date" name="to" value="${year}-12-31"></div></div>
    <div class="form-actions"><button class="btn ghost" type="button" data-exp="bookings">Download appointments (CSV)</button><button class="btn ghost" type="button" data-exp="payments">Download payments (CSV)</button></div></form>` : ''}`;
  wireRowLinks(view);
  view.querySelector('#pm').addEventListener('change', (e) => { sessionStorage.setItem('payMonth', e.target.value); route(); });
  view.querySelectorAll('[data-exp]').forEach((b) => b.addEventListener('click', () => {
    const f = formData(view.querySelector('#f-exp'));
    window.location.href = `/api/admin/export/${b.dataset.exp}.csv?from=${f.from}&to=${f.to}`;
  }));
};

// ---------------------------------------------------------------------------
// Settings

VIEWS.settings = async (view) => {
  const { settings: s, integrations: i } = await api('/api/admin/settings');
  const field = (key, label, type = 'text', help = '', attrs = '') => `<div><label for="s-${key}">${label}</label>${type === 'textarea'
    ? `<textarea id="s-${key}" name="${key}" ${attrs}>${esc(s[key])}</textarea>`
    : `<input id="s-${key}" name="${key}" type="${type}" value="${esc(s[key])}" ${attrs}>`}${help ? `<p class="help">${help}</p>` : ''}</div>`;
  const check = (key, label) => `<label class="inline"><input type="checkbox" name="${key}"${s[key] ? ' checked' : ''}> ${label}</label>`;
  const status = (ok, yes, no) => `<span class="pill p-${ok ? 'paid' : 'pending'}">${ok ? yes : no}</span>`;
  view.innerHTML = `<h1>Settings</h1>
  <div class="card mb"><h2>Connections</h2><dl class="kv">
    <dt>Bank / QR invoices</dt><dd>${status(i.bank, 'Ready', 'Bank details missing')}</dd>
    <dt>E-mail sending</dt><dd>${status(i.email, 'Connected', 'Not connected')} <span class="muted">From: ${esc(i.emailFrom)}</span>${i.email ? '' : '<p class="help">E-mails are not sent until the RESEND_API_KEY secret is set (see the setup guide).</p>'}</dd>
    <dt>Google Calendar</dt><dd>${status(i.google.configured, 'Connected', 'Off')} <span class="muted">${esc(i.google.message)}</span>${i.google.serviceAccount ? `<p class="help">Share your calendar with <strong>${esc(i.google.serviceAccount)}</strong> ("Make changes to events").</p>` : ''}</dd>
    <dt>Card payments</dt><dd>${status(i.stripe, 'Configured', 'Not configured')} <span class="muted">Optional, percentage fees. Off unless you enable it below.</span></dd>
  </dl></div>
  <form id="f-settings">
  <div class="card"><h2>Business &amp; contact</h2><div class="form-grid">
    ${field('business_name', 'Business name')}${field('contact_email', 'Contact e-mail (customers reply here)', 'email')}
    ${field('admin_notify_email', 'Send new-booking alerts to', 'email')}${field('site_url', 'Website address', 'url')}
  </div></div>
  <div class="card"><h2>Bank transfer &amp; Swiss QR invoice</h2><p class="muted">These details appear on the QR invoice. Use the account holder name exactly as your bank has it.</p><div class="form-grid">
    ${field('bank_account_holder', 'Account holder (creditor name)')}${field('bank_iban', 'IBAN', 'text', 'Normal IBAN or QR-IBAN. Each booking gets its own payment reference.')}
    ${field('bank_name', 'Bank name (optional)')}${field('creditor_street', 'Street')}
    ${field('creditor_building', 'House number')}${field('creditor_postcode', 'Postcode')}
    ${field('creditor_town', 'Town')}${field('creditor_country', 'Country code', 'text', '', 'maxlength="2"')}
  </div>${check('bank_enabled', 'Offer bank transfer')}</div>
  <div class="card"><h2>Payment timing</h2><div class="form-grid">
    ${field('payment_window_hours', 'Time to pay after booking (hours)', 'number', '', 'min="1" max="720"')}
    ${field('payment_before_start_hours', '…but at the latest (hours before the appointment)', 'number', '', 'min="0" max="168"')}
  </div>${check('auto_expire_unpaid', 'Release the time automatically if unpaid by then (the customer gets an e-mail)')}</div>
  <div class="card"><h2>TWINT</h2><p class="muted">Use an official TWINT Business account (TWINT's hybrid model: 0.99% + CHF 0.09 per payment, no monthly fee). Create payment links in the TWINT Business app and add them to an experience or a single booking. Confirm payments here once they arrive.</p>
    ${check('twint_enabled', 'Offer TWINT at checkout')}<div class="form-grid">${field('twint_instructions', 'What customers see when no link is attached yet', 'textarea')}</div></div>
  <div class="card"><h2>Card payments (Stripe)</h2><p class="muted">Prepared but off. Stripe charges a percentage per payment. Only works once the STRIPE secrets are set.</p>${check('stripe_enabled', 'Offer card payments')}</div>
  <div class="card"><h2>Cancellation policy</h2><div class="form-grid">
    ${field('free_cancel_hours', 'Free cancellation / rescheduling until (hours before)', 'number', '', 'min="0" max="720"')}
    ${field('late_cancel_fee_percent', 'Late cancellation fee (%)', 'number', '', 'min="0" max="100"')}
    <div class="full">${field('cancellation_policy_text', 'Policy text customers see and accept', 'textarea', 'Keep this text in line with the numbers above.')}</div>
  </div>${check('allow_online_late_cancel', 'Allow late cancellations via the booking link (fee terms shown)')}</div>
  <div class="card"><h2>E-mails &amp; meeting details</h2>
    ${check('email_reminder_24h', 'Reminder 24 hours before')} ${check('email_reminder_2h', 'Reminder 2 hours before')} ${check('email_thank_you', 'Thank-you after the appointment')} ${check('email_feedback', 'Feedback request')}
    <div class="form-grid">${field('feedback_delay_hours', 'Feedback request after (hours)', 'number', '', 'min="1" max="720"')}<div></div>
    ${field('location_in_person', 'In-person address (only in confirmation e-mails)', 'textarea')}${field('location_walk_talk', 'Walk & Talk meeting point', 'textarea')}
    <div class="full">${field('online_meeting_info', 'Online meeting information', 'textarea')}</div></div></div>
  <div class="card"><h2>Google Calendar</h2>${check('gcal_enabled', 'Sync with Google Calendar')}<div class="form-grid">${field('gcal_calendar_id', 'Calendar ID', 'text', 'Usually your Gmail address. Your private events then block booking times, and bookings appear in your calendar with a neutral title (no names).')}</div></div>
  <div class="card"><h2>Privacy</h2><div class="form-grid">${field('retention_months', 'Anonymise customers after (months since last appointment)', 'number', 'Payment records are kept (without personal details) for accounting.', 'min="6" max="240"')}</div></div>
  <div class="form-actions"><button class="btn" type="submit">Save settings</button></div>
  </form>`;
  onSubmit(view.querySelector('#f-settings'), async (f) => {
    await api('/api/admin/settings', { method: 'PUT', body: f });
    toast('Settings saved.');
    route();
  });
};

// ---------------------------------------------------------------------------
// Team & password

VIEWS.team = async (view) => {
  const { users } = await api('/api/admin/users');
  view.innerHTML = `<h1>Team</h1><div class="card"><table><thead><tr><th>Name</th><th>E-mail</th><th>Role</th><th>Last login</th><th></th></tr></thead><tbody>
    ${users.map((u) => `<tr><td>${esc(u.name)}</td><td>${esc(u.email)}</td><td>${esc(u.role)}</td><td>${u.last_login_at ? esc(fmtDT(u.last_login_at)) : '–'}</td>
      <td class="num">${u.id === me.id ? '' : `<button class="btn small ghost" data-toggle="${u.id}" data-active="${u.active}">${u.active ? 'Deactivate' : 'Activate'}</button>`}</td></tr>`).join('')}
  </tbody></table></div>
  <form class="card" id="f-user"><h2>Add a person</h2><p class="muted">Hosts see and manage only their own appointments and availability. Owners can see everything.</p><div class="form-grid">
    <div><label>Name</label><input name="name" required></div><div><label>E-mail</label><input name="email" type="email" required></div>
    <div><label>Temporary password (12+ characters)</label><input name="password" type="text" minlength="12" required autocomplete="off"></div>
    <div><label>Role</label><select name="role"><option value="host">Host</option><option value="owner">Owner</option></select></div>
  </div><label class="inline"><input type="checkbox" name="newHost" checked> Give this host their own calendar and availability</label>
  <div class="form-actions"><button class="btn" type="submit">Add</button></div></form>`;
  view.querySelectorAll('[data-toggle]').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/admin/users/${b.dataset.toggle}`, { method: 'PATCH', body: { active: b.dataset.active !== '1' } });
    route();
  }));
  onSubmit(view.querySelector('#f-user'), async (f) => { await api('/api/admin/users', { method: 'POST', body: f }); toast('Added.'); route(); });
};

VIEWS.password = async (view) => {
  view.innerHTML = `<h1>Change password</h1><form class="card" id="f-pw" style="max-width:480px">
    <label>Current password</label><input name="currentPassword" type="password" required autocomplete="current-password">
    <label>New password (12+ characters)</label><input name="newPassword" type="password" minlength="12" required autocomplete="new-password">
    <div class="form-actions"><button class="btn" type="submit">Change password</button></div></form>`;
  onSubmit(view.querySelector('#f-pw'), async (f) => {
    await api('/api/admin/password', { method: 'POST', body: f });
    toast('Password changed. Please log in again.');
    me = null;
    renderAuth();
  });
};

// ---------------------------------------------------------------------------

async function start() {
  try {
    me = (await api('/api/admin/me')).user;
  } catch {
    return;
  }
  shell();
  route();
}

start();
