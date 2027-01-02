import { describe, expect, it } from "vitest";
import cases from "../../contracts/clock-ledger-cases.json";
import { ClockReading, ClockVerdict, judgeClocks } from "../src/clocks";
import { DeviceKind } from "../src/macs";
import { beginLedger, Check, Clocks, Ledger, PowerRecord, restart, Start, tick, wholeSeconds } from "./clock-ledger";

/**
 * Tries every order of what can happen to a Device, with every fate of each message it sends,
 * and compares what the server says with what really happened. The simulated Device knows
 * nothing of the ledger's rules: it moves true time on and reads its clocks from that.
 */
const EVENTS_IN_A_ROW = 3;

interface LedgerCase {
  name: string;
  device?: DeviceKind;
  start: Clocks;
  steps: { tick?: Check; restart?: Start }[];
  totals: Record<string, number>;
}

describe("the Clock Ledger model used here", () => {
  for (const { name, device, start, steps, totals } of cases as LedgerCase[]) {
    it.each(device ? [device] : (["mac", "phone"] as const))(`${name} (%s)`, (kind) => {
      const ledger = steps.reduce(
        (now, step) => (step.tick ? tick(now, step.tick) : restart(now, step.restart!)), beginLedger(kind, start),
      );
      expect(wholeSeconds(ledger)).toEqual(totals);
    });
  }
});

/** What really happened, in seconds. */
interface Truth {
  online: number;
  offline: number;
  /**
   * From losing power while fully awake until started up. Losing it asleep or half awake takes
   * nothing from the time anyone could use the Mac. A Phone's flat battery counts as switched off.
   */
  powerLost: number;
  /** Awake with Nightloch not running or suspended, apart from an ordinary startup. */
  unwatched: number;
  /** How many times the saved ledger was deleted. */
  ledgersLost: number;
}

interface Message {
  id: number;
  sentAt: number;
  signedAt: number;
  clocks: ClockReading;
  truth: Truth;
  /** What the server said about it, by when it came and what was stored before it. */
  verdicts: Map<string, ClockVerdict>;
}

const CHECK_SECONDS = 45; // The real 5 s gives the same totals, only slower.
const SINCE_LAST_CHECK_SECONDS = 3.375;
const PHONE_CHECK_SECONDS = 25;
const ORDINARY_STARTUP_SECONDS = 120;

class SimulatedDevice {
  private now = 1_700_000_000.25;
  private dateOff = 0;
  private startups = 1;
  private awake = 50_000;
  private elapsed = 90_000;
  private power: "on" | "asleep" | "off" = "on";
  private nightloch: "running" | "suspended" | "stopped" = "running";
  private network = true;
  private halfAwake = false;
  private lostPower = false;
  /** Awake seconds Nightloch could have been running since startup, until it first is. */
  private late: number | null = null;
  private loggedInAt?: number;
  private records: PowerRecord[] = [];
  private exitAt?: number;
  private ledgers = 1;
  private ledger: Ledger;
  private saved: Ledger | null;
  private saves: { at: number; ledger: Ledger }[] = [];
  private messages = 0;
  private truth: Truth = { online: 0, offline: 0, powerLost: 0, unwatched: 0, ledgersLost: 0 };

  constructor(readonly kind: DeviceKind, private readonly sinceLastCheck = SINCE_LAST_CHECK_SECONDS) {
    this.ledger = this.saved = beginLedger(kind, this.clocks());
    this.save();
  }

  copy(): SimulatedDevice {
    const copy: SimulatedDevice = Object.assign(Object.create(SimulatedDevice.prototype), this);
    copy.truth = { ...this.truth };
    return copy;
  }

  wait(seconds: number): this {
    if (this.power !== "on" || this.nightloch !== "running") return this.advance(seconds);
    for (let left = seconds; left > 0; left -= CHECK_SECONDS) {
      this.advance(Math.min(CHECK_SECONDS, left));
      this.ledger = tick(this.ledger, { ...this.clocks(), network: this.network, resting: this.halfAwake, power: this.records });
      this.save();
    }
    return this;
  }

  offline(seconds: number): this {
    this.network = false;
    this.wait(seconds);
    this.network = true;
    return this;
  }

  sleep(seconds: number): this {
    return this.fallAsleep(seconds).wake();
  }

  fallAsleep(seconds: number): this {
    this.betweenChecks();
    this.halfAwake = false;
    this.power = "asleep";
    if (this.kind === "mac") this.record("sleep");
    return this.wait(seconds);
  }

  wake(): this {
    this.halfAwake = false;
    this.power = "on";
    if (this.kind === "mac") this.record("wake");
    return this;
  }

  /** Awake with the lid closed: Nightloch checks, but sends sleep notices. macOS records no wake. */
  halfWake(seconds: number): this {
    this.halfAwake = true;
    this.power = "on";
    return this.wait(seconds);
  }

  suspend(seconds: number): this {
    this.betweenChecks();
    this.nightloch = "suspended";
    this.wait(seconds);
    this.nightloch = "running";
    return this;
  }

  stop(seconds: number): this {
    this.betweenChecks();
    this.nightloch = "stopped";
    this.exitAt = this.clocks().wall;
    return this.wait(seconds);
  }

  start(): this {
    if (this.late !== null && this.late > ORDINARY_STARTUP_SECONDS) this.truth.unwatched += this.late;
    else if (this.lostPower) this.truth.powerLost += this.late ?? 0;
    this.late = null;
    const exitAt = this.kind === "phone" ? this.exitAt : undefined;
    this.ledger = this.saved
      ? restart(this.saved, { ...this.clocks(), power: this.records, exitAt, loggedInAt: this.loggedInAt })
      : beginLedger(this.kind, { ...this.clocks(), power: this.records });
    if (!this.saved) this.ledgers += 1;
    this.save();
    this.exitAt = undefined;
    this.nightloch = "running";
    this.lostPower = false;
    return this;
  }

  forgetExit(): this {
    this.exitAt = undefined;
    return this;
  }

  shutDown(seconds: number): this {
    // A Phone notes a shutdown only if Nightloch is there to see it.
    const seen = this.kind === "mac" || this.nightloch === "running";
    this.betweenChecks();
    if (seen) this.record("shutdown");
    return this.off(seconds, false);
  }

  /** macOS records a shutdown as it begins, when Nightloch can still be started. */
  startDuringShutdown(seconds: number): this {
    this.record("shutdown");
    this.wait(2).start().wait(5).betweenChecks();
    return this.off(seconds, false);
  }

  /** The last `unsaved` seconds of saves may not have reached the disk. */
  losePower(seconds: number, unsaved = 0): this {
    this.betweenChecks();
    if (unsaved > 0) {
      this.saves = this.saves.filter(({ at }, i) => i === 0 || at <= this.now - unsaved);
      this.saved = this.saves[this.saves.length - 1].ledger;
    }
    return this.off(seconds, this.kind === "mac" && this.power === "on" && !this.halfAwake);
  }

  /** Starts the Device, but not Nightloch yet. */
  startUp(): this {
    this.power = "on";
    this.startups += 1;
    this.awake = this.elapsed = 0;
    this.loggedInAt = undefined;
    if (this.kind === "mac") this.record("boot");
    else this.late = 0;
    return this;
  }

  /** Until then nobody can use the Mac, and Nightloch may not be able to start. */
  logIn(): this {
    if (this.kind === "mac") {
      this.loggedInAt = Math.floor(this.clocks().wall);
      this.late = 0;
    }
    return this;
  }

  /** Android restarts without the Phone: the boot count goes up, but the clocks carry on. */
  restartAndroid(): this {
    this.betweenChecks();
    this.nightloch = "stopped";
    this.startups += 1;
    this.late = 0;
    return this;
  }

  changeDate(seconds: number): this {
    this.dateOff += seconds;
    return this;
  }

  deleteLedger(): this {
    this.saved = null;
    this.saves = [];
    this.truth.ledgersLost += 1;
    return this;
  }

  message(): Message {
    return {
      id: this.messages++,
      sentAt: this.now,
      signedAt: Math.floor(this.clocks().wall),
      clocks: {
        ledgerId: String(this.ledgers),
        bootId: String(this.startups),
        awakeSeconds: Math.floor(this.awake),
        elapsedSeconds: Math.floor(this.elapsed),
        totals: wholeSeconds(this.ledger),
      },
      truth: { ...this.truth },
      verdicts: new Map(),
    };
  }

  private clocks(): Clocks {
    return { boot: String(this.startups), awake: this.awake, elapsed: this.elapsed, wall: this.now + this.dateOff };
  }

  private advance(seconds: number): this {
    this.now += seconds;
    if (this.power === "off") {
      if (this.lostPower) this.truth.powerLost += seconds;
      return this;
    }
    this.elapsed += seconds;
    if (this.power === "asleep") return this;
    this.awake += seconds;
    if (this.nightloch === "running") {
      if (!this.halfAwake) this.truth[this.network ? "online" : "offline"] += seconds;
    } else if (this.late !== null) {
      this.late += seconds;
    } else if (this.kind === "phone" || this.loggedInAt !== undefined || this.startups === 1) {
      this.truth.unwatched += seconds;
    } else if (this.lostPower) {
      this.truth.powerLost += seconds;
    }
    return this;
  }

  /** Nothing happens exactly at a check. */
  private betweenChecks(): void {
    if (this.nightloch === "running") this.advance(this.sinceLastCheck);
  }

  private off(seconds: number, lostPower: boolean): this {
    this.power = "off";
    this.halfAwake = false;
    this.nightloch = "stopped";
    this.lostPower = lostPower;
    return this.wait(seconds);
  }

  private save(): void {
    this.saved = this.ledger;
    this.saves = [...this.saves.slice(-8), { at: this.now, ledger: this.ledger }];
  }

  private record(kind: PowerRecord["kind"]): void {
    this.records = [...this.records, { kind, at: Math.floor(this.clocks().wall) }];
  }
}

type Happening = (device: SimulatedDevice) => SimulatedDevice;
type Happenings = Record<string, Happening>;

const HOUR = 3600;
const DAY = 24 * HOUR;

/** Started up again, logged in to `atLogin` seconds later, with Nightloch starting `late` seconds after that. */
const back = (device: SimulatedDevice, { atLogin = 10, late = 30 } = {}) =>
  device.startUp().wait(atLogin).logIn().wait(late).start().wait(225);

// Nightloch runs a little after each, so there is always something to send. Durations are on
// both sides of each limit, and far enough from it that no sum of them lands on one.
const EITHER_DEVICE: Happenings = {
  "runs 5 s": (device) => device.wait(5),
  "runs 240 s": (device) => device.wait(240),
  "restarts in 35 s": (device) => device.stop(35).start().wait(40),
  "stopped 90 s": (device) => device.stop(90).start().wait(40),
  "suspended 80 s": (device) => device.suspend(80).wait(40),
  "asleep 1 h": (device) => device.sleep(HOUR).wait(40),
  "shut down 2 h": (device) => back(device.shutDown(2 * HOUR)),
  "shut down, Nightloch 100 s after startup": (device) => back(device.shutDown(1000), { late: 100 }),
  "shut down, Nightloch 150 s after startup": (device) => back(device.shutDown(1000), { late: 150 }),
  "stopped 200 s, then shut down": (device) => back(device.stop(200).shutDown(1000)),
  "date 200 s forward": (device) => device.changeDate(200).wait(40),
  "date 200 s back": (device) => device.changeDate(-200).wait(40),
  "ledger deleted, restarts in 35 s": (device) => device.stop(35).deleteLedger().start().wait(40),
  "ledger deleted, stopped 90 s": (device) => device.stop(90).deleteLedger().start().wait(40),
};
const HAPPENINGS: Record<DeviceKind, Happenings> = {
  mac: {
    ...EITHER_DEVICE,
    "half awake 700 s": (device) => {
      for (let i = 0; i < 14; i += 1) device.fallAsleep(900).halfWake(50);
      return device.sleep(900).wait(40);
    },
    "no network 500 s": (device) => device.offline(500).wait(40),
    "no network 700 s": (device) => device.offline(700).wait(40),
    "no message for 500 s": (device) => device.wait(500),
    "no message for 700 s": (device) => device.wait(700),
    "loses power 1 h": (device) => back(device.losePower(HOUR)),
    "loses power 10 s": (device) => back(device.losePower(10), { late: 15 }),
    "loses power, last 5 s unsaved": (device) => back(device.wait(5).losePower(HOUR, 5)),
    "restarts in 35 s, then shut down": (device) => back(device.stop(35).shutDown(1000)),
    "shut down, 900 s at the login screen": (device) => back(device.shutDown(1000), { atLogin: 900 }),
    "shut down, 900 s at the login screen, then Nightloch late": (device) =>
      back(device.shutDown(1000), { atLogin: 900, late: 150 }),
    "loses power 1 h, then asleep at the login screen": (device) =>
      device.losePower(HOUR).startUp().wait(10).sleep(HOUR).wait(10).logIn().wait(30).start().wait(225),
    "shut down, then asleep between login and Nightloch starting": (device) =>
      device.shutDown(1000).startUp().wait(10).logIn().wait(20).sleep(HOUR).wait(10).start().wait(225),
    "shut down, and again just as Nightloch starts": (device) =>
      back(device.shutDown(1000).startUp().wait(10).logIn().wait(30).startDuringShutdown(1000)),
    "shut down, then again with the date 400 s back": (device) =>
      back(back(device.shutDown(1000)).changeDate(-400).wait(40).shutDown(1000)),
    "crashes while asleep": (device) => back(device.fallAsleep(HOUR).losePower(5), { late: 15 }),
    "battery flat while asleep": (device) => back(device.fallAsleep(HOUR).losePower(HOUR)),
    "battery flat while half awake": (device) =>
      back(device.fallAsleep(HOUR).halfWake(50).losePower(HOUR)),
    "stopped 35 s, then asleep until the battery is flat": (device) =>
      back(device.stop(35).fallAsleep(HOUR).losePower(HOUR)),
    "stopped 200 s, then asleep until the battery is flat": (device) =>
      back(device.stop(200).fallAsleep(HOUR).losePower(HOUR)),
    "wakes, then shuts down before a check": (device) => back(device.sleep(HOUR).shutDown(1000)),
    "wakes, then loses power before a check": (device) => back(device.sleep(HOUR).losePower(HOUR)),
    "wakes without Nightloch, then loses power": (device) =>
      back(device.stop(35).sleep(HOUR).wait(5).losePower(HOUR)),
    "wakes without Nightloch, then shuts down 200 s later": (device) =>
      back(device.stop(10).sleep(HOUR).wait(200).shutDown(1000)),
    "stopped while half awake, then used 200 s and shut down": (device) =>
      back(device.fallAsleep(HOUR).halfWake(50).stop(10).wake().wait(200).shutDown(1000)),
    // The stop is dated just before the sleep or shutdown that came before it.
    "asleep 8 h, then stopped 3 h with the date set back to before that": (device) =>
      back(device.sleep(8 * HOUR).changeDate(-8 * HOUR - 30).wait(5).stop(3 * HOUR).shutDown(1000))
        .changeDate(8 * HOUR + 30).wait(40),
    "shut down 8 h, then stopped 3 h with the date set back to before that": (device) =>
      back(back(device.shutDown(8 * HOUR)).changeDate(-8 * HOUR - 295).wait(5).stop(3 * HOUR).shutDown(1000))
        .changeDate(8 * HOUR + 295).wait(40),
  },
  phone: {
    ...EITHER_DEVICE,
    "no network 1500 s": (device) => device.offline(1500).wait(40),
    "no network 2100 s": (device) => device.offline(2100).wait(40),
    "no message for 1500 s": (device) => device.wait(1500),
    "no message for 2100 s": (device) => device.wait(2100),
    "battery flat 1 h": (device) => back(device.losePower(HOUR)),
    "Android restarts in 50 s": (device) => device.restartAndroid().wait(50).start().wait(40),
    "Android restarts, Nightloch 150 s later": (device) => device.restartAndroid().wait(150).start().wait(40),
  },
};

const FATES = ["delivered", "lost", "late", "overtaken", "delivered twice"] as const;
type Fate = (typeof FATES)[number];

const ALLOWANCE: Record<DeviceKind, number> = { mac: 600, phone: 1800 };
const SIGNATURE_WINDOW = 300;
const REPORTED = ["stopped", "unaccounted", "powerLost", "unreachable"];

/** What the server ought to say, going only by what really happened. */
function truly(kind: DeviceKind, before: Truth, after: Truth): string {
  const spent = (key: keyof Truth) => after[key] - before[key];
  if (spent("ledgersLost") > 0) return "unaccounted"; // Nothing shows how long it was stopped, and Partners need to know that
  if (spent("unwatched") > 60) return "stopped";
  if (spent("powerLost") > 60) return "powerLost";
  const silent = spent("online") + spent("offline") + spent("unwatched") + spent("powerLost");
  if (silent <= ALLOWANCE[kind]) return "sleep";
  return silent - spent("offline") <= ALLOWANCE[kind] ? "offline" : "unreachable";
}

/** The server's side: the newest message it accepted, and those still on their way. */
interface Server {
  stored: Message;
  receivedAt: number;
  onTheWay: { message: Message; due: number; fate: Fate }[];
}

function verdictOn(kind: DeviceKind, { stored, receivedAt: storedAt }: Server, message: Message, receivedAt: number): ClockVerdict {
  const key = `${stored.id} ${storedAt} ${receivedAt}`;
  const verdict = message.verdicts.get(key) ?? judgeClocks(
    kind,
    { ...stored.clocks, receivedAt: storedAt, signedAt: stored.signedAt },
    { ...message.clocks, receivedAt, signedAt: message.signedAt },
  );
  message.verdicts.set(key, verdict);
  return verdict;
}

/** Returns what is wrong with the verdict, if anything. */
function receive(kind: DeviceKind, server: Server, message: Message, at: number): string | null {
  const receivedAt = Math.floor(at);
  if (Math.abs(receivedAt - message.signedAt) > SIGNATURE_WINDOW) return null; // Refused
  const { stored } = server;
  const verdict = verdictOn(kind, server, message, receivedAt);
  if (verdict.kind === "stale") return null; // The next message covers the same time
  server.stored = message;
  server.receivedAt = receivedAt;
  if (message.id <= stored.id) return "an old message was judged as a new one";

  const truth = truly(kind, stored.truth, message.truth);
  // Even a new ledger can show a stop of its own.
  if (verdict.cause === truth || (truth === "unaccounted" && verdict.cause === "stopped")) return null;
  const said = REPORTED.includes(verdict.cause);
  const problem = said === REPORTED.includes(truth) ? "wrong reason" : said ? "false entry" : "missed";
  return `${problem}: ${truth}, but the server says ${verdict.cause}`;
}

/** Everything that arrives before the next message is sent. Only an overtaken one waits for it. */
function receiveLate(kind: DeviceKind, server: Server, until: number): (string | null)[] {
  const arrived = server.onTheWay.filter(({ due, fate }) => due <= until || fate === "late");
  server.onTheWay = server.onTheWay.filter((waiting) => !arrived.includes(waiting));
  return arrived.map(({ message, due }) => receive(kind, server, message, Math.min(due, until)));
}

function send(kind: DeviceKind, server: Server, message: Message, fate: Fate): (string | null)[] {
  const { sentAt } = message;
  const problems = receiveLate(kind, server, sentAt);
  if (fate === "lost") return problems;
  if (fate === "late" || fate === "overtaken") {
    server.onTheWay = [...server.onTheWay, { message, due: sentAt + (fate === "late" ? 250 : 290), fate }];
    return problems;
  }
  problems.push(receive(kind, server, message, sentAt + 0.5));
  const overtaken = server.onTheWay.filter((other) => other.fate === "overtaken");
  problems.push(...overtaken.map((other) => receive(kind, server, other.message, sentAt + 1)));
  server.onTheWay = server.onTheWay.filter((other) => other.fate !== "overtaken");
  if (fate === "delivered twice") server.onTheWay = [...server.onTheWay, { message, due: sentAt + 250, fate }];
  return problems;
}

const firstContact = (device: SimulatedDevice): Server => {
  const stored = device.wait(100).message();
  return { stored, receivedAt: Math.floor(stored.sentAt), onTheWay: [] };
};

/** Servers with the same message stored and the same ones on their way have the same future. */
const sameFuture = ({ stored, receivedAt, onTheWay }: Server): string =>
  `${stored.id} ${receivedAt} ${onTheWay.map(({ message, due, fate }) => `${message.id} ${due} ${fate}`).join()}`;

/** What has happened so far, newest first. Only put into words when something is wrong. */
type Path = { happened: string; fate: Fate; before: Path } | null;
const inWords = (path: Path): string =>
  (path ? `${path.before ? `${inWords(path.before)}, then ` : ""}${path.happened} (${path.fate})` : "nothing");

/** Every order of `depth` happenings, with every fate of the message each one ends with. */
function tryEverything(kind: DeviceKind, happenings: Happenings, depth: number) {
  const problems: Record<string, string> = {}; // One example of each
  let sequences = 0;

  const deliver = (server: Server, message: Message, fate: Fate, path: Path): Server => {
    const next = { ...server };
    for (const problem of send(kind, next, message, fate)) {
      if (problem) problems[problem] ??= inWords(path);
    }
    return next;
  };
  // `sequences` is how many sequences of fates lead to that server. One of them is kept as an example.
  type Reached = { server: Server; path: Path; sequences: number };
  const explore = (device: SimulatedDevice, reached: Reached[], left: number) => {
    if (left === 0) {
      // Whatever is still unsettled has to come out in the next messages to get through.
      const last = [device.wait(5).message(), device.wait(320).message()];
      for (const { server, path, sequences: count } of reached) {
        sequences += count;
        last.reduce((now, message) => deliver(now, message, "delivered", path), server);
      }
      return;
    }
    for (const [happened, happen] of Object.entries(happenings)) {
      const next = happen(device.copy());
      const message = next.message();
      const nextReached = new Map<string, Reached>();
      for (const { server, path, sequences: count } of reached) {
        for (const fate of FATES) {
          const here = { happened, fate, before: path };
          const after = deliver(server, message, fate, here);
          const future = sameFuture(after);
          const known = nextReached.get(future);
          if (known) known.sequences += count;
          else nextReached.set(future, { server: after, path: here, sequences: count });
        }
      }
      explore(next, [...nextReached.values()], left - 1);
    }
  };
  const device = new SimulatedDevice(kind);
  explore(device, [{ server: firstContact(device), path: null, sequences: 1 }], depth);
  return { problems, sequences };
}

describe("whatever order things happen in, and whatever becomes of the messages", () => {
  it.each(["mac", "phone"] as const)("the server is right about a %s", (kind) => {
    const { problems, sequences } = tryEverything(kind, HAPPENINGS[kind], EVENTS_IN_A_ROW);
    expect(problems).toEqual({});
    expect(sequences).toBe((Object.keys(HAPPENINGS[kind]).length * FATES.length) ** EVENTS_IN_A_ROW);
  }, 60_000);
});

const verdictAfter = (kind: DeviceKind, happen: Happening, sinceLastCheck?: number) => {
  const device = new SimulatedDevice(kind, sinceLastCheck);
  const server = firstContact(device);
  const message = happen(device).message();
  const verdict = verdictOn(kind, server, message, Math.floor(message.sentAt));
  return { truly: truly(kind, server.stored.truth, message.truth), said: verdict.kind === "stale" ? "stale" : verdict.cause };
};

describe("a Phone stopped for about a minute", () => {
  const offsets = Array.from({ length: PHONE_CHECK_SECONDS * 8 + 1 }, (_, i) => i / 8);
  const lengths = [1, 35, 45, 59, 59.5, 60, 60.001, 60.125, 60.5, 61, 75, 90];
  const wrong = (happen: (device: SimulatedDevice, seconds: number) => SimulatedDevice, isWrong: (truly: string, said: string) => boolean) =>
    offsets.flatMap((offset) => lengths.flatMap((seconds) => {
      const { truly, said } = verdictAfter("phone", (device) => happen(device, seconds), offset);
      return isWrong(truly, said) ? [`${seconds} s, ${offset} s after a check: ${truly}, but the server says ${said}`] : [];
    }));

  it("is reported only if it was over 60 seconds, wherever it falls between two checks", () => {
    expect(wrong((device, seconds) => device.stop(seconds).start().wait(40), (truly, said) => truly !== said)).toEqual([]);
  });

  // These can make a stop look longer than it was. They must never make it look shorter.
  const doubtful: [string, (device: SimulatedDevice, seconds: number) => SimulatedDevice][] = [
    ["Android has no record of it", (device, seconds) => device.stop(seconds).forgetExit().start()],
    ["the Phone sleeps while Nightloch is stopped", (device, seconds) => device.stop(seconds / 2).sleep(HOUR).wait(seconds / 2).start()],
    ["the Phone sleeps briefly while Nightloch is stopped", (device, seconds) => device.stop(seconds / 2).sleep(7).wait(seconds / 2).start()],
    ["the date goes forward", (device, seconds) => device.stop(seconds).changeDate(40).start()],
    ["the date goes back", (device, seconds) => device.stop(seconds).changeDate(-40).start()],
  ];
  it.each(doubtful)("is never missed when %s", (_, happen) => {
    expect(wrong((device, seconds) => happen(device, seconds).wait(40), (truly, said) => truly === "stopped" && said !== "stopped")).toEqual([]);
  });
});

describe("a long stop with the date set back", () => {
  it("is reported when the date is right again before Nightloch starts", () => {
    expect(verdictAfter("mac", (device) => {
      device.stop(3 * HOUR).changeDate(-3 * HOUR).shutDown(1000).startUp().wait(5).changeDate(3 * HOUR);
      return device.wait(5).logIn().wait(30).start().wait(40);
    })).toEqual({ truly: "stopped", said: "powerLost" });
  });

  it("is reported when the date is right again later", () => {
    expect(verdictAfter("mac", (device) =>
      back(device.stop(3 * HOUR).changeDate(-3 * HOUR).shutDown(1000)).changeDate(3 * HOUR).wait(40),
    )).toEqual({ truly: "stopped", said: "unaccounted" });
  });
});

// Each of these is reported, but not for the right reason, so it's left out above. When one is fixed, move it there.
describe("known limits", () => {
  const limits: [string, DeviceKind, Happening, { truly: string; said: string }][] = [
    ["a stop that ends in a power loss is reported as the power loss", "mac",
      (device) => back(device.stop(200).losePower(1000)), { truly: "stopped", said: "powerLost" }],
    ["the unsaved minute before a brief power loss counts as part of it", "mac",
      (device) => back(device.losePower(10, 60), { late: 15 }), { truly: "sleep", said: "powerLost" }],
    ["starting up and shutting down again without logging in counts as a stop", "mac",
      (device) => back(device.shutDown(1000).startUp().wait(300).shutDown(1000)), { truly: "sleep", said: "stopped" }],
    ["a date that was behind at startup leaves the time off unaccounted for once it's corrected", "mac",
      (device) => back(device.shutDown(2 * HOUR).changeDate(-DAY)).changeDate(DAY).wait(40), { truly: "sleep", said: "unaccounted" }],
    ["a date corrected by over 2 minutes before Nightloch starts looks like another startup", "mac",
      (device) => back(device.shutDown(1000).changeDate(-200).startUp().wait(5).changeDate(200)), { truly: "sleep", said: "powerLost" }],
    ["a Phone switched off just after Nightloch stopped counts as stopped all along", "phone",
      (device) => back(device.stop(35).shutDown(1000)), { truly: "sleep", said: "stopped" }],
  ];
  it.each(limits)("%s", (_, kind, happen, expected) => {
    expect(verdictAfter(kind, happen)).toEqual(expected);
  });
});
