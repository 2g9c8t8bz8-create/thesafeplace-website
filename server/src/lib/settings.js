// Configurable settings. Defaults live here; anything changed in the admin is stored in the
// `settings` table and overrides the default.

export const DEFAULT_SETTINGS = {
  // Business identity (also used as the creditor on Swiss QR bills)
  business_name: 'The Safe Place',
  contact_email: 'hello@thesafeplace.eu',
  admin_notify_email: 'hello@thesafeplace.eu',
  site_url: 'https://thesafeplace.eu',

  // Scheduling
  slot_interval_min: 30,          // how often a start time is offered
  buffer_min: 15,                 // break after every appointment
  min_notice_hours: 24,           // minimum advance booking notice
  max_advance_days: 60,           // how far ahead people can book
  max_daily_appointments: 4,      // per host and day
  hold_minutes: 15,               // slot reserved while someone completes checkout

  // Payments
  currency: 'CHF',
  bank_enabled: true,
  bank_account_holder: '',
  bank_iban: '',
  bank_name: '',
  creditor_street: '',
  creditor_building: '',
  creditor_postcode: '',
  creditor_town: 'Zürich',
  creditor_country: 'CH',
  payment_window_hours: 72,       // time to pay after booking …
  payment_before_start_hours: 12, // … but at the latest this many hours before the appointment
  auto_expire_unpaid: true,       // release the slot when unpaid by the due time
  twint_enabled: false,
  twint_instructions: 'You will receive a TWINT payment link from The Safe Place. Once your payment arrives, we confirm your appointment.',
  stripe_enabled: false,          // also needs STRIPE_SECRET_KEY + STRIPE_WEBHOOK_SECRET

  // Cancellation policy
  free_cancel_hours: 24,
  late_cancel_fee_percent: 50,
  allow_online_late_cancel: true,
  cancellation_policy_text:
    'You can cancel or reschedule free of charge up to 24 hours before your appointment, using the link in your confirmation email. For cancellations later than 24 hours before the appointment, a fee of 50% of the booked amount may apply. If The Safe Place needs to cancel, you receive a full refund or can reschedule free of charge.',

  // Emails
  email_reminder_24h: true,
  email_reminder_2h: false,
  email_thank_you: true,
  email_feedback: false,
  feedback_delay_hours: 48,
  location_in_person: '',        // exact address, only shared in confirmation emails
  location_walk_talk: '',        // meeting point
  online_meeting_info: 'We will send you a private video link before your appointment.',

  // Privacy
  retention_months: 24,          // anonymise customers this long after their last appointment

  // Google Calendar (needs GOOGLE_SERVICE_ACCOUNT_JSON secret)
  gcal_enabled: false,
  gcal_calendar_id: '',
};

// Keys that hold numbers / booleans, for validation of admin input
const NUMBER_KEYS = new Set([
  'slot_interval_min', 'buffer_min', 'min_notice_hours', 'max_advance_days', 'max_daily_appointments', 'hold_minutes',
  'payment_window_hours', 'payment_before_start_hours', 'free_cancel_hours', 'late_cancel_fee_percent', 'feedback_delay_hours', 'retention_months',
]);
const NUMBER_LIMITS = {
  slot_interval_min: [5, 240], buffer_min: [0, 240], min_notice_hours: [0, 720], max_advance_days: [1, 365], max_daily_appointments: [1, 50],
  hold_minutes: [5, 60], payment_window_hours: [1, 720], payment_before_start_hours: [0, 168], free_cancel_hours: [0, 720],
  late_cancel_fee_percent: [0, 100], feedback_delay_hours: [1, 720], retention_months: [6, 240],
};

export async function loadSettings(db) {
  const { results } = await db.prepare('SELECT key, value FROM settings').all();
  const s = { ...DEFAULT_SETTINGS };
  for (const row of results) {
    if (row.key in DEFAULT_SETTINGS) {
      try {
        s[row.key] = JSON.parse(row.value);
      } catch {
        /* ignore corrupt value */
      }
    }
  }
  return s;
}

export function validateSettingsPatch(patch) {
  const out = {};
  for (const [key, raw] of Object.entries(patch || {})) {
    if (!(key in DEFAULT_SETTINGS)) continue;
    const def = DEFAULT_SETTINGS[key];
    let v;
    if (NUMBER_KEYS.has(key)) {
      v = Number(raw);
      const [min, max] = NUMBER_LIMITS[key];
      if (!Number.isFinite(v) || v < min || v > max) throw new Error(`${key} must be between ${min} and ${max}`);
      v = Math.round(v);
    } else if (typeof def === 'boolean') {
      v = raw === true || raw === 'true' || raw === 1 || raw === '1';
    } else {
      v = String(raw ?? '').slice(0, 2000).trim();
    }
    if (key === 'bank_iban' && v) {
      v = v.replace(/\s+/g, '').toUpperCase();
      if (!isValidIban(v)) throw new Error('The IBAN does not look valid. Please check it.');
    }
    if (key === 'slot_interval_min' && v % 5 !== 0) throw new Error('Slot interval must be a multiple of 5 minutes');
    out[key] = v;
  }
  return out;
}

export async function saveSettings(db, patch) {
  const stmts = Object.entries(patch).map(([k, v]) =>
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(k, JSON.stringify(v))
  );
  if (stmts.length) await db.batch(stmts);
}

export function isValidIban(iban) {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(iban)) return false;
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  const digits = rearranged.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rem = 0;
  for (const ch of digits) rem = (rem * 10 + Number(ch)) % 97;
  return rem === 1;
}

export function formatIban(iban) {
  return (iban || '').replace(/(.{4})/g, '$1 ').trim();
}
