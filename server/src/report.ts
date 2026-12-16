import { DASHBOARD_URL, Delivery } from "./delivery";
import { getActivePartnerEmails, sendEmailToRecipients } from "./email";
import { LATEST_HEARTBEATS_CTE } from "./heartbeats";
import { Interval } from "./intervals";
import { Mac } from "./macs";
import { AccountMailSender, BLIND_SPOTS, Env } from "./types";

export type CoverageBucket =
  | "awake_minutes"
  | "explained_sleep_minutes"
  | "offline_minutes"
  | "unexplained_gap_minutes";

/** Rounds to minutes once per hour, so many short intervals don't add up to too much. */
export async function addCoverage(
  db: D1Database,
  mac: Mac,
  intervals: Interval[],
  bucket: CoverageBucket
): Promise<void> {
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
  for (const [hourStart, seconds] of secondsByHour) {
    const minutes = Math.max(1, Math.round(seconds / 60));
    await db
      .prepare(
        `INSERT INTO coverage_rollups (mac_id, account_id, mac_name, hour_start, ${bucket})
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(mac_id, hour_start) DO UPDATE SET
           ${bucket} = MIN(60, coverage_rollups.${bucket} + excluded.${bucket})`
      )
      .bind(mac.mac_id, mac.account_id, mac.mac_name, hourStart, minutes)
      .run();
  }
}

export interface Coverage {
  mac_id: string;
  mac_name: string;
  awake_m: number;
  sleep_m: number;
  offline_m: number;
  gap_m: number;
}

/** Coverage per Mac. Includes Heartbeat Gaps still open, which aren't in the rollups yet. */
export async function coverageBetween(db: D1Database, accountId: number, startSec: number, endSec: number): Promise<Coverage[]> {
  const { results: rows } = await db
    .prepare(
      `SELECT mac_id, MAX(mac_name) AS mac_name,
              COALESCE(SUM(awake_minutes), 0) AS awake_m,
              COALESCE(SUM(explained_sleep_minutes), 0) AS sleep_m,
              COALESCE(SUM(offline_minutes), 0) AS offline_m,
              COALESCE(SUM(unexplained_gap_minutes), 0) AS gap_m
       FROM coverage_rollups
       WHERE account_id = ? AND hour_start >= ? AND hour_start <= ?
       GROUP BY mac_id`
    )
    .bind(accountId, Math.floor(startSec / 3600) * 3600, endSec)
    .all<Coverage>();
  const { results: openGaps } = await db
    .prepare("SELECT mac_id, mac_name, gap_started_at FROM gap_state WHERE account_id = ? AND gap_started_at IS NOT NULL")
    .bind(accountId)
    .all<{ mac_id: string; mac_name: string; gap_started_at: number }>();

  for (const gap of openGaps) {
    const minutes = Math.max(0, Math.round((endSec - Math.max(gap.gap_started_at, startSec)) / 60));
    const row = rows.find((r) => r.mac_id === gap.mac_id);
    if (row) {
      row.gap_m += minutes;
    } else {
      rows.push({ mac_id: gap.mac_id, mac_name: gap.mac_name, awake_m: 0, sleep_m: 0, offline_m: 0, gap_m: minutes });
    }
  }
  return rows;
}

/** Far enough back to catch up if the hourly run was missed for a day. */
const ROLLUP_WINDOW_SECONDS = 48 * 3600;
export const HEARTBEAT_RETENTION_DAYS = 14;
export const REPORT_HISTORY_DAYS = 365;

/**
 * Rolls recent Heartbeats into hourly Coverage, and deletes what's past retention.
 * Runs hourly, and reads only recent and expiring rows: D1 bills every row read.
 */
export async function rollupAndPrune(db: D1Database, nowSec: number): Promise<void> {
  const heartbeatCutoff = nowSec - HEARTBEAT_RETENTION_DAYS * 86_400;
  const windowStart = Math.floor((nowSec - ROLLUP_WINDOW_SECONDS) / 3600) * 3600;
  const { results: hourlyRows } = await db
    .prepare(
      `SELECT mac_id, account_id, MAX(mac_name) AS mac_name,
              CAST(received_at / 3600 AS INTEGER) * 3600 AS hour_start,
              MIN(60, COUNT(*)) AS mins
       FROM heartbeats
       WHERE received_at >= ? OR received_at < ?
       GROUP BY +mac_id, account_id, hour_start` // The + keeps SQLite from walking the whole Mac index.
    )
    .bind(windowStart, heartbeatCutoff)
    .all<Mac & { hour_start: number; mins: number }>();

  for (const row of hourlyRows) {
    await db
      .prepare(
        `INSERT INTO coverage_rollups (mac_id, account_id, mac_name, hour_start, awake_minutes)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(mac_id, hour_start) DO UPDATE SET
           awake_minutes = excluded.awake_minutes
         WHERE excluded.awake_minutes > coverage_rollups.awake_minutes`
      )
      .bind(row.mac_id, row.account_id, row.mac_name, row.hour_start, row.mins)
      .run();
  }

  await db.prepare("DELETE FROM heartbeats WHERE received_at < ?").bind(heartbeatCutoff).run();
  await db.prepare("DELETE FROM offline_periods WHERE ended_at < ?").bind(heartbeatCutoff).run();

  const historyCutoff = nowSec - REPORT_HISTORY_DAYS * 86_400;
  await db.prepare("DELETE FROM coverage_rollups WHERE hour_start < ?").bind(historyCutoff).run();
  await db
    .prepare("DELETE FROM episodes WHERE ended_at IS NOT NULL AND ended_at < ?")
    .bind(historyCutoff)
    .run();
  await db.prepare("DELETE FROM monitor_states WHERE changed_at < ?").bind(historyCutoff).run();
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

export function formatDurationMinutes(seconds: number): string {
  const mins = Math.max(0, Math.round(seconds / 60));
  if (mins < 60) {
    return `${mins}m`;
  }
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem === 0 ? `${hrs}h` : `${hrs}h ${rem}m`;
}

export async function maybeSendWeeklyReports(
  env: Env,
  accounts: number[],
  mailSenderFor: (accountId: number) => AccountMailSender,
  nowDate: Date
): Promise<void> {
  const db = env.DB;
  const nowSec = Math.floor(nowDate.getTime() / 1000);
  const ny = getNewYorkTimeParts(nowDate);
  if (ny.weekday !== "Sun" || ny.hour < 20) {
    return;
  }

  const { results: sent } = await db.prepare("SELECT account_id FROM report_state WHERE last_sent_week_key = ?")
    .bind(ny.weekKey)
    .all<{ account_id: number }>();
  const sentAccounts = new Set(sent.map((row) => row.account_id));
  let rolledUp = nowDate.getUTCMinutes() === 0;
  for (const accountId of accounts) {
    if (sentAccounts.has(accountId)) continue;

    const mailSender = mailSenderFor(accountId);
    const recipients = await getActivePartnerEmails(db, mailSender.accountId);
    if (recipients.length === 0) continue;

    // The hourly rollup may not have run since the last Heartbeats.
    if (!rolledUp) {
      await rollupAndPrune(db, nowSec);
      rolledUp = true;
    }
    try {
      await sendWeeklyReport(env, mailSender, recipients, ny.weekKey, nowSec);
    } catch (err) {
      // An unsent Report remains eligible for the next cron run.
      console.error("could not send the weekly Report for Account", accountId, err);
    }
  }
}

async function sendWeeklyReport(
  env: Env,
  mailSender: AccountMailSender,
  recipients: string[],
  weekKey: string,
  nowSec: number
): Promise<void> {
  const db = env.DB;
  const { accountId } = mailSender;
  const weekEndSec = nowSec;
  const weekStartSec = weekEndSec - 7 * 86_400;

  const { results: episodes } = await db
    .prepare(
      `SELECT mac_name, signal, subject, started_at, last_seen_at, ended_at, delivery
       FROM episodes
       WHERE account_id = ? AND started_at <= ? AND (ended_at IS NULL OR ended_at >= ?)
       ORDER BY started_at ASC`
    )
    .bind(accountId, weekEndSec, weekStartSec)
    .all<{
      mac_name: string;
      signal: string;
      subject: string;
      started_at: number;
      last_seen_at: number;
      ended_at: number | null;
      delivery: Delivery;
    }>();

  // Dashboard-only episodes are counted, not itemised, so false alarms from
  // sensors under tuning don't reach the Partner (ADR 0004).
  const emailedEpisodes = episodes.filter((ep) => ep.delivery !== "dashboard");
  const dashboardOnlyCount = episodes.length - emailedEpisodes.length;

  const coverageRows = await coverageBetween(db, accountId, weekStartSec, weekEndSec);

  const { results: latest } = await db
    .prepare(`${LATEST_HEARTBEATS_CTE} SELECT mac_id, mac_name FROM latest WHERE account_id = ?`)
    .bind(accountId)
    .all<Pick<Mac, "mac_id" | "mac_name">>();
  const currentNames = new Map(latest.map((mac) => [mac.mac_id, mac.mac_name]));
  const currentName = (mac: Pick<Mac, "mac_id" | "mac_name">) => currentNames.get(mac.mac_id) ?? mac.mac_name;

  const { results: monitors } = await db
    .prepare("SELECT mac_id, mac_name, monitor_key, is_healthy FROM monitor_states WHERE account_id = ? ORDER BY mac_name, monitor_key")
    .bind(accountId)
    .all<Pick<Mac, "mac_id" | "mac_name"> & { monitor_key: string; is_healthy: number }>();

  const episodeLines =
    emailedEpisodes.length === 0
      ? ["  None (quiet week)"]
      : emailedEpisodes.map((ep) => {
          const effectiveEnd = ep.ended_at ?? ep.last_seen_at;
          const clippedStart = Math.max(ep.started_at, weekStartSec);
          const clippedEnd = Math.min(effectiveEnd, weekEndSec);
          const durationSec = Math.max(0, clippedEnd - clippedStart);
          return `  - [${ep.mac_name}] ${ep.signal} (${ep.subject}): ${formatDurationMinutes(durationSec)} in-week`;
        });

  const coverageLines =
    coverageRows.length === 0
      ? ["  Awake & reporting: 0.0h | Explained sleep/shutdown: 0.0h | Offline: 0.0h | Unexplained gaps: 0.0h"]
      : coverageRows.map(
          (c) =>
            `  - ${currentName(c)}: Awake & reporting ${(c.awake_m / 60).toFixed(1)}h | Explained sleep/shutdown ${(c.sleep_m / 60).toFixed(1)}h | Offline ${(c.offline_m / 60).toFixed(1)}h | Unexplained gaps ${(c.gap_m / 60).toFixed(1)}h`
        );

  const monitorLines =
    monitors.length === 0
      ? ["  No monitors recorded yet"]
      : monitors.map(
          (m) => `  - [${currentName(m)}] ${m.monitor_key}: ${m.is_healthy === 1 ? "healthy" : "UNHEALTHY"}`
        );

  const blindSpotLines = BLIND_SPOTS.map((spot) => `  - ${spot}`);

  const body = [
    `Nightloch Weekly Report (${weekKey})`,
    "",
    "Alert Episodes:",
    ...episodeLines,
    ...(dashboardOnlyCount > 0
      ? [`  Dashboard-only episodes: ${dashboardOnlyCount} (details at ${DASHBOARD_URL})`]
      : []),
    "",
    "Coverage:",
    ...coverageLines,
    "",
    "Monitor States:",
    ...monitorLines,
    "",
    "Blind Spots (a clean report is never proof against these):",
    ...blindSpotLines,
  ].join("\n");

  await sendEmailToRecipients(
    env,
    mailSender,
    recipients,
    `Weekly Accountability Report (${weekKey})`,
    body
  );

  await db
    .prepare(
      `INSERT INTO report_state (account_id, last_sent_week_key, sent_at) VALUES (?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET last_sent_week_key = excluded.last_sent_week_key, sent_at = excluded.sent_at`
    )
    .bind(accountId, weekKey, nowSec)
    .run();
}
