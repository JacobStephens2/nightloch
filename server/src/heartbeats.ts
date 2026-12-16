import { valid } from "semver";
import { Mac } from "./macs";
import { HeartbeatPayload } from "./types";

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

/** Keep the support facts after the underlying Heartbeat ages out of raw history. */
export async function recordHeartbeat(db: D1Database, mac: Mac, payload: HeartbeatPayload, nowSec: number): Promise<void> {
  const version = typeof payload.agentVersion === "string" && valid(payload.agentVersion) ? payload.agentVersion : null;
  await db.batch([
    db.prepare(
      `INSERT INTO heartbeats
       (mac_id, account_id, mac_name, serial, uptime_seconds, received_at, monitors_json, relay_list_version, active_detections_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      mac.mac_id,
      mac.account_id,
      mac.mac_name,
      payload.serial,
      payload.uptimeSeconds,
      nowSec,
      JSON.stringify(payload.monitors),
      payload.relayListVersion ?? null,
      JSON.stringify(payload.activeDetections ?? [])
    ),
    db.prepare(
      `UPDATE macs SET last_heartbeat_at = ?, last_heartbeat_mac_name = ?, agent_version = ?
       WHERE id = ? AND (last_heartbeat_at IS NULL OR last_heartbeat_at <= ?)`
    ).bind(nowSec, mac.mac_name, version, mac.mac_id, nowSec),
  ]);
}
