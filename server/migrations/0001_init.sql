-- The Safe Place booking system: initial schema (SQLite / Cloudflare D1)
-- All timestamps are stored as UTC ISO-8601 strings ("2026-12-10T08:00:00.000Z").
-- Money is stored in Swiss centimes (integer), currency CHF.

CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL            -- JSON encoded
);

-- Hosts: today only Flóra. Prepared for additional hosts later.
CREATE TABLE hosts (
  id         INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  active     INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE admin_users (
  id              INTEGER PRIMARY KEY,
  email           TEXT NOT NULL UNIQUE,
  name            TEXT NOT NULL,
  password_hash   TEXT NOT NULL,
  role            TEXT NOT NULL DEFAULT 'owner' CHECK (role IN ('owner','host')),
  host_id         INTEGER REFERENCES hosts(id),
  active          INTEGER NOT NULL DEFAULT 1,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until    TEXT,
  last_login_at   TEXT,
  created_at      TEXT NOT NULL
);

CREATE TABLE admin_sessions (
  id         TEXT PRIMARY KEY,   -- SHA-256 of the session token (the token itself is never stored)
  user_id    INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE formats (
  key         TEXT PRIMARY KEY,  -- in_person | online | walk_talk
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  location    TEXT NOT NULL DEFAULT '',  -- shown only after booking
  enabled     INTEGER NOT NULL DEFAULT 1,
  sort_order  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE appointment_types (
  id                INTEGER PRIMARY KEY,
  slug              TEXT NOT NULL UNIQUE,
  name              TEXT NOT NULL,
  short_description TEXT NOT NULL DEFAULT '',
  description       TEXT NOT NULL DEFAULT '',
  duration_min      INTEGER NOT NULL CHECK (duration_min BETWEEN 15 AND 480),
  sessions_count    INTEGER NOT NULL DEFAULT 1 CHECK (sessions_count BETWEEN 1 AND 20),
  price_cents       INTEGER NOT NULL CHECK (price_cents >= 0),
  once_per_customer INTEGER NOT NULL DEFAULT 0,
  formats           TEXT NOT NULL DEFAULT '["in_person","online","walk_talk"]', -- JSON array
  kind              TEXT NOT NULL DEFAULT 'private', -- future: group, workshop, corporate
  capacity          INTEGER NOT NULL DEFAULT 1,
  twint_link        TEXT NOT NULL DEFAULT '',
  badge             TEXT NOT NULL DEFAULT '',
  active            INTEGER NOT NULL DEFAULT 1,
  sort_order        INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

-- Weekly opening hours. weekday: 1 = Monday … 7 = Sunday. Times are Europe/Zurich wall-clock.
-- appointment_type_id / format_key NULL = applies to all. The most specific matching set wins.
CREATE TABLE availability_rules (
  id                  INTEGER PRIMARY KEY,
  host_id             INTEGER NOT NULL DEFAULT 1 REFERENCES hosts(id),
  weekday             INTEGER NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  start_time          TEXT NOT NULL,  -- HH:MM
  end_time            TEXT NOT NULL,  -- HH:MM
  appointment_type_id INTEGER REFERENCES appointment_types(id) ON DELETE CASCADE,
  format_key          TEXT REFERENCES formats(key),
  created_at          TEXT NOT NULL
);

-- Holidays, days off and individual blocked periods.
CREATE TABLE blocked_periods (
  id         INTEGER PRIMARY KEY,
  host_id    INTEGER NOT NULL DEFAULT 1 REFERENCES hosts(id),
  start_at   TEXT NOT NULL,
  end_at     TEXT NOT NULL,
  reason     TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE customers (
  id            INTEGER PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,    -- lower-cased
  first_name    TEXT NOT NULL,
  last_name     TEXT NOT NULL,
  phone         TEXT NOT NULL DEFAULT '',
  language      TEXT NOT NULL DEFAULT 'en',
  admin_note    TEXT NOT NULL DEFAULT '', -- practical notes only, never conversation content
  anonymized_at TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

-- Multi-session packages (e.g. Ongoing Connection, 3 × 60 min)
CREATE TABLE packages (
  id                  INTEGER PRIMARY KEY,
  customer_id         INTEGER NOT NULL REFERENCES customers(id),
  appointment_type_id INTEGER NOT NULL REFERENCES appointment_types(id),
  sessions_total      INTEGER NOT NULL,
  status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled','completed')),
  expires_at          TEXT,
  created_at          TEXT NOT NULL
);

CREATE TABLE bookings (
  id                  INTEGER PRIMARY KEY,
  reference           TEXT UNIQUE,                 -- e.g. SP-7K3M9Q (set when the hold becomes a booking)
  hold_token_hash     TEXT UNIQUE,
  manage_salt         TEXT,                        -- secret salt for the booking-management link (rotating it revokes the link)
  customer_id         INTEGER REFERENCES customers(id),
  appointment_type_id INTEGER NOT NULL REFERENCES appointment_types(id),
  host_id             INTEGER NOT NULL DEFAULT 1 REFERENCES hosts(id),
  package_id          INTEGER REFERENCES packages(id),
  format_key          TEXT NOT NULL REFERENCES formats(key),
  start_at            TEXT NOT NULL,
  end_at              TEXT NOT NULL,
  duration_min        INTEGER NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('held','pending_payment','confirmed','completed','cancelled','expired','no_show')),
  payment_status      TEXT NOT NULL DEFAULT 'pending' CHECK (payment_status IN ('pending','paid','cancelled','refunded','expired')),
  payment_method      TEXT NOT NULL DEFAULT 'bank_transfer', -- bank_transfer | twint | stripe | cash | package | other
  price_cents         INTEGER NOT NULL DEFAULT 0,
  discount_cents      INTEGER NOT NULL DEFAULT 0,
  total_cents         INTEGER NOT NULL DEFAULT 0,
  promo_code          TEXT,                        -- future: promotional codes / vouchers
  payment_reference   TEXT UNIQUE,                 -- structured creditor reference for bank transfer
  twint_link          TEXT NOT NULL DEFAULT '',
  stripe_session_id   TEXT,
  intentions          TEXT NOT NULL DEFAULT '[]',  -- JSON array of option keys (no free text)
  language            TEXT NOT NULL DEFAULT 'en',
  source              TEXT NOT NULL DEFAULT 'website',
  hold_expires_at     TEXT,
  payment_due_at      TEXT,
  terms_accepted_at   TEXT,
  nonclinical_ack_at  TEXT,
  policy_snapshot     TEXT,                        -- cancellation policy as accepted
  gcal_event_id       TEXT,
  confirmed_at        TEXT,
  cancelled_at        TEXT,
  cancelled_by        TEXT,
  cancel_reason       TEXT,
  late_cancellation   INTEGER NOT NULL DEFAULT 0,
  reminder_24h_sent_at TEXT,
  reminder_2h_sent_at  TEXT,
  thankyou_sent_at     TEXT,
  feedback_sent_at     TEXT,
  admin_note          TEXT NOT NULL DEFAULT '',
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);
CREATE INDEX idx_bookings_start ON bookings(start_at);
CREATE INDEX idx_bookings_status ON bookings(status);
CREATE INDEX idx_bookings_customer ON bookings(customer_id);

-- Database-level double-booking protection: every booking (including its break afterwards)
-- claims 5-minute units of a host's time. The primary key makes overlapping claims impossible.
CREATE TABLE slot_locks (
  host_id    INTEGER NOT NULL,
  unit       INTEGER NOT NULL,   -- floor(epoch_ms / 300000)
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  PRIMARY KEY (host_id, unit)
);
CREATE INDEX idx_slot_locks_booking ON slot_locks(booking_id);

CREATE TABLE payments (
  id             INTEGER PRIMARY KEY,
  booking_id     INTEGER REFERENCES bookings(id),
  kind           TEXT NOT NULL CHECK (kind IN ('payment','refund')),
  method         TEXT NOT NULL,
  amount_cents   INTEGER NOT NULL CHECK (amount_cents >= 0),
  fee_cents      INTEGER NOT NULL DEFAULT 0,
  external_id    TEXT,
  note           TEXT NOT NULL DEFAULT '',
  recorded_by    TEXT NOT NULL,
  paid_at        TEXT NOT NULL,
  created_at     TEXT NOT NULL
);
-- A booking can only be marked as paid once (protects against duplicate confirmations).
CREATE UNIQUE INDEX uq_payment_once ON payments(booking_id) WHERE kind = 'payment';
CREATE UNIQUE INDEX uq_payment_external ON payments(method, external_id) WHERE external_id IS NOT NULL;

CREATE TABLE email_log (
  id         INTEGER PRIMARY KEY,
  booking_id INTEGER,
  template   TEXT NOT NULL,
  status     TEXT NOT NULL,
  error      TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE audit_log (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER,
  action     TEXT NOT NULL,
  booking_id INTEGER,
  detail     TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE rate_limits (
  key          TEXT PRIMARY KEY,
  count        INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);

-- Seed data -----------------------------------------------------------------
INSERT INTO hosts (id, name, created_at) VALUES (1, 'Flóra', '2026-12-10T00:00:00.000Z');

INSERT INTO formats (key, name, description, location, enabled, sort_order) VALUES
 ('in_person', 'In person in Zürich', 'A calm, private setting in Zürich.', 'Exact address shared in your confirmation email.', 1, 1),
 ('online', 'Online video conversation', 'From wherever you feel most comfortable.', 'A private video link is sent with your confirmation.', 1, 2),
 ('walk_talk', 'Walk & Talk in Zürich', 'A conversation in motion, outdoors in Zürich.', 'Meeting point shared in your confirmation email.', 1, 3);

INSERT INTO appointment_types (slug, name, short_description, description, duration_min, sessions_count, price_cents, once_per_customer, badge, sort_order, created_at, updated_at) VALUES
 ('introductory', 'Introductory Experience', 'A gentle first meeting to get to know each other and see how this space can support you.', '', 60, 1, 4900, 1, 'First time only', 1, '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z'),
 ('personal', 'Personal Experience', 'An hour that is entirely yours: to be heard, to reflect and to see things from a fresh angle.', '', 60, 1, 7900, 0, '', 2, '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z'),
 ('extended', 'Extended Experience', 'More time and space to slow down, go deeper and leave with real clarity.', '', 90, 1, 10900, 0, '', 3, '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z'),
 ('ongoing', 'Ongoing Connection', 'Three conversations at your own rhythm, for continuity and gentle progress over time.', '', 60, 3, 19700, 0, '3 sessions', 4, '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z');

-- Default weekly availability (editable in the admin): Tue–Thu 10:00–18:00, Sat 10:00–14:00
INSERT INTO availability_rules (weekday, start_time, end_time, created_at) VALUES
 (2, '10:00', '18:00', '2026-12-10T00:00:00.000Z'),
 (3, '10:00', '18:00', '2026-12-10T00:00:00.000Z'),
 (4, '10:00', '18:00', '2026-12-10T00:00:00.000Z'),
 (6, '10:00', '14:00', '2026-12-10T00:00:00.000Z');
