import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, expect, it } from "vitest";
import { sha256Hex } from "../src/crypto";
import { EmailMessage } from "../src/types";
import { createWorker } from "../src/worker";

const ORIGIN = "https://app.nightloch.com";
const NOW = new Date("2026-12-15T01:00:00Z");
const NOW_SEC = NOW.getTime() / 1000;
const legacySession = "a".repeat(64);
const accountTwoSession = "b".repeat(64);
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
    .bind(await sha256Hex(legacySession), "legacy@example.com", NOW_SEC - 60, NOW_SEC + 3600).run();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

it("preserves an existing Account #1 Partner session and sends their next sign-in link", async () => {
  const page = await worker.fetch(new Request(ORIGIN + "/dashboard", {
    headers: { Cookie: "nl_session=" + legacySession },
    redirect: "manual",
  }), env);
  expect.soft(page.status).toBe(200);

  await worker.fetch(new Request(ORIGIN + "/login", {
    method: "POST", body: new URLSearchParams({ email: "legacy@example.com" }),
  }), env);
  expect(mail.map(({ to }) => to)).toContainEqual(["legacy@example.com"]);
});

it("produces Coverage and closes stale Episodes for the second Account's Dashboard", async () => {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO accounts (id, monitored_user_email, created_at) VALUES (2, 'jamie@example.com', ?)").bind(NOW_SEC),
    env.DB.prepare("INSERT INTO partners (account_id, name, email) VALUES (2, 'Pat', 'pat@example.com')"),
    env.DB.prepare(`INSERT INTO episodes (account_id, mac_name, signal, subject, started_at, last_seen_at)
      VALUES (2, 'Jamie Mac', 'tor_process', 'Historical detection', ?, ?)`).bind(NOW_SEC - 3600, NOW_SEC - 3600),
    env.DB.prepare("INSERT INTO sessions (session_hash, account_id, email, created_at, expires_at) VALUES (?, 2, 'pat@example.com', ?, ?)")
      .bind(await sha256Hex(accountTwoSession), NOW_SEC - 60, NOW_SEC + 3600),
    ...Array.from({ length: 12 }, (_, i) =>
      env.DB.prepare(`INSERT INTO heartbeats (account_id, mac_name, serial, uptime_seconds, received_at, monitors_json, active_detections_json)
        VALUES (2, 'Jamie Mac', 'serial-2', 3600, ?, '{}', '[]')`).bind(NOW_SEC - 60 * (i + 1))),
  ]);
  await worker.scheduled({} as ScheduledController, env);

  const page = await worker.fetch(new Request(ORIGIN + "/accounts/2/dashboard", {
    headers: { Cookie: "nl_session_2=" + accountTwoSession },
    redirect: "manual",
  }), env);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain("Jamie Mac");
  expect.soft(html.includes("Awake about 0.2h")).toBe(true);
  expect(html).toContain("We talked about this");
});
