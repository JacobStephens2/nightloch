-- Week key of the Report that already included this change, and whether it
-- was stored after the Report for the week it was seen.
ALTER TABLE app_changes ADD COLUMN report_week_key TEXT;
ALTER TABLE app_changes ADD COLUMN missed_report INTEGER NOT NULL DEFAULT 0;

-- End of the App Change week covered by the last Report that was sent.
ALTER TABLE account_report_state ADD COLUMN app_window_end_ms INTEGER;
