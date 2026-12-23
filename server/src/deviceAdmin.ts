import { AccountMailSender, EMAIL_DELIVERY_LEASE_SECONDS, MailSenderForAccount } from "./email";
import { Device } from "./macs";
import { DEVICE_ADMIN_DISABLED } from "./types";

export function deviceAdminObservedAt(timestamp: unknown): number | null {
  const milliseconds = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
  return Number.isFinite(milliseconds) ? milliseconds / 1000 : null;
}

const ALERT_COLUMNS = "id, account_id, mac_name, started_at, detail";

interface PendingAlert {
  id: number;
  account_id: number;
  mac_name: string;
  started_at: number;
  detail: string;
}

async function deliverAlert(db: D1Database, mailSender: AccountMailSender, episode: PendingAlert, lease: number): Promise<void> {
  const when = new Date(Math.round(episode.started_at * 1000)).toISOString();
  try {
    await mailSender.notifyPartners(
      `Accountability check-in needed (${episode.mac_name})`,
      `${episode.detail} on the Phone named ${episode.mac_name} at ${when}. With device admin off, Nightloch can be uninstalled.`,
      { idempotencyScope: `device-admin-disabled/${episode.id}` },
    );
  } catch (error) {
    console.error("could not send device admin Alert", error);
    return;
  }
  await db.prepare("UPDATE episodes SET device_admin_alert_retry_at = NULL WHERE id = ? AND device_admin_alert_retry_at = ?")
    .bind(episode.id, lease).run();
}

export async function recordDeviceAdminDisabled(
  db: D1Database,
  phone: Device,
  observedAt: number,
  nowSec: number,
  source: "message" | "heartbeat",
  mailSender: AccountMailSender,
): Promise<void> {
  // Check and insert in one statement so the notice and Heartbeat can arrive together.
  // A retried observation from before a recorded recovery cannot reopen the Episode.
  const lease = nowSec + EMAIL_DELIVERY_LEASE_SECONDS;
  const detail = source === "message" ? "Device admin was turned off" : "Device admin was off";
  const episode = await db.prepare(
    `INSERT INTO episodes (mac_id, account_id, mac_name, signal, subject, started_at, last_seen_at, detail, delivery, device_admin_alert_retry_at)
     SELECT ?1, ?2, ?3, ?4, ?3, ?5, ?5, ?6, 'email', ?7
     WHERE EXISTS (SELECT 1 FROM macs WHERE id = ?1)
       AND NOT EXISTS (SELECT 1 FROM episodes WHERE mac_id = ?1 AND signal = ?4
                        AND (ended_at IS NULL OR ended_at >= ?5))
     RETURNING ${ALERT_COLUMNS}`
  ).bind(phone.mac_id, phone.account_id, phone.mac_name, DEVICE_ADMIN_DISABLED, observedAt, detail, lease).first<PendingAlert>();
  if (episode) await deliverAlert(db, mailSender, episode, lease);
}

export async function recordDeviceAdminEnabled(db: D1Database, phone: Device, observedAt: number): Promise<void> {
  await db.prepare(
    `UPDATE episodes SET last_seen_at = ?1, ended_at = ?1
     WHERE mac_id = ?2 AND signal = ?3 AND ended_at IS NULL AND started_at <= ?1`
  ).bind(observedAt, phone.mac_id, DEVICE_ADMIN_DISABLED).run();
}

export async function deliverPendingDeviceAdminAlert(db: D1Database, mailSenderFor: MailSenderForAccount, nowSec: number): Promise<void> {
  const lease = nowSec + EMAIL_DELIVERY_LEASE_SECONDS;
  const episode = await db.prepare(
    `UPDATE episodes SET device_admin_alert_retry_at = ?1
     WHERE id = (SELECT id FROM episodes WHERE device_admin_alert_retry_at <= ?2
                 ORDER BY device_admin_alert_retry_at, id LIMIT 1)
     RETURNING ${ALERT_COLUMNS}`
  ).bind(lease, nowSec).first<PendingAlert>();
  if (episode) await deliverAlert(db, mailSenderFor(episode.account_id), episode, lease);
}
