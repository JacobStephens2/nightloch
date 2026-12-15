-- Requests for access sent from nightloch.com, kept to limit how many are emailed.
CREATE TABLE IF NOT EXISTS access_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  note TEXT NOT NULL,
  emailed INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS access_requests_created_at ON access_requests (created_at);
