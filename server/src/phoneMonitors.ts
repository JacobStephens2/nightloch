import { EMAIL_DELIVERY_LEASE_SECONDS, MailSenderForAccount, sendAlertEmail } from "./email";
import { Device } from "./macs";
import { PhoneMonitorSnapshot } from "./types";

export const PHONE_CHECKS = [
  { key: "everAccountableInstalled", label: "EverAccountable installation", kind: "everAccountable" },
  { key: "everAccountableAccessibilityEnabled", label: "EverAccountable accessibility service", kind: "everAccountable" },
  { key: "nightlochBatteryExempt", label: "Nightloch battery exemption", kind: "nightloch" },
  { key: "separateSpacePresent", label: "Separate space detected", kind: "separateSpace" },
] as const;

type PhoneCheck = typeof PHONE_CHECKS[number];

const PHONE_CHECK_POLICY = {
  everAccountable: { signal: "phone_monitor_down", delivery: "email" },
  nightloch: { signal: "nightloch_health", delivery: "dashboard" },
  separateSpace: { signal: "separate_space", delivery: "dashboard" },
} as const;

export const PHONE_DASHBOARD_ONLY_CHECKS = PHONE_CHECKS.filter(
  (check) => PHONE_CHECK_POLICY[check.kind].delivery === "dashboard"
);

const EVERACCOUNTABLE_GRACE_SECONDS = 10 * 60;
const ALERT_RETRY_SECONDS = 60;

export function phoneReading(check: PhoneCheck, monitors: Partial<PhoneMonitorSnapshot>) {
  if (check.kind === "everAccountable") {
    const reading = monitors[check.key];
    if (typeof reading?.healthy !== "boolean" || typeof reading.changedAt !== "string") return undefined;
    const changedAt = Date.parse(reading.changedAt);
    return Number.isFinite(changedAt) ? { healthy: reading.healthy, changedAt: Math.floor(changedAt / 1000) } : undefined;
  }
  const present = monitors[check.key];
  if (typeof present !== "boolean") return undefined;
  return { healthy: check.key === "separateSpacePresent" ? !present : present, changedAt: undefined };
}

interface CheckState {
  is_healthy: number;
  changed_at: number;
  pending_since: number | null;
}

/** These writes follow the guarded check update in the same batch. */
function preparePhoneEpisodeChange(
  db: D1Database, phone: Device, check: PhoneCheck, isRecovery: boolean, at: number, nowSec: number,
): D1PreparedStatement[] {
  const { signal, delivery } = PHONE_CHECK_POLICY[check.kind];
  const episode = isRecovery
    ? db.prepare(
        `UPDATE episodes SET last_seen_at = ?1, ended_at = ?1
         WHERE changes() > 0 AND mac_id = ?2 AND signal = ?3 AND subject = ?4 AND ended_at IS NULL`
      ).bind(at, phone.mac_id, signal, check.label)
    : db.prepare(
        `INSERT INTO episodes (mac_id, account_id, mac_name, signal, subject, detail, started_at, last_seen_at, delivery)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() > 0`
      ).bind(phone.mac_id, phone.account_id, phone.mac_name, signal, check.label,
        check.kind === "separateSpace" ? null : "Stopped or became unhealthy", at, nowSec, delivery);
  if (delivery === "dashboard") return [episode];
  return [episode, db.prepare(
    `INSERT INTO phone_monitor_alerts (mac_id, mac_name, check_label, is_recovery, occurred_at, retry_at)
     SELECT ?, ?, ?, ?, ?, ? WHERE changes() > 0`
  ).bind(phone.mac_id, phone.mac_name, check.label, isRecovery ? 1 : 0, at, nowSec)];
}

export async function recordPhoneMonitorReadings(
  db: D1Database, nowSec: number, phone: Device, heartbeatId: number, monitors: Partial<PhoneMonitorSnapshot>,
): Promise<void> {
  const { results } = await db.prepare(
    "SELECT monitor_key, is_healthy, changed_at, pending_since FROM mac_monitor_states WHERE mac_id = ?"
  ).bind(phone.mac_id).all<CheckState & { monitor_key: string }>();
  const states = new Map(results.map((state) => [state.monitor_key, state]));
  const writes: D1PreparedStatement[] = [];

  for (const check of PHONE_CHECKS) {
    const previous = states.get(check.key);
    const reading = phoneReading(check, monitors);
    if (!previous && (!reading || (check.kind === "everAccountable" && !reading.healthy))) continue;
    // An omitted reading loses visibility into the space. Only an explicit
    // reading can say a space appeared or went away.
    if (!reading && check.kind === "separateSpace") continue;

    let pendingSince = null;
    let isHealthy = reading?.healthy === true;
    let changedAt = nowSec;
    if (!isHealthy && check.kind === "everAccountable" && previous?.is_healthy === 1) {
      // A missing reading has no transition timestamp. Keep the start from the
      // first missing Heartbeat, or from an explicit failure it followed.
      const failedAt = reading?.changedAt ?? previous.pending_since ?? nowSec;
      changedAt = Math.min(nowSec, Math.max(previous.changed_at, failedAt));
      if (nowSec - changedAt < EVERACCOUNTABLE_GRACE_SECONDS) {
        pendingSince = changedAt;
        isHealthy = true;
      }
    }

    const healthy = isHealthy ? 1 : 0;
    if (previous?.is_healthy === healthy && previous.pending_since === pendingSince) continue;
    const changed = previous?.is_healthy !== healthy;
    // An overlapping request can make this Heartbeat stale before these writes run.
    writes.push(db.prepare(
      `INSERT INTO mac_monitor_states (mac_id, account_id, mac_name, monitor_key, is_healthy, changed_at, pending_since)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE EXISTS (SELECT 1 FROM macs WHERE id = ?1)
         AND ?11 = (SELECT id FROM heartbeats WHERE mac_id = ?1 ORDER BY received_at DESC, id DESC LIMIT 1)
       ON CONFLICT(mac_id, monitor_key) DO UPDATE
       SET mac_name = excluded.mac_name, is_healthy = excluded.is_healthy,
           changed_at = excluded.changed_at, pending_since = excluded.pending_since
       WHERE is_healthy IS ?8 AND changed_at IS ?9 AND pending_since IS ?10`
    ).bind(
      phone.mac_id, phone.account_id, phone.mac_name, check.key, healthy,
      changed ? nowSec : previous.changed_at, pendingSince,
      previous?.is_healthy ?? null, previous?.changed_at ?? null, previous?.pending_since ?? null, heartbeatId
    ));
    if (changed && (previous || !isHealthy)) {
      writes.push(...preparePhoneEpisodeChange(db, phone, check, isHealthy, changedAt, nowSec));
    } else if (check.kind === "everAccountable" && reading?.healthy && reading.changedAt !== undefined &&
        previous?.pending_since != null) {
      // A qualifying outage can recover before the next Heartbeat reports it.
      const recoveredAt = Math.min(nowSec, reading.changedAt);
      if (recoveredAt - previous.pending_since >= EVERACCOUNTABLE_GRACE_SECONDS) {
        writes.push(
          ...preparePhoneEpisodeChange(db, phone, check, false, previous.pending_since, nowSec),
          ...preparePhoneEpisodeChange(db, phone, check, true, recoveredAt, nowSec)
        );
      }
    }
  }
  if (writes.length > 0) await db.batch(writes);
}

interface PendingAlert {
  id: number;
  account_id: number;
  mac_name: string;
  check_label: string;
  is_recovery: number;
  occurred_at: number;
}

export async function deliverPhoneMonitorAlerts(
  db: D1Database, nowSec: number, mailSenderFor: MailSenderForAccount, phoneId: string | null = null,
): Promise<void> {
  const leasedUntil = nowSec + EMAIL_DELIVERY_LEASE_SECONDS;
  // Claim each Phone's oldest Alert first so a recovery can't overtake its outage.
  for (let remaining = 20; remaining > 0; remaining--) {
    const alert = await db.prepare(
      `UPDATE phone_monitor_alerts SET retry_at = ?1 WHERE id = (
         SELECT queued.id FROM phone_monitor_alerts queued
         WHERE queued.retry_at <= ?2 AND (?3 IS NULL OR queued.mac_id = ?3)
           AND queued.id = (SELECT MIN(id) FROM phone_monitor_alerts WHERE mac_id = queued.mac_id)
         ORDER BY queued.retry_at, queued.id LIMIT 1
       )
       RETURNING id, mac_name, check_label, is_recovery, occurred_at,
                 (SELECT account_id FROM macs WHERE id = phone_monitor_alerts.mac_id) AS account_id`
    ).bind(leasedUntil, nowSec, phoneId).first<PendingAlert>();
    if (!alert) return;
    const change = alert.is_recovery ? "recovered" : "stopped or became unhealthy";
    const time = new Date(alert.occurred_at * 1000).toISOString();
    try {
      await sendAlertEmail(mailSenderFor(alert.account_id), alert.mac_name,
        `${alert.check_label} ${change} on ${alert.mac_name} at ${time}.`, `phone-monitor:${alert.id}`);
    } catch (error) {
      console.error("could not send Phone Monitor Alert", error);
      await db.prepare("UPDATE phone_monitor_alerts SET retry_at = ? WHERE id = ? AND retry_at = ?")
        .bind(nowSec + ALERT_RETRY_SECONDS, alert.id, leasedUntil).run();
      continue;
    }
    await db.prepare("DELETE FROM phone_monitor_alerts WHERE id = ?").bind(alert.id).run();
  }
}
