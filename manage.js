// Manage an existing booking via the secure link (no account needed).
import { createCalendar, api, esc } from './calendar.js';
import { bookingDetails, paymentInstructions, calendarButtons, statusPill, wireCopyButtons } from './booking-view.js';

const root = document.getElementById('manage-root');
const token = decodeURIComponent(location.hash.slice(1));
// Keep the token out of the address bar history shown to others
let booking = null;
let config = null;

function errorBox(msg) {
  return `<div class="bk-error" role="alert">${esc(msg)}</div>`;
}

async function load() {
  if (!token) {
    root.innerHTML = `<h1>Your booking</h1><p>Please open the link from your booking e-mail. If you can't find it, write to <a href="mailto:hello@thesafeplace.eu">hello@thesafeplace.eu</a>.</p>`;
    return;
  }
  try {
    [{ booking }, config] = await Promise.all([api('/api/manage/get', { method: 'POST', body: { token } }), api('/api/public/config')]);
    render();
  } catch (err) {
    root.innerHTML = `<h1>Your booking</h1>${errorBox(err.status === 404 ? 'This booking link is not valid any more. Please use the most recent link we sent you, or write to hello@thesafeplace.eu.' : err.message)}`;
  }
}

function render(message = '') {
  const b = booking;
  const upcoming = ['pending_payment', 'confirmed'].includes(b.status);
  const pkg = b.package;
  root.innerHTML = `<div class="bk-conf">
    <p class="eyebrow">Your booking</p>
    ${statusPill(b)}
    <h3>${upcoming ? `Hello ${esc(b.firstName)}, here is your booking.` : `Hello ${esc(b.firstName)}.`}</h3>
    ${message ? `<div class="bk-hold">${message}</div>` : ''}
    ${b.status === 'pending_payment' ? '<p>Your time is <strong>reserved</strong>. It becomes a <strong>confirmed appointment</strong> as soon as your payment has arrived.</p>' : ''}
    ${b.status === 'cancelled' ? '<p>This appointment has been cancelled.</p>' : ''}
    ${b.status === 'expired' ? '<p>This reservation expired because we did not receive the payment in time. You are very welcome to <a href="book.html#book">book again</a>.</p>' : ''}
    <div class="box">${bookingDetails(b)}</div>
    ${paymentInstructions(b)}
    ${pkg ? packageBox(pkg) : ''}
    ${upcoming ? `<div class="box"><h4>Need a change?</h4>
      <p>${esc(b.policy.text)}</p>
      <div class="btn-row">
        ${b.canReschedule ? '<button class="btn btn-outline" id="btn-reschedule">Choose another time</button>' : ''}
        ${b.canCancel && (!b.lateCancel || b.lateCancelAllowed) ? '<button class="btn btn-ghost" id="btn-cancel">Cancel appointment</button>' : ''}
      </div>
      ${!b.canReschedule ? `<p class="bk-small">Online changes are possible up to ${b.policy.freeCancelHours} hours before your appointment. For anything else, just write to <a href="mailto:${esc(config.contactEmail)}">${esc(config.contactEmail)}</a>.</p>` : ''}
      <div id="change-area"></div>
      ${calendarButtons(b)}
    </div>` : ''}
    <p class="bk-small">Questions? Write to <a href="mailto:${esc(config.contactEmail)}">${esc(config.contactEmail)}</a> quoting ${esc(b.reference)}. Please keep this link private: anyone with it can manage this booking.</p>
  </div>`;
  wireCopyButtons(root);
  document.getElementById('btn-reschedule')?.addEventListener('click', showReschedule);
  document.getElementById('btn-cancel')?.addEventListener('click', showCancel);
  document.getElementById('btn-package')?.addEventListener('click', showPackageBooking);
}

function packageBox(pkg) {
  return `<div class="box"><h4>Your package</h4>
    <p>${pkg.used} of ${pkg.total} sessions booked · <strong>${pkg.remaining} remaining</strong></p>
    <ul class="steps">${pkg.sessions.map((s) => `<li>${esc(s.label)} · ${esc(s.status)}${s.current ? ' (this booking)' : ''}</li>`).join('')}</ul>
    ${pkg.remaining > 0 && pkg.paid && pkg.status === 'active' ? '<div class="btn-row"><button class="btn btn-primary" id="btn-package">Book your next session</button></div><div id="package-area"></div>' : ''}
    ${pkg.remaining > 0 && !pkg.paid ? '<p class="bk-small">You can book your next sessions here once the package payment has arrived.</p>' : ''}
  </div>`;
}

function slotPicker(area, { title, formatChoice, onConfirm, confirmLabel, purpose }) {
  let slot = null;
  let format = booking.formatKey;
  const formats = config.formats;
  area.innerHTML = `<div style="margin-top:1.4rem">
    <h4>${esc(title)}</h4>
    ${formatChoice ? `<label for="pick-format">Format</label><select id="pick-format">${formats.map((f) => `<option value="${esc(f.key)}"${f.key === format ? ' selected' : ''}>${esc(f.name)}</option>`).join('')}</select>` : ''}
    <div class="pick-cal"></div>
    <div class="pick-error"></div>
    <div class="bk-nav"><button class="btn btn-ghost" data-close>Close</button><button class="btn btn-primary" data-confirm disabled>${esc(confirmLabel)}</button></div>
  </div>`;
  const confirm = area.querySelector('[data-confirm]');
  const cal = createCalendar(area.querySelector('.pick-cal'), {
    load: (month) => api('/api/manage/availability', { method: 'POST', body: { token, month, format, purpose } }),
    onSelect: (s) => { slot = s; confirm.disabled = !s; },
  });
  cal.start();
  area.querySelector('#pick-format')?.addEventListener('change', (e) => { format = e.target.value; slot = null; confirm.disabled = true; cal.reload(); });
  area.querySelector('[data-close]').addEventListener('click', () => (area.innerHTML = ''));
  confirm.addEventListener('click', async () => {
    confirm.disabled = true;
    confirm.textContent = 'One moment…';
    try {
      await onConfirm(slot, format);
    } catch (err) {
      area.querySelector('.pick-error').innerHTML = errorBox(err.message);
      cal.reload();
      confirm.textContent = confirmLabel;
    }
  });
}

function showReschedule() {
  slotPicker(document.getElementById('change-area'), {
    title: 'Choose a new time',
    formatChoice: true,
    confirmLabel: 'Move my appointment',
    onConfirm: async (slot, format) => {
      const res = await api('/api/manage/reschedule', { method: 'POST', body: { token, start: slot.start, format } });
      booking = res.booking;
      render('Your appointment has been moved. We have sent you an updated confirmation.');
    },
  });
}

function showCancel() {
  const area = document.getElementById('change-area');
  const late = booking.lateCancel;
  area.innerHTML = `<div style="margin-top:1.4rem">
    <h4>Cancel this appointment?</h4>
    ${late ? `<p>Your appointment is less than ${booking.policy.freeCancelHours} hours away. ${booking.policy.lateFeePercent ? `According to the booking terms, a cancellation fee of ${booking.policy.lateFeePercent}% may apply.` : ''}</p>
      <label class="bk-check"><input type="checkbox" id="accept-fee"> <span>I understand the late cancellation terms.</span></label>` : `<p>You are cancelling more than ${booking.policy.freeCancelHours} hours in advance, so this is free of charge.${booking.paymentStatus === 'paid' ? ' We will refund your payment.' : ''}</p>`}
    <div class="pick-error"></div>
    <div class="bk-nav"><button class="btn btn-ghost" data-close>Keep my appointment</button><button class="btn btn-primary" data-confirm>Yes, cancel</button></div>
  </div>`;
  area.querySelector('[data-close]').addEventListener('click', () => (area.innerHTML = ''));
  area.querySelector('[data-confirm]').addEventListener('click', async (e) => {
    const acceptFee = late ? area.querySelector('#accept-fee').checked : false;
    if (late && !acceptFee) {
      area.querySelector('.pick-error').innerHTML = errorBox('Please confirm that you understand the late cancellation terms.');
      return;
    }
    e.target.disabled = true;
    try {
      const res = await api('/api/manage/cancel', { method: 'POST', body: { token, acceptFee } });
      booking = res.booking;
      render('Your appointment has been cancelled. We have sent you a confirmation e-mail.');
    } catch (err) {
      area.querySelector('.pick-error').innerHTML = errorBox(err.message);
      e.target.disabled = false;
    }
  });
}

function showPackageBooking() {
  slotPicker(document.getElementById('package-area'), {
    title: 'Choose a time for your next session',
    formatChoice: true,
    purpose: 'package',
    confirmLabel: 'Book this session',
    onConfirm: async (slot, format) => {
      const hold = await api('/api/manage/package-hold', { method: 'POST', body: { token, start: slot.start, format } });
      const res = await api('/api/manage/package-book', { method: 'POST', body: { token, holdToken: hold.holdToken } });
      const fresh = await api('/api/manage/get', { method: 'POST', body: { token } });
      booking = fresh.booking;
      render(`Your next session on <strong>${esc(res.booking.dateLabel)}, ${esc(res.booking.timeLabel)}</strong> is booked and confirmed. We have sent you an e-mail with the details and its own booking link.`);
    },
  });
}

load();
