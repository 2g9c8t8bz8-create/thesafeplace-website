// Optional card payments through Stripe Checkout (DISABLED by default).
// Stripe charges a percentage per payment, so it is only switched on when Flóra decides to.
// To enable: set secrets STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET, add a webhook in Stripe
// pointing to https://<your-domain>/api/webhooks/stripe (event: checkout.session.completed),
// then tick "Card payments" in Admin → Settings.
import { HttpError, hmacSha256Hex, timingSafeEqual } from '../util.js';
import { baseUrl, manageToken, confirmPayment } from '../booking.js';

export async function createCheckoutSession(db, env, settings, bookingId) {
  if (!env.STRIPE_SECRET_KEY) throw new HttpError(400, 'Card payments are not available.', 'stripe_off');
  const b = await db.prepare('SELECT b.*, t.name AS type_name, c.email FROM bookings b JOIN appointment_types t ON t.id = b.appointment_type_id JOIN customers c ON c.id = b.customer_id WHERE b.id = ?').bind(bookingId).first();
  const token = await manageToken(env, b);
  const base = baseUrl(env, settings);
  const form = new URLSearchParams({
    mode: 'payment',
    customer_email: b.email,
    client_reference_id: String(b.id),
    'metadata[booking_id]': String(b.id),
    'metadata[reference]': b.reference,
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': 'chf',
    'line_items[0][price_data][unit_amount]': String(b.total_cents),
    'line_items[0][price_data][product_data][name]': `The Safe Place · ${b.type_name}`,
    success_url: `${base}/manage.html#${token}`,
    cancel_url: `${base}/manage.html#${token}`,
    expires_at: String(Math.floor(Date.now() / 1000) + 3600),
  });
  const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: form,
  });
  const data = await res.json();
  if (!res.ok) throw new HttpError(502, 'Card payment could not be started. Please choose bank transfer instead.', 'stripe_error');
  await db.prepare('UPDATE bookings SET stripe_session_id = ? WHERE id = ?').bind(data.id, b.id).run();
  return data.url;
}

/** Verifies the Stripe-Signature header (v1 scheme, 5-minute tolerance). */
async function verifySignature(env, payload, header) {
  if (!env.STRIPE_WEBHOOK_SECRET || !header) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=')));
  const t = Number(parts.t);
  if (!t || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const expected = await hmacSha256Hex(env.STRIPE_WEBHOOK_SECRET, `${t}.${payload}`);
  return header.split(',').filter((p) => p.startsWith('v1=')).some((p) => timingSafeEqual(p.slice(3), expected));
}

export async function handleStripeWebhook(db, env, settings, request) {
  const payload = await request.text();
  if (!(await verifySignature(env, payload, request.headers.get('stripe-signature')))) throw new HttpError(400, 'Invalid signature', 'bad_signature');
  const event = JSON.parse(payload);
  if (event.type === 'checkout.session.completed' && event.data.object.payment_status === 'paid') {
    const s = event.data.object;
    const bookingId = Number(s.metadata?.booking_id);
    const booking = await db.prepare('SELECT * FROM bookings WHERE id = ? AND stripe_session_id = ?').bind(bookingId, s.id).first();
    if (booking && booking.payment_status !== 'paid') {
      // Stripe's fee is not in this event; it can be added later in the admin.
      await confirmPayment(db, env, settings, bookingId, { method: 'stripe', amountCents: s.amount_total, externalId: s.payment_intent || s.id, recordedBy: 'stripe' });
    }
  }
  return { received: true };
}
