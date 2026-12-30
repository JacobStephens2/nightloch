import { accountPath } from "./accounts";
import { prepareMarkReportedAppChanges, prepareOtherAppChangeCount, reportableAppChangeSql } from "./appChanges";
import { DASHBOARD_URL, Delivery, SIGNAL_LABELS } from "./delivery";
import { AccountMailSender, MailSenderForAccount } from "./email";
import { Interval } from "./intervals";
import { DEVICE_KIND_LABEL, Device, DeviceKind, deviceSupportDetails } from "./macs";
import { PHONE_CHECKS, PHONE_DASHBOARD_ONLY_CHECKS } from "./phoneMonitors";
import { WATCHED_APP_INSTALL } from "./types";
import { INFERRED_INSTALL_EXPLANATION } from "./watchedApps";

export type CoverageBucket =
  | "awake_minutes"
  | "explained_sleep_minutes"
  | "offline_minutes"
  | "unexplained_gap_minutes";

/** Rounds to minutes once per hour, so many short intervals don't add up to too much. */
export function prepareCoverage(
  db: D1Database,
  mac: Device,
  intervals: Interval[],
  bucket: CoverageBucket,
  // Fixed predicate from the Gap recorder. It reuses ?1 (the Mac id) and is never caller input.
  extraPredicate = ""
): D1PreparedStatement[] {
  const secondsByHour = new Map<number, number>();
  for (const [start, end] of intervals) {
    let cursor = start;
    while (cursor < end) {
      const hourStart = Math.floor(cursor / 3600) * 3600;
      const sliceEnd = Math.min(end, hourStart + 3600);
      secondsByHour.set(hourStart, (secondsByHour.get(hourStart) ?? 0) + sliceEnd - cursor);
      cursor = sliceEnd;
    }
  }
  if (secondsByHour.size === 0) return [];
  const hours = Array.from(secondsByHour, ([hourStart, seconds]) => [hourStart, Math.max(1, Math.round(seconds / 60))]);
  return [db.prepare(
    `INSERT INTO mac_coverage_rollups (mac_id, account_id, mac_name, hour_start, ${bucket}, device_kind)
     SELECT ?1, ?2, ?3, json_extract(value, '$[0]'), json_extract(value, '$[1]'), ?5 FROM json_each(?4)
     WHERE EXISTS (SELECT 1 FROM macs WHERE id = ?1)${extraPredicate}
     ON CONFLICT(mac_id, hour_start) DO UPDATE SET
       ${bucket} = MIN(60, mac_coverage_rollups.${bucket} + excluded.${bucket})`
  ).bind(mac.mac_id, mac.account_id, mac.mac_name, JSON.stringify(hours), mac.kind)];
}

export interface Coverage {
  mac_id: string;
  mac_name: string;
  device_kind: DeviceKind;
  awake_m: number;
  sleep_m: number;
  offline_m: number;
  gap_m: number;
}

/** Coverage per Device, including Heartbeat Gaps outside the rollups. */
export async function coverageBetween(db: D1Database, accountId: number, startSec: number, endSec: number): Promise<Coverage[]> {
  const { results: rows } = await db
    .prepare(
      `SELECT mac_id, MAX(mac_name) AS mac_name, device_kind,
              COALESCE(SUM(awake_minutes), 0) AS awake_m,
              COALESCE(SUM(explained_sleep_minutes), 0) AS sleep_m,
              COALESCE(SUM(offline_minutes), 0) AS offline_m,
              COALESCE(SUM(unexplained_gap_minutes), 0) AS gap_m
       FROM mac_coverage_rollups
       WHERE account_id = ? AND hour_start >= ? AND hour_start <= ?
       GROUP BY mac_id, device_kind`
    )
    .bind(accountId, Math.floor(startSec / 3600) * 3600, endSec)
    .all<Coverage>();
  const { results: gaps } = await db.prepare(
    `SELECT g.mac_id, g.mac_name, g.device_kind, g.gap_started_at, g.departure_ended_at,
            (m.last_heartbeat_at = g.gap_started_at OR COALESCE(first_hour.awake_minutes, 0) > 0) AS begins_at_heartbeat
     FROM mac_gap_state g LEFT JOIN macs m ON m.id = g.mac_id
     LEFT JOIN mac_coverage_rollups first_hour
       ON first_hour.mac_id = g.mac_id AND first_hour.hour_start = g.gap_started_at / 3600 * 3600
     WHERE g.account_id = ? AND g.gap_started_at IS NOT NULL AND (g.departure_ended_at IS NULL OR g.departure_ended_at > ?)`
  ).bind(accountId, startSec)
    .all<Pick<Coverage, "mac_id" | "mac_name" | "device_kind"> & {
      gap_started_at: number; departure_ended_at: number | null; begins_at_heartbeat: number | null;
    }>();

  for (const gap of gaps) {
    const end = Math.min(endSec, gap.departure_ended_at ?? endSec);
    const gapStart = gap.device_kind === "phone" && gap.begins_at_heartbeat
      ? phoneHeartbeatSlot(gap.gap_started_at)[1] : gap.gap_started_at;
    const minutes = Math.max(0, Math.round((end - Math.max(gapStart, startSec)) / 60));
    const row = rows.find((r) => r.mac_id === gap.mac_id);
    if (row) {
      row.gap_m += minutes;
    } else {
      rows.push({ mac_id: gap.mac_id, mac_name: gap.mac_name, device_kind: gap.device_kind, awake_m: 0, sleep_m: 0, offline_m: 0, gap_m: minutes });
    }
  }
  return rows;
}

/** Far enough back to catch up if the hourly run was missed for a day. */
const ROLLUP_WINDOW_SECONDS = 48 * 3600;
/** Longer than a Cron Trigger can run, so an interrupted delivery can be retried. */
const REPORT_CLAIM_SECONDS = 20 * 60;
const REPORT_HOUR_ET = 20;
export const HEARTBEAT_RETENTION_DAYS = 14;
export const REPORT_HISTORY_DAYS = 365;
const PHONE_HEARTBEAT_SLOT_MINUTES = 5;
const PHONE_HEARTBEAT_SLOT_SECONDS = PHONE_HEARTBEAT_SLOT_MINUTES * 60;

export function phoneHeartbeatSlot(at: number): Interval {
  const start = Math.floor(at / PHONE_HEARTBEAT_SLOT_SECONDS) * PHONE_HEARTBEAT_SLOT_SECONDS;
  return [start, start + PHONE_HEARTBEAT_SLOT_SECONDS];
}

/** Roll up Heartbeats selected by a fixed SQL predicate from the caller. */
export function prepareAwakeCoverageRollup(db: D1Database, predicate: string, ...params: number[]): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO mac_coverage_rollups (mac_id, account_id, mac_name, hour_start, awake_minutes, device_kind)
     SELECT mac_id, account_id, MAX(mac_name),
            CAST(received_at / 3600 AS INTEGER) * 3600 AS hour_start,
            CASE device_kind WHEN 'phone'
              THEN ${PHONE_HEARTBEAT_SLOT_MINUTES} * COUNT(DISTINCT received_at / ${PHONE_HEARTBEAT_SLOT_SECONDS})
              ELSE MIN(60, COUNT(*))
            END, device_kind
     FROM heartbeats
     WHERE ${predicate}
     GROUP BY +mac_id, account_id, hour_start, device_kind
     ON CONFLICT(mac_id, hour_start) DO UPDATE SET awake_minutes = excluded.awake_minutes
     WHERE excluded.awake_minutes > mac_coverage_rollups.awake_minutes` // The + keeps SQLite from walking the whole Mac index.
  ).bind(...params);
}

/**
 * Rolls recent Heartbeats into hourly Coverage, and deletes what's past retention.
 * Runs hourly, and reads only recent and expiring rows: D1 bills every row read.
 */
export async function rollupAndPrune(db: D1Database, nowSec: number): Promise<void> {
  const heartbeatCutoff = nowSec - HEARTBEAT_RETENTION_DAYS * 86_400;
  const windowStart = Math.floor((nowSec - ROLLUP_WINDOW_SECONDS) / 3600) * 3600;
  const historyCutoff = nowSec - REPORT_HISTORY_DAYS * 86_400;
  await db.batch([
    prepareAwakeCoverageRollup(db, "received_at >= ? OR received_at < ?", windowStart, heartbeatCutoff),
    db.prepare("DELETE FROM heartbeats WHERE received_at < ?").bind(heartbeatCutoff),
    db.prepare("DELETE FROM mac_offline_periods WHERE ended_at < ?").bind(heartbeatCutoff),
    db.prepare("DELETE FROM mac_coverage_rollups WHERE hour_start < ?").bind(historyCutoff),
    db.prepare("DELETE FROM episodes WHERE ended_at IS NOT NULL AND ended_at < ?").bind(historyCutoff),
    // A current Phone check remembers whether it was ever healthy until Departure.
    db.prepare(`DELETE FROM mac_monitor_states WHERE changed_at < ?
      AND mac_id NOT IN (SELECT id FROM macs WHERE kind = 'phone')`).bind(historyCutoff),
  ]);
}

export function getNewYorkTimeParts(date: Date): {
  weekday: string;
  weekKey: string;
  hour: number;
} {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hour12: false,
  });

  const parts = formatter.formatToParts(date);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? "";
  const rawHour = Number.parseInt(get("hour"), 10);
  const hour = rawHour === 24 ? 0 : rawHour;

  return {
    weekday: get("weekday"),
    weekKey: `${get("year")}-${get("month")}-${get("day")}`,
    hour,
  };
}

function appChangeWeek(weekKey: string): { start: number; end: number } {
  // Start from 20:00 UTC on each Sunday, then shift to 20:00 in New York.
  // Each boundary needs its own offset because the clocks can change between them.
  const sunday = Date.parse(`${weekKey}T${REPORT_HOUR_ET}:00:00Z`) / 1000;
  const easternEvening = (utc: number) => {
    const { hour } = getNewYorkTimeParts(new Date(utc * 1000));
    return utc + (REPORT_HOUR_ET - hour) * 3600;
  };
  return { start: easternEvening(sunday - 7 * 86_400), end: easternEvening(sunday) };
}

export function formatDurationMinutes(seconds: number): string {
  const mins = Math.max(0, Math.round(seconds / 60));
  if (mins < 60) {
    return `${mins}m`;
  }
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem === 0 ? `${hrs}h` : `${hrs}h ${rem}m`;
}

export async function sendWeeklyReports(
  db: D1Database,
  mailSenderFor: MailSenderForAccount,
  nowDate: Date
): Promise<void> {
  const nowSec = Math.floor(nowDate.getTime() / 1000);
  const ny = getNewYorkTimeParts(nowDate);
  if (ny.weekday !== "Sun" || ny.hour < REPORT_HOUR_ET) {
    return;
  }

  const { results: pending } = await db.prepare(
    `SELECT id FROM accounts
     WHERE EXISTS (SELECT 1 FROM partners WHERE account_id = accounts.id AND active = 1)
       AND NOT EXISTS (
         SELECT 1 FROM account_report_state WHERE account_id = accounts.id AND week_key = ?
           AND (sent_at IS NOT NULL OR claim_expires_at > ?)
       )
     ORDER BY id`
  ).bind(ny.weekKey, nowSec).all<{ id: number }>();
  if (pending.length === 0) return;

  // The hourly rollup may not have run since the last Heartbeats.
  if (nowDate.getUTCMinutes() !== 0) await rollupAndPrune(db, nowSec);
  for (const { id } of pending) {
    try {
      await deliverWeeklyReport(db, mailSenderFor(id), id, ny.weekKey, nowSec);
    } catch (err) {
      console.error("could not record the weekly Report for Account", id, err);
    }
  }
}

async function deliverWeeklyReport(
  db: D1Database,
  mailSender: AccountMailSender,
  accountId: number,
  weekKey: string,
  nowSec: number
): Promise<void> {
  const claimExpiresAt = nowSec + REPORT_CLAIM_SECONDS;
  const claim = await db.prepare(
    `INSERT INTO account_report_state (account_id, week_key, claim_expires_at) VALUES (?, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET week_key = excluded.week_key, sent_at = NULL,
       claim_expires_at = excluded.claim_expires_at
     WHERE account_report_state.week_key <> excluded.week_key
        OR (account_report_state.sent_at IS NULL AND COALESCE(account_report_state.claim_expires_at, 0) <= ?)`
  ).bind(accountId, weekKey, claimExpiresAt, nowSec).run();
  if (claim.meta.changes === 0) return;

  let sentAt: number | null = null;
  const appWeek = appChangeWeek(weekKey);
  try {
    await sendWeeklyReport(db, mailSender, accountId, weekKey, nowSec, appWeek);
    sentAt = nowSec;
  } catch (err) {
    console.error("could not send the weekly Report for Account", accountId, err);
  }
  // Release failed attempts for the next run. Only update this invocation's claim.
  // Keep the previous window end when sending fails, so a late change is still caught.
  const release = db.prepare(
    `UPDATE account_report_state SET sent_at = ?, claim_expires_at = NULL,
       app_window_end_ms = COALESCE(?, app_window_end_ms)
     WHERE account_id = ? AND week_key = ? AND claim_expires_at = ?`
  ).bind(sentAt, sentAt === null ? null : appWeek.end * 1000, accountId, weekKey, claimExpiresAt);
  if (sentAt === null) {
    await release.run();
    return;
  }
  // Changes stored after the Report took its snapshot belong in the next Report.
  // Mark them in the same batch that makes the window visible to new check-ins.
  await db.batch([
    db.prepare(`UPDATE app_changes SET missed_report = 1
      WHERE account_id = ?1 AND seen_at_ms >= ?2 AND seen_at_ms < ?3 AND report_week_key IS NULL
        AND EXISTS (SELECT 1 FROM account_report_state
          WHERE account_id = ?1 AND week_key = ?4 AND claim_expires_at = ?5)`
    ).bind(accountId, appWeek.start * 1000, appWeek.end * 1000, weekKey, claimExpiresAt),
    release,
  ]);
}

async function sendWeeklyReport(
  db: D1Database,
  mailSender: AccountMailSender,
  accountId: number,
  weekKey: string,
  nowSec: number,
  appWeek: ReturnType<typeof appChangeWeek>
): Promise<void> {
  const weekEndSec = nowSec;
  const weekStartSec = weekEndSec - 7 * 86_400;
  const dashboardUrl = new URL(accountPath(accountId, "/dashboard"), DASHBOARD_URL).href;

  const [episodeRows, appChangeCountRows, monitorRows] = await db.batch([
    db.prepare(
      `SELECT e.mac_id, e.mac_name, e.signal, e.subject, e.started_at, e.last_seen_at, e.ended_at, e.delivery,
              change.inferred_install
       FROM episodes e LEFT JOIN app_changes AS change
         ON change.phone_id = e.mac_id AND change.change_id = e.app_change_id AND change.account_id = e.account_id
       WHERE e.account_id = ?1 AND e.started_at <= ?2 AND (
         (e.app_change_id IS NULL AND (e.ended_at IS NULL OR e.ended_at >= ?3))
         OR (change.change_id IS NOT NULL AND ${reportableAppChangeSql("change", "?5 * 1000", "?4 * 1000", "?6")})
       )
       ORDER BY e.started_at ASC`
    )
      .bind(accountId, weekEndSec, weekStartSec, appWeek.start, appWeek.end, weekKey),
    prepareOtherAppChangeCount(db, accountId, appWeek.start, appWeek.end, weekKey),
    db.prepare(`SELECT mac_id, mac_name, monitor_key, is_healthy, pending_since FROM mac_monitor_states
      WHERE account_id = ? AND monitor_key NOT IN (${PHONE_DASHBOARD_ONLY_CHECKS.map(() => "?").join(", ")})
      ORDER BY mac_name, monitor_key`).bind(accountId, ...PHONE_DASHBOARD_ONLY_CHECKS.map(({ key }) => key)),
    prepareMarkReportedAppChanges(db, accountId, appWeek.start, appWeek.end, weekKey),
  ]);
  const episodes = episodeRows.results as (Pick<Device, "mac_id" | "mac_name"> & {
    signal: string;
    subject: string;
    started_at: number;
    last_seen_at: number;
    ended_at: number | null;
    delivery: Delivery;
    inferred_install: number | null;
  })[];
  const [{ other_app_changes: otherAppChanges }] = appChangeCountRows.results as { other_app_changes: number }[];
  const monitors = monitorRows.results as (Pick<Device, "mac_id" | "mac_name"> & {
    monitor_key: string;
    is_healthy: number;
    pending_since: number | null;
  })[];

  // Dashboard-only episodes are counted, not itemised, so false alarms from
  // sensors under tuning don't reach the Partner (ADR 0004).
  const emailedEpisodes = episodes.filter((ep) => ep.delivery !== "dashboard");
  const dashboardOnlyCount = episodes.length - emailedEpisodes.length;
  const hasWatchedInstall = emailedEpisodes.some((episode) => episode.signal === WATCHED_APP_INSTALL);

  const coverageRows = await coverageBetween(db, accountId, weekStartSec, weekEndSec);

  const devices = await deviceSupportDetails(db, accountId);
  const phones = devices.filter((device) => device.kind === "phone");
  const hasMac = devices.some((device) => device.kind === "mac");
  const hasPhone = phones.length > 0;
  const registered = new Map(devices.map((device) => [device.mac_id, device]));
  const coverageKinds = new Map(coverageRows.map((row) => [row.mac_id, row.device_kind]));
  const label = ({ mac_id, mac_name }: Pick<Device, "mac_id" | "mac_name">) => {
    const mac = registered.get(mac_id);
    const name = mac?.mac_label ?? mac_name;
    const kind = mac?.kind ?? coverageKinds.get(mac_id);
    return kind === "phone" ? `${DEVICE_KIND_LABEL[kind]} ${name}` : name;
  };
  if (hasPhone) {
    for (const device of devices) {
      if (coverageKinds.has(device.mac_id)) continue;
      coverageRows.push({
        mac_id: device.mac_id, mac_name: device.mac_label, device_kind: device.kind,
        awake_m: 0, sleep_m: 0, offline_m: 0, gap_m: 0,
      });
    }
  }

  const episodeLines =
    emailedEpisodes.length === 0
      ? ["  None (quiet week)"]
      : emailedEpisodes.map((ep) => {
          if (ep.inferred_install) {
            return `  - [${label(ep)}] Watched App install inferred (${ep.subject}). ${INFERRED_INSTALL_EXPLANATION}`;
          }
          const effectiveEnd = ep.ended_at ?? ep.last_seen_at;
          const watchedInstall = ep.signal === WATCHED_APP_INSTALL;
          // A change stored after its own week still has to be named. Its time is not this week.
          const carried = watchedInstall && (ep.started_at < appWeek.start || ep.started_at >= appWeek.end);
          const clippedStart = carried ? ep.started_at : Math.max(ep.started_at, watchedInstall ? appWeek.start : weekStartSec);
          const clippedEnd = carried ? effectiveEnd : Math.min(effectiveEnd, watchedInstall ? appWeek.end : weekEndSec);
          const durationSec = Math.max(0, clippedEnd - clippedStart);
          const signal = watchedInstall ? SIGNAL_LABELS[WATCHED_APP_INSTALL] : ep.signal;
          return `  - [${label(ep)}] ${signal} (${ep.subject}): ${formatDurationMinutes(durationSec)} in-week`;
        });

  const coverageLines =
    coverageRows.length === 0
      ? ["  Awake & reporting: 0.0h | Explained sleep/shutdown: 0.0h | Offline: 0.0h | Unexplained gaps: 0.0h"]
      : coverageRows.map(
          (c) =>
            `  - ${label(c)}: Awake & reporting ${(c.awake_m / 60).toFixed(1)}h | Explained sleep/shutdown ${(c.sleep_m / 60).toFixed(1)}h | Offline ${(c.offline_m / 60).toFixed(1)}h | Unexplained gaps ${(c.gap_m / 60).toFixed(1)}h`
        );

  const monitorLines = monitors
    .filter((monitor) => registered.get(monitor.mac_id)?.kind !== "phone")
    .map((monitor) => `  - [${label(monitor)}] ${monitor.monitor_key}: ${monitor.is_healthy === 1 ? "healthy" : "UNHEALTHY"}`);
  const emailedPhoneChecks = PHONE_CHECKS.filter((check) => !PHONE_DASHBOARD_ONLY_CHECKS.includes(check));
  for (const phone of phones) {
    const phoneLabel = label({ mac_id: phone.mac_id, mac_name: phone.mac_label });
    for (const check of emailedPhoneChecks) {
      const state = monitors.find((monitor) => monitor.mac_id === phone.mac_id && monitor.monitor_key === check.key);
      const status = !state ? "not checked" : state.pending_since !== null ? "checking" : state.is_healthy === 1 ? "healthy" : "UNHEALTHY";
      monitorLines.push(`  - [${phoneLabel}] ${check.label}: ${status}`);
    }
  }

  const blindSpots = [
    ...(hasMac ? ["bridged Tor (obfs4, webtunnel, Snowflake)"] : []),
    hasPhone ? "other devices (hotspot, another computer)" : "other devices (phone, hotspot, another computer)",
    ...(hasMac ? ["VPN, proxy, and DNS-over-HTTPS (DoH)", "TechLockdown tampering"] : []),
    "a deliberately forged agent",
    ...(hasMac ? ["windows hidden without the capture-exclusion flag"] : []),
    ...(hasPhone ? [
      "apps in separate spaces on the Phone",
      "whether an app was opened",
      "Tor, VPNs and proxies used by an app that isn't watched",
    ] : []),
  ];
  const hasAppChanges = otherAppChanges > 0 || hasWatchedInstall;

  const body = [
    `Nightloch Weekly Report (${weekKey})`,
    "",
    "Alert Episodes:",
    ...episodeLines,
    ...(dashboardOnlyCount > 0
      ? [`  Dashboard-only episodes: ${dashboardOnlyCount} (details at ${dashboardUrl})`]
      : []),
    ...(hasPhone || hasAppChanges ? [
      "",
      "App Changes:",
      hasAppChanges
        ? `  ${otherAppChanges} other App Change${otherAppChanges === 1 ? "" : "s"} (details at ${dashboardUrl})`
        : "  No App Changes this week.",
    ] : []),
    "",
    "Coverage:",
    ...coverageLines,
    "",
    "Monitor States:",
    ...(monitorLines.length === 0 ? ["  No monitors recorded yet"] : monitorLines),
    "",
    "Blind Spots (a clean report is never proof against these):",
    ...blindSpots.map((spot) => `  - ${spot}`),
  ].join("\n");

  await mailSender.notifyPartners(`Weekly Accountability Report (${weekKey})`, body);
}
