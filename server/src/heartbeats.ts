import { valid } from "semver";
import { StoredClockReading } from "./clocks";
import { Device } from "./macs";
import { HeartbeatPayload, WriteGuard } from "./types";

/**
 * Each registered Mac's newest Heartbeat. The correlated lookup uses the Mac's
 * index instead of reading every Heartbeat, since D1 bills each row read.
 */
export const LATEST_HEARTBEATS_CTE = `WITH latest AS (
  SELECT m.id AS mac_id, m.account_id, m.kind, h.mac_name, h.received_at, h.monitors_json
  FROM macs m JOIN heartbeats h ON h.id = (
    SELECT id FROM heartbeats WHERE mac_id = m.id ORDER BY received_at DESC, id DESC LIMIT 1
  )
)`;

export interface MacVersionChange {
  mac_id: string;
  mac_name: string;
  previous_version: string;
  new_version: string;
  reported_at_ms: number;
}

export async function macVersionChanges(db: D1Database, accountId: number): Promise<MacVersionChange[]> {
  const { results } = await db.prepare(
    `SELECT mac_id, mac_name, previous_version, new_version, reported_at_ms FROM mac_version_changes
     WHERE account_id = ? AND previous_version IS NOT NULL
     ORDER BY reported_at_ms DESC, heartbeat_id DESC`
  ).bind(accountId).all<MacVersionChange>();
  return results;
}

/** Keep the first and latest Heartbeat facts after raw history ages out. */
export function prepareHeartbeat(
  db: D1Database,
  mac: Device,
  payload: HeartbeatPayload,
  receivedAtMs: number,
  signedAtSec: number,
  reading: StoredClockReading | null,
  guard?: WriteGuard
): D1PreparedStatement[] {
  const nowSec = Math.floor(receivedAtMs / 1000);
  const version = typeof payload.agentVersion === "string" && valid(payload.agentVersion) ? payload.agentVersion : null;
  const observedMs = typeof payload.timestamp === "string" ? Date.parse(payload.timestamp) : NaN;
  const observedAt = Number.isFinite(observedMs) ? Math.min(nowSec, Math.floor(observedMs / 1000)) : nowSec;
  return [
    db.prepare(
      `INSERT INTO heartbeats
       (mac_id, account_id, mac_name, serial, uptime_seconds, received_at, received_at_ms, monitors_json, relay_list_version,
        active_detections_json, agent_version, device_kind, phone_monitors_pending, phone_monitors_observed_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE TRUE${guard?.sql ?? ""}`
    ).bind(
      mac.mac_id,
      mac.account_id,
      mac.mac_name,
      mac.kind === "phone" ? mac.mac_id : payload.serial,
      payload.uptimeSeconds,
      nowSec,
      receivedAtMs,
      JSON.stringify(payload.monitors ?? {}),
      payload.relayListVersion ?? null,
      JSON.stringify(payload.activeDetections ?? []),
      version,
      mac.kind,
      mac.kind === "phone" ? 1 : 0,
      mac.kind === "phone" ? observedAt : null,
      ...(guard?.values ?? []),
    ),
    db.prepare(
      `WITH incoming AS (
         SELECT id, (last_heartbeat_at IS NULL OR last_heartbeat_at < ?1
           OR (last_heartbeat_at = ?1 AND COALESCE(last_heartbeat_at_ms, ?5) <= ?5)) AS is_latest
         FROM macs WHERE id = ?4
       )
       UPDATE macs SET
         first_reported_at = CASE WHEN added_at IS NULL THEN MIN(COALESCE(first_reported_at, ?1), ?1) ELSE first_reported_at END,
         last_heartbeat_at = CASE WHEN incoming.is_latest THEN ?1 ELSE last_heartbeat_at END,
         last_heartbeat_at_ms = CASE WHEN incoming.is_latest THEN ?5 ELSE last_heartbeat_at_ms END,
         last_phone_heartbeat_sent_at = CASE WHEN incoming.is_latest THEN ?6 ELSE last_phone_heartbeat_sent_at END,
         last_heartbeat_mac_name = CASE WHEN incoming.is_latest THEN ?2 ELSE last_heartbeat_mac_name END,
         agent_version = CASE WHEN incoming.is_latest THEN ?3 ELSE agent_version END,
         last_clock_reading = ?7
       FROM incoming WHERE macs.id = incoming.id${guard?.sql ?? ""}`
    ).bind(nowSec, mac.mac_name, version, mac.mac_id, receivedAtMs, mac.kind === "phone" ? signedAtSec : null,
      reading && JSON.stringify(reading), ...(guard?.values ?? [])),
  ];
}
