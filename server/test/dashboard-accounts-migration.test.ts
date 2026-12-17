import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto";
import { EmailMessage } from "../src/types";
import { createWorker } from "../src/worker";

const ORIGIN = "https://app.nightloch.com";
const NOW = new Date("2026-12-14T01:00:00Z");
const NOW_SEC = NOW.getTime() / 1000;
const legacySession = "a".repeat(64);
const legacyEmail = "legacy@example.com";
const redactedAccessRequest = "Someone asked for access on nightloch.com. Their details went only to this email's recipient.";
const mail: EmailMessage[] = [];
let now = NOW;
const worker = createWorker({
  clock: { now: () => now },
  mailSender: { async send(message) { mail.push(message); } },
  onionooFetcher: async () => JSON.stringify({ relays: [] }),
});

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(0, 12));
  await env.DB.prepare("INSERT INTO partners (name, email) VALUES (?, ?)")
    .bind("Legacy Partner", "\tLegacy@Example.com\n").run();
  await env.DB.prepare("INSERT INTO sessions (session_hash, email, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(legacySession), legacyEmail, NOW_SEC - 60, NOW_SEC + 3600).run();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO heartbeats (mac_name, serial, uptime_seconds, received_at, monitors_json, active_detections_json)
       VALUES ('Legacy Mac', 'serial-1', 3600, ?, '{}', '[]')`
    ).bind(NOW_SEC - 60),
    env.DB.prepare("INSERT INTO coverage_rollups (mac_name, hour_start, awake_minutes) VALUES ('Legacy Mac', ?, 12)")
      .bind(NOW_SEC - 3600),
    env.DB.prepare("INSERT INTO report_state (id, last_sent_week_key, sent_at) VALUES (1, '2026-12-13', ?)").bind(NOW_SEC),
    env.DB.prepare(
      `INSERT INTO sent_emails (sent_at, to_json, cc_json, subject, text)
       VALUES (?, '["legacy@example.com"]', '[]', 'Nightloch access request', ?),
              (?, '["legacy@example.com"]', '[]', 'Nightloch access request', 'Account-owned message')`
    ).bind(NOW_SEC, redactedAccessRequest, NOW_SEC),
  ]);
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

async function signIn(email: string) {
  const start = mail.length;
  const login = await worker.fetch(new Request(ORIGIN + "/login", {
    method: "POST", body: new URLSearchParams({ email }),
  }), env);
  expect(login.status).toBe(200);
  const message = mail.slice(start).find(({ to, text }) => to.includes(email) && text.includes("/auth?token="));
  const token = message?.text.match(/\/auth\?token=([a-f0-9]{64})/)?.[1];
  expect(token, `sign-in link for ${email}`).toBeDefined();
  const signIn = await worker.fetch(new Request(ORIGIN + "/auth", {
    method: "POST", body: new URLSearchParams({ token: token! }), redirect: "manual",
  }), env);
  expect(signIn.status).toBe(303);
  return { dashboard: signIn.headers.get("Location")!, cookie: signIn.headers.get("Set-Cookie")!.split(";")[0] };
}

async function dashboardAfterSignIn(email: string): Promise<Response> {
  const { dashboard, cookie } = await signIn(email);
  return worker.fetch(new Request(new URL(dashboard, ORIGIN), {
    headers: { Cookie: cookie },
    redirect: "manual",
  }), env);
}

it("preserves an existing Account #1 Partner session with a legacy address", async () => {
  const page = await worker.fetch(new Request(ORIGIN + "/dashboard", {
    headers: { Cookie: "nl_session=" + legacySession },
    redirect: "manual",
  }), env);
  expect(page.status).toBe(200);
});

it("issues a usable sign-in link for a Partner with a legacy address", async () => {
  const page = await dashboardAfterSignIn(legacyEmail);
  expect(await page.text()).toContain("Legacy Partner");
});

it("preserves existing Coverage on Account #1's Dashboard", async () => {
  const page = await dashboardAfterSignIn(legacyEmail);
  expect(await page.text()).toContain("Awake about 0.2h");
});

it("does not resend Account #1's weekly Report after migration", async () => {
  const start = mail.length;
  await worker.scheduled({} as ScheduledController, env);
  expect(mail.slice(start).map(({ subject }) => subject)).not.toContain("Weekly Accountability Report (2026-12-13)");
});

it("preserves pre-upgrade Access Request Email History when Account #1 departs", async () => {
  const { cookie } = await signIn(env.MONITORED_USER_EMAIL!);
  const departure = await worker.fetch(new Request(ORIGIN + "/dashboard/account-departure", {
    method: "POST", body: new URLSearchParams({ action: "start" }), headers: { Cookie: cookie },
  }), env);
  expect(departure.status).toBe(303);
  now = new Date(NOW.getTime() + 7 * 86_400_000);
  await worker.scheduled({} as ScheduledController, env);
  const { results } = await env.DB.prepare(
    "SELECT account_id, text FROM sent_emails WHERE subject = 'Nightloch access request'"
  ).all();
  expect(results).toEqual([{ account_id: 0, text: redactedAccessRequest }]);
});
