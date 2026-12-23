import { AccountMailSender, EMAIL_DELIVERY_LEASE_SECONDS, MailSenderForAccount } from "./email";
import { Device } from "./macs";
import { DEVICE_ADMIN_DISABLED } from "./types";

export function deviceAdminObservedAt(timestamp: unknown): number | null {
  const milliseconds = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
  return Number.isFinite(milliseconds) ? milliseconds / 1000 : null;
}

const ALERT_COLUMNS = "id, account_id, mac_name, started_at, detail";
const HEARTBEAT_REPORT = "Reported in a Heartbeat";

interface PendingAlert {
  id: number;
  account_id: number;
  mac_name: string;
  started_at: number;
  detail: string | null;
}

async function deliverAlert(db: D1Database, mailSender: AccountMailSender, episode: PendingAlert, lease: number): Promise<void> {
  const when = new Date(Math.round(episode.started_at * 1000)).toISOString();
  const state = episode.detail === HEARTBEAT_REPORT ? "was off" : "was turned off";
  try {
    await mailSender.notifyPartners(
      `Accountability check-in needed (${episode.mac_name})`,
      `Device admin ${state} on the Phone named ${episode.mac_name} at ${when}. With device admin off, Nightloch can be uninstalled.`,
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
  const lease = nowSec + EMAIL_DELIVERY_LEASE_SECONDS;
  const detail = source === "heartbeat" ? HEARTBEAT_REPORT : null;
  const writes = [
    db.prepare(
      `UPDATE episodes SET last_seen_at = ?1
       WHERE mac_id = ?2 AND signal = ?3 AND ended_at IS NULL AND last_seen_at < ?1`
    ).bind(observedAt, phone.mac_id, DEVICE_ADMIN_DISABLED),
  ];
  if (source === "message") {
    // A Phone that sends its removal notice before its first Heartbeat can still go silent.
    writes.push(db.prepare(
      `UPDATE macs SET first_device_admin_notice_at = ?1
       WHERE id = ?2 AND first_device_admin_notice_at IS NULL AND last_heartbeat_at IS NULL`
    ).bind(nowSec, phone.mac_id));
  }
  // Deduplicate within the observed period. A later recovery can already be in the
  // Heartbeat history when an earlier disable message first reaches the Worker.
  const results = await db.batch<PendingAlert>([...writes, db.prepare(
    `WITH observed AS (
       SELECT id, account_id, (SELECT MIN(device_admin_enabled_at) FROM heartbeats
         WHERE mac_id = ?1 AND device_admin_enabled_at >= ?4) AS recovered_at
       FROM macs WHERE id = ?1
     )
     INSERT INTO episodes (mac_id, account_id, mac_name, signal, subject, started_at, last_seen_at, ended_at, detail, delivery, device_admin_alert_retry_at)
     SELECT id, account_id, ?2, ?3, ?2, ?4, COALESCE(recovered_at, ?4), recovered_at, ?5, 'email', ?6
     FROM observed
     WHERE NOT EXISTS (SELECT 1 FROM episodes WHERE mac_id = ?1 AND signal = ?3
                       AND (ended_at IS NULL OR ended_at >= ?4)
                       AND (recovered_at IS NULL OR started_at <= recovered_at))
     RETURNING ${ALERT_COLUMNS}`
  ).bind(phone.mac_id, phone.mac_name, DEVICE_ADMIN_DISABLED, observedAt, detail, lease)]);
  const episode = results.at(-1)?.results[0];
  if (episode) await deliverAlert(db, mailSender, episode, lease);
}

export async function recordDeviceAdminEnabled(
  db: D1Database,
  phone: Device,
  observedAt: number,
  nowSec: number,
  mailSender: AccountMailSender,
): Promise<void> {
  const lease = nowSec + EMAIL_DELIVERY_LEASE_SECONDS;
  // A delayed recovery can split an open Episode if it precedes an off observation
  // we already received. Keep that observation as a separate Episode and Alert.
  const [{ results: [episode] }] = await db.batch<PendingAlert>([
    db.prepare(
      `INSERT INTO episodes (mac_id, account_id, mac_name, signal, subject, started_at, last_seen_at, detail, delivery, device_admin_alert_retry_at)
       SELECT mac_id, account_id, mac_name, signal, subject, last_seen_at, last_seen_at, ?4, 'email', ?5
       FROM episodes
       WHERE mac_id = ?2 AND signal = ?3 AND ended_at IS NULL AND started_at <= ?1 AND last_seen_at > ?1
       RETURNING ${ALERT_COLUMNS}`
    ).bind(observedAt, phone.mac_id, DEVICE_ADMIN_DISABLED, HEARTBEAT_REPORT, lease),
    db.prepare(
      `UPDATE episodes SET last_seen_at = ?1, ended_at = ?1
       WHERE mac_id = ?2 AND signal = ?3 AND ended_at IS NULL AND started_at <= ?1`
    ).bind(observedAt, phone.mac_id, DEVICE_ADMIN_DISABLED),
  ]);
  if (episode) await deliverAlert(db, mailSender, episode, lease);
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
