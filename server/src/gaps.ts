import { FIRST_ACCOUNT_ID } from "./accounts";
import { deliveryFor } from "./delivery";
import { AccountMailSender, sendAlertEmail } from "./email";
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
  macName: string,
  gap: Interval,
  bootedAt: number | null
): Promise<Interval[]> {
  const { results } = await db
    .prepare(
      `SELECT started_at, ended_at FROM offline_periods
       WHERE account_id = ? AND mac_name = ? AND started_at < ? AND ended_at > ? AND (agent_started_at <= ? OR agent_started_at >= ?)`
    )
    .bind(FIRST_ACCOUNT_ID, macName, gap[1], gap[0], gap[0], bootedAt ?? gap[1])
    .all<{ started_at: number; ended_at: number }>();
  return results.map((r) => [r.started_at, r.ended_at]);
}

/** Sleep alone explains a gap first. Offline time is used only when sleep isn't enough. */
export async function explainGap(
  db: D1Database,
  macName: string,
  gap: Interval,
  powerEvents: PowerEvent[]
): Promise<GapExplanation> {
  const covers = (intervals: Interval[]) =>
    intervals.length > 0 && gap[1] - gap[0] - totalSeconds(intervals) <= HEARTBEAT_GAP_THRESHOLD_SECONDS;

  const asleep = clip(sleepIntervals(powerEvents), gap);
  if (gap[1] - gap[0] <= HEARTBEAT_GAP_THRESHOLD_SECONDS || covers(asleep)) {
    return { kind: "sleep" };
  }
  const offline = clip(await offlineIntervals(db, macName, gap, lastBoot(powerEvents, gap)), gap);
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
  macName: string,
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
      FIRST_ACCOUNT_ID,
      macName,
      explained ? explanation.detail : unexplainedDetail,
      gap[0],
      gap[1],
      gap[1],
      deliveryFor(env, "heartbeat_gap"),
      explained ? 1 : 0
    )
    .run();
  if (explained) {
    await addCoverage(env.DB, macName, explanation.offline, "offline_minutes");
    await addCoverage(env.DB, macName, explanation.asleep, "explained_sleep_minutes");
  } else {
    await addCoverage(env.DB, macName, [gap], "unexplained_gap_minutes");
  }
}

/** Stores the Mac's offline periods. Returns false if the report is malformed. */
export async function storeOfflinePeriods(db: D1Database, payload: OfflinePayload, nowSec: number): Promise<boolean> {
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
    .bind(FIRST_ACCOUNT_ID, payload.macName, agentStartedAt, JSON.stringify(rows))
    .run();
  return true;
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
