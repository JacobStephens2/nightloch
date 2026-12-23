import { Device } from "./macs";
import { PhoneMonitorSnapshot } from "./types";

export const PHONE_CHECKS = [
  { key: "everAccountableInstalled", label: "EverAccountable installation", delivery: "email" },
  { key: "everAccountableAccessibilityEnabled", label: "EverAccountable accessibility service", delivery: "email" },
  { key: "nightlochBatteryExempt", label: "Nightloch battery exemption", delivery: "dashboard" },
  { key: "separateSpacePresent", label: "Separate space detected", delivery: "dashboard" },
] as const;

type PhoneCheck = typeof PHONE_CHECKS[number];

const EVERACCOUNTABLE_GRACE_SECONDS = 10 * 60;

export function phoneReading(check: PhoneCheck, monitors: Partial<PhoneMonitorSnapshot>) {
  if (check.delivery === "email") {
    const reading = monitors[check.key];
    return typeof reading?.healthy === "boolean" && typeof reading.changedAt === "string" &&
        Number.isFinite(Date.parse(reading.changedAt))
      ? { healthy: reading.healthy, changedAt: Math.floor(Date.parse(reading.changedAt) / 1000) }
      : undefined;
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

export async function processPhoneMonitorTransitions(
  db: D1Database, nowSec: number, phone: Device, monitors: Partial<PhoneMonitorSnapshot>,
) {
  const { results } = await db.prepare(
    "SELECT monitor_key, is_healthy, changed_at, pending_since FROM mac_monitor_states WHERE mac_id = ?"
  ).bind(phone.mac_id).all<CheckState & { monitor_key: string }>();
  const states = new Map(results.map((state) => [state.monitor_key, state]));
  const transitions = [];

  for (const check of PHONE_CHECKS) {
    const previous = states.get(check.key);
    const reading = phoneReading(check, monitors);
    if (!previous && (!reading || (check.delivery === "email" && !reading.healthy))) continue;

    let pendingSince = null;
    let isHealthy = reading?.healthy === true;
    if (!isHealthy && check.delivery === "email" && previous?.is_healthy === 1) {
      // A missing reading has no transition timestamp. Keep the start from the
      // first missing Heartbeat, or from an explicit failure it followed.
      const failedAt = reading?.changedAt ?? previous.pending_since ?? nowSec;
      const since = Math.min(nowSec, Math.max(previous.changed_at, failedAt));
      if (nowSec - since < EVERACCOUNTABLE_GRACE_SECONDS) {
        pendingSince = since;
        isHealthy = true;
      }
    }

    const healthy = isHealthy ? 1 : 0;
    if (previous?.is_healthy === healthy && previous.pending_since === pendingSince) continue;
    const changed = previous?.is_healthy !== healthy;
    const updated = await db.prepare(
      `INSERT INTO mac_monitor_states (mac_id, account_id, mac_name, monitor_key, is_healthy, changed_at, pending_since)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE EXISTS (SELECT 1 FROM macs WHERE id = ?1)
       ON CONFLICT(mac_id, monitor_key) DO UPDATE
       SET mac_name = excluded.mac_name, is_healthy = excluded.is_healthy,
           changed_at = excluded.changed_at, pending_since = excluded.pending_since
       WHERE is_healthy IS ?8 AND changed_at IS ?9 AND pending_since IS ?10`
    ).bind(
      phone.mac_id, phone.account_id, phone.mac_name, check.key, healthy,
      changed ? nowSec : previous.changed_at, pendingSince,
      previous?.is_healthy ?? null, previous?.changed_at ?? null, previous?.pending_since ?? null
    ).run();
    if (changed && updated.meta.changes && (previous || !isHealthy)) {
      transitions.push({ label: check.label, isHealthy, delivery: check.delivery });
    }
  }
  return transitions;
}
