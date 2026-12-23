import { MailSenderForAccount } from "./email";
import { parseIsoInstant } from "./time";
import { Env, HMAC_MAX_SKEW_SECONDS } from "./types";
import { deliverWatchedAppAlerts, prepareWatchedAppInstall, reconcileWatchedAppRemoval, watchedAppPackages } from "./watchedApps";

export const APP_CHANGE_RETENTION_DAYS = 365;
const APP_CHANGE_LATE_MS = 60_000;
const CHANGE_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const PACKAGE_NAME = /^[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*$/;
const UNSAFE_TEXT = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu;

interface AppChange {
  phone_id: string;
  phone_name: string;
  action: "install" | "remove";
  package_name: string;
  display_name: string | null;
  install_source: string | null;
  seen_at_ms: number;
  time_exact: number;
  reported_late: number;
}

function appChangeCutoffMs(nowSec: number): number {
  return (nowSec - APP_CHANGE_RETENTION_DAYS * 86_400) * 1000;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function appText(value: string | null | undefined, limit: number): string | null {
  const text = value?.replace(UNSAFE_TEXT, "").trim();
  if (!text) return null;
  const characters = Array.from(text);
  return characters.length <= limit ? text : characters.slice(0, limit - 1).join("") + "…";
}

export async function recordAppChange(
  env: Env, phoneId: string, accountId: number, payload: unknown, nowSec: number, signedAtSec: number,
  mailSenderFor: MailSenderForAccount
): Promise<boolean> {
  const message = asObject(payload);
  if (message?.kind !== "app-change") return false;
  const { changeId, action, seenAt, timeExact } = message;
  const app = asObject(message.app);
  if (!app || typeof changeId !== "string" || !CHANGE_ID.test(changeId)
    || (action !== "install" && action !== "remove") || typeof timeExact !== "boolean") return false;

  const { packageName, displayName, opensWebLinks, installSource, signingCertificateFingerprint } = app;
  if (typeof packageName !== "string" || packageName.length > 255 || !PACKAGE_NAME.test(packageName)
    || (displayName != null && typeof displayName !== "string")
    || (opensWebLinks != null && typeof opensWebLinks !== "boolean")
    || (installSource != null && typeof installSource !== "string")
    || (signingCertificateFingerprint != null && typeof signingCertificateFingerprint !== "string")) return false;
  // Live reports include every fact, with null for an unavailable fact. A
  // change discovered later can omit everything except the package name.
  if (timeExact && [displayName, opensWebLinks, installSource, signingCertificateFingerprint].includes(undefined)) {
    return false;
  }

  const observed = parseIsoInstant(seenAt);
  if (!observed) return false;
  const { epochMs: seenMs, submillisecondNs } = observed;
  if (seenMs > (nowSec + HMAC_MAX_SKEW_SECONDS) * 1000) return false;
  if (seenMs < appChangeCutoffMs(nowSec)) return true;
  // The observation and request signature use the same Phone clock.
  const reportedLate = signedAtSec * 1000 - seenMs > APP_CHANGE_LATE_MS;

  // Check the enrollment again in the write. A Departure can complete after authentication.
  const { DB: db } = env;
  const insert = db.prepare(
    `INSERT INTO app_changes (account_id, phone_id, phone_name, change_id, action, package_name, display_name,
                              opens_web_links, install_source, signing_certificate_fingerprint, seen_at_ms,
                              submillisecond_ns, time_exact, reported_late, missed_report)
     SELECT account_id, id, COALESCE(last_heartbeat_mac_name, name, 'Unnamed Phone'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            EXISTS (
              SELECT 1 FROM account_report_state
              WHERE account_id = ? AND app_window_end_ms > ?
            )
     FROM macs WHERE id = ? AND account_id = ? AND kind = 'phone'
     ON CONFLICT (phone_id, change_id) DO NOTHING`
  ).bind(
    changeId, action, packageName, appText(displayName, 128), opensWebLinks == null ? null : Number(opensWebLinks),
    appText(installSource, 255), appText(signingCertificateFingerprint, 255), seenMs, submillisecondNs,
    Number(timeExact), Number(reportedLate), accountId, seenMs, phoneId, accountId,
  );
  const watchedInstall = action === "install" && (opensWebLinks || watchedAppPackages(env).includes(packageName));
  const [, opened] = await db.batch<{ id: number }>([
    insert,
    ...(watchedInstall ? [prepareWatchedAppInstall(db, phoneId, changeId, nowSec)] : []),
    reconcileWatchedAppRemoval(db, phoneId, accountId, changeId, nowSec),
  ]);
  const episode = watchedInstall ? opened.results[0] : undefined;
  if (episode) await deliverWatchedAppAlerts(db, mailSenderFor, nowSec, episode.id);
  return true;
}

export async function accountAppChanges(db: D1Database, accountId: number, nowSec: number): Promise<AppChange[]> {
  const { results } = await db.prepare(
    `SELECT phone_id, phone_name, action, package_name, display_name, install_source, seen_at_ms, time_exact, reported_late
     FROM app_changes WHERE account_id = ? AND seen_at_ms >= ?
     ORDER BY seen_at_ms DESC, phone_id, change_id`
  ).bind(accountId, appChangeCutoffMs(nowSec)).all<AppChange>();
  return results;
}

/**
 * Seen in [start, end), or stored after the Report that covered seen_at.
 * endMs, startMs, and weekKey are SQL expressions such as "?2", never caller text.
 */
export function reportableAppChangeSql(change: string, endMs: string, startMs: string, weekKey: string): string {
  return `${change}.seen_at_ms < ${endMs}
       AND (${change}.seen_at_ms >= ${startMs} OR ${change}.missed_report = 1)
       AND (${change}.report_week_key IS NULL OR ${change}.report_week_key = ${weekKey})`;
}

/** An install is watched if it opened an Episode when reported. Removals are counted separately. */
export function prepareOtherAppChangeCount(
  db: D1Database, accountId: number, startSec: number, endSec: number, weekKey: string
): D1PreparedStatement {
  return db.prepare(
    `SELECT COUNT(*) AS other_app_changes FROM app_changes AS change
     WHERE change.account_id = ?1 AND ${reportableAppChangeSql("change", "?2", "?3", "?4")}
       AND NOT EXISTS (
         SELECT 1 FROM episodes AS install
         WHERE install.mac_id = change.phone_id AND install.app_change_id = change.change_id
       )`
  ).bind(accountId, endSec * 1000, startSec * 1000, weekKey);
}

/** Remember which changes this Report included, so a retry of the same week still sees them. */
export function prepareMarkReportedAppChanges(
  db: D1Database, accountId: number, startSec: number, endSec: number, weekKey: string
): D1PreparedStatement {
  return db.prepare(
    `UPDATE app_changes SET report_week_key = ?4, missed_report = 0
     WHERE account_id = ?1 AND ${reportableAppChangeSql("app_changes", "?2", "?3", "?4")}`
  ).bind(accountId, endSec * 1000, startSec * 1000, weekKey);
}

export async function pruneAppChanges(db: D1Database, nowSec: number): Promise<void> {
  await db.prepare("DELETE FROM app_changes WHERE seen_at_ms < ?").bind(appChangeCutoffMs(nowSec)).run();
}
