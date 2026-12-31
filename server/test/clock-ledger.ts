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
}
export interface PowerRecord {
  kind: "shutdown" | "boot";
  at: number;
}
/** What Nightloch can find out when it starts. */
export interface Start extends Clocks {
  power?: PowerRecord[];
  /** When someone first logged in to the Mac since it started up. Missing if nobody has. */
  loggedInAt?: number;
  /** When Android says the previous process died. */
  exitAt?: number;
  /** Android started it at the first unlock after a startup. */
  startedAtUnlock?: boolean;
}
/** Replaced on every check, never changed, so an earlier one can be kept as a saved copy. */
export interface Ledger {
  readonly device: DeviceKind;
  readonly last: Clocks;
  readonly totals: Readonly<ClockTotals>;
}

const LONGEST_CHECK_BREAK_SECONDS = 60;
const ORDINARY_STARTUP_SECONDS = 120;
/** Login records can be written just before the last check, or just after startup. */
const RECORD_SLACK_SECONDS = 120;

const NOTHING: ClockTotals = { asleep: 0, offline: 0, online: 0, poweredOff: 0, powerLost: 0, resting: 0, stopped: 0 };

export const beginLedger = (device: DeviceKind, now: Clocks): Ledger => ({ device, last: now, totals: NOTHING });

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
  return { ...ledger, last: check, totals };
}

/** A new process carries on from the saved ledger. */
export function restart(ledger: Ledger, start: Start): Ledger {
  const { last } = ledger;
  const totals = { ...ledger.totals };
  if (start.boot === last.boot) {
    const awake = start.awake - last.awake;
    add(totals, "stopped", awake);
    add(totals, "asleep", start.elapsed - last.elapsed - awake);
    return { ...ledger, last: start, totals };
  }

  // Android can restart without the Phone. The boot count goes up, but the clocks carry on.
  const carriesOn = ledger.device === "phone" && clocksCarryOn(last, start);
  const ended = carriesOn ? "poweredOff"
    : ledger.device === "phone" ? addPhoneTimeOff(totals, last, start) : addMacTimeOff(totals, last, start);
  const awake = start.awake - (carriesOn ? last.awake : 0);
  const elapsed = start.elapsed - (carriesOn ? last.elapsed : 0);
  const late = ledger.device === "phone" ? (start.startedAtUnlock ? 0 : awake)
    : start.loggedInAt === undefined ? 0 : Math.min(awake, start.wall - start.loggedInAt);
  if (late <= ORDINARY_STARTUP_SECONDS) {
    add(totals, ended, elapsed);
  } else {
    add(totals, "stopped", late);
    add(totals, "asleep", elapsed - awake);
    add(totals, ended, awake - late);
  }
  return { ...ledger, last: start, totals };
}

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

/** Walks the login records from the last check to this startup. Returns how the last time on ended. */
function addMacTimeOff(totals: ClockTotals, last: Clocks, start: Start): TimeOff {
  const bootedAt = startedUpAt(start);
  const power = start.power ?? [];
  // The clocks already say when this startup was, so its own record is left out.
  const distance = ({ at }: PowerRecord) => Math.abs(at - bootedAt);
  const thisStartup = power
    .filter((record) => record.kind === "boot" && distance(record) <= RECORD_SLACK_SECONDS)
    .sort((a, b) => distance(a) - distance(b))[0];

  let cursor = last.wall;
  let ended: TimeOff = "powerLost"; // On until a shutdown says otherwise
  for (const record of recordsSince(last, power.filter((other) => other !== thisStartup))) {
    const at = Math.max(cursor, record.at);
    if (record.kind === "boot") {
      add(totals, ended, at - cursor);
      ended = "powerLost";
    } else {
      add(totals, ended === "powerLost" ? "stopped" : "poweredOff", at - cursor);
      ended = "poweredOff";
    }
    cursor = at;
  }
  add(totals, ended, bootedAt - cursor);
  return ended;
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
