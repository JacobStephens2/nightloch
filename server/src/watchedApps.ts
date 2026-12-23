import { EMAIL_DELIVERY_LEASE_SECONDS, MailSenderForAccount } from "./email";
import { formatEastern } from "./time";
import { Env, EPISODE_CLOSE_THRESHOLD_SECONDS } from "./types";

export function watchedAppPackages(env: Env): string[] {
  const packages = (env.WATCHED_APP_PACKAGES ?? "").split(",").map((name) => name.trim()).filter(Boolean);
  return [...new Set(packages)].sort();
}

/** Runs immediately after inserting an App Change, in the same transaction. */
export function prepareWatchedAppInstall(
  db: D1Database, phoneId: string, changeId: string, nowSec: number
): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO episodes (account_id, mac_id, mac_name, signal, subject, delivery,
                           started_at, last_seen_at, ended_at, app_change_id, app_alert_retry_at)
     SELECT account_id, phone_id, phone_name, 'watched_app_install', COALESCE(display_name, package_name), 'email',
            seen_at_ms / 1000.0, seen_at_ms / 1000.0,
            CASE WHEN seen_at_ms + ?1 * 1000 <= ?2 * 1000 THEN seen_at_ms / 1000.0 + ?1 END, change_id, ?2
     FROM app_changes
     WHERE phone_id = ?3 AND change_id = ?4 AND changes() > 0
     RETURNING id`
  ).bind(EPISODE_CLOSE_THRESHOLD_SECONDS, nowSec, phoneId, changeId);
}

/**
 * Use observation order so a queued removal can arrive before its install or after a reinstall.
 * Only this install and the preceding install can gain or lose their first following removal.
 */
export function reconcileWatchedAppRemoval(
  db: D1Database, phoneId: string, accountId: number, changeId: string, nowSec: number
): D1PreparedStatement {
  return db.prepare(
    `WITH changed AS (
       SELECT rowid AS arrival, change_id, package_name, action, seen_at_ms
       FROM app_changes WHERE phone_id = ?1 AND account_id = ?2 AND change_id = ?3
     ), affected AS (
       SELECT arrival, change_id, package_name, seen_at_ms FROM changed WHERE action = 'install'
       UNION ALL
       SELECT prior.rowid, prior.change_id, prior.package_name, prior.seen_at_ms
       FROM app_changes prior WHERE prior.rowid = (
         SELECT a.rowid FROM changed c JOIN app_changes a ON a.phone_id = ?1 AND a.package_name = c.package_name
         WHERE a.action = 'install' AND (a.seen_at_ms, a.rowid) < (c.seen_at_ms, c.arrival)
         ORDER BY a.seen_at_ms DESC, a.rowid DESC LIMIT 1
       )
     ), removals AS (
       SELECT install.change_id, removal.change_id AS removal_id, removal.seen_at_ms AS removed_at_ms
       FROM affected install LEFT JOIN app_changes removal ON removal.action = 'remove' AND removal.rowid = (
         SELECT a.rowid FROM app_changes a WHERE a.phone_id = ?1 AND a.package_name = install.package_name
           AND (a.seen_at_ms, a.rowid) > (install.seen_at_ms, install.arrival)
         ORDER BY a.seen_at_ms, a.rowid LIMIT 1
       )
     )
     UPDATE episodes SET app_removal_id = removals.removal_id,
       ended_at = CASE
         WHEN removals.removed_at_ms IS NOT NULL THEN MIN(episodes.started_at + ?4, removals.removed_at_ms / 1000.0)
         WHEN episodes.started_at + ?4 <= ?5 OR episodes.talked_at IS NOT NULL THEN episodes.started_at + ?4
       END
     FROM removals
     WHERE episodes.mac_id = ?1 AND episodes.account_id = ?2 AND episodes.app_change_id = removals.change_id
       AND episodes.app_removal_id IS NOT removals.removal_id`
  ).bind(phoneId, accountId, changeId, EPISODE_CLOSE_THRESHOLD_SECONDS, nowSec);
}

interface AppAlert {
  id: number;
  account_id: number;
  mac_id: string;
  mac_name: string;
  subject: string;
  app_change_id: string;
}

interface AppInstallTiming {
  seen_at_ms: number;
  time_exact: number;
  reported_late: number;
}

export async function deliverWatchedAppAlerts(
  db: D1Database, mailSenderFor: MailSenderForAccount, nowSec: number, episodeId?: number
): Promise<void> {
  const leasedUntil = nowSec + EMAIL_DELIVERY_LEASE_SECONDS;
  const { results: claimed } = await db.prepare(
    `UPDATE episodes SET app_alert_retry_at = ?1
     WHERE id IN (
       SELECT id FROM episodes WHERE app_alert_retry_at <= ?2
         ${episodeId === undefined ? "" : "AND id = ?3"}
       ORDER BY app_alert_retry_at, id LIMIT 4
     )
     RETURNING id, account_id, mac_id, mac_name, subject, app_change_id`
  ).bind(leasedUntil, nowSec, ...(episodeId === undefined ? [] : [episodeId])).all<AppAlert>();

  for (const alert of claimed) {
    const install = await db.prepare(
      "SELECT seen_at_ms, time_exact, reported_late FROM app_changes WHERE phone_id = ? AND change_id = ?"
    ).bind(alert.mac_id, alert.app_change_id).first<AppInstallTiming>();
    let retryAt: number | null = null;
    if (install) {
      const when = formatEastern(install.seen_at_ms / 1000, {
        month: "short", day: "numeric", year: "numeric",
        hour: "numeric", minute: "2-digit", timeZoneName: "short",
        ...(install.time_exact && install.seen_at_ms % 60_000 !== 0 ? { second: "2-digit" } : {}),
        ...(install.time_exact && install.seen_at_ms % 1000 !== 0 ? { fractionalSecondDigits: 3 } : {}),
      });
      const timing = install.time_exact
        ? `was installed at ${when} on ${alert.mac_name}.`
        : `was found at ${when} on ${alert.mac_name}. The exact install time is unknown.`;
      try {
        await mailSenderFor(alert.account_id).notifyPartners(
          `Accountability check-in needed (${alert.mac_name})`,
          `Watched App ${alert.subject} ${timing}${install.reported_late ? "\nReported late." : ""}`,
          { idempotencyScope: `watched-app-install:${alert.id}` },
        );
      } catch (err) {
        console.error("could not send Watched App install Alert", err);
        retryAt = nowSec + 60;
      }
    }
    await db.prepare("UPDATE episodes SET app_alert_retry_at = ? WHERE id = ? AND app_alert_retry_at = ?")
      .bind(retryAt, alert.id, leasedUntil).run();
  }
}
