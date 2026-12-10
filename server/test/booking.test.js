// End-to-end tests of the booking API against an in-memory SQLite database.
// Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeD1 } from '../src/db-node.js';
import { handleApi, handleScheduled } from '../src/app.js';
import { devOutbox } from '../src/lib/email.js';
import { creditorReference, isValidCreditorReference, qrReference, qrPayload } from '../src/lib/qrbill.js';
import { zurichToUtc, zurichParts, addDays, todayInZurich } from '../src/lib/time.js';
import { isValidIban } from '../src/lib/settings.js';

const here = dirname(fileURLToPath(import.meta.url));
const env = { LINK_SECRET: 'test-secret-0123456789-0123456789-abcdef', ADMIN_SETUP_TOKEN: 'setup-123', PUBLIC_BASE_URL: 'https://example.test', DEV_OUTBOX: '1' };

function makeDb() {
  const db = new NodeD1(':memory:');
  db.migrate(join(here, '../migrations'));
  return db;
}

let cookie = '';
async function call(db, method, path, body, { ip = '1.1.1.1', withCookie = true } = {}) {
  const headers = { 'cf-connecting-ip': ip, origin: 'https://example.test' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (withCookie && cookie) headers.cookie = cookie;
  const res = await handleApi(new Request(`https://example.test${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined }), env, db);
  const sc = res.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  const ct = res.headers.get('content-type') || '';
  return { status: res.status, data: ct.includes('json') ? await res.json() : await res.text() };
}

function nextWeekday(wd) {
  // first date >= today + 3 days that falls on ISO weekday wd
  let d = addDays(todayInZurich(), 3);
  for (let i = 0; i < 8; i++, d = addDays(d, 1)) {
    const w = new Date(d + 'T12:00:00Z').getUTCDay() || 7;
    if (w === wd) return d;
  }
}

async function slotsFor(db, type, format, date) {
  const r = await call(db, 'GET', `/api/public/availability?type=${type}&format=${format}&month=${date.slice(0, 7)}`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.dates[date] || [];
}

const person = (email, extra = {}) => ({ firstName: 'Anna', lastName: 'Muster', email, phone: '+41 79 123 45 67', language: 'en', intentions: ['heard', 'clarity'], paymentMethod: 'bank_transfer', acceptTerms: true, ackNonclinical: true, ...extra });

test('time zone conversion handles winter and summer time', () => {
  assert.equal(zurichToUtc('2026-01-15', '10:00').toISOString(), '2026-01-15T09:00:00.000Z');
  assert.equal(zurichToUtc('2026-07-15', '10:00').toISOString(), '2026-07-15T08:00:00.000Z');
  assert.equal(zurichToUtc('2026-03-29', '10:00').toISOString(), '2026-03-29T08:00:00.000Z'); // DST start day
  assert.equal(zurichParts('2026-10-25T09:00:00Z').time, '10:00'); // DST end day
});

test('payment references and IBAN validation', () => {
  const rf = creditorReference('SP7K3M9Q');
  assert.ok(isValidCreditorReference(rf), rf);
  assert.ok(isValidCreditorReference('RF18539007547034'));
  assert.equal(qrReference('21000000000313947143000901'), '210000000003139471430009017');
  assert.ok(isValidIban('CH9300762011623852957'));
  assert.ok(!isValidIban('CH9300762011623852958'));
});

test('QR bill payload follows the SPC 0200 layout', () => {
  const settings = { bank_iban: 'CH9300762011623852957', bank_account_holder: 'Flóra Example', creditor_street: 'Bahnhofstrasse', creditor_building: '1', creditor_postcode: '8001', creditor_town: 'Zürich', creditor_country: 'CH' };
  const lines = qrPayload(settings, { id: 1, total_cents: 4900, payment_reference: creditorReference('SPABCDEF') }, 'SP-ABCDEF').split('\r\n');
  assert.equal(lines.length, 31);
  assert.deepEqual(lines.slice(0, 4), ['SPC', '0200', '1', 'CH9300762011623852957']);
  assert.equal(lines[18], '49.00');
  assert.equal(lines[19], 'CHF');
  assert.equal(lines[27], 'SCOR');
  assert.equal(lines[30], 'EPD');
});

test('full booking journey, double-booking protection, payments, rescheduling and cancellation', async () => {
  const db = makeDb();
  cookie = '';
  const date = nextWeekday(2); // a Tuesday (default availability 10:00–18:00)
  const slots = await slotsFor(db, 'personal', 'online', date);
  assert.ok(slots.length > 5, 'should have slots on Tuesday');
  const slot = slots.find((s) => s.time === '10:00');
  assert.ok(slot);

  // 1. Hold the slot
  const hold = await call(db, 'POST', '/api/public/holds', { type: 'personal', format: 'online', start: slot.start });
  assert.equal(hold.status, 201, JSON.stringify(hold.data));

  // The same slot (and overlapping ones, including the 15 min break) disappear for everyone else
  const after = await slotsFor(db, 'personal', 'online', date);
  assert.ok(!after.some((s) => ['10:00', '10:30', '11:00'].includes(s.time)), 'overlapping slots are hidden');
  assert.ok(after.some((s) => s.time === '11:30'), '11:30 is free after 60 min + 15 min break');
  const clash = await call(db, 'POST', '/api/public/holds', { type: 'personal', format: 'online', start: slot.start }, { ip: '2.2.2.2' });
  assert.equal(clash.status, 409);

  // Database-level protection even if the availability check is bypassed
  await assert.rejects(
    db.prepare("WITH RECURSIVE u(x) AS (SELECT ? UNION ALL SELECT x+1 FROM u WHERE x < ?) INSERT INTO slot_locks (host_id, unit, booking_id) SELECT 1, x, 1 FROM u")
      .bind(Math.floor(new Date(slot.start).getTime() / 300000), Math.floor(new Date(slot.start).getTime() / 300000) + 2).run(),
    /UNIQUE/
  );

  // 2. Complete the booking
  const missingTerms = await call(db, 'POST', '/api/public/bookings', { ...person('anna@example.com'), acceptTerms: false, holdToken: hold.data.holdToken });
  assert.equal(missingTerms.status, 400);
  const booked = await call(db, 'POST', '/api/public/bookings', { ...person('Anna@Example.com'), holdToken: hold.data.holdToken });
  assert.equal(booked.status, 201, JSON.stringify(booked.data));
  const b = booked.data.booking;
  assert.equal(b.status, 'pending_payment');
  assert.equal(b.paymentStatus, 'pending');
  assert.equal(b.total, 'CHF 79');
  assert.match(b.reference, /^SP-[A-Z0-9]{6}$/);
  const token = booked.data.token;
  assert.ok(devOutbox.some((m) => m.template === 'booking_received' && m.to === 'anna@example.com'));
  assert.ok(devOutbox.some((m) => m.template === 'admin_new_booking'));

  // The hold token cannot be reused
  const reuse = await call(db, 'POST', '/api/public/bookings', { ...person('other@example.com'), holdToken: hold.data.holdToken });
  assert.equal(reuse.status, 410);

  // 3. Manage link works, a tampered one does not
  const mg = await call(db, 'POST', '/api/manage/get', { token });
  assert.equal(mg.status, 200);
  assert.equal(mg.data.booking.reference, b.reference);
  const bad = await call(db, 'POST', '/api/manage/get', { token: token.slice(0, -2) + 'aa' });
  assert.equal(bad.status, 404);

  // Invoice page renders
  const inv = await call(db, 'GET', `/api/invoice/${token}`);
  assert.equal(inv.status, 200);
  assert.match(inv.data, /Invoice SP-/);

  // 4. Admin setup + login
  assert.equal((await call(db, 'POST', '/api/admin/setup', { setupToken: 'wrong', email: 'flora@example.com', name: 'Flóra', password: 'a-very-long-password' })).status, 403);
  const setup = await call(db, 'POST', '/api/admin/setup', { setupToken: 'setup-123', email: 'flora@example.com', name: 'Flóra', password: 'a-very-long-password' });
  assert.equal(setup.status, 201, JSON.stringify(setup.data));
  assert.equal((await call(db, 'POST', '/api/admin/setup', { setupToken: 'setup-123', email: 'x@example.com', name: 'X', password: 'a-very-long-password' })).status, 409);
  const ov = await call(db, 'GET', '/api/admin/overview');
  assert.equal(ov.status, 200);
  assert.equal(ov.data.counts.pending_payments, 1);

  const list = await call(db, 'GET', '/api/admin/bookings');
  const id = list.data.bookings[0].id;

  // Unauthenticated access is refused
  const saved = cookie;
  cookie = '';
  assert.equal((await call(db, 'GET', '/api/admin/bookings')).status, 401);
  cookie = saved;

  // 5. Confirm payment (only once)
  const pay = await call(db, 'POST', `/api/admin/bookings/${id}/confirm-payment`, { method: 'bank_transfer' });
  assert.equal(pay.status, 200, JSON.stringify(pay.data));
  assert.equal(pay.data.booking.status, 'confirmed');
  assert.equal((await call(db, 'POST', `/api/admin/bookings/${id}/confirm-payment`, { method: 'bank_transfer' })).status, 409);
  assert.ok(devOutbox.some((m) => m.template === 'confirmed' && m.attachments.includes('the-safe-place.ics')));

  // 6. Customer reschedules to 14:00 (free, more than 24h ahead)
  const newSlot = (await slotsFor(db, 'personal', 'online', date)).find((s) => s.time === '14:00');
  const rs = await call(db, 'POST', '/api/manage/reschedule', { token, start: newSlot.start });
  assert.equal(rs.status, 200, JSON.stringify(rs.data));
  const freed = await slotsFor(db, 'personal', 'online', date);
  assert.ok(freed.some((s) => s.time === '10:00'), 'old time is released');
  assert.ok(!freed.some((s) => s.time === '14:00'), 'new time is taken');

  // 7. Introductory experience only once per customer
  const introSlot = (await slotsFor(db, 'introductory', 'in_person', date)).find((s) => s.time === '10:00');
  const h1 = await call(db, 'POST', '/api/public/holds', { type: 'introductory', format: 'in_person', start: introSlot.start });
  const intro1 = await call(db, 'POST', '/api/public/bookings', { ...person('ben@example.com'), holdToken: h1.data.holdToken });
  assert.equal(intro1.status, 201);
  const intro2Slot = (await slotsFor(db, 'introductory', 'in_person', date)).find((s) => s.time === '16:00');
  const h2 = await call(db, 'POST', '/api/public/holds', { type: 'introductory', format: 'in_person', start: intro2Slot.start });
  const intro2 = await call(db, 'POST', '/api/public/bookings', { ...person('BEN@example.com'), holdToken: h2.data.holdToken });
  assert.equal(intro2.status, 409);
  assert.equal(intro2.data.code, 'once_per_customer');

  // 8. Max appointments per day (default 4): two booked, one held → after one more the day is full
  await call(db, 'POST', '/api/public/holds/release', { holdToken: h2.data.holdToken });
  const s3 = (await slotsFor(db, 'personal', 'online', date)).find((s) => s.time === '16:00');
  const h3 = await call(db, 'POST', '/api/public/holds', { type: 'personal', format: 'online', start: s3.start });
  assert.equal(h3.status, 201);
  const s4 = (await slotsFor(db, 'personal', 'online', date))[0];
  const h4 = await call(db, 'POST', '/api/public/holds', { type: 'personal', format: 'online', start: s4.start });
  assert.equal(h4.status, 201);
  assert.equal((await slotsFor(db, 'personal', 'online', date)).length, 0, 'day is full');

  // 9. Customer cancels → slot released, cancellation e-mail
  const cancel = await call(db, 'POST', '/api/manage/cancel', { token });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.data));
  assert.equal(cancel.data.booking.status, 'cancelled');
  assert.ok(devOutbox.some((m) => m.template === 'cancelled'));

  // 10. Refund the paid, cancelled booking; revenue tracks it separately
  assert.equal((await call(db, 'POST', `/api/admin/bookings/${id}/refund`, { amount: 100 })).status, 400);
  assert.equal((await call(db, 'POST', `/api/admin/bookings/${id}/refund`, { amount: 79 })).status, 200);
  const pays = await call(db, 'GET', '/api/admin/payments');
  const cur = pays.data.revenue.at(-1);
  assert.equal(cur.gross, 7900);
  assert.equal(cur.refunds, 7900);
  assert.equal(cur.net, 0);

  // 11. CSV export
  const csv = await call(db, 'GET', '/api/admin/export/bookings.csv');
  assert.equal(csv.status, 200);
  assert.match(csv.data, /Reference,Date,Time/);
});

test('holds expire and unpaid bookings expire after the payment deadline', async () => {
  const db = makeDb();
  const date = nextWeekday(3);
  const slot = (await slotsFor(db, 'personal', 'in_person', date))[0];
  const hold = await call(db, 'POST', '/api/public/holds', { type: 'personal', format: 'in_person', start: slot.start }, { ip: '3.3.3.3' });
  assert.equal(hold.status, 201);
  // Simulate time passing
  await db.prepare("UPDATE bookings SET hold_expires_at = '2000-01-01T00:00:00.000Z'").run();
  const again = await slotsFor(db, 'personal', 'in_person', date);
  assert.equal(again[0].start, slot.start, 'expired hold released');
  const late = await call(db, 'POST', '/api/public/bookings', { ...person('c@example.com'), holdToken: hold.data.holdToken }, { ip: '3.3.3.3' });
  assert.equal(late.status, 410);

  const hold2 = await call(db, 'POST', '/api/public/holds', { type: 'personal', format: 'in_person', start: slot.start }, { ip: '3.3.3.3' });
  const ok = await call(db, 'POST', '/api/public/bookings', { ...person('c@example.com'), holdToken: hold2.data.holdToken }, { ip: '3.3.3.3' });
  assert.equal(ok.status, 201);
  await db.prepare("UPDATE bookings SET payment_due_at = '2000-01-01T00:00:00.000Z'").run();
  await handleScheduled(env, db);
  const row = await db.prepare('SELECT status, payment_status FROM bookings').first();
  assert.deepEqual(row, { status: 'expired', payment_status: 'expired' });
  const free = await slotsFor(db, 'personal', 'in_person', date);
  assert.equal(free[0].start, slot.start, 'slot released after expiry');
});

test('package: three sessions, the next two booked from the manage link without payment', async () => {
  const db = makeDb();
  cookie = '';
  const date = nextWeekday(4);
  const slots = await slotsFor(db, 'ongoing', 'online', date);
  const hold = await call(db, 'POST', '/api/public/holds', { type: 'ongoing', format: 'online', start: slots[0].start }, { ip: '4.4.4.4' });
  const booked = await call(db, 'POST', '/api/public/bookings', { ...person('d@example.com'), holdToken: hold.data.holdToken }, { ip: '4.4.4.4' });
  assert.equal(booked.status, 201);
  assert.equal(booked.data.booking.total, 'CHF 197');
  assert.equal(booked.data.booking.package.remaining, 2);
  const token = booked.data.token;

  // Not before the package is paid
  const nextSlot = (await call(db, 'POST', '/api/manage/availability', { token, month: date.slice(0, 7), purpose: 'package' }, { ip: '4.4.4.4' })).data.dates[date].at(-1);
  const early = await call(db, 'POST', '/api/manage/package-hold', { token, format: 'online', start: nextSlot.start }, { ip: '4.4.4.4' });
  assert.equal(early.status, 409);

  await call(db, 'POST', '/api/admin/setup', { setupToken: 'setup-123', email: 'flora@example.com', name: 'Flóra', password: 'a-very-long-password' });
  const id = (await call(db, 'GET', '/api/admin/bookings')).data.bookings[0].id;
  assert.equal((await call(db, 'POST', `/api/admin/bookings/${id}/confirm-payment`, { method: 'twint', fee: 2.04 })).status, 200);

  const h = await call(db, 'POST', '/api/manage/package-hold', { token, format: 'online', start: nextSlot.start }, { ip: '4.4.4.4' });
  assert.equal(h.status, 201, JSON.stringify(h.data));
  const s2 = await call(db, 'POST', '/api/manage/package-book', { token, holdToken: h.data.holdToken }, { ip: '4.4.4.4' });
  assert.equal(s2.status, 201, JSON.stringify(s2.data));
  assert.equal(s2.data.booking.status, 'confirmed');
  assert.equal(s2.data.booking.paymentMethod, 'package');
  const info = await call(db, 'POST', '/api/manage/get', { token }, { ip: '4.4.4.4' });
  assert.equal(info.data.booking.package.remaining, 1);

  const rev = (await call(db, 'GET', '/api/admin/payments')).data.revenue.at(-1);
  assert.equal(rev.gross, 19700);
  assert.equal(rev.fees, 204);
});

test('admin can block time, change availability and manage experiences', async () => {
  const db = makeDb();
  cookie = '';
  await call(db, 'POST', '/api/admin/setup', { setupToken: 'setup-123', email: 'flora@example.com', name: 'Flóra', password: 'a-very-long-password' });
  const date = nextWeekday(2);
  assert.ok((await slotsFor(db, 'personal', 'online', date)).length > 0);
  assert.equal((await call(db, 'POST', '/api/admin/blocked', { startDate: date, allDay: true, reason: 'Holiday' })).status, 201);
  assert.equal((await slotsFor(db, 'personal', 'online', date)).length, 0, 'blocked day has no slots');

  // Walk & Talk only on Saturdays: a format-specific rule overrides the general hours
  const sat = nextWeekday(6);
  const tue2 = addDays(date, 7);
  await call(db, 'POST', '/api/admin/rules', { weekdays: [6], startTime: '09:00', endTime: '12:00', formatKey: 'walk_talk' });
  assert.equal((await slotsFor(db, 'personal', 'walk_talk', tue2)).length, 0);
  const satSlots = await slotsFor(db, 'personal', 'walk_talk', sat);
  assert.equal(satSlots[0].time, '09:00');

  // Deactivate a format and an experience
  const f = await call(db, 'PUT', '/api/admin/formats/walk_talk', { name: 'Walk & Talk in Zürich', description: '', enabled: false });
  assert.equal(f.status, 200);
  const cfg = await call(db, 'GET', '/api/public/config');
  assert.ok(!cfg.data.formats.some((x) => x.key === 'walk_talk'));
  const types = (await call(db, 'GET', '/api/admin/types')).data.types;
  const intro = types.find((t) => t.slug === 'introductory');
  const upd = await call(db, 'PUT', `/api/admin/types/${intro.id}`, { name: intro.name, shortDescription: 'x', durationMin: 60, price: 55, oncePerCustomer: true, formats: ['online'], active: false });
  assert.equal(upd.status, 200);
  const cfg2 = await call(db, 'GET', '/api/public/config');
  assert.ok(!cfg2.data.types.some((t) => t.slug === 'introductory'));

  // Settings validation
  assert.equal((await call(db, 'PUT', '/api/admin/settings', { bank_iban: 'CH00 0000' })).status, 400);
  const s = await call(db, 'PUT', '/api/admin/settings', { bank_iban: 'CH93 0076 2011 6238 5295 7', bank_account_holder: 'Flóra Example', creditor_postcode: '8001', creditor_town: 'Zürich', buffer_min: 30 });
  assert.equal(s.status, 200, JSON.stringify(s.data));
  assert.equal(s.data.settings.bank_iban, 'CH9300762011623852957');

  // Manual booking outside the website
  const m = await call(db, 'POST', '/api/admin/bookings', { firstName: 'Eva', lastName: 'Test', email: 'eva@example.com', typeId: types.find((t) => t.slug === 'extended').id, formatKey: 'in_person', date: tue2, time: '15:00', paymentStatus: 'paid', paymentMethod: 'cash' });
  assert.equal(m.status, 201, JSON.stringify(m.data));
  assert.equal(m.data.booking.status, 'confirmed');
  assert.equal(m.data.booking.payment_status, 'paid');
  // A manual booking at the same time is refused even when ignoring availability
  const dup = await call(db, 'POST', '/api/admin/bookings', { firstName: 'Eva', lastName: 'Test', email: 'eva2@example.com', typeId: types.find((t) => t.slug === 'personal').id, formatKey: 'online', date: tue2, time: '15:30', ignoreAvailability: true });
  assert.equal(dup.status, 409);
});
