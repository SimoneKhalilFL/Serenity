-- Run ONCE on an existing database (new databases get this table from schema.sql):
--   npx wrangler d1 execute stayatflorida-bookings --remote --file=migrations/002-property-messages.sql
CREATE TABLE IF NOT EXISTS property_messages (
  property_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  updated_at TEXT,
  PRIMARY KEY (property_id, kind)
);
