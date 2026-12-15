-- Run ONCE on an existing database (new databases get this table from schema.sql):
--   npx wrangler d1 execute stayatflorida-bookings --remote --file=migrations/004-message-attachments.sql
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
