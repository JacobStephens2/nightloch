import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { createWorker } from "../src/worker";
import { EmailMessage, Env } from "../src/types";
import { meterD1 } from "./meter-d1";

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

function signInMessageFor(monitored: string, messages: EmailMessage[] = sent): EmailMessage {
  const message = messages.find((email) => email.text.includes(`dashboard for ${monitored}:`));
  expect(message, `sign-in email for ${monitored}`).toBeDefined();
  return message!;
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
    ...["partners", "invitations", "sessions", "login_tokens", "heartbeats", "mac_coverage_rollups", "episodes", "sent_emails",
      "mac_gap_state", "mac_power_notices", "mac_monitor_states", "mac_uninstall_state", "config_alerts", "account_config_baseline", "account_report_state"]
      .map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    env.DB.prepare("DELETE FROM macs WHERE id <> 'legacy'"),
    env.DB.prepare("DELETE FROM accounts WHERE id != 1"),
    env.DB.prepare("INSERT INTO accounts (id, monitored_user_email, created_at) VALUES (2, ?, ?)").bind(SECOND_USER, NOW_SEC),
    env.DB.prepare("INSERT INTO macs (id, account_id, signing_key) VALUES ('jamie', 2, 'fixture-jamie-key')"),
    env.DB.prepare("INSERT INTO partners (account_id, name, email) VALUES (1, 'Alex Partner', ?), (2, 'Jamie Partner', ?)")
      .bind(FIRST_PARTNER, SECOND_PARTNER),
  ]);
});

it("shows each Account only its own Partners, Invitations, Episodes, Coverage and Email History", async () => {
  for (const [id, macId, label, hours] of [[1, "legacy", "Alex", 1], [2, "jamie", "Jamie", 2]] as const) {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO invitations (account_id, token_hash, name, email, invited_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(id, label, `${label} Pending`, `${label.toLowerCase()}-pending@example.com`, NOW_SEC - 60, NOW_SEC + 3600),
      env.DB.prepare(`INSERT INTO episodes (mac_id, account_id, mac_name, signal, subject, started_at, last_seen_at, ended_at, false_alarm)
        VALUES (?, ?, ?, 'tor_process', ?, ?, ?, ?, NULL), (?, ?, ?, 'capture_hidden_window', ?, ?, ?, ?, ?)`)
        .bind(macId, id, `${label} Mac`, `${label} Episode`, NOW_SEC - 120, NOW_SEC - 120, NOW_SEC - 120,
          macId, id, `${label} Mac`, `${label} False Alarm`, NOW_SEC - 60, NOW_SEC - 60, NOW_SEC - 60, `${label} Reason`),
      env.DB.prepare(`INSERT INTO heartbeats (mac_id, account_id, mac_name, serial, uptime_seconds, received_at, monitors_json, active_detections_json)
        VALUES (?, ?, ?, ?, 3600, ?, '{}', '[]')`).bind(macId, id, `${label} Mac`, label, NOW_SEC),
      env.DB.prepare("INSERT INTO mac_coverage_rollups (mac_id, account_id, mac_name, hour_start, awake_minutes) VALUES (?, ?, ?, ?, ?)")
        .bind(macId, id, `${label} Mac`, NOW_SEC - 3600, hours * 60),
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
  const firstLink = signInMessageFor(FIRST_USER);
  const secondLink = signInMessageFor(SECOND_USER);
  expect(firstLink.text).not.toContain(SECOND_USER);
  expect(secondLink.text).not.toContain(FIRST_USER);
  const first = session(await request("/auth", { token: token(firstLink, "auth") }));
  const second = session(await request("/auth", { token: token(secondLink, "auth") }));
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
  expect((await request("/auth", { token: token(signInMessageFor(FIRST_USER, sent.slice(start)), "auth") })).status).toBe(400);
  expect((await request(first.dashboard, undefined, both)).status).toBe(303);
  expect((await request(second.dashboard, undefined, both)).status).toBe(200);
});

it("cannot mark or undo another Account's Episode, even when the Partner belongs to both", async () => {
  await env.DB.prepare("INSERT INTO partners (account_id, name, email) VALUES (1, 'Robin A', ?), (2, 'Robin B', ?)")
    .bind(SHARED_PARTNER, SHARED_PARTNER).run();
  await env.DB.prepare(`INSERT INTO episodes (mac_id, account_id, mac_name, signal, subject, started_at, last_seen_at, ended_at)
    VALUES ('jamie', 2, 'Jamie Mac', 'tor_process', 'Conversation about Jamie Mac', ?, ?, ?)`)
    .bind(NOW_SEC - 60, NOW_SEC - 60, NOW_SEC - 60).run();
  await request("/login", { email: SHARED_PARTNER });
  const first = session(await request("/auth", { token: token(signInMessageFor(FIRST_USER), "auth") }));
  const second = session(await request("/auth", { token: token(signInMessageFor(SECOND_USER), "auth") }));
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
    env.DB.prepare("INSERT INTO macs (id, account_id, signing_key) VALUES ('jamie-other', 2, 'fixture-jamie-other-key')"),
    env.DB.prepare(`INSERT INTO heartbeats (mac_id, account_id, mac_name, serial, uptime_seconds, received_at, monitors_json, active_detections_json)
      VALUES ('legacy', 1, 'Shared Mac', 'Serial A', 3600, ?, '{"sipEnabled":true}', '[]'),
             ('jamie', 2, 'Shared Mac', 'Serial B', 3600, ?, '{"sipEnabled":false}', '[]'),
             ('jamie-other', 2, 'Jamie Other Mac', 'Serial C', 3600, ?, '{}', '[]')`).bind(NOW_SEC, NOW_SEC, NOW_SEC - 1800),
    env.DB.prepare(`INSERT INTO mac_coverage_rollups (mac_id, account_id, mac_name, hour_start, awake_minutes)
      VALUES ('legacy', 1, 'Shared Mac', ?, 12), ('jamie', 2, 'Shared Mac', ?, 48)`)
      .bind(NOW_SEC - 3600, NOW_SEC - 3600),
    env.DB.prepare("INSERT INTO mac_gap_state (mac_id, account_id, mac_name, gap_started_at, alert_sent_at) VALUES ('jamie', 2, 'Shared Mac', ?, ?)")
      .bind(NOW_SEC - 7200, NOW_SEC - 5400),
    env.DB.prepare("INSERT INTO mac_power_notices (mac_id, account_id, mac_name, kind, received_at) VALUES ('jamie', 2, 'Shared Mac', 'sleep', ?)")
      .bind(NOW_SEC),
    env.DB.prepare("INSERT INTO mac_monitor_states (mac_id, account_id, mac_name, monitor_key, is_healthy, changed_at) VALUES ('jamie', 2, 'Shared Mac', 'sipEnabled', 0, ?)")
      .bind(NOW_SEC),
    env.DB.prepare(`INSERT INTO episodes (mac_id, account_id, mac_name, signal, subject, started_at, last_seen_at)
      VALUES ('jamie-other', 2, 'Jamie Other Mac', 'tor_process', 'Jamie Alert Episode', ?, ?)`).bind(NOW_SEC - 3600, NOW_SEC - 3600),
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
  const reports = sent.filter((message) => message.subject.startsWith("Weekly Accountability Report"));
  expect(reports).toHaveLength(2);
  const firstReport = reports.find((message) => message.to.includes(FIRST_PARTNER))!;
  const secondReport = reports.find((message) => message.to.includes(SECOND_PARTNER))!;
  expect(firstReport.to).toEqual([FIRST_PARTNER]);
  expect(firstReport.text).not.toContain("Jamie Other Mac");
  expect(firstReport.text).not.toContain("Jamie Alert Episode");
  expect(firstReport.text).not.toContain("sipEnabled: UNHEALTHY");
  expect(secondReport.to).toEqual([SECOND_PARTNER]);
  expect(secondReport.text).toContain("Jamie Alert Episode");
  const gapAlert = sent.find((message) => message.subject === "Accountability check-in needed (Jamie Other Mac)");
  expect(gapAlert?.to).toEqual([SECOND_PARTNER]);
  expect(gapAlert?.cc).toEqual([SECOND_USER]);
});

it("sends the delivery-policy change to Partners on every Account", async () => {
  const event = {} as ScheduledController;
  await worker.scheduled(event, { ...testEnv, DASHBOARD_ONLY_SIGNALS: "capture_hidden_window" });
  sent.length = 0;
  await worker.scheduled(event, { ...testEnv, DASHBOARD_ONLY_SIGNALS: "capture_hidden_window,protected_video" });
  const alerts = sent.filter(({ subject }) => subject.includes("server config"));
  expect(alerts).toEqual(expect.arrayContaining([
    expect.objectContaining({ to: [SECOND_PARTNER], cc: [SECOND_USER], text: expect.stringContaining("protected_video") }),
  ]));
});

it("retries a delivery-policy Alert only for the Account whose delivery failed", async () => {
  const delivered: EmailMessage[] = [];
  let rejectSecond = true;
  const retryWorker = createWorker({
    clock: { now: () => NOW },
    onionooFetcher: async () => JSON.stringify({ relays: [] }),
    mailSender: {
      async send(message) {
        if (!message.subject.includes("server config")) return;
        if (rejectSecond && message.to.includes(SECOND_PARTNER)) {
          throw new Error("temporary email failure");
        }
        delivered.push(message);
      },
    },
  });
  const event = {} as ScheduledController;
  const before = { ...testEnv, DASHBOARD_ONLY_SIGNALS: "capture_hidden_window" };
  const after = { ...testEnv, DASHBOARD_ONLY_SIGNALS: "capture_hidden_window,protected_video" };

  await retryWorker.scheduled(event, before);
  await retryWorker.scheduled(event, after);
  expect(delivered.map(({ to }) => to)).toEqual([[FIRST_PARTNER]]);

  rejectSecond = false;
  await retryWorker.scheduled(event, after);
  expect(delivered.map(({ to }) => to)).toEqual([[FIRST_PARTNER], [SECOND_PARTNER]]);
});

it("delivers Dashboard-Only Delivery changes after a temporary failure and rollback", async () => {
  const delivered: string[] = [];
  let unavailable = false;
  const retryWorker = createWorker({
    clock: { now: () => NOW },
    onionooFetcher: async () => JSON.stringify({ relays: [] }),
    mailSender: {
      async send(message) {
        if (!message.subject.includes("server config") || !message.to.includes(SECOND_PARTNER)) return;
        if (unavailable) throw new Error("temporary email failure");
        delivered.push(message.text);
      },
    },
  });

  const event = {} as ScheduledController;
  const before = { ...testEnv, DASHBOARD_ONLY_SIGNALS: "capture_hidden_window" };
  const after = { ...testEnv, DASHBOARD_ONLY_SIGNALS: "capture_hidden_window,protected_video" };

  await retryWorker.scheduled(event, before);
  unavailable = true;
  await retryWorker.scheduled(event, after);
  unavailable = false;
  await retryWorker.scheduled(event, before);
  await retryWorker.scheduled(event, before);

  const notices = delivered.join("\n");
  expect(notices).toContain("old: capture_hidden_window\n  new: capture_hidden_window, protected_video");
  expect(notices).toContain("old: capture_hidden_window, protected_video\n  new: capture_hidden_window");
});

it("does not repeat an Account #1 config Alert after a baseline write fails", async () => {
  const event = {} as ScheduledController;
  await worker.scheduled(event, testEnv);
  sent.length = 0;
  const changed = { ...testEnv, DASHBOARD_ONLY_SIGNALS: "capture_hidden_window" };

  await env.DB.prepare(`
    CREATE TRIGGER fixture_reject_config_write
    BEFORE UPDATE ON account_config_baseline
    WHEN OLD.account_id = 1
    BEGIN
      SELECT RAISE(ABORT, 'fixture baseline write failure');
    END
  `).run();

  try {
    await worker.scheduled(event, changed).catch(() => undefined);
  } finally {
    await env.DB.prepare("DROP TRIGGER fixture_reject_config_write").run();
  }

  await worker.scheduled(event, changed);
  expect(sent.filter(({ subject, to }) =>
    subject.includes("(server config)") && to.includes(FIRST_PARTNER)
  )).toHaveLength(1);
});

it("rolls Account #2 Heartbeats into Dashboard Coverage", async () => {
  await env.DB.prepare(`INSERT INTO heartbeats
    (mac_id, account_id, mac_name, serial, uptime_seconds, received_at, monitors_json, active_detections_json)
    SELECT 'jamie', 2, 'Jamie Mac', 'J', 3600, ? - 7200 + value * 60, '{}', '[]'
    FROM json_each(?)`).bind(NOW_SEC, JSON.stringify(Array.from({ length: 60 }, (_, index) => index))).run();
  const { dashboard, cookie } = await signIn(SECOND_PARTNER);
  await worker.scheduled({} as ScheduledController, testEnv);
  expect(await (await request(dashboard, undefined, cookie)).text()).toContain("Awake about 1.0h");
});

it("closes an Account #2 Episode after 30 minutes of silence", async () => {
  await env.DB.prepare(`INSERT INTO episodes (mac_id, account_id, mac_name, signal, subject, started_at, last_seen_at)
    VALUES ('jamie', 2, 'Jamie Mac', 'tor_process', 'Jamie Episode', ?, ?)`).bind(NOW_SEC - 1860, NOW_SEC - 1860).run();
  const { dashboard, cookie } = await signIn(SECOND_PARTNER);
  await worker.scheduled({} as ScheduledController, testEnv);
  expect(await (await request(dashboard, undefined, cookie)).text()).toContain("We talked about this");
});

it("sends Account #2 Partners their own weekly Report even in a quiet week", async () => {
  await worker.scheduled({} as ScheduledController, testEnv);
  const reports = sent.filter(({ subject }) => subject.startsWith("Weekly Accountability Report"));
  expect(reports.map(({ to, cc }) => ({ to, cc }))).toContainEqual({ to: [SECOND_PARTNER], cc: [SECOND_USER] });
});

it("records an unexplained Heartbeat Gap for Account #2", async () => {
  await env.DB.prepare(`INSERT INTO heartbeats
    (mac_id, account_id, mac_name, serial, uptime_seconds, received_at, monitors_json, active_detections_json)
    VALUES ('jamie', 2, 'Jamie Mac', 'J', 3600, ?, '{}', '[]')`).bind(NOW_SEC - 15 * 60).run();
  const { dashboard, cookie } = await signIn(SECOND_PARTNER);
  await worker.scheduled({} as ScheduledController, { ...testEnv, DASHBOARD_ONLY_SIGNALS: "heartbeat_gap" });
  expect(await (await request(dashboard, undefined, cookie)).text()).toContain("No Heartbeats from Jamie Mac");
});

it("sends a later Account #1 Heartbeat Gap Alert after email recovers", async () => {
  await env.DB.prepare("INSERT INTO macs (id, account_id, signing_key) VALUES ('mac-b', 1, 'fixture-mac-b-key')").run();
  await env.DB.prepare(`
    INSERT INTO heartbeats
      (mac_id, account_id, mac_name, serial, uptime_seconds, received_at, monitors_json, active_detections_json)
    VALUES ('legacy', 1, 'Mac A', 'A', 3600, ?, '{}', '[]'),
           ('mac-b', 1, 'Mac B', 'B', 3600, ?, '{}', '[]')
  `).bind(NOW_SEC - 900, NOW_SEC - 900).run();

  let nowMs = NOW.getTime() + 60_000;
  let providerAvailable = false;
  const delivered: EmailMessage[] = [];
  const retryWorker = createWorker({
    clock: { now: () => new Date(nowMs) },
    onionooFetcher: async () => JSON.stringify({ relays: [] }),
    mailSender: {
      async send(message) {
        if (!providerAvailable) throw new Error("temporary mail outage");
        delivered.push(message);
      },
    },
  });

  const event = {} as ScheduledController;
  const gapEmailEnv = { ...testEnv, DASHBOARD_ONLY_SIGNALS: "" };
  await retryWorker.scheduled(event, gapEmailEnv).catch(() => undefined);

  providerAvailable = true;
  nowMs += 60_000;
  await retryWorker.scheduled(event, gapEmailEnv);
  expect(delivered.map(({ subject }) => subject)).toContain(
    "Accountability check-in needed (Mac B)"
  );
});

it("records gaps across Accounts within the Workers Free D1 query budget", async () => {
  const clock = { now: () => new Date(NOW.getTime() + 60_000) };
  const indices = JSON.stringify(Array.from({ length: 20 }, (_, index) => index));
  await env.DB.prepare(
    `INSERT INTO macs (id, account_id, signing_key)
     SELECT 'mac-' || value, 1 + value % 2, 'fixture-key-' || value FROM json_each(?)`
  ).bind(indices).run();
  await env.DB.prepare(
    `INSERT INTO heartbeats
      (mac_id, account_id, mac_name, serial, uptime_seconds, received_at, monitors_json, active_detections_json)
     SELECT 'mac-' || value, 1 + value % 2, 'Mac ' || value, 'Serial ' || value, 3600, ?, '{}', '[]'
     FROM json_each(?)`
  ).bind(NOW_SEC - 900, indices).run();

  const budget = meterD1(env.DB);
  const budgetWorker = createWorker({
    clock,
    onionooFetcher: async () => JSON.stringify({ relays: [] }),
    mailSender: { async send(message) { sent.push(message); } },
  });

  await budgetWorker.scheduled({} as ScheduledController, {
    ...testEnv,
    DB: budget.db,
    DASHBOARD_ONLY_SIGNALS: "",
  });

  expect(budget.calls).toBeLessThanOrEqual(50);
  const alerts = sent.filter(({ subject }) => subject.startsWith("Accountability check-in needed (Mac "));
  expect(alerts).toHaveLength(20);
  for (let index = 0; index < 20; index++) {
    expect(alerts).toContainEqual(expect.objectContaining({
      subject: `Accountability check-in needed (Mac ${index})`,
      to: [index % 2 === 0 ? FIRST_PARTNER : SECOND_PARTNER],
      cc: [index % 2 === 0 ? FIRST_USER : SECOND_USER],
    }));
  }
});

it("allows recovery from a used sign-in link while signed into another Account", async () => {
  const first = await signIn(FIRST_PARTNER);
  const start = sent.length;
  await request("/login", { email: SECOND_PARTNER });
  const used = token(sent[start], "auth");
  session(await request("/auth", { token: used }, first.cookie));
  const invalid = await request("/auth", { token: used }, first.cookie);
  const recovery = (await invalid.text()).match(/href="([^"]+)">Request a new one<\/a>/)![1];
  expect((await request(recovery, undefined, first.cookie)).status).toBe(200);
});

it("rolls up two Accounts within the Free-plan D1 query limit", async () => {
  const date = new Date("2026-12-15T01:00:00Z");
  const nowSec = date.getTime() / 1000;
  await env.DB.prepare(`INSERT INTO heartbeats
    (mac_id, account_id, mac_name, serial, uptime_seconds, received_at, monitors_json, active_detections_json)
    SELECT macs.id, macs.account_id, 'Shared Mac', 'Serial ' || macs.account_id, 3600,
           ? - value * 3600, '{}', '[]'
    FROM macs CROSS JOIN json_each(?)`)
    .bind(nowSec, JSON.stringify(Array.from({ length: 30 }, (_, hour) => hour))).run();

  const budget = meterD1(env.DB);
  const hourlyWorker = createWorker({
    clock: { now: () => date },
    mailSender: { async send(message) { sent.push(message); } },
    onionooFetcher: async () => JSON.stringify({ relays: [] }),
  });
  await hourlyWorker.scheduled({} as ScheduledController, { ...testEnv, DB: budget.db });

  expect(budget.calls).toBeLessThanOrEqual(50);
  for (const email of [FIRST_PARTNER, SECOND_PARTNER]) {
    const { dashboard, cookie } = await signIn(email);
    const page = await hourlyWorker.fetch(new Request(new URL(dashboard, ORIGIN), { headers: { Cookie: cookie } }), testEnv);
    expect(await page.text()).toContain("Awake about 0.5h");
  }
});

it("alerts each Account about a service-wide email configuration change", async () => {
  const event = {} as ScheduledController;
  await worker.scheduled(event, { ...testEnv, RESEND_API_KEY: "fixture-key-before" });

  const newFirstPartner = "replacement@example.com";
  await env.DB.prepare("UPDATE partners SET email = ? WHERE account_id = 1").bind(newFirstPartner).run();
  sent.length = 0;
  const rotatedKey = "fixture-key-after";
  await worker.scheduled(event, { ...testEnv, RESEND_API_KEY: rotatedKey });

  const secondAlert = sent.find(({ subject, to }) =>
    subject.includes("server config") && to.includes(SECOND_PARTNER));
  expect(secondAlert).toMatchObject({ to: [SECOND_PARTNER], cc: [SECOND_USER] });
  expect(secondAlert?.text).toContain("RESEND_API_KEY");
  expect(secondAlert?.text).not.toContain(rotatedKey);
  expect(secondAlert?.text).not.toContain(FIRST_PARTNER);
  expect(secondAlert?.text).not.toContain(newFirstPartner);
});

it("links invited Partners to privacy and invites them to set up a Watchdog", async () => {
  const owner = await signIn(SECOND_USER);
  expect((await request(`${owner.dashboard}/invite`, {
    name: "New Partner", email: "new-partner@example.com"
  }, owner.cookie)).status).toBe(303);
  const mail = sent.find((message) => message.to.includes("new-partner@example.com"))!;
  const landing = await (await request(`/invite?token=${token(mail, "invite")}`)).text();
  expect.soft(landing).toContain('href="https://nightloch.com/privacy"');
  expect.soft(mail.text + landing).toMatch(/Watchdog/);
});
