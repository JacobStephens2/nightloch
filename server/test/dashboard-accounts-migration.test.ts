import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto";
import { EmailMessage } from "../src/types";
import { createWorker } from "../src/worker";

const ORIGIN = "https://app.nightloch.com";
const NOW = new Date("2026-12-15T01:00:00Z");
const NOW_SEC = NOW.getTime() / 1000;
const legacySession = "a".repeat(64);
const legacyEmail = "legacy@example.com";
const secondPartner = "pat@example.com";
const mail: EmailMessage[] = [];
const worker = createWorker({
  clock: { now: () => NOW },
  mailSender: { async send(message) { mail.push(message); } },
  onionooFetcher: async () => JSON.stringify({ relays: [] }),
});

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(0, 12));
  await env.DB.prepare("INSERT INTO partners (name, email) VALUES (?, ?)")
    .bind("Legacy Partner", "\tLegacy@Example.com\n").run();
  await env.DB.prepare("INSERT INTO sessions (session_hash, email, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(legacySession), legacyEmail, NOW_SEC - 60, NOW_SEC + 3600).run();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO accounts (id, monitored_user_email, created_at) VALUES (2, 'jamie@example.com', ?)").bind(NOW_SEC),
    env.DB.prepare("INSERT INTO partners (account_id, name, email) VALUES (2, 'Pat', ?)").bind(secondPartner),
  ]);
});

async function dashboardAfterSignIn(email: string): Promise<Response> {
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
  return worker.fetch(new Request(new URL(signIn.headers.get("Location")!, ORIGIN), {
    headers: { Cookie: signIn.headers.get("Set-Cookie")!.split(";")[0] },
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

it("produces Coverage for the second Account's Dashboard", async () => {
  await env.DB.batch(Array.from({ length: 12 }, (_, i) =>
    env.DB.prepare(`INSERT INTO heartbeats (account_id, mac_name, serial, uptime_seconds, received_at, monitors_json, active_detections_json)
      VALUES (2, 'Jamie Mac', 'serial-2', 3600, ?, '{}', '[]')`).bind(NOW_SEC - 60 * (i + 1))));
  await worker.scheduled({} as ScheduledController, env);
  const page = await dashboardAfterSignIn(secondPartner);
  expect(await page.text()).toContain("Awake about 0.2h");
});

it("closes stale Episodes for the second Account's Dashboard", async () => {
  await env.DB.prepare(`INSERT INTO episodes (account_id, mac_name, signal, subject, started_at, last_seen_at)
    VALUES (2, 'Jamie Mac', 'tor_process', 'Historical detection', ?, ?)`).bind(NOW_SEC - 3600, NOW_SEC - 3600).run();
  await worker.scheduled({} as ScheduledController, env);
  const page = await dashboardAfterSignIn(secondPartner);
  expect(await page.text()).toContain("We talked about this");
});
