// Booking flow for the "A Moment for You" page.
import { createCalendar, api, esc, chf, dayLabel } from './calendar.js';
import { bookingDetails, paymentInstructions, calendarButtons, statusPill, wireCopyButtons } from './booking-view.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const state = { config: null, type: null, format: null, slot: null, hold: null, intentions: new Set(), details: null, payment: null, step: 1 };
let calendar = null;
let countdownTimer = null;

const FORMAT_ICON = { in_person: '⌂', online: '◎', walk_talk: '❦' };
const PAYMENT_INFO = {
  bank_transfer: { title: 'Swiss bank transfer', text: 'Pay with the QR invoice in your banking app, or by transfer with your payment reference.', tag: 'No fees' },
  twint: { title: 'TWINT', text: 'We send you an official TWINT payment link for your booking.', tag: '' },
  stripe: { title: 'Card payment', text: 'Pay securely by debit or credit card.', tag: '' },
};

function showError(msg) {
  const el = $('#flow-error');
  el.textContent = msg || '';
  el.hidden = !msg;
  if (msg) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function showStep(n, { scroll = true } = {}) {
  state.step = n;
  showError('');
  $$('.bk-step').forEach((s) => (s.hidden = Number(s.dataset.step) !== n));
  $$('.bk-progress li').forEach((li) => {
    const s = Number(li.dataset.step);
    li.classList.toggle('done', s < n);
    li.classList.toggle('current', s === n);
    if (s === n) li.setAttribute('aria-current', 'step');
    else li.removeAttribute('aria-current');
  });
  if (scroll) $('.bk-progress').scrollIntoView({ behavior: 'smooth', block: 'start' });
  const heading = $(`.bk-step[data-step="${n}"] h3`);
  if (heading && scroll) heading.setAttribute('tabindex', '-1'), heading.focus({ preventScroll: true });
}

function formatNames(keys) {
  return keys.map((k) => state.config.formats.find((f) => f.key === k)?.name).filter(Boolean);
}

// Step 1 ---------------------------------------------------------------------
function renderTypes() {
  const list = $('#type-list');
  if (!state.config.types.length) {
    list.innerHTML = `<p class="cal-empty">There are no private experiences open for booking right now. Please write to <a href="mailto:${esc(state.config.contactEmail)}">${esc(state.config.contactEmail)}</a>.</p>`;
    return;
  }
  list.innerHTML = state.config.types.map((t) => {
    const fm = formatNames(t.formats);
    const online = t.formats.includes('online');
    const inPerson = t.formats.some((f) => f !== 'online');
    const where = [inPerson ? 'In person' : '', online ? 'Online' : ''].filter(Boolean).join(' or ');
    return `<button type="button" class="bk-option${state.type?.slug === t.slug ? ' selected' : ''}" data-slug="${esc(t.slug)}">
      <span class="t">${esc(t.name)}</span>
      <span class="price">${chf(t.price_cents)}</span>
      <span class="d">${esc(t.short_description)}</span>
      <span class="meta">
        <span class="tag">${t.sessions_count > 1 ? `${t.sessions_count} × ${t.duration_min} minutes` : `${t.duration_min} minutes`}</span>
        <span class="tag" title="${esc(fm.join(', '))}">${esc(where)}</span>
        ${t.badge ? `<span class="tag accent">${esc(t.badge)}</span>` : ''}
      </span>
    </button>`;
  }).join('');
  $$('#type-list .bk-option').forEach((b) =>
    b.addEventListener('click', async () => {
      const type = state.config.types.find((t) => t.slug === b.dataset.slug);
      if (state.type?.slug !== type.slug) {
        await releaseHold();
        state.type = type;
        state.format = null;
        state.slot = null;
      }
      renderTypes();
      renderFormats();
      showStep(2);
    })
  );
}

// Step 2 ---------------------------------------------------------------------
function renderFormats() {
  const formats = state.config.formats.filter((f) => state.type.formats.includes(f.key));
  $('#format-list').innerHTML = formats.map((f) => `<button type="button" class="bk-option${state.format?.key === f.key ? ' selected' : ''}" data-key="${esc(f.key)}">
      <span class="t"><span aria-hidden="true" style="color:var(--terracotta)">${FORMAT_ICON[f.key] || '•'}</span>&nbsp; ${esc(f.name)}</span><span></span>
      <span class="d">${esc(f.description)}</span>
    </button>`).join('');
  $$('#format-list .bk-option').forEach((b) =>
    b.addEventListener('click', async () => {
      const format = formats.find((f) => f.key === b.dataset.key);
      if (state.format?.key !== format.key) {
        await releaseHold();
        state.format = format;
        state.slot = null;
      }
      renderFormats();
      setupCalendar();
      showStep(3);
    })
  );
}

// Step 3 ---------------------------------------------------------------------
function setupCalendar() {
  $('#to-step-4').disabled = !state.slot;
  calendar = createCalendar($('#calendar'), {
    load: (month) => api(`/api/public/availability?type=${encodeURIComponent(state.type.slug)}&format=${encodeURIComponent(state.format.key)}&month=${month}`),
    onSelect: (slot) => {
      state.slot = slot;
      $('#to-step-4').disabled = !slot;
    },
  });
  calendar.start();
}

async function holdSlot() {
  const btn = $('#to-step-4');
  if (state.hold && state.hold.start === state.slot.start) return true;
  await releaseHold();
  btn.disabled = true;
  btn.innerHTML = 'Reserving…';
  try {
    const res = await api('/api/public/holds', { method: 'POST', body: { type: state.type.slug, format: state.format.key, start: state.slot.start } });
    state.hold = { token: res.holdToken, expiresAt: new Date(res.expiresAt).getTime(), start: state.slot.start };
    startCountdown();
    return true;
  } catch (err) {
    showError(err.message);
    state.slot = null;
    calendar.reload();
    return false;
  } finally {
    btn.innerHTML = 'Continue <span class="arrow"></span>';
    btn.disabled = !state.slot;
  }
}

function startCountdown() {
  clearInterval(countdownTimer);
  const banner = $('#hold-banner');
  const tick = () => {
    if (!state.hold) { banner.hidden = true; clearInterval(countdownTimer); return; }
    const left = Math.max(0, state.hold.expiresAt - Date.now());
    const m = Math.floor(left / 60000);
    const s = Math.floor((left % 60000) / 1000);
    if (left <= 0) {
      clearInterval(countdownTimer);
      state.hold = null;
      banner.hidden = true;
      if (state.step >= 4 && state.step <= 6) {
        state.slot = null;
        showStep(3);
        showError('Your reserved time has been released because the booking was not completed in time. Please choose a time again.');
        calendar.reload();
      }
      return;
    }
    banner.hidden = state.step < 4 || state.step > 6;
    banner.classList.toggle('warn', left < 120000);
    banner.innerHTML = `<span aria-hidden="true">⏳</span><span>We are holding <strong>${esc(dayLabel(state.slot.date))}, ${esc(state.slot.time)}</strong> for you for <strong>${m}:${String(s).padStart(2, '0')}</strong> minutes.</span>`;
  };
  tick();
  countdownTimer = setInterval(tick, 1000);
}

async function releaseHold() {
  if (!state.hold) return;
  const token = state.hold.token;
  state.hold = null;
  clearInterval(countdownTimer);
  $('#hold-banner').hidden = true;
  try { await api('/api/public/holds/release', { method: 'POST', body: { holdToken: token } }); } catch { /* ignore */ }
}

// Step 4 ---------------------------------------------------------------------
function renderIntentions() {
  $('#intention-list').innerHTML = state.config.intentions.map((i) => `<label class="bk-chip"><input type="checkbox" value="${esc(i.key)}"><span>${esc(i.label)}</span></label>`).join('');
  $$('#intention-list input').forEach((cb) => cb.addEventListener('change', () => (cb.checked ? state.intentions.add(cb.value) : state.intentions.delete(cb.value))));
}

// Step 5 ---------------------------------------------------------------------
function validateDetails() {
  const form = $('#details-form');
  const data = Object.fromEntries(new FormData(form));
  const problems = [];
  const mark = (name, bad) => form.elements[name].classList.toggle('invalid', bad);
  mark('firstName', !data.firstName.trim()); if (!data.firstName.trim()) problems.push('your first name');
  mark('lastName', !data.lastName.trim()); if (!data.lastName.trim()) problems.push('your last name');
  const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(data.email.trim());
  mark('email', !emailOk); if (!emailOk) problems.push('a valid email address');
  const phoneOk = !data.phone.trim() || /^[+0-9 ()\-./]{6,25}$/.test(data.phone.trim());
  mark('phone', !phoneOk); if (!phoneOk) problems.push('a valid phone number (or leave it empty)');
  if (problems.length) return showError(`Please enter ${problems.join(', ')}.`), null;
  if (!form.elements.acceptTerms.checked) return showError('Please accept the booking and cancellation terms.'), null;
  if (!form.elements.ackNonclinical.checked) return showError('Please confirm that you understand the non-clinical nature of the experience.'), null;
  return {
    firstName: data.firstName.trim(), lastName: data.lastName.trim(), email: data.email.trim(), phone: data.phone.trim(), language: data.language,
    website: data.website || '', acceptTerms: true, ackNonclinical: true,
  };
}

// Step 6 ---------------------------------------------------------------------
function renderPayment() {
  const t = state.type;
  $('#summary').innerHTML = `<dl>
    <dt>Experience</dt><dd>${esc(t.name)}</dd>
    <dt>Format</dt><dd>${esc(state.format.name)}</dd>
    <dt>Date &amp; time</dt><dd>${esc(dayLabel(state.slot.date))}, ${esc(state.slot.time)} <span class="bk-small">(Zurich time)</span></dd>
    <dt>Duration</dt><dd>${t.sessions_count > 1 ? `${t.sessions_count} sessions of ${t.duration_min} minutes (this is your first; book the others whenever suits you)` : `${t.duration_min} minutes`}</dd>
    <dt>Name</dt><dd>${esc(state.details.firstName)} ${esc(state.details.lastName)}</dd>
  </dl><dl class="total" style="margin-top:10px"><dt>Total</dt><dd>${chf(t.price_cents)}</dd></dl>`;
  const methods = state.config.paymentMethods;
  if (!state.payment || !methods.includes(state.payment)) state.payment = methods[0];
  $('#payment-list').innerHTML = methods.map((m) => {
    const info = PAYMENT_INFO[m];
    return `<button type="button" class="bk-option${state.payment === m ? ' selected' : ''}" data-method="${m}" role="radio" aria-checked="${state.payment === m}">
      <span class="t">${esc(info.title)}</span><span>${info.tag ? `<span class="tag ok">${esc(info.tag)}</span>` : ''}</span>
      <span class="d">${esc(info.text)}</span>
    </button>`;
  }).join('');
  $$('#payment-list .bk-option').forEach((b) => b.addEventListener('click', () => { state.payment = b.dataset.method; renderPayment(); }));
}

async function submitBooking() {
  if (!state.hold) {
    showStep(3);
    showError('Your reserved time has expired. Please choose a time again.');
    calendar.reload();
    return;
  }
  const btn = $('#submit-booking');
  btn.disabled = true;
  btn.textContent = 'Reserving your moment…';
  try {
    const res = await api('/api/public/bookings', {
      method: 'POST',
      body: { holdToken: state.hold.token, ...state.details, intentions: [...state.intentions], paymentMethod: state.payment },
    });
    state.hold = null;
    clearInterval(countdownTimer);
    $('#hold-banner').hidden = true;
    if (res.payUrl) {
      window.location.href = res.payUrl;
      return;
    }
    renderConfirmation(res.booking);
    showStep(7);
  } catch (err) {
    if (err.code === 'hold_expired') {
      state.hold = null;
      state.slot = null;
      showStep(3);
      calendar.reload();
    }
    if (err.code === 'once_per_customer') showStep(1);
    showError(err.message);
  } finally {
    btn.disabled = false;
    btn.innerHTML = 'Reserve my moment <span class="arrow"></span>';
  }
}

function renderConfirmation(b) {
  const pending = b.status === 'pending_payment';
  $('#confirmation').innerHTML = `<div class="bk-conf">
    ${statusPill(b)}
    <h3>${pending ? `Thank you, ${esc(b.firstName)}. Your time is reserved.` : `Thank you, ${esc(b.firstName)}. You're all set.`}</h3>
    <p>${pending
      ? 'Your appointment is <strong>not yet confirmed</strong>: it becomes a confirmed appointment as soon as your payment has arrived. We have sent the details to your inbox.'
      : 'Your appointment is <strong>confirmed</strong>. We have sent the details to your inbox.'}</p>
    <div class="box">${bookingDetails(b)}</div>
    ${paymentInstructions(b)}
    <div class="box"><h4>Next steps</h4><ol class="steps">
      ${pending ? '<li>Complete your payment using the details above.</li><li>We confirm your appointment by e-mail once the payment has arrived, including where we meet.</li>' : '<li>Look out for your confirmation e-mail with where we meet.</li>'}
      <li>A gentle reminder follows the day before.</li>
      <li>Need to change something? Use the link in your e-mail to reschedule or cancel free of charge up to ${b.policy.freeCancelHours} hours beforehand.</li>
    </ol>
    ${calendarButtons(b)}
    <div class="btn-row"><a class="btn btn-ghost" href="${esc(b.links.manage)}">Manage your booking →</a></div>
    </div>
    <p class="bk-small">Didn't get an e-mail within a few minutes? Please check your spam folder, or write to <a href="mailto:${esc(state.config.contactEmail)}">${esc(state.config.contactEmail)}</a> quoting ${esc(b.reference)}.</p>
  </div>`;
  wireCopyButtons($('#confirmation'));
}

// Wiring -----------------------------------------------------------------------
async function init() {
  try {
    state.config = await api('/api/public/config');
  } catch (err) {
    $('#type-list').innerHTML = `<p class="cal-empty">Booking is temporarily unavailable. Please try again shortly or write to hello@thesafeplace.eu.</p>`;
    return;
  }
  const p = state.config.policy;
  $('#policy-text').innerHTML = `<strong>Cancellation policy.</strong> ${esc(p.text)}`;
  $('#faq-policy').textContent = p.text;
  renderTypes();
  renderIntentions();

  $$('[data-back]').forEach((b) => b.addEventListener('click', (e) => { e.preventDefault(); showStep(state.step - 1); }));
  $$('[data-next]').forEach((b) => b.addEventListener('click', () => showStep(state.step + 1)));
  $('#to-step-4').addEventListener('click', async () => {
    if (!state.slot) return;
    if (await holdSlot()) showStep(4);
  });
  $('#details-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const d = validateDetails();
    if (!d) return;
    state.details = d;
    renderPayment();
    showStep(6);
  });
  $('#submit-booking').addEventListener('click', submitBooking);
  window.addEventListener('pagehide', () => {
    if (state.hold) fetch('/api/public/holds/release', { method: 'POST', keepalive: true, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ holdToken: state.hold.token }) });
  });

  // Deep link: book.html?type=introductory#book
  const pre = new URLSearchParams(location.search).get('type');
  const t = pre && state.config.types.find((x) => x.slug === pre);
  if (t) {
    state.type = t;
    renderTypes();
    renderFormats();
    showStep(2, { scroll: false });
  } else showStep(1, { scroll: false });
}

init();
