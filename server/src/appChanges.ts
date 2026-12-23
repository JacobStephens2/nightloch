import { HMAC_MAX_SKEW_SECONDS } from "./types";

export const APP_CHANGE_RETENTION_DAYS = 365;
const APP_CHANGE_LATE_SECONDS = 60;
const CHANGE_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const PACKAGE_NAME = /^[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const UNSAFE_TEXT = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu;

interface AppChange {
  phone_id: string;
  phone_name: string;
  action: "install" | "remove";
  package_name: string;
  display_name: string | null;
  install_source: string | null;
  seen_at: number;
  time_exact: number;
  reported_late: number;
}

function appChangeCutoff(nowSec: number): number {
  return nowSec - APP_CHANGE_RETENTION_DAYS * 86_400;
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
  db: D1Database, phoneId: string, accountId: number, payload: unknown, nowSec: number
): Promise<boolean> {
  const message = asObject(payload);
  if (message?.kind !== "app-change") return false;
  const { changeId, action, seenAt, timeExact } = message;
  const app = asObject(message.app);
  if (!app || typeof changeId !== "string" || !CHANGE_ID.test(changeId)
    || (action !== "install" && action !== "remove")
    || typeof seenAt !== "string" || !ISO_INSTANT.test(seenAt)
    || typeof timeExact !== "boolean") return false;

  const { packageName, displayName, opensWebLinks, installSource, signingCertificateFingerprint } = app;
  if (typeof packageName !== "string" || packageName.length > 255 || !PACKAGE_NAME.test(packageName)
    || (displayName != null && typeof displayName !== "string")
    || (opensWebLinks != null && typeof opensWebLinks !== "boolean")
    || (installSource != null && typeof installSource !== "string")
    || (signingCertificateFingerprint != null && typeof signingCertificateFingerprint !== "string")) return false;

  const seenSec = Math.floor(Date.parse(seenAt) / 1000);
  if (!Number.isFinite(seenSec) || seenSec > nowSec + HMAC_MAX_SKEW_SECONDS) return false;
  if (seenSec < appChangeCutoff(nowSec)) return true;

  // Check the enrollment again in the write. A Departure can complete after authentication.
  await db.prepare(
    `INSERT INTO app_changes (account_id, phone_id, phone_name, change_id, action, package_name, display_name,
                              opens_web_links, install_source, signing_certificate_fingerprint, seen_at, time_exact, received_at)
     SELECT account_id, id, COALESCE(last_heartbeat_mac_name, name, 'Unnamed Phone'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     FROM macs WHERE id = ? AND account_id = ? AND kind = 'phone'
     ON CONFLICT (phone_id, change_id) DO NOTHING`
  ).bind(
    changeId, action, packageName, appText(displayName, 128), opensWebLinks == null ? null : Number(opensWebLinks),
    appText(installSource, 255), appText(signingCertificateFingerprint, 255), seenSec, Number(timeExact), nowSec,
    phoneId, accountId,
  ).run();
  return true;
}

export async function accountAppChanges(db: D1Database, accountId: number, nowSec: number): Promise<AppChange[]> {
  const { results } = await db.prepare(
    `SELECT phone_id, phone_name, action, package_name, display_name, install_source, seen_at, time_exact,
            received_at - seen_at > ${APP_CHANGE_LATE_SECONDS} AS reported_late
     FROM app_changes WHERE account_id = ? AND seen_at >= ?
     ORDER BY seen_at DESC, phone_id, change_id`
  ).bind(accountId, appChangeCutoff(nowSec)).all<AppChange>();
  return results;
}

export async function pruneAppChanges(db: D1Database, nowSec: number): Promise<void> {
  await db.prepare("DELETE FROM app_changes WHERE seen_at < ?").bind(appChangeCutoff(nowSec)).run();
}
