/**
 * Each registered Mac's newest Heartbeat. The correlated lookup uses the Mac's
 * index instead of reading every Heartbeat, since D1 bills each row read.
 */
export const LATEST_HEARTBEATS_CTE = `WITH latest AS (
  SELECT m.id AS mac_id, m.account_id, h.mac_name, h.received_at, h.monitors_json
  FROM macs m JOIN heartbeats h ON h.id = (
    SELECT id FROM heartbeats WHERE mac_id = m.id ORDER BY received_at DESC, id DESC LIMIT 1
  )
)`;
