-- Every email the server tried to send, for the Dashboard's email history.
-- Sign-in and invitation links are removed from the text before it's stored.
CREATE TABLE IF NOT EXISTS sent_emails (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sent_at INTEGER NOT NULL,
  to_json TEXT NOT NULL,
  cc_json TEXT NOT NULL,
  subject TEXT NOT NULL,
  text TEXT NOT NULL,
  error TEXT
);
CREATE INDEX IF NOT EXISTS sent_emails_sent_at ON sent_emails (sent_at);
