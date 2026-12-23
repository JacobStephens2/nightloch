import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, expect, it } from "vitest";
import phoneEnrollment from "../../contracts/enrollment-phone.json";
import heartbeat from "../../contracts/heartbeat.json";
import phoneHeartbeat from "../../contracts/heartbeat-phone.json";
import { signPayload } from "../src/hmac";
import { EmailMessage } from "../src/types";
import { createWorker } from "../src/worker";

const ORIGIN = "https://app.nightloch.com";
const NOW = Date.parse("2026-12-15T15:00:00Z");
const WEEK = 7 * 86_400;
const MONITORED = "alex@example.com";
const PARTNER = "sam@example.com";
const OTHER_PARTNER = "jo@example.com";
const FIRST_PARTNER = "pat@example.com";
const DASHBOARD = "/accounts/2/dashboard";
const ENROLLMENT_FORM = `${DASHBOARD}/enrollment-code`;
const MAC_NAME = "Workshop Mac";
const LABEL = "EverAccountable accessibility service";

function setup(deliver?: (message: EmailMessage) => Promise<void>) {
  let now = NOW;
  const sent: EmailMessage[] = [];
  const worker = createWorker({
    clock: { now: () => new Date(now) },
    onionooFetcher: async () => '{"relays":[]}',
    mailSender: {
      async send(message) {
        await deliver?.(message);
        sent.push(message);
      },
    },
  });
  function request(path: string, init?: RequestInit) {
    return worker.fetch(new Request(new URL(path, ORIGIN), init), env);
  }
  function post(path: string, form: Record<string, string>, cookie?: string) {
    return request(path, {
      method: "POST",
      headers: cookie ? { Cookie: cookie } : {},
      body: new URLSearchParams(form),
    });
  }
  async function signIn(email: string) {
    expect((await post("/login", { email })).status).toBe(200);
    const token = sent.pop()!.text.match(/\/auth\?token=([a-f0-9]{64})/)![1];
    const response = await post("/auth", { token });
    expect(response.status).toBe(303);
    return response.headers.get("Set-Cookie")!.split(";")[0];
  }
  async function generateCode(cookie: string) {
    const response = await post(ENROLLMENT_FORM, {}, cookie);
    expect(response.status).toBe(200);
    return (await response.text()).match(/<pre>([a-f0-9]{64})<\/pre>/)![1];
  }
  function enroll(code: string, macName = MAC_NAME, kind?: string) {
    return request("/v1/enroll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, macName, kind }),
    });
  }
  async function checkIn(macId: string, key: string, payload: object) {
    const sec = Math.floor(now / 1000);
    const body = JSON.stringify(payload);
    return request("/v1/heartbeat", {
      method: "POST",
      headers: {
        "X-Nightloch-Mac-Id": macId,
        "X-Nightloch-Timestamp": String(sec),
        "X-Nightloch-Signature": await signPayload(key, sec, body, macId),
      },
      body,
    });
  }
  const dashboard = (cookie: string, path = DASHBOARD) => request(path, { headers: { Cookie: cookie } });
  function advance(seconds: number) {
    now += seconds * 1000;
  }
  const scheduled = () => worker.scheduled({ cron: "* * * * *" } as ScheduledController, env);
  return { advance, checkIn, dashboard, enroll, generateCode, post, scheduled, sent, signIn };
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    ...["phone_monitor_alerts", "enrollment_codes", "heartbeats", "sessions", "login_tokens", "sent_emails",
      "mac_monitor_states", "mac_gap_state", "mac_coverage_rollups", "episodes", "mac_departures",
      "account_departures", "mac_power_notices"]
      .map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    env.DB.prepare("DELETE FROM macs WHERE id <> 'legacy'"),
    env.DB.prepare("INSERT OR IGNORE INTO macs (id, account_id) VALUES ('legacy', 1)"),
    env.DB.prepare("UPDATE macs SET first_reported_at = NULL, last_heartbeat_at = NULL, last_heartbeat_mac_name = NULL WHERE id = 'legacy'"),
    env.DB.prepare("INSERT OR IGNORE INTO accounts (id, monitored_user_email, created_at) VALUES (2, ?, ?)").bind(MONITORED, NOW / 1000),
    env.DB.prepare("DELETE FROM partners WHERE account_id = 2"),
    env.DB.prepare("INSERT OR REPLACE INTO partners (account_id, name, email, active) VALUES (1, 'Pat', ?, 1), (2, 'Sam', ?, 1), (2, 'Jo', ?, 1)")
      .bind(FIRST_PARTNER, PARTNER, OTHER_PARTNER),
  ]);
});

async function enrollPhone(s: ReturnType<typeof setup>) {
  const owner = await s.signIn(MONITORED);
  const response = await s.enroll(await s.generateCode(owner), phoneEnrollment.macName, phoneEnrollment.kind);
  expect(response.status).toBe(201);
  const { macId, signingKey } = await response.json<{ macId: string; signingKey: string }>();
  const beat = (monitors: object) => s.checkIn(macId, signingKey, { ...phoneHeartbeat, monitors });
  return { owner, macId, signingKey, beat };
}

function reading(healthy: boolean, at: number) {
  return { everAccountableAccessibilityEnabled: { healthy, changedAt: new Date(at).toISOString() } };
}

async function queuedAlerts(macId?: string): Promise<number> {
  const row = await (macId
    ? env.DB.prepare("SELECT COUNT(*) AS count FROM phone_monitor_alerts WHERE mac_id = ?").bind(macId)
    : env.DB.prepare("SELECT COUNT(*) AS count FROM phone_monitor_alerts")
  ).first<{ count: number }>();
  return row!.count;
}

/** Drive one EverAccountable check into a qualifying outage whose email stays queued by failing sends. */
async function queueOutage(s: ReturnType<typeof setup>, beat: (m: object) => Promise<Response>) {
  expect((await beat(reading(true, NOW))).status).toBe(200);
  s.sent.length = 0;
  s.advance(60);
  const stoppedAt = NOW + 60_000;
  s.advance(11 * 60);
  expect((await beat(reading(false, stoppedAt))).status).toBe(200);
  expect((await beat(reading(false, stoppedAt))).status).toBe(200);
}

function failOutageSends(message: EmailMessage) {
  if (message.text.includes("stopped or became unhealthy")) {
    throw new Error("temporary mail failure");
  }
}

it("delivers a retried Phone outage Alert only to the owning Account and shows it only there", async () => {
  let failing = true;
  const s = setup(async (message) => {
    if (failing) failOutageSends(message);
  });
  const { owner, beat } = await enrollPhone(s);
  const firstAccountPartner = await s.signIn(FIRST_PARTNER);
  await queueOutage(s, beat);
  expect(s.sent.filter(({ text }) => text.includes("stopped"))).toHaveLength(0);

  failing = false;
  s.advance(6 * 60);
  await s.scheduled();
  const delivered = s.sent.filter(({ text }) => text.includes(`${LABEL} stopped`));
  expect(delivered).toHaveLength(1);
  expect(delivered[0].to).toEqual([PARTNER, OTHER_PARTNER]);
  expect(delivered[0].cc).toEqual([MONITORED]);
  expect(s.sent.some(({ to, cc }) => to.includes(FIRST_PARTNER) || cc.includes(FIRST_PARTNER))).toBe(false);

  expect(await (await s.dashboard(owner)).text()).toContain(`${LABEL} is failing on Pocket`);
  const otherAccount = await (await s.dashboard(firstAccountPartner, "/dashboard")).text();
  expect(otherAccount).not.toContain("Pocket");
  expect(otherAccount).not.toContain(LABEL);
});

it("physically deletes queued Phone Alerts when the Device Departure completes", async () => {
  const s = setup(failOutageSends);
  const { owner, macId, signingKey, beat } = await enrollPhone(s);
  await queueOutage(s, beat);
  expect(await queuedAlerts(macId)).toBe(1);

  expect((await s.post(`${DASHBOARD}/departure`, { action: "start", macId }, owner)).status).toBe(303);
  s.advance(WEEK);
  await s.scheduled();

  expect((await s.checkIn(macId, signingKey, { ...phoneHeartbeat, monitors: reading(true, NOW) })).status).toBe(401);
  expect(await queuedAlerts(macId)).toBe(0);
  expect(s.sent.filter(({ text }) => text.includes(`${LABEL} stopped`))).toHaveLength(0);
});

it("physically deletes queued Phone Alerts in the same delete as the Account row", async () => {
  const s = setup(failOutageSends);
  const { macId, beat } = await enrollPhone(s);
  await queueOutage(s, beat);
  expect(await queuedAlerts(macId)).toBe(1);

  // The exact statement completeAccountDeparture runs; no cron delivery runs in between.
  await env.DB.prepare("DELETE FROM accounts WHERE id = 2").run();
  expect(await queuedAlerts(macId)).toBe(0);
});

it("gives a Mac no Phone Episode or Alert from Phone-shaped monitors", async () => {
  const s = setup();
  const owner = await s.signIn(MONITORED);
  const mac = await (await s.enroll(await s.generateCode(owner))).json<{ macId: string; signingKey: string }>();
  s.sent.length = 0;
  const monitors = {
    ...(heartbeat as { monitors: object }).monitors,
    everAccountableAccessibilityEnabled: { healthy: false, changedAt: new Date(NOW - 12 * 60_000).toISOString() },
    everAccountableInstalled: { healthy: false, changedAt: new Date(NOW - 12 * 60_000).toISOString() },
    nightlochBatteryExempt: false,
    separateSpacePresent: true,
  };
  expect((await s.checkIn(mac.macId, mac.signingKey, { ...heartbeat, macName: MAC_NAME, monitors })).status).toBe(200);

  expect(s.sent.filter(({ text }) => text.includes(LABEL))).toHaveLength(0);
  expect(await queuedAlerts()).toBe(0);
  const page = await (await s.dashboard(owner)).text();
  expect(page).not.toContain(`<td>${LABEL}</td>`);
  expect(page).not.toContain("Separate space detected");
});
