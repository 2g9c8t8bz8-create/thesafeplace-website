// Booking life-cycle: holds, bookings, payments, cancellations, rescheduling, packages.
import { HttpError, nowIso, addMinutes, randomToken, randomCode, sha256Hex, hmacSha256Hex, timingSafeEqual, parseJson, base64url } from './util.js';
import { computeSlots, isSlotAvailable, lockUnits, lockStatement, ACTIVE_STATUSES } from './availability.js';
import { creditorReference, bankDetailsComplete } from './qrbill.js';
import { sendEmail } from './email.js';
import { bookingIcs, googleCalendarLink } from './ics.js';
import { syncBookingEvent, deleteBookingEvent } from './gcal.js';
import { formatDateTime, zurichParts } from './time.js';

export const INTENTIONS = {
  heard: 'I would like to feel genuinely heard.',
  clarity: 'I would like to gain more clarity.',
  perspective: 'I would appreciate a fresh perspective.',
  next_steps: 'I am exploring my next steps.',
  growth: 'I would like to focus on personal growth.',
  connection: 'I am looking for meaningful human connection.',
  not_sure: 'I am not sure yet, and that’s okay.',
  other: 'Something else.',
};

// ---------------------------------------------------------------------------
// Lookups

export async function getType(db, idOrSlug, { activeOnly = true } = {}) {
  const t = await db.prepare(`SELECT * FROM appointment_types WHERE ${typeof idOrSlug === 'number' ? 'id' : 'slug'} = ?`).bind(idOrSlug).first();
  if (!t || (activeOnly && !t.active)) throw new HttpError(404, 'This experience is not available.', 'type_not_found');
  return t;
}

export async function getFormat(db, key, { enabledOnly = true } = {}) {
  const f = await db.prepare('SELECT * FROM formats WHERE key = ?').bind(key).first();
  if (!f || (enabledOnly && !f.enabled)) throw new HttpError(400, 'This format is not available.', 'format_not_found');
  return f;
}

export function paymentMethods(env, settings) {
  const m = [];
  if (settings.bank_enabled) m.push('bank_transfer');
  if (settings.twint_enabled) m.push('twint');
  if (settings.stripe_enabled && env.STRIPE_SECRET_KEY) m.push('stripe');
  if (!m.length) m.push('bank_transfer');
  return m;
}

// ---------------------------------------------------------------------------
// Secure management links: token = reference + "." + HMAC(LINK_SECRET, reference:salt)

function linkSecret(env) {
  if (!env.LINK_SECRET || env.LINK_SECRET.length < 32) throw new HttpError(500, 'LINK_SECRET is not configured.', 'config');
  return env.LINK_SECRET;
}

export async function manageToken(env, booking) {
  const mac = await hmacSha256Hex(linkSecret(env), `manage:${booking.reference}:${booking.manage_salt}`);
  return `${booking.reference}.${mac.slice(0, 40)}`;
}

export async function bookingFromManageToken(db, env, token) {
  const [reference, mac] = String(token || '').split('.');
  if (!reference || !mac || !/^SP-[A-Z0-9]{6}$/.test(reference)) throw new HttpError(404, 'This link is not valid.', 'bad_token');
  const booking = await db.prepare('SELECT * FROM bookings WHERE reference = ?').bind(reference).first();
  if (!booking || !booking.manage_salt) throw new HttpError(404, 'This link is not valid.', 'bad_token');
  const expected = (await hmacSha256Hex(linkSecret(env), `manage:${booking.reference}:${booking.manage_salt}`)).slice(0, 40);
  if (!timingSafeEqual(expected, mac)) throw new HttpError(404, 'This link is not valid.', 'bad_token');
  return booking;
}

export function baseUrl(env, settings) {
  return (env.PUBLIC_BASE_URL || settings.site_url || '').replace(/\/$/, '');
}

export async function buildContext(db, env, settings, bookingId, extra = {}) {
  const booking = await db.prepare('SELECT * FROM bookings WHERE id = ?').bind(bookingId).first();
  if (!booking) throw new HttpError(404, 'Booking not found', 'not_found');
  const [customer, type, format] = await Promise.all([
    db.prepare('SELECT * FROM customers WHERE id = ?').bind(booking.customer_id).first(),
    db.prepare('SELECT * FROM appointment_types WHERE id = ?').bind(booking.appointment_type_id).first(),
    db.prepare('SELECT * FROM formats WHERE key = ?').bind(booking.format_key).first(),
  ]);
  const base = baseUrl(env, settings);
  const token = booking.manage_salt ? await manageToken(env, booking) : '';
  const manage = `${base}/manage.html#${token}`;
  const location = { in_person: settings.location_in_person, walk_talk: settings.location_walk_talk, online: '' }[booking.format_key] || '';
  const pkg = booking.package_id ? await packageInfo(db, booking.package_id) : null;
  return {
    booking, customer, type, format, settings, lang: booking.language || 'en', extra,
    packageInfo: pkg ? `session ${pkg.position(booking.id)} of ${pkg.sessions_total}` : null,
    packageRemaining: pkg ? pkg.remaining : 0,
    links: {
      manage,
      invoice: `${base}/api/invoice/${token}`,
      book: `${base}/book.html`,
      admin: `${base}/admin/#booking/${booking.id}`,
      pay: extra.payUrl || null,
      googleCal: googleCalendarLink({ booking, typeName: type.name, formatName: format.name, location, manageUrl: manage }),
    },
    ics: () => bookingIcs({ booking, typeName: type.name, formatName: format.name, location, manageUrl: manage, cancelled: ['cancelled', 'expired'].includes(booking.status) }),
  };
}

export async function notify(db, env, settings, bookingId, template, extra = {}) {
  const ctx = await buildContext(db, env, settings, bookingId, extra);
  if (!ctx.customer || ctx.customer.anonymized_at) return 'skipped';
  const attachments = ['confirmed', 'rescheduled'].includes(template) ? [{ filename: 'the-safe-place.ics', content: ctx.ics() }] : [];
  return sendEmail(env, db, { to: ctx.customer.email, template, ctx, attachments, bookingId });
}

async function notifyAdmin(db, env, settings, bookingId, extra) {
  if (!settings.admin_notify_email) return;
  const ctx = await buildContext(db, env, settings, bookingId, extra);
  await sendEmail(env, db, { to: settings.admin_notify_email, template: 'admin_new_booking', ctx, bookingId });
}

async function syncCalendar(db, env, settings, bookingId) {
  const b = await db.prepare('SELECT b.*, t.name AS type_name, f.name AS format_name FROM bookings b JOIN appointment_types t ON t.id = b.appointment_type_id JOIN formats f ON f.key = b.format_key WHERE b.id = ?').bind(bookingId).first();
  if (!b) return;
  if (['cancelled', 'expired'].includes(b.status)) {
    await deleteBookingEvent(env, settings, b);
    return;
  }
  const id = await syncBookingEvent(env, settings, b, b.type_name, b.format_name);
  if (id && id !== b.gcal_event_id) await db.prepare('UPDATE bookings SET gcal_event_id = ? WHERE id = ?').bind(id, bookingId).run();
}

async function audit(db, userId, action, bookingId, detail = '') {
  await db.prepare('INSERT INTO audit_log (user_id, action, booking_id, detail, created_at) VALUES (?, ?, ?, ?, ?)').bind(userId ?? null, action, bookingId ?? null, String(detail).slice(0, 500), nowIso()).run();
}
export { audit };

// ---------------------------------------------------------------------------
// Packages

export async function packageInfo(db, packageId) {
  const pkg = await db.prepare('SELECT * FROM packages WHERE id = ?').bind(packageId).first();
  if (!pkg) return null;
  const { results } = await db
    .prepare(`SELECT id, status, start_at, payment_status, payment_method FROM bookings WHERE package_id = ? AND status IN ('held','pending_payment','confirmed','completed','no_show') ORDER BY start_at`)
    .bind(packageId).all();
  const used = results.length;
  const purchase = results.find((b) => b.payment_method !== 'package');
  return {
    ...pkg,
    used,
    remaining: pkg.status === 'active' && !(pkg.expires_at && pkg.expires_at < nowIso()) ? Math.max(0, pkg.sessions_total - used) : 0,
    paid: purchase ? purchase.payment_status === 'paid' : false,
    sessions: results,
    position: (bookingId) => results.findIndex((b) => b.id === bookingId) + 1 || 1,
  };
}

// ---------------------------------------------------------------------------
// Inserting a booking together with its lock units, atomically

async function insertBookingWithLocks(db, settings, fields) {
  const tmp = fields.hold_token_hash || `tmp-${randomToken(16)}`;
  const row = { ...fields, hold_token_hash: tmp };
  const cols = Object.keys(row);
  const { first, last } = lockUnits(row.start_at, row.duration_min, settings.buffer_min);
  try {
    await db.batch([
      db.prepare(`INSERT INTO bookings (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).bind(...cols.map((c) => row[c])),
      lockStatement(db, row.host_id || 1, first, last, { holdHash: tmp }),
    ]);
  } catch (err) {
    if (/UNIQUE|constraint/i.test(err.message)) throw new HttpError(409, 'Sorry, this time was just taken. Please choose another time.', 'slot_taken');
    throw err;
  }
  const booking = await db.prepare('SELECT * FROM bookings WHERE hold_token_hash = ?').bind(tmp).first();
  if (!fields.hold_token_hash) await db.prepare('UPDATE bookings SET hold_token_hash = NULL WHERE id = ?').bind(booking.id).run();
  return booking;
}

async function moveLocks(db, settings, booking, newStart, durationMin, extraUpdates = {}) {
  const { first, last } = lockUnits(newStart, durationMin, settings.buffer_min);
  const sets = { start_at: newStart, end_at: addMinutes(newStart, durationMin), duration_min: durationMin, updated_at: nowIso(), ...extraUpdates };
  const keys = Object.keys(sets);
  try {
    await db.batch([
      db.prepare('DELETE FROM slot_locks WHERE booking_id = ?').bind(booking.id),
      lockStatement(db, booking.host_id, first, last, { id: booking.id }),
      db.prepare(`UPDATE bookings SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).bind(...keys.map((k) => sets[k]), booking.id),
    ]);
  } catch (err) {
    if (/UNIQUE|constraint/i.test(err.message)) throw new HttpError(409, 'Sorry, this time is no longer available. Please choose another time.', 'slot_taken');
    throw err;
  }
}

async function releaseLocks(db, bookingId) {
  await db.prepare('DELETE FROM slot_locks WHERE booking_id = ?').bind(bookingId).run();
}

async function newReference(db) {
  for (let i = 0; i < 10; i++) {
    const ref = `SP-${randomCode(6)}`;
    const exists = await db.prepare('SELECT 1 FROM bookings WHERE reference = ?').bind(ref).first();
    if (!exists) return ref;
  }
  throw new Error('Could not generate a unique reference');
}

function paymentDueAt(settings, startIso) {
  const now = Date.now();
  const start = new Date(startIso).getTime();
  let due = Math.min(now + settings.payment_window_hours * 3600000, start - settings.payment_before_start_hours * 3600000);
  due = Math.max(due, Math.min(now + 2 * 3600000, start));
  return new Date(due).toISOString();
}

function policySnapshot(settings) {
  return JSON.stringify({
    free_cancel_hours: settings.free_cancel_hours,
    late_cancel_fee_percent: settings.late_cancel_fee_percent,
    text: settings.cancellation_policy_text,
  });
}

// ---------------------------------------------------------------------------
// Public flow: 1) hold a slot, 2) complete the booking

export async function releaseExpired(db, env, settings) {
  const now = nowIso();
  // Abandoned checkouts: remove the temporary reservation entirely
  const { results: holds } = await db.prepare("SELECT id FROM bookings WHERE status = 'held' AND hold_expires_at < ?").bind(now).all();
  for (const h of holds) {
    await db.batch([db.prepare('DELETE FROM slot_locks WHERE booking_id = ?').bind(h.id), db.prepare("DELETE FROM bookings WHERE id = ? AND status = 'held'").bind(h.id)]);
  }
  // Unpaid bookings past their payment deadline
  if (settings.auto_expire_unpaid) {
    const { results: unpaid } = await db
      .prepare("SELECT id FROM bookings WHERE status = 'pending_payment' AND payment_status = 'pending' AND payment_due_at < ?")
      .bind(now).all();
    for (const b of unpaid) {
      const res = await db
        .prepare("UPDATE bookings SET status = 'expired', payment_status = 'expired', cancelled_at = ?, cancelled_by = 'system', cancel_reason = 'Payment not received in time', updated_at = ? WHERE id = ? AND status = 'pending_payment'")
        .bind(now, now, b.id).run();
      if (!res.meta?.changes) continue;
      await releaseLocks(db, b.id);
      await db.prepare("UPDATE packages SET status = 'cancelled' WHERE id = (SELECT package_id FROM bookings WHERE id = ?)").bind(b.id).run();
      await syncCalendar(db, env, settings, b.id);
      await notify(db, env, settings, b.id, 'cancelled');
      await audit(db, null, 'expired_unpaid', b.id);
    }
  }
}

export async function createHold(db, env, settings, { typeSlug, formatKey, start, packageBooking = null }) {
  await releaseExpired(db, env, settings);
  const type = packageBooking ? await getType(db, packageBooking.appointment_type_id, { activeOnly: false }) : await getType(db, typeSlug);
  const format = await getFormat(db, formatKey);
  if (!parseJson(type.formats, []).includes(format.key)) throw new HttpError(400, 'This format is not offered for this experience.', 'format_not_offered');
  const startIso = new Date(start).toISOString();
  if (!(await isSlotAvailable(db, env, settings, { type, formatKey: format.key, startIso }))) {
    throw new HttpError(409, 'Sorry, this time is no longer available. Please choose another time.', 'slot_taken');
  }
  const token = randomToken(24);
  const now = nowIso();
  const holdExpires = addMinutes(now, settings.hold_minutes);
  await insertBookingWithLocks(db, settings, {
    hold_token_hash: await sha256Hex(token),
    appointment_type_id: type.id,
    host_id: 1,
    package_id: packageBooking ? packageBooking.package_id : null,
    customer_id: packageBooking ? packageBooking.customer_id : null,
    format_key: format.key,
    start_at: startIso,
    end_at: addMinutes(startIso, type.duration_min),
    duration_min: type.duration_min,
    status: 'held',
    payment_status: 'pending',
    hold_expires_at: holdExpires,
    created_at: now,
    updated_at: now,
  });
  return { holdToken: token, expiresAt: holdExpires };
}

export async function releaseHold(db, holdToken) {
  const b = await db.prepare("SELECT id FROM bookings WHERE hold_token_hash = ? AND status = 'held'").bind(await sha256Hex(String(holdToken || ''))).first();
  if (b) await db.batch([db.prepare('DELETE FROM slot_locks WHERE booking_id = ?').bind(b.id), db.prepare('DELETE FROM bookings WHERE id = ?').bind(b.id)]);
}

async function upsertCustomer(db, { email, firstName, lastName, phone, language }) {
  const now = nowIso();
  await db
    .prepare(`INSERT INTO customers (email, first_name, last_name, phone, language, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(email) DO UPDATE SET first_name = excluded.first_name, last_name = excluded.last_name,
              phone = CASE WHEN excluded.phone <> '' THEN excluded.phone ELSE customers.phone END,
              language = excluded.language, anonymized_at = NULL, updated_at = excluded.updated_at`)
    .bind(email, firstName, lastName, phone, language, now, now).run();
  return db.prepare('SELECT * FROM customers WHERE email = ?').bind(email).first();
}

export async function hasUsedOncePerCustomerType(db, customerEmail, typeId, excludeBookingId = null) {
  const row = await db
    .prepare(`SELECT 1 FROM bookings b JOIN customers c ON c.id = b.customer_id
              WHERE c.email = ? AND b.appointment_type_id = ? AND b.status IN ('pending_payment','confirmed','completed','no_show') AND b.id IS NOT ? LIMIT 1`)
    .bind(customerEmail, typeId, excludeBookingId).first();
  return Boolean(row);
}

export async function isReturningCustomer(db, customerId, beforeBookingId) {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM bookings WHERE customer_id = ? AND id <> ? AND status IN ('pending_payment','confirmed','completed','no_show')")
    .bind(customerId, beforeBookingId).first();
  return row.n > 0;
}

export async function completeBooking(db, env, settings, input) {
  const hold = await db.prepare('SELECT * FROM bookings WHERE hold_token_hash = ?').bind(await sha256Hex(String(input.holdToken || ''))).first();
  if (!hold || hold.status !== 'held') throw new HttpError(410, 'Your reservation has expired. Please choose your time again.', 'hold_expired');
  const lockCount = await db.prepare('SELECT COUNT(*) AS n FROM slot_locks WHERE booking_id = ?').bind(hold.id).first();
  if (!lockCount.n) throw new HttpError(410, 'Your reservation has expired. Please choose your time again.', 'hold_expired');

  const type = await getType(db, hold.appointment_type_id, { activeOnly: !hold.package_id });
  const isPackageSession = Boolean(hold.package_id);
  const now = nowIso();
  let customer;
  let paymentMethod;
  let price = type.price_cents;

  if (isPackageSession) {
    customer = await db.prepare('SELECT * FROM customers WHERE id = ?').bind(hold.customer_id).first();
    const pkg = await packageInfo(db, hold.package_id);
    // the held booking itself counts as used already
    if (!pkg || pkg.status !== 'active' || !pkg.paid || pkg.used > pkg.sessions_total) throw new HttpError(409, 'There are no sessions left in this package.', 'package_empty');
    paymentMethod = 'package';
    price = 0;
  } else {
    paymentMethod = input.paymentMethod;
    if (!paymentMethods(env, settings).includes(paymentMethod)) throw new HttpError(400, 'Please choose a payment method.', 'payment_method');
    if (type.once_per_customer && (await hasUsedOncePerCustomerType(db, input.email, type.id))) {
      throw new HttpError(409, `The ${type.name} is available once per person, and you have already booked it. You are very welcome to choose one of the other experiences.`, 'once_per_customer');
    }
    customer = await upsertCustomer(db, input);
  }

  const reference = await newReference(db);
  const isFree = price === 0;
  const status = isFree ? 'confirmed' : 'pending_payment';
  const updates = {
    reference,
    hold_token_hash: null,
    manage_salt: randomToken(12),
    customer_id: customer.id,
    status,
    payment_status: isFree ? 'paid' : 'pending',
    payment_method: paymentMethod,
    price_cents: price,
    discount_cents: 0,
    total_cents: price,
    payment_reference: isFree ? null : creditorReference(reference.replace('-', '')),
    intentions: JSON.stringify(input.intentions || []),
    language: input.language || customer.language || 'en',
    hold_expires_at: null,
    payment_due_at: isFree ? null : paymentDueAt(settings, hold.start_at),
    terms_accepted_at: now,
    nonclinical_ack_at: now,
    policy_snapshot: policySnapshot(settings),
    confirmed_at: isFree ? now : null,
    updated_at: now,
  };
  const keys = Object.keys(updates);
  const res = await db
    .prepare(`UPDATE bookings SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ? AND status = 'held'`)
    .bind(...keys.map((k) => updates[k]), hold.id).run();
  if (!res.meta?.changes) throw new HttpError(410, 'Your reservation has expired. Please choose your time again.', 'hold_expired');

  if (type.sessions_count > 1 && !isPackageSession) {
    await db.batch([
      db.prepare('INSERT INTO packages (customer_id, appointment_type_id, sessions_total, status, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(customer.id, type.id, type.sessions_count, 'active', addMinutes(now, 365 * 24 * 60), now),
      db.prepare('UPDATE bookings SET package_id = last_insert_rowid() WHERE id = ?').bind(hold.id),
    ]);
  }
  if (isFree) await db.prepare("UPDATE bookings SET payment_status = 'paid' WHERE id = ?").bind(hold.id).run();

  let payUrl = null;
  if (paymentMethod === 'stripe') {
    const { createCheckoutSession } = await import('./payments/stripe.js');
    payUrl = await createCheckoutSession(db, env, settings, hold.id);
  }

  await syncCalendar(db, env, settings, hold.id);
  await notify(db, env, settings, hold.id, isFree ? 'confirmed' : 'booking_received', { payUrl });
  const returning = await isReturningCustomer(db, customer.id, hold.id);
  await notifyAdmin(db, env, settings, hold.id, { returning, title: isPackageSession ? 'New package session booked' : 'New booking' });
  await audit(db, null, 'booking_created', hold.id, paymentMethod);

  const booking = await db.prepare('SELECT * FROM bookings WHERE id = ?').bind(hold.id).first();
  return { booking, token: await manageToken(env, booking), payUrl };
}

// ---------------------------------------------------------------------------
// Payments

export async function confirmPayment(db, env, settings, bookingId, { method, amountCents, feeCents = 0, externalId = null, note = '', recordedBy, paidAt, notifyCustomer = true }) {
  const booking = await db.prepare('SELECT * FROM bookings WHERE id = ?').bind(bookingId).first();
  if (!booking) throw new HttpError(404, 'Booking not found', 'not_found');
  if (booking.payment_status === 'paid') throw new HttpError(409, 'This booking is already marked as paid.', 'already_paid');
  if (['cancelled'].includes(booking.status)) throw new HttpError(409, 'This booking is cancelled. Reinstate it first by creating a new booking.', 'cancelled');
  const now = nowIso();

  if (booking.status === 'expired') {
    // Payment arrived late: take the time back if it is still free
    const { first, last } = lockUnits(booking.start_at, booking.duration_min, settings.buffer_min);
    try {
      await db.batch([lockStatement(db, booking.host_id, first, last, { id: booking.id })]);
    } catch {
      throw new HttpError(409, 'The payment arrived after the reservation expired and the time has been taken in the meantime. Please reschedule or refund.', 'slot_taken');
    }
  }
  try {
    await db.batch([
      db.prepare('INSERT INTO payments (booking_id, kind, method, amount_cents, fee_cents, external_id, note, recorded_by, paid_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(booking.id, 'payment', method, amountCents ?? booking.total_cents, feeCents, externalId, note, recordedBy, paidAt || now, now),
      db.prepare(`UPDATE bookings SET payment_status = 'paid', payment_method = ?, status = CASE WHEN status IN ('pending_payment','expired') THEN 'confirmed' ELSE status END,
                  cancelled_at = CASE WHEN status = 'expired' THEN NULL ELSE cancelled_at END, cancelled_by = CASE WHEN status = 'expired' THEN NULL ELSE cancelled_by END,
                  cancel_reason = CASE WHEN status = 'expired' THEN NULL ELSE cancel_reason END,
                  confirmed_at = COALESCE(confirmed_at, ?), updated_at = ? WHERE id = ?`).bind(method, now, now, booking.id),
    ]);
  } catch (err) {
    if (/UNIQUE|constraint/i.test(err.message)) throw new HttpError(409, 'This payment has already been recorded.', 'already_paid');
    throw err;
  }
  if (booking.package_id) await db.prepare("UPDATE packages SET status = 'active' WHERE id = ? AND status = 'cancelled'").bind(booking.package_id).run();
  await syncCalendar(db, env, settings, booking.id);
  if (notifyCustomer) await notify(db, env, settings, booking.id, 'confirmed');
  await audit(db, null, 'payment_confirmed', booking.id, `${method} ${amountCents} by ${recordedBy}`);
  return db.prepare('SELECT * FROM bookings WHERE id = ?').bind(booking.id).first();
}

export async function recordRefund(db, bookingId, { amountCents, method, note = '', recordedBy }) {
  const booking = await db.prepare('SELECT * FROM bookings WHERE id = ?').bind(bookingId).first();
  if (!booking) throw new HttpError(404, 'Booking not found', 'not_found');
  const paid = await db.prepare("SELECT COALESCE(SUM(amount_cents),0) AS paid FROM payments WHERE booking_id = ? AND kind = 'payment'").bind(bookingId).first();
  const refunded = await db.prepare("SELECT COALESCE(SUM(amount_cents),0) AS r FROM payments WHERE booking_id = ? AND kind = 'refund'").bind(bookingId).first();
  if (!paid.paid) throw new HttpError(409, 'No payment has been recorded for this booking.', 'not_paid');
  if (amountCents <= 0 || amountCents + refunded.r > paid.paid) throw new HttpError(400, 'The refund cannot be more than what was paid.', 'refund_too_high');
  const now = nowIso();
  const fully = amountCents + refunded.r >= paid.paid;
  await db.batch([
    db.prepare('INSERT INTO payments (booking_id, kind, method, amount_cents, fee_cents, note, recorded_by, paid_at, created_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)')
      .bind(bookingId, 'refund', method || booking.payment_method, amountCents, note, recordedBy, now, now),
    db.prepare('UPDATE bookings SET payment_status = ?, updated_at = ? WHERE id = ?').bind(fully ? 'refunded' : 'paid', now, bookingId),
  ]);
  await audit(db, null, 'refund_recorded', bookingId, `${amountCents} by ${recordedBy}`);
}

// ---------------------------------------------------------------------------
// Cancellation & rescheduling

export function hoursUntil(iso) {
  return (new Date(iso).getTime() - Date.now()) / 3600000;
}

export async function cancelBooking(db, env, settings, bookingId, { by, reason = '', notifyCustomer = true, userId = null }) {
  const booking = await db.prepare('SELECT * FROM bookings WHERE id = ?').bind(bookingId).first();
  if (!booking) throw new HttpError(404, 'Booking not found', 'not_found');
  if (!['pending_payment', 'confirmed', 'held'].includes(booking.status)) throw new HttpError(409, 'This booking can no longer be cancelled.', 'not_cancellable');
  const policy = parseJson(booking.policy_snapshot, null) || { free_cancel_hours: settings.free_cancel_hours, late_cancel_fee_percent: settings.late_cancel_fee_percent };
  const late = by === 'customer' && hoursUntil(booking.start_at) < policy.free_cancel_hours;
  if (late && !settings.allow_online_late_cancel) throw new HttpError(409, `Cancellations less than ${policy.free_cancel_hours} hours before the appointment can't be made online. Please contact us by e-mail.`, 'late');
  const now = nowIso();
  const paymentStatus = booking.payment_status === 'pending' ? 'cancelled' : booking.payment_status;
  await db.batch([
    db.prepare("UPDATE bookings SET status = 'cancelled', payment_status = ?, cancelled_at = ?, cancelled_by = ?, cancel_reason = ?, late_cancellation = ?, updated_at = ? WHERE id = ?")
      .bind(paymentStatus, now, by, reason.slice(0, 300), late ? 1 : 0, now, bookingId),
    db.prepare('DELETE FROM slot_locks WHERE booking_id = ?').bind(bookingId),
  ]);
  // Cancelling the purchase of a package cancels the package and its other upcoming sessions
  if (booking.package_id && booking.payment_method !== 'package') {
    const { results } = await db.prepare("SELECT id FROM bookings WHERE package_id = ? AND id <> ? AND status IN ('pending_payment','confirmed','held')").bind(booking.package_id, bookingId).all();
    for (const r of results) {
      await db.batch([
        db.prepare("UPDATE bookings SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?, cancel_reason = 'Package cancelled', updated_at = ? WHERE id = ?").bind(now, by, now, r.id),
        db.prepare('DELETE FROM slot_locks WHERE booking_id = ?').bind(r.id),
      ]);
      await syncCalendar(db, env, settings, r.id);
    }
    await db.prepare("UPDATE packages SET status = 'cancelled' WHERE id = ?").bind(booking.package_id).run();
  }
  await syncCalendar(db, env, settings, bookingId);
  const feeText = late && policy.late_cancel_fee_percent > 0 && booking.payment_method !== 'package'
    ? `As the cancellation was made less than ${policy.free_cancel_hours} hours before the appointment, a cancellation fee of ${policy.late_cancel_fee_percent}% may apply, as described in the booking terms. We will be in touch about this.`
    : '';
  if (notifyCustomer && booking.status !== 'held') await notify(db, env, settings, bookingId, 'cancelled', { feeText });
  await audit(db, userId, 'cancelled', bookingId, `${by}${late ? ' (late)' : ''}: ${reason}`);
  return { late, feeText };
}

export async function rescheduleBooking(db, env, settings, bookingId, { start, formatKey, by, force = false, notifyCustomer = true, userId = null }) {
  const booking = await db.prepare('SELECT * FROM bookings WHERE id = ?').bind(bookingId).first();
  if (!booking) throw new HttpError(404, 'Booking not found', 'not_found');
  if (!['pending_payment', 'confirmed'].includes(booking.status)) throw new HttpError(409, 'Only upcoming bookings can be rescheduled.', 'not_reschedulable');
  const policy = parseJson(booking.policy_snapshot, null) || { free_cancel_hours: settings.free_cancel_hours };
  if (by === 'customer' && hoursUntil(booking.start_at) < policy.free_cancel_hours) {
    throw new HttpError(409, `Online rescheduling is possible up to ${policy.free_cancel_hours} hours before your appointment. Please contact us by e-mail.`, 'late');
  }
  const type = await getType(db, booking.appointment_type_id, { activeOnly: false });
  const fmt = formatKey ? (await getFormat(db, formatKey, { enabledOnly: !force })).key : booking.format_key;
  const startIso = new Date(start).toISOString();
  if (!force && !(await isSlotAvailable(db, env, settings, { type, formatKey: fmt, startIso, excludeBookingId: booking.id }))) {
    throw new HttpError(409, 'Sorry, this time is not available. Please choose another time.', 'slot_taken');
  }
  const previous = formatDateTime(booking.start_at, booking.language);
  const extra = { format_key: fmt, reminder_24h_sent_at: null, reminder_2h_sent_at: null };
  if (booking.status === 'pending_payment') extra.payment_due_at = paymentDueAt(settings, startIso);
  await moveLocks(db, settings, booking, startIso, booking.duration_min, extra);
  await syncCalendar(db, env, settings, booking.id);
  if (notifyCustomer) await notify(db, env, settings, booking.id, 'rescheduled', { previous });
  await audit(db, userId, 'rescheduled', booking.id, `${by}: ${booking.start_at} → ${startIso}`);
  return db.prepare('SELECT * FROM bookings WHERE id = ?').bind(booking.id).first();
}

// ---------------------------------------------------------------------------
// Admin: create a booking directly (e.g. booked by phone or in person)

export async function adminCreateBooking(db, env, settings, input, user) {
  const type = await getType(db, input.typeId, { activeOnly: false });
  const format = await getFormat(db, input.formatKey, { enabledOnly: false });
  const startIso = new Date(input.start).toISOString();
  if (!input.ignoreAvailability && !(await isSlotAvailable(db, env, settings, { type, formatKey: format.key, startIso }))) {
    throw new HttpError(409, 'This time is outside your availability or already taken. Tick "ignore availability" to book it anyway (existing bookings are still protected).', 'slot_taken');
  }
  const customer = await upsertCustomer(db, input);
  const now = nowIso();
  const reference = await newReference(db);
  const price = input.priceCents ?? type.price_cents;
  const discount = Math.min(input.discountCents || 0, price);
  const total = price - discount;
  const paid = input.paymentStatus === 'paid' || total === 0;
  const booking = await insertBookingWithLocks(db, settings, {
    reference,
    manage_salt: randomToken(12),
    customer_id: customer.id,
    appointment_type_id: type.id,
    host_id: user.host_id || 1,
    format_key: format.key,
    start_at: startIso,
    end_at: addMinutes(startIso, type.duration_min),
    duration_min: type.duration_min,
    status: paid ? 'confirmed' : 'pending_payment',
    payment_status: 'pending',
    payment_method: input.paymentMethod || 'bank_transfer',
    price_cents: price,
    discount_cents: discount,
    total_cents: total,
    payment_reference: creditorReference(reference.replace('-', '')),
    language: input.language || 'en',
    source: 'admin',
    payment_due_at: paid ? null : paymentDueAt(settings, startIso),
    terms_accepted_at: null,
    nonclinical_ack_at: null,
    policy_snapshot: policySnapshot(settings),
    admin_note: (input.adminNote || '').slice(0, 1000),
    confirmed_at: paid ? now : null,
    created_at: now,
    updated_at: now,
  });
  if (type.sessions_count > 1) {
    await db.batch([
      db.prepare('INSERT INTO packages (customer_id, appointment_type_id, sessions_total, status, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(customer.id, type.id, type.sessions_count, 'active', addMinutes(now, 365 * 24 * 60), now),
      db.prepare('UPDATE bookings SET package_id = last_insert_rowid() WHERE id = ?').bind(booking.id),
    ]);
  }
  if (paid && total > 0) {
    await confirmPayment(db, env, settings, booking.id, { method: input.paymentMethod || 'other', amountCents: total, recordedBy: user.email, notifyCustomer: false });
  } else if (paid) {
    await db.prepare("UPDATE bookings SET payment_status = 'paid' WHERE id = ?").bind(booking.id).run();
  }
  await syncCalendar(db, env, settings, booking.id);
  if (input.sendEmail) await notify(db, env, settings, booking.id, paid ? 'confirmed' : 'booking_received');
  await audit(db, user.id, 'admin_created', booking.id);
  return db.prepare('SELECT * FROM bookings WHERE id = ?').bind(booking.id).first();
}

// ---------------------------------------------------------------------------
// Scheduled jobs (every 15 minutes)

export async function runScheduled(db, env, settings) {
  await releaseExpired(db, env, settings);
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();

  if (settings.email_reminder_24h) {
    const { results } = await db
      .prepare("SELECT id FROM bookings WHERE status = 'confirmed' AND reminder_24h_sent_at IS NULL AND start_at > ? AND start_at <= ? AND (confirmed_at IS NULL OR confirmed_at < ?)")
      .bind(iso(now + 3 * 3600000), iso(now + 24 * 3600000), iso(now - 3600000)).all();
    for (const r of results) {
      const claim = await db.prepare('UPDATE bookings SET reminder_24h_sent_at = ? WHERE id = ? AND reminder_24h_sent_at IS NULL').bind(nowIso(), r.id).run();
      if (claim.meta?.changes) await notify(db, env, settings, r.id, 'reminder_24h');
    }
  }
  if (settings.email_reminder_2h) {
    const { results } = await db
      .prepare("SELECT id FROM bookings WHERE status = 'confirmed' AND reminder_2h_sent_at IS NULL AND start_at > ? AND start_at <= ?")
      .bind(iso(now + 15 * 60000), iso(now + 2 * 3600000)).all();
    for (const r of results) {
      const claim = await db.prepare('UPDATE bookings SET reminder_2h_sent_at = ? WHERE id = ? AND reminder_2h_sent_at IS NULL').bind(nowIso(), r.id).run();
      if (claim.meta?.changes) await notify(db, env, settings, r.id, 'reminder_2h');
    }
  }
  // Mark past confirmed appointments as completed, then thank-you
  const { results: done } = await db.prepare("SELECT id FROM bookings WHERE status = 'confirmed' AND end_at < ?").bind(iso(now - 2 * 3600000)).all();
  for (const r of done) {
    const claim = await db.prepare("UPDATE bookings SET status = 'completed', updated_at = ? WHERE id = ? AND status = 'confirmed'").bind(nowIso(), r.id).run();
    if (!claim.meta?.changes) continue;
    if (settings.email_thank_you) {
      await db.prepare('UPDATE bookings SET thankyou_sent_at = ? WHERE id = ?').bind(nowIso(), r.id).run();
      await notify(db, env, settings, r.id, 'thank_you');
    }
  }
  if (settings.email_feedback) {
    const { results } = await db
      .prepare("SELECT id FROM bookings WHERE status = 'completed' AND feedback_sent_at IS NULL AND end_at < ? AND end_at > ?")
      .bind(iso(now - settings.feedback_delay_hours * 3600000), iso(now - (settings.feedback_delay_hours + 72) * 3600000)).all();
    for (const r of results) {
      const claim = await db.prepare('UPDATE bookings SET feedback_sent_at = ? WHERE id = ? AND feedback_sent_at IS NULL').bind(nowIso(), r.id).run();
      if (claim.meta?.changes) await notify(db, env, settings, r.id, 'feedback_request');
    }
  }
  await applyRetention(db, settings);
  await db.prepare('DELETE FROM admin_sessions WHERE expires_at < ?').bind(nowIso()).run();
  await db.prepare('DELETE FROM rate_limits WHERE window_start < ?').bind(Math.floor(now / 1000) - 86400).run();
}

export async function anonymizeCustomer(db, customerId) {
  const now = nowIso();
  await db.batch([
    db.prepare(`UPDATE customers SET email = 'deleted-' || id || '@deleted.invalid', first_name = 'Deleted', last_name = 'customer', phone = '', admin_note = '', anonymized_at = ?, updated_at = ? WHERE id = ?`).bind(now, now, customerId),
    db.prepare("UPDATE bookings SET intentions = '[]', admin_note = '', manage_salt = NULL WHERE customer_id = ?").bind(customerId),
  ]);
}

async function applyRetention(db, settings) {
  const cutoff = new Date(Date.now() - settings.retention_months * 30.44 * 86400000).toISOString();
  const { results } = await db
    .prepare(`SELECT c.id FROM customers c WHERE c.anonymized_at IS NULL AND c.created_at < ?
              AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.customer_id = c.id AND (b.end_at > ? OR b.status IN ('pending_payment','held')))
              LIMIT 50`)
    .bind(cutoff, cutoff).all();
  for (const r of results) await anonymizeCustomer(db, r.id);
}

export { computeSlots, ACTIVE_STATUSES, zurichParts, base64url };
