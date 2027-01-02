import { ClockTotals } from "../src/clocks";
import { DeviceKind } from "../src/macs";

/**
 * The Clock Ledger rules in TypeScript, so the server can be tested against every order of
 * events. The Swift and Kotlin ledgers pass the same contracts/clock-ledger-cases.json.
 */

/** What a Device's clocks say at one moment. `boot` changes at each startup. */
export interface Clocks {
  boot: string;
  /** Pauses in sleep. */
  awake: number;
  /** Never pauses. */
  elapsed: number;
  /** Can be changed by hand. */
  wall: number;
}
export interface Check extends Clocks {
  network: boolean;
  resting: boolean;
  /** Only read if the date has gone back since the last check. */
  power?: PowerRecord[];
}
export interface PowerRecord {
  kind: "shutdown" | "boot" | "sleep" | "wake";
  at: number;
}
/** What Nightloch can find out when it starts. */
export interface Start extends Clocks {
  power?: PowerRecord[];
  /** When someone first logged in to the Mac since it started up. Missing if nobody has. */
  loggedInAt?: number;
  /** When Android says the previous process died. */
  exitAt?: number;
  /** Only a Phone asks when it starts. */
  network?: boolean;
  /** Android started it at the first unlock after a startup. */
  startedAtUnlock?: boolean;
}
/** Replaced on every check, never changed, so an earlier one can be kept as a saved copy. */
export interface Ledger {
  readonly device: DeviceKind;
  /** `resting` if that's how the last check found it. */
  readonly last: Clocks & { resting?: boolean };
  readonly totals: Readonly<ClockTotals>;
  /** Records already written but dated later than the last check, because the date went back. */
  readonly old?: PowerRecord[];
}

const LONGEST_CHECK_BREAK_SECONDS = 60;
const ORDINARY_STARTUP_SECONDS = 120;
/** A Phone checks every 25 awake seconds. */
const LONGEST_UNSAVED_RUN_SECONDS = 30;
/** Power records can be written just before the last check, or just after startup. */
const RECORD_SLACK_SECONDS = 120;

const NOTHING: ClockTotals = { asleep: 0, offline: 0, online: 0, poweredOff: 0, powerLost: 0, resting: 0, stopped: 0 };

export const beginLedger = (device: DeviceKind, now: Clocks & { power?: PowerRecord[] }): Ledger =>
  ({ device, last: now, totals: NOTHING, old: fromBefore(now) });

/** Whole seconds, as sent to the server. */
export function wholeSeconds({ totals }: Ledger): ClockTotals {
  return {
    asleep: Math.floor(totals.asleep),
    offline: Math.floor(totals.offline),
    online: Math.floor(totals.online),
    poweredOff: Math.floor(totals.poweredOff),
    powerLost: Math.floor(totals.powerLost),
    resting: Math.floor(totals.resting),
    stopped: Math.floor(totals.stopped),
  };
}

export function tick(ledger: Ledger, check: Check): Ledger {
  const awake = check.awake - ledger.last.awake;
  const totals = { ...ledger.totals };
  add(totals, "asleep", check.elapsed - ledger.last.elapsed - awake);
  add(totals, awake > LONGEST_CHECK_BREAK_SECONDS ? "stopped"
    : check.resting ? "resting"
    : check.network ? "online" : "offline", awake);
  return { ...ledger, last: check, totals, old: wentBack(ledger.last, check) ? datedLater(check) : ledger.old };
}

/** A new process carries on from the saved ledger. */
export function restart(ledger: Ledger, start: Start): Ledger {
  const { last } = ledger;
  const totals = { ...ledger.totals };
  if (start.boot === last.boot) {
    const awake = start.awake - last.awake;
    const stopped = ledger.device === "phone" ? phoneStoppedFor(awake, last, start) : awake;
    add(totals, start.network === false ? "offline" : "online", awake - stopped);
    add(totals, "stopped", stopped);
    add(totals, "asleep", start.elapsed - last.elapsed - awake);
    return { ...ledger, last: start, totals, old: wentBack(last, start) ? datedLater(start) : ledger.old };
  }

  // Android can restart without the Phone. The boot count goes up, but the clocks carry on.
  const carriesOn = ledger.device === "phone" && clocksCarryOn(last, start);
  const ended = carriesOn ? "poweredOff"
    : ledger.device === "phone" ? addPhoneTimeOff(totals, last, start) : addMacTimeOff(totals, last, start, ledger.old);
  const awake = start.awake - (carriesOn ? last.awake : 0);
  const elapsed = start.elapsed - (carriesOn ? last.elapsed : 0);
  const late = ledger.device === "phone" ? (start.startedAtUnlock ? 0 : awake)
    : start.loggedInAt === undefined ? 0 : Math.min(awake, start.wall - start.loggedInAt);
  // A Phone's sleep before Nightloch starts is part of an ordinary startup.
  const stopped = late > ORDINARY_STARTUP_SECONDS ? late : 0;
  const asleep = ledger.device === "mac" || stopped > 0 ? elapsed - awake : 0;
  add(totals, "stopped", stopped);
  add(totals, "asleep", asleep);
  add(totals, ended, elapsed - asleep - stopped);
  return { ...ledger, last: start, totals, old: fromBefore(start) };
}

/**
 * How long Nightloch wasn't running on a Phone, out of the `awake` seconds since the last check.
 * Any doubt about when it ended counts all of them, so a stop is never made too short. Rounding
 * up keeps one just over 60 seconds from being sent as 60.
 */
function phoneStoppedFor(awake: number, last: Clocks, start: Start): number {
  const { exitAt } = start;
  const all = Math.ceil(awake);
  const dateChanged = Math.abs(startedUpAt(start) - startedUpAt(last)) > 1;
  if (dateChanged || exitAt === undefined || exitAt < last.wall || exitAt > start.wall) return all;
  // Any sleep is taken to be before the exit, which makes the stop longest.
  const sinceExit = Math.min(all, Math.ceil(start.wall - exitAt));
  return awake - sinceExit > LONGEST_UNSAVED_RUN_SECONDS ? all : sinceExit;
}

const wentBack = (last: Clocks, now: Clocks): boolean => startedUpAt(now) < startedUpAt(last) - 1;
const datedLater = (now: Clocks & { power?: PowerRecord[] }): PowerRecord[] =>
  (now.power ?? []).filter(({ at }) => at >= now.wall - RECORD_SLACK_SECONDS);
/** Those that are not from this startup. A shutdown can already be under way when Nightloch starts. */
const fromBefore = (now: Clocks & { power?: PowerRecord[] }): PowerRecord[] => {
  const startup = now.power?.indexOf(recordOfStartup(now, now.power)!) ?? -1;
  return datedLater(now).filter((record) => (record.kind === "sleep" || record.kind === "wake"
    ? record.at <= startedUpAt(now) || record.at > now.wall
    : startup < 0 || now.power!.indexOf(record) <= startup));
};
const recordOfStartup = (now: Clocks, power: PowerRecord[]): PowerRecord | undefined => {
  const distance = ({ at }: PowerRecord) => Math.abs(at - startedUpAt(now));
  return power
    .filter((record) => record.kind === "boot" && distance(record) <= RECORD_SLACK_SECONDS)
    .sort((a, b) => distance(a) - distance(b))[0];
};
const startedUpAt = ({ wall, elapsed }: Clocks): number => wall - elapsed;
const clocksCarryOn = (last: Clocks, start: Start): boolean =>
  start.awake >= last.awake && start.elapsed >= last.elapsed && startedUpAt(start) < last.wall
  && Math.abs(startedUpAt(start) - startedUpAt(last)) <= ORDINARY_STARTUP_SECONDS;

type TimeOff = "poweredOff" | "powerLost";

function add(totals: ClockTotals, key: keyof ClockTotals, seconds: number): void {
  totals[key] += Math.max(0, seconds);
}

/** The shutdown can be recorded just before the last check, but not before the startup it ended. */
const recordsSince = (last: Clocks, records: PowerRecord[]): PowerRecord[] =>
  records.filter(({ at }) => at >= last.wall - Math.min(RECORD_SLACK_SECONDS, last.elapsed)).sort((a, b) => a.at - b.at);

/** Walks the power records from the last check to this startup. Returns how the last time on ended. */
function addMacTimeOff(totals: ClockTotals, last: Ledger["last"], start: Start, old: PowerRecord[] = []): TimeOff {
  const bootedAt = startedUpAt(start);
  const power = (start.power ?? []).filter((record) => !old.some(({ kind, at }) => kind === record.kind && at === record.at));
  // The clocks already say when this startup was, so its own record is left out.
  const thisStartup = recordOfStartup(start, power);
  // A startup dated later than the login record written after it was dated by a clock since put back.
  const misdated = (record: PowerRecord, i: number) => record.kind === "boot"
    && (power.slice(i + 1).find(({ kind }) => kind === "shutdown" || kind === "boot")?.at ?? Infinity) < record.at;

  let cursor = last.wall;
  let state: "on" | "asleep" | "poweredOff" = last.resting ? "asleep" : "on";
  // Anything from after this startup is from this time on, not the last.
  const isEarlier = ({ kind, at }: PowerRecord, i: number) =>
    (kind === "sleep" || kind === "wake" ? at <= bootedAt : !thisStartup || i < power.indexOf(thisStartup));
  for (const record of recordsSince(last, power.filter((other, i) => isEarlier(other, i) && !misdated(other, i)))) {
    if (record.kind === "wake" && state !== "asleep") continue;
    const at = Math.max(cursor, record.at);
    add(totals, state !== "on" ? state : record.kind === "boot" ? "powerLost" : "stopped", at - cursor);
    if (record.kind === "sleep") state = state === "poweredOff" ? state : "asleep";
    else state = record.kind === "shutdown" ? "poweredOff" : "on";
    cursor = at;
  }
  add(totals, state === "on" ? "powerLost" : state, bootedAt - cursor);
  return state === "on" ? "powerLost" : "poweredOff";
}

/** A Phone records only the shutdowns Nightloch saw, and can't tell a flat battery from switching off. */
function addPhoneTimeOff(totals: ClockTotals, last: Clocks, start: Start): TimeOff {
  const bootedAt = startedUpAt(start);
  const shutdown = recordsSince(last, start.power ?? []).filter(({ kind }) => kind === "shutdown").at(-1)?.at;
  const diedFirst = start.exitAt !== undefined && start.exitAt >= last.wall && start.exitAt <= bootedAt;
  const offAt = Math.max(last.wall, shutdown ?? (diedFirst ? bootedAt : last.wall));
  add(totals, "stopped", offAt - last.wall);
  add(totals, "poweredOff", bootedAt - offAt);
  return "poweredOff";
}
