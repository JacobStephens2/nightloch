import { FIRST_ACCOUNT_ID, normalizeEmail } from "./accounts";
import { deliveryFor } from "./delivery";
import { EMAIL_DELIVERY_LEASE_SECONDS, MailSenderForAccount } from "./email";
import { formatEastern } from "./time";
import { Env } from "./types";

const DEPARTURE_SECONDS = 7 * 86_400;
// Leave room in the scheduled invocation for routine Alerts and Reports.
const NOTICE_BATCH_SIZE = 2;

type DepartureKind = "mac" | "account";

export interface ActiveDeparture {
  id: string;
  endsAt: number | null;
}

interface DepartureNotice {
  id: string;
  account_id: number;
  mac_label: string | null;
  ends_at: number;
  outcome: "cancelled" | "completed" | null;
  start_notified: number;
  partners_notified_of_completion: string | null;
}

const ACCOUNT_COMPLETION_DUE = "outcome IS NULL AND start_notified = 1 AND notice_retry_at IS NULL AND ends_at <= ?2";
export const ACCOUNT_DEPARTURE_NOTICE_DUE = `(notice_retry_at <= ?2 OR (${ACCOUNT_COMPLETION_DUE}))`;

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
    `INSERT INTO mac_departures (id, mac_id, account_id, mac_label, ends_at, notice_retry_at)
     SELECT ?, id, account_id, ?, ?, ? FROM macs WHERE id = ? AND account_id = ?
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
    db.prepare(
      `INSERT INTO episodes (mac_id, account_id, mac_name, signal, subject, detail, started_at, last_seen_at, ended_at, delivery, explained)
       SELECT mac_id, account_id, mac_name, 'heartbeat_gap', 'No Heartbeats',
              'Heartbeats stopped before the Mac completed its Departure', gap_started_at, ?, ?, ?, 0
       FROM gap_state WHERE mac_id IN (${due}) AND gap_started_at IS NOT NULL AND departure_ended_at IS NULL`
    ).bind(nowSec, nowSec, deliveryFor(env, "heartbeat_gap"), nowSec),
    db.prepare(`UPDATE gap_state SET departure_ended_at = ? WHERE mac_id IN (${due})`).bind(nowSec, nowSec),
    ...["uninstall_state", "monitor_states", "power_notices"].map((table) =>
      db.prepare(`DELETE FROM ${table} WHERE mac_id IN (${due})`).bind(nowSec)
    ),
    db.prepare(`DELETE FROM macs WHERE id IN (${due})`).bind(nowSec),
    db.prepare(
      `UPDATE mac_departures SET outcome = 'completed', notice_retry_at = COALESCE(notice_retry_at, ?)
       WHERE ${ready}`
    ).bind(nowSec, nowSec),
  ]);
}

async function completeAccountDeparture(
  env: Env, notice: DepartureNotice, leasedUntil: number, nowSec: number, notified: Set<string>
): Promise<void> {
  const { DB: db } = env;
  const recipients = JSON.stringify([...notified]);
  // Test the current Partner list and delete in the same transaction. A new Partner
  // can accept an Invitation while delivery is in flight and needs the notice too.
  const ready = `SELECT account_id FROM account_departures d
    WHERE d.id = ? AND d.notice_retry_at = ? AND d.completion_started = 1
      AND NOT EXISTS (
        SELECT 1 FROM partners p WHERE p.account_id = d.account_id AND p.active = 1
          AND p.email NOT IN (SELECT value FROM json_each(?))
      )`;
  await db.batch([
    ...(notice.account_id === FIRST_ACCOUNT_ID && !normalizeEmail(env.OPERATOR_EMAIL ?? "") ? [
      db.prepare(
        `INSERT INTO operator_fallback (id, email)
         SELECT 1, monitored_user_email FROM accounts WHERE id IN (${ready})
         ON CONFLICT (id) DO UPDATE SET email = excluded.email`
      ).bind(notice.id, leasedUntil, recipients),
    ] : []),
    db.prepare(`DELETE FROM accounts WHERE id IN (${ready})`).bind(notice.id, leasedUntil, recipients),
    db.prepare(
      `UPDATE account_departures SET partners_notified_of_completion = ?, notice_retry_at = ?
       WHERE id = ? AND notice_retry_at = ?`
    ).bind(recipients, nowSec, notice.id, leasedUntil),
  ]);
}

export async function deliverDepartureNotices(
  env: Env, mailSenderFor: MailSenderForAccount, nowSec: number, kind: DepartureKind, departureId?: string
): Promise<void> {
  const { DB: db } = env;
  const account = kind === "account";
  const table = account ? "account_departures" : "mac_departures";
  const due = account ? ACCOUNT_DEPARTURE_NOTICE_DUE : "notice_retry_at <= ?2";
  const leasedUntil = nowSec + EMAIL_DELIVERY_LEASE_SECONDS;
  const { results } = await db.prepare(
    `UPDATE ${table} SET notice_retry_at = ?1${account
      ? ", completion_started = CASE WHEN outcome IS NULL AND start_notified = 1 THEN 1 ELSE completion_started END"
      : ""}
     WHERE id IN (
       SELECT id FROM ${table} WHERE ${due} ${departureId === undefined ? "" : "AND id = ?3"}
       ORDER BY ${account ? "COALESCE(notice_retry_at, ends_at)" : "notice_retry_at"}, id LIMIT ${NOTICE_BATCH_SIZE}
     )
     RETURNING id, account_id, ends_at, outcome, start_notified,
       ${account ? "NULL AS mac_label, partners_notified_of_completion" : "mac_label, NULL AS partners_notified_of_completion"}`
  ).bind(...(departureId === undefined ? [leasedUntil, nowSec] : [leasedUntil, nowSec, departureId])).all<DepartureNotice>();

  for (const notice of results) {
    const phase = notice.start_notified ? notice.outcome ?? "completed" : "started";
    // A failed start notice leaves the countdown pending. The successful attempt sets the date.
    const endsAt = phase === "started" && notice.outcome === null ? nowSec + DEPARTURE_SECONDS : notice.ends_at;
    const subject = account ? "Nightloch: Account Departure" : "Nightloch: Mac Departure";
    const target = account ? "the Account" : notice.mac_label;
    const text = phase === "started"
      ? `The Monitored User started a 7-day Departure for ${target}. ${notice.outcome === "cancelled"
        ? "The Monitored User has since cancelled it."
        : `${account ? "Account deletion" : "Removal"} is scheduled for ${departureEndTime(endsAt)}. Heartbeats and Alerts continue during the Departure.`}`
      : phase === "cancelled"
        ? `The Monitored User cancelled the Departure for ${target}. ${account ? "The Account remains active." : "The Mac remains on the Account."}`
        : account
          ? "The Account Departure completed. Nightloch will now permanently delete the Account and revoke its signing keys."
          : `The Departure for ${target} completed. The Mac was removed from the Account and its signing key was revoked.`;
    const notified = new Set<string>(JSON.parse(notice.partners_notified_of_completion ?? "[]"));
    try {
      const sent = await mailSenderFor(notice.account_id).notifyPartners(subject, text, {
        idempotencyScope: `${kind}-departure/${notice.id}/${phase}`,
        alreadyNotified: notified,
      });
      if (!sent && phase === "started" && !account) continue;
      for (const email of sent?.to ?? []) notified.add(email);
    } catch (err) {
      console.error(`could not send ${subject}`, err);
      continue;
    }

    if (phase === "started") {
      // A cancellation that arrived during delivery still needs its own notice.
      await db.prepare(
        `UPDATE ${table} SET start_notified = 1, ends_at = ?,
         notice_retry_at = CASE WHEN outcome IS NULL THEN NULL ELSE ? END
         WHERE id = ? AND notice_retry_at = ?`
      ).bind(endsAt, nowSec, notice.id, leasedUntil).run();
    } else if (account && phase === "completed") {
      await completeAccountDeparture(env, notice, leasedUntil, nowSec, notified);
    } else {
      await db.prepare(`DELETE FROM ${table} WHERE id = ? AND notice_retry_at = ?`)
        .bind(notice.id, leasedUntil).run();
    }
  }
}
