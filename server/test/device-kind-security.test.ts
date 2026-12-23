import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, expect, it } from "vitest";
import heartbeat from "../../contracts/heartbeat.json";
import phoneHeartbeat from "../../contracts/heartbeat-phone.json";
import { signPayload } from "../src/hmac";
import { EmailMessage } from "../src/types";
import { createWorker } from "../src/worker";

const ORIGIN = "https://app.nightloch.com";
const NOW = Date.parse("2026-12-15T15:00:00Z");
const MONITORED = "alex@example.com";
const PARTNER = "sam@example.com";
const OTHER_PARTNER = "jo@example.com";
const FIRST_PARTNER = "pat@example.com";
const DASHBOARD = "/accounts/2/dashboard";
const ENROLLMENT_FORM = `${DASHBOARD}/enrollment-code`;
const MAC_NAME = "Workshop Mac";

function setup() {
  let now = NOW;
  const sent: EmailMessage[] = [];
  const worker = createWorker({
    clock: { now: () => new Date(now) },
    onionooFetcher: async () => '{"relays":[]}',
    mailSender: {
      async send(message) {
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
  async function signIn(email: string, prefix = "") {
    expect((await post(`${prefix}/login`, { email })).status).toBe(200);
    const token = sent.pop()!.text.match(/\/auth\?token=([a-f0-9]{64})/)![1];
    const response = await post(`${prefix}/auth`, { token });
    expect(response.status).toBe(303);
    return response.headers.get("Set-Cookie")!.split(";")[0];
  }
  async function generateCode(cookie: string) {
    const response = await post(ENROLLMENT_FORM, {}, cookie);
    expect(response.status).toBe(200);
    const code = (await response.text()).match(/<pre>([a-f0-9]{64})<\/pre>/)?.[1];
    expect(code).toBeDefined();
    return code!;
  }
  function rawEnroll(body: unknown) {
    return request("/v1/enroll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  function enroll(code: string, macName = MAC_NAME, kind?: string) {
    return rawEnroll({ code, macName, kind });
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
  return { advance, checkIn, dashboard, enroll, generateCode, post, rawEnroll, scheduled, sent, signIn };
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    ...["enrollment_codes", "heartbeats", "sessions", "login_tokens", "sent_emails",
      "mac_gap_state", "mac_coverage_rollups", "episodes", "mac_departures", "mac_monitor_states",
      "mac_power_notices", "mac_offline_periods", "account_config_baseline", "config_alerts"]
      .map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    env.DB.prepare("DELETE FROM macs WHERE id <> 'legacy'"),
    env.DB.prepare("UPDATE macs SET first_reported_at = NULL, last_heartbeat_at = NULL, last_heartbeat_mac_name = NULL WHERE id = 'legacy'"),
    env.DB.prepare("INSERT OR IGNORE INTO accounts (id, monitored_user_email, created_at) VALUES (2, ?, ?)").bind(MONITORED, NOW / 1000),
    env.DB.prepare("INSERT OR REPLACE INTO partners (account_id, name, email, active) VALUES (1, 'Pat', ?, 1), (2, 'Sam', ?, 1), (2, 'Jo', ?, 1)")
      .bind(FIRST_PARTNER, PARTNER, OTHER_PARTNER),
  ]);
});

it("rejects every non-allowlist enrollment kind without burning the code or emailing Partners", async () => {
  const { enroll, generateCode, rawEnroll, sent, signIn } = setup();
  const owner = await signIn(MONITORED);
  const code = await generateCode(owner);
  const badKinds: unknown[] = [null, "Phone", "PHONE", " phone", "phone ", "mac ", "", 0, 1, true, false, [], {}, "phone\u0000", "tablet"];
  for (const kind of badKinds) {
    const response = await rawEnroll({ code, macName: "Pocket", kind });
    expect(response.status, `kind=${JSON.stringify(kind)}`).toBe(400);
    expect(await response.clone().json()).not.toHaveProperty("signingKey");
  }
  expect(sent.filter((m) => m.subject.includes("enrollment"))).toHaveLength(0);
  expect((await enroll(code, "Pocket", "phone")).status).toBe(201);
  expect(sent.filter((m) => m.subject.includes("enrollment"))).toHaveLength(1);
});

it("gives an enrolled Mac no Phone treatment from a phone-shaped Heartbeat", async () => {
  const { checkIn, enroll, generateCode, signIn } = setup();
  const owner = await signIn(MONITORED);
  const mac = await (await enroll(await generateCode(owner))).json<{ macId: string; signingKey: string }>();
  // Phone contract shape: no serial, empty monitors.
  expect((await checkIn(mac.macId, mac.signingKey, { ...phoneHeartbeat, macName: MAC_NAME })).status).toBe(400);
  // Serial present but empty string is still refused for a Mac.
  expect((await checkIn(mac.macId, mac.signingKey, { ...heartbeat, macName: MAC_NAME, serial: "" })).status).toBe(400);
  // A normal Mac Heartbeat still works.
  expect((await checkIn(mac.macId, mac.signingKey, { ...heartbeat, macName: MAC_NAME })).status).toBe(200);
});

it("keeps an enrolled Phone a Phone when it sends a Mac-shaped Heartbeat", async () => {
  const { checkIn, dashboard, enroll, generateCode, signIn } = setup();
  const owner = await signIn(MONITORED);
  const phone = await (await enroll(await generateCode(owner), "Pocket", "phone"))
    .json<{ macId: string; signingKey: string }>();
  const macShaped = {
    ...heartbeat, macName: "Pocket",
    monitors: { ...(heartbeat as { monitors: object }).monitors, everAccountableRunning: false },
  };
  expect((await checkIn(phone.macId, phone.signingKey, macShaped)).status).toBe(200);
  const page = await (await dashboard(owner)).text();
  expect(page).toContain("Pocket");
  expect(page).toContain("<td>Phone</td>");
  expect(page).not.toContain("EverAccountable process: ");
  expect(page).not.toContain("is failing on Pocket");
});

it("records a Phone Heartbeat Gap when it resumes after 31 minutes between cron runs", async () => {
  const { advance, checkIn, dashboard, enroll, generateCode, signIn } = setup();
  const owner = await signIn(MONITORED);
  const phone = await (await enroll(await generateCode(owner), "Pocket", "phone"))
    .json<{ macId: string; signingKey: string }>();
  expect((await checkIn(phone.macId, phone.signingKey, phoneHeartbeat)).status).toBe(200);
  advance(31 * 60);
  // Deliberately no scheduled() call: the resuming Heartbeat itself must not hide the silence.
  const timestamp = new Date(Date.parse(phoneHeartbeat.timestamp) + 31 * 60_000).toISOString();
  expect((await checkIn(phone.macId, phone.signingKey, { ...phoneHeartbeat, timestamp })).status).toBe(200);
  const page = await (await dashboard(owner)).text();
  expect(page).toContain("Heartbeats stopped");
});

it("records no Heartbeat Gap when a Phone resumes after 29 minutes", async () => {
  const { advance, checkIn, dashboard, enroll, generateCode, signIn } = setup();
  const owner = await signIn(MONITORED);
  const phone = await (await enroll(await generateCode(owner), "Pocket", "phone"))
    .json<{ macId: string; signingKey: string }>();
  expect((await checkIn(phone.macId, phone.signingKey, phoneHeartbeat)).status).toBe(200);
  advance(29 * 60);
  expect((await checkIn(phone.macId, phone.signingKey, phoneHeartbeat)).status).toBe(200);
  const page = await (await dashboard(owner)).text();
  expect(page).not.toContain("Heartbeats stopped");
  expect(page).not.toContain("No Heartbeats from Pocket");
});

it("escapes a markup-bearing Heartbeat name on Dashboard, support, Departure and Email History pages", async () => {
  const { checkIn, dashboard, enroll, generateCode, post, signIn } = setup();
  const owner = await signIn(MONITORED);
  const partner = await signIn(PARTNER);
  const operator = await signIn(env.MONITORED_USER_EMAIL, "/operator");
  const phone = await (await enroll(await generateCode(owner), "Pocket", "phone"))
    .json<{ macId: string; signingKey: string }>();
  const evil = `Evil"><script>alert(1)</script><svg onload=alert(2)>`;
  expect((await checkIn(phone.macId, phone.signingKey, { ...phoneHeartbeat, macName: evil })).status).toBe(200);
  const pages: Record<string, string> = {
    ownerDashboard: await (await dashboard(owner)).text(),
    partnerDashboard: await (await dashboard(partner)).text(),
    operatorSupport: await (await dashboard(operator, "/operator/macs")).text(),
    emailHistory: await (await dashboard(owner, `${DASHBOARD}/emails`)).text(),
    departureConfirm: await (await post(`${DASHBOARD}/departure`, { action: "confirm", macId: phone.macId }, owner)).text(),
  };
  for (const [name, html] of Object.entries(pages)) {
    expect(html, name).not.toContain("<script>alert(1)</script>");
    expect(html, name).not.toContain("<svg onload=alert(2)>");
  }
  expect(pages.ownerDashboard).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
});

it("refuses a Phone Departure from another Account or by a Partner", async () => {
  const { checkIn, enroll, generateCode, post, sent, signIn } = setup();
  const owner = await signIn(MONITORED);
  const partner = await signIn(PARTNER);
  const otherOwner = await signIn(env.MONITORED_USER_EMAIL);
  const phone = await (await enroll(await generateCode(owner), "Pocket", "phone"))
    .json<{ macId: string; signingKey: string }>();
  expect((await checkIn(phone.macId, phone.signingKey, phoneHeartbeat)).status).toBe(200);
  const noticesBefore = sent.length;
  const crossAccount = await post("/dashboard/departure", { action: "start", macId: phone.macId }, otherOwner);
  expect(crossAccount.status).toBe(404);
  const byPartner = await post(`${DASHBOARD}/departure`, { action: "start", macId: phone.macId }, partner);
  expect(byPartner.status).toBe(403);
  expect(sent.length).toBe(noticesBefore);
  expect((await checkIn(phone.macId, phone.signingKey, phoneHeartbeat)).status).toBe(200);
});

it("emails the Phone-limit config-change Alert once, not on every cron run", async () => {
  const { advance, scheduled, sent, signIn } = setup();
  await signIn(MONITORED);
  const oldSnapshot = JSON.stringify({
    partnerEmails: [OTHER_PARTNER, PARTNER].sort(),
    monitoredUserEmail: MONITORED,
    heartbeatGapThresholdSeconds: 600,
    episodeCloseThresholdSeconds: 1800,
    secrets: { RESEND_API_KEY: { present: false, fingerprint: null } },
  });
  await env.DB.prepare(
    "INSERT INTO account_config_baseline (account_id, config_hash, snapshot_json, updated_at) VALUES (2, 'old-baseline', ?, ?)"
  ).bind(oldSnapshot, NOW / 1000).run();
  await scheduled();
  advance(60);
  await scheduled();
  advance(60);
  await scheduled();
  const alerts = sent.filter((m) => m.subject === "Accountability check-in needed (server config)");
  expect(alerts).toHaveLength(1);
  expect(alerts[0].text).toContain("Phone Heartbeat Gap threshold added: 30 minutes.");
});
