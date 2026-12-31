import { deliveryFor } from "./delivery";
import { AccountMailSender, EMAIL_DELIVERY_LEASE_SECONDS, MailSenderForAccount, partnerAudienceColumns, sendAlertEmail } from "./email";
import { heartbeatGapThreshold } from "./gapThreshold";
import { LATEST_HEARTBEATS_CTE } from "./heartbeats";
import { clip, intersections, Interval, subtract, totalSeconds } from "./intervals";
import { DEVICE_KIND_LABEL, Device, DeviceKind } from "./macs";
import { PhoneGapEvidence } from "./phoneGaps";
import { CoverageBucket, prepareCoverage } from "./report";
import { Env, OfflinePayload, PowerEvent, WriteGuard } from "./types";

export { heartbeatGapThreshold };

export type GapExplanation =
  | { kind: "sleep" }
  | { kind: "offline"; detail: string; offline: Interval[]; asleep: Interval[] }
  | { kind: "unexplained"; detail?: string };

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
  macId: string,
  gap: Interval,
  bootedAt: number | null
): Promise<Interval[]> {
  const { results } = await db
    .prepare(
      `SELECT started_at, ended_at FROM mac_offline_periods
       WHERE mac_id = ? AND started_at < ? AND ended_at > ? AND (agent_started_at <= ? OR agent_started_at >= ?)`
    )
    .bind(macId, gap[1], gap[0], gap[0], bootedAt ?? gap[1])
    .all<{ started_at: number; ended_at: number }>();
  return results.map((r) => [r.started_at, r.ended_at]);
}

function coversGap(gap: Interval, intervals: Interval[], kind: DeviceKind): boolean {
  return gap[1] - gap[0] - totalSeconds(intervals) <= heartbeatGapThreshold(kind);
}

export function offlineDetail(kind: DeviceKind, away: "asleep" | "switched off" | null): string {
  const device = DEVICE_KIND_LABEL[kind];
  return away === null
    ? `The ${device} was offline and Nightloch kept running`
    : `The ${device} was ${away} or offline, and Nightloch kept running`;
}

function explainOffline(gap: Interval, kind: DeviceKind, asleep: Interval[], offline: Interval[]): GapExplanation {
  if (!coversGap(gap, clip([...asleep, ...offline], gap), kind)) {
    return { kind: "unexplained" };
  }
  if (asleep.length === 0) {
    return { kind: "offline", detail: offlineDetail(kind, null), offline: [gap], asleep: [] };
  }
  const awakeOffline = subtract(offline, asleep);
  return {
    kind: "offline",
    detail: offlineDetail(kind, kind === "phone" ? "switched off" : "asleep"),
    offline: awakeOffline,
    asleep: subtract([gap], awakeOffline),
  };
}

/** Sleep alone explains a Mac gap first. Offline time is used only when sleep isn't enough. */
export async function explainGap(
  db: D1Database,
  mac: Device,
  gap: Interval,
  powerEvents: PowerEvent[]
): Promise<GapExplanation> {
  const asleep = clip(sleepIntervals(powerEvents), gap);
  if (coversGap(gap, asleep, mac.kind)) return { kind: "sleep" };
  const offline = clip(await offlineIntervals(db, mac.mac_id, gap, lastBoot(powerEvents, gap)), gap);
  return explainOffline(gap, mac.kind, asleep, offline);
}

export function explainPhoneGap(
  gap: Interval,
  evidence: PhoneGapEvidence,
  previousSignedAt: number,
  resumedSignedAt: number
): GapExplanation {
  // The signature can lag the server by the allowed clock skew. A stop inside this
  // silence still counts when that lag places its timestamp after the signature.
  const clockOffset = gap[0] - previousSignedAt;
  const stops = evidence.stops.filter(({ at }) => {
    const serverAt = at + clockOffset;
    return (at >= previousSignedAt && at <= resumedSignedAt)
      || (serverAt >= gap[0] && serverAt <= gap[1]);
  });
  if (stops.some(({ reason }) => reason === "user")) {
    return { kind: "unexplained", detail: "Nightloch was stopped by the Monitored User" };
  }
  if (stops.length > 0) {
    return { kind: "unexplained", detail: "Android stopped Nightloch" };
  }

  // Match the prior receipt to its Phone timestamp. Recovery delivery time can vary.
  const toServerTime = ([start, end]: Interval): Interval => [
    start + clockOffset, Math.min(end, resumedSignedAt + 1) + clockOffset,
  ];
  const poweredOff = clip(evidence.poweredOff.map(toServerTime), gap);
  if (coversGap(gap, poweredOff, "phone")) return { kind: "sleep" };
  const awake = subtract([gap], poweredOff);
  const running = evidence.running.map(toServerTime);
  const runs = awake.map((span) => intersections(running, span));
  const firstRun = runs[0]?.[0];
  // Within each awake stretch, a break in running means Nightloch restarted.
  // The first Heartbeat also establishes that it was running at the start.
  if (runs.some((stretches) => stretches.length > 1)
    || (awake[0]?.[0] === gap[0] && firstRun && Math.floor(firstRun[0]) > gap[0])) {
    return { kind: "unexplained" };
  }
  const offline = evidence.offline.map(toServerTime);
  const runningOffline = runs.flat().flatMap((run) => clip(offline, run));
  return explainOffline(gap, "phone", poweredOff, runningOffline);
}

/** Which open Gap row the Episode may consume. Departure completion closes that row in the same transaction as revocation. */
export type OpenGapGuard = "alerted" | "started";

function activeGapCondition(guard: OpenGapGuard): string {
  const ready = guard === "alerted" ? "alert_sent_at IS NOT NULL" : "gap_started_at IS NOT NULL";
  return `departure_ended_at IS NULL AND ${ready}`;
}

/** What a finished silence adds to the history. */
export interface GapRecord {
  /** Null if there's nothing to list, as for sleep. */
  entry: { detail: string; explained: boolean } | null;
  coverage: [CoverageBucket, Interval[]][];
}

export function explanationRecord(explanation: GapExplanation, unexplainedDetail: string, coverageGap: Interval): GapRecord {
  switch (explanation.kind) {
    case "sleep":
      return { entry: null, coverage: [["explained_sleep_minutes", [coverageGap]]] };
    case "offline":
      return {
        entry: { detail: explanation.detail, explained: true },
        coverage: [
          ["offline_minutes", intersections(explanation.offline, coverageGap)],
          ["explained_sleep_minutes", intersections(explanation.asleep, coverageGap)],
        ],
      };
    case "unexplained":
      return {
        entry: { detail: explanation.detail ?? unexplainedDetail, explained: false },
        coverage: [["unexplained_gap_minutes", [coverageGap]]],
      };
  }
}

/** Any Episode comes first, and returns when an Alert that the gap opened is still due. */
export function prepareSilenceRecord(
  env: Env, mac: Device, gap: Interval, { entry, coverage }: GapRecord, guard?: WriteGuard
): D1PreparedStatement[] {
  const minutes = coverage.flatMap(([bucket, intervals]) => prepareCoverage(env.DB, mac, intervals, bucket, guard));
  if (!entry) return minutes;
  const retryAt = guard ? "(SELECT email_retry_at FROM mac_gap_state WHERE mac_id = ?1)" : "NULL";
  const episode = env.DB.prepare(
    `INSERT INTO episodes (mac_id, account_id, mac_name, signal, subject, detail, started_at, last_seen_at, ended_at, delivery, explained, gap_alert_retry_at)
     SELECT ?1, ?2, ?3, 'heartbeat_gap', 'No Heartbeats', ?4, ?5, ?6, ?7, ?8, ?9, ${retryAt}
     WHERE EXISTS (SELECT 1 FROM macs WHERE id = ?1)${guard?.sql ?? ""}
     RETURNING gap_alert_retry_at`
  ).bind(
    mac.mac_id,
    mac.account_id,
    mac.mac_name,
    entry.detail,
    gap[0],
    gap[1],
    gap[1],
    deliveryFor(env, "heartbeat_gap"),
    entry.explained ? 1 : 0,
    ...(guard?.values ?? [])
  );
  return [episode, ...minutes];
}

/**
 * Records a finished Heartbeat Gap as an Episode and in Coverage. Coverage waits for
 * the end because until then the Mac may still explain the silence.
 * When `guard` is set, the write is a no-op once Departure has closed that Gap.
 */
export function prepareGapRecord(
  env: Env,
  mac: Device,
  gap: Interval,
  unexplainedDetail: string,
  explanation: GapExplanation = { kind: "unexplained" },
  guard?: OpenGapGuard,
  coverageGap: Interval = gap
): D1PreparedStatement[] {
  const record = explanationRecord(explanation, unexplainedDetail, coverageGap);
  return prepareSilenceRecord(env, mac, gap, record, guard && {
    sql: ` AND EXISTS (SELECT 1 FROM mac_gap_state WHERE mac_id = ? AND ${activeGapCondition(guard)})`,
    values: [mac.mac_id],
  });
}

/**
 * Save the Episode and drop the open Gap in one transaction. Doing those as separate
 * statements lets Departure completion revoke the Mac after the Gap is gone and before
 * the Episode insert, which then matches no Mac, so the silence is recorded by neither.
 */
export async function recordClosedGap(
  env: Env,
  mac: Device,
  gap: Interval,
  detail: string,
  explanation: GapExplanation | undefined,
  guard: OpenGapGuard,
  coverageGap: Interval = gap
): Promise<"closed" | "alert-pending" | null> {
  const results = await env.DB.batch<{ gap_alert_retry_at: number | null }>([
    ...prepareGapRecord(env, mac, gap, detail, explanation, guard, coverageGap),
    env.DB.prepare(
      `DELETE FROM mac_gap_state WHERE mac_id = ? AND ${activeGapCondition(guard)}`
    ).bind(mac.mac_id),
  ]);
  if (explanation?.kind === "sleep") return results.at(-1)?.meta.changes ? "closed" : null;
  const [episode] = results;
  if (episode.results.length === 0) return null;
  return episode.results[0].gap_alert_retry_at === null ? "closed" : "alert-pending";
}

export async function recordGap(
  env: Env, mac: Device, gap: Interval, detail: string, explanation?: GapExplanation
): Promise<void> {
  await env.DB.batch(prepareGapRecord(env, mac, gap, detail, explanation));
}

export async function uninstalledSince(db: D1Database, macId: string, sinceSec: number): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 FROM mac_uninstall_state WHERE mac_id = ? AND uninstalled_at >= ?")
    .bind(macId, sinceSec)
    .first();
  return row !== null;
}

/** Stores the Mac's offline periods. Returns false if the report is malformed. */
export async function storeOfflinePeriods(db: D1Database, mac: Device, payload: OfflinePayload, nowSec: number): Promise<boolean> {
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
      `INSERT OR REPLACE INTO mac_offline_periods (mac_id, account_id, mac_name, started_at, ended_at, agent_started_at)
       SELECT ?, ?, ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'), ? FROM json_each(?)`
    )
    .bind(mac.mac_id, mac.account_id, mac.mac_name, agentStartedAt, JSON.stringify(rows))
    .run();
  return true;
}

/** Open gaps on the Dashboard and queue any email Alerts. */
export function prepareOpenHeartbeatGaps(env: Env, nowSec: number, macId?: string): D1PreparedStatement {
  const { DB: db } = env;
  const emailGaps = deliveryFor(env, "heartbeat_gap") === "email";
  const scope = macId === undefined ? "" : "AND latest.mac_id = ?";
  return db.prepare(
    `${LATEST_HEARTBEATS_CTE}, gap_candidates AS (
       SELECT mac_id, account_id, mac_name, received_at, kind FROM latest
       UNION ALL
       SELECT id, account_id, COALESCE(name, 'Unnamed Phone'), first_device_admin_notice_at, kind
       FROM macs WHERE first_device_admin_notice_at IS NOT NULL AND last_heartbeat_at IS NULL
     )
     INSERT INTO mac_gap_state (mac_id, account_id, mac_name, alert_sent_at, gap_started_at, email_retry_at, device_kind)
     SELECT latest.mac_id, latest.account_id, latest.mac_name, ?, COALESCE(notice.received_at, latest.received_at), ?, latest.kind
     FROM gap_candidates latest
     LEFT JOIN mac_power_notices notice
       ON notice.mac_id = latest.mac_id
       AND notice.received_at >= latest.received_at
     WHERE (notice.kind IS NULL OR notice.kind = 'wake')
       AND COALESCE(notice.received_at, latest.received_at) < CASE latest.kind WHEN 'phone' THEN ? ELSE ? END
       ${scope}
       AND NOT EXISTS (
         SELECT 1 FROM mac_uninstall_state uninstalled
         WHERE uninstalled.mac_id = latest.mac_id
           AND uninstalled.uninstalled_at >= latest.received_at
       )
     ON CONFLICT(mac_id) DO UPDATE SET
       mac_name = excluded.mac_name, alert_sent_at = excluded.alert_sent_at, gap_started_at = excluded.gap_started_at,
       email_retry_at = excluded.email_retry_at, device_kind = excluded.device_kind
     WHERE mac_gap_state.alert_sent_at IS NULL AND mac_gap_state.departure_ended_at IS NULL`
  ).bind(
    nowSec, emailGaps ? nowSec : null,
    nowSec - heartbeatGapThreshold("phone"), nowSec - heartbeatGapThreshold("mac"),
    ...(macId === undefined ? [] : [macId])
  );
}

export async function deliverHeartbeatGapAlerts(
  env: Env, mailSenderFor: MailSenderForAccount, nowSec: number, scope: "current" | "departed"
): Promise<void> {
  if (deliveryFor(env, "heartbeat_gap") !== "email") return;
  const { DB: db } = env;

  // Claim work and read the recipients in one query. A stopped run's claims expire.
  const leasedUntil = nowSec + EMAIL_DELIVERY_LEASE_SECONDS;
  const current = scope === "current";
  const { results: pending } = await db.prepare(
    `UPDATE mac_gap_state SET email_retry_at = ?
     WHERE rowid IN (
       SELECT rowid FROM mac_gap_state WHERE email_retry_at <= ? AND departure_ended_at IS ${current ? "NULL" : "NOT NULL"}
       ORDER BY email_retry_at, mac_id LIMIT ${current ? 20 : 1}
     )
     RETURNING mac_id, account_id, mac_name, gap_started_at, departure_ended_at, device_kind,
       ${partnerAudienceColumns("mac_gap_state.account_id")}`
  ).bind(leasedUntil, nowSec).all<{
    mac_id: string;
    account_id: number;
    mac_name: string;
    device_kind: DeviceKind;
    gap_started_at: number;
    departure_ended_at: number | null;
    monitored_user_email: string | null;
    partner_emails: string;
  }>();

  const completed: D1PreparedStatement[] = [];
  for (const gap of pending) {
    let retryAt: number | null = null;
    const minutesSilent = Math.floor(((gap.departure_ended_at ?? nowSec) - gap.gap_started_at) / 60);
    try {
      const text = gap.departure_ended_at === null
        ? `Nightloch has not received a Heartbeat from ${gap.mac_name} for ${minutesSilent} minutes.`
        : `Nightloch has not received a Heartbeat from ${gap.mac_name}. The Heartbeat Gap lasted ${minutesSilent} minutes before the ${DEVICE_KIND_LABEL[gap.device_kind]} completed its Departure.`;
      await mailSenderFor(gap.account_id).notifyPartners(`Accountability check-in needed (${gap.mac_name})`, text, { audience: gap });
    } catch (err) {
      console.error("could not send Heartbeat Gap Alert", err);
      retryAt = nowSec;
    }
    completed.push(db.prepare(
      `UPDATE mac_gap_state SET email_retry_at = ?
       WHERE mac_id = ? AND gap_started_at = ? AND email_retry_at = ?`
    ).bind(retryAt, gap.mac_id, gap.gap_started_at, leasedUntil));
  }
  if (completed.length > 0) await db.batch(completed);
}

/** A Gap that closes before its opening Alert is sent still needs an accurate Alert. */
export async function deliverClosedGapAlert(env: Env, mailSenderFor: MailSenderForAccount, nowSec: number): Promise<void> {
  const leasedUntil = nowSec + EMAIL_DELIVERY_LEASE_SECONDS;
  const gap = await env.DB.prepare(
    `UPDATE episodes SET gap_alert_retry_at = ?1
     WHERE id = (SELECT id FROM episodes WHERE gap_alert_retry_at <= ?2 ORDER BY gap_alert_retry_at, id LIMIT 1)
     RETURNING id, account_id, mac_name, started_at, ended_at, detail,
       ${partnerAudienceColumns("episodes.account_id")}`
  ).bind(leasedUntil, nowSec).first<{
    id: number;
    account_id: number;
    mac_name: string;
    started_at: number;
    ended_at: number;
    detail: string;
    monitored_user_email: string | null;
    partner_emails: string;
  }>();
  if (!gap) return;

  const duration = Math.floor((gap.ended_at - gap.started_at) / 60);
  try {
    await mailSenderFor(gap.account_id).notifyPartners(
      `Accountability check-in needed (${gap.mac_name})`,
      `Nightloch did not receive a Heartbeat from ${gap.mac_name} for ${duration} minutes. This Heartbeat Gap has ended. ${gap.detail}.`,
      { audience: gap, idempotencyScope: `closed-gap/${gap.id}` },
    );
  } catch (error) {
    console.error("could not send closed Heartbeat Gap Alert", error);
    return;
  }
  await env.DB.prepare("UPDATE episodes SET gap_alert_retry_at = NULL WHERE id = ? AND gap_alert_retry_at = ?")
    .bind(gap.id, leasedUntil).run();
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
