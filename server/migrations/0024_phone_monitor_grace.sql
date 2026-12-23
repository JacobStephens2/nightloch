-- The start of a Phone check's provisional outage, before it counts as failing.
ALTER TABLE mac_monitor_states ADD COLUMN pending_since INTEGER;
