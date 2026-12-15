import { FIRST_ACCOUNT_ID } from "./accounts";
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

/** Checks on Nightloch itself. The rest watch other Monitors and the Mac, and always email. */
const NIGHTLOCH_HEALTH_KEYS: (keyof MonitorSnapshot)[] = [
  "userAgentReachable",
  "nightlochScreenRecordingGranted",
];

export function isNightlochHealth(key: keyof MonitorSnapshot): boolean {
  return NIGHTLOCH_HEALTH_KEYS.includes(key);
}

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
       WHERE account_id = ? AND mac_name = ? AND signal = ? AND subject = ? AND ended_at IS NULL
       ORDER BY started_at DESC LIMIT 1`
    )
    .bind(FIRST_ACCOUNT_ID, macName, signal, subject)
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
      `INSERT INTO episodes (account_id, mac_name, signal, subject, detail, started_at, last_seen_at, ended_at, delivery)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`
    )
    .bind(FIRST_ACCOUNT_ID, macName, signal, subject, detail, nowSec, nowSec, delivery)
    .run();
  return { opened: true };
}

/**
 * Records a sighting from the past. It joins an Episode within 30 minutes of it, as it would
 * have live. It never joins one that's talked about or labelled a false alarm, which would hide it.
 */
export async function recordLateSighting(
  db: D1Database,
  nowSec: number,
  seenAt: number,
  macName: string,
  signal: string,
  subject: string,
  detail: string | null,
  delivery: Delivery
): Promise<{ opened: boolean }> {
  const joined = await db
    .prepare(
      `UPDATE episodes
       SET started_at = MIN(started_at, ?1), last_seen_at = MAX(last_seen_at, ?1),
           ended_at = MAX(ended_at, ?1), detail = COALESCE(detail, ?2)
       WHERE id = (
         SELECT id FROM episodes
         WHERE account_id = ?7 AND mac_name = ?3 AND signal = ?4 AND subject = ?5
           AND talked_at IS NULL AND false_alarm IS NULL
           AND started_at <= ?1 + ?6 AND last_seen_at >= ?1 - ?6
         ORDER BY started_at LIMIT 1
       )`
    )
    .bind(seenAt, detail, macName, signal, subject, EPISODE_CLOSE_THRESHOLD_SECONDS, FIRST_ACCOUNT_ID)
    .run();
  if ((joined.meta.changes ?? 0) > 0) {
    return { opened: false };
  }
  await db
    .prepare(
      `INSERT INTO episodes (account_id, mac_name, signal, subject, detail, started_at, last_seen_at, ended_at, delivery)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7, ?8)`
    )
    .bind(
      FIRST_ACCOUNT_ID,
      macName,
      signal,
      subject,
      detail,
      seenAt,
      nowSec - seenAt > EPISODE_CLOSE_THRESHOLD_SECONDS ? seenAt : null,
      delivery
    )
    .run();
  return { opened: true };
}

/** Opens an Episode when a check fails, and ends it on recovery. */
export async function recordHealthTransition(
  db: D1Database,
  nowSec: number,
  macName: string,
  transition: MonitorTransition,
  signal: "nightloch_health" | "monitor_down",
  delivery: Delivery
): Promise<void> {
  if (!transition.isHealthy) {
    await recordSighting(db, nowSec, macName, signal, transition.label, "Stopped or became unhealthy", delivery);
    return;
  }
  await db
    .prepare(
      `UPDATE episodes SET last_seen_at = ?, ended_at = ?
       WHERE account_id = ? AND mac_name = ? AND signal = ? AND subject = ? AND ended_at IS NULL`
    )
    .bind(nowSec, nowSec, FIRST_ACCOUNT_ID, macName, signal, transition.label)
    .run();
}

/** Failed-check Episodes are excluded: they're written only on change, and end on recovery. */
export async function closeStaleEpisodes(db: D1Database, nowSec: number): Promise<number> {
  const cutoff = nowSec - EPISODE_CLOSE_THRESHOLD_SECONDS;
  const result = await db
    .prepare(
      `UPDATE episodes
       SET ended_at = last_seen_at
       WHERE account_id = ? AND ended_at IS NULL AND last_seen_at < ? AND signal NOT IN ('nightloch_health', 'monitor_down')`
    )
    .bind(FIRST_ACCOUNT_ID, cutoff)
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
    const reported = monitors[key] !== undefined && monitors[key] !== null;
    const existing = await db
      .prepare("SELECT is_healthy FROM monitor_states WHERE account_id = ? AND mac_name = ? AND monitor_key = ?")
      .bind(FIRST_ACCOUNT_ID, macName, key)
      .first<{ is_healthy: number }>();
    // Never checked yet (e.g. no Full Disk Access): nothing to say. A check that used to
    // report and now can't counts as failing, so it can't be silenced by blinding it.
    if (!reported && !existing) {
      continue;
    }
    const currentHealthy = reported && Boolean(monitors[key]);

    if (!existing) {
      await db
        .prepare(
          "INSERT INTO monitor_states (account_id, mac_name, monitor_key, is_healthy, changed_at) VALUES (?, ?, ?, ?, ?)"
        )
        .bind(FIRST_ACCOUNT_ID, macName, key, currentHealthy ? 1 : 0, nowSec)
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
          "UPDATE monitor_states SET is_healthy = ?, changed_at = ? WHERE account_id = ? AND mac_name = ? AND monitor_key = ?"
        )
        .bind(currentHealthy ? 1 : 0, nowSec, FIRST_ACCOUNT_ID, macName, key)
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
