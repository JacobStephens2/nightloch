import { PHONE_CHECK_POLICY } from "./delivery";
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
        check.kind === "separateSpace" ? null : "Stopped or became unhealthy", at, Math.max(at, nowSec), delivery);
  if (delivery === "dashboard") return [episode];
  return [episode, db.prepare(
    `INSERT INTO phone_monitor_alerts (mac_id, mac_name, check_label, is_recovery, occurred_at, retry_at)
     SELECT ?, ?, ?, ?, ?, ? WHERE changes() > 0`
  ).bind(phone.mac_id, phone.mac_name, check.label, isRecovery ? 1 : 0, at, nowSec)];
}

interface PendingHeartbeat {
  id: number;
  mac_name: string;
  received_at: number;
  received_at_ms: number;
  phone_monitors_observed_at: number;
  monitors_json: string;
  phone_monitor_revision: number;
  next_received_at: number | null;
  next_observed_at: number | null;
  next_monitors_json: string | null;
}

export async function recordPhoneMonitorReadings(db: D1Database, phone: Device): Promise<void> {
  const nextHeartbeat = db.prepare(
    `WITH pending AS (
       SELECT id, mac_id, mac_name, received_at, received_at_ms, phone_monitors_observed_at, monitors_json
       FROM heartbeats WHERE mac_id = ? AND phone_monitors_pending = 1
       ORDER BY phone_monitors_observed_at, received_at_ms, id LIMIT 1
     )
     SELECT pending.*, macs.phone_monitor_revision,
            newer.received_at AS next_received_at,
            newer.phone_monitors_observed_at AS next_observed_at, newer.monitors_json AS next_monitors_json
     FROM pending JOIN macs ON macs.id = pending.mac_id
     LEFT JOIN heartbeats newer ON newer.id = (
       SELECT h.id FROM heartbeats h
       WHERE h.mac_id = pending.mac_id AND h.phone_monitors_pending = 0 AND h.phone_monitors_observed_at IS NOT NULL
         AND (h.phone_monitors_observed_at, h.received_at_ms, h.id) >
             (pending.phone_monitors_observed_at, pending.received_at_ms, pending.id)
       ORDER BY h.phone_monitors_observed_at, h.received_at_ms, h.id LIMIT 1
     )`
  ).bind(phone.mac_id);
  // Limit how much of a backlog one request can take from the D1 call budget.
  for (let remaining = 4; remaining > 0; remaining--) {
    const heartbeat = await nextHeartbeat.first<PendingHeartbeat>();
    if (!heartbeat) return;
    await applyPhoneMonitorReadings(db, { ...phone, mac_name: heartbeat.mac_name }, heartbeat);
  }
}

async function applyPhoneMonitorReadings(db: D1Database, phone: Device, heartbeat: PendingHeartbeat): Promise<void> {
  const nowSec = heartbeat.received_at;
  const monitors: Partial<PhoneMonitorSnapshot> = JSON.parse(heartbeat.monitors_json);
  const newer = heartbeat.next_observed_at === null || heartbeat.next_received_at === null ||
    heartbeat.next_monitors_json === null ? null : {
      receivedAt: heartbeat.next_received_at,
      observedAt: heartbeat.next_observed_at,
      monitors: JSON.parse(heartbeat.next_monitors_json) as Partial<PhoneMonitorSnapshot>,
    };
  const { results } = await db.prepare(
    "SELECT monitor_key, is_healthy, changed_at, pending_since FROM mac_monitor_states WHERE mac_id = ?"
  ).bind(phone.mac_id).all<CheckState & { monitor_key: string }>();
  const states = new Map(results.map((state) => [state.monitor_key, state]));
  const writes = [db.prepare(
    `UPDATE heartbeats SET phone_monitors_pending = 2 WHERE id = ?1 AND phone_monitors_pending = 1
       AND EXISTS (SELECT 1 FROM macs WHERE id = ?2 AND phone_monitor_revision = ?3)
       AND NOT EXISTS (
         SELECT 1 FROM heartbeats WHERE mac_id = ?2 AND phone_monitors_pending = 1
           AND (phone_monitors_observed_at, received_at_ms, id) < (?4, ?5, ?1)
       )`
  ).bind(heartbeat.id, phone.mac_id, heartbeat.phone_monitor_revision,
    heartbeat.phone_monitors_observed_at, heartbeat.received_at_ms)];

  for (const check of PHONE_CHECKS) {
    let previous: CheckState | undefined = states.get(check.key);
    let reading = phoneReading(check, monitors);
    if (!previous && (!reading || (check.kind === "everAccountable" && !reading.healthy))) continue;
    // An omitted reading loses visibility into the space. Only an explicit
    // reading can say a space appeared or went away.
    if (!reading && check.kind === "separateSpace") continue;

    let observedAt = heartbeat.phone_monitors_observed_at;
    let receivedAt = nowSec;
    let initializeFromOlder = false;
    let completedOutage: number | null = null;
    if (newer) {
      const nextReading = phoneReading(check, newer.monitors);
      if (!previous && reading?.healthy) {
        // The later sample could not establish an EverAccountable check on its own.
        previous = {
          is_healthy: 1,
          changed_at: Math.min(observedAt, reading.changedAt ?? observedAt),
          pending_since: null,
        };
        initializeFromOlder = true;
      } else {
        if (previous?.is_healthy !== 1 || previous.pending_since !== null ||
            reading?.healthy !== false || !nextReading?.healthy) continue;
        // A newer healthy sample was already applied. Record the closed Episode
        // while keeping the live state at the newer observation.
        const stoppedAt = Math.max(previous.changed_at, Math.min(observedAt, reading.changedAt ?? observedAt));
        const endedAt = Math.min(newer.observedAt, nextReading.changedAt ?? newer.observedAt);
        const grace = check.kind === "everAccountable" ? EVERACCOUNTABLE_GRACE_SECONDS : 1;
        if (endedAt - stoppedAt < grace) continue;
        completedOutage = stoppedAt;
      }
      reading = nextReading ?? (check.kind === "separateSpace" ? reading : undefined);
      observedAt = newer.observedAt;
      receivedAt = newer.receivedAt;
    }

    let pendingSince = null;
    let isHealthy = reading?.healthy === true;
    const recoveredAt = reading?.healthy
      ? Math.max(previous?.changed_at ?? -Infinity, Math.min(observedAt, reading.changedAt ?? observedAt))
      : receivedAt;
    let changedAt = recoveredAt;
    if (!isHealthy && check.kind === "everAccountable" && previous?.is_healthy === 1) {
      // A missing reading has no transition timestamp. Keep the start from the
      // first missing Heartbeat, or from an explicit failure it followed.
      const failedAt = reading?.changedAt ?? previous.pending_since ?? receivedAt;
      const checkedAt = reading ? observedAt : receivedAt;
      changedAt = Math.max(previous.changed_at, Math.min(checkedAt, failedAt));
      // The Phone's clock can date the change after this sample. That must not
      // restart the grace period, or Partners are never told it stayed off.
      if (previous.pending_since != null && (reading?.changedAt ?? 0) > checkedAt) {
        changedAt = Math.min(changedAt, previous.pending_since);
      }
      if (checkedAt - changedAt < EVERACCOUNTABLE_GRACE_SECONDS) {
        pendingSince = changedAt;
        isHealthy = true;
      }
    }

    const healthy = isHealthy ? 1 : 0;
    if (!initializeFromOlder && completedOutage === null &&
        previous?.is_healthy === healthy && previous.pending_since === pendingSince) continue;
    const changed = previous?.is_healthy !== healthy;
    const pendingRecovery = reading?.healthy && reading.changedAt !== undefined ? previous?.pending_since : null;
    const finishedOutage = completedOutage ?? (
      pendingRecovery != null && recoveredAt - pendingRecovery >= EVERACCOUNTABLE_GRACE_SECONDS ? pendingRecovery : null
    );
    const recordChangeTime = changed || pendingRecovery != null || completedOutage !== null;
    // Only the first batch processing this Heartbeat can apply these changes.
    writes.push(db.prepare(
      `INSERT INTO mac_monitor_states (mac_id, account_id, mac_name, monitor_key, is_healthy, changed_at, pending_since)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE EXISTS (SELECT 1 FROM macs WHERE id = ?1)
         AND EXISTS (SELECT 1 FROM heartbeats WHERE id = ?8 AND phone_monitors_pending = 2)
       ON CONFLICT(mac_id, monitor_key) DO UPDATE
       SET mac_name = excluded.mac_name, is_healthy = excluded.is_healthy,
           changed_at = excluded.changed_at, pending_since = excluded.pending_since`
    ).bind(
      phone.mac_id, phone.account_id, phone.mac_name, check.key, healthy,
      recordChangeTime ? changedAt : previous?.changed_at ?? changedAt, pendingSince, heartbeat.id
    ));
    if (changed && (previous || !isHealthy)) {
      writes.push(...preparePhoneEpisodeChange(db, phone, check, isHealthy, changedAt, nowSec));
    } else if (finishedOutage !== null) {
      // A qualifying outage can recover before the next Heartbeat reports it.
      writes.push(
        ...preparePhoneEpisodeChange(db, phone, check, false, finishedOutage, nowSec),
        ...preparePhoneEpisodeChange(db, phone, check, true, changedAt, nowSec)
      );
    }
  }
  writes.push(
    db.prepare(`UPDATE macs SET phone_monitor_revision = phone_monitor_revision + 1 WHERE id = ?
      AND EXISTS (SELECT 1 FROM heartbeats WHERE id = ? AND phone_monitors_pending = 2)`).bind(phone.mac_id, heartbeat.id),
    db.prepare("UPDATE heartbeats SET phone_monitors_pending = 0 WHERE id = ? AND phone_monitors_pending = 2").bind(heartbeat.id),
  );
  await db.batch(writes);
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
  // A Heartbeat can report two outage/recovery pairs. The shared minute job retries one Alert.
  for (let remaining = phoneId === null ? 1 : 4; remaining > 0; remaining--) {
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
