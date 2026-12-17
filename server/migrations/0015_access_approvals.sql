-- The Operator signs in independently of Account membership (ADR 0006).
ALTER TABLE login_tokens ADD COLUMN is_operator INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN is_operator INTEGER NOT NULL DEFAULT 0;

ALTER TABLE access_requests ADD COLUMN approved_account_id INTEGER;
ALTER TABLE access_requests ADD COLUMN sign_in_sent_at INTEGER;
ALTER TABLE access_requests ADD COLUMN sign_in_lease_until INTEGER;

-- Earlier provider errors could include a requester's details.
UPDATE sent_emails SET error = 'The email could not be sent.'
WHERE subject = 'Nightloch access request' AND error IS NOT NULL;
