/**
 * Each Mac's newest Heartbeat time in the Account bound as ?1.
 * It jumps from Mac to Mac in the (account_id, mac_name, received_at) index. A plain GROUP BY reads
 * every Heartbeat, and D1 bills every row read.
 */
export const LATEST_HEARTBEATS_CTE = `WITH RECURSIVE
  macs (mac_name) AS (
    SELECT MIN(mac_name) FROM heartbeats WHERE account_id = ?1
    UNION ALL
    SELECT (SELECT MIN(h.mac_name) FROM heartbeats h WHERE h.account_id = ?1 AND h.mac_name > macs.mac_name)
    FROM macs WHERE macs.mac_name IS NOT NULL
  ),
  latest (mac_name, received_at) AS (
    SELECT mac_name, (SELECT MAX(h.received_at) FROM heartbeats h WHERE h.account_id = ?1 AND h.mac_name = macs.mac_name)
    FROM macs WHERE mac_name IS NOT NULL
  )`;
