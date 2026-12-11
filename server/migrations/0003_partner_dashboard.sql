-- How an episode's opening was delivered: 'email' (Alert sent) or 'dashboard' (recorded only).
ALTER TABLE episodes ADD COLUMN delivery TEXT NOT NULL DEFAULT 'email';

-- Partner dashboard sign-in: single-use emailed links and cookie sessions.
-- Only SHA-256 hashes of tokens are stored.
CREATE TABLE IF NOT EXISTS login_tokens (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE TABLE IF NOT EXISTS sessions (
  session_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
