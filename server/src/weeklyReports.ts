import { accountPath } from "./accounts";
import { DASHBOARD_URL, Delivery, SIGNAL_LABELS } from "./delivery";
import { AccountMailSender, MailSenderForAccount } from "./email";
import { hasSeenEverAccountable } from "./episodes";
import { DEVICE_KIND_LABEL, Device, deviceSupportDetails } from "./macs";
import { PHONE_CHECKS, PHONE_DASHBOARD_ONLY_CHECKS } from "./phoneMonitors";
import { coverageBetween, formatDurationMinutes, rollupAndPrune } from "./report";
import { WATCHED_APP_INSTALL } from "./types";
import { INFERRED_INSTALL_EXPLANATION } from "./watchedApps";

/** Longer than a Cron Trigger can run, so an interrupted delivery can be retried. */
const REPORT_CLAIM_SECONDS = 20 * 60;
const REPORT_HOUR_ET = 20;
const WEEK_SECONDS = 7 * 86_400;

function getNewYorkTimeParts(date: Date): {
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

interface ReportWeek {
  weekKey: string;
  rollingStartSec: number;
  runSec: number;
  appStartMs: number;
  appEndMs: number;
}

function reportWeek(weekKey: string, runSec: number): ReportWeek {
  // Start from 20:00 UTC on each Sunday, then shift to 20:00 in New York.
  // Each boundary needs its own offset because the clocks can change between them.
  const sunday = Date.parse(`${weekKey}T${REPORT_HOUR_ET}:00:00Z`);
  const easternEvening = (utcMs: number) => {
    const { hour } = getNewYorkTimeParts(new Date(utcMs));
    return utcMs + (REPORT_HOUR_ET - hour) * 3_600_000;
  };
  return {
    weekKey,
    rollingStartSec: runSec - WEEK_SECONDS,
    runSec,
    appStartMs: easternEvening(sunday - WEEK_SECONDS * 1000),
    appEndMs: easternEvening(sunday),
  };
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
  const week = reportWeek(ny.weekKey, nowSec);
  for (const { id } of pending) {
    try {
      await deliverWeeklyReport(db, mailSenderFor(id), id, week);
    } catch (err) {
      console.error("could not record the weekly Report for Account", id, err);
    }
  }
}

async function deliverWeeklyReport(
  db: D1Database,
  mailSender: AccountMailSender,
  accountId: number,
  week: ReportWeek
): Promise<void> {
  const { weekKey, runSec, appStartMs, appEndMs } = week;
  const claimExpiresAt = runSec + REPORT_CLAIM_SECONDS;
  const claim = await db.prepare(
    `INSERT INTO account_report_state (account_id, week_key, claim_expires_at) VALUES (?, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET week_key = excluded.week_key, sent_at = NULL,
       claim_expires_at = excluded.claim_expires_at
     WHERE account_report_state.week_key <> excluded.week_key
        OR (account_report_state.sent_at IS NULL AND COALESCE(account_report_state.claim_expires_at, 0) <= ?)`
  ).bind(accountId, weekKey, claimExpiresAt, runSec).run();
  if (claim.meta.changes === 0) return;

  let sentAt: number | null = null;
  try {
    const report = await assignAppChangesAndReadReport(db, accountId, week);
    await mailSender.notifyPartners(`Weekly Accountability Report (${weekKey})`, formatReport(report));
    sentAt = runSec;
  } catch (err) {
    console.error("could not send the weekly Report for Account", accountId, err);
  }
  // Release failed attempts for the next run. Only update this invocation's claim.
  // Keep the previous window end when sending fails, so a late change is still caught.
  const release = db.prepare(
    `UPDATE account_report_state SET sent_at = ?, claim_expires_at = NULL,
       app_window_end_ms = COALESCE(?, app_window_end_ms)
     WHERE account_id = ? AND week_key = ? AND claim_expires_at = ?`
  ).bind(sentAt, sentAt === null ? null : appEndMs, accountId, weekKey, claimExpiresAt);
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
    ).bind(accountId, appStartMs, appEndMs, weekKey, claimExpiresAt),
    release,
  ]);
}

interface EpisodeRow extends Pick<Device, "mac_id" | "mac_name"> {
  signal: string;
  subject: string;
  started_at: number;
  last_seen_at: number;
  ended_at: number | null;
  delivery: Delivery;
  inferred_install: number | null;
}

function reportEpisode(episode: EpisodeRow, week: ReportWeek) {
  const { mac_id, mac_name, subject, started_at, ended_at, last_seen_at } = episode;
  const watched = episode.signal === WATCHED_APP_INSTALL;
  const signal = watched ? SIGNAL_LABELS[WATCHED_APP_INSTALL] : episode.signal;
  const end = ended_at ?? last_seen_at;
  const startSec = watched ? week.appStartMs / 1000 : week.rollingStartSec;
  const endSec = watched ? week.appEndMs / 1000 : week.runSec;
  // A carried install keeps its original duration outside this week's window.
  const carried = watched && started_at < startSec;
  const durationSec = carried
    ? end - started_at
    : Math.min(end, endSec) - Math.max(started_at, startSec);
  return { mac_id, mac_name, signal, subject, inferred: episode.inferred_install, durationSec: Math.max(0, durationSec) };
}

async function assignAppChangesAndReadReport(db: D1Database, accountId: number, week: ReportWeek) {
  const { weekKey, rollingStartSec, runSec, appStartMs, appEndMs } = week;
  const dashboardUrl = new URL(accountPath(accountId, "/dashboard"), DASHBOARD_URL).href;

  // Assign once before reading either half of the Report. A retry reads the same
  // assignments (including previously missed changes) plus any new arrivals.
  const [, episodeRows, appChangeCountRows, monitorRows] = await db.batch([
    db.prepare(`UPDATE app_changes SET report_week_key = ?4, missed_report = 0
      WHERE account_id = ?1 AND report_week_key IS NULL AND seen_at_ms < ?3
        AND (seen_at_ms >= ?2 OR missed_report = 1)`
    ).bind(accountId, appStartMs, appEndMs, weekKey),
    db.prepare(
      `SELECT e.mac_id, e.mac_name, e.signal, e.subject, e.started_at, e.last_seen_at, e.ended_at, e.delivery,
              change.inferred_install
       FROM episodes e LEFT JOIN app_changes AS change
         ON change.phone_id = e.mac_id AND change.change_id = e.app_change_id AND change.account_id = e.account_id
       WHERE e.account_id = ?1 AND (
         (e.app_change_id IS NULL AND e.started_at <= ?2 AND (e.ended_at IS NULL OR e.ended_at >= ?3))
         OR change.report_week_key = ?4
       )
       ORDER BY e.started_at ASC`
    ).bind(accountId, runSec, rollingStartSec, weekKey),
    db.prepare(
      `SELECT COUNT(*) AS other_app_changes FROM app_changes AS change
       WHERE change.account_id = ? AND change.report_week_key = ?
         AND NOT EXISTS (
           SELECT 1 FROM episodes AS install
           WHERE install.account_id = change.account_id AND install.mac_id = change.phone_id
             AND install.app_change_id = change.change_id
         )`
    ).bind(accountId, weekKey),
    db.prepare(`SELECT mac_id, mac_name, monitor_key, is_healthy, pending_since FROM mac_monitor_states
      WHERE account_id = ? AND monitor_key NOT IN (${PHONE_DASHBOARD_ONLY_CHECKS.map(() => "?").join(", ")})
      ORDER BY mac_name, monitor_key`).bind(accountId, ...PHONE_DASHBOARD_ONLY_CHECKS.map(({ key }) => key)),
  ]);
  const episodes = episodeRows.results as EpisodeRow[];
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
  const hasAppChanges = otherAppChanges > 0 || emailedEpisodes.some((ep) => ep.signal === WATCHED_APP_INSTALL);
  const coverageRows = await coverageBetween(db, accountId, rollingStartSec, runSec);
  const devices = await deviceSupportDetails(db, accountId);
  return {
    weekKey, dashboardUrl, coverageRows, devices, monitors, dashboardOnlyCount, hasAppChanges, otherAppChanges,
    episodes: emailedEpisodes.map((ep) => reportEpisode(ep, week)),
  };
}

function formatReport({
  weekKey, dashboardUrl, coverageRows, devices, monitors, dashboardOnlyCount, hasAppChanges, otherAppChanges, episodes,
}: Awaited<ReturnType<typeof assignAppChangesAndReadReport>>): string {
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
    episodes.length === 0
      ? ["  None (quiet week)"]
      : episodes.map((ep) => {
          if (ep.inferred) {
            return `  - [${label(ep)}] Watched App install inferred (${ep.subject}). ${INFERRED_INSTALL_EXPLANATION}`;
          }
          return `  - [${label(ep)}] ${ep.signal} (${ep.subject}): ${formatDurationMinutes(ep.durationSec)} in-week`;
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
  for (const mac of devices.filter((device) => device.kind === "mac")) {
    const recorded = new Set(monitors.filter((monitor) => monitor.mac_id === mac.mac_id).map((monitor) => monitor.monitor_key));
    if (recorded.size > 0 && !hasSeenEverAccountable(recorded)) {
      monitorLines.push(`  - [${label({ mac_id: mac.mac_id, mac_name: mac.mac_label })}] EverAccountable: not seen on this Mac`);
    }
  }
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
  return [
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
}
