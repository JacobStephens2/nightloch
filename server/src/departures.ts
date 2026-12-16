import { EMAIL_DELIVERY_LEASE_SECONDS, MailSenderForAccount } from "./email";

const DEPARTURE_SECONDS = 7 * 86_400;

interface DepartureNotice {
  id: string;
  account_id: number;
  mac_label: string;
  ends_at: number;
  outcome: "cancelled" | "completed" | null;
  start_notified: number;
}

export function departureEndTime(endsAt: number): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", year: "numeric", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", timeZoneName: "short",
  }).format(new Date(endsAt * 1000));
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
     WHERE id = ? AND mac_id = ? AND account_id = ? AND outcome IS NULL AND ends_at > ?`
  ).bind(nowSec, departureId, macId, accountId, nowSec).run();
  return result.meta.changes === 1;
}

export async function completeMacDepartures(db: D1Database, nowSec: number): Promise<void> {
  const due = "SELECT mac_id FROM mac_departures WHERE outcome IS NULL AND ends_at <= ?";
  // Remove the key and live state atomically with the completion, retaining the Mac's history.
  await db.batch([
    ...["gap_state", "uninstall_state", "monitor_states", "power_notices"].map((table) =>
      db.prepare(`DELETE FROM ${table} WHERE mac_id IN (${due})`).bind(nowSec)
    ),
    db.prepare(`DELETE FROM macs WHERE id IN (${due})`).bind(nowSec),
    db.prepare(
      `UPDATE mac_departures SET outcome = 'completed', notice_retry_at = COALESCE(notice_retry_at, ?)
       WHERE outcome IS NULL AND ends_at <= ?`
    ).bind(nowSec, nowSec),
  ]);
}

export async function deliverDepartureNotices(
  db: D1Database, mailSenderFor: MailSenderForAccount, nowSec: number, departureId?: string
): Promise<void> {
  const leasedUntil = nowSec + EMAIL_DELIVERY_LEASE_SECONDS;
  const { results } = await db.prepare(
    `UPDATE mac_departures SET notice_retry_at = ?1
     WHERE id IN (
       SELECT id FROM mac_departures WHERE notice_retry_at <= ?2 ${departureId === undefined ? "" : "AND id = ?3"}
       ORDER BY notice_retry_at, id LIMIT 20
     )
     RETURNING id, account_id, mac_label, ends_at, outcome, start_notified`
  ).bind(...(departureId === undefined ? [leasedUntil, nowSec] : [leasedUntil, nowSec, departureId])).all<DepartureNotice>();

  for (const notice of results) {
    const phase = notice.start_notified ? notice.outcome : "started";
    const text = phase === "started"
      ? `The Monitored User started a 7-day Departure for ${notice.mac_label}. Removal is scheduled for ${departureEndTime(notice.ends_at)}. Heartbeats and Alerts continue during the Departure.`
      : phase === "cancelled"
        ? `The Monitored User cancelled the Departure for ${notice.mac_label}. The Mac remains on the Account.`
        : `The Departure for ${notice.mac_label} completed. The Mac was removed from the Account and its signing key was revoked.`;
    try {
      await mailSenderFor(notice.account_id).notifyPartners("Nightloch: Mac Departure", text, {
        idempotencyScope: `mac-departure/${notice.id}/${phase}`,
      });
    } catch (err) {
      console.error("could not send Mac Departure notice", err);
      continue;
    }

    if (phase === "started") {
      // A cancel or completion that arrived during delivery still needs its own notice.
      await db.prepare(
        `UPDATE mac_departures SET start_notified = 1,
         notice_retry_at = CASE WHEN outcome IS NULL THEN NULL ELSE ? END
         WHERE id = ? AND notice_retry_at = ?`
      ).bind(nowSec, notice.id, leasedUntil).run();
    } else {
      await db.prepare("DELETE FROM mac_departures WHERE id = ? AND notice_retry_at = ?")
        .bind(notice.id, leasedUntil).run();
    }
  }
}
