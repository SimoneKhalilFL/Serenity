-- Run ONCE on an existing database (new databases get these columns from schema.sql):
--   npx wrangler d1 execute stayatflorida-bookings --remote --file=migrations/001-refunds.sql
ALTER TABLE bookings ADD COLUMN balance_payment_intent_id TEXT;
ALTER TABLE bookings ADD COLUMN refunded_cents INTEGER NOT NULL DEFAULT 0;
