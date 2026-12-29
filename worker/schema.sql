-- D1 schema for the direct booking Worker. Safe to re-run.

CREATE TABLE IF NOT EXISTS bookings (
  id TEXT PRIMARY KEY,                 -- e.g. SAF-7K3QX9
  property_id INTEGER NOT NULL,        -- 4 = Twenty First, 5 = Westlight
  check_in TEXT NOT NULL,              -- YYYY-MM-DD
  check_out TEXT NOT NULL,             -- YYYY-MM-DD (night of check_out is free)
  nights INTEGER NOT NULL,
  guests INTEGER NOT NULL,
  -- pending_payment: card checkout started, dates held until hold_expires_at
  -- transfer_request: guest says they will pay by Zelle/Venmo/Cash App; does NOT block dates
  -- confirmed: paid (card) or marked paid by owner (transfer); blocks dates
  -- cancelled / expired / failed: do not block dates
  status TEXT NOT NULL,
  payment_method TEXT NOT NULL,        -- card | transfer
  guest_name TEXT NOT NULL,
  guest_email TEXT NOT NULL,
  guest_phone TEXT NOT NULL,
  price_json TEXT NOT NULL,            -- the quote variant that applies (cents)
  total_cents INTEGER NOT NULL,
  pay_now_cents INTEGER NOT NULL,
  balance_cents INTEGER NOT NULL DEFAULT 0,
  balance_due_date TEXT,               -- YYYY-MM-DD, null when paid in full
  -- none | scheduled (card auto-charge) | manual (transfer reminder) | paid | failed
  balance_status TEXT NOT NULL DEFAULT 'none',
  balance_attempts INTEGER NOT NULL DEFAULT 0,
  balance_last_attempt TEXT,
  paid_cents INTEGER NOT NULL DEFAULT 0,
  security_deposit_cents INTEGER NOT NULL DEFAULT 0,
  -- none | held | released | captured | failed | manual
  deposit_hold_status TEXT NOT NULL DEFAULT 'none',
  deposit_hold_pi TEXT,
  deposit_hold_at TEXT,
  deposit_captured_cents INTEGER NOT NULL DEFAULT 0,
  stripe_session_id TEXT,
  stripe_customer_id TEXT,
  stripe_payment_method_id TEXT,
  stripe_payment_intent_id TEXT,
  balance_payment_intent_id TEXT,      -- card payment that paid the balance (for refunds)
  refunded_cents INTEGER NOT NULL DEFAULT 0,
  agreement_json TEXT NOT NULL,        -- typed name, timestamps, ip, ua, version, age confirmation
  agreement_r2_key TEXT,
  client_ip TEXT,
  hold_expires_at TEXT,
  created_at TEXT NOT NULL,
  confirmed_at TEXT,
  cancelled_at TEXT,
  cancel_reason TEXT,
  sent_flags TEXT NOT NULL DEFAULT '{}',
  notes TEXT
);
CREATE INDEX IF NOT EXISTS idx_bookings_property ON bookings(property_id, status, check_in);
CREATE INDEX IF NOT EXISTS idx_bookings_session ON bookings(stripe_session_id);
CREATE INDEX IF NOT EXISTS idx_bookings_ip ON bookings(client_ip, created_at);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id TEXT,
  type TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_booking ON events(booking_id, type);

-- Last good copy of each OTA iCal feed, used if a live fetch fails.
CREATE TABLE IF NOT EXISTS ota_cache (
  feed_key TEXT PRIMARY KEY,           -- "<propertyId>:<feedIndex>"
  dates_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);

-- Once-a-day job markers.
CREATE TABLE IF NOT EXISTS job_runs (
  name TEXT NOT NULL,
  run_day TEXT NOT NULL,
  ran_at TEXT NOT NULL,
  PRIMARY KEY (name, run_day)
);

-- Owner-editable guest message text per property (check-in info / check-out info).
-- Private arrival details live here (D1 only), never in the repo.
CREATE TABLE IF NOT EXISTS property_messages (
  property_id INTEGER NOT NULL,
  kind TEXT NOT NULL,                  -- checkin | checkout
  body TEXT NOT NULL DEFAULT '',
  updated_at TEXT,
  PRIMARY KEY (property_id, kind)
);

-- Rotating access codes per property (garage, fitness, pool, Wi-Fi). Owner types them on /admin/messages; D1 only, never in the repo.
CREATE TABLE IF NOT EXISTS property_codes (
  property_id INTEGER NOT NULL,
  key TEXT NOT NULL,                   -- garage_code | fitness_code | pool_code | wifi_network | wifi_password
  value TEXT NOT NULL DEFAULT '',
  updated_at TEXT,
  PRIMARY KEY (property_id, key)
);

-- Monthly schedule for rotating codes (pool / fitness at Westlight). A stay uses the row for its check-in month; no row => property_codes value.
-- D1 only, never in the repo. Load next year with the command pattern in docs/payments/DIRECT-BOOKING.md.
CREATE TABLE IF NOT EXISTS property_code_schedule (
  property_id INTEGER NOT NULL,
  code_key TEXT NOT NULL,              -- same keys as property_codes.key
  year INTEGER NOT NULL,
  month INTEGER NOT NULL,              -- 1-12
  code TEXT NOT NULL,
  PRIMARY KEY (property_id, code_key, year, month)
);

-- Small global key/value settings the owner edits on /admin/messages (google_review_url). D1 only, never in the repo.
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at TEXT
);

-- Files the owner attaches to guest emails (the bytes are in R2 under message-attachments/...).
CREATE TABLE IF NOT EXISTS message_attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  property_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('checkin','checkout','thankyou')),
  filename TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  size INTEGER NOT NULL,
  content_type TEXT,
  created_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_message_attachments_prop_kind ON message_attachments (property_id, kind);
-- Guests who typed their email into the site's "Get our specials" box. Marketing emails go to status = 'active' only.
CREATE TABLE IF NOT EXISTS subscribers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,          -- lowercased
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','unsubscribed')),
  source TEXT,                         -- which page / box they signed up from
  client_ip TEXT,                      -- only used to rate-limit sign-ups
  created_at TEXT NOT NULL,
  unsubscribed_at TEXT,
  welcome_sent_at TEXT,
  last_sent_at TEXT,                   -- last marketing email we sent them
  last_campaign TEXT                   -- id of the last broadcast they received (lets a big send continue in batches)
);
CREATE INDEX IF NOT EXISTS idx_subscribers_status ON subscribers (status, id);
CREATE INDEX IF NOT EXISTS idx_subscribers_ip ON subscribers (client_ip, created_at);
