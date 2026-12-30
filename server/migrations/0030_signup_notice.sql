-- Existing Accounts start with no notice due. A Departure deletes any pending notice.
ALTER TABLE accounts ADD COLUMN signup_notice_due_at INTEGER;
CREATE INDEX signup_notice_due ON accounts(signup_notice_due_at) WHERE signup_notice_due_at IS NOT NULL;
