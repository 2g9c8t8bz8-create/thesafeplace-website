// HTTP API for The Safe Place booking system. Runtime-agnostic: works on Cloudflare Workers (D1)
// and on Node.js (node:sqlite adapter), as both provide the same `db` interface and Fetch API.
import {
  HttpError, json, html, text, readJson, str, int, bool, email as emailField, isoDateTime, nowIso, parseJson, escapeHtml, chf, toCsv,
  PHONE_RE, LANGS, sha256Hex, randomToken,
} from './lib/util.js';
import { loadSettings, validateSettingsPatch, saveSettings, formatIban } from './lib/settings.js';
import {
  INTENTIONS, getType, getFormat, paymentMethods, createHold, releaseHold, completeBooking, bookingFromManageToken, buildContext, notify,
  confirmPayment, recordRefund, cancelBooking, rescheduleBooking, adminCreateBooking, packageInfo, hoursUntil, manageToken, runScheduled,
  anonymizeCustomer, audit, releaseExpired, isReturningCustomer,
} from './lib/booking.js';
import { computeSlots } from './lib/availability.js';
import { zurichParts, zurichToUtc, addDays, todayInZurich, formatDate, formatTime, TZ } from './lib/time.js';
import { hashPassword, verifyPassword, validatePassword, createSession, destroySession, requireAdmin, sessionCookie, clearCookie, rateLimit, clientIp } from './lib/auth.js';
import { paymentSlipHtml, QR_SLIP_CSS, bankDetailsComplete, referenceFor, formatReference } from './lib/qrbill.js';
import { STATUS_LABEL, PAYMENT_LABEL, METHOD_LABEL, devOutbox } from './lib/email.js';
import { googleStatus } from './lib/gcal.js';

const routes = [];
const route = (method, pattern, handler) => routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), handler });

// ---------------------------------------------------------------------------
// Public: configuration for the booking page

route('GET', '/api/public/config', async ({ db, env, settings }) => {
  const [{ results: types }, { results: formats }] = await Promise.all([
    db.prepare('SELECT slug, name, short_description, description, duration_min, sessions_count, price_cents, once_per_customer, formats, badge FROM appointment_types WHERE active = 1 ORDER BY sort_order, id').all(),
    db.prepare('SELECT key, name, description FROM formats WHERE enabled = 1 ORDER BY sort_order').all(),
  ]);
  const enabled = new Set(formats.map((f) => f.key));
  return json({
    timezone: TZ,
    types: types.map((t) => ({ ...t, formats: parseJson(t.formats, []).filter((f) => enabled.has(f)) })).filter((t) => t.formats.length),
    formats,
    intentions: Object.entries(INTENTIONS).map(([key, label]) => ({ key, label })),
    paymentMethods: paymentMethods(env, settings),
    bankConfigured: bankDetailsComplete(settings),
    twintInstructions: settings.twint_instructions,
    holdMinutes: settings.hold_minutes,
    maxAdvanceDays: settings.max_advance_days,
    policy: { freeCancelHours: settings.free_cancel_hours, lateFeePercent: settings.late_cancel_fee_percent, text: settings.cancellation_policy_text },
    contactEmail: settings.contact_email,
  });
});

function monthRange(month) {
  if (!/^\d{4}-\d{2}$/.test(month || '')) throw new HttpError(400, 'Invalid month', 'validation');
  const from = `${month}-01`;
  const [y, m] = month.split('-').map(Number);
  const to = addDays(`${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01`, -1);
  const today = todayInZurich();
  return { from: from < today ? today : from, to };
}

route('GET', '/api/public/availability', async ({ db, env, settings, url }) => {
  const type = await getType(db, str(url.searchParams.get('type'), { field: 'experience', required: true, max: 60 }));
  const format = await getFormat(db, str(url.searchParams.get('format'), { field: 'format', required: true, max: 30 }));
  const { from, to } = monthRange(url.searchParams.get('month'));
  await releaseExpired(db, env, settings);
  const dates = await computeSlots(db, env, settings, { type, formatKey: format.key, fromDate: from, toDate: to });
  return json({ dates, lastDate: addDays(todayInZurich(), settings.max_advance_days) }, 200, { 'cache-control': 'no-store' });
});

route('POST', '/api/public/holds', async ({ db, env, settings, request }) => {
  await rateLimit(db, `hold:${clientIp(request)}`, 30, 600);
  const body = await readJson(request);
  const result = await createHold(db, env, settings, {
    typeSlug: str(body.type, { field: 'experience', required: true, max: 60 }),
    formatKey: str(body.format, { field: 'format', required: true, max: 30 }),
    start: isoDateTime(body.start, 'time'),
  });
  return json(result, 201);
});

route('POST', '/api/public/holds/release', async ({ db, request }) => {
  const body = await readJson(request);
  await releaseHold(db, body.holdToken);
  return json({ ok: true });
});

function customerInput(body) {
  return {
    firstName: str(body.firstName, { field: 'your first name', required: true, max: 80 }),
    lastName: str(body.lastName, { field: 'your last name', required: true, max: 80 }),
    email: emailField(body.email),
    phone: str(body.phone, { field: 'phone number', max: 25, pattern: PHONE_RE }),
    language: LANGS.includes(body.language) ? body.language : 'en',
  };
}

route('POST', '/api/public/bookings', async ({ db, env, settings, request }) => {
  await rateLimit(db, `book:${clientIp(request)}`, 10, 600);
  const body = await readJson(request);
  if (body.website) throw new HttpError(400, 'Invalid request', 'spam'); // honeypot
  if (body.acceptTerms !== true) throw new HttpError(400, 'Please accept the booking and cancellation terms.', 'terms');
  if (body.ackNonclinical !== true) throw new HttpError(400, 'Please confirm that you understand the non-clinical nature of the experience.', 'nonclinical');
  const intentions = Array.isArray(body.intentions) ? [...new Set(body.intentions.filter((k) => k in INTENTIONS))] : [];
  const { booking, token, payUrl } = await completeBooking(db, env, settings, {
    holdToken: str(body.holdToken, { field: 'reservation', required: true, max: 100 }),
    ...customerInput(body),
    intentions,
    paymentMethod: str(body.paymentMethod, { field: 'payment method', required: true, max: 20 }),
  });
  return json({ token, payUrl, booking: await publicBooking(db, env, settings, booking) }, 201);
});

async function publicBooking(db, env, settings, booking) {
  const ctx = await buildContext(db, env, settings, booking.id);
  const b = ctx.booking;
  const pkg = b.package_id ? await packageInfo(db, b.package_id) : null;
  const policy = parseJson(b.policy_snapshot, {});
  const hours = hoursUntil(b.start_at);
  const upcoming = ['pending_payment', 'confirmed'].includes(b.status) && hours > 0;
  const ref = b.payment_method === 'bank_transfer' && b.payment_status === 'pending' && b.payment_reference ? referenceFor(settings, b).ref : null;
  return {
    reference: b.reference,
    firstName: ctx.customer.first_name,
    lastName: ctx.customer.last_name,
    experience: ctx.type.name,
    format: ctx.format.name,
    formatKey: b.format_key,
    typeSlug: ctx.type.slug,
    start: b.start_at,
    end: b.end_at,
    dateLabel: formatDate(b.start_at, b.language),
    timeLabel: `${formatTime(b.start_at, b.language)}–${formatTime(b.end_at, b.language)}`,
    duration: b.duration_min,
    totalCents: b.total_cents,
    total: b.payment_method === 'package' ? 'Included in your package' : chf(b.total_cents),
    status: b.status,
    statusLabel: STATUS_LABEL[b.status],
    paymentStatus: b.payment_status,
    paymentStatusLabel: PAYMENT_LABEL[b.payment_status],
    paymentMethod: b.payment_method,
    paymentMethodLabel: METHOD_LABEL[b.payment_method],
    paymentDue: b.payment_due_at && b.payment_status === 'pending' ? `${formatDate(b.payment_due_at, b.language)}, ${formatTime(b.payment_due_at, b.language)}` : null,
    bank: ref && bankDetailsComplete(settings) ? { holder: settings.bank_account_holder, iban: formatIban(settings.bank_iban), bank: settings.bank_name, reference: formatReference(ref) } : null,
    twintLink: b.payment_method === 'twint' && b.payment_status === 'pending' ? b.twint_link || ctx.type.twint_link || null : null,
    twintInstructions: b.payment_method === 'twint' ? settings.twint_instructions : null,
    links: { invoice: ctx.links.invoice, googleCal: ctx.links.googleCal, ics: ctx.links.invoice.replace('/api/invoice/', '/api/ics/'), manage: ctx.links.manage },
    canCancel: upcoming,
    canReschedule: upcoming && hours >= (policy.free_cancel_hours ?? settings.free_cancel_hours),
    lateCancel: upcoming && hours < (policy.free_cancel_hours ?? settings.free_cancel_hours),
    lateCancelAllowed: settings.allow_online_late_cancel,
    policy: { freeCancelHours: policy.free_cancel_hours ?? settings.free_cancel_hours, lateFeePercent: policy.late_cancel_fee_percent ?? settings.late_cancel_fee_percent, text: policy.text || settings.cancellation_policy_text },
    package: pkg ? { total: pkg.sessions_total, used: pkg.used, remaining: pkg.remaining, paid: pkg.paid, status: pkg.status,
      sessions: await Promise.all(pkg.sessions.map(async (s) => ({ start: s.start_at, label: `${formatDate(s.start_at, b.language)}, ${formatTime(s.start_at, b.language)}`, status: STATUS_LABEL[s.status], current: s.id === b.id }))) } : null,
  };
}

// ---------------------------------------------------------------------------
// Public: managing an existing booking with the secure link (no account needed)

async function manageBooking(db, env, request) {
  await rateLimit(db, `manage:${clientIp(request)}`, 60, 600);
  const body = await readJson(request);
  const booking = await bookingFromManageToken(db, env, body.token);
  return { body, booking };
}

route('POST', '/api/manage/get', async ({ db, env, settings, request }) => {
  const { booking } = await manageBooking(db, env, request);
  return json({ booking: await publicBooking(db, env, settings, booking) });
});

route('POST', '/api/manage/cancel', async ({ db, env, settings, request }) => {
  const { booking, body } = await manageBooking(db, env, request);
  if (hoursUntil(booking.start_at) < (parseJson(booking.policy_snapshot, {}).free_cancel_hours ?? settings.free_cancel_hours) && body.acceptFee !== true) {
    throw new HttpError(409, 'Please confirm that you accept the late cancellation terms.', 'confirm_late');
  }
  await cancelBooking(db, env, settings, booking.id, { by: 'customer', reason: 'Cancelled by customer via link' });
  const fresh = await db.prepare('SELECT * FROM bookings WHERE id = ?').bind(booking.id).first();
  return json({ booking: await publicBooking(db, env, settings, fresh) });
});

route('POST', '/api/manage/availability', async ({ db, env, settings, request }) => {
  const { booking, body } = await manageBooking(db, env, request);
  const type = await getType(db, booking.appointment_type_id, { activeOnly: false });
  const formatKey = body.format ? (await getFormat(db, String(body.format))).key : booking.format_key;
  const { from, to } = monthRange(body.month);
  await releaseExpired(db, env, settings);
  const excludeBookingId = body.purpose === 'package' ? null : booking.id;
  const dates = await computeSlots(db, env, settings, { type, formatKey, fromDate: from, toDate: to, excludeBookingId });
  return json({ dates, lastDate: addDays(todayInZurich(), settings.max_advance_days) });
});

route('POST', '/api/manage/reschedule', async ({ db, env, settings, request }) => {
  const { booking, body } = await manageBooking(db, env, request);
  const updated = await rescheduleBooking(db, env, settings, booking.id, { start: isoDateTime(body.start, 'time'), formatKey: body.format || null, by: 'customer' });
  return json({ booking: await publicBooking(db, env, settings, updated) });
});

route('POST', '/api/manage/package-hold', async ({ db, env, settings, request }) => {
  const { booking, body } = await manageBooking(db, env, request);
  if (!booking.package_id) throw new HttpError(400, 'This booking is not part of a package.', 'no_package');
  const pkg = await packageInfo(db, booking.package_id);
  if (!pkg.paid) throw new HttpError(409, 'You can book your next sessions once the package payment has arrived.', 'package_unpaid');
  if (pkg.remaining < 1) throw new HttpError(409, 'There are no sessions left in this package.', 'package_empty');
  const result = await createHold(db, env, settings, { formatKey: str(body.format, { field: 'format', required: true, max: 30 }), start: isoDateTime(body.start, 'time'), packageBooking: booking });
  return json(result, 201);
});

route('POST', '/api/manage/package-book', async ({ db, env, settings, request }) => {
  const { booking, body } = await manageBooking(db, env, request);
  const hold = await db.prepare("SELECT package_id FROM bookings WHERE hold_token_hash = ? AND status = 'held'").bind(await sha256Hex(String(body.holdToken || ''))).first();
  if (!hold || hold.package_id !== booking.package_id) throw new HttpError(410, 'Your reservation has expired. Please choose your time again.', 'hold_expired');
  const result = await completeBooking(db, env, settings, { holdToken: body.holdToken, language: booking.language });
  return json({ token: result.token, booking: await publicBooking(db, env, settings, result.booking) }, 201);
});

route('GET', '/api/invoice/:token', async ({ db, env, settings, params }) => {
  const booking = await bookingFromManageToken(db, env, decodeURIComponent(params.token));
  const ctx = await buildContext(db, env, settings, booking.id);
  return html(invoiceHtml(ctx), 200, { 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; script-src 'unsafe-inline'" });
});

route('GET', '/api/ics/:token', async ({ db, env, settings, params }) => {
  const booking = await bookingFromManageToken(db, env, decodeURIComponent(params.token));
  const ctx = await buildContext(db, env, settings, booking.id);
  return text(ctx.ics(), 'text/calendar; charset=utf-8', `the-safe-place-${booking.reference}.ics`);
});

route('POST', '/api/webhooks/stripe', async ({ db, env, settings, request }) => {
  const { handleStripeWebhook } = await import('./lib/payments/stripe.js');
  return json(await handleStripeWebhook(db, env, settings, request));
});

route('GET', '/api/dev/outbox', async ({ env }) => {
  if (env.DEV_OUTBOX !== '1') throw new HttpError(404, 'Not found', 'not_found');
  return json(devOutbox.map(({ html: _h, ...rest }) => rest));
});

route('GET', '/api/dev/outbox/:n', async ({ env, params }) => {
  if (env.DEV_OUTBOX !== '1') throw new HttpError(404, 'Not found', 'not_found');
  const m = devOutbox[Number(params.n)];
  if (!m) throw new HttpError(404, 'Not found', 'not_found');
  return html(m.html);
});

function invoiceHtml(ctx) {
  const { booking: b, customer, type, format, settings } = ctx;
  const complete = bankDetailsComplete(settings);
  const paid = b.payment_status === 'paid';
  const message = `${b.reference} ${type.name}`.slice(0, 140);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Invoice ${escapeHtml(b.reference)} · The Safe Place</title>
<link href="https://fonts.googleapis.com/css2?family=Nunito:wght@400;600&family=Playfair+Display:wght@500&display=swap" rel="stylesheet">
<style>
@page{size:A4;margin:0}
body{margin:0;background:#EFEAE4;font-family:Nunito,Helvetica,Arial,sans-serif;color:#3A2A22}
.sheet{width:210mm;min-height:297mm;margin:16px auto;background:#fff;position:relative;box-shadow:0 10px 40px rgba(58,42,34,.12)}
.top{padding:18mm 18mm 0}
.brand{font-family:'Playfair Display',Georgia,serif;color:#B97D6E;font-size:22pt}
.muted{color:#6F625B;font-size:10pt;line-height:1.5}
h1{font-family:'Playfair Display',Georgia,serif;font-weight:500;font-size:20pt;margin:14mm 0 4mm}
table.items{width:100%;border-collapse:collapse;margin-top:8mm;font-size:10.5pt}
table.items th{text-align:left;border-bottom:1px solid #E5D3CE;padding:6px 0;color:#6F625B;font-weight:600}
table.items td{padding:8px 0;border-bottom:1px solid #F1E6E2;vertical-align:top}
table.items .r{text-align:right}
.total td{font-weight:600;border-bottom:0}
.paid{display:inline-block;margin-top:8mm;padding:6px 14px;border-radius:999px;background:#E6EEE9;color:#4E6B5B;font-weight:600}
.note{margin-top:8mm;font-size:9.5pt;color:#6F625B;line-height:1.5}
.slip{position:absolute;bottom:0;left:0}
.actions{max-width:210mm;margin:16px auto 0;display:flex;gap:10px;justify-content:flex-end}
.actions button{font:inherit;border:0;border-radius:999px;padding:10px 20px;background:#B97D6E;color:#fff;cursor:pointer}
@media print{body{background:#fff}.sheet{margin:0;box-shadow:none}.actions{display:none}}
@media (max-width:820px){.sheet{transform-origin:top left;transform:scale(calc(100vw / 210mm));margin:0}.actions{padding:0 12px}}
${QR_SLIP_CSS}
</style></head><body>
<div class="actions"><button onclick="window.print()">Download / print PDF</button></div>
<div class="sheet">
 <div class="top">
  <div class="brand">The Safe Place</div>
  <div class="muted">${escapeHtml(settings.bank_account_holder || settings.business_name)}<br>${escapeHtml([settings.creditor_street, settings.creditor_building].filter(Boolean).join(' '))}${settings.creditor_street ? '<br>' : ''}${escapeHtml(`${settings.creditor_postcode} ${settings.creditor_town}`.trim())}<br>${escapeHtml(settings.contact_email)}</div>
  <h1>Invoice ${escapeHtml(b.reference)}</h1>
  <div class="muted">For: ${escapeHtml(`${customer.first_name} ${customer.last_name}`)}<br>Date: ${escapeHtml(formatDate(b.created_at))}${b.payment_due_at && !paid ? `<br>Payable by: ${escapeHtml(formatDate(b.payment_due_at))}, ${escapeHtml(formatTime(b.payment_due_at))}` : ''}</div>
  <table class="items"><thead><tr><th>Description</th><th class="r">Amount</th></tr></thead><tbody>
   <tr><td>${escapeHtml(type.name)} (${b.duration_min} min${type.sessions_count > 1 ? `, ${type.sessions_count} sessions` : ''})<br><span class="muted">${escapeHtml(format.name)} · ${escapeHtml(formatDate(b.start_at))}, ${escapeHtml(formatTime(b.start_at))}</span></td><td class="r">${escapeHtml(chf(b.price_cents))}</td></tr>
   ${b.discount_cents ? `<tr><td>Discount</td><td class="r">– ${escapeHtml(chf(b.discount_cents))}</td></tr>` : ''}
   <tr class="total"><td>Total</td><td class="r">${escapeHtml(chf(b.total_cents))}</td></tr>
  </tbody></table>
  ${paid ? '<div class="paid">Paid, thank you</div>' : ''}
  <p class="note">Non-clinical personal conversation. Not psychotherapy, psychological treatment or a crisis service.${paid || !complete ? '' : ' Please pay using the QR code below with your banking app, or by bank transfer quoting the reference.'}</p>
  ${!complete && !paid ? '<p class="note"><strong>Payment details will follow by e-mail.</strong></p>' : ''}
 </div>
 ${complete && !paid && b.total_cents > 0 && b.payment_reference ? `<div class="slip">${paymentSlipHtml(settings, b, message)}</div>` : ''}
</div></body></html>`;
}

// ---------------------------------------------------------------------------
// Admin: authentication

function isSecure(url) {
  return url.protocol === 'https:';
}

route('GET', '/api/admin/setup-status', async ({ db }) => {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM admin_users').first();
  return json({ needsSetup: row.n === 0 });
});

route('POST', '/api/admin/setup', async ({ db, env, request, url }) => {
  await rateLimit(db, `setup:${clientIp(request)}`, 5, 900);
  const body = await readJson(request);
  const row = await db.prepare('SELECT COUNT(*) AS n FROM admin_users').first();
  if (row.n > 0) throw new HttpError(409, 'An admin account already exists.', 'exists');
  if (!env.ADMIN_SETUP_TOKEN || body.setupToken !== env.ADMIN_SETUP_TOKEN) throw new HttpError(403, 'The setup code is not correct.', 'bad_setup_token');
  validatePassword(body.password);
  const res = await db.prepare("INSERT INTO admin_users (email, name, password_hash, role, host_id, created_at) VALUES (?, ?, ?, 'owner', 1, ?)")
    .bind(emailField(body.email), str(body.name, { field: 'name', required: true, max: 80 }), await hashPassword(body.password), nowIso()).run();
  const token = await createSession(db, res.meta.last_row_id);
  return json({ ok: true }, 201, { 'set-cookie': sessionCookie(token, isSecure(url)) });
});

route('POST', '/api/admin/login', async ({ db, request, url }) => {
  await rateLimit(db, `login:${clientIp(request)}`, 10, 900);
  const body = await readJson(request);
  const addr = emailField(body.email);
  const user = await db.prepare('SELECT * FROM admin_users WHERE email = ? AND active = 1').bind(addr).first();
  const fail = () => new HttpError(401, 'The e-mail or password is not correct.', 'bad_login');
  if (!user) {
    await hashPassword('timing-equaliser');
    throw fail();
  }
  if (user.locked_until && user.locked_until > nowIso()) throw new HttpError(429, 'Too many failed attempts. Please try again in 15 minutes.', 'locked');
  if (!(await verifyPassword(String(body.password || ''), user.password_hash))) {
    const attempts = user.failed_attempts + 1;
    await db.prepare('UPDATE admin_users SET failed_attempts = ?, locked_until = ? WHERE id = ?')
      .bind(attempts >= 5 ? 0 : attempts, attempts >= 5 ? new Date(Date.now() + 15 * 60000).toISOString() : null, user.id).run();
    throw fail();
  }
  await db.prepare('UPDATE admin_users SET failed_attempts = 0, locked_until = NULL, last_login_at = ? WHERE id = ?').bind(nowIso(), user.id).run();
  const token = await createSession(db, user.id);
  return json({ ok: true }, 200, { 'set-cookie': sessionCookie(token, isSecure(url)) });
});

route('POST', '/api/admin/logout', async ({ db, request, url }) => {
  await destroySession(db, request);
  return json({ ok: true }, 200, { 'set-cookie': clearCookie(isSecure(url)) });
});

route('GET', '/api/admin/me', async ({ db, request }) => json({ user: await requireAdmin(db, request) }));

route('POST', '/api/admin/password', async ({ db, request }) => {
  const user = await requireAdmin(db, request);
  const body = await readJson(request);
  const row = await db.prepare('SELECT password_hash FROM admin_users WHERE id = ?').bind(user.id).first();
  if (!(await verifyPassword(String(body.currentPassword || ''), row.password_hash))) throw new HttpError(400, 'Your current password is not correct.', 'bad_password');
  validatePassword(body.newPassword);
  await db.batch([
    db.prepare('UPDATE admin_users SET password_hash = ? WHERE id = ?').bind(await hashPassword(body.newPassword), user.id),
    db.prepare('DELETE FROM admin_sessions WHERE user_id = ?').bind(user.id),
  ]);
  return json({ ok: true });
});

route('GET', '/api/admin/users', async ({ db, request }) => {
  await requireAdmin(db, request, { ownerOnly: true });
  const { results } = await db.prepare('SELECT id, email, name, role, host_id, active, last_login_at, created_at FROM admin_users ORDER BY id').all();
  const { results: hosts } = await db.prepare('SELECT * FROM hosts ORDER BY id').all();
  return json({ users: results, hosts });
});

route('POST', '/api/admin/users', async ({ db, request }) => {
  const owner = await requireAdmin(db, request, { ownerOnly: true });
  const body = await readJson(request);
  validatePassword(body.password);
  const role = body.role === 'owner' ? 'owner' : 'host';
  const name = str(body.name, { field: 'name', required: true, max: 80 });
  let hostId = 1;
  if (role === 'host' && body.newHost) {
    const r = await db.prepare('INSERT INTO hosts (name, created_at) VALUES (?, ?)').bind(name, nowIso()).run();
    hostId = r.meta.last_row_id;
  }
  try {
    await db.prepare('INSERT INTO admin_users (email, name, password_hash, role, host_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(emailField(body.email), name, await hashPassword(body.password), role, hostId, nowIso()).run();
  } catch {
    throw new HttpError(409, 'An account with this e-mail already exists.', 'exists');
  }
  await audit(db, owner.id, 'user_created', null, body.email);
  return json({ ok: true }, 201);
});

route('PATCH', '/api/admin/users/:id', async ({ db, request, params }) => {
  const owner = await requireAdmin(db, request, { ownerOnly: true });
  const body = await readJson(request);
  const id = int(params.id, { field: 'user' });
  if (id === owner.id && body.active === false) throw new HttpError(400, "You can't deactivate your own account.", 'self');
  await db.batch([
    db.prepare('UPDATE admin_users SET active = ? WHERE id = ?').bind(body.active ? 1 : 0, id),
    db.prepare('DELETE FROM admin_sessions WHERE user_id = ? AND ? = 0').bind(id, body.active ? 1 : 0),
  ]);
  return json({ ok: true });
});

// ---------------------------------------------------------------------------
// Admin: dashboard

function hostScope(user, alias = 'b') {
  return user.role === 'host' ? { sql: ` AND ${alias}.host_id = ${Number(user.host_id) || 0}`, } : { sql: '' };
}

route('GET', '/api/admin/overview', async ({ db, env, settings, request }) => {
  const user = await requireAdmin(db, request);
  await releaseExpired(db, env, settings);
  const scope = hostScope(user).sql;
  const today = todayInZurich();
  const dayStart = zurichToUtc(today, '00:00').toISOString();
  const dayEnd = zurichToUtc(addDays(today, 1), '00:00').toISOString();
  const monthStartDate = today.slice(0, 8) + '01';
  const monthStart = zurichToUtc(monthStartDate, '00:00').toISOString();
  const now = nowIso();
  const listSql = `SELECT b.id, b.reference, b.start_at, b.end_at, b.status, b.payment_status, b.total_cents, b.format_key, c.first_name, c.last_name, t.name AS type_name
                   FROM bookings b JOIN customers c ON c.id = b.customer_id JOIN appointment_types t ON t.id = b.appointment_type_id`;
  const [todayRes, upcomingRes, pendingRes, counts, newRet, popular] = await Promise.all([
    db.prepare(`${listSql} WHERE b.start_at >= ? AND b.start_at < ? AND b.status IN ('pending_payment','confirmed','completed','no_show')${scope} ORDER BY b.start_at`).bind(dayStart, dayEnd).all(),
    db.prepare(`${listSql} WHERE b.start_at >= ? AND b.status IN ('pending_payment','confirmed')${scope} ORDER BY b.start_at LIMIT 12`).bind(now).all(),
    db.prepare(`${listSql} WHERE b.status = 'pending_payment' AND b.payment_status = 'pending'${scope} ORDER BY b.payment_due_at LIMIT 20`).all(),
    db.prepare(`SELECT
        SUM(CASE WHEN status IN ('pending_payment','confirmed') AND start_at >= ? THEN 1 ELSE 0 END) AS upcoming,
        SUM(CASE WHEN status = 'pending_payment' AND payment_status = 'pending' THEN 1 ELSE 0 END) AS pending_payments,
        SUM(CASE WHEN status = 'pending_payment' AND payment_status = 'pending' THEN total_cents ELSE 0 END) AS pending_amount,
        SUM(CASE WHEN status = 'confirmed' AND start_at >= ? THEN 1 ELSE 0 END) AS confirmed_upcoming,
        SUM(CASE WHEN status IN ('cancelled','expired') AND cancelled_at >= ? THEN 1 ELSE 0 END) AS cancelled_month,
        SUM(CASE WHEN status = 'cancelled' AND payment_status = 'paid' THEN 1 ELSE 0 END) AS refunds_due
        FROM bookings b WHERE 1=1${scope}`).bind(now, now, monthStart).first(),
    db.prepare(`SELECT
        COUNT(DISTINCT CASE WHEN first_at >= ? THEN customer_id END) AS new_customers,
        COUNT(DISTINCT CASE WHEN first_at < ? THEN customer_id END) AS returning_customers
        FROM (SELECT b.customer_id, (SELECT MIN(created_at) FROM bookings x WHERE x.customer_id = b.customer_id AND x.status NOT IN ('held')) AS first_at
              FROM bookings b WHERE b.created_at >= ? AND b.status IN ('pending_payment','confirmed','completed','no_show')${scope})`).bind(monthStart, monthStart, monthStart).first(),
    db.prepare(`SELECT t.name, COUNT(*) AS n FROM bookings b JOIN appointment_types t ON t.id = b.appointment_type_id
                WHERE b.created_at >= ? AND b.status IN ('pending_payment','confirmed','completed','no_show') AND b.payment_method <> 'package'${scope}
                GROUP BY t.id ORDER BY n DESC`).bind(new Date(Date.now() - 180 * 86400000).toISOString()).all(),
  ]);
  return json({
    today: todayRes.results,
    upcoming: upcomingRes.results,
    pending: pendingRes.results,
    counts: { ...counts, ...newRet },
    revenue: await revenueByMonth(db, 6, scope),
    popular: popular.results,
    setup: setupChecklist(env, settings),
  });
});

function setupChecklist(env, settings) {
  return [
    { key: 'bank', ok: bankDetailsComplete(settings), label: 'Bank details for QR invoices (Settings → Bank transfer)' },
    { key: 'email', ok: Boolean(env.RESEND_API_KEY), label: 'E-mail sending (RESEND_API_KEY secret)' },
    { key: 'locations', ok: Boolean(settings.location_in_person && settings.location_walk_talk), label: 'Meeting addresses for confirmations (Settings → E-mails)' },
    { key: 'gcal', ok: Boolean(settings.gcal_enabled && env.GOOGLE_SERVICE_ACCOUNT_JSON), label: 'Google Calendar sync (optional)' },
    { key: 'twint', ok: Boolean(settings.twint_enabled), label: 'TWINT payment links (optional)' },
  ];
}

async function revenueByMonth(db, months, scope = '') {
  const today = todayInZurich();
  let [y, m] = today.split('-').map(Number);
  const out = [];
  for (let i = 0; i < months; i++) {
    const start = zurichToUtc(`${y}-${String(m).padStart(2, '0')}-01`, '00:00').toISOString();
    const ny = m === 12 ? y + 1 : y;
    const nm = m === 12 ? 1 : m + 1;
    const end = zurichToUtc(`${ny}-${String(nm).padStart(2, '0')}-01`, '00:00').toISOString();
    const r = await db.prepare(`SELECT
        COALESCE(SUM(CASE WHEN p.kind = 'payment' THEN p.amount_cents END), 0) AS gross,
        COALESCE(SUM(CASE WHEN p.kind = 'payment' THEN p.fee_cents END), 0) AS fees,
        COALESCE(SUM(CASE WHEN p.kind = 'refund' THEN p.amount_cents END), 0) AS refunds,
        COALESCE(SUM(CASE WHEN p.kind = 'payment' THEN b.discount_cents END), 0) AS discounts,
        COUNT(CASE WHEN p.kind = 'payment' THEN 1 END) AS payments
        FROM payments p JOIN bookings b ON b.id = p.booking_id WHERE p.paid_at >= ? AND p.paid_at < ?${scope}`).bind(start, end).first();
    out.push({ month: `${y}-${String(m).padStart(2, '0')}`, ...r, net: r.gross - r.fees - r.refunds });
    m -= 1;
    if (m === 0) { m = 12; y -= 1; }
  }
  return out.reverse();
}

// ---------------------------------------------------------------------------
// Admin: bookings

route('GET', '/api/admin/bookings', async ({ db, env, settings, request, url }) => {
  const user = await requireAdmin(db, request);
  await releaseExpired(db, env, settings);
  const q = url.searchParams;
  const where = ["b.status <> 'held'"];
  const args = [];
  if (q.get('from')) { where.push('b.start_at >= ?'); args.push(zurichToUtc(q.get('from'), '00:00').toISOString()); }
  if (q.get('to')) { where.push('b.start_at < ?'); args.push(zurichToUtc(addDays(q.get('to'), 1), '00:00').toISOString()); }
  if (q.get('status')) { where.push('b.status = ?'); args.push(q.get('status')); }
  if (q.get('payment')) { where.push('b.payment_status = ?'); args.push(q.get('payment')); }
  if (q.get('customer')) { where.push('b.customer_id = ?'); args.push(Number(q.get('customer'))); }
  if (q.get('q')) {
    where.push("(b.reference LIKE ? OR c.email LIKE ? OR (c.first_name || ' ' || c.last_name) LIKE ?)");
    const like = `%${q.get('q').slice(0, 60)}%`;
    args.push(like, like, like);
  }
  const order = q.get('order') === 'desc' ? 'DESC' : 'ASC';
  const { results } = await db.prepare(`SELECT b.id, b.reference, b.start_at, b.end_at, b.duration_min, b.status, b.payment_status, b.payment_method, b.total_cents, b.format_key, b.source, b.package_id,
      b.payment_due_at, c.id AS customer_id, c.first_name, c.last_name, c.email, t.name AS type_name, f.name AS format_name
      FROM bookings b JOIN customers c ON c.id = b.customer_id JOIN appointment_types t ON t.id = b.appointment_type_id JOIN formats f ON f.key = b.format_key
      WHERE ${where.join(' AND ')}${hostScope(user).sql} ORDER BY b.start_at ${order} LIMIT 500`).bind(...args).all();
  return json({ bookings: results });
});

async function scopedBooking(db, user, id) {
  const b = await db.prepare('SELECT * FROM bookings WHERE id = ?').bind(id).first();
  if (!b || b.status === 'held' || (user.role === 'host' && b.host_id !== user.host_id)) throw new HttpError(404, 'Booking not found', 'not_found');
  return b;
}

route('GET', '/api/admin/bookings/:id', async ({ db, env, settings, request, params }) => {
  const user = await requireAdmin(db, request);
  const b = await scopedBooking(db, user, int(params.id, { field: 'booking' }));
  const ctx = await buildContext(db, env, settings, b.id);
  const [payments, emails, auditRows] = await Promise.all([
    db.prepare('SELECT * FROM payments WHERE booking_id = ? ORDER BY id').bind(b.id).all(),
    db.prepare('SELECT template, status, error, created_at FROM email_log WHERE booking_id = ? ORDER BY id DESC LIMIT 50').bind(b.id).all(),
    db.prepare('SELECT a.action, a.detail, a.created_at, u.name AS user_name FROM audit_log a LEFT JOIN admin_users u ON u.id = a.user_id WHERE booking_id = ? ORDER BY a.id DESC LIMIT 50').bind(b.id).all(),
  ]);
  const pkg = b.package_id ? await packageInfo(db, b.package_id) : null;
  return json({
    booking: { ...b, intentions: parseJson(b.intentions, []).map((k) => INTENTIONS[k] || k), manage_salt: undefined, hold_token_hash: undefined },
    customer: ctx.customer,
    type: ctx.type,
    format: ctx.format,
    returning: await isReturningCustomer(db, b.customer_id, b.id),
    payments: payments.results,
    emails: emails.results,
    audit: auditRows.results,
    package: pkg ? { id: pkg.id, total: pkg.sessions_total, used: pkg.used, remaining: pkg.remaining, status: pkg.status, paid: pkg.paid } : null,
    links: { manage: ctx.links.manage, invoice: ctx.links.invoice },
    paymentReference: b.payment_reference ? formatReference(referenceFor(settings, b).ref) : null,
  });
});

function adminCustomerInput(body) {
  return customerInput(body);
}

route('POST', '/api/admin/bookings', async ({ db, env, settings, request }) => {
  const user = await requireAdmin(db, request);
  const body = await readJson(request);
  const date = str(body.date, { field: 'date', required: true, pattern: /^\d{4}-\d{2}-\d{2}$/ });
  const time = str(body.time, { field: 'time', required: true, pattern: /^\d{2}:\d{2}$/ });
  const booking = await adminCreateBooking(db, env, settings, {
    ...adminCustomerInput(body),
    typeId: int(body.typeId, { field: 'experience' }),
    formatKey: str(body.formatKey, { field: 'format', required: true, max: 30 }),
    start: zurichToUtc(date, time).toISOString(),
    priceCents: body.price !== undefined && body.price !== '' ? Math.round(Number(body.price) * 100) : undefined,
    discountCents: body.discount ? Math.round(Number(body.discount) * 100) : 0,
    paymentStatus: body.paymentStatus === 'paid' ? 'paid' : 'pending',
    paymentMethod: ['bank_transfer', 'twint', 'cash', 'other', 'stripe'].includes(body.paymentMethod) ? body.paymentMethod : 'bank_transfer',
    ignoreAvailability: bool(body.ignoreAvailability),
    sendEmail: bool(body.sendEmail),
    adminNote: str(body.adminNote, { field: 'note', max: 1000 }),
  }, user);
  return json({ booking }, 201);
});

route('PATCH', '/api/admin/bookings/:id', async ({ db, env, settings, request, params }) => {
  const user = await requireAdmin(db, request);
  const b = await scopedBooking(db, user, int(params.id, { field: 'booking' }));
  const body = await readJson(request);
  const sets = {};
  if (body.adminNote !== undefined) sets.admin_note = str(body.adminNote, { field: 'note', max: 1000 });
  if (body.twintLink !== undefined) {
    const link = str(body.twintLink, { field: 'TWINT link', max: 500 });
    if (link && !/^https:\/\//.test(link)) throw new HttpError(400, 'The TWINT link must start with https://', 'validation');
    sets.twint_link = link;
  }
  if (body.paymentMethod !== undefined && b.payment_status === 'pending') {
    if (!['bank_transfer', 'twint', 'stripe', 'cash', 'other'].includes(body.paymentMethod)) throw new HttpError(400, 'Invalid payment method', 'validation');
    sets.payment_method = body.paymentMethod;
  }
  if (body.paymentDue !== undefined && b.payment_status === 'pending') sets.payment_due_at = isoDateTime(body.paymentDue, 'payment deadline');
  if ((body.price !== undefined || body.discount !== undefined) && b.payment_status === 'pending') {
    const price = body.price !== undefined ? Math.round(Number(body.price) * 100) : b.price_cents;
    const discount = body.discount !== undefined ? Math.round(Number(body.discount) * 100) : b.discount_cents;
    if (!Number.isFinite(price) || !Number.isFinite(discount) || price < 0 || discount < 0 || discount > price) throw new HttpError(400, 'Please check the price and discount.', 'validation');
    Object.assign(sets, { price_cents: price, discount_cents: discount, total_cents: price - discount });
  }
  if (body.language !== undefined && LANGS.includes(body.language)) sets.language = body.language;
  const keys = Object.keys(sets);
  if (keys.length) {
    await db.prepare(`UPDATE bookings SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).bind(...keys.map((k) => sets[k]), nowIso(), b.id).run();
    await audit(db, user.id, 'edited', b.id, keys.join(', '));
  }
  if (body.sendPaymentInstructions) await notify(db, env, settings, b.id, 'payment_instructions');
  return json({ ok: true });
});

route('POST', '/api/admin/bookings/:id/confirm-payment', async ({ db, env, settings, request, params }) => {
  const user = await requireAdmin(db, request);
  const b = await scopedBooking(db, user, int(params.id, { field: 'booking' }));
  const body = await readJson(request);
  const amount = body.amount !== undefined && body.amount !== '' ? Math.round(Number(body.amount) * 100) : b.total_cents;
  const fee = body.fee ? Math.round(Number(body.fee) * 100) : 0;
  if (!Number.isFinite(amount) || amount < 0 || !Number.isFinite(fee) || fee < 0) throw new HttpError(400, 'Please check the amount and fee.', 'validation');
  const method = ['bank_transfer', 'twint', 'stripe', 'cash', 'other'].includes(body.method) ? body.method : b.payment_method;
  const updated = await confirmPayment(db, env, settings, b.id, {
    method, amountCents: amount, feeCents: fee, note: str(body.note, { field: 'note', max: 300 }), recordedBy: user.email,
    paidAt: body.paidAt ? zurichToUtc(str(body.paidAt, { field: 'date', pattern: /^\d{4}-\d{2}-\d{2}$/ }), '12:00').toISOString() : undefined,
    notifyCustomer: body.notify !== false,
  });
  return json({ booking: updated });
});

route('POST', '/api/admin/bookings/:id/payment-fee', async ({ db, request, params }) => {
  const user = await requireAdmin(db, request);
  const b = await scopedBooking(db, user, int(params.id, { field: 'booking' }));
  const body = await readJson(request);
  const fee = Math.round(Number(body.fee) * 100);
  if (!Number.isFinite(fee) || fee < 0) throw new HttpError(400, 'Invalid fee', 'validation');
  await db.prepare("UPDATE payments SET fee_cents = ? WHERE booking_id = ? AND kind = 'payment'").bind(fee, b.id).run();
  return json({ ok: true });
});

route('POST', '/api/admin/bookings/:id/refund', async ({ db, request, params }) => {
  const user = await requireAdmin(db, request);
  const b = await scopedBooking(db, user, int(params.id, { field: 'booking' }));
  const body = await readJson(request);
  await recordRefund(db, b.id, { amountCents: Math.round(Number(body.amount) * 100), note: str(body.note, { field: 'note', max: 300 }), recordedBy: user.email });
  return json({ ok: true });
});

route('POST', '/api/admin/bookings/:id/cancel', async ({ db, env, settings, request, params }) => {
  const user = await requireAdmin(db, request);
  const b = await scopedBooking(db, user, int(params.id, { field: 'booking' }));
  const body = await readJson(request);
  await cancelBooking(db, env, settings, b.id, { by: 'admin', reason: str(body.reason, { field: 'reason', max: 300 }), notifyCustomer: body.notify !== false, userId: user.id });
  return json({ ok: true });
});

route('POST', '/api/admin/bookings/:id/reschedule', async ({ db, env, settings, request, params }) => {
  const user = await requireAdmin(db, request);
  const b = await scopedBooking(db, user, int(params.id, { field: 'booking' }));
  const body = await readJson(request);
  const date = str(body.date, { field: 'date', required: true, pattern: /^\d{4}-\d{2}-\d{2}$/ });
  const time = str(body.time, { field: 'time', required: true, pattern: /^\d{2}:\d{2}$/ });
  const updated = await rescheduleBooking(db, env, settings, b.id, {
    start: zurichToUtc(date, time).toISOString(), formatKey: body.formatKey || null, by: 'admin', force: bool(body.ignoreAvailability), notifyCustomer: body.notify !== false, userId: user.id,
  });
  return json({ booking: updated });
});

route('POST', '/api/admin/bookings/:id/status', async ({ db, request, params }) => {
  const user = await requireAdmin(db, request);
  const b = await scopedBooking(db, user, int(params.id, { field: 'booking' }));
  const body = await readJson(request);
  if (!['completed', 'no_show'].includes(body.status)) throw new HttpError(400, 'Invalid status', 'validation');
  if (!['confirmed', 'completed', 'no_show'].includes(b.status)) throw new HttpError(409, 'Only confirmed appointments can be marked like this.', 'invalid');
  await db.prepare('UPDATE bookings SET status = ?, updated_at = ? WHERE id = ?').bind(body.status, nowIso(), b.id).run();
  await audit(db, user.id, `marked_${body.status}`, b.id);
  return json({ ok: true });
});

const RESENDABLE = ['booking_received', 'payment_instructions', 'confirmed', 'reminder_24h', 'cancelled', 'thank_you', 'feedback_request'];
route('POST', '/api/admin/bookings/:id/resend', async ({ db, env, settings, request, params }) => {
  const user = await requireAdmin(db, request);
  const b = await scopedBooking(db, user, int(params.id, { field: 'booking' }));
  const body = await readJson(request);
  if (!RESENDABLE.includes(body.template)) throw new HttpError(400, 'Unknown e-mail', 'validation');
  const status = await notify(db, env, settings, b.id, body.template);
  await audit(db, user.id, 'email_sent', b.id, body.template);
  return json({ status });
});

route('POST', '/api/admin/bookings/:id/new-link', async ({ db, request, params }) => {
  const user = await requireAdmin(db, request);
  const b = await scopedBooking(db, user, int(params.id, { field: 'booking' }));
  await db.prepare('UPDATE bookings SET manage_salt = ? WHERE id = ?').bind(randomToken(12), b.id).run();
  await audit(db, user.id, 'link_rotated', b.id);
  return json({ ok: true });
});

route('GET', '/api/admin/slots', async ({ db, env, settings, request, url }) => {
  await requireAdmin(db, request);
  const type = await getType(db, Number(url.searchParams.get('typeId')), { activeOnly: false });
  const formatKey = url.searchParams.get('format');
  const date = str(url.searchParams.get('date'), { field: 'date', required: true, pattern: /^\d{4}-\d{2}-\d{2}$/ });
  const exclude = url.searchParams.get('exclude') ? Number(url.searchParams.get('exclude')) : null;
  const slots = await computeSlots(db, env, settings, { type, formatKey, fromDate: date, toDate: date, excludeBookingId: exclude, ignoreNotice: true });
  return json({ slots: slots[date] || [] });
});

// ---------------------------------------------------------------------------
// Admin: experiences, formats, availability

function typeInput(body) {
  const formats = Array.isArray(body.formats) ? body.formats.filter((f) => ['in_person', 'online', 'walk_talk'].includes(f)) : [];
  if (!formats.length) throw new HttpError(400, 'Choose at least one format.', 'validation');
  const price = Math.round(Number(body.price) * 100);
  if (!Number.isFinite(price) || price < 0 || price > 1000000) throw new HttpError(400, 'Please check the price.', 'validation');
  return {
    name: str(body.name, { field: 'name', required: true, max: 80 }),
    short_description: str(body.shortDescription, { field: 'short description', max: 300 }),
    description: str(body.description, { field: 'description', max: 2000 }),
    duration_min: int(body.durationMin, { field: 'duration', min: 15, max: 480 }),
    sessions_count: int(body.sessionsCount ?? 1, { field: 'number of sessions', min: 1, max: 20 }),
    price_cents: price,
    once_per_customer: bool(body.oncePerCustomer) ? 1 : 0,
    formats: JSON.stringify(formats),
    twint_link: (() => { const l = str(body.twintLink, { field: 'TWINT link', max: 500 }); if (l && !/^https:\/\//.test(l)) throw new HttpError(400, 'The TWINT link must start with https://', 'validation'); return l; })(),
    badge: str(body.badge, { field: 'label', max: 40 }),
    active: bool(body.active) ? 1 : 0,
    sort_order: int(body.sortOrder ?? 0, { field: 'order', min: 0, max: 1000 }),
  };
}

route('GET', '/api/admin/types', async ({ db, request }) => {
  await requireAdmin(db, request);
  const { results } = await db.prepare('SELECT * FROM appointment_types ORDER BY sort_order, id').all();
  return json({ types: results.map((t) => ({ ...t, formats: parseJson(t.formats, []) })) });
});

route('POST', '/api/admin/types', async ({ db, request }) => {
  const user = await requireAdmin(db, request, { ownerOnly: true });
  const t = typeInput(await readJson(request));
  const slug = t.name.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) + '-' + Math.random().toString(36).slice(2, 6);
  const cols = Object.keys(t);
  await db.prepare(`INSERT INTO appointment_types (slug, ${cols.join(',')}, created_at, updated_at) VALUES (?, ${cols.map(() => '?').join(',')}, ?, ?)`)
    .bind(slug, ...cols.map((c) => t[c]), nowIso(), nowIso()).run();
  await audit(db, user.id, 'type_created', null, t.name);
  return json({ ok: true }, 201);
});

route('PUT', '/api/admin/types/:id', async ({ db, request, params }) => {
  const user = await requireAdmin(db, request, { ownerOnly: true });
  const t = typeInput(await readJson(request));
  const cols = Object.keys(t);
  await db.prepare(`UPDATE appointment_types SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).bind(...cols.map((c) => t[c]), nowIso(), int(params.id, { field: 'experience' })).run();
  await audit(db, user.id, 'type_updated', null, t.name);
  return json({ ok: true });
});

route('GET', '/api/admin/formats', async ({ db, request }) => {
  await requireAdmin(db, request);
  const { results } = await db.prepare('SELECT * FROM formats ORDER BY sort_order').all();
  return json({ formats: results });
});

route('PUT', '/api/admin/formats/:key', async ({ db, request, params }) => {
  await requireAdmin(db, request, { ownerOnly: true });
  const body = await readJson(request);
  const res = await db.prepare('UPDATE formats SET name = ?, description = ?, enabled = ? WHERE key = ?')
    .bind(str(body.name, { field: 'name', required: true, max: 80 }), str(body.description, { field: 'description', max: 300 }), bool(body.enabled) ? 1 : 0, params.key).run();
  if (!res.meta?.changes) throw new HttpError(404, 'Format not found', 'not_found');
  return json({ ok: true });
});

route('GET', '/api/admin/rules', async ({ db, request }) => {
  const user = await requireAdmin(db, request);
  const { results } = await db.prepare('SELECT * FROM availability_rules WHERE host_id = ? ORDER BY weekday, start_time').bind(user.host_id || 1).all();
  return json({ rules: results });
});

route('POST', '/api/admin/rules', async ({ db, request }) => {
  const user = await requireAdmin(db, request);
  const body = await readJson(request);
  const start = str(body.startTime, { field: 'start time', required: true, pattern: /^([01]\d|2[0-3]):[0-5]\d$/ });
  const end = str(body.endTime, { field: 'end time', required: true, pattern: /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/ });
  if (end <= start) throw new HttpError(400, 'The end time must be after the start time.', 'validation');
  const weekdays = (Array.isArray(body.weekdays) ? body.weekdays : [body.weekday]).map((w) => int(w, { field: 'weekday', min: 1, max: 7 }));
  const typeId = body.typeId ? int(body.typeId, { field: 'experience' }) : null;
  const formatKey = body.formatKey ? str(body.formatKey, { field: 'format', max: 30 }) : null;
  await db.batch(weekdays.map((w) => db.prepare('INSERT INTO availability_rules (host_id, weekday, start_time, end_time, appointment_type_id, format_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(user.host_id || 1, w, start, end, typeId, formatKey, nowIso())));
  return json({ ok: true }, 201);
});

route('DELETE', '/api/admin/rules/:id', async ({ db, request, params }) => {
  const user = await requireAdmin(db, request);
  await db.prepare('DELETE FROM availability_rules WHERE id = ? AND host_id = ?').bind(int(params.id, { field: 'rule' }), user.host_id || 1).run();
  return json({ ok: true });
});

route('GET', '/api/admin/blocked', async ({ db, request }) => {
  const user = await requireAdmin(db, request);
  const { results } = await db.prepare('SELECT * FROM blocked_periods WHERE host_id = ? AND end_at > ? ORDER BY start_at').bind(user.host_id || 1, new Date(Date.now() - 7 * 86400000).toISOString()).all();
  return json({ blocked: results });
});

route('POST', '/api/admin/blocked', async ({ db, request }) => {
  const user = await requireAdmin(db, request);
  const body = await readJson(request);
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  const timeRe = /^([01]\d|2[0-3]):[0-5]\d$/;
  const startDate = str(body.startDate, { field: 'start date', required: true, pattern: dateRe });
  const endDate = str(body.endDate || body.startDate, { field: 'end date', required: true, pattern: dateRe });
  const allDay = bool(body.allDay);
  const startAt = zurichToUtc(startDate, allDay ? '00:00' : str(body.startTime, { field: 'start time', required: true, pattern: timeRe }));
  const endAt = allDay ? zurichToUtc(addDays(endDate, 1), '00:00') : zurichToUtc(endDate, str(body.endTime, { field: 'end time', required: true, pattern: timeRe }));
  if (endAt <= startAt) throw new HttpError(400, 'The end must be after the start.', 'validation');
  await db.prepare('INSERT INTO blocked_periods (host_id, start_at, end_at, reason, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(user.host_id || 1, startAt.toISOString(), endAt.toISOString(), str(body.reason, { field: 'reason', max: 120 }), nowIso()).run();
  return json({ ok: true }, 201);
});

route('DELETE', '/api/admin/blocked/:id', async ({ db, request, params }) => {
  const user = await requireAdmin(db, request);
  await db.prepare('DELETE FROM blocked_periods WHERE id = ? AND host_id = ?').bind(int(params.id, { field: 'period' }), user.host_id || 1).run();
  return json({ ok: true });
});

// ---------------------------------------------------------------------------
// Admin: settings

route('GET', '/api/admin/settings', async ({ db, env, settings, request }) => {
  await requireAdmin(db, request, { ownerOnly: true });
  return json({
    settings,
    integrations: {
      email: Boolean(env.RESEND_API_KEY),
      emailFrom: env.EMAIL_FROM || 'The Safe Place <bookings@thesafeplace.eu>',
      stripe: Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET),
      google: await googleStatus(env, settings),
      bank: bankDetailsComplete(settings),
    },
  });
});

route('PUT', '/api/admin/settings', async ({ db, request }) => {
  const user = await requireAdmin(db, request, { ownerOnly: true });
  let patch;
  try {
    patch = validateSettingsPatch(await readJson(request));
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, err.message, 'validation');
  }
  await saveSettings(db, patch);
  await audit(db, user.id, 'settings_updated', null, Object.keys(patch).join(', '));
  return json({ settings: await loadSettings(db) });
});

// ---------------------------------------------------------------------------
// Admin: customers

route('GET', '/api/admin/customers', async ({ db, request, url }) => {
  const user = await requireAdmin(db, request);
  const q = url.searchParams.get('q');
  const args = [];
  let where = 'c.anonymized_at IS NULL';
  if (q) {
    where += " AND (c.email LIKE ? OR (c.first_name || ' ' || c.last_name) LIKE ?)";
    args.push(`%${q.slice(0, 60)}%`, `%${q.slice(0, 60)}%`);
  }
  const scope = user.role === 'host' ? ` AND EXISTS (SELECT 1 FROM bookings hb WHERE hb.customer_id = c.id AND hb.host_id = ${Number(user.host_id) || 0})` : '';
  const { results } = await db.prepare(`SELECT c.id, c.first_name, c.last_name, c.email, c.phone, c.language, c.created_at,
      (SELECT COUNT(*) FROM bookings b WHERE b.customer_id = c.id AND b.status IN ('pending_payment','confirmed','completed','no_show')) AS bookings,
      (SELECT MAX(start_at) FROM bookings b WHERE b.customer_id = c.id AND b.status IN ('pending_payment','confirmed','completed','no_show')) AS last_start,
      (SELECT COALESCE(SUM(p.amount_cents),0) FROM payments p JOIN bookings b ON b.id = p.booking_id WHERE b.customer_id = c.id AND p.kind = 'payment')
        - (SELECT COALESCE(SUM(p.amount_cents),0) FROM payments p JOIN bookings b ON b.id = p.booking_id WHERE b.customer_id = c.id AND p.kind = 'refund') AS paid_cents
      FROM customers c WHERE ${where}${scope} ORDER BY c.created_at DESC LIMIT 500`).bind(...args).all();
  return json({ customers: results });
});

route('GET', '/api/admin/customers/:id', async ({ db, request, params }) => {
  await requireAdmin(db, request, { ownerOnly: true });
  const id = int(params.id, { field: 'customer' });
  const customer = await db.prepare('SELECT * FROM customers WHERE id = ?').bind(id).first();
  if (!customer) throw new HttpError(404, 'Customer not found', 'not_found');
  const [bookings, payments, pkgs] = await Promise.all([
    db.prepare(`SELECT b.id, b.reference, b.start_at, b.status, b.payment_status, b.payment_method, b.total_cents, t.name AS type_name, f.name AS format_name
                FROM bookings b JOIN appointment_types t ON t.id = b.appointment_type_id JOIN formats f ON f.key = b.format_key
                WHERE b.customer_id = ? AND b.status <> 'held' ORDER BY b.start_at DESC`).bind(id).all(),
    db.prepare(`SELECT p.*, b.reference FROM payments p JOIN bookings b ON b.id = p.booking_id WHERE b.customer_id = ? ORDER BY p.paid_at DESC`).bind(id).all(),
    db.prepare('SELECT id FROM packages WHERE customer_id = ? ORDER BY id DESC').bind(id).all(),
  ]);
  const packages = [];
  for (const p of pkgs.results) {
    const info = await packageInfo(db, p.id);
    const type = await db.prepare('SELECT name FROM appointment_types WHERE id = ?').bind(info.appointment_type_id).first();
    packages.push({ id: info.id, name: type?.name, total: info.sessions_total, used: info.used, remaining: info.remaining, status: info.status, paid: info.paid });
  }
  const active = bookings.results.filter((b) => ['pending_payment', 'confirmed', 'completed', 'no_show'].includes(b.status)).length;
  return json({ customer, bookings: bookings.results, payments: payments.results, packages, returning: active > 1 });
});

route('PATCH', '/api/admin/customers/:id', async ({ db, request, params }) => {
  const user = await requireAdmin(db, request, { ownerOnly: true });
  const body = await readJson(request);
  const id = int(params.id, { field: 'customer' });
  const c = customerInput(body);
  try {
    await db.prepare('UPDATE customers SET first_name = ?, last_name = ?, email = ?, phone = ?, language = ?, admin_note = ?, updated_at = ? WHERE id = ?')
      .bind(c.firstName, c.lastName, c.email, c.phone, c.language, str(body.adminNote, { field: 'note', max: 1000 }), nowIso(), id).run();
  } catch {
    throw new HttpError(409, 'Another customer already uses this e-mail address.', 'exists');
  }
  await audit(db, user.id, 'customer_updated', null, String(id));
  return json({ ok: true });
});

route('POST', '/api/admin/customers/:id/anonymize', async ({ db, request, params }) => {
  const user = await requireAdmin(db, request, { ownerOnly: true });
  const id = int(params.id, { field: 'customer' });
  const upcoming = await db.prepare("SELECT 1 FROM bookings WHERE customer_id = ? AND status IN ('pending_payment','confirmed','held') AND end_at > ?").bind(id, nowIso()).first();
  if (upcoming) throw new HttpError(409, 'This customer still has upcoming bookings. Cancel them first.', 'upcoming');
  await anonymizeCustomer(db, id);
  await audit(db, user.id, 'customer_anonymized', null, String(id));
  return json({ ok: true });
});

// ---------------------------------------------------------------------------
// Admin: payments & exports

route('GET', '/api/admin/payments', async ({ db, request, url }) => {
  const user = await requireAdmin(db, request);
  const month = url.searchParams.get('month') || todayInZurich().slice(0, 7);
  const { from } = { from: `${month}-01` };
  const [y, m] = month.split('-').map(Number);
  const start = zurichToUtc(from, '00:00').toISOString();
  const end = zurichToUtc(`${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01`, '00:00').toISOString();
  const { results } = await db.prepare(`SELECT p.*, b.reference, b.discount_cents, c.first_name, c.last_name, t.name AS type_name FROM payments p
      JOIN bookings b ON b.id = p.booking_id JOIN customers c ON c.id = b.customer_id JOIN appointment_types t ON t.id = b.appointment_type_id
      WHERE p.paid_at >= ? AND p.paid_at < ?${hostScope(user).sql} ORDER BY p.paid_at DESC`).bind(start, end).all();
  return json({ payments: results, revenue: await revenueByMonth(db, 12, hostScope(user).sql) });
});

route('GET', '/api/admin/export/bookings.csv', async ({ db, request, url }) => {
  await requireAdmin(db, request, { ownerOnly: true });
  const from = url.searchParams.get('from') || '2000-01-01';
  const to = url.searchParams.get('to') || '2999-12-31';
  const { results } = await db.prepare(`SELECT b.*, c.first_name, c.last_name, c.email, c.phone, t.name AS type_name, f.name AS format_name
      FROM bookings b JOIN customers c ON c.id = b.customer_id JOIN appointment_types t ON t.id = b.appointment_type_id JOIN formats f ON f.key = b.format_key
      WHERE b.status <> 'held' AND b.start_at >= ? AND b.start_at < ? ORDER BY b.start_at`)
    .bind(zurichToUtc(from, '00:00').toISOString(), zurichToUtc(addDays(to, 1), '00:00').toISOString()).all();
  const csv = toCsv(results, [
    { label: 'Reference', value: 'reference' },
    { label: 'Date', value: (r) => zurichParts(r.start_at).date },
    { label: 'Time', value: (r) => zurichParts(r.start_at).time },
    { label: 'Duration (min)', value: 'duration_min' },
    { label: 'Experience', value: 'type_name' },
    { label: 'Format', value: 'format_name' },
    { label: 'First name', value: 'first_name' },
    { label: 'Last name', value: 'last_name' },
    { label: 'E-mail', value: 'email' },
    { label: 'Phone', value: 'phone' },
    { label: 'Status', value: 'status' },
    { label: 'Payment status', value: 'payment_status' },
    { label: 'Payment method', value: 'payment_method' },
    { label: 'Price CHF', value: (r) => (r.price_cents / 100).toFixed(2) },
    { label: 'Discount CHF', value: (r) => (r.discount_cents / 100).toFixed(2) },
    { label: 'Total CHF', value: (r) => (r.total_cents / 100).toFixed(2) },
    { label: 'Payment reference', value: 'payment_reference' },
    { label: 'Source', value: 'source' },
    { label: 'Created', value: 'created_at' },
    { label: 'Cancelled', value: 'cancelled_at' },
    { label: 'Cancelled by', value: 'cancelled_by' },
  ]);
  return text(csv, 'text/csv; charset=utf-8', `safe-place-bookings-${from}-to-${to}.csv`);
});

route('GET', '/api/admin/export/payments.csv', async ({ db, request, url }) => {
  await requireAdmin(db, request, { ownerOnly: true });
  const from = url.searchParams.get('from') || '2000-01-01';
  const to = url.searchParams.get('to') || '2999-12-31';
  const { results } = await db.prepare(`SELECT p.*, b.reference, b.discount_cents, c.first_name, c.last_name, t.name AS type_name FROM payments p
      JOIN bookings b ON b.id = p.booking_id JOIN customers c ON c.id = b.customer_id JOIN appointment_types t ON t.id = b.appointment_type_id
      WHERE p.paid_at >= ? AND p.paid_at < ? ORDER BY p.paid_at`)
    .bind(zurichToUtc(from, '00:00').toISOString(), zurichToUtc(addDays(to, 1), '00:00').toISOString()).all();
  const csv = toCsv(results, [
    { label: 'Date', value: (r) => zurichParts(r.paid_at).date },
    { label: 'Type', value: 'kind' },
    { label: 'Booking', value: 'reference' },
    { label: 'Experience', value: 'type_name' },
    { label: 'Customer', value: (r) => `${r.first_name} ${r.last_name}` },
    { label: 'Method', value: 'method' },
    { label: 'Amount CHF', value: (r) => ((r.kind === 'refund' ? -1 : 1) * r.amount_cents / 100).toFixed(2) },
    { label: 'Processing fee CHF', value: (r) => (r.fee_cents / 100).toFixed(2) },
    { label: 'Discount given CHF', value: (r) => (r.kind === 'payment' ? r.discount_cents / 100 : 0).toFixed(2) },
    { label: 'Note', value: 'note' },
    { label: 'Recorded by', value: 'recorded_by' },
  ]);
  return text(csv, 'text/csv; charset=utf-8', `safe-place-payments-${from}-to-${to}.csv`);
});

// ---------------------------------------------------------------------------
// Dispatcher

export async function handleApi(request, env, db) {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  try {
    // CSRF protection: state-changing admin/manage requests must come from our own origin
    if (method !== 'GET' && !url.pathname.startsWith('/api/webhooks/')) {
      const origin = request.headers.get('origin');
      if (origin && origin !== url.origin && !(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).includes(origin)) {
        throw new HttpError(403, 'Forbidden', 'bad_origin');
      }
    }
    for (const r of routes) {
      if (r.method !== method) continue;
      const m = url.pathname.match(r.re);
      if (!m) continue;
      const settings = await loadSettings(db);
      return await r.handler({ request, env, db, url, params: m.groups || {}, settings });
    }
    throw new HttpError(404, 'Not found', 'not_found');
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.message, code: err.code }, err.status);
    console.error(err);
    return json({ error: 'Something went wrong on our side. Please try again, or contact hello@thesafeplace.eu.', code: 'server_error' }, 500);
  }
}

export async function handleScheduled(env, db) {
  const settings = await loadSettings(db);
  await runScheduled(db, env, settings);
}

export { manageToken };
