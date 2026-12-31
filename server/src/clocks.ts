import { heartbeatGapThreshold } from "./gapThreshold";
import { DeviceKind } from "./macs";

/** Every second falls in exactly one of these, so together they add up to the time that passed. */
const CLOCK_TOTALS = ["asleep", "offline", "online", "poweredOff", "powerLost", "resting", "stopped"] as const;
export type ClockTotals = Record<(typeof CLOCK_TOTALS)[number], number>;

/**
 * A Device's Clock Ledger: how it has spent its time since `ledgerId` began, in whole
 * seconds. Totals only grow, so any two readings settle everything between them, however
 * many messages were lost, late or repeated.
 */
export interface ClockReading {
  ledgerId: string;
  /** Changes each time the Device starts up. */
  bootId: string;
  /** The Device's clock that pauses during sleep, since startup. */
  awakeSeconds: number;
  /** The Device's clock that never pauses, since startup. */
  elapsedSeconds: number;
  totals: ClockTotals;
}

/** The newest reading accepted from a Device, kept to compare the next one with. */
export interface StoredClockReading extends ClockReading {
  receivedAt: number;
  signedAt: number;
}

export type ClockCause = "sleep" | "offline" | "unreachable" | "stopped" | "powerLost" | "unaccounted";
export type ClockVerdict =
  /** Sent before the reading already stored, or a repeat of it. */
  | { kind: "stale" }
  | { kind: "judged"; cause: ClockCause; spent: ClockTotals; unaccounted: number };

/** Nightloch checks the Mac every 5 seconds. A stop longer than this is always reported. */
export const LONGEST_UNREPORTED_STOP_SECONDS = 60;
/** The two ends of a silence are each signed within 5 minutes of the server's clock. */
const CLOCK_DISAGREEMENT_SECONDS = 600;

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 64;

export function parseClockReading(raw: unknown): ClockReading | null {
  const reading = raw as ClockReading | null | undefined;
  if (!reading || !isId(reading.ledgerId) || !isId(reading.bootId)
    || !isCount(reading.awakeSeconds) || !isCount(reading.elapsedSeconds)
    || !reading.totals || !CLOCK_TOTALS.every((key) => isCount(reading.totals[key]))) {
    return null;
  }
  const { ledgerId, bootId, awakeSeconds, elapsedSeconds } = reading;
  const totals = Object.fromEntries(CLOCK_TOTALS.map((key) => [key, reading.totals[key]])) as ClockTotals;
  return { ledgerId, bootId, awakeSeconds, elapsedSeconds, totals };
}

const sum = (totals: ClockTotals): number => CLOCK_TOTALS.reduce((all, key) => all + totals[key], 0);

/** What the Device was doing between two readings, and what that says about a silence between them. */
export function judgeClocks(kind: DeviceKind, previous: StoredClockReading, current: StoredClockReading): ClockVerdict {
  const sameLedger = current.ledgerId === previous.ledgerId;
  const added = sum(current.totals) - (sameLedger ? sum(previous.totals) : 0);
  const wentBack = sameLedger && added < 0;
  // Order comes from the clocks nobody can set where it can: the date can go back between two messages.
  const newer = current.bootId === previous.bootId ? current.elapsedSeconds > previous.elapsedSeconds
    : sameLedger ? added > 0 : current.signedAt > previous.signedAt;
  if (!newer) return { kind: "stale" };

  // A new ledger accounts for all its time since it began. One that went back accounts for nothing.
  // After a power loss the last few saves can be missing, so one total can shrink while the ledger grows.
  const base = (key: keyof ClockTotals) => (wentBack ? current.totals[key] : sameLedger ? previous.totals[key] : 0);
  const spent = Object.fromEntries(
    CLOCK_TOTALS.map((key) => [key, Math.max(0, current.totals[key] - base(key))])
  ) as ClockTotals;

  // A message can be slow to arrive, and a Device's clock can be changed. Time is
  // missing only if both the server's clock and the Device's say so.
  const passed = Math.min(current.receivedAt - previous.receivedAt, current.signedAt - previous.signedAt);
  const unaccounted = Math.max(0, passed - Math.max(0, added));
  const unbroken = sameLedger && !wentBack;

  const judged = (cause: ClockCause): ClockVerdict => ({ kind: "judged", cause, spent, unaccounted });
  if (spent.stopped > LONGEST_UNREPORTED_STOP_SECONDS) return judged("stopped");
  // The ledger is the only proof that Nightloch ran, so losing it is always reported.
  if (!unbroken || unaccounted > CLOCK_DISAGREEMENT_SECONDS) return judged("unaccounted");
  if (spent.powerLost > LONGEST_UNREPORTED_STOP_SECONDS) return judged("powerLost");

  const allowance = heartbeatGapThreshold(kind);
  const awake = spent.online + spent.offline + spent.stopped + spent.powerLost;
  if (awake <= allowance) return judged("sleep");
  return judged(awake - spent.offline <= allowance ? "offline" : "unreachable");
}
