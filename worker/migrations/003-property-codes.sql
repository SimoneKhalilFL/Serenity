-- Run ONCE on an existing database (new databases get this table from schema.sql):
--   npx wrangler d1 execute stayatflorida-bookings --remote --file=migrations/003-property-codes.sql
-- Rotating access codes per property (garage, fitness, pool, Wi-Fi). Owner types them on /admin/messages; D1 only, never in the repo.
CREATE TABLE IF NOT EXISTS property_codes (
  property_id INTEGER NOT NULL,
  key TEXT NOT NULL,                   -- garage_code | fitness_code | pool_code | wifi_network | wifi_password
  value TEXT NOT NULL DEFAULT '',
  updated_at TEXT,
  PRIMARY KEY (property_id, key)
);
