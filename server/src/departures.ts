import { FIRST_ACCOUNT_ID, normalizeEmail } from "./accounts";
import { deliveryFor } from "./delivery";
import { EMAIL_DELIVERY_LEASE_SECONDS, MailSenderForAccount, partnerAudienceColumns } from "./email";
import { RECOVERY_SIGNALS } from "./episodes";
import { DEVICE_KIND_LABEL, DeviceKind } from "./macs";
import { prepareAwakeCoverageRollup } from "./report";
import { formatEastern } from "./time";
import { Env } from "./types";

const DEPARTURE_SECONDS = 7 * 86_400;
// Leave room in the scheduled invocation for routine Alerts and Reports.
const NOTICE_BATCH_SIZE = 2;

export interface ActiveDeparture {
  id: string;
  endsAt: number | null;
}

interface DepartureNotice {
  id: string;
  account_id: number;
  ends_at: number;
  start_notified: number;
}

interface MacDepartureNotice extends DepartureNotice {
  outcome: "cancelled" | "completed" | null;
  mac_label: string;
  device_kind: DeviceKind;
  notice_recipients: string;
}

interface AccountDepartureNotice extends DepartureNotice {
  outcome: "cancelled" | null;
  notice_recipients: string;
  monitored_user_email: string | null;
  partner_emails: string;
}

const ACCOUNT_COMPLETION_DUE = "outcome IS NULL AND start_notified = 1 AND notice_retry_at IS NULL AND ends_at <= ?1";
// Keep retrying cancellations before a later Departure can purge their notice rows.
export const ACCOUNT_DEPARTURE_NOTICE_DUE = `
  (notice_retry_at <= ?1 OR (${ACCOUNT_COMPLETION_DUE}))
  AND (outcome IS NOT NULL OR start_notified = 0 OR NOT EXISTS (
    SELECT 1 FROM account_departures cancelled
    WHERE cancelled.account_id = account_departures.account_id AND cancelled.outcome = 'cancelled'
  ))`;

// Check membership when settling the notice. A Partner may join during mail delivery.
const ALL_PARTNERS_NOTIFIED = `NOT EXISTS (
  SELECT 1 FROM partners p WHERE p.account_id = d.account_id AND p.active = 1
    AND p.email NOT IN (SELECT value FROM json_each(?1))
)`;

export function departureEndTime(endsAt: number): string {
  return formatEastern(endsAt, {
    year: "numeric", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", timeZoneName: "short",
  });
}

export async function activeAccountDeparture(db: D1Database, accountId: number): Promise<ActiveDeparture | null> {
  const row = await db.prepare(
    `SELECT id, CASE WHEN start_notified = 1 THEN ends_at END AS endsAt
     FROM account_departures WHERE account_id = ? AND outcome IS NULL`
  ).bind(accountId).first<ActiveDeparture>();
  return row;
}

export async function startAccountDeparture(db: D1Database, accountId: number, nowSec: number): Promise<string | null> {
  const id = crypto.randomUUID();
  const result = await db.prepare(
    `INSERT INTO account_departures (id, account_id, ends_at, notice_retry_at)
     SELECT ?, id, ?, ? FROM accounts WHERE id = ?
     ON CONFLICT (account_id) WHERE outcome IS NULL DO NOTHING`
  ).bind(id, nowSec + DEPARTURE_SECONDS, nowSec, accountId).run();
  return result.meta.changes === 1 ? id : null;
}

export async function cancelAccountDeparture(
  db: D1Database, accountId: number, departureId: string, nowSec: number
): Promise<boolean> {
  const result = await db.prepare(
    `UPDATE account_departures SET outcome = 'cancelled', notice_retry_at = COALESCE(notice_retry_at, ?)
     WHERE id = ? AND account_id = ? AND outcome IS NULL AND completion_started = 0
       AND (start_notified = 0 OR ends_at > ?)`
  ).bind(nowSec, departureId, accountId, nowSec).run();
  return result.meta.changes === 1;
}

export async function startMacDeparture(
  db: D1Database, accountId: number, macId: string, macLabel: string, nowSec: number
): Promise<string | null> {
  const id = crypto.randomUUID();
  // Heartbeats can change the Dashboard label. Keep the notice on one line even for a legacy name.
  const label = macLabel.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ");
  const result = await db.prepare(
    `INSERT INTO mac_departures (id, mac_id, account_id, mac_label, ends_at, notice_retry_at, device_kind)
     SELECT ?, id, account_id, ?, ?, ?, kind FROM macs WHERE id = ? AND account_id = ?
     ON CONFLICT (mac_id) WHERE outcome IS NULL DO NOTHING`
  ).bind(id, label, nowSec + DEPARTURE_SECONDS, nowSec, macId, accountId).run();
  return result.meta.changes === 1 ? id : null;
}

export async function cancelMacDeparture(
  db: D1Database, accountId: number, macId: string, departureId: string, nowSec: number
): Promise<boolean> {
  const result = await db.prepare(
    `UPDATE mac_departures SET outcome = 'cancelled', notice_retry_at = COALESCE(notice_retry_at, ?)
     WHERE id = ? AND mac_id = ? AND account_id = ? AND outcome IS NULL
       AND (start_notified = 0 OR ends_at > ?)`
  ).bind(nowSec, departureId, macId, accountId, nowSec).run();
  return result.meta.changes === 1;
}

export async function completeMacDepartures(env: Env, nowSec: number): Promise<void> {
  const { DB: db } = env;
  const ready = "outcome IS NULL AND start_notified = 1 AND ends_at <= ?";
  const due = `SELECT mac_id FROM mac_departures WHERE ${ready}`;
  // Close open Gaps into Episode history in the same transaction that revokes reporting.
  // Retain the closed Gap for Coverage and any Alert that still needs to be sent.
  await db.batch([
    prepareAwakeCoverageRollup(db, `mac_id IN (${due})`, nowSec),
    db.prepare(
      `INSERT INTO episodes (mac_id, account_id, mac_name, signal, subject, detail, started_at, last_seen_at, ended_at, delivery, explained)
       SELECT mac_id, account_id, mac_name, 'heartbeat_gap', 'No Heartbeats',
              CASE device_kind WHEN 'phone' THEN 'Heartbeats stopped before the Phone completed its Departure'
                ELSE 'Heartbeats stopped before the Mac completed its Departure' END, gap_started_at, ?, ?, ?, 0
       FROM mac_gap_state WHERE mac_id IN (${due}) AND gap_started_at IS NOT NULL AND departure_ended_at IS NULL`
    ).bind(nowSec, nowSec, deliveryFor(env, "heartbeat_gap"), nowSec),
    db.prepare(`UPDATE mac_gap_state SET departure_ended_at = ? WHERE mac_id IN (${due})`).bind(nowSec, nowSec),
    db.prepare(
      `UPDATE episodes SET ended_at = MAX(last_seen_at, ?)
       WHERE mac_id IN (${due}) AND ended_at IS NULL AND signal IN (${RECOVERY_SIGNALS.map(() => "?").join(", ")})`
    ).bind(nowSec, nowSec, ...RECOVERY_SIGNALS),
    ...["mac_uninstall_state", "mac_monitor_states", "mac_power_notices"].map((table) =>
      db.prepare(`DELETE FROM ${table} WHERE mac_id IN (${due})`).bind(nowSec)
    ),
    db.prepare(`DELETE FROM macs WHERE id IN (${due})`).bind(nowSec),
    db.prepare(
      `UPDATE mac_departures SET outcome = 'completed', notice_retry_at = COALESCE(notice_retry_at, ?)
       WHERE ${ready}`
    ).bind(nowSec, nowSec),
  ]);
}

function prepareAccountNoticeRetry(
  db: D1Database, id: string, leasedUntil: number, nowSec: number, recipients: string
): D1PreparedStatement {
  return db.prepare(
    `UPDATE account_departures SET notice_recipients = ?, notice_retry_at = ?
     WHERE id = ? AND notice_retry_at = ?`
  ).bind(recipients, nowSec, id, leasedUntil);
}

async function completeAccountDeparture(
  env: Env, notice: DepartureNotice, leasedUntil: number, nowSec: number, recipients: string
): Promise<void> {
  const { DB: db } = env;
  const ready = `SELECT account_id FROM account_departures d
    WHERE d.id = ?2 AND d.notice_retry_at = ?3 AND d.completion_started = 1 AND ${ALL_PARTNERS_NOTIFIED}`;
  await db.batch([
    ...(notice.account_id === FIRST_ACCOUNT_ID && !normalizeEmail(env.OPERATOR_EMAIL ?? "") ? [
      db.prepare(
        `INSERT INTO operator_fallback (id, email)
         SELECT 1, monitored_user_email FROM accounts WHERE id IN (${ready})
         ON CONFLICT (id) DO UPDATE SET email = excluded.email`
      ).bind(recipients, notice.id, leasedUntil),
    ] : []),
    db.prepare(`DELETE FROM accounts WHERE id IN (${ready})`).bind(recipients, notice.id, leasedUntil),
    prepareAccountNoticeRetry(db, notice.id, leasedUntil, nowSec, recipients),
  ]);
}

async function settleStartNotice(
  db: D1Database, table: "account_departures" | "mac_departures",
  id: string, leasedUntil: number, nowSec: number, endsAt: number, recipients: string
): Promise<void> {
  await db.prepare(
    `WITH acknowledged AS MATERIALIZED (
       SELECT d.id FROM ${table} d WHERE d.id = ?2 AND ${ALL_PARTNERS_NOTIFIED}
     )
     UPDATE ${table} SET ends_at = ?4,
       start_notified = id IN (SELECT id FROM acknowledged),
       notice_recipients = CASE WHEN id IN (SELECT id FROM acknowledged) THEN '[]' ELSE ?1 END,
       notice_retry_at = CASE
         WHEN id IN (SELECT id FROM acknowledged) AND outcome IS NULL THEN NULL
         WHEN ?1 <> '[]' OR outcome IS NOT NULL THEN ?5
         ELSE notice_retry_at
       END
     WHERE id = ?2 AND notice_retry_at = ?3`
  ).bind(recipients, id, leasedUntil, endsAt, nowSec).run();
}

function startNoticeText(target: string, schedule: string, cancelled: boolean): string {
  const status = cancelled ? "The Monitored User has since cancelled it."
    : `${schedule} Heartbeats and Alerts continue during the Departure.`;
  return `The Monitored User started a 7-day Departure for ${target}. ${status}`;
}

export async function deliverMacDepartureNotices(
  db: D1Database, mailSenderFor: MailSenderForAccount, nowSec: number, departureId?: string
): Promise<void> {
  const leasedUntil = nowSec + EMAIL_DELIVERY_LEASE_SECONDS;
  const { results } = await db.prepare(
    `UPDATE mac_departures SET notice_retry_at = ?1
     WHERE id IN (
       SELECT id FROM mac_departures WHERE notice_retry_at <= ?2 AND (?3 IS NULL OR id = ?3)
       ORDER BY notice_retry_at, id LIMIT ${NOTICE_BATCH_SIZE}
     )
     RETURNING id, account_id, ends_at, outcome, start_notified, mac_label, notice_recipients, device_kind`
  ).bind(leasedUntil, nowSec, departureId ?? null).all<MacDepartureNotice>();

  for (const notice of results) {
    const phase = notice.start_notified ? notice.outcome : "started";
    if (phase === null) continue;
    const endsAt = notice.outcome === null ? nowSec + DEPARTURE_SECONDS : notice.ends_at;
    const notified = new Set<string>(JSON.parse(notice.notice_recipients));
    const device = DEVICE_KIND_LABEL[notice.device_kind];
    const text = phase === "started"
      ? startNoticeText(notice.mac_label, `Removal can take place as early as ${departureEndTime(endsAt)}. Check the Dashboard for the deadline.`, notice.outcome === "cancelled")
      : phase === "cancelled"
        ? `The Monitored User cancelled the Departure for ${notice.mac_label}. The ${device} remains on the Account.`
        : `The Departure for ${notice.mac_label} completed. The ${device} was removed from the Account and its signing key was revoked.`;
    try {
      const sent = await mailSenderFor(notice.account_id).notifyPartners(`Nightloch: ${device} Departure`, text, {
        alreadyNotified: phase === "started" ? notified : undefined,
        idempotencyScope: `mac-departure/${notice.id}/${phase}`,
      });
      for (const email of sent?.to ?? []) notified.add(email);
    } catch (err) {
      console.error("could not send Mac Departure notice", err);
      continue;
    }

    if (phase === "started") {
      await settleStartNotice(db, "mac_departures", notice.id, leasedUntil, nowSec, endsAt, JSON.stringify([...notified]));
    } else {
      await db.prepare("DELETE FROM mac_departures WHERE id = ? AND notice_retry_at = ?")
        .bind(notice.id, leasedUntil).run();
    }
  }
}

export async function deliverAccountDepartureNotices(
  env: Env, mailSenderFor: MailSenderForAccount, nowSec: number, departureId?: string
): Promise<void> {
  const { DB: db } = env;
  const leasedUntil = nowSec + EMAIL_DELIVERY_LEASE_SECONDS;
  // Claim work and read the recipients together to leave D1 calls for Alerts and Reports.
  const { results } = await db.prepare(
    `UPDATE account_departures SET notice_retry_at = ?2,
       completion_started = CASE WHEN outcome IS NULL AND start_notified = 1 THEN 1 ELSE completion_started END
     WHERE id IN (
       SELECT id FROM account_departures WHERE ${ACCOUNT_DEPARTURE_NOTICE_DUE} AND (?3 IS NULL OR id = ?3)
       ORDER BY COALESCE(notice_retry_at, ends_at), id LIMIT ${NOTICE_BATCH_SIZE}
     )
     RETURNING id, account_id, ends_at, outcome, start_notified, notice_recipients,
       ${partnerAudienceColumns("account_departures.account_id")}`
  ).bind(nowSec, leasedUntil, departureId ?? null).all<AccountDepartureNotice>();

  for (const notice of results) {
    const phase = notice.start_notified ? notice.outcome ?? "completed" : "started";
    const notified = new Set<string>(JSON.parse(notice.notice_recipients));
    // The seven days start once all current Partners have been told.
    const endsAt = phase === "started" && notice.outcome === null
      ? nowSec + DEPARTURE_SECONDS : notice.ends_at;
    const detail = phase === "started"
      ? startNoticeText(
        "the Account",
        `Account deletion can take place as early as ${departureEndTime(endsAt)}. Check the Dashboard for the deadline.`,
        notice.outcome === "cancelled"
      )
      : phase === "cancelled"
        ? `The Monitored User cancelled the Account Departure. Its earliest deletion date was ${departureEndTime(notice.ends_at)}. Check the Dashboard for any current Departure.`
        : "The Account Departure completed. Nightloch will now permanently delete the Account and revoke its signing keys.";
    // The ID also distinguishes Departures whose displayed dates are the same.
    const text = `${detail}\n\nDeparture ID: ${notice.id}`;
    try {
      const sent = await mailSenderFor(notice.account_id).notifyPartners("Nightloch: Account Departure", text, {
        audience: notice,
        alreadyNotified: notified,
        idempotencyScope: `account-departure/${notice.id}/${phase}`,
      });
      for (const email of sent?.to ?? []) notified.add(email);
    } catch (err) {
      console.error("could not send Account Departure notice", err);
      continue;
    }

    const recipients = JSON.stringify([...notified]);
    if (phase === "started") {
      await settleStartNotice(db, "account_departures", notice.id, leasedUntil, nowSec, endsAt, recipients);
    } else if (phase === "completed") {
      await completeAccountDeparture(env, notice, leasedUntil, nowSec, recipients);
    } else {
      await db.batch([
        db.prepare(
          `DELETE FROM account_departures AS d WHERE id = ?2 AND notice_retry_at = ?3 AND ${ALL_PARTNERS_NOTIFIED}`
        ).bind(recipients, notice.id, leasedUntil),
        prepareAccountNoticeRetry(db, notice.id, leasedUntil, nowSec, recipients),
      ]);
    }
  }
}
