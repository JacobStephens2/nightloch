-- Run after the Account-aware Worker is deployed and the legacy Worker has drained.
-- Dropping these tables also removes their one-way bridge triggers.
DROP TRIGGER IF EXISTS purge_legacy_account_state;
DROP TRIGGER IF EXISTS bridge_legacy_heartbeat;
DROP TRIGGER IF EXISTS bridge_legacy_access_request_history;
DROP TABLE IF EXISTS gap_state;
DROP TABLE IF EXISTS monitor_states;
DROP TABLE IF EXISTS power_notices;
DROP TABLE IF EXISTS uninstall_state;
DROP TABLE IF EXISTS offline_periods;
DROP TABLE IF EXISTS config_baseline;
DROP TABLE IF EXISTS report_state;
DROP TABLE IF EXISTS coverage_rollups;
DROP INDEX IF EXISTS idx_heartbeats_mac_received;
DROP INDEX IF EXISTS idx_episodes_open;
