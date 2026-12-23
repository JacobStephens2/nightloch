import { MailSenderForAccount } from "./email";
import { Env, HMAC_MAX_SKEW_SECONDS } from "./types";
import { deliverWatchedAppAlerts, prepareWatchedAppInstall, reconcileWatchedAppRemoval, watchedAppPackages } from "./watchedApps";

export const APP_CHANGE_RETENTION_DAYS = 365;
const APP_CHANGE_LATE_MS = 60_000;
const CHANGE_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const PACKAGE_NAME = /^[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*$/;
// Accept ISO instants with up to nine fractional digits. Date.parse keeps milliseconds.
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.(\d{1,9}))?(?:Z|[+-]\d{2}:\d{2})$/;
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

function observationTime(value: unknown): { seenMs: number; submillisecondNs: number } | null {
  const match = typeof value === "string" ? ISO_INSTANT.exec(value) : null;
  if (!match) return null;
  const seenMs = Date.parse(match[0]);
  if (!Number.isFinite(seenMs)) return null;
  // Date.parse can roll an impossible day into the following month.
  const day = match[0].slice(0, 10);
  const midnight = new Date(day + "T00:00:00Z").toISOString();
  if (!midnight.startsWith(day)) return null;
  const submillisecondNs = Number((match[1] ?? "").padEnd(9, "0").slice(3));
  return { seenMs, submillisecondNs };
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

  const observed = observationTime(seenAt);
  if (!observed) return false;
  const { seenMs, submillisecondNs } = observed;
  if (seenMs > (nowSec + HMAC_MAX_SKEW_SECONDS) * 1000) return false;
  if (seenMs < appChangeCutoffMs(nowSec)) return true;
  // The observation and request signature use the same Phone clock.
  const reportedLate = signedAtSec * 1000 - seenMs > APP_CHANGE_LATE_MS;

  // Check the enrollment again in the write. A Departure can complete after authentication.
  const { DB: db } = env;
  const insert = db.prepare(
    `INSERT INTO app_changes (account_id, phone_id, phone_name, change_id, action, package_name, display_name,
                              opens_web_links, install_source, signing_certificate_fingerprint, seen_at_ms,
                              submillisecond_ns, time_exact, reported_late)
     SELECT account_id, id, COALESCE(last_heartbeat_mac_name, name, 'Unnamed Phone'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     FROM macs WHERE id = ? AND account_id = ? AND kind = 'phone'
     ON CONFLICT (phone_id, change_id) DO NOTHING`
  ).bind(
    changeId, action, packageName, appText(displayName, 128), opensWebLinks == null ? null : Number(opensWebLinks),
    appText(installSource, 255), appText(signingCertificateFingerprint, 255), seenMs, submillisecondNs,
    Number(timeExact), Number(reportedLate), phoneId, accountId,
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

export async function pruneAppChanges(db: D1Database, nowSec: number): Promise<void> {
  await db.prepare("DELETE FROM app_changes WHERE seen_at_ms < ?").bind(appChangeCutoffMs(nowSec)).run();
}
