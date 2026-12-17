CREATE TABLE account_departures (
  id TEXT PRIMARY KEY NOT NULL,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  ends_at INTEGER NOT NULL,
  outcome TEXT CHECK (outcome = 'cancelled'),
  start_notified INTEGER NOT NULL DEFAULT 0,
  notice_retry_at INTEGER,
  completion_started INTEGER NOT NULL DEFAULT 0,
  notice_recipients TEXT NOT NULL DEFAULT '[]'
);

CREATE UNIQUE INDEX idx_account_departures_active ON account_departures (account_id) WHERE outcome IS NULL;
CREATE INDEX idx_account_departures_due ON account_departures (ends_at)
  WHERE outcome IS NULL AND start_notified = 1 AND notice_retry_at IS NULL;
CREATE INDEX idx_account_departures_notice ON account_departures (notice_retry_at) WHERE notice_retry_at IS NOT NULL;
CREATE INDEX idx_account_departures_cancelled ON account_departures (account_id) WHERE outcome = 'cancelled';

-- When Account #1 supplied the Operator identity, keep that role independent of the Account.
CREATE TABLE operator_fallback (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  email TEXT NOT NULL
);

-- Move existing redacted Access Request records into the reserved service scope.
UPDATE sent_emails SET account_id = 0
WHERE account_id = 1 AND subject = 'Nightloch access request'
  AND text = 'Someone asked for access on nightloch.com. Their details went only to this email''s recipient.';

CREATE TRIGGER bridge_legacy_access_request_history AFTER INSERT ON sent_emails
WHEN NEW.account_id = 1 AND NEW.subject = 'Nightloch access request'
  AND NEW.text = 'Someone asked for access on nightloch.com. Their details went only to this email''s recipient.' BEGIN
  UPDATE sent_emails SET account_id = 0,
    error = CASE WHEN NEW.error IS NOT NULL THEN 'The email could not be sent.' END
  WHERE id = NEW.id;
END;

-- Delete legacy tables without cascading foreign keys in the same transaction as the Account.
-- The Operator's sign-in uses Account #1 as a storage scope, independently of that Account.
CREATE TRIGGER delete_account_data BEFORE DELETE ON accounts BEGIN
  DELETE FROM access_requests WHERE approved_account_id = OLD.id;
  DELETE FROM mac_departures WHERE account_id = OLD.id;
  DELETE FROM macs WHERE account_id = OLD.id;
  DELETE FROM partners WHERE account_id = OLD.id;
  DELETE FROM invitations WHERE account_id = OLD.id;
  DELETE FROM heartbeats WHERE account_id = OLD.id;
  DELETE FROM episodes WHERE account_id = OLD.id;
  DELETE FROM mac_gap_state WHERE account_id = OLD.id;
  DELETE FROM mac_monitor_states WHERE account_id = OLD.id;
  DELETE FROM mac_power_notices WHERE account_id = OLD.id;
  DELETE FROM mac_uninstall_state WHERE account_id = OLD.id;
  DELETE FROM mac_offline_periods WHERE account_id = OLD.id;
  DELETE FROM mac_coverage_rollups WHERE account_id = OLD.id;
  DELETE FROM account_config_baseline WHERE account_id = OLD.id;
  DELETE FROM account_report_state WHERE account_id = OLD.id;
  DELETE FROM login_tokens WHERE account_id = OLD.id AND is_operator = 0;
  DELETE FROM sessions WHERE account_id = OLD.id AND is_operator = 0;
  DELETE FROM sent_emails WHERE account_id = OLD.id;
END;

-- These legacy tables have no Account foreign key. Work that read the Account
-- before deletion can still reach an INSERT afterwards (including email history
-- recorded after an external send). Discard those writes at the database boundary.
CREATE TRIGGER require_invitation_account BEFORE INSERT ON invitations
WHEN NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id) BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER require_heartbeat_account BEFORE INSERT ON heartbeats
WHEN NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id) BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER require_episode_account BEFORE INSERT ON episodes
WHEN NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id) BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER require_gap_account BEFORE INSERT ON mac_gap_state
WHEN NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id) BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER require_monitor_account BEFORE INSERT ON mac_monitor_states
WHEN NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id) BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER require_power_notice_account BEFORE INSERT ON mac_power_notices
WHEN NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id) BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER require_uninstall_account BEFORE INSERT ON mac_uninstall_state
WHEN NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id) BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER require_offline_period_account BEFORE INSERT ON mac_offline_periods
WHEN NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id) BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER require_coverage_account BEFORE INSERT ON mac_coverage_rollups
WHEN NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id) BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER require_login_token_account BEFORE INSERT ON login_tokens
WHEN NEW.is_operator = 0 AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id) BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER require_session_account BEFORE INSERT ON sessions
WHEN NEW.is_operator = 0 AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id) BEGIN
  SELECT RAISE(IGNORE);
END;

-- Scope 0 is reserved for service-level Access Request mail.
CREATE TRIGGER require_sent_email_account BEFORE INSERT ON sent_emails
WHEN NEW.account_id <> 0 AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id) BEGIN
  SELECT RAISE(IGNORE);
END;

-- An Account Departure also clears the old Worker's state if cutover cleanup has not run.
CREATE TRIGGER purge_legacy_account_state BEFORE DELETE ON accounts WHEN OLD.id = 1 BEGIN
  DELETE FROM gap_state WHERE account_id = OLD.id;
  DELETE FROM monitor_states WHERE account_id = OLD.id;
  DELETE FROM power_notices WHERE account_id = OLD.id;
  DELETE FROM uninstall_state WHERE account_id = OLD.id;
  DELETE FROM offline_periods WHERE account_id = OLD.id;
  DELETE FROM config_baseline WHERE account_id = OLD.id;
  DELETE FROM report_state WHERE account_id = OLD.id;
  DELETE FROM coverage_rollups WHERE account_id = OLD.id;
END;
