-- Run ONCE on an existing database (new databases get this table from schema.sql):
--   npx wrangler d1 execute stayatflorida-bookings --remote --file=migrations/007-subscribers.sql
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
