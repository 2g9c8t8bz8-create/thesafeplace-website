// Branded transactional e-mails. Sent through Resend's HTTP API (free plan: 3,000/month, 100/day).
// Without RESEND_API_KEY the e-mails are logged instead of sent (useful for local testing).
import { escapeHtml, chf, nowIso } from './util.js';
import { formatDate, formatTime } from './time.js';
import { formatIban } from './settings.js';
import { formatReference, referenceFor } from './qrbill.js';

export const devOutbox = []; // only filled when e-mails are not really sent

const C = { cream: '#F8F6F1', blush: '#F4EAE7', brown: '#3A2A22', text: '#6F625B', terracotta: '#B97D6E', line: '#E5D3CE', sage: '#5F7C6B' };

function layout({ preheader, heading, body, settings }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(heading)}</title></head>
<body style="margin:0;padding:0;background:${C.cream};">
<span style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(preheader || '')}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.cream};padding:32px 12px;">
<tr><td align="center">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:580px;">
    <tr><td style="padding:0 8px 20px;font-family:Georgia,'Playfair Display',serif;font-size:24px;color:${C.terracotta};">The Safe Place</td></tr>
    <tr><td style="background:#FFFDFB;border:1px solid ${C.line};border-radius:28px;padding:36px 32px;font-family:'Nunito',-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:16px;line-height:1.65;color:${C.text};">
      <h1 style="margin:0 0 18px;font-family:Georgia,'Playfair Display',serif;font-weight:normal;font-size:28px;line-height:1.25;color:${C.brown};">${escapeHtml(heading)}</h1>
      ${body}
    </td></tr>
    <tr><td style="padding:22px 12px;font-family:Helvetica,Arial,sans-serif;font-size:12px;line-height:1.6;color:#9A8B82;text-align:center;">
      ${escapeHtml(settings.business_name)} · Zürich · <a href="mailto:${escapeHtml(settings.contact_email)}" style="color:#9A8B82;">${escapeHtml(settings.contact_email)}</a><br>
      The Safe Place offers non-clinical conversations. It is not psychotherapy, psychological treatment or a crisis service.<br>
      In an emergency in Switzerland, call 144, or talk to Die Dargebotene Hand on 143.
    </td></tr>
  </table>
</td></tr></table></body></html>`;
}

const p = (t) => `<p style="margin:0 0 16px;">${t}</p>`;
const button = (href, label) =>
  `<p style="margin:24px 0;"><a href="${escapeHtml(href)}" style="display:inline-block;background:${C.terracotta};color:#fff;text-decoration:none;padding:13px 28px;border-radius:999px;font-weight:600;">${escapeHtml(label)}</a></p>`;
const smallLink = (href, label) => `<a href="${escapeHtml(href)}" style="color:${C.terracotta};">${escapeHtml(label)}</a>`;

function summaryTable(rows) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.blush};border-radius:18px;padding:18px 20px;margin:8px 0 22px;font-size:15px;">
${rows.filter(Boolean).map(([k, v]) => `<tr><td style="padding:5px 12px 5px 0;color:#8A766C;vertical-align:top;white-space:nowrap;">${escapeHtml(k)}</td><td style="padding:5px 0;color:${C.brown};">${v}</td></tr>`).join('')}
</table>`;
}

const STATUS_LABEL = {
  pending_payment: 'Reserved, awaiting payment',
  confirmed: 'Confirmed',
  completed: 'Completed',
  cancelled: 'Cancelled',
  expired: 'Expired',
  held: 'Reserved',
  no_show: 'Missed',
};
const PAYMENT_LABEL = { pending: 'Pending', paid: 'Paid', cancelled: 'Cancelled', refunded: 'Refunded', expired: 'Expired' };
const METHOD_LABEL = { bank_transfer: 'Bank transfer (QR bill)', twint: 'TWINT', stripe: 'Card', cash: 'Cash', package: 'Included in your package', other: 'Other' };

export { STATUS_LABEL, PAYMENT_LABEL, METHOD_LABEL };

function bookingRows(ctx, { withStatus = true } = {}) {
  const { booking, type, format, lang } = ctx;
  return [
    ['Experience', escapeHtml(type.name) + (ctx.packageInfo ? ` <span style="color:#8A766C">(${escapeHtml(ctx.packageInfo)})</span>` : '')],
    ['Date', escapeHtml(formatDate(booking.start_at, lang))],
    ['Time', `${escapeHtml(formatTime(booking.start_at, lang))}–${escapeHtml(formatTime(booking.end_at, lang))} (Zurich time)`],
    ['Duration', `${booking.duration_min} minutes`],
    ['Format', escapeHtml(format.name)],
    ['Reference', `<strong>${escapeHtml(booking.reference)}</strong>`],
    ['Total', booking.payment_method === 'package' ? 'Included in your package' : escapeHtml(chf(booking.total_cents))],
    withStatus ? ['Status', escapeHtml(STATUS_LABEL[booking.status] || booking.status)] : null,
  ];
}

function paymentBlock(ctx) {
  const { booking, settings, links, lang } = ctx;
  const due = booking.payment_due_at ? `${formatDate(booking.payment_due_at, lang)}, ${formatTime(booking.payment_due_at, lang)}` : '';
  if (booking.payment_method === 'bank_transfer') {
    const { ref } = referenceFor(settings, booking);
    return `${p(`<strong style="color:${C.brown}">How to pay by bank transfer</strong><br>Please transfer the amount${due ? ` by <strong>${escapeHtml(due)}</strong>` : ''}. The easiest way is to scan the QR code on your ${smallLink(links.invoice, 'QR invoice')} with your banking app.`)}
${summaryTable([
  ['Amount', escapeHtml(chf(booking.total_cents))],
  ['Account holder', escapeHtml(settings.bank_account_holder)],
  ['IBAN', escapeHtml(formatIban(settings.bank_iban))],
  settings.bank_name ? ['Bank', escapeHtml(settings.bank_name)] : null,
  ['Payment reference', `<strong>${escapeHtml(formatReference(ref))}</strong>`],
])}
${p('Please use the payment reference exactly as shown, so we can match your payment. As soon as it arrives, we confirm your appointment by e-mail.')}`;
  }
  if (booking.payment_method === 'twint') {
    const link = booking.twint_link || ctx.type.twint_link;
    return link
      ? `${p(`<strong style="color:${C.brown}">How to pay with TWINT</strong><br>Please pay ${escapeHtml(chf(booking.total_cents))}${due ? ` by <strong>${escapeHtml(due)}</strong>` : ''} using this TWINT payment link. Please mention your reference <strong>${escapeHtml(booking.reference)}</strong> if asked.`)}${button(link, 'Pay with TWINT')}`
      : p(`<strong style="color:${C.brown}">How to pay with TWINT</strong><br>${escapeHtml(settings.twint_instructions)}`);
  }
  if (booking.payment_method === 'stripe' && links.pay) {
    return `${p('You can complete your card payment here:')}${button(links.pay, 'Pay by card')}`;
  }
  return '';
}

function locationBlock(ctx) {
  const { booking, settings } = ctx;
  const text = { in_person: settings.location_in_person, walk_talk: settings.location_walk_talk, online: settings.online_meeting_info }[booking.format_key];
  if (!text) return p('We will share the exact meeting details with you before your appointment.');
  return p(`<strong style="color:${C.brown}">Where we meet</strong><br>${escapeHtml(text).replace(/\n/g, '<br>')}`);
}

const TEMPLATES = {
  booking_received(ctx) {
    const { customer, booking, links } = ctx;
    const isPaid = booking.payment_status === 'paid';
    return {
      subject: `We've received your booking · ${booking.reference}`,
      heading: `Thank you, ${customer.first_name}.`,
      body: `${p('We have received your booking and are really looking forward to meeting you. Here is a summary:')}
${summaryTable(bookingRows(ctx))}
${isPaid ? '' : p(`Your time is <strong>reserved</strong>. It becomes a <strong>confirmed appointment</strong> once your payment has arrived.`)}
${isPaid ? '' : paymentBlock(ctx)}
${button(links.manage, 'View or manage your booking')}
${p('There is nothing you need to prepare. Come as you are.')}`,
    };
  },
  payment_instructions(ctx) {
    const { customer, booking, links } = ctx;
    return {
      subject: `Payment details for your booking · ${booking.reference}`,
      heading: `Hello ${customer.first_name},`,
      body: `${p('Here are the payment details for your reserved time at The Safe Place.')}
${summaryTable(bookingRows(ctx))}
${paymentBlock(ctx)}
${button(links.manage, 'View your booking')}`,
    };
  },
  confirmed(ctx) {
    const { customer, booking, links } = ctx;
    return {
      subject: `Your appointment is confirmed · ${booking.reference}`,
      heading: `You're all set, ${customer.first_name}.`,
      body: `${p(booking.payment_method === 'package' ? 'Your next session is booked and confirmed.' : 'Your payment has arrived and your appointment is now confirmed. Thank you.')}
${summaryTable(bookingRows(ctx))}
${locationBlock(ctx)}
${p(`We've attached a calendar file. You can also ${smallLink(links.googleCal, 'add it to Google Calendar')}.`)}
${button(links.manage, 'Manage your booking')}
${p(`If something changes, you can reschedule or cancel free of charge up to ${ctx.settings.free_cancel_hours} hours before your appointment.`)}`,
    };
  },
  reminder_24h(ctx) {
    const { customer, links } = ctx;
    return {
      subject: 'A gentle reminder: we meet tomorrow',
      heading: `See you soon, ${customer.first_name}.`,
      body: `${p('Just a gentle reminder of your time at The Safe Place.')}
${summaryTable(bookingRows(ctx, { withStatus: false }))}
${locationBlock(ctx)}
${p('There is nothing to prepare. Come as you are.')}
${button(links.manage, 'View your booking')}`,
    };
  },
  reminder_2h(ctx) {
    const { customer, booking, lang, links } = ctx;
    return {
      subject: `Today at ${formatTime(booking.start_at, lang)}: your time at The Safe Place`,
      heading: `Almost time, ${customer.first_name}.`,
      body: `${p(`We meet today at <strong>${escapeHtml(formatTime(booking.start_at, lang))}</strong>.`)}
${locationBlock(ctx)}
${button(links.manage, 'View your booking')}`,
    };
  },
  cancelled(ctx) {
    const { customer, booking, links, extra = {} } = ctx;
    const byUs = booking.cancelled_by === 'admin';
    const expired = booking.status === 'expired';
    let msg;
    if (expired) msg = 'Unfortunately we did not receive your payment in time, so the reserved time has been released. You are very welcome to book again whenever it feels right.';
    else if (byUs) msg = 'We are very sorry, but we have had to cancel your appointment. ' + (booking.payment_status === 'paid' || booking.payment_status === 'refunded' ? 'You will receive a full refund, or you can reschedule free of charge, whichever you prefer. Just reply to this e-mail.' : 'No payment is due.');
    else msg = 'Your appointment has been cancelled as requested.' + (booking.late_cancellation && extra.feeText ? ` ${extra.feeText}` : booking.payment_status === 'paid' || booking.payment_status === 'refunded' ? ' We will refund your payment within a few working days.' : '');
    return {
      subject: `${expired ? 'Your reservation has expired' : 'Your appointment has been cancelled'} · ${booking.reference}`,
      heading: `Hello ${customer.first_name},`,
      body: `${p(escapeHtml(msg))}
${summaryTable(bookingRows(ctx))}
${button(links.book, 'Book another time')}
${p('If you have any questions, simply reply to this e-mail.')}`,
    };
  },
  rescheduled(ctx) {
    const { customer, links, extra = {} } = ctx;
    return {
      subject: `Your appointment has a new time · ${ctx.booking.reference}`,
      heading: `Hello ${customer.first_name},`,
      body: `${p(`Your appointment has been moved${extra.previous ? ` from ${escapeHtml(extra.previous)}` : ''}. Here are the new details:`)}
${summaryTable(bookingRows(ctx))}
${ctx.booking.status === 'confirmed' ? locationBlock(ctx) : paymentBlock(ctx)}
${p(`An updated calendar file is attached. You can also ${smallLink(links.googleCal, 'add it to Google Calendar')}.`)}
${button(links.manage, 'Manage your booking')}`,
    };
  },
  thank_you(ctx) {
    const { customer, links, packageRemaining } = ctx;
    return {
      subject: 'Thank you for your time',
      heading: `Thank you, ${customer.first_name}.`,
      body: `${p('Thank you for the time and trust you shared with us. We hope you left with a little more space, clarity or lightness than you arrived with.')}
${p('Take whatever was helpful with you, and let the rest settle in its own time.')}
${packageRemaining ? p(`You have <strong>${packageRemaining}</strong> session${packageRemaining > 1 ? 's' : ''} left in your package. You can book ${packageRemaining > 1 ? 'them' : 'it'} whenever it suits you: ${smallLink(links.manage, 'book your next session')}.`) : p(`If you ever feel like another moment just for you, ${smallLink(links.book, 'you are always welcome')}. And of course our community gatherings are open to you too.`)}
${p('With warmth,<br>Flóra · The Safe Place')}`,
    };
  },
  feedback_request(ctx) {
    const { customer } = ctx;
    return {
      subject: 'Would you share a few words?',
      heading: `Hello ${customer.first_name},`,
      body: `${p('If you would like to, we would love to hear how your time at The Safe Place felt for you. Even one sentence helps us create an even better space.')}
${p('Simply reply to this e-mail. This is completely optional, and there is no need to share anything personal.')}
${p('With warmth,<br>Flóra · The Safe Place')}`,
    };
  },
  admin_new_booking(ctx) {
    const { booking, customer, links, extra = {} } = ctx;
    return {
      subject: `New booking ${booking.reference}: ${ctx.type.name}`,
      heading: extra.title || 'New booking',
      body: `${summaryTable([
        ['Name', escapeHtml(`${customer.first_name} ${customer.last_name}`)],
        ['Returning', extra.returning ? 'Yes' : 'No, first booking'],
        ...bookingRows(ctx),
        ['Payment', escapeHtml(METHOD_LABEL[booking.payment_method] || booking.payment_method)],
      ])}${button(links.admin, 'Open in admin')}`,
    };
  },
};

function htmlToText(html) {
  return html
    .replace(/<a [^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/gi, '$2 ($1)')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|tr|h1)>/gi, '\n\n')
    .replace(/<\/td>/gi, '  ')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function renderEmail(template, ctx) {
  const t = TEMPLATES[template](ctx);
  const htmlBody = layout({ preheader: t.subject, heading: t.heading, body: t.body, settings: ctx.settings });
  return { subject: t.subject, html: htmlBody, text: htmlToText(`<h1>${t.heading}</h1>${t.body}`) };
}

export async function sendEmail(env, db, { to, template, ctx, attachments = [], bookingId = null }) {
  const { subject, html, text } = renderEmail(template, ctx);
  let status = 'sent';
  let error = null;
  if (env.RESEND_API_KEY) {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          from: env.EMAIL_FROM || 'The Safe Place <bookings@thesafeplace.eu>',
          to: [to],
          reply_to: ctx.settings.contact_email,
          subject,
          html,
          text,
          attachments: attachments.map((a) => ({ filename: a.filename, content: btoa(unescape(encodeURIComponent(a.content))) })),
        }),
      });
      if (!res.ok) {
        status = 'failed';
        error = `${res.status} ${(await res.text()).slice(0, 300)}`;
      }
    } catch (err) {
      status = 'failed';
      error = err.message;
    }
  } else {
    status = 'not_configured';
    devOutbox.push({ to, template, subject, text, html, attachments: attachments.map((a) => a.filename), at: nowIso() });
    if (devOutbox.length > 200) devOutbox.shift();
    console.log(`[email not sent: RESEND_API_KEY missing] ${template} → ${to}: ${subject}`);
  }
  await db.prepare('INSERT INTO email_log (booking_id, template, status, error, created_at) VALUES (?, ?, ?, ?, ?)').bind(bookingId, template, status, error, nowIso()).run();
  if (status === 'failed') console.error(`E-mail ${template} failed: ${error}`);
  return status;
}
