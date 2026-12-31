import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import heartbeatClocks from "../../contracts/heartbeat-clocks.json";
import phoneHeartbeatClocks from "../../contracts/heartbeat-phone-clocks.json";
import offlineContract from "../../contracts/offline.json";
import wakeClocks from "../../contracts/wake-clocks.json";
import type { ClockTotals } from "../src/clocks";
import { signPayload } from "../src/hmac";
import { EmailMessage, Env, PowerEvent } from "../src/types";
import { createWorker } from "../src/worker";
import { meterD1 } from "./meter-d1";

const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const iso = (t: number) => new Date(t * 1000).toISOString();
const MIN = 60;
const HOUR = 60 * MIN;
const ORIGIN = "https://app.nightloch.com";
const PHONE = { id: "pocket-phone", key: "pocket-signing-key" };
const t0 = at("2026-12-22T13:52:00Z"); // 8:52 AM EST
const LEGACY_HEARTBEAT = { ...heartbeatClocks, clocks: undefined };

interface Message {
  path: string;
  body: string;
  signedAt: number;
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

async function reset() {
  const tables = [
    "partners", "heartbeats", "episodes", "account_config_baseline", "config_alerts", "mac_monitor_states", "mac_gap_state",
    "mac_power_notices", "mac_coverage_rollups", "mac_uninstall_state", "account_report_state", "mac_offline_periods",
  ];
  await env.DB.batch([
    ...tables.map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    env.DB.prepare("DELETE FROM macs WHERE id <> 'legacy'"),
    env.DB.prepare("UPDATE macs SET last_clock_reading = NULL"),
    env.DB.prepare("INSERT INTO partners (name, email, is_primary, active) VALUES ('P', 'partner@example.com', 1, 1)"),
    env.DB.prepare("INSERT INTO macs (id, account_id, signing_key, kind, name) VALUES (?, 1, ?, 'phone', 'Pocket')").bind(PHONE.id, PHONE.key),
  ]);
}

beforeEach(reset);

/** A Device whose Clock Ledger grows as it spends time, and the Worker it reports to. */
function setup(kind: "mac" | "phone" = "mac", overrides: Partial<Env> = {}) {
  const sent: EmailMessage[] = [];
  let mailFails = false;
  let now = t0;
  let clocks = { ...(kind === "mac" ? heartbeatClocks : phoneHeartbeatClocks).clocks };
  const heartbeat = kind === "mac" ? heartbeatClocks : phoneHeartbeatClocks;
  const workerEnv: Env = {
    DB: env.DB,
    HMAC_SECRET: env.HMAC_SECRET,
    RESEND_API_KEY: env.RESEND_API_KEY,
    MONITORED_USER_EMAIL: env.MONITORED_USER_EMAIL,
    FROM_EMAIL: env.FROM_EMAIL,
    DASHBOARD_ONLY_SIGNALS: "capture_hidden_window,heartbeat_gap",
    ...overrides,
  };
  const worker = createWorker({
    clock: { now: () => new Date(now * 1000) },
    mailSender: {
      send: async (message) => {
        if (mailFails) throw new Error("mail is down");
        sent.push(message);
      },
    },
    onionooFetcher: async () => JSON.stringify({ relays: [] }),
  });

  /** Time passes, and the ledger says how. */
  const spend = (spent: Partial<ClockTotals>) => {
    const totals = { ...clocks.totals };
    for (const [key, seconds] of Object.entries(spent)) {
      totals[key as keyof ClockTotals] += seconds;
      now += seconds;
      clocks.elapsedSeconds += seconds;
    }
    clocks = { ...clocks, totals };
  };
  const newLedger = () => {
    const totals = { asleep: 0, offline: 0, online: 0, poweredOff: 0, powerLost: 0, resting: 0, stopped: 0 };
    clocks = { ...clocks, ledgerId: crypto.randomUUID(), totals };
  };
  /** Sign a message now, to deliver whenever the test likes. */
  const message = (path: string, payload: object): Message =>
    ({ path, body: JSON.stringify({ ...payload, timestamp: iso(now) }), signedAt: now });
  const heartbeatNow = (extra: object = {}) =>
    message("/v1/heartbeat", { ...heartbeat, activeDetections: [], clocks, ...extra });
  const wakeNow = (powerEvents: PowerEvent[] = [], extra: object = {}) =>
    message("/v1/wake", { ...wakeClocks, clocks, powerEvents, ...extra });
  const offlineNow = (periods: [number, number][]) => message("/v1/offline", {
    ...offlineContract, agentStartedAt: iso(t0 - HOUR), periods: periods.map(([s, e]) => ({ startedAt: iso(s), endedAt: iso(e) })),
  });
  const deliver = async ({ path, body, signedAt }: Message, db: D1Database = env.DB) => {
    const phone = kind === "phone" ? PHONE : null;
    const response = await worker.fetch(new Request(ORIGIN + path, {
      method: "POST",
      headers: {
        ...(phone ? { "X-Nightloch-Mac-Id": phone.id } : {}),
        "X-Nightloch-Timestamp": String(signedAt),
        "X-Nightloch-Signature": await signPayload(phone?.key ?? env.HMAC_SECRET, signedAt, body, phone?.id ?? null),
      },
      body,
    }), { ...workerEnv, DB: db });
    return { status: response.status, json: await response.json<Record<string, unknown>>() };
  };
  const cron = () => worker.scheduled({} as ScheduledController, workerEnv);
  const dashboard = async () => {
    const form = (path: string, fields: Record<string, string>) =>
      worker.fetch(new Request(ORIGIN + path, { method: "POST", body: new URLSearchParams(fields) }), workerEnv);
    await form("/login", { email: "partner@example.com" });
    const token = sent.pop()!.text.match(/token=([0-9a-f]{64})/)![1];
    const cookie = (await form("/auth", { token })).headers.get("Set-Cookie")!.split(";")[0];
    const page = await worker.fetch(new Request(`${ORIGIN}/dashboard`, { headers: { Cookie: cookie } }), workerEnv);
    const html = await page.text();
    const [conversation, other = ""] = html.split("<h2>Other detections</h2>");
    return { html, conversation, other };
  };
  return {
    sent, spend, newLedger, heartbeatNow, wakeNow, offlineNow, message, deliver, cron, dashboard, workerEnv,
    beat: () => deliver(heartbeatNow()),
    wake: () => deliver(wakeNow()),
    clocks: () => clocks,
    now: () => now,
    setNow: (t: number) => { now = t; },
    setMailFails: (fails: boolean) => { mailFails = fails; },
  };
}

const episodes = async () =>
  (await env.DB.prepare("SELECT detail, explained, started_at - ? AS start, ended_at - started_at AS secs FROM episodes ORDER BY id")
    .bind(t0).all()).results;
const coverage = () =>
  env.DB.prepare(
    `SELECT COALESCE(SUM(explained_sleep_minutes), 0) AS sleep, COALESCE(SUM(offline_minutes), 0) AS offline,
            COALESCE(SUM(unexplained_gap_minutes), 0) AS gap FROM mac_coverage_rollups`
  ).first();
const openGaps = async () => (await env.DB.prepare("SELECT gap_started_at - ? AS start FROM mac_gap_state").bind(t0).all()).results;
const heartbeats = () => env.DB.prepare("SELECT COUNT(*) AS n FROM heartbeats").first<number>("n");
const NO_TIME = { sleep: 0, offline: 0, gap: 0 };

describe("a Mac that sleeps and wakes with no network (#128)", () => {
  // Offline 8:53-9:05, asleep until 9:17, offline until 9:35, asleep until 10:40, offline until 10:41.
  const morning = (s: ReturnType<typeof setup>) => {
    s.spend({ online: 60 });
    s.spend({ offline: 12 * MIN });
    s.spend({ asleep: 12 * MIN });
    s.spend({ offline: 18 * MIN });
    s.spend({ asleep: 65 * MIN });
    s.spend({ offline: MIN });
    s.spend({ online: 5 });
  };

  it.each(["before", "after", "never"])("explains it once, whether the offline report arrives before, after or never: %s", async (report) => {
    const s = setup();
    await s.beat();
    morning(s);
    const offline = s.offlineNow([[t0 + MIN, t0 + 13 * MIN], [t0 + 25 * MIN, t0 + 43 * MIN], [t0 + 108 * MIN, t0 + 109 * MIN]]);
    if (report === "before") await s.deliver(offline);
    // The power log says nothing, and isn't needed.
    expect((await s.wake()).json).toMatchObject({ ok: true, covered: true });
    if (report === "after") await s.deliver(offline);
    s.spend({ online: 5 });
    await s.beat();
    expect(await episodes()).toEqual([
      { detail: "The Mac was asleep or offline, and Nightloch kept running", explained: 1, start: 0, secs: 6545 },
    ]);
    // 109 minutes in all. The minute and a bit online is within the allowance.
    expect(await coverage()).toEqual({ sleep: 77, offline: 32, gap: 0 });
    const { conversation, other } = await s.dashboard();
    expect(conversation).toContain("Nothing recorded.");
    expect(other).toContain("Offline Gap<br>");
  });

  it("settles it from the Heartbeat if the wake report is lost, or arrives after it", async () => {
    const s = setup();
    await s.beat();
    morning(s);
    const wake = s.wakeNow();
    s.spend({ online: 5 });
    await s.beat();
    expect((await s.deliver(wake)).json).toEqual({ ok: true, covered: true });
    expect(await episodes()).toMatchObject([{ explained: 1, secs: 6550 }]);
    expect(await coverage()).toEqual({ sleep: 77, offline: 32, gap: 0 });
  });
});

describe("losing the network (#29)", () => {
  it("lists an open gap as an Offline Gap, with no offline report", async () => {
    const s = setup();
    await s.beat();
    s.spend({ online: 30, offline: 10 * MIN + 40 });
    await s.cron();
    expect(await openGaps()).toEqual([{ start: 0 }]);
    s.spend({ offline: 50, online: 5 });
    await s.beat();
    expect(await openGaps()).toEqual([]);
    expect(await episodes()).toEqual([
      { detail: "The Mac was offline and Nightloch kept running", explained: 1, start: 0, secs: 725 },
    ]);
    expect(await coverage()).toEqual({ sleep: 0, offline: 12, gap: 0 });
    expect(s.sent).toEqual([]);
  });

  it("records nothing for a shorter loss", async () => {
    const s = setup();
    await s.beat();
    s.spend({ online: 30, offline: 9 * MIN });
    await s.beat();
    expect(await episodes()).toEqual([]);
    expect(await coverage()).toEqual(NO_TIME);
  });

  it("shows it in the weekly Report", async () => {
    const s = setup();
    s.setNow(at("2026-12-28T00:00:00Z"));
    await s.beat();
    s.spend({ offline: 40 * MIN });
    await s.beat();
    s.spend({ online: 9 * MIN });
    await s.beat();
    s.spend({ online: 9 * MIN });
    await s.beat();
    s.setNow(at("2026-12-28T01:00:00Z")); // Sunday 8pm EST
    await s.cron();
    expect(s.sent.find((m) => m.subject.startsWith("Weekly"))!.text).toContain("Offline 0.7h | Unexplained gaps 0.0h");
  });
});

describe("shutting down or stopping (#31)", () => {
  const shutdownNotice = (s: ReturnType<typeof setup>) =>
    s.deliver(s.message("/v1/notice", { kind: "notice", noticeType: "shutdown", macName: heartbeatClocks.macName, serial: "C02NIGHTLOCH1" }));

  it.each([true, false])("records nothing for a shutdown (notice delivered: %s, cron ran)", async (delivered) => {
    const s = setup();
    await s.beat();
    s.spend({ online: 30 });
    if (delivered) await shutdownNotice(s);
    s.spend({ stopped: 3, poweredOff: 2 * HOUR });
    await s.cron();
    expect(await openGaps()).toHaveLength(delivered ? 0 : 1);
    // The Heartbeat settles this one by itself, so no power log ever confirmed the notice.
    await s.beat();
    expect(await openGaps()).toEqual([]);
    expect(await episodes()).toEqual([]);
    expect(await coverage()).toEqual({ sleep: 120, offline: 0, gap: 0 });
  });

  it("records a stop that sent a shutdown notice, once", async () => {
    const s = setup();
    await s.beat();
    s.spend({ online: 30 });
    await shutdownNotice(s);
    s.spend({ stopped: 2 * HOUR + 5 * MIN });
    expect((await s.wake()).json).toMatchObject({ covered: false });
    s.spend({ online: 5 });
    await s.beat();
    s.spend({ online: MIN });
    await s.beat();
    expect(await episodes()).toEqual([
      { detail: "Nightloch wasn't running for about 2 hours 5 minutes", explained: 0, start: 0, secs: 7530 },
    ]);
    expect(await coverage()).toEqual({ sleep: 0, offline: 0, gap: 125 });
  });

  it("ignores a power log that claims sleep the ledger doesn't show", async () => {
    const s = setup();
    await s.beat();
    s.spend({ stopped: HOUR });
    await s.deliver(s.wakeNow([{ kind: "sleep", timestamp: iso(t0) }, { kind: "wake", timestamp: iso(s.now()) }]));
    expect(await episodes()).toMatchObject([{ detail: "Nightloch wasn't running for about 1 hour", explained: 0 }]);
  });

  it("records a 3-minute stop with no open gap", async () => {
    const s = setup();
    await s.beat();
    s.spend({ online: 20, stopped: 3 * MIN });
    await s.cron();
    expect(await openGaps()).toEqual([]);
    await s.wake();
    s.spend({ online: 5 });
    await s.beat();
    expect(await episodes()).toEqual([
      { detail: "Nightloch wasn't running for about 3 minutes", explained: 0, start: 0, secs: 200 },
    ]);
    expect(await coverage()).toEqual({ sleep: 0, offline: 0, gap: 3 });
    const { conversation } = await s.dashboard();
    expect(conversation).toContain("Heartbeat Gap<br>");
    expect(conversation).toContain("Nightloch wasn&#39;t running for about 3 minutes");
    expect(conversation).toContain("We talked about this");
  });

  it("ignores a quick restart, such as an update", async () => {
    const s = setup();
    await s.beat();
    s.spend({ online: 20, stopped: 40 });
    await s.wake();
    expect(await episodes()).toEqual([]);
    expect(await coverage()).toEqual(NO_TIME);
  });

  it("records a stop hidden by a sleep, and keeps the sleep explained", async () => {
    const s = setup();
    await s.beat();
    s.spend({ online: 30, stopped: 5 * MIN, asleep: 8 * HOUR, resting: 10 * MIN });
    await s.wake();
    expect(await episodes()).toMatchObject([{ detail: "Nightloch wasn't running for about 5 minutes", explained: 0 }]);
    expect(await coverage()).toEqual({ sleep: 490, offline: 0, gap: 5 });
  });

  it("names a power loss, however short", async () => {
    const s = setup();
    await s.beat();
    s.spend({ online: 10, powerLost: 2 * MIN });
    await s.beat();
    expect(await episodes()).toMatchObject([
      { detail: "The Mac lost power or crashed, and Nightloch started again with it", explained: 0, secs: 130 },
    ]);
    expect(await coverage()).toEqual({ sleep: 0, offline: 0, gap: 2 });
  });

  it.each([5, 90])("records %i minutes missing from a new ledger", async (minutes) => {
    const s = setup();
    await s.beat();
    s.setNow(t0 + minutes * MIN);
    s.newLedger();
    s.spend({ online: 5 });
    await s.beat();
    expect(await episodes()).toMatchObject([{ detail: "Nightloch lost its record of when it was running", explained: 0 }]);
    expect(await coverage()).toEqual({ sleep: 0, offline: 0, gap: minutes });
  });

  it("records time that the same ledger doesn't account for", async () => {
    const s = setup();
    await s.beat();
    s.spend({ online: 60 });
    s.setNow(t0 + 60 * MIN);
    await s.beat();
    expect(await episodes()).toMatchObject([
      { detail: "Nightloch's record leaves about 59 minutes unaccounted for", explained: 0 },
    ]);
  });

  it("records no gap for the time after a reported uninstall", async () => {
    const s = setup();
    await s.beat();
    s.spend({ online: 60 });
    await s.deliver(s.message("/v1/uninstalling", { kind: "uninstalling", macName: heartbeatClocks.macName, serial: "C02NIGHTLOCH1" }));
    s.setNow(t0 + 5 * HOUR);
    s.newLedger();
    await s.wake();
    s.spend({ online: 5 });
    await s.beat();
    expect(await episodes()).toEqual([]);
    expect(await coverage()).toEqual(NO_TIME);
    // The next stop counts again.
    s.spend({ stopped: 5 * MIN });
    await s.beat();
    expect(await episodes()).toHaveLength(1);
  });
});

it("records nothing for an ordinary night, even if Nightloch checked in the dark", async () => {
  const s = setup();
  await s.beat();
  s.spend({ online: 40, asleep: 7 * HOUR, resting: 25 * MIN, offline: 0 });
  s.spend({ online: 5 });
  expect((await s.wake()).json).toMatchObject({ covered: true });
  s.spend({ online: 5 });
  await s.beat();
  expect(await episodes()).toEqual([]);
  expect(await coverage()).toEqual({ sleep: 445, offline: 0, gap: 0 });
});

describe("Coverage", () => {
  it("never adds up to more than the silence, from any start and with any split", async () => {
    for (const [start, spent] of [
      [37, { asleep: 930, offline: 930, online: 930, stopped: 930 }],
      [3599, { asleep: 90, offline: 90, stopped: 630 }],
      [3570, { stopped: 90 }],
      [59, { offline: 3630, resting: 3630 }],
    ] as [number, Partial<ClockTotals>][]) {
      await env.DB.exec("DELETE FROM mac_coverage_rollups; UPDATE macs SET last_clock_reading = NULL; DELETE FROM heartbeats; DELETE FROM mac_gap_state;");
      const s = setup();
      s.setNow(t0 + start);
      await s.beat();
      s.spend(spent);
      await s.beat();
      const { sleep, offline, gap } = (await coverage()) as typeof NO_TIME;
      const silence = Object.values(spent).reduce((a, b) => a + b) / 60;
      expect(sleep + offline + gap).toBeGreaterThan(0);
      expect(sleep + offline + gap).toBeLessThanOrEqual(silence);
    }
  });

  it("stays within the silence when the ledger claims more time than passed", async () => {
    const s = setup();
    await s.beat();
    s.spend({ asleep: 3 * HOUR, stopped: HOUR });
    s.setNow(t0 + 2 * HOUR);
    await s.beat();
    expect(await coverage()).toEqual({ sleep: 120, offline: 0, gap: 0 });
  });
});

describe("repeated, late and racing messages", () => {
  it("doesn't count a replayed Heartbeat as a check-in", async () => {
    const s = setup();
    const heartbeat = s.heartbeatNow();
    await s.deliver(heartbeat);
    s.setNow(t0 + 290);
    const replay = await s.deliver(heartbeat);
    expect(replay.status).toBe(200);
    expect(replay.json).toMatchObject({ ok: true, relayList: {} });
    expect(await heartbeats()).toBe(1);
    s.setNow(t0 + 10 * MIN + 30);
    await s.cron();
    expect(await openGaps()).toEqual([{ start: 0 }]);
  });

  it("leaves an open gap, and what it has to settle, alone when an old message arrives", async () => {
    const s = setup();
    await s.beat();
    s.spend({ online: 11 * MIN });
    const late = s.heartbeatNow();
    s.spend({ online: 5 });
    await s.beat(); // Settles it.
    expect(await episodes()).toHaveLength(1);
    s.spend({ stopped: 4 * MIN });
    expect((await s.deliver(late)).status).toBe(200);
    await env.DB.prepare("INSERT INTO mac_gap_state (mac_id, account_id, mac_name, alert_sent_at, gap_started_at) VALUES ('legacy', 1, 'M', ?1, ?1)")
      .bind(s.now()).run();
    await s.deliver(late);
    expect(await openGaps()).toHaveLength(1);
    await s.beat();
    expect(await openGaps()).toEqual([]);
    expect(await episodes()).toMatchObject([{}, { detail: "Nightloch wasn't running for about 4 minutes" }]);
    expect(await heartbeats()).toBe(3);
  });

  /** Holds the first request between judging the silence and writing it, while `meanwhile` runs. */
  const interrupted = (meanwhile: () => Promise<unknown>): D1Database => {
    let waiting = true;
    return new Proxy(env.DB, {
      get(target, property) {
        if (property === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            if (waiting) {
              waiting = false;
              await meanwhile();
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };

  it("settles a silence once when the same Heartbeat arrives twice at once", async () => {
    const s = setup("mac", { DASHBOARD_ONLY_SIGNALS: "" });
    await s.beat();
    s.spend({ stopped: 5 * MIN });
    const heartbeat = s.heartbeatNow();
    const first = await s.deliver(heartbeat, interrupted(() => s.deliver(heartbeat)));
    expect(first.status).toBe(200);
    expect(await episodes()).toHaveLength(1);
    expect(await coverage()).toEqual({ sleep: 0, offline: 0, gap: 5 });
    expect(await heartbeats()).toBe(2);
    expect(s.sent).toHaveLength(1);
  });

  it("settles a silence once when a wake report and the next Heartbeat race, and keeps both", async () => {
    const s = setup();
    await s.beat();
    s.spend({ stopped: 20 * MIN });
    await s.cron();
    const wake = s.wakeNow();
    s.spend({ online: 5 });
    await s.deliver(s.heartbeatNow(), interrupted(() => s.deliver(wake)));
    expect(await episodes()).toMatchObject([{ detail: "Nightloch wasn't running for about 20 minutes" }]);
    expect(await coverage()).toEqual({ sleep: 0, offline: 0, gap: 20 });
    expect(await heartbeats()).toBe(2);
    expect(await openGaps()).toEqual([]);
  });
});

describe("agents that don't send clocks", () => {
  it("settles the silence before the first reading as before, and the next one from the clocks", async () => {
    const s = setup();
    await s.deliver(s.heartbeatNow(LEGACY_HEARTBEAT));
    s.setNow(t0 + HOUR);
    s.newLedger();
    await s.deliver(s.wakeNow([{ kind: "sleep", timestamp: iso(t0 + 30) }, { kind: "wake", timestamp: iso(s.now() - 10) }]));
    s.spend({ online: 5 });
    await s.beat();
    expect(await episodes()).toEqual([]);
    expect(await coverage()).toEqual({ sleep: 60, offline: 0, gap: 0 });
    s.spend({ stopped: 3 * MIN });
    await s.beat();
    expect(await episodes()).toMatchObject([{ detail: "Nightloch wasn't running for about 3 minutes" }]);
  });

  it("goes back to the power log after a check-in without clocks", async () => {
    const s = setup();
    await s.beat();
    s.spend({ online: MIN });
    await s.deliver(s.heartbeatNow(LEGACY_HEARTBEAT));
    s.spend({ stopped: 5 * MIN });
    await s.beat();
    expect(await episodes()).toEqual([]);
    s.spend({ stopped: 20 * MIN });
    await s.deliver(s.wakeNow([], { clocks: undefined }));
    expect(await episodes()).toMatchObject([{ detail: "Not covered by the Mac's power log" }]);
  });
});

it.each([
  ["null", () => null],
  ["a missing total", (clocks: object) => ({ ...clocks, totals: { asleep: 1 } })],
  ["a negative total", (clocks: { totals: object }) => ({ ...clocks, totals: { ...clocks.totals, stopped: -1 } })],
  ["a fraction", (clocks: object) => ({ ...clocks, awakeSeconds: 1.5 })],
  ["no ledger ID", (clocks: object) => ({ ...clocks, ledgerId: "" })],
])("rejects clocks with %s", async (_name, damage) => {
  const s = setup();
  await s.beat();
  s.spend({ stopped: 20 * MIN });
  await s.cron();
  const clocks = damage(s.clocks());
  expect((await s.deliver(s.heartbeatNow({ clocks }))).status).toBe(400);
  expect((await s.deliver(s.wakeNow([], { clocks }))).status).toBe(400);
  expect(await heartbeats()).toBe(1);
  expect(await openGaps()).toHaveLength(1);
});

describe("online, but the server couldn't be reached", () => {
  const DETAIL = "The Mac was online but couldn't reach Nightloch's server, and Nightloch kept running";
  const silence = async (s: ReturnType<typeof setup>) => {
    await s.beat();
    s.spend({ online: 25 * MIN, offline: 5 * MIN });
    await s.beat();
    return s.dashboard();
  };

  it("needs a conversation unless the setting is on", async () => {
    const { conversation, html } = await silence(setup());
    expect(await episodes()).toMatchObject([{ detail: DETAIL, explained: 0 }]);
    expect(await coverage()).toEqual({ sleep: 0, offline: 5, gap: 25 });
    expect(conversation).toContain("Heartbeat Gap<br>");
    expect(html).not.toContain("<h2>Other detections</h2>");
  });

  it("is listed under its own heading when the setting is on", async () => {
    const { conversation, other } = await silence(setup("mac", { EXPLAIN_SERVER_UNREACHABLE: "true" }));
    expect(await episodes()).toMatchObject([{ detail: DETAIL, explained: 1 }]);
    expect(await coverage()).toEqual({ sleep: 0, offline: 30, gap: 0 });
    expect(conversation).toContain("Nothing recorded.");
    expect(other).toContain("Server Unreachable<br>");
    expect(other).not.toContain("Offline Gap");
  });

  it("tells Partners when the setting changes, and only then", async () => {
    const off = setup();
    await off.cron();
    const snapshot = () => env.DB.prepare("SELECT snapshot_json FROM account_config_baseline WHERE account_id = 1").first<string>("snapshot_json");
    expect(await snapshot()).not.toContain("nreachable");
    const on = setup("mac", { EXPLAIN_SERVER_UNREACHABLE: "true" });
    await on.cron();
    await on.cron();
    expect(on.sent).toHaveLength(1);
    expect(on.sent[0].text).toContain("couldn't reach Nightloch's server, and Nightloch kept running, the silence is no longer listed as needing a conversation.");
    await off.cron();
    await off.cron();
    expect(off.sent).toHaveLength(1);
    expect(off.sent[0].text).toContain("is listed as needing a conversation again.");
  });
});

describe("if gaps are emailed again", () => {
  const emailed = () => setup("mac", { DASHBOARD_ONLY_SIGNALS: "" });
  const texts = (s: ReturnType<typeof setup>) => s.sent.map((m) => m.text);

  it("sends one email for a short stop", async () => {
    const s = emailed();
    await s.beat();
    s.spend({ stopped: 3 * MIN });
    await s.wake();
    s.spend({ online: 5 });
    await s.beat();
    await s.cron();
    expect(texts(s)).toEqual(["Nightloch is reporting again from MacBook-Pro. Nightloch wasn't running for about 3 minutes."]);
  });

  it("follows the opening Alert with the reason, and sends nothing for sleep", async () => {
    const s = emailed();
    await s.beat();
    s.spend({ asleep: HOUR });
    await s.wake();
    await s.beat();
    expect(texts(s)).toEqual([]);
    s.spend({ offline: 11 * MIN });
    await s.cron();
    s.spend({ offline: MIN });
    await s.beat();
    expect(texts(s)).toEqual([
      "Nightloch has not received a Heartbeat from MacBook-Pro for 11 minutes.",
      "Heartbeats resumed on MacBook-Pro after 12 minutes. The Mac was offline and Nightloch kept running.",
    ]);
  });

  it("sends one email if the opening Alert was never delivered", async () => {
    const s = emailed();
    await s.beat();
    s.spend({ stopped: 11 * MIN });
    s.setMailFails(true);
    await s.cron();
    s.setMailFails(false);
    await s.beat();
    expect(texts(s)).toEqual([]);
    await s.cron();
    await s.cron();
    expect(texts(s)).toEqual([
      "Nightloch did not receive a Heartbeat from MacBook-Pro for 11 minutes. This Heartbeat Gap has ended. Nightloch wasn't running for about 11 minutes.",
    ]);
  });
});

describe("a Phone", () => {
  it.each([
    [{ offline: 3 * HOUR }, "The Phone was offline and Nightloch kept running"],
    [{ offline: 2 * HOUR, asleep: HOUR }, "The Phone was asleep or offline, and Nightloch kept running"],
    [{ offline: 2 * HOUR, poweredOff: HOUR }, "The Phone was switched off or offline, and Nightloch kept running"],
  ])("explains an Offline Gap %j", async (spent, detail) => {
    const s = setup("phone");
    await s.beat();
    s.spend(spent);
    await s.cron();
    await s.beat();
    expect(await episodes()).toMatchObject([{ detail, explained: 1, secs: 3 * HOUR }]);
    // The Heartbeats' own 5-minute slots are already counted as awake.
    const { sleep, offline, gap } = (await coverage()) as typeof NO_TIME;
    expect(gap).toBe(0);
    expect(sleep + offline).toBe(175);
  });

  it("uses its 30-minute allowance, but reports a stop within it", async () => {
    const s = setup("phone");
    await s.beat();
    s.spend({ online: 25 * MIN });
    await s.beat();
    expect(await episodes()).toEqual([]);
    s.spend({ online: 5 * MIN, stopped: 20 * MIN });
    await s.beat();
    expect(await episodes()).toMatchObject([{ detail: "Nightloch wasn't running for about 20 minutes", explained: 0 }]);
    expect(await coverage()).toEqual({ sleep: 0, offline: 0, gap: 20 });
  });

  it("keeps the reason its gap history gives, once", async () => {
    const s = setup("phone");
    await s.beat();
    s.spend({ stopped: 3 * HOUR });
    const gapHistory = { poweredOff: [], offline: [], running: [], stops: [{ timestamp: iso(t0 + MIN), reason: "user" }] };
    const heartbeat = s.heartbeatNow({ gapHistory });
    await s.deliver(heartbeat);
    await s.deliver(heartbeat);
    expect(await episodes()).toMatchObject([{ detail: "Nightloch was stopped by the Monitored User", explained: 0 }]);
    expect(await coverage()).toEqual({ sleep: 0, offline: 0, gap: 175 });
  });
});

it.each(["mac", "phone"] as const)("writes no more D1 rows for a steady %s Heartbeat with clocks", async (kind) => {
  const written = async (extra: object) => {
    const s = setup(kind);
    await s.deliver(s.heartbeatNow(extra));
    s.spend({ online: MIN });
    await s.deliver(s.heartbeatNow(extra));
    s.spend({ online: MIN });
    const meter = meterD1(env.DB);
    expect((await s.deliver(s.heartbeatNow(extra), meter.db)).status).toBe(200);
    return meter.rowsWritten;
  };
  const without = await written({ clocks: undefined });
  await reset();
  const withClocks = await written({});
  expect(withClocks).toBe(without);
});
