import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { createWorker } from "../src/worker";
import { EmailMessage, Env } from "../src/types";

const NOW = new Date("2026-12-14T01:00:00Z");
const NOW_SEC = NOW.getTime() / 1000;
const ORIGIN = "https://app.nightloch.com";
const FIRST_USER = env.MONITORED_USER_EMAIL;
const SECOND_USER = "jamie@example.com";
const FIRST_PARTNER = "alex-partner@example.com";
const SECOND_PARTNER = "jamie-partner@example.com";
const SHARED_PARTNER = "robin@example.com";
const testEnv: Env = {
  DB: env.DB,
  HMAC_SECRET: env.HMAC_SECRET,
  RESEND_API_KEY: env.RESEND_API_KEY,
  MONITORED_USER_EMAIL: FIRST_USER,
  FROM_EMAIL: env.FROM_EMAIL,
};

const sent: EmailMessage[] = [];
const worker = createWorker({
  clock: { now: () => NOW },
  mailSender: { async send(message) { sent.push(message); } },
  onionooFetcher: async () => JSON.stringify({ relays: [] }),
});

function request(path: string, form?: Record<string, string>, cookie?: string): Promise<Response> {
  return worker.fetch(new Request(new URL(path, ORIGIN), {
    method: form ? "POST" : "GET",
    headers: cookie ? { Cookie: cookie } : {},
    body: form ? new URLSearchParams(form) : undefined,
    redirect: "manual",
  }), testEnv);
}

function token(message: EmailMessage, route: "auth" | "invite"): string {
  const match = message.text.match(new RegExp(`/${route}\\?token=([a-f0-9]{64})`));
  expect(match, message.subject).not.toBeNull();
  return match![1];
}

function session(response: Response): { dashboard: string; cookie: string } {
  expect(response.status).toBe(303);
  return {
    dashboard: response.headers.get("Location")!,
    cookie: response.headers.get("Set-Cookie")!.split(";")[0],
  };
}

async function signIn(email: string) {
  const start = sent.length;
  expect((await request("/login", { email })).status).toBe(200);
  const links = sent.slice(start);
  expect(links.map((m) => m.to)).toEqual([[email]]);
  return session(await request("/auth", { token: token(links[0], "auth") }));
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  sent.length = 0;
  await env.DB.batch([
    ...["partners", "invitations", "sessions", "login_tokens", "heartbeats", "coverage_rollups", "episodes", "sent_emails",
      "gap_state", "power_notices", "monitor_states", "uninstall_state", "config_baseline", "report_state"]
      .map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    env.DB.prepare("DELETE FROM accounts WHERE id != 1"),
    env.DB.prepare("INSERT INTO accounts (id, monitored_user_email, created_at) VALUES (2, ?, ?)").bind(SECOND_USER, NOW_SEC),
    env.DB.prepare("INSERT INTO partners (account_id, name, email) VALUES (1, 'Alex Partner', ?), (2, 'Jamie Partner', ?)")
      .bind(FIRST_PARTNER, SECOND_PARTNER),
  ]);
});

it("shows each Account only its own Partners, Invitations, Episodes, Coverage and Email History", async () => {
  for (const [id, label, hours] of [[1, "Alex", 1], [2, "Jamie", 2]] as const) {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO invitations (account_id, token_hash, name, email, invited_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(id, label, `${label} Pending`, `${label.toLowerCase()}-pending@example.com`, NOW_SEC - 60, NOW_SEC + 3600),
      env.DB.prepare(`INSERT INTO episodes (account_id, mac_name, signal, subject, started_at, last_seen_at, ended_at, false_alarm)
        VALUES (?, ?, 'tor_process', ?, ?, ?, ?, NULL), (?, ?, 'capture_hidden_window', ?, ?, ?, ?, ?)`)
        .bind(id, `${label} Mac`, `${label} Episode`, NOW_SEC - 120, NOW_SEC - 120, NOW_SEC - 120,
          id, `${label} Mac`, `${label} False Alarm`, NOW_SEC - 60, NOW_SEC - 60, NOW_SEC - 60, `${label} Reason`),
      env.DB.prepare(`INSERT INTO heartbeats (account_id, mac_name, serial, uptime_seconds, received_at, monitors_json, active_detections_json)
        VALUES (?, ?, ?, 3600, ?, '{}', '[]')`).bind(id, `${label} Mac`, label, NOW_SEC),
      env.DB.prepare("INSERT INTO coverage_rollups (account_id, mac_name, hour_start, awake_minutes) VALUES (?, ?, ?, ?)")
        .bind(id, `${label} Mac`, NOW_SEC - 3600, hours * 60),
      env.DB.prepare("INSERT INTO sent_emails (account_id, sent_at, to_json, cc_json, subject, text) VALUES (?, ?, '[]', '[]', ?, ?)")
        .bind(id, NOW_SEC - 60, `${label} Alert`, `${label} Message`),
    ]);
  }

  for (const [email, monitored, label, other, hours] of [
    [FIRST_PARTNER, FIRST_USER, "Alex", "Jamie", 1],
    [FIRST_USER, FIRST_USER, "Alex", "Jamie", 1],
    [SECOND_PARTNER, SECOND_USER, "Jamie", "Alex", 2],
    [SECOND_USER, SECOND_USER, "Jamie", "Alex", 2],
  ] as const) {
    const { dashboard, cookie } = await signIn(email);
    const page = await request(dashboard, undefined, cookie);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).not.toContain(`${other} Partner`);
    expect(html).not.toContain(`${other} Pending`);
    expect(html).not.toContain(`${other} Episode`);
    expect(html).not.toContain(`${other} False Alarm`);
    expect(html).not.toContain(`${other} Mac`);
    for (const marker of [monitored, `${label} Partner`, `${label} Pending`, `${label} Episode`,
      `${label} False Alarm`, `${label} Mac`, `Awake about ${hours}.0h`]) {
      expect(html).toContain(marker);
    }
    const historyPath = html.match(/href="([^"]+)">Emails sent<\/a>/)![1];
    const history = await (await request(historyPath, undefined, cookie)).text();
    expect(history).toContain(`${label} Message`);
    expect(history).not.toContain(`${other} Message`);
  }
});

it("keeps invitations for the same address in separate Accounts and tells their own Partners", async () => {
  const invitee = "new-partner@example.com";
  const first = await signIn(FIRST_USER);
  const second = await signIn(SECOND_USER);
  sent.length = 0;
  for (const [viewer, partner, monitored, name] of [
    [first, FIRST_PARTNER, FIRST_USER, "Alex Invitee"],
    [second, SECOND_PARTNER, SECOND_USER, "Jamie Invitee"],
  ] as const) {
    const start = sent.length;
    const response = await request(`${viewer.dashboard}/invite`, { name, email: invitee }, viewer.cookie);
    expect(response.headers.get("Location")).toBe(viewer.dashboard);
    expect(sent.slice(start).map(({ to, cc }) => [to, cc])).toEqual([[[partner], [monitored]], [[invitee], []]]);
  }

  const links = sent.filter((message) => message.to.includes(invitee)).map((message) => token(message, "invite"));
  for (const [index, viewer, partner, monitored, name, otherName] of [
    [0, first, FIRST_PARTNER, FIRST_USER, "Alex Invitee", "Jamie Invitee"],
    [1, second, SECOND_PARTNER, SECOND_USER, "Jamie Invitee", "Alex Invitee"],
  ] as const) {
    const start = sent.length;
    const accepted = session(await request("/invite", { token: links[index] }));
    expect(accepted.dashboard).toBe(viewer.dashboard);
    expect(sent.slice(start).map(({ to, cc }) => [to, cc])).toEqual([[[partner, invitee], [monitored]]]);
    const page = await (await request(accepted.dashboard, undefined, accepted.cookie)).text();
    expect(page).toContain(name);
    expect(page).not.toContain(otherName);
    const history = await (await request(`${accepted.dashboard}/emails`, undefined, accepted.cookie)).text();
    expect(history).toContain(`${name} is now a Partner`);
    expect(history).not.toContain(otherName);
    expect(history).not.toContain(links[index]);
  }
});

it("gives a shared Partner independent sessions and checks their membership in each Account", async () => {
  await env.DB.prepare("INSERT INTO partners (account_id, name, email) VALUES (1, 'Robin A', ?), (2, 'Robin B', ?)")
    .bind(SHARED_PARTNER, SHARED_PARTNER).run();

  expect((await request("/login", { email: SHARED_PARTNER })).status).toBe(200);
  expect(sent.map((m) => m.to)).toEqual([[SHARED_PARTNER], [SHARED_PARTNER]]);
  expect(sent[0].text).toContain(FIRST_USER);
  expect(sent[0].text).not.toContain(SECOND_USER);
  expect(sent[1].text).toContain(SECOND_USER);
  expect(sent[1].text).not.toContain(FIRST_USER);
  const [firstLink, secondLink] = sent.map((m) => token(m, "auth"));
  const first = session(await request("/auth", { token: firstLink }));
  const second = session(await request("/auth", { token: secondLink }));
  const both = `${first.cookie}; ${second.cookie}`;
  const firstPage = await (await request(first.dashboard, undefined, both)).text();
  const secondPage = await (await request(second.dashboard, undefined, both)).text();
  expect(firstPage).toContain(`Monitored User: ${FIRST_USER}`);
  expect(firstPage).toContain("Robin A");
  expect(firstPage).not.toContain("Robin B");
  expect(secondPage).toContain(`Monitored User: ${SECOND_USER}`);
  expect(secondPage).toContain("Robin B");
  expect(secondPage).not.toContain("Robin A");
  const firstToken = first.cookie.slice(first.cookie.indexOf("=") + 1);
  const secondCookieName = second.cookie.slice(0, second.cookie.indexOf("="));
  expect((await request(second.dashboard, undefined, `${secondCookieName}=${firstToken}`)).status).toBe(303);

  // Removing the Partner from Account #1 revokes its outstanding links and sessions only.
  const start = sent.length;
  await request("/login", { email: SHARED_PARTNER });
  await env.DB.prepare("UPDATE partners SET active = 0 WHERE account_id = 1 AND email = ?").bind(SHARED_PARTNER).run();
  expect((await request("/auth", { token: token(sent[start], "auth") })).status).toBe(400);
  expect((await request(first.dashboard, undefined, both)).status).toBe(303);
  expect((await request(second.dashboard, undefined, both)).status).toBe(200);
});

it("cannot mark or undo another Account's Episode, even when the Partner belongs to both", async () => {
  await env.DB.prepare("INSERT INTO partners (account_id, name, email) VALUES (1, 'Robin A', ?), (2, 'Robin B', ?)")
    .bind(SHARED_PARTNER, SHARED_PARTNER).run();
  await env.DB.prepare(`INSERT INTO episodes (account_id, mac_name, signal, subject, started_at, last_seen_at, ended_at)
    VALUES (2, 'Jamie Mac', 'tor_process', 'Conversation about Jamie Mac', ?, ?, ?)`)
    .bind(NOW_SEC - 60, NOW_SEC - 60, NOW_SEC - 60).run();
  await request("/login", { email: SHARED_PARTNER });
  const first = session(await request("/auth", { token: token(sent[0], "auth") }));
  const second = session(await request("/auth", { token: token(sent[1], "auth") }));
  const viewSecond = async () => (await request(second.dashboard, undefined, second.cookie)).text();
  const id = (await viewSecond()).match(/name="id" value="(\d+)"/)![1];

  await request(`${first.dashboard}/talked`, { id }, first.cookie);
  expect(await viewSecond()).toContain("We talked about this");

  await request(`${second.dashboard}/talked`, { id }, second.cookie);
  expect(await viewSecond()).toContain("Move back");
  expect(await viewSecond()).toContain("Robin B,");

  await request(`${first.dashboard}/talked`, { id, undo: "1" }, first.cookie);
  expect(await viewSecond()).toContain("Move back");
});

it("keeps Coverage for Macs with the same name separate during Dashboard reads and the scheduled Report", async () => {
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO heartbeats (account_id, mac_name, serial, uptime_seconds, received_at, monitors_json, active_detections_json)
      VALUES (1, 'Shared Mac', 'Serial A', 3600, ?, '{"sipEnabled":true}', '[]'),
             (2, 'Shared Mac', 'Serial B', 3600, ?, '{"sipEnabled":false}', '[]'),
             (2, 'Jamie Other Mac', 'Serial C', 3600, ?, '{}', '[]')`).bind(NOW_SEC, NOW_SEC, NOW_SEC - 1800),
    env.DB.prepare("INSERT INTO coverage_rollups (account_id, mac_name, hour_start, awake_minutes) VALUES (1, 'Shared Mac', ?, 12), (2, 'Shared Mac', ?, 48)")
      .bind(NOW_SEC - 3600, NOW_SEC - 3600),
    env.DB.prepare("INSERT INTO gap_state (account_id, mac_name, gap_started_at, alert_sent_at) VALUES (2, 'Shared Mac', ?, ?)")
      .bind(NOW_SEC - 7200, NOW_SEC - 5400),
    env.DB.prepare("INSERT INTO power_notices (account_id, mac_name, kind, received_at) VALUES (2, 'Shared Mac', 'sleep', ?)")
      .bind(NOW_SEC),
    env.DB.prepare("INSERT INTO monitor_states (account_id, mac_name, monitor_key, is_healthy, changed_at) VALUES (2, 'Shared Mac', 'sipEnabled', 0, ?)")
      .bind(NOW_SEC),
    env.DB.prepare(`INSERT INTO episodes (account_id, mac_name, signal, subject, started_at, last_seen_at)
      VALUES (2, 'Jamie Other Mac', 'tor_process', 'Jamie Alert Episode', ?, ?)`).bind(NOW_SEC - 3600, NOW_SEC - 3600),
  ]);
  const first = await signIn(FIRST_PARTNER);
  const second = await signIn(SECOND_PARTNER);
  sent.length = 0;
  await worker.scheduled({} as ScheduledController, testEnv);

  const firstPage = await (await request(first.dashboard, undefined, first.cookie)).text();
  expect(firstPage).toContain("✓ System Integrity Protection (SIP)");
  expect(firstPage).toContain("Awake about 0.2h");
  expect(firstPage).not.toContain("No Heartbeats from Shared Mac");
  expect(firstPage).not.toContain("Asleep since");
  expect(firstPage).not.toContain("Jamie Other Mac");
  const secondPage = await (await request(second.dashboard, undefined, second.cookie)).text();
  expect(secondPage).toContain("✗ System Integrity Protection (SIP)");
  expect(secondPage).toContain("Awake about 0.8h");
  expect(secondPage).toContain("No Heartbeats from Shared Mac");
  expect(secondPage).toContain("Asleep since");
  expect(sent).toHaveLength(1);
  expect(sent[0].subject).toContain("Weekly Accountability Report");
  expect(sent[0].to).toEqual([FIRST_PARTNER]);
  expect(sent[0].text).not.toContain("Jamie Other Mac");
  expect(sent[0].text).not.toContain("Jamie Alert Episode");
  expect(sent[0].text).not.toContain("sipEnabled: UNHEALTHY");
});
