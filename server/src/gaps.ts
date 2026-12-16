import { AccountMac, normalizeEmail } from "./accounts";
import { deliveryFor } from "./delivery";
import { AccountMailSender, DEFAULT_FROM_EMAIL, EMAIL_DELIVERY_LEASE_SECONDS, MailSenderForAccount, sendAlertEmail } from "./email";
import { LATEST_HEARTBEATS_CTE } from "./heartbeats";
import { clip, Interval, subtract, totalSeconds } from "./intervals";
import { addCoverage } from "./report";
import { Env, HEARTBEAT_GAP_THRESHOLD_SECONDS, OfflinePayload, PowerEvent } from "./types";

export type GapExplanation =
  | { kind: "sleep" }
  | { kind: "offline"; detail: string; offline: Interval[]; asleep: Interval[] }
  | { kind: "unexplained" };

function sleepIntervals(events: PowerEvent[]): Interval[] {
  const parsed = events
    .map((e) => ({ kind: e.kind, ts: Math.floor(Date.parse(e.timestamp) / 1000) }))
    .filter((e) => Number.isFinite(e.ts))
    .sort((a, b) => a.ts - b.ts);

  const intervals: Interval[] = [];
  let sleepStart: number | null = null;
  for (const ev of parsed) {
    if (ev.kind === "sleep" || ev.kind === "shutdown") {
      sleepStart ??= ev.ts;
    } else if (sleepStart !== null) {
      intervals.push([sleepStart, ev.ts]);
      sleepStart = null;
    }
  }
  return intervals;
}

/** When the Mac last started up during the gap, if it did. */
function lastBoot(events: PowerEvent[], gap: Interval): number | null {
  const boots = events
    .filter((e) => e.kind === "boot")
    .map((e) => Math.floor(Date.parse(e.timestamp) / 1000))
    .filter((ts) => ts >= gap[0] && ts <= gap[1]);
  return boots.length > 0 ? Math.max(...boots) : null;
}

/**
 * Offline time in a gap, counting only reports from a daemon that was already running when
 * the gap began, or that started because the Mac did. Any other start means it was stopped.
 */
async function offlineIntervals(
  db: D1Database,
  { accountId, macName }: AccountMac,
  gap: Interval,
  bootedAt: number | null
): Promise<Interval[]> {
  const { results } = await db
    .prepare(
      `SELECT started_at, ended_at FROM offline_periods
       WHERE account_id = ? AND mac_name = ? AND started_at < ? AND ended_at > ? AND (agent_started_at <= ? OR agent_started_at >= ?)`
    )
    .bind(accountId, macName, gap[1], gap[0], gap[0], bootedAt ?? gap[1])
    .all<{ started_at: number; ended_at: number }>();
  return results.map((r) => [r.started_at, r.ended_at]);
}

/** Sleep alone explains a gap first. Offline time is used only when sleep isn't enough. */
export async function explainGap(
  db: D1Database,
  mac: AccountMac,
  gap: Interval,
  powerEvents: PowerEvent[]
): Promise<GapExplanation> {
  const covers = (intervals: Interval[]) =>
    intervals.length > 0 && gap[1] - gap[0] - totalSeconds(intervals) <= HEARTBEAT_GAP_THRESHOLD_SECONDS;

  const asleep = clip(sleepIntervals(powerEvents), gap);
  if (gap[1] - gap[0] <= HEARTBEAT_GAP_THRESHOLD_SECONDS || covers(asleep)) {
    return { kind: "sleep" };
  }
  const offline = clip(await offlineIntervals(db, mac, gap, lastBoot(powerEvents, gap)), gap);
  if (!covers(clip([...asleep, ...offline], gap))) {
    return { kind: "unexplained" };
  }
  if (asleep.length === 0) {
    return { kind: "offline", detail: "The Mac was offline and Nightloch kept running", offline: [gap], asleep: [] };
  }
  const awakeOffline = subtract(offline, asleep);
  return {
    kind: "offline",
    detail: "The Mac was asleep or offline, and Nightloch kept running",
    offline: awakeOffline,
    asleep: subtract([gap], awakeOffline),
  };
}

/**
 * Records a finished Heartbeat Gap as an Episode and in Coverage. Coverage waits for
 * the end because until then the Mac may still explain the silence.
 */
export async function recordGap(
  env: Env,
  mac: AccountMac,
  gap: Interval,
  unexplainedDetail: string,
  explanation: GapExplanation = { kind: "unexplained" }
): Promise<void> {
  const explained = explanation.kind === "offline";
  await env.DB.prepare(
    `INSERT INTO episodes (account_id, mac_name, signal, subject, detail, started_at, last_seen_at, ended_at, delivery, explained)
     VALUES (?, ?, 'heartbeat_gap', 'No Heartbeats', ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      mac.accountId,
      mac.macName,
      explained ? explanation.detail : unexplainedDetail,
      gap[0],
      gap[1],
      gap[1],
      deliveryFor(env, "heartbeat_gap"),
      explained ? 1 : 0
    )
    .run();
  if (explained) {
    await addCoverage(env.DB, mac, explanation.offline, "offline_minutes");
    await addCoverage(env.DB, mac, explanation.asleep, "explained_sleep_minutes");
  } else {
    await addCoverage(env.DB, mac, [gap], "unexplained_gap_minutes");
  }
}

/** Stores the Mac's offline periods. Returns false if the report is malformed. */
export async function storeOfflinePeriods(db: D1Database, mac: AccountMac, payload: OfflinePayload, nowSec: number): Promise<boolean> {
  const seconds = (raw: unknown) => Math.floor(Date.parse(String(raw)) / 1000);
  const agentStartedAt = seconds(payload.agentStartedAt);
  if (!Array.isArray(payload.periods) || !Number.isFinite(agentStartedAt)) {
    return false;
  }
  const rows = payload.periods
    .map((p) => [seconds(p?.startedAt), Math.min(nowSec, seconds(p?.endedAt))])
    .filter(([start, end]) => end > start);
  // One statement however many periods there are: D1 limits queries per request.
  await db
    .prepare(
      `INSERT OR REPLACE INTO offline_periods (account_id, mac_name, started_at, ended_at, agent_started_at)
       SELECT ?, ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'), ? FROM json_each(?)`
    )
    .bind(mac.accountId, mac.macName, agentStartedAt, JSON.stringify(rows))
    .run();
  return true;
}

/** Open gaps on the Dashboard and deliver a bounded batch of pending email Alerts. */
export async function checkHeartbeatGaps(env: Env, mailSenderFor: MailSenderForAccount, nowSec: number): Promise<void> {
  const { DB: db } = env;
  const emailGaps = deliveryFor(env, "heartbeat_gap") === "email";
  await db.prepare(
    `WITH RECURSIVE heartbeat_accounts (id) AS (SELECT id FROM accounts), ${LATEST_HEARTBEATS_CTE}
     INSERT INTO gap_state (account_id, mac_name, alert_sent_at, gap_started_at, email_retry_at)
     SELECT latest.account_id, latest.mac_name, ?, COALESCE(notice.received_at, latest.received_at), ?
     FROM latest
     LEFT JOIN power_notices notice
       ON notice.account_id = latest.account_id AND notice.mac_name = latest.mac_name
       AND notice.received_at >= latest.received_at
     WHERE (notice.kind IS NULL OR notice.kind = 'wake')
       AND COALESCE(notice.received_at, latest.received_at) < ?
       AND NOT EXISTS (
         SELECT 1 FROM uninstall_state uninstalled
         WHERE uninstalled.account_id = latest.account_id AND uninstalled.mac_name = latest.mac_name
           AND uninstalled.uninstalled_at >= latest.received_at
       )
     ON CONFLICT(account_id, mac_name) DO UPDATE SET
       alert_sent_at = excluded.alert_sent_at, gap_started_at = excluded.gap_started_at,
       email_retry_at = excluded.email_retry_at
     WHERE gap_state.alert_sent_at IS NULL`
  ).bind(nowSec, emailGaps ? nowSec : null, nowSec - HEARTBEAT_GAP_THRESHOLD_SECONDS).run();
  if (!emailGaps) return;

  // Claim work and read the recipients in one query. A stopped run's claims expire.
  const leasedUntil = nowSec + EMAIL_DELIVERY_LEASE_SECONDS;
  const { results: pending } = await db.prepare(
    `UPDATE gap_state SET email_retry_at = ?
     WHERE rowid IN (
       SELECT rowid FROM gap_state WHERE email_retry_at <= ?
       ORDER BY email_retry_at, account_id, mac_name LIMIT 20
     )
     RETURNING account_id, mac_name, gap_started_at,
       (SELECT monitored_user_email FROM accounts WHERE id = gap_state.account_id) AS monitored_user_email,
       (SELECT json_group_array(email ORDER BY is_primary DESC, id)
        FROM partners WHERE account_id = gap_state.account_id AND active = 1) AS partner_emails`
  ).bind(leasedUntil, nowSec).all<{
    account_id: number;
    mac_name: string;
    gap_started_at: number;
    monitored_user_email: string | null;
    partner_emails: string;
  }>();

  const completed: D1PreparedStatement[] = [];
  for (const gap of pending) {
    let retryAt: number | null = null;
    const to = JSON.parse(gap.partner_emails) as string[];
    const monitored = normalizeEmail(gap.monitored_user_email ?? "");
    const minutesSilent = Math.floor((nowSec - gap.gap_started_at) / 60);
    try {
      if (to.length > 0) {
        await mailSenderFor(gap.account_id).send({
          from: env.FROM_EMAIL || DEFAULT_FROM_EMAIL,
          to,
          cc: monitored ? [monitored] : [],
          subject: `Accountability check-in needed (${gap.mac_name})`,
          text: `Nightloch has not received a Heartbeat from ${gap.mac_name} for ${minutesSilent} minutes.`,
        });
      }
    } catch (err) {
      console.error("could not send Heartbeat Gap Alert", err);
      retryAt = nowSec;
    }
    completed.push(db.prepare(
      `UPDATE gap_state SET email_retry_at = ?
       WHERE account_id = ? AND mac_name = ? AND gap_started_at = ? AND email_retry_at = ?`
    ).bind(retryAt, gap.account_id, gap.mac_name, gap.gap_started_at, leasedUntil));
  }
  if (completed.length > 0) await db.batch(completed);
}

/** Emails a Heartbeat Gap Alert unless gaps are on Dashboard-Only Delivery. */
export async function sendGapAlert(
  env: Env,
  mailSender: AccountMailSender,
  macName: string,
  text: string
): Promise<void> {
  if (deliveryFor(env, "heartbeat_gap") === "email") {
    await sendAlertEmail(mailSender, macName, text);
  }
}
