import { applyD1Migrations, env } from "cloudflare:test";
import { expect, it } from "vitest";
import { EmailMessage, Env } from "../src/types";
import { createWorker } from "../src/worker";

const ORIGIN = "https://app.nightloch.com";
const SUPPORT = "/operator/macs";
const OPERATOR = "operator@example.com";
const START = Date.parse("2026-12-15T18:00:00Z") / 1000;
const PRE_SUPPORT_MIGRATIONS = 15;
const testEnv: Env = { ...env, OPERATOR_EMAIL: OPERATOR };
const sent: EmailMessage[] = [];
const worker = createWorker({
  clock: { now: () => new Date(START * 1000) },
  mailSender: { async send(message) { sent.push(message); } },
  onionooFetcher: async () => '{"relays":[]}',
});

function request(path: string, form?: Record<string, string>, cookie?: string) {
  return worker.fetch(new Request(ORIGIN + path, {
    method: form ? "POST" : "GET",
    headers: cookie ? { Cookie: cookie } : {},
    body: form ? new URLSearchParams(form) : undefined,
    redirect: "manual",
  }), testEnv);
}

async function signIn(email: string, prefix = "") {
  const start = sent.length;
  expect((await request(prefix + "/login", { email })).status).toBe(200);
  expect(sent.slice(start).map(({ to }) => to)).toEqual([[email]]);
  const token = sent[start].text.match(/\?token=([a-f0-9]{64})/)![1];
  const response = await request(prefix + "/auth", { token });
  expect(response.status).toBe(303);
  return response.headers.get("Set-Cookie")!.split(";")[0];
}

it("does not say a migrated Mac has never sent a previously pruned Heartbeat", async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(0, PRE_SUPPORT_MIGRATIONS));
  // The old Worker already pruned the original Heartbeat and left its hourly Coverage.
  await env.DB.prepare("INSERT INTO mac_coverage_rollups (mac_name, hour_start, awake_minutes) VALUES ('Old Mac', ?, 1)")
    .bind(START - 15 * 86_400).run();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  const cookie = await signIn(OPERATOR, "/operator");
  const page = await request(SUPPORT, undefined, cookie).then(res => res.text());
  expect(page).toContain("Account 1");
  expect(page).not.toContain("No Heartbeats yet");
  expect(page).toContain("Last Heartbeat unavailable");
});
