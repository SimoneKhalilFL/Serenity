-- Run ONCE on an existing database (new databases get this table from schema.sql):
--   npx wrangler d1 execute stayatflorida-bookings --remote --file=migrations/006-code-schedule.sql
-- Monthly schedule for rotating access codes (for example the Westlight pool / B-lobby and fitness codes).
-- One row per property, code key (pool_code, fitness_code, ...), year and month. The code is the one in force that month;
-- a stay uses the row for its CHECK-IN month. Codes live in D1 only, never in the repo.
-- No row for a month => the single value in property_codes is used instead.
CREATE TABLE IF NOT EXISTS property_code_schedule (
  property_id INTEGER NOT NULL,
  code_key TEXT NOT NULL,              -- same keys as property_codes.key (pool_code | fitness_code | garage_code ...)
  year INTEGER NOT NULL,
  month INTEGER NOT NULL,              -- 1-12
  code TEXT NOT NULL,
  PRIMARY KEY (property_id, code_key, year, month)
);
