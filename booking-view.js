// Renders a booking summary (used on the confirmation step and the manage page).
import { esc } from './calendar.js';

export function statusClass(b) {
  if (b.status === 'confirmed' || b.status === 'completed') return 'confirmed';
  if (b.status === 'pending_payment') return 'pending';
  return 'cancelled';
}

export function bookingDetails(b) {
  return `<dl>
    <dt>Name</dt><dd>${esc(b.firstName)} ${esc(b.lastName)}</dd>
    <dt>Booking reference</dt><dd><strong>${esc(b.reference)}</strong></dd>
    <dt>Experience</dt><dd>${esc(b.experience)}</dd>
    <dt>Date</dt><dd>${esc(b.dateLabel)}</dd>
    <dt>Time</dt><dd>${esc(b.timeLabel)} <span class="bk-small">(Zurich time)</span></dd>
    <dt>Duration</dt><dd>${b.duration} minutes</dd>
    <dt>Format</dt><dd>${esc(b.format)}</dd>
    <dt>Total</dt><dd>${esc(b.total)}</dd>
    <dt>Payment</dt><dd>${esc(b.paymentStatusLabel)}${b.paymentMethodLabel && b.paymentMethod !== 'package' ? ` · ${esc(b.paymentMethodLabel)}` : ''}</dd>
  </dl>`;
}

export function paymentInstructions(b) {
  if (b.paymentStatus !== 'pending' || b.status !== 'pending_payment') return '';
  if (b.paymentMethod === 'bank_transfer') {
    if (!b.bank) {
      return `<div class="box"><h4>How to pay</h4><p>We will e-mail you the bank details for your transfer shortly.</p></div>`;
    }
    return `<div class="box"><h4>How to pay by bank transfer</h4>
      <p>The easiest way: open your <a href="${esc(b.links.invoice)}" target="_blank" rel="noopener">QR invoice</a> and scan the QR code with your banking app. Or transfer manually:</p>
      <dl>
        <dt>Amount</dt><dd><strong>${esc(b.total)}</strong></dd>
        <dt>Account holder</dt><dd>${esc(b.bank.holder)}</dd>
        <dt>IBAN</dt><dd>${esc(b.bank.iban)} <button class="copy" data-copy="${esc(b.bank.iban.replace(/\s/g, ''))}">Copy</button></dd>
        ${b.bank.bank ? `<dt>Bank</dt><dd>${esc(b.bank.bank)}</dd>` : ''}
        <dt>Payment reference</dt><dd><strong>${esc(b.bank.reference)}</strong> <button class="copy" data-copy="${esc(b.bank.reference.replace(/\s/g, ''))}">Copy</button></dd>
        ${b.paymentDue ? `<dt>Please pay by</dt><dd>${esc(b.paymentDue)}</dd>` : ''}
      </dl>
      <div class="btn-row"><a class="btn btn-outline" href="${esc(b.links.invoice)}" target="_blank" rel="noopener">Open QR invoice (PDF)</a></div>
    </div>`;
  }
  if (b.paymentMethod === 'twint') {
    return `<div class="box"><h4>How to pay with TWINT</h4>
      ${b.twintLink ? `<p>Please pay ${esc(b.total)}${b.paymentDue ? ` by ${esc(b.paymentDue)}` : ''} using our TWINT payment link, and mention your reference <strong>${esc(b.reference)}</strong> if asked.</p><div class="btn-row"><a class="btn btn-primary" href="${esc(b.twintLink)}" target="_blank" rel="noopener">Pay with TWINT</a></div>` : `<p>${esc(b.twintInstructions)}</p>`}
    </div>`;
  }
  return '';
}

export function calendarButtons(b) {
  if (!['pending_payment', 'confirmed'].includes(b.status)) return '';
  return `<div class="btn-row">
    <a class="btn btn-outline" href="${esc(b.links.googleCal)}" target="_blank" rel="noopener">Add to Google Calendar</a>
    <a class="btn btn-outline" href="${esc(b.links.ics)}">Add to Apple / Outlook calendar</a>
  </div>`;
}

export function statusPill(b) {
  const label = b.status === 'pending_payment' ? 'Reserved · awaiting payment' : b.statusLabel;
  return `<span class="status ${statusClass(b)}">${b.status === 'confirmed' ? '✓ ' : ''}${esc(label)}</span>`;
}

export function wireCopyButtons(root) {
  root.querySelectorAll('[data-copy]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(btn.dataset.copy);
        btn.textContent = 'Copied';
        setTimeout(() => (btn.textContent = 'Copy'), 1500);
      } catch { /* clipboard not available */ }
    })
  );
}
