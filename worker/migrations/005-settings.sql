-- Run ONCE on an existing database (new databases get this table from schema.sql):
--   npx wrangler d1 execute stayatflorida-bookings --remote --file=migrations/005-settings.sql
-- Small global key/value settings the owner edits on /admin/messages (for example google_review_url).
-- Values live in D1 only, never in the repo.
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at TEXT
);
