import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, expect, it } from "vitest";
import heartbeat from "../../contracts/heartbeat-phone.json";
import offlineHeartbeat from "../../contracts/heartbeat-phone-gap.json";
import macNotice from "../../contracts/notice-shutdown.json";
import macWake from "../../contracts/wake.json";
import { signPayload } from "../src/hmac";
import { EmailMessage, PhoneGapHistory } from "../src/types";
import { createWorker } from "../src/worker";

const ORIGIN = "https://app.nightloch.com";
const PHONE_ID = "pocket-phone";
const PHONE_KEY = "pocket-signing-key";
const PARTNER = "sam@example.com";
const START = Date.parse(heartbeat.timestamp) / 1000;
const MINUTE = 60;
const HOUR = 60 * MINUTE;
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const period = (start: number, end: number) => ({ startedAt: iso(start), endedAt: iso(end) });

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM accounts WHERE id = 2"),
    env.DB.prepare("INSERT INTO accounts (id, monitored_user_email, created_at) VALUES (2, 'alex@example.com', ?)").bind(START),
    env.DB.prepare("INSERT INTO partners (account_id, name, email) VALUES (2, 'Sam', ?)").bind(PARTNER),
    env.DB.prepare("INSERT INTO macs (id, account_id, signing_key, kind, name) VALUES (?, 2, ?, 'phone', 'Pocket')")
      .bind(PHONE_ID, PHONE_KEY),
  ]);
});

function setup() {
  let now = START;
  const sent: EmailMessage[] = [];
  const worker = createWorker({
    clock: { now: () => new Date(now * 1000) },
    mailSender: { async send(message) { sent.push(message); } },
    onionooFetcher: async () => '{"relays":[]}',
  });
  const settings = { ...env, DASHBOARD_ONLY_SIGNALS: "heartbeat_gap" };
  const request = (path: string, init?: RequestInit) =>
    worker.fetch(new Request(new URL(path, ORIGIN), init), settings);

  async function checkIn(payload: object, receivedAt: number, path = "/v1/heartbeat", signedAt = Math.floor(receivedAt)) {
    now = receivedAt;
    const body = JSON.stringify(payload);
    return request(path, {
      method: "POST", body,
      headers: {
        "X-Nightloch-Mac-Id": PHONE_ID,
        "X-Nightloch-Timestamp": String(signedAt),
        "X-Nightloch-Signature": await signPayload(PHONE_KEY, signedAt, body, PHONE_ID),
      },
    });
  }

  async function dashboard() {
    const form = (path: string, fields: Record<string, string>) =>
      request(path, { method: "POST", body: new URLSearchParams(fields) });
    expect((await form("/login", { email: PARTNER })).status).toBe(200);
    const token = sent.pop()!.text.match(/\/auth\?token=([a-f0-9]{64})/)![1];
    const login = await form("/auth", { token });
    expect(login.status).toBe(303);
    const cookie = login.headers.get("Set-Cookie")!.split(";")[0];
    const page = await request("/accounts/2/dashboard", { headers: { Cookie: cookie } });
    expect(page.status).toBe(200);
    return page.text();
  }

  function cron(at: number) {
    now = at;
    return worker.scheduled({ cron: "* * * * *" } as ScheduledController, settings);
  }

  return { checkIn, cron, dashboard, sent };
}

it("records three hours offline under Other detections when Nightloch kept running", async () => {
  const { checkIn, cron, dashboard, sent } = setup();
  expect((await checkIn(heartbeat, START)).status).toBe(200);
  await cron(START + 31 * MINUTE);
  expect((await checkIn(offlineHeartbeat, START + 3 * HOUR)).status).toBe(200);
  expect((await checkIn(offlineHeartbeat, START + 3 * HOUR)).status).toBe(200);
  expect(sent).toEqual([]);
  const [conversation, other] = (await dashboard()).split("<h2>Other detections</h2>");
  expect(conversation).toContain("Nothing recorded.");
  expect(other.match(/Offline Gap/g)).toHaveLength(1);
  expect(other).toContain("The Phone was offline and Nightloch kept running");
  expect(other).not.toContain("Mac was offline");
  expect(other).toContain("Offline 2.9h");
  expect(other).toContain("Unexplained 0.0h");
});

it("counts the first heartbeat slot only once in an hour of Phone silence", async () => {
  const { checkIn, cron, dashboard } = setup();
  expect((await checkIn(heartbeat, START)).status).toBe(200);
  await cron(START + HOUR);
  const page = await dashboard();
  const coverage = page.match(/Awake about ([\d.]+)h<br>Asleep or off ([\d.]+)h<br><span class="bad">Unexplained ([\d.]+)h/);
  expect(coverage).not.toBeNull();
  expect(coverage!.slice(1).reduce((total, hours) => total + Number(hours), 0)).toBeLessThanOrEqual(1);
});

it.each([undefined, true])("lets the fresh recovery Heartbeat explain silence after a queued admin observation (marker: %s)", async (marker) => {
  const { checkIn, dashboard } = setup();
  expect((await checkIn(heartbeat, START)).status).toBe(200);
  const recovery = START + 3 * HOUR;
  const oldActivation = {
    ...heartbeat, timestamp: iso(marker ? recovery : START + MINUTE), deviceAdminEnabled: true,
    deviceAdminObservationOnly: marker,
  };
  expect((await checkIn(oldActivation, recovery)).status).toBe(200);
  expect((await checkIn(offlineHeartbeat, recovery + 1)).status).toBe(200);
  const page = await dashboard();
  expect(page).toContain("Offline Gap<br>");
  expect(page).not.toContain('Heartbeat Gap<br><span class="muted">Heartbeats stopped</span>');
});

it("does not explain a silence when a Monitored User stop falls inside it but after a slow recovery signature", async () => {
  const { checkIn, dashboard } = setup();
  const end = START + 3 * HOUR;
  // The Phone clock was set back by the largest skew the server still accepts.
  const signedAt = end - 300;
  const gapHistory = {
    poweredOff: [{ startedAt: iso(START), endedAt: iso(signedAt) }],
    offline: [],
    running: [],
    stops: [{ timestamp: iso(end - MINUTE), reason: "user" }],
  };

  expect((await checkIn(heartbeat, START)).status).toBe(200);
  expect((await checkIn({ ...heartbeat, timestamp: iso(signedAt), gapHistory }, end, "/v1/heartbeat", signedAt)).status).toBe(200);

  const page = await dashboard();
  expect(page).toContain("Nightloch was stopped by the Monitored User");
  expect(page).toContain("Unexplained 2.9h");
  expect(page).toContain("Asleep or off 0.0h");
});

it("counts a night switched off as explained Coverage, including the Phone's 30-minute allowance", async () => {
  const { checkIn, dashboard } = setup();
  const end = START + 8 * HOUR;
  const gapHistory = { poweredOff: [period(START + 20 * MINUTE, end - 10 * MINUTE)], offline: [], running: [], stops: [] };
  expect((await checkIn(heartbeat, START)).status).toBe(200);
  // Recovery between cron runs must explain the same silence.
  expect((await checkIn({ ...heartbeat, timestamp: iso(end), gapHistory }, end)).status).toBe(200);
  const page = await dashboard();
  expect(page).toContain("Nothing recorded.");
  expect(page).toContain("Asleep or off 7.9h");
  expect(page).toContain("Unexplained 0.0h");
});

it.each([
  ["user", "Nightloch was stopped by the Monitored User"],
  ["android", "Android stopped Nightloch"],
] as const)("keeps a %s stop unexplained through both an offline stretch and a restart", async (reason, detail) => {
  const { checkIn, cron, dashboard, sent } = setup();
  const end = START + 3 * HOUR;
  const gapHistory: PhoneGapHistory = {
    poweredOff: [period(START + HOUR, end - MINUTE)],
    offline: [period(START, end)],
    running: [period(START, START + HOUR), period(end - MINUTE, end)],
    stops: [{ timestamp: iso(START + 15 * MINUTE), reason }],
  };
  expect((await checkIn(heartbeat, START)).status).toBe(200);
  await cron(START + 31 * MINUTE);
  expect((await checkIn({ ...heartbeat, timestamp: iso(end), gapHistory }, end)).status).toBe(200);
  expect(sent).toEqual([]);
  const page = await dashboard();
  expect(page).toContain("Heartbeat Gap<br>");
  expect(page).toContain(detail);
  expect(page).toContain("We talked about this");
  expect(page).toContain("Unexplained 2.9h");
  expect(page).not.toContain("Other detections");
});

it("keeps a stop by the Monitored User unexplained even when switched-off time alone covers the silence", async () => {
  const { checkIn, dashboard } = setup();
  const end = START + 8 * HOUR;
  const gapHistory: PhoneGapHistory = {
    poweredOff: [period(START + 5 * MINUTE, end - MINUTE)],
    offline: [],
    running: [period(START, START + MINUTE), period(end - MINUTE, end)],
    stops: [{ timestamp: iso(START + MINUTE), reason: "user" }],
  };
  expect((await checkIn(heartbeat, START)).status).toBe(200);
  expect((await checkIn({ ...heartbeat, timestamp: iso(end), gapHistory }, end)).status).toBe(200);
  const page = await dashboard();
  expect(page).toContain("Nightloch was stopped by the Monitored User");
  expect(page).toContain("Asleep or off 0.0h");
  expect(page).toContain("Unexplained 7.9h");
});

it.each([
  ["there is no evidence", undefined],
  ["offline time lacks evidence that Nightloch kept running", { ...offlineHeartbeat.gapHistory, running: [] }],
  ["Nightloch restarted while the Phone was still on", {
    ...offlineHeartbeat.gapHistory,
    running: [period(START, START + HOUR), period(START + HOUR + MINUTE, START + 3 * HOUR)],
  }],
  ["the report leaves more than 30 minutes uncovered", {
    ...offlineHeartbeat.gapHistory,
    offline: [period(START, START + 2 * HOUR + 29 * MINUTE)],
  }],
])("keeps the silence unexplained when %s", async (_reason, gapHistory) => {
  const { checkIn, dashboard } = setup();
  expect((await checkIn(heartbeat, START)).status).toBe(200);
  expect((await checkIn({ ...offlineHeartbeat, gapHistory }, START + 3 * HOUR)).status).toBe(200);
  const page = await dashboard();
  expect(page).toContain('Heartbeat Gap<br><span class="muted">Heartbeats stopped</span>');
  expect(page).toContain("Unexplained 2.9h");
  expect(page).not.toContain("Offline Gap");
});

it("keeps the Gap open until a valid resuming Heartbeat arrives", async () => {
  const { checkIn, cron, dashboard } = setup();
  const end = START + 3 * HOUR;
  expect((await checkIn(heartbeat, START)).status).toBe(200);
  await cron(START + 31 * MINUTE);
  const gapHistory = { ...offlineHeartbeat.gapHistory, stops: [{ timestamp: iso(START + MINUTE), reason: "other" }] };
  expect((await checkIn({ ...offlineHeartbeat, gapHistory }, end)).status).toBe(400);
  expect((await dashboard()).match(/No Heartbeats from Pocket/g)).toHaveLength(1);
  expect((await checkIn(offlineHeartbeat, end)).status).toBe(200);
  expect(await dashboard()).toContain("Offline Gap");
});

it("reserves Mac sleep and wake reports for Macs", async () => {
  const { checkIn } = setup();
  expect((await checkIn(macNotice, START, "/v1/notice")).status).toBe(403);
  expect((await checkIn(macWake, START, "/v1/wake")).status).toBe(403);
});

it("keeps adjacent running stretches distinct when Nightloch restarted offline", async () => {
  const { checkIn, dashboard } = setup();
  const end = START + 3 * HOUR;
  const restart = START + HOUR;
  const gapHistory: PhoneGapHistory = {
    ...offlineHeartbeat.gapHistory,
    running: [period(START, restart), period(restart, end)],
  };

  expect((await checkIn(heartbeat, START)).status).toBe(200);
  expect((await checkIn({ ...offlineHeartbeat, gapHistory }, end)).status).toBe(200);

  const page = await dashboard();
  expect(page).toContain("Unexplained 2.9h");
  expect(page).not.toContain("Offline Gap");
});

it("explains continuous offline running when the Phone clock is 15 seconds ahead", async () => {
  const { checkIn, dashboard } = setup();
  const end = START + 3 * HOUR;
  const offset = 15;
  const gapHistory = {
    poweredOff: [],
    offline: [period(START + offset + 1, end + offset)],
    running: [period(START + offset, end + offset)],
    stops: [],
  };
  expect((await checkIn(
    { ...heartbeat, timestamp: iso(START + offset) },
    START, "/v1/heartbeat", START + offset,
  )).status).toBe(200);
  expect((await checkIn(
    { ...offlineHeartbeat, timestamp: iso(end + offset), gapHistory },
    end, "/v1/heartbeat", end + offset,
  )).status).toBe(200);
  expect(await dashboard()).toContain("Offline Gap<br>");
});

it.each([
  ["user", "Nightloch was stopped by the Monitored User"],
  ["android", "Android stopped Nightloch"],
] as const)("attributes a %s stop earlier in the recovery second", async (reason, detail) => {
  const { checkIn, dashboard } = setup();
  const end = START + 3 * HOUR;
  const gapHistory: PhoneGapHistory = {
    poweredOff: [],
    offline: [],
    running: [period(START, end + 0.125), period(end + 0.25, end + 0.5)],
    stops: [{ timestamp: iso(end + 0.125), reason }],
  };
  expect((await checkIn(heartbeat, START)).status).toBe(200);
  expect((await checkIn(
    { ...offlineHeartbeat, timestamp: iso(end + 0.5), gapHistory },
    end + 0.75,
  )).status).toBe(200);
  expect(await dashboard()).toContain(detail);
});

it("explains continuous offline running when recovery takes two seconds to arrive", async () => {
  const { checkIn, dashboard } = setup();
  const signedAt = START + 3 * HOUR;
  const gapHistory = {
    poweredOff: [],
    offline: [period(START + 1, signedAt)],
    running: [period(START, signedAt)],
    stops: [],
  };
  expect((await checkIn(heartbeat, START)).status).toBe(200);
  expect((await checkIn(
    { ...offlineHeartbeat, timestamp: iso(signedAt), gapHistory },
    signedAt + 2, "/v1/heartbeat", signedAt,
  )).status).toBe(200);
  expect(await dashboard()).toContain("Offline Gap<br>");
});
