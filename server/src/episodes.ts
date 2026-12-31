import { Delivery } from "./delivery";
import { EMAIL_DELIVERY_LEASE_SECONDS, MailSenderForAccount, sendAlertEmail } from "./email";
import { Device } from "./macs";
import {
  BRIEF_STOP_HOLD_SECONDS,
  BRIEF_STOP_REPEAT_SECONDS,
  DEVICE_ADMIN_DISABLED,
  EPISODE_CLOSE_THRESHOLD_SECONDS,
  EpisodeSignal,
  MonitorSnapshot,
} from "./types";

/** Episodes written on a check transition stay open until recovery. */
type MonitorSignal = "nightloch_health" | "monitor_down";
export const RECOVERY_SIGNALS = ["nightloch_health", "monitor_down", DEVICE_ADMIN_DISABLED, "phone_monitor_down", "separate_space"] as const;

export function endsOnRecovery(signal: EpisodeSignal): boolean {
  return RECOVERY_SIGNALS.some((recoverySignal) => recoverySignal === signal);
}

export interface MonitorTransition {
  monitorKey: keyof MonitorSnapshot;
  isHealthy: boolean;
  label: string;
  /** EverAccountable was seen off, which a crash and restart also looks like. */
  mayBeBrief: boolean;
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

export const EVERACCOUNTABLE_KEYS: (keyof MonitorSnapshot)[] = [
  "everAccountableRunning",
  "everAccountableScreenRecordingGranted",
];

export function isEverAccountableCheck(key: keyof MonitorSnapshot): boolean {
  return EVERACCOUNTABLE_KEYS.includes(key);
}

/**
 * Whether a Mac has ever shown a sign of EverAccountable, given the checks on record for it.
 * Until one has, neither check is recorded: a Mac that never had it can't have stopped it (ADR 0004).
 */
export function hasSeenEverAccountable(recorded: { has(key: string): boolean } | undefined): boolean {
  return EVERACCOUNTABLE_KEYS.some((key) => recorded?.has(key));
}

const SECONDS_PER_MINUTE = 60;

export async function recordSighting(
  db: D1Database,
  nowSec: number,
  mac: Device,
  signal: string,
  subject: string,
  detail: string | null,
  delivery: Delivery = "email",
  monitorAlertDueAt: number | null = null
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
      `INSERT INTO episodes (mac_id, account_id, mac_name, signal, subject, detail, started_at, last_seen_at, ended_at, delivery, monitor_alert_due_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
    )
    .bind(mac.mac_id, mac.account_id, mac.mac_name, signal, subject, detail, nowSec, nowSec, delivery, monitorAlertDueAt)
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

/**
 * Opens an Episode when a check fails, and ends it on recovery. Returns how this change is
 * delivered: a first brief EverAccountable stop starts, and may end, as Dashboard-Only (ADR 0004).
 */
export async function recordHealthTransition(
  db: D1Database,
  nowSec: number,
  mac: Device,
  transition: MonitorTransition,
  signal: MonitorSignal,
  delivery: Delivery
): Promise<Delivery> {
  if (!transition.isHealthy) {
    const held = transition.mayBeBrief && !(await stoppedRecently(db, nowSec, mac, signal, transition.label));
    const delivered = held ? "dashboard" : delivery;
    await recordSighting(db, nowSec, mac, signal, transition.label, "Stopped or became unhealthy", delivered,
      held ? nowSec + BRIEF_STOP_HOLD_SECONDS : null);
    return delivered;
  }
  const ended = await db
    .prepare(
      `UPDATE episodes SET last_seen_at = ?1, ended_at = ?1,
         monitor_alert_due_at = CASE delivery WHEN 'dashboard' THEN NULL ELSE monitor_alert_due_at END
       WHERE mac_id = ?2 AND signal = ?3 AND subject = ?4 AND ended_at IS NULL
       RETURNING delivery`
    )
    .bind(nowSec, mac.mac_id, signal, transition.label)
    .first<{ delivery: Delivery }>();
  return ended?.delivery ?? delivery;
}

async function stoppedRecently(
  db: D1Database, nowSec: number, mac: Device, signal: MonitorSignal, label: string
): Promise<boolean> {
  const earlier = await db
    .prepare("SELECT 1 FROM episodes WHERE mac_id = ? AND signal = ? AND subject = ? AND last_seen_at >= ? LIMIT 1")
    .bind(mac.mac_id, signal, label, nowSec - BRIEF_STOP_REPEAT_SECONDS)
    .first();
  return earlier !== null;
}

/** EverAccountable is still off at the next check-in, so its held Alert is due now. */
export async function releaseHeldMonitorAlert(db: D1Database, nowSec: number, mac: Device): Promise<void> {
  await db
    .prepare(
      `UPDATE episodes SET monitor_alert_due_at = ?1
       WHERE mac_id = ?2 AND signal = 'monitor_down' AND subject = ?3 AND ended_at IS NULL
         AND delivery = 'dashboard' AND monitor_alert_due_at > ?1 AND started_at < ?1`
    )
    .bind(nowSec, mac.mac_id, MONITOR_LABELS.everAccountableRunning)
    .run();
}

/** Sends the oldest held Alert that's due. A failed send is retried by the minute job. */
export async function deliverHeldMonitorAlert(
  db: D1Database, mailSenderFor: MailSenderForAccount, nowSec: number
): Promise<void> {
  const leasedUntil = nowSec + EMAIL_DELIVERY_LEASE_SECONDS;
  const alert = await db
    .prepare(
      `UPDATE episodes SET delivery = 'email', monitor_alert_due_at = ?1
       WHERE id = (SELECT id FROM episodes WHERE monitor_alert_due_at <= ?2 ORDER BY monitor_alert_due_at, id LIMIT 1)
       RETURNING id, account_id, mac_name, subject, started_at`
    )
    .bind(leasedUntil, nowSec)
    .first<{ id: number; account_id: number; mac_name: string; subject: string; started_at: number }>();
  if (!alert) return;
  let retryAt: number | null = null;
  try {
    const stoppedAt = new Date(alert.started_at * 1000).toISOString();
    await sendAlertEmail(mailSenderFor(alert.account_id), alert.mac_name,
      `${alert.subject} stopped or became unhealthy on ${alert.mac_name} at ${stoppedAt}.`, `monitor:${alert.id}`);
  } catch (error) {
    console.error("could not send held Monitor Alert", error);
    retryAt = nowSec;
  }
  await db
    .prepare("UPDATE episodes SET monitor_alert_due_at = ? WHERE id = ? AND monitor_alert_due_at = ?")
    .bind(retryAt, alert.id, leasedUntil)
    .run();
}

/** Failed-check Episodes are excluded: they're written only on change, and end on recovery. */
export async function closeStaleEpisodes(db: D1Database, nowSec: number): Promise<number> {
  const cutoff = nowSec - EPISODE_CLOSE_THRESHOLD_SECONDS;
  const result = await db
    .prepare(
      `UPDATE episodes
       SET ended_at = COALESCE(app_install_deadline, last_seen_at)
       WHERE ended_at IS NULL
         AND (app_install_deadline <= ? OR (app_install_deadline IS NULL AND last_seen_at < ?))
         AND signal NOT IN (${RECOVERY_SIGNALS.map(() => "?").join(", ")})`
    )
    .bind(nowSec, cutoff, ...RECOVERY_SIGNALS)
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
  const { results } = await db
    .prepare("SELECT monitor_key, is_healthy FROM mac_monitor_states WHERE mac_id = ?")
    .bind(mac.mac_id)
    .all<{ monitor_key: string; is_healthy: number }>();
  const recorded = new Map(results.map((state) => [state.monitor_key, state]));
  // Either check passing now is a sign too, so permission without a running process still counts as stopped.
  const seenEverAccountable = hasSeenEverAccountable(recorded) || EVERACCOUNTABLE_KEYS.some((key) => monitors[key]);

  for (const key of keys) {
    if (isEverAccountableCheck(key) && !seenEverAccountable) continue;
    const reported = monitors[key] !== undefined && monitors[key] !== null;
    const existing = recorded.get(key);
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
        transitions.push({ monitorKey: key, isHealthy: false, label: MONITOR_LABELS[key], mayBeBrief: false });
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
        // A reading that's missing isn't a crash, so it doesn't wait.
        mayBeBrief: key === "everAccountableRunning" && reported,
      });
    }
  }

  return transitions;
}
