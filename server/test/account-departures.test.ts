import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, expect, it } from "vitest";
import heartbeat from "../../contracts/heartbeat.json";
import { signPayload } from "../src/hmac";
import { EmailMessage } from "../src/types";
import { createWorker } from "../src/worker";

const ORIGIN = "https://app.nightloch.com";
const NOW = Date.parse("2026-12-16T18:30:00Z") / 1000;
const WEEK = 7 * 86_400;
const MONITORED_USER = "alex@example.com";
const PARTNER = "sam@example.com";
const LEGACY_PARTNER = "pat@example.com";
const OPERATOR = "monitored@example.com";
const MAC = "workshop";
const KEY = "workshop-key";
const DASHBOARD = "/accounts/2/dashboard";
const DEPARTURE = `${DASHBOARD}/account-departure`;
const SUBJECT = "Nightloch: Account Departure";

function setup(deliver?: (message: EmailMessage) => Promise<void>, operatorEmail: string | null = OPERATOR) {
  let now = NOW;
  const sent: EmailMessage[] = [];
  const settings = { ...env, MONITORED_USER_EMAIL: OPERATOR, OPERATOR_EMAIL: operatorEmail ?? undefined };
  const worker = createWorker({
    clock: { now: () => new Date(now * 1000) },
    onionooFetcher: async () => '{"relays":[]}',
    mailSender: {
      async send(message) {
        await deliver?.(message);
        sent.push(message);
      },
    },
  });
  function request(path: string, body?: URLSearchParams, cookie?: string) {
    return worker.fetch(new Request(new URL(path, ORIGIN), {
      method: body ? "POST" : "GET",
      body,
      headers: cookie ? { Cookie: cookie } : {},
    }), settings);
  }
  const post = (path: string, form: Record<string, string>, cookie?: string) =>
    request(path, new URLSearchParams(form), cookie);
  const change = (action: string, cookie?: string, departureId = "", path = DEPARTURE) =>
    post(path, { action, departureId }, cookie);
  const dashboard = (cookie: string, path = DASHBOARD) => request(path, undefined, cookie);
  async function tokenFor(email: string, prefix = "") {
    const count = sent.length;
    expect((await post(`${prefix}/login`, { email })).status).toBe(200);
    expect(sent).toHaveLength(count + 1);
    return sent.at(-1)!.text.match(/\/auth\?token=([a-f0-9]{64})/)![1];
  }
  async function signIn(email: string, prefix = "") {
    const token = await tokenFor(email, prefix);
    const response = await post(`${prefix}/auth`, { token });
    expect(response.status).toBe(303);
    return response.headers.get("Set-Cookie")!.split(";")[0];
  }
  async function checkIn(macId: string | null = MAC, key = KEY) {
    const body = JSON.stringify({ ...heartbeat, timestamp: new Date(now * 1000).toISOString() });
    return worker.fetch(new Request(`${ORIGIN}/v1/heartbeat`, {
      method: "POST",
      body,
      headers: {
        ...(macId === null ? {} : { "X-Nightloch-Mac-Id": macId }),
        "X-Nightloch-Timestamp": String(now),
        "X-Nightloch-Signature": await signPayload(key, now, body, macId),
      },
    }), settings);
  }
  const advance = (seconds: number) => { now += seconds; };
  const scheduled = () => worker.scheduled({ cron: "* * * * *" } as ScheduledController, settings);
  const notices = () => sent.filter(({ subject }) => subject === SUBJECT);
  return { advance, change, checkIn, dashboard, notices, post, scheduled, signIn, tokenFor, sent };
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM accounts WHERE id IN (1, 2)"),
    env.DB.prepare("DELETE FROM operator_fallback"),
    env.DB.prepare("DELETE FROM sessions WHERE is_operator = 1"),
    env.DB.prepare("DELETE FROM login_tokens WHERE is_operator = 1"),
    env.DB.prepare("INSERT INTO accounts (id, monitored_user_email, created_at) VALUES (1, ?, ?), (2, ?, ?)").bind(OPERATOR, NOW, MONITORED_USER, NOW),
    env.DB.prepare("INSERT INTO partners (account_id, name, email) VALUES (1, 'Pat', ?), (2, 'Sam', ?)").bind(LEGACY_PARTNER, PARTNER),
    env.DB.prepare("INSERT INTO macs (id, account_id) VALUES ('legacy', 1)"),
    env.DB.prepare("INSERT INTO macs (id, account_id, signing_key, name) VALUES (?, 2, ?, 'Workshop Mac')").bind(MAC, KEY),
  ]);
});

async function accountData(accountId: number): Promise<Record<string, number>> {
  const tables = [
    "access_requests", "account_departures", "accounts", "config_alerts", "account_config_baseline",
    "mac_coverage_rollups", "enrollment_codes", "episodes", "mac_gap_state", "heartbeats", "invitations",
    "login_tokens", "mac_departures", "macs", "mac_monitor_states", "mac_offline_periods", "partners",
    "mac_power_notices", "account_report_state", "sent_emails", "sessions", "mac_uninstall_state",
  ];
  const counts = await env.DB.batch<{ count: number }>(tables.map((table) =>
    env.DB.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${
      table === "accounts" ? "id" : table === "access_requests" ? "approved_account_id" : "account_id"
    } = ?`).bind(accountId)
  ));
  return Object.fromEntries(tables.map((table, i) => [table, counts[i].results[0].count]));
}

it("shows a seven-day Account Departure to both viewers and emails Partners when the Monitored User starts and cancels it", async () => {
  const { advance, change, checkIn, dashboard, notices, scheduled, signIn } = setup();
  const monitoredUserSession = await signIn(MONITORED_USER);
  const partner = await signIn(PARTNER);
  expect(await (await dashboard(monitoredUserSession)).text()).toContain("Delete Account");
  expect(await (await dashboard(partner)).text()).not.toContain("Delete Account");
  expect((await change("start", partner)).status).toBe(403);
  expect(await (await change("confirm", monitoredUserSession)).text()).toContain("Delete your Account?");

  expect((await change("start", monitoredUserSession)).status).toBe(303);
  expect(notices()).toEqual([expect.objectContaining({
    to: [PARTNER], cc: [MONITORED_USER], text: expect.stringContaining("Dec 23, 2026"),
  })]);
  const active = await (await dashboard(monitoredUserSession)).text();
  const departureId = active.match(/name="departureId" value="([^"]+)"/)![1];
  expect(active).toContain('datetime="2026-12-23T18:30:00.000Z"');
  expect(await (await dashboard(partner)).text()).toContain("Account Departure ends");
  expect((await change("cancel", partner, departureId)).status).toBe(403);
  expect((await change("cancel", monitoredUserSession, departureId)).status).toBe(303);
  expect(notices()[1]).toMatchObject({ to: [PARTNER], text: expect.stringContaining("cancelled") });
  expect(await (await dashboard(partner)).text()).not.toContain("Account Departure ends");
  advance(WEEK);
  await scheduled();
  expect((await checkIn()).status).toBe(200);
  expect(notices()).toHaveLength(2);
});

it("keeps the Account usable until Partners receive the final notice, then refuses its keys and sessions and leaves the other Account alone", async () => {
  let beforeDelete: (() => Promise<void>) | undefined;
  let attempts = 0;
  const { advance, change, checkIn, dashboard, notices, post, scheduled, signIn, tokenFor } = setup(async (message) => {
    if (message.subject !== SUBJECT || !message.text.includes("completed")) return;
    attempts++;
    await beforeDelete?.();
    if (attempts === 1) throw new Error("Temporary faux mail failure");
  });
  const monitoredUserSession = await signIn(MONITORED_USER);
  const partner = await signIn(PARTNER);
  const other = await signIn(LEGACY_PARTNER);
  beforeDelete = async () => {
    expect((await dashboard(monitoredUserSession)).status).toBe(200);
    expect((await checkIn()).status).toBe(200);
  };
  expect((await change("start", monitoredUserSession)).status).toBe(303);
  advance(WEEK - 1);
  await scheduled();
  expect(attempts).toBe(0);
  expect((await checkIn()).status).toBe(200);
  advance(1);
  await scheduled();
  expect(attempts).toBe(1);
  expect((await dashboard(partner)).status).toBe(200);
  expect((await checkIn()).status).toBe(200);

  advance(300);
  const oldLink = await tokenFor(MONITORED_USER);
  // Populate historical and pending records that cannot all be created in the same live flow.
  await env.DB.batch([
    env.DB.prepare("INSERT INTO access_requests (approved_account_id, created_at, name, email, note, emailed) VALUES (2, ?, 'Alex', ?, 'Request', 1)").bind(NOW, MONITORED_USER),
    env.DB.prepare("INSERT INTO mac_departures (id, mac_id, account_id, mac_label, ends_at, outcome, start_notified) VALUES ('old', ?, 2, 'Workshop Mac', ?, 'cancelled', 1)").bind(MAC, NOW),
    env.DB.prepare("INSERT INTO invitations (token_hash, account_id, name, email, invited_at, expires_at) VALUES ('pending-invite', 2, 'Jo', 'jo@example.com', ?, ?)").bind(NOW, NOW + 2 * WEEK),
    env.DB.prepare("INSERT INTO enrollment_codes (code_hash, account_id, expires_at) VALUES ('pending-code', 2, ?)").bind(NOW + 2 * WEEK),
    env.DB.prepare("INSERT INTO episodes (mac_id, account_id, mac_name, signal, subject, started_at, last_seen_at) VALUES (?, 2, 'Workshop Mac', 'monitor_down', 'EverAccountable', ?, ?)").bind(MAC, NOW, NOW),
    env.DB.prepare("INSERT OR REPLACE INTO mac_gap_state (mac_id, account_id, mac_name, gap_started_at) VALUES (?, 2, 'Workshop Mac', ?)").bind(MAC, NOW),
    env.DB.prepare("INSERT OR REPLACE INTO mac_power_notices (mac_id, account_id, mac_name, kind, received_at) VALUES (?, 2, 'Workshop Mac', 'sleep', ?)").bind(MAC, NOW),
    env.DB.prepare("INSERT OR REPLACE INTO mac_uninstall_state (mac_id, account_id, mac_name, uninstalled_at) VALUES (?, 2, 'Workshop Mac', ?)").bind(MAC, NOW),
    env.DB.prepare("INSERT INTO mac_offline_periods (mac_id, account_id, mac_name, started_at, ended_at, agent_started_at) VALUES (?, 2, 'Workshop Mac', ?, ?, ?)").bind(MAC, NOW, NOW + 60, NOW),
    env.DB.prepare("INSERT OR REPLACE INTO mac_coverage_rollups (mac_id, account_id, mac_name, hour_start, awake_minutes) VALUES (?, 2, 'Workshop Mac', ?, 15)").bind(MAC, NOW),
    env.DB.prepare("INSERT OR REPLACE INTO account_report_state (account_id, week_key, sent_at) VALUES (2, '2026-12-13', ?)").bind(NOW),
    env.DB.prepare("INSERT INTO config_alerts (account_id, body, email_retry_at) VALUES (2, 'Pending Alert', ?)").bind(NOW + 2 * WEEK),
  ]);
  expect(Object.entries(await accountData(2)).filter(([, count]) => count === 0)).toEqual([]);
  await scheduled();
  expect(attempts).toBe(2);
  expect(notices()).toHaveLength(2);
  expect(notices()[1]).toMatchObject({ to: [PARTNER], text: expect.stringContaining("completed") });
  for (const cookie of [monitoredUserSession, partner]) {
    expect((await dashboard(cookie)).headers.get("Location")).toBe("/login?new=1");
  }
  expect((await post("/auth", { token: oldLink })).status).toBe(400);
  expect((await checkIn()).status).toBe(401);
  expect((await checkIn(null, env.HMAC_SECRET)).status).toBe(200);
  expect((await dashboard(other, "/dashboard")).status).toBe(200);
  expect(Object.entries(await accountData(2)).filter(([, count]) => count > 0)).toEqual([]);
  await scheduled();
  expect(attempts).toBe(2);
});

it("deletes the Operator's own Account and its legacy key while preserving the separate Operator sign-in", async () => {
  const { advance, change, checkIn, dashboard, notices, scheduled, signIn } = setup();
  const monitoredUserSession = await signIn(OPERATOR);
  const operator = await signIn(OPERATOR, "/operator");
  expect((await checkIn(null, env.HMAC_SECRET)).status).toBe(200);
  expect((await change("start", monitoredUserSession, "", "/dashboard/account-departure")).status).toBe(303);
  advance(WEEK);
  await scheduled();
  expect((await dashboard(monitoredUserSession, "/dashboard")).headers.get("Location")).toBe("/login");
  expect((await dashboard(operator, "/operator/macs")).status).toBe(200);
  expect((await checkIn(null, env.HMAC_SECRET)).status).toBe(401);
  expect((await checkIn()).status).toBe(200);
  expect(notices().map(({ to }) => to)).toEqual([[LEGACY_PARTNER], [LEGACY_PARTNER]]);
});

it("completes a Departure for an Account with no Partners", async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM partners WHERE account_id = 2"),
    env.DB.prepare("DELETE FROM macs WHERE account_id = 2"),
  ]);
  const { advance, change, dashboard, notices, scheduled, signIn } = setup();
  const monitoredUserSession = await signIn(MONITORED_USER);
  expect((await change("start", monitoredUserSession)).status).toBe(303);
  advance(WEEK - 1);
  await scheduled();
  expect((await dashboard(monitoredUserSession)).status).toBe(200);
  advance(1);
  await scheduled();
  expect((await dashboard(monitoredUserSession)).headers.get("Location")).toBe("/login?new=1");
  expect(notices()).toHaveLength(0);
});

it("completes a Departure when the last Partner leaves during the seven days", async () => {
  const { advance, change, dashboard, notices, scheduled, signIn } = setup();
  const monitoredUserSession = await signIn(MONITORED_USER);
  expect((await change("start", monitoredUserSession)).status).toBe(303);
  await env.DB.prepare("UPDATE partners SET active = 0 WHERE account_id = 2").run();
  advance(WEEK);
  await scheduled();
  expect((await dashboard(monitoredUserSession)).headers.get("Location")).toBe("/login?new=1");
  expect(notices()).toHaveLength(1);
});

it("preserves Operator access when OPERATOR_EMAIL is omitted", async () => {
  const { advance, change, dashboard, post, scheduled, signIn, sent } = setup(undefined, null);
  const monitoredUserSession = await signIn(OPERATOR);
  const operator = await signIn(OPERATOR, "/operator");
  expect((await dashboard(operator, "/operator/macs")).status).toBe(200);
  expect((await change("start", monitoredUserSession, "", "/dashboard/account-departure")).status).toBe(303);
  advance(WEEK);
  await scheduled();

  const accessRequest = await post("https://nightloch.com/request-access", {
    name: "Another Monitored User",
    email: "other@example.com",
  });
  expect(accessRequest.status).toBe(200);
  expect(sent.at(-1)?.to).toEqual([OPERATOR]);
  expect((await dashboard(operator, "/operator/macs")).status).toBe(200);
  expect((await dashboard(monitoredUserSession, "/dashboard")).headers.get("Location")).toBe("/login");
  const newSession = await signIn(OPERATOR, "/operator");
  expect((await dashboard(newSession, "/operator/macs")).status).toBe(200);
});

it("notifies a Partner who accepts during final notice delivery before deleting the Account", async () => {
  const newPartner = "jo@example.com";
  let inviteToken = "";
  let acceptance: Response | undefined;
  const { advance, change, dashboard, notices, post, scheduled, sent, signIn } = setup(async (message) => {
    if (message.subject !== SUBJECT || !message.text.includes("completed") || acceptance) return;
    acceptance = await post("/invite", { token: inviteToken });
  });
  const monitoredUserSession = await signIn(MONITORED_USER);
  expect((await change("start", monitoredUserSession)).status).toBe(303);
  advance(WEEK - 60);
  expect((await post(`${DASHBOARD}/invite`, { name: "Jo", email: newPartner }, monitoredUserSession)).status).toBe(303);
  inviteToken = sent.at(-1)!.text.match(/\/invite\?token=([a-f0-9]{64})/)![1];
  advance(60);
  await scheduled();
  expect(acceptance?.status).toBe(303);
  expect((await dashboard(monitoredUserSession)).status).toBe(200);
  advance(60);
  await scheduled();
  expect((await dashboard(monitoredUserSession)).headers.get("Location")).toBe("/login?new=1");
  expect(notices().filter(({ text }) => text.includes("completed")).map(({ to }) => to))
    .toEqual([[PARTNER], [newPartner]]);
});

it("emails a Partner who accepts during the start notice before starting the seven-day clock", async () => {
  const newPartner = "jo@example.com";
  let inviteToken = "";
  let acceptance: Response | undefined;
  const { advance, change, dashboard, notices, post, scheduled, sent, signIn } = setup(async (message) => {
    if (message.subject !== SUBJECT || !message.text.includes("started a 7-day Departure") || acceptance) return;
    acceptance = await post("/invite", { token: inviteToken });
  });
  const monitoredUserSession = await signIn(MONITORED_USER);
  expect((await post(`${DASHBOARD}/invite`, { name: "Jo", email: newPartner }, monitoredUserSession)).status).toBe(303);
  inviteToken = sent.at(-1)!.text.match(/\/invite\?token=([a-f0-9]{64})/)![1];
  expect((await change("start", monitoredUserSession)).status).toBe(303);
  expect(acceptance?.status).toBe(303);
  expect(await (await dashboard(monitoredUserSession)).text()).toContain("Waiting to email Partners");
  advance(300);
  await scheduled();
  const active = await (await dashboard(monitoredUserSession)).text();
  expect(active).toContain('datetime="2026-12-23T18:35:00.000Z"');
  expect(notices().map(({ to }) => to)).toEqual([[PARTNER], [newPartner]]);
});

it("keeps a Mac reporting until a Partner receives the Account Departure start notice", async () => {
  let startNoticeCanSend = false;
  const { advance, change, checkIn, dashboard, notices, scheduled, signIn } = setup(async ({ subject, text }) => {
    if (subject === SUBJECT && text.includes("started a 7-day Departure") && !startNoticeCanSend) {
      throw new Error("Temporary start email failure");
    }
  });
  const monitoredUserSession = await signIn(MONITORED_USER);

  expect((await change("start", monitoredUserSession)).status).toBe(303);
  expect((await checkIn()).status).toBe(200);
  advance(WEEK);
  await scheduled();

  expect(notices()).toHaveLength(0);
  expect((await checkIn()).status).toBe(200);
  expect(await (await dashboard(monitoredUserSession)).text()).toContain("Waiting to email Partners");

  startNoticeCanSend = true;
  advance(300);
  await scheduled();
  expect(notices()).toHaveLength(1);
  advance(WEEK - 1);
  await scheduled();
  expect((await checkIn()).status).toBe(200);
  advance(1);
  await scheduled();
  expect((await checkIn()).status).toBe(401);
});

it("delivers a retried cancellation before finalizing a later Account Departure", async () => {
  let cancellationCanSend = false;
  const { advance, change, dashboard, notices, scheduled, signIn } = setup(async ({ subject, text }) => {
    if (subject === SUBJECT && text.includes("cancelled") && !cancellationCanSend) {
      throw new Error("Temporary cancellation email failure");
    }
  });
  const monitoredUserSession = await signIn(MONITORED_USER);
  expect((await change("start", monitoredUserSession)).status).toBe(303);
  const html = await (await dashboard(monitoredUserSession)).text();
  const departureId = html.match(/name="departureId" value="([^"]+)"/)![1];
  expect((await change("cancel", monitoredUserSession, departureId)).status).toBe(303);
  expect((await change("start", monitoredUserSession)).status).toBe(303);

  advance(WEEK);
  await scheduled();
  cancellationCanSend = true;
  advance(300);
  await scheduled();
  advance(300);
  await scheduled();

  const cancellationIndex = notices().findIndex(({ text }) => text.includes("cancelled"));
  const completionIndex = notices().findIndex(({ text }) => text.includes("completed"));
  expect(cancellationIndex).toBeGreaterThanOrEqual(0);
  expect(completionIndex).toBeGreaterThan(cancellationIndex);
  expect((await dashboard(monitoredUserSession)).headers.get("Location")).toBe("/login?new=1");
});

it("keeps Account Departure cancellable after a delayed start notice to a new Partner", async () => {
  const newPartner = "jo@example.com";
  let inviteToken = "";
  let acceptance: Response | undefined;
  const { advance, change, dashboard, notices, post, scheduled, sent, signIn } = setup(async (message) => {
    if (message.subject === SUBJECT && message.text.includes("started a 7-day Departure") && !acceptance) {
      acceptance = await post("/invite", { token: inviteToken });
    }
  });
  const monitoredUserSession = await signIn(MONITORED_USER);
  expect((await post(`${DASHBOARD}/invite`, { name: "Jo", email: newPartner }, monitoredUserSession)).status).toBe(303);
  inviteToken = sent.at(-1)!.text.match(/\/invite\?token=([a-f0-9]{64})/)![1];
  expect((await change("start", monitoredUserSession)).status).toBe(303);
  expect(acceptance?.status).toBe(303);
  expect(await (await dashboard(monitoredUserSession)).text()).toContain("Waiting to email Partners");

  advance(WEEK);
  await scheduled();

  expect(notices().map(({ to }) => to)).toEqual([[PARTNER], [newPartner]]);
  expect(await (await dashboard(monitoredUserSession)).text()).toContain("Cancel Departure");
  advance(60);
  await scheduled();
  expect((await dashboard(monitoredUserSession)).status).toBe(200);
});

it("emails a Partner who joins before a queued cancellation is sent", async () => {
  const newPartner = "jo@example.com";
  let inviteToken = "";
  let acceptance: Response | undefined;
  const { advance, notices, post, scheduled, sent, signIn } = setup(async (message) => {
    if (message.subject === SUBJECT && message.text.includes("cancelled") && !acceptance) {
      acceptance = await post("/invite", { token: inviteToken });
    }
  });
  const monitoredUserSession = await signIn(MONITORED_USER);
  expect((await post(`${DASHBOARD}/invite`, { name: "Jo", email: newPartner }, monitoredUserSession)).status).toBe(303);
  inviteToken = sent.at(-1)!.text.match(/\/invite\?token=([a-f0-9]{64})/)![1];
  await env.DB.prepare(
    `INSERT INTO account_departures (id, account_id, ends_at, outcome, start_notified, notice_retry_at)
     VALUES ('queued-first', 2, ?, 'cancelled', 1, ?), ('queued-second', 2, ?, 'cancelled', 1, ?)`
  ).bind(NOW, NOW, NOW, NOW).run();

  await scheduled();
  expect(acceptance?.status).toBe(303);
  advance(300);
  await scheduled();
  expect(notices().some(({ to, text }) => to.includes(newPartner) && text.includes("cancelled"))).toBe(true);
});

it("completes an Account Departure with a Mac and no active Partners", async () => {
  const { advance, change, checkIn, scheduled, signIn } = setup();
  const session = await signIn(MONITORED_USER);
  await env.DB.prepare("DELETE FROM partners WHERE account_id = 2").run();

  expect((await change("start", session)).status).toBe(303);
  advance(WEEK);
  await scheduled();

  expect((await checkIn()).status).toBe(401);
});

it("records Access Request emails sent after Account #1 leaves", async () => {
  const { advance, change, post, scheduled, signIn } = setup(undefined, null);
  const session = await signIn(OPERATOR);
  expect((await change("start", session, "", "/dashboard/account-departure")).status).toBe(303);
  advance(WEEK);
  await scheduled();

  expect((await post("https://nightloch.com/request-access", {
    name: "Another Monitored User",
    email: "other@example.com",
  })).status).toBe(200);
  const stored = await env.DB.prepare(
    "SELECT text FROM sent_emails WHERE subject = 'Nightloch access request'"
  ).first<string>("text");
  expect(stored).toContain("Someone asked for access");
  expect(stored).not.toContain("other@example.com");
});

it("spec regression: starts an Account Departure with a Mac and no current Partners", async () => {
  await env.DB.prepare("UPDATE partners SET active = 0 WHERE account_id = 2").run();
  const { advance, change, checkIn, dashboard, scheduled, signIn } = setup();
  const session = await signIn(MONITORED_USER);

  expect((await change("start", session)).status).toBe(303);
  expect((await checkIn()).status).toBe(200);
  advance(WEEK);
  await scheduled();

  expect((await dashboard(session)).headers.get("Location")).toBe("/login?new=1");
  expect((await checkIn()).status).toBe(401);
});

it("spec regression: identifies the cancelled Departure when a newer Departure is active", async () => {
  let deliverCancellation = false;
  const { advance, change, dashboard, notices, scheduled, signIn } = setup(async ({ subject, text }) => {
    if (subject === SUBJECT && text.includes("cancelled") && !deliverCancellation) {
      throw new Error("Temporary cancellation email failure");
    }
  });
  const session = await signIn(MONITORED_USER);
  expect((await change("start", session)).status).toBe(303);
  const earlierNotice = notices()[0].text;
  const earlierDeadline = earlierNotice.match(/as early as (.+?)\. Check the Dashboard/)![1];
  const firstDashboard = await (await dashboard(session)).text();
  const firstId = firstDashboard.match(/name="departureId" value="([^"]+)"/)![1];
  expect(earlierNotice).toContain(`Departure ID: ${firstId}`);
  expect((await change("cancel", session, firstId)).status).toBe(303);

  advance(60);
  expect((await change("start", session)).status).toBe(303);
  expect(notices()[1].text).not.toContain(earlierDeadline);
  expect(notices()[1].text).not.toContain(`Departure ID: ${firstId}`);
  deliverCancellation = true;
  advance(300);
  await scheduled();

  const active = await (await dashboard(session)).text();
  expect(active).toContain('datetime="2026-12-23T18:31:00.000Z"');
  const cancellation = notices().at(-1)!.text;
  expect(cancellation).toContain("cancelled");
  expect(cancellation).toContain(earlierDeadline);
  expect(cancellation).toContain(`Departure ID: ${firstId}`);
});
