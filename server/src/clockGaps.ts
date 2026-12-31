import { ClockVerdict, judgeClocks, StoredClockReading } from "./clocks";
import { explainsServerUnreachable } from "./delivery";
import { explainPhoneGap, explanationRecord, GapRecord, offlineDetail, prepareSilenceRecord, uninstalledSince } from "./gaps";
import { heartbeatGapThreshold } from "./gapThreshold";
import { Interval } from "./intervals";
import { DEVICE_KIND_LABEL, Device, DeviceKind } from "./macs";
import { PhoneGapEvidence } from "./phoneGaps";
import { CoverageBucket, phoneHeartbeatSlot } from "./report";
import { Env, WriteGuard } from "./types";

type Judged = Extract<ClockVerdict, { kind: "judged" }>;

const SERVER_UNREACHABLE = "was online but couldn't reach Nightloch's server, and Nightloch kept running";
export const saysServerUnreachable = (detail: string | null): boolean => detail?.endsWith(SERVER_UNREACHABLE) ?? false;

function inWords(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60));
  const count = (n: number, unit: string) => (n === 0 ? [] : [`${n} ${unit}${n === 1 ? "" : "s"}`]);
  return [...count(Math.floor(minutes / 60), "hour"), ...count(minutes % 60, "minute")].join(" ");
}

const sleepSeconds = ({ spent }: Judged): number => spent.asleep + spent.resting + spent.poweredOff;

function detailOf(kind: DeviceKind, verdict: Judged, sameLedger: boolean): string {
  const device = DEVICE_KIND_LABEL[kind];
  switch (verdict.cause) {
    case "stopped":
      return `Nightloch wasn't running for about ${inWords(verdict.spent.stopped)}`;
    case "powerLost":
      return `The ${device} lost power or crashed, and Nightloch started again with it`;
    case "unaccounted":
      return sameLedger && verdict.unaccounted > 0
        ? `Nightloch's record leaves about ${inWords(verdict.unaccounted)} unaccounted for`
        : "Nightloch lost its record of when it was running";
    case "unreachable":
      return `The ${device} ${SERVER_UNREACHABLE}`;
    default:
      if (sleepSeconds(verdict) === 0) return offlineDetail(kind, null);
      return offlineDetail(kind, kind === "phone" && verdict.spent.poweredOff > 0 ? "switched off" : "asleep");
  }
}

/** Splits a silence into whole minutes, in order, so the parts never add up to more than it lasted. */
function divide(silence: Interval, parts: [CoverageBucket, number][]): GapRecord["coverage"] {
  let cursor = Math.floor(silence[0] / 60) * 60;
  let left = Math.max(0, Math.floor((silence[1] - silence[0]) / 60));
  return parts.map(([bucket, seconds]) => {
    const minutes = Math.min(left, Math.round(seconds / 60));
    const start = cursor;
    cursor += minutes * 60;
    left -= minutes;
    return [bucket, [[start, cursor]]];
  });
}

/** What the silence between two check-ins adds to the history. */
function recordOf(
  env: Env, kind: DeviceKind, previous: StoredClockReading, current: StoredClockReading, verdict: Judged,
  phoneHistory: PhoneGapEvidence | null
): GapRecord {
  const gap: Interval = [previous.receivedAt, current.receivedAt];
  // Coverage already counts the slots a Phone's Heartbeats fall in.
  const silence: Interval = kind === "phone" ? [phoneHeartbeatSlot(gap[0])[1], phoneHeartbeatSlot(gap[1])[0]] : gap;
  const { cause, spent, unaccounted } = verdict;
  const entry = (explained: boolean) => ({ detail: detailOf(kind, verdict, previous.ledgerId === current.ledgerId), explained });

  if (gap[1] - gap[0] <= heartbeatGapThreshold(kind)) {
    if (cause !== "stopped" && cause !== "powerLost" && cause !== "unaccounted") return { entry: null, coverage: [] };
    // Heartbeats already count the rest of a short silence.
    const seconds = spent.stopped + spent.powerLost + unaccounted;
    return { entry: entry(false), coverage: divide(silence, [["unexplained_gap_minutes", seconds]]) };
  }
  if (phoneHistory) {
    const explanation = explainPhoneGap(gap, phoneHistory, previous.signedAt, current.signedAt);
    return explanationRecord(explanation, "Heartbeats stopped", silence);
  }
  const explained = cause === "offline" || (cause === "unreachable" && explainsServerUnreachable(env));
  // An explained silence has no unexplained time: what's left is within the allowance, or explained too.
  const rest = cause === "sleep" ? "explained_sleep_minutes" : explained ? "offline_minutes" : "unexplained_gap_minutes";
  return {
    entry: cause === "sleep" ? null : entry(explained),
    coverage: divide(silence, [
      ["explained_sleep_minutes", sleepSeconds(verdict)], ["offline_minutes", spent.offline], [rest, Infinity],
    ]),
  };
}

/** Remembers the reading of a check-in that isn't a Heartbeat. */
export function prepareClockReading(
  db: D1Database, macId: string, reading: StoredClockReading | null, guard?: WriteGuard
): D1PreparedStatement {
  return db
    .prepare(`UPDATE macs SET last_clock_reading = ?1 WHERE id = ?2 AND last_clock_reading IS NOT ?1${guard?.sql ?? ""}`)
    .bind(reading && JSON.stringify(reading), macId, ...(guard?.values ?? []));
}

export type ClockSettlement =
  /** The server already has this check-in or a later one. Nothing was written. */
  | { kind: "stale" }
  /** `alert` is the email to send, if gaps are emailed. */
  | { kind: "settled"; covered: boolean; alert: string | null };

/**
 * Records a check-in and settles the silence before it from the Device's Clock Ledger.
 * Returns null, having written nothing, if the last check-in had no reading to compare with.
 *
 * `prepareCheckIn` must save the new reading in its last statement. Every write needs the
 * old reading to still be there, so when two requests race, one settles the silence and
 * the other is judged again from where that left off.
 */
export async function settleFromClocks(
  env: Env,
  mac: Device,
  current: StoredClockReading,
  prepareCheckIn: (guard: WriteGuard) => D1PreparedStatement[],
  phoneHistory: PhoneGapEvidence | null = null
): Promise<ClockSettlement | null> {
  for (;;) {
    const stored = await env.DB.prepare("SELECT last_clock_reading FROM macs WHERE id = ?")
      .bind(mac.mac_id)
      .first<string>("last_clock_reading");
    if (!stored) return null;
    const previous = JSON.parse(stored) as StoredClockReading;
    const verdict = judgeClocks(mac.kind, previous, current);
    if (verdict.kind === "stale") return verdict;

    let record = recordOf(env, mac.kind, previous, current, verdict, phoneHistory);
    if ((record.entry || record.coverage.length > 0) && (await uninstalledSince(env.DB, mac.mac_id, previous.receivedAt))) {
      record = { entry: null, coverage: [] };
    }
    const guard = {
      sql: " AND EXISTS (SELECT 1 FROM macs WHERE id = ? AND last_clock_reading = ?)",
      values: [mac.mac_id, stored],
    };
    const gap: Interval = [previous.receivedAt, current.receivedAt];
    const history = prepareSilenceRecord(env, mac, gap, record, guard);
    const results = await env.DB.batch<{ gap_alert_retry_at: number | null }>([
      ...history,
      env.DB.prepare(`DELETE FROM mac_gap_state WHERE mac_id = ? AND departure_ended_at IS NULL${guard.sql}`)
        .bind(mac.mac_id, ...guard.values),
      ...prepareCheckIn(guard),
    ]);
    if (results[results.length - 1].meta.changes === 0) continue;

    const { entry } = record;
    if (!entry) return { kind: "settled", covered: true, alert: null };
    const wasOpen = results[history.length].meta.changes > 0;
    // The minute job still owes Partners the opening Alert, and will send one that covers both.
    const alertPending = results[0].results[0].gap_alert_retry_at !== null;
    const opening = gap[1] - gap[0] > heartbeatGapThreshold(mac.kind)
      ? `Heartbeats resumed on ${mac.mac_name} after ${inWords(gap[1] - gap[0])}.`
      : `Nightloch is reporting again from ${mac.mac_name}.`;
    return {
      kind: "settled",
      covered: entry.explained,
      alert: !alertPending && (wasOpen || !entry.explained) ? `${opening} ${entry.detail}.` : null,
    };
  }
}
