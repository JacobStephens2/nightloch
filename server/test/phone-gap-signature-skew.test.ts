import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, expect, it } from "vitest";
import heartbeat from "../../contracts/heartbeat-phone.json";
import { signPayload } from "../src/hmac";
import { EmailMessage } from "../src/types";
import { createWorker } from "../src/worker";

const ORIGIN = "https://app.nightloch.com";
const PHONE_ID = "skew-phone";
const PHONE_KEY = "skew-signing-key";
const PARTNER = "skew-partner@example.com";
const ACCOUNT_ID = 95;
const START = Date.parse(heartbeat.timestamp) / 1000;
const MINUTE = 60;
const HOUR = 60 * MINUTE;
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM accounts WHERE id = ?").bind(ACCOUNT_ID),
    env.DB.prepare("INSERT INTO accounts (id, monitored_user_email, created_at) VALUES (?, 'skew-alex@example.com', ?)").bind(ACCOUNT_ID, START),
    env.DB.prepare("INSERT INTO partners (account_id, name, email) VALUES (?, 'Skew Sam', ?)").bind(ACCOUNT_ID, PARTNER),
    env.DB.prepare("INSERT INTO macs (id, account_id, signing_key, kind, name) VALUES (?, ?, ?, 'phone', 'Pocket')")
      .bind(PHONE_ID, ACCOUNT_ID, PHONE_KEY),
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

  async function checkIn(payload: object, receivedAt: number, signedAt = Math.floor(receivedAt)) {
    now = receivedAt;
    const body = JSON.stringify(payload);
    return request("/v1/heartbeat", {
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
    const page = await request(`/accounts/${ACCOUNT_ID}/dashboard`, { headers: { Cookie: cookie } });
    expect(page.status).toBe(200);
    return page.text();
  }

  return { checkIn, dashboard };
}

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
  expect((await checkIn({ ...heartbeat, timestamp: iso(signedAt), gapHistory }, end, signedAt)).status).toBe(200);

  const page = await dashboard();
  expect(page).toContain("Nightloch was stopped by the Monitored User");
  expect(page).toContain("Unexplained 3.0h");
  expect(page).not.toContain("Asleep or off 3.0h");
});
