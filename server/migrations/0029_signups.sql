-- Signup links have no Account until confirmation. Keep the time of each
-- successful signup for the rolling cap even if its Account leaves.
CREATE TABLE signups (
  token_hash TEXT PRIMARY KEY,
  email TEXT,
  mailbox_hash TEXT,
  ip_hash TEXT,
  requested_at INTEGER NOT NULL,
  confirmed_at INTEGER
);
CREATE INDEX signup_confirmations ON signups(confirmed_at);
CREATE INDEX signup_requests ON signups(requested_at);

-- Both self-service and Operator-approved Accounts have a first-week invitation budget.
-- Existing Accounts predate the beta and have no first-week budget.
ALTER TABLE accounts ADD COLUMN invitation_attempts INTEGER DEFAULT 0;
UPDATE accounts SET invitation_attempts = NULL;
