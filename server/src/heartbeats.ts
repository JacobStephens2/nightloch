/**
 * Each Mac's newest Heartbeat time for the caller's `heartbeat_accounts (id)` CTE.
 * It jumps from Mac to Mac in the (account_id, mac_name, received_at) index. A plain GROUP BY reads
 * every Heartbeat, and D1 bills every row read.
 */
export const LATEST_HEARTBEATS_CTE = `
  macs (account_id, mac_name) AS (
    SELECT id, (SELECT MIN(h.mac_name) FROM heartbeats h WHERE h.account_id = heartbeat_accounts.id)
    FROM heartbeat_accounts
    UNION ALL
    SELECT account_id, (SELECT MIN(h.mac_name) FROM heartbeats h WHERE h.account_id = macs.account_id AND h.mac_name > macs.mac_name)
    FROM macs WHERE macs.mac_name IS NOT NULL
  ),
  latest (account_id, mac_name, received_at) AS (
    SELECT account_id, mac_name, (SELECT MAX(h.received_at) FROM heartbeats h WHERE h.account_id = macs.account_id AND h.mac_name = macs.mac_name)
    FROM macs WHERE mac_name IS NOT NULL
  )`;
