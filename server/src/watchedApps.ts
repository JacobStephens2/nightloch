import { EMAIL_DELIVERY_LEASE_SECONDS, MailSenderForAccount } from "./email";
import { deviceSupportDetails } from "./macs";
import { formatAppChangeTime } from "./time";
import { Env, EPISODE_CLOSE_THRESHOLD_SECONDS, WATCHED_APP_INSTALL } from "./types";

export const INFERRED_INSTALL_DETAIL = "Installed and removed while Nightloch wasn't running";
export const INFERRED_INSTALL_EXPLANATION = `${INFERRED_INSTALL_DETAIL}. The exact install time is unknown.`;

export function watchedAppPackages(env: Env): string[] {
  const packages = (env.WATCHED_APP_PACKAGES ?? "").split(",").map((name) => name.trim()).filter(Boolean);
  return [...new Set(packages)].sort();
}

export function isWatchedApp(
  app: { packageName: string; opensWebLinks?: boolean | null }, packages: readonly string[],
): boolean {
  return app.opensWebLinks === true || packages.includes(app.packageName);
}

/** Runs immediately after inserting an App Change, in the same transaction. */
export function prepareWatchedAppInstall(
  db: D1Database, phoneId: string, changeId: string, nowSec: number
): D1PreparedStatement {
  return db.prepare(
    `WITH install AS (
       SELECT *, seen_at_ms / 1000.0 AS installed_at,
              seen_at_ms / 1000.0 + CASE WHEN inferred_install = 0 THEN ?1 ELSE 0 END AS deadline
       FROM app_changes WHERE phone_id = ?3 AND change_id = ?4 AND changes() > 0
     )
     INSERT INTO episodes (account_id, mac_id, mac_name, signal, subject, delivery, started_at, last_seen_at,
                           ended_at, app_change_id, app_install_deadline, app_install_reported_at, app_alert_retry_at)
     SELECT account_id, phone_id, phone_name, '${WATCHED_APP_INSTALL}', COALESCE(display_name, package_name), 'email',
            installed_at, installed_at, CASE WHEN inferred_install = 1 OR deadline <= ?2 THEN deadline END,
            change_id, deadline, ?2, ?2
     FROM install
     RETURNING id`
  ).bind(EPISODE_CLOSE_THRESHOLD_SECONDS, nowSec, phoneId, changeId);
}

/**
 * Only this install and the preceding install can gain or lose their first following removal.
 * A removal discovered at the same instant as an install goes after it even if it arrived first.
 */
export function reconcileWatchedAppRemoval(
  db: D1Database, phoneId: string, accountId: number, changeId: string, nowSec: number
): D1PreparedStatement {
  return db.prepare(
    `WITH package_changes AS NOT MATERIALIZED (
       SELECT rowid AS arrival, change_id, action, seen_at_ms, submillisecond_ns, inferred_install,
              (action = 'remove' AND time_exact = 0) AS removal_found
       FROM app_changes
       WHERE phone_id = ?1 AND account_id = ?2 AND package_name = (
         SELECT package_name FROM app_changes WHERE phone_id = ?1 AND account_id = ?2 AND change_id = ?3
       )
     ), changed AS (
       SELECT * FROM package_changes WHERE change_id = ?3
     ), affected AS (
       SELECT * FROM changed WHERE action = 'install'
       UNION ALL
       SELECT * FROM (
         SELECT prior.* FROM changed c JOIN package_changes prior
         WHERE prior.action = 'install'
           AND (prior.seen_at_ms, prior.submillisecond_ns, prior.removal_found, prior.arrival)
             < (c.seen_at_ms, c.submillisecond_ns, c.removal_found, c.arrival)
         ORDER BY prior.seen_at_ms DESC, prior.submillisecond_ns DESC, prior.removal_found DESC, prior.arrival DESC LIMIT 1
       )
     ), removals AS (
       SELECT install.change_id, removal.change_id AS removal_id, removal.seen_at_ms AS removed_at_ms
       FROM affected install LEFT JOIN app_changes removal ON removal.action = 'remove' AND removal.rowid = (
         SELECT next.arrival FROM package_changes next
         WHERE (next.seen_at_ms, next.submillisecond_ns, next.removal_found, next.arrival)
             > (install.seen_at_ms, install.submillisecond_ns, install.removal_found, install.arrival)
         ORDER BY next.seen_at_ms, next.submillisecond_ns, next.removal_found, next.arrival LIMIT 1
       )
       WHERE install.inferred_install = 0
     )
     UPDATE episodes SET app_removal_id = removals.removal_id,
       ended_at = CASE
         WHEN removals.removed_at_ms IS NOT NULL THEN MIN(episodes.app_install_deadline, removals.removed_at_ms / 1000.0)
         WHEN episodes.app_install_deadline <= ?4 OR episodes.talked_at IS NOT NULL THEN episodes.app_install_deadline
       END
     FROM removals
     WHERE episodes.mac_id = ?1 AND episodes.account_id = ?2 AND episodes.app_change_id = removals.change_id
       AND episodes.app_removal_id IS NOT removals.removal_id`
  ).bind(phoneId, accountId, changeId, nowSec);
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
  inferred_install: number;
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
      "SELECT seen_at_ms, time_exact, reported_late, inferred_install FROM app_changes WHERE phone_id = ? AND change_id = ?"
    ).bind(alert.mac_id, alert.app_change_id).first<AppInstallTiming>();
    let retryAt: number | null = null;
    if (install) {
      try {
        const devices = await deviceSupportDetails(db, alert.account_id);
        const phone = devices.find((device) => device.mac_id === alert.mac_id)?.mac_label
          ?? `${alert.mac_name} (${alert.mac_id}, Departed)`;
        const when = formatAppChangeTime(install.seen_at_ms, Boolean(install.time_exact));
        const timing = install.inferred_install
          ? `on ${phone}: install inferred. ${INFERRED_INSTALL_EXPLANATION}`
          : install.time_exact ? `was installed at ${when} on ${phone}.`
            : `was found at ${when} on ${phone}. The exact install time is unknown.`;
        await mailSenderFor(alert.account_id).notifyPartners(
          `Accountability check-in needed (${phone})`,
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
