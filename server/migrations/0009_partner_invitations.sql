-- Invitations the Monitored User sends from the Dashboard. The invitee becomes an
-- active Partner only by accepting the emailed link. Only SHA-256 hashes of tokens are stored.
CREATE TABLE IF NOT EXISTS invitations (
  token_hash TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  invited_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  accepted_at INTEGER
);
CREATE INDEX IF NOT EXISTS invitations_email ON invitations (email);
