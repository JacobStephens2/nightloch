import { Delivery } from "./delivery";
import { Device } from "./macs";
import { DEVICE_ADMIN_DISABLED, EPISODE_CLOSE_THRESHOLD_SECONDS, EpisodeSignal, MonitorSnapshot } from "./types";

/** Episodes written on a check transition stay open until recovery. */
type MonitorSignal = "nightloch_health" | "monitor_down";
export const RECOVERY_SIGNALS = ["nightloch_health", "monitor_down", DEVICE_ADMIN_DISABLED] as const;

export function endsOnRecovery(signal: EpisodeSignal): boolean {
  return RECOVERY_SIGNALS.some((recoverySignal) => recoverySignal === signal);
}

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

const SECONDS_PER_MINUTE = 60;

export async function recordSighting(
  db: D1Database,
  nowSec: number,
  mac: Device,
  signal: string,
  subject: string,
  detail: string | null,
  delivery: Delivery = "email"
): Promise<{ opened: boolean }> {
  const existing = await db
    .prepare(
      `SELECT id FROM episodes
       WHERE mac_id = ? AND signal = ? AND subject = ? AND ended_at IS NULL
       ORDER BY started_at DESC LIMIT 1`
    )
    .bind(mac.mac_id, signal, subject)
    .first<{ id: number }>();

  if (existing) {
    const minuteStart = Math.floor(nowSec / SECONDS_PER_MINUTE) * SECONDS_PER_MINUTE;
    await db
      // Write the first sighting in each minute so the Dashboard's minute-resolution
      // times stay current without writing every 5 s against D1's daily limit.
      .prepare(
        `UPDATE episodes SET last_seen_at = ?, detail = COALESCE(?, detail)
         WHERE id = ? AND last_seen_at < ?`
      )
      .bind(nowSec, detail, existing.id, minuteStart)
      .run();
    return { opened: false };
  }

  await db
    .prepare(
      `INSERT INTO episodes (mac_id, account_id, mac_name, signal, subject, detail, started_at, last_seen_at, ended_at, delivery)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
    )
    .bind(mac.mac_id, mac.account_id, mac.mac_name, signal, subject, detail, nowSec, nowSec, delivery)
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
  mac: Device,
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
         WHERE mac_id = ?3 AND signal = ?4 AND subject = ?5
           AND talked_at IS NULL AND false_alarm IS NULL
           AND started_at <= ?1 + ?6 AND last_seen_at >= ?1 - ?6
         ORDER BY started_at LIMIT 1
       )`
    )
    .bind(seenAt, detail, mac.mac_id, signal, subject, EPISODE_CLOSE_THRESHOLD_SECONDS)
    .run();
  if ((joined.meta.changes ?? 0) > 0) {
    return { opened: false };
  }
  await db
    .prepare(
      `INSERT INTO episodes (mac_id, account_id, mac_name, signal, subject, detail, started_at, last_seen_at, ended_at, delivery)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, ?8, ?9)`
    )
    .bind(
      mac.mac_id,
      mac.account_id,
      mac.mac_name,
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
  mac: Device,
  transition: MonitorTransition,
  signal: MonitorSignal,
  delivery: Delivery
): Promise<void> {
  if (!transition.isHealthy) {
    await recordSighting(db, nowSec, mac, signal, transition.label, "Stopped or became unhealthy", delivery);
    return;
  }
  await db
    .prepare(
      `UPDATE episodes SET last_seen_at = ?, ended_at = ?
       WHERE mac_id = ? AND signal = ? AND subject = ? AND ended_at IS NULL`
    )
    .bind(nowSec, nowSec, mac.mac_id, signal, transition.label)
    .run();
}

/** Failed-check Episodes are excluded: they're written only on change, and end on recovery. */
export async function closeStaleEpisodes(db: D1Database, nowSec: number): Promise<number> {
  const cutoff = nowSec - EPISODE_CLOSE_THRESHOLD_SECONDS;
  const result = await db
    .prepare(
      `UPDATE episodes
       SET ended_at = CASE WHEN app_change_id IS NULL THEN last_seen_at ELSE started_at + ? END
       WHERE ended_at IS NULL AND last_seen_at <= ?
         AND (last_seen_at < ? OR app_change_id IS NOT NULL)
         AND signal NOT IN (${RECOVERY_SIGNALS.map(() => "?").join(", ")})`
    )
    .bind(EPISODE_CLOSE_THRESHOLD_SECONDS, cutoff, cutoff, ...RECOVERY_SIGNALS)
    .run();
  return result.meta.changes ?? 0;
}

export async function processMonitorTransitions(
  db: D1Database,
  nowSec: number,
  mac: Device,
  monitors: Partial<MonitorSnapshot>
): Promise<MonitorTransition[]> {
  const keys = Object.keys(MONITOR_LABELS) as (keyof MonitorSnapshot)[];
  const transitions: MonitorTransition[] = [];

  for (const key of keys) {
    const reported = monitors[key] !== undefined && monitors[key] !== null;
    const existing = await db
      .prepare("SELECT is_healthy FROM mac_monitor_states WHERE mac_id = ? AND monitor_key = ?")
      .bind(mac.mac_id, key)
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
          "INSERT INTO mac_monitor_states (mac_id, account_id, mac_name, monitor_key, is_healthy, changed_at) VALUES (?, ?, ?, ?, ?, ?)"
        )
        .bind(mac.mac_id, mac.account_id, mac.mac_name, key, currentHealthy ? 1 : 0, nowSec)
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
          "UPDATE mac_monitor_states SET mac_name = ?, is_healthy = ?, changed_at = ? WHERE mac_id = ? AND monitor_key = ?"
        )
        .bind(mac.mac_name, currentHealthy ? 1 : 0, nowSec, mac.mac_id, key)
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
