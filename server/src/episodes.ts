import { Delivery } from "./delivery";
import { EPISODE_CLOSE_THRESHOLD_SECONDS, MonitorSnapshot } from "./types";

export interface MonitorTransition {
  monitorKey: keyof MonitorSnapshot;
  isHealthy: boolean;
  label: string;
}

export const MONITOR_LABELS: Record<keyof MonitorSnapshot, string> = {
  everAccountableRunning: "EverAccountable process",
  everAccountableScreenRecordingGranted: "EverAccountable Screen Recording permission",
  sipEnabled: "System Integrity Protection (SIP)",
  userAgentReachable: "Nightloch user agent",
  nightlochScreenRecordingGranted: "Nightloch Screen Recording permission",
};

const LAST_SEEN_WRITE_INTERVAL_SECONDS = 60;

export async function recordSighting(
  db: D1Database,
  nowSec: number,
  macName: string,
  signal: string,
  subject: string,
  detail: string | null,
  delivery: Delivery = "email"
): Promise<{ opened: boolean }> {
  const existing = await db
    .prepare(
      `SELECT id FROM episodes
       WHERE mac_name = ? AND signal = ? AND subject = ? AND ended_at IS NULL
       ORDER BY started_at DESC LIMIT 1`
    )
    .bind(macName, signal, subject)
    .first<{ id: number }>();

  if (existing) {
    await db
      // At most one write a minute per Episode: the agent reports every 5 s, and
      // each write counts against D1's daily row-write limit.
      .prepare(
        `UPDATE episodes SET last_seen_at = ?, detail = COALESCE(?, detail)
         WHERE id = ? AND last_seen_at <= ?`
      )
      .bind(nowSec, detail, existing.id, nowSec - LAST_SEEN_WRITE_INTERVAL_SECONDS)
      .run();
    return { opened: false };
  }

  await db
    .prepare(
      `INSERT INTO episodes (mac_name, signal, subject, detail, started_at, last_seen_at, ended_at, delivery)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`
    )
    .bind(macName, signal, subject, detail, nowSec, nowSec, delivery)
    .run();
  return { opened: true };
}

export async function closeStaleEpisodes(db: D1Database, nowSec: number): Promise<number> {
  const cutoff = nowSec - EPISODE_CLOSE_THRESHOLD_SECONDS;
  const result = await db
    .prepare(
      `UPDATE episodes
       SET ended_at = last_seen_at
       WHERE ended_at IS NULL AND last_seen_at < ?`
    )
    .bind(cutoff)
    .run();
  return result.meta.changes ?? 0;
}

export async function processMonitorTransitions(
  db: D1Database,
  nowSec: number,
  macName: string,
  monitors: MonitorSnapshot
): Promise<MonitorTransition[]> {
  const keys = Object.keys(MONITOR_LABELS) as (keyof MonitorSnapshot)[];
  const transitions: MonitorTransition[] = [];

  for (const key of keys) {
    if (monitors[key] === undefined || monitors[key] === null) {
      continue;
    }
    const currentHealthy = Boolean(monitors[key]);
    const existing = await db
      .prepare("SELECT is_healthy FROM monitor_states WHERE mac_name = ? AND monitor_key = ?")
      .bind(macName, key)
      .first<{ is_healthy: number }>();

    if (!existing) {
      await db
        .prepare(
          "INSERT INTO monitor_states (mac_name, monitor_key, is_healthy, changed_at) VALUES (?, ?, ?, ?)"
        )
        .bind(macName, key, currentHealthy ? 1 : 0, nowSec)
        .run();
      if (!currentHealthy) {
        transitions.push({ monitorKey: key, isHealthy: false, label: MONITOR_LABELS[key] });
      }
      continue;
    }

    const wasHealthy = existing.is_healthy === 1;
    if (wasHealthy !== currentHealthy) {
      await db
        .prepare(
          "UPDATE monitor_states SET is_healthy = ?, changed_at = ? WHERE mac_name = ? AND monitor_key = ?"
        )
        .bind(currentHealthy ? 1 : 0, nowSec, macName, key)
        .run();
      transitions.push({
        monitorKey: key,
        isHealthy: currentHealthy,
        label: MONITOR_LABELS[key],
      });
    }
  }

  return transitions;
}
