import { AccountMailSender, EMAIL_DELIVERY_LEASE_SECONDS, MailSenderForAccount } from "./email";
import { Device } from "./macs";
import { DEVICE_ADMIN_DISABLED } from "./types";

export function deviceAdminObservedAt(timestamp: unknown, nowSec: number): number | null {
  const milliseconds = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
  // The Phone's holder controls its clock (ADR 0002). A report dated after the server
  // receives it would open an off period that no later honest recovery can close, and
  // every following Alert would be swallowed into it, so never date a report in the future.
  return Number.isFinite(milliseconds) ? Math.min(milliseconds / 1000, nowSec) : null;
}

const ALERT_COLUMNS = "id, account_id, mac_name, started_at, detail";
const EPISODE_COLUMNS = `mac_id, account_id, mac_name, signal, subject, started_at, last_seen_at, ended_at,
                         device_admin_start_observation_id, device_admin_end_observation_id, detail, delivery, device_admin_alert_retry_at`;
const HEARTBEAT_REPORT = "Reported in a Heartbeat";
type ObservationState = "notice" | "disabled" | "enabled";

function prepareObservation(db: D1Database, phone: Device, state: ObservationState, observedAt: number, nowSec: number): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO device_admin_observations (mac_id, observed_at, received_at, state, mac_name)
     SELECT id, ?2, ?3, ?4, ?5 FROM macs WHERE id = ?1
     ON CONFLICT (mac_id, observed_at, state) DO NOTHING`
  ).bind(phone.mac_id, observedAt, nowSec, state, phone.mac_name);
}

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
  source: Exclude<ObservationState, "enabled">,
  mailSender: AccountMailSender,
): Promise<void> {
  const lease = nowSec + EMAIL_DELIVERY_LEASE_SECONDS;
  const writes = [
    prepareObservation(db, phone, source, observedAt, nowSec),
    db.prepare(
      `UPDATE episodes SET last_seen_at = ?1
       WHERE mac_id = ?2 AND signal = ?3 AND ended_at IS NULL AND last_seen_at < ?1`
    ).bind(observedAt, phone.mac_id, DEVICE_ADMIN_DISABLED),
  ];
  if (source === "notice") {
    // A Phone that sends its removal notice before its first Heartbeat can still go silent.
    writes.push(db.prepare(
      `UPDATE macs SET first_device_admin_notice_at = ?1
       WHERE id = ?2 AND first_device_admin_notice_at IS NULL AND last_heartbeat_at IS NULL`
    ).bind(nowSec, phone.mac_id));
  }
  // The first later enabled observation ends this off period. A recovery already
  // received at exactly the same timestamp precedes the new off observation.
  const results = await db.batch<PendingAlert>([...writes, db.prepare(
    `WITH observed AS (
       SELECT off.*, m.account_id, (
         SELECT on_state.id FROM device_admin_observations on_state
         WHERE on_state.mac_id = off.mac_id AND on_state.state = 'enabled'
           AND (on_state.observed_at, on_state.id) > (off.observed_at, off.id)
         ORDER BY on_state.observed_at, on_state.id LIMIT 1
       ) AS recovery_id
       FROM device_admin_observations off JOIN macs m ON m.id = off.mac_id
       WHERE off.mac_id = ?1 AND off.observed_at = ?2 AND off.state = ?3
     )
     INSERT INTO episodes (${EPISODE_COLUMNS})
     SELECT off.mac_id, off.account_id, off.mac_name, ?4, off.mac_name, off.observed_at, off.observed_at, recovery.observed_at,
            off.id, recovery.id, CASE off.state WHEN 'disabled' THEN ?5 END, 'email', ?6
     FROM observed off LEFT JOIN device_admin_observations recovery ON recovery.id = off.recovery_id
     WHERE NOT EXISTS (
       SELECT 1 FROM episodes e WHERE e.mac_id = off.mac_id AND e.signal = ?4
         AND (e.ended_at IS NULL OR (e.ended_at, e.device_admin_end_observation_id) > (off.observed_at, off.id))
         AND (recovery.id IS NULL OR (e.started_at, e.device_admin_start_observation_id) < (recovery.observed_at, recovery.id))
     )
     RETURNING ${ALERT_COLUMNS}`
  ).bind(phone.mac_id, observedAt, source, DEVICE_ADMIN_DISABLED, HEARTBEAT_REPORT, lease)]);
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
  const recovery = `recovery AS (SELECT id, observed_at FROM device_admin_observations
    WHERE mac_id = ?1 AND observed_at = ?2 AND state = 'enabled')`;
  const containsRecovery = `(e.started_at, e.device_admin_start_observation_id) < (r.observed_at, r.id)
    AND (e.ended_at IS NULL OR (e.ended_at, e.device_admin_end_observation_id) > (r.observed_at, r.id))`;
  // A delayed recovery can split a period even if another recovery already closed it.
  // The new Episode starts with the earliest later off observation in that period.
  const [, { results: [episode] }] = await db.batch<PendingAlert>([
    prepareObservation(db, phone, "enabled", observedAt, nowSec),
    db.prepare(
      `WITH ${recovery}, split AS (
         SELECT e.*, (SELECT off.id FROM device_admin_observations off
           WHERE off.mac_id = e.mac_id AND off.state <> 'enabled'
             AND (off.observed_at, off.id) > (r.observed_at, r.id)
             AND (e.ended_at IS NULL OR (off.observed_at, off.id) < (e.ended_at, e.device_admin_end_observation_id))
           ORDER BY off.observed_at, off.id LIMIT 1) AS next_off_id
         FROM episodes e CROSS JOIN recovery r
         WHERE e.mac_id = ?1 AND e.signal = ?3 AND ${containsRecovery}
       )
       INSERT INTO episodes (${EPISODE_COLUMNS})
       SELECT split.mac_id, split.account_id, off.mac_name, split.signal, off.mac_name, off.observed_at,
              MAX(split.last_seen_at, off.observed_at), split.ended_at, off.id, split.device_admin_end_observation_id,
              CASE off.state WHEN 'disabled' THEN ?4 END, 'email', ?5
       FROM split JOIN device_admin_observations off ON off.id = split.next_off_id
       RETURNING ${ALERT_COLUMNS}`
    ).bind(phone.mac_id, observedAt, DEVICE_ADMIN_DISABLED, HEARTBEAT_REPORT, lease),
    db.prepare(
      `WITH ${recovery}
       UPDATE episodes AS e SET last_seen_at = MIN(last_seen_at, r.observed_at), ended_at = r.observed_at,
         device_admin_end_observation_id = r.id
       FROM recovery r WHERE e.mac_id = ?1 AND e.signal = ?3 AND ${containsRecovery}`
    ).bind(phone.mac_id, observedAt, DEVICE_ADMIN_DISABLED),
  ]);
  if (episode) await deliverAlert(db, mailSender, episode, lease);
}

/** Retain observations alongside Episode history, and the latest enabled state even after that history ages out. */
export async function pruneDeviceAdminObservations(db: D1Database, cutoff: number): Promise<void> {
  await db.prepare(
    `DELETE FROM device_admin_observations AS old WHERE received_at < ?1 AND (
       state <> 'enabled' OR EXISTS (
         SELECT 1 FROM device_admin_observations newer
         WHERE newer.mac_id = old.mac_id AND newer.state = 'enabled' AND newer.observed_at > old.observed_at
       )
     )`
  ).bind(cutoff).run();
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
