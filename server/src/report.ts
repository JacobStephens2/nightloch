import { EVERACCOUNTABLE_KEYS } from "./episodes";
import { Interval } from "./intervals";
import { Device, DeviceKind } from "./macs";

export type CoverageBucket =
  | "awake_minutes"
  | "explained_sleep_minutes"
  | "offline_minutes"
  | "unexplained_gap_minutes";

/** Rounds to minutes once per hour, so many short intervals don't add up to too much. */
export function prepareCoverage(
  db: D1Database,
  mac: Device,
  intervals: Interval[],
  bucket: CoverageBucket,
  // Fixed predicate from the Gap recorder. It reuses ?1 (the Mac id) and is never caller input.
  extraPredicate = ""
): D1PreparedStatement[] {
  const secondsByHour = new Map<number, number>();
  for (const [start, end] of intervals) {
    let cursor = start;
    while (cursor < end) {
      const hourStart = Math.floor(cursor / 3600) * 3600;
      const sliceEnd = Math.min(end, hourStart + 3600);
      secondsByHour.set(hourStart, (secondsByHour.get(hourStart) ?? 0) + sliceEnd - cursor);
      cursor = sliceEnd;
    }
  }
  if (secondsByHour.size === 0) return [];
  const hours = Array.from(secondsByHour, ([hourStart, seconds]) => [hourStart, Math.max(1, Math.round(seconds / 60))]);
  return [db.prepare(
    `INSERT INTO mac_coverage_rollups (mac_id, account_id, mac_name, hour_start, ${bucket}, device_kind)
     SELECT ?1, ?2, ?3, json_extract(value, '$[0]'), json_extract(value, '$[1]'), ?5 FROM json_each(?4)
     WHERE EXISTS (SELECT 1 FROM macs WHERE id = ?1)${extraPredicate}
     ON CONFLICT(mac_id, hour_start) DO UPDATE SET
       ${bucket} = MIN(60, mac_coverage_rollups.${bucket} + excluded.${bucket})`
  ).bind(mac.mac_id, mac.account_id, mac.mac_name, JSON.stringify(hours), mac.kind)];
}

export interface Coverage {
  mac_id: string;
  mac_name: string;
  device_kind: DeviceKind;
  awake_m: number;
  sleep_m: number;
  offline_m: number;
  gap_m: number;
}

/** Coverage per Device, including Heartbeat Gaps outside the rollups. */
export async function coverageBetween(db: D1Database, accountId: number, startSec: number, endSec: number): Promise<Coverage[]> {
  const { results: rows } = await db
    .prepare(
      `SELECT mac_id, MAX(mac_name) AS mac_name, device_kind,
              COALESCE(SUM(awake_minutes), 0) AS awake_m,
              COALESCE(SUM(explained_sleep_minutes), 0) AS sleep_m,
              COALESCE(SUM(offline_minutes), 0) AS offline_m,
              COALESCE(SUM(unexplained_gap_minutes), 0) AS gap_m
       FROM mac_coverage_rollups
       WHERE account_id = ? AND hour_start >= ? AND hour_start <= ?
       GROUP BY mac_id, device_kind`
    )
    .bind(accountId, Math.floor(startSec / 3600) * 3600, endSec)
    .all<Coverage>();
  const { results: gaps } = await db.prepare(
    `SELECT g.mac_id, g.mac_name, g.device_kind, g.gap_started_at, g.departure_ended_at,
            (m.last_heartbeat_at = g.gap_started_at OR COALESCE(first_hour.awake_minutes, 0) > 0) AS begins_at_heartbeat
     FROM mac_gap_state g LEFT JOIN macs m ON m.id = g.mac_id
     LEFT JOIN mac_coverage_rollups first_hour
       ON first_hour.mac_id = g.mac_id AND first_hour.hour_start = g.gap_started_at / 3600 * 3600
     WHERE g.account_id = ? AND g.gap_started_at IS NOT NULL AND (g.departure_ended_at IS NULL OR g.departure_ended_at > ?)`
  ).bind(accountId, startSec)
    .all<Pick<Coverage, "mac_id" | "mac_name" | "device_kind"> & {
      gap_started_at: number; departure_ended_at: number | null; begins_at_heartbeat: number | null;
    }>();

  for (const gap of gaps) {
    const end = Math.min(endSec, gap.departure_ended_at ?? endSec);
    const gapStart = gap.device_kind === "phone" && gap.begins_at_heartbeat
      ? phoneHeartbeatSlot(gap.gap_started_at)[1] : gap.gap_started_at;
    const minutes = Math.max(0, Math.round((end - Math.max(gapStart, startSec)) / 60));
    const row = rows.find((r) => r.mac_id === gap.mac_id);
    if (row) {
      row.gap_m += minutes;
    } else {
      rows.push({ mac_id: gap.mac_id, mac_name: gap.mac_name, device_kind: gap.device_kind, awake_m: 0, sleep_m: 0, offline_m: 0, gap_m: minutes });
    }
  }
  return rows;
}

/** Far enough back to catch up if the hourly run was missed for a day. */
const ROLLUP_WINDOW_SECONDS = 48 * 3600;
export const HEARTBEAT_RETENTION_DAYS = 14;
export const REPORT_HISTORY_DAYS = 365;
const PHONE_HEARTBEAT_SLOT_MINUTES = 5;
const PHONE_HEARTBEAT_SLOT_SECONDS = PHONE_HEARTBEAT_SLOT_MINUTES * 60;

export function phoneHeartbeatSlot(at: number): Interval {
  const start = Math.floor(at / PHONE_HEARTBEAT_SLOT_SECONDS) * PHONE_HEARTBEAT_SLOT_SECONDS;
  return [start, start + PHONE_HEARTBEAT_SLOT_SECONDS];
}

/** Roll up Heartbeats selected by a fixed SQL predicate from the caller. */
export function prepareAwakeCoverageRollup(db: D1Database, predicate: string, ...params: number[]): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO mac_coverage_rollups (mac_id, account_id, mac_name, hour_start, awake_minutes, device_kind)
     SELECT mac_id, account_id, MAX(mac_name),
            CAST(received_at / 3600 AS INTEGER) * 3600 AS hour_start,
            CASE device_kind WHEN 'phone'
              THEN ${PHONE_HEARTBEAT_SLOT_MINUTES} * COUNT(DISTINCT received_at / ${PHONE_HEARTBEAT_SLOT_SECONDS})
              ELSE MIN(60, COUNT(*))
            END, device_kind
     FROM heartbeats
     WHERE ${predicate}
     GROUP BY +mac_id, account_id, hour_start, device_kind
     ON CONFLICT(mac_id, hour_start) DO UPDATE SET awake_minutes = excluded.awake_minutes
     WHERE excluded.awake_minutes > mac_coverage_rollups.awake_minutes` // The + keeps SQLite from walking the whole Mac index.
  ).bind(...params);
}

/**
 * Rolls recent Heartbeats into hourly Coverage, and deletes what's past retention.
 * Runs hourly, and reads only recent and expiring rows: D1 bills every row read.
 */
export async function rollupAndPrune(db: D1Database, nowSec: number): Promise<void> {
  const heartbeatCutoff = nowSec - HEARTBEAT_RETENTION_DAYS * 86_400;
  const windowStart = Math.floor((nowSec - ROLLUP_WINDOW_SECONDS) / 3600) * 3600;
  const historyCutoff = nowSec - REPORT_HISTORY_DAYS * 86_400;
  await db.batch([
    prepareAwakeCoverageRollup(db, "received_at >= ? OR received_at < ?", windowStart, heartbeatCutoff),
    db.prepare("DELETE FROM heartbeats WHERE received_at < ?").bind(heartbeatCutoff),
    db.prepare("DELETE FROM mac_offline_periods WHERE ended_at < ?").bind(heartbeatCutoff),
    db.prepare("DELETE FROM mac_coverage_rollups WHERE hour_start < ?").bind(historyCutoff),
    db.prepare("DELETE FROM episodes WHERE ended_at IS NOT NULL AND ended_at < ?").bind(historyCutoff),
    // Until Departure, a Phone's checks remember whether they were ever healthy, and a Mac's
    // EverAccountable checks remember that it was seen there.
    db.prepare(`DELETE FROM mac_monitor_states WHERE changed_at < ?
      AND monitor_key NOT IN (${EVERACCOUNTABLE_KEYS.map(() => "?").join(", ")})
      AND mac_id NOT IN (SELECT id FROM macs WHERE kind = 'phone')`).bind(historyCutoff, ...EVERACCOUNTABLE_KEYS),
  ]);
}

export function formatDurationMinutes(seconds: number): string {
  const mins = Math.max(0, Math.round(seconds / 60));
  if (mins < 60) {
    return `${mins}m`;
  }
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem === 0 ? `${hrs}h` : `${hrs}h ${rem}m`;
}
