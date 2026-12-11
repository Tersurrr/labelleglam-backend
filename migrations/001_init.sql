-- Labelleglam booking backend: initial schema
-- Times are stored as timestamptz (UTC). Local wall-clock values (date, minutes after midnight)
-- are kept alongside for display and day-level limits, in the business timezone from settings.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- One row of business-wide settings
CREATE TABLE settings (
  id                      int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  timezone                text    NOT NULL DEFAULT 'America/New_York',
  slot_interval_min       int     NOT NULL DEFAULT 30  CHECK (slot_interval_min BETWEEN 5 AND 240),
  last_start_before_close_min int NOT NULL DEFAULT 60  CHECK (last_start_before_close_min BETWEEN 0 AND 600),
  min_notice_min          int     NOT NULL DEFAULT 60  CHECK (min_notice_min >= 0),
  max_days_ahead          int     NOT NULL DEFAULT 120 CHECK (max_days_ahead BETWEEN 1 AND 730),
  buffer_min              int     NOT NULL DEFAULT 0   CHECK (buffer_min BETWEEN 0 AND 240),
  slot_capacity           int     NOT NULL DEFAULT 1   CHECK (slot_capacity BETWEEN 1 AND 20),
  max_bookings_per_day    int              DEFAULT NULL CHECK (max_bookings_per_day IS NULL OR max_bookings_per_day > 0),
  max_upcoming_per_phone  int     NOT NULL DEFAULT 3   CHECK (max_upcoming_per_phone > 0),
  cancel_cutoff_hours     int     NOT NULL DEFAULT 24  CHECK (cancel_cutoff_hours >= 0),   -- customers can cancel online until this many hours before
  class_cancel_cutoff_hours int   NOT NULL DEFAULT 48  CHECK (class_cancel_cutoff_hours >= 0),
  after_hours_enabled     boolean NOT NULL DEFAULT true,
  after_hours_start_min   int     NOT NULL DEFAULT 360  CHECK (after_hours_start_min BETWEEN 0 AND 1439),
  after_hours_end_min     int     NOT NULL DEFAULT 1290 CHECK (after_hours_end_min BETWEEN 0 AND 1439),
  after_hours_notice_min  int     NOT NULL DEFAULT 1440 CHECK (after_hours_notice_min >= 0),
  after_hours_fee_cents   int     NOT NULL DEFAULT 4000 CHECK (after_hours_fee_cents >= 0),
  deposit_cents           int     NOT NULL DEFAULT 2500 CHECK (deposit_cents >= 0),
  payment_instructions    text    NOT NULL DEFAULT 'Please send your $25 deposit to secure your appointment. Reply to this message for payment details.',
  retention_days          int     NOT NULL DEFAULT 365 CHECK (retention_days >= 30),
  updated_at              timestamptz NOT NULL DEFAULT now()
);

-- Weekly opening hours (0 = Sunday)
CREATE TABLE working_hours (
  weekday   smallint PRIMARY KEY CHECK (weekday BETWEEN 0 AND 6),
  is_open   boolean NOT NULL DEFAULT true,
  open_min  int NOT NULL CHECK (open_min BETWEEN 0 AND 1439),
  close_min int NOT NULL CHECK (close_min BETWEEN 1 AND 1440),
  CHECK (close_min > open_min)
);

-- Time off, holidays, private events: no bookings may overlap these
CREATE TABLE blocked_periods (
  id         bigserial PRIMARY KEY,
  starts_at  timestamptz NOT NULL,
  ends_at    timestamptz NOT NULL,
  reason     text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);
CREATE INDEX blocked_periods_range ON blocked_periods (starts_at, ends_at);

CREATE TABLE services (
  id           text PRIMARY KEY,               -- matches the website's data-book id, e.g. makeup-2
  category     text NOT NULL CHECK (category IN ('makeup','hair','wigs','lashes','classes')),
  name         text NOT NULL,
  price_cents  int  NOT NULL CHECK (price_cents >= 0),
  duration_min int  NOT NULL CHECK (duration_min BETWEEN 5 AND 720),
  lead_days    int  NOT NULL DEFAULT 0 CHECK (lead_days >= 0),
  max_people   int  NOT NULL DEFAULT 10 CHECK (max_people BETWEEN 1 AND 20),
  active       boolean NOT NULL DEFAULT true,
  sort_order   int  NOT NULL DEFAULT 0
);

CREATE TABLE extras (
  id                 text PRIMARY KEY,
  name               text NOT NULL,
  price_cents        int  NOT NULL CHECK (price_cents >= 0),
  price_is_from      boolean NOT NULL DEFAULT false,
  allowed_categories text[],                   -- NULL = every category
  min_people         int NOT NULL DEFAULT 1,
  active             boolean NOT NULL DEFAULT true
);

-- A booking for a free time is confirmed at once. Customers may cancel within the owner's rules.
CREATE TYPE booking_status AS ENUM ('confirmed','cancelled','completed');

CREATE TABLE bookings (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference        text NOT NULL UNIQUE,
  idempotency_key  text UNIQUE,
  request_hash     text,
  status           booking_status NOT NULL DEFAULT 'confirmed',
  customer_name    text,                       -- nulled by the retention job
  customer_phone   text,                       -- E.164, nulled by the retention job
  notes            text,
  wig              text,
  service_id       text NOT NULL REFERENCES services(id),
  service_name     text NOT NULL,              -- snapshot at booking time
  people           int  NOT NULL DEFAULT 1 CHECK (people BETWEEN 1 AND 20),
  extras           jsonb NOT NULL DEFAULT '[]',
  after_hours      boolean NOT NULL DEFAULT false,
  local_date       date NOT NULL,
  local_start_min  int  NOT NULL,
  starts_at        timestamptz NOT NULL,
  ends_at          timestamptz NOT NULL,
  cancel_by        timestamptz NOT NULL,       -- customer can cancel online until here (rule at booking time)
  total_cents      int  NOT NULL,
  total_is_from    boolean NOT NULL DEFAULT false,
  deposit_cents    int  NOT NULL,
  source_ip_hash   text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  status_changed_at timestamptz NOT NULL DEFAULT now(),
  anonymized_at    timestamptz,
  CHECK (ends_at > starts_at)
);
CREATE INDEX bookings_active_time ON bookings (starts_at, ends_at) WHERE status = 'confirmed';
CREATE INDEX bookings_status ON bookings (status, created_at);
CREATE INDEX bookings_phone_active ON bookings (customer_phone) WHERE status = 'confirmed';

-- Audit trail of every status change
CREATE TABLE booking_events (
  id          bigserial PRIMARY KEY,
  booking_id  uuid NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  from_status booking_status,
  to_status   booking_status NOT NULL,
  actor       text NOT NULL,                   -- customer | owner:admin | system
  note        text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX booking_events_booking ON booking_events (booking_id, created_at);

-- Transactional outbox: rows are written in the same transaction as the booking change,
-- then a worker delivers them to WhatsApp with retries.
CREATE TABLE notifications (
  id                  bigserial PRIMARY KEY,
  booking_id          uuid REFERENCES bookings(id) ON DELETE CASCADE,
  kind                text NOT NULL,
  recipient           text NOT NULL,           -- E.164 without '+', as WhatsApp expects
  payload             jsonb NOT NULL,
  status              text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sending','sent','failed')),
  attempts            int  NOT NULL DEFAULT 0,
  next_attempt_at     timestamptz NOT NULL DEFAULT now(),
  locked_at           timestamptz,
  last_error          text,
  provider_message_id text,
  delivery_status     text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  sent_at             timestamptz
);
CREATE INDEX notifications_due ON notifications (next_attempt_at) WHERE status = 'queued';
CREATE INDEX notifications_provider ON notifications (provider_message_id);
