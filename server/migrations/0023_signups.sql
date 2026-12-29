-- Signup links have no Account until confirmation. Keep the time of each
-- successful signup for the rolling cap even if its Account leaves.
CREATE TABLE signups (
  token_hash TEXT PRIMARY KEY,
  email TEXT,
  mailbox_hash TEXT,
  ip_hash TEXT,
  requested_at INTEGER NOT NULL,
  confirmed_at INTEGER,
  invitation_attempts INTEGER NOT NULL DEFAULT 0,
  account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL
);
CREATE INDEX signup_confirmations ON signups(confirmed_at);
CREATE INDEX signup_requests ON signups(requested_at);
CREATE INDEX signup_account ON signups(account_id);
