import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, expect, it } from "vitest";
import deviceAdminDisabled from "../../contracts/device-admin-disabled.json";
import phoneEnrollment from "../../contracts/enrollment-phone.json";
import heartbeat from "../../contracts/heartbeat.json";
import phoneHeartbeat from "../../contracts/heartbeat-phone.json";
import { signPayload } from "../src/hmac";
import { EmailMessage, Env } from "../src/types";
import { createWorker } from "../src/worker";
import { meterD1 } from "./meter-d1";

const ORIGIN = "https://app.nightloch.com";
const NOW = Date.parse("2026-12-15T15:00:00Z");
const MONITORED = "alex@example.com";
const PARTNER = "sam@example.com";
const OTHER_PARTNER = "jo@example.com";
const FIRST_PARTNER = "pat@example.com";
const DASHBOARD = "/accounts/2/dashboard";
const ENROLLMENT_FORM = `${DASHBOARD}/enrollment-code`;
const MAC_NAME = "Workshop Mac";
const ENROLLMENT_NOTICE = "Nightloch: Mac enrollment";
const DEVICE_ADMIN_ALERT = "Accountability check-in needed (Pocket)";

function setup(deliver?: (message: EmailMessage, idempotencyKey?: string) => Promise<void>, overrides: Partial<Env> = {}) {
  let now = NOW;
  const workerEnv = { ...env, ...overrides };
  const sent: EmailMessage[] = [];
  const worker = createWorker({
    clock: { now: () => new Date(now) },
    onionooFetcher: async () => '{"relays":[]}',
    mailSender: {
      async send(message, idempotencyKey?: string) {
        await deliver?.(message, idempotencyKey);
        sent.push(message);
      },
    },
  });
  function request(path: string, init?: RequestInit) {
    return worker.fetch(new Request(new URL(path, ORIGIN), init), workerEnv);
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
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const code = (await response.text()).match(/<pre>([a-f0-9]{64})<\/pre>/)?.[1];
    expect(code).toBeDefined();
    return code!;
  }
  function enroll(code: string, macName = MAC_NAME, kind?: string, existingApps?: unknown) {
    return request("/v1/enroll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, macName, kind, existingApps }),
    });
  }
  async function checkIn(macId: string, key: string, payload: object = { ...heartbeat, macName: MAC_NAME }, path = "/v1/heartbeat") {
    const sec = Math.floor(now / 1000);
    const body = JSON.stringify(payload);
    return request(path, {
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
  const scheduled = (settings = workerEnv) => worker.scheduled({ cron: "* * * * *" } as ScheduledController, settings);
  return { advance, checkIn, dashboard, enroll, generateCode, post, scheduled, sent, signIn, timestamp: () => new Date(now).toISOString() };
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    ...["enrollment_codes", "heartbeats", "sessions", "login_tokens", "sent_emails", "mac_monitor_states", "app_changes",
      "mac_gap_state", "mac_coverage_rollups", "episodes", "mac_departures", "account_departures", "partners", "account_report_state"]
      .map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    env.DB.prepare("DELETE FROM macs WHERE id <> 'legacy'"),
    env.DB.prepare("UPDATE macs SET first_reported_at = NULL WHERE id = 'legacy'"),
    env.DB.prepare("INSERT OR IGNORE INTO accounts (id, monitored_user_email, created_at) VALUES (2, ?, ?)").bind(MONITORED, NOW / 1000),
    env.DB.prepare("DELETE FROM partners WHERE account_id = 2"),
    env.DB.prepare("INSERT OR REPLACE INTO partners (account_id, name, email, active) VALUES (1, 'Pat', ?, 1), (2, 'Sam', ?, 1), (2, 'Jo', ?, 1), (2, 'Former Partner', 'former@example.com', 0)")
      .bind(FIRST_PARTNER, PARTNER, OTHER_PARTNER),
  ]);
});

it("enrolls a Mac whose key checks in only for the Account that issued the code", async () => {
  const { checkIn, dashboard, enroll, generateCode, sent, signIn } = setup();
  const owner = await signIn(MONITORED);
  const firstPartner = await signIn(FIRST_PARTNER);
  expect(await (await dashboard(owner)).text()).toContain(`action="${ENROLLMENT_FORM}"`);
  const code = await generateCode(owner);

  const response = await enroll(code);
  expect(response.status).toBe(201);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const { macId, signingKey } = await response.json<{ macId: string; signingKey: string }>();
  expect(signingKey).toMatch(/^[a-f0-9]{64}$/);
  expect(signingKey).not.toBe(code);
  expect(sent[0].subject).toBe(ENROLLMENT_NOTICE);
  expect(sent.map(({ to, cc }) => ({ to, cc }))).toEqual([{ to: [PARTNER, OTHER_PARTNER], cc: [MONITORED] }]);
  expect(sent[0].text).toBe(
    "A request was made to add a Mac named Workshop Mac to this Nightloch Account. The Mac will appear on the Dashboard once enrollment finishes."
  );
  expect(sent[0].text).not.toContain(signingKey);
  expect(sent[0].text).not.toContain(code);

  expect((await checkIn(macId, signingKey)).status).toBe(200);
  expect((await checkIn("legacy", signingKey)).status).toBe(401);
  expect((await checkIn(macId, env.HMAC_SECRET)).status).toBe(401);
  const ownDashboard = await (await dashboard(owner)).text();
  expect(ownDashboard).toContain(MAC_NAME);
  expect(ownDashboard).not.toContain(signingKey);
  expect(await (await dashboard(firstPartner, "/dashboard")).text()).not.toContain(MAC_NAME);
});

it("tells only the enrolling Account's Partners about the Phone before returning its key", async () => {
  let releaseMail!: () => void;
  let noticeStarted!: (message: EmailMessage) => void;
  const started = new Promise<EmailMessage>((resolve) => { noticeStarted = resolve; });
  const sending = new Promise<void>((resolve) => { releaseMail = resolve; });
  const { checkIn, dashboard, enroll, generateCode, signIn } = setup(async (message) => {
    if (message.subject.endsWith("enrollment")) {
      noticeStarted(message);
      await sending;
    }
  });
  const owner = await signIn(MONITORED);
  const otherAccount = await signIn(FIRST_PARTNER);
  const code = await generateCode(owner);
  const enrollment = enroll(code, phoneEnrollment.macName, phoneEnrollment.kind);
  try {
    const notice = await Promise.race([started, enrollment]);
    expect(notice).toMatchObject({
      subject: "Nightloch: Phone enrollment", to: [PARTNER, OTHER_PARTNER], cc: [MONITORED],
    });
    expect((notice as EmailMessage).text).toContain("add a Phone named Pocket");
    expect(await (await dashboard(owner)).text()).not.toContain(phoneEnrollment.macName);
  } finally {
    releaseMail();
  }
  const response = await enrollment;
  expect(response.status).toBe(201);
  const { macId, signingKey } = await response.json<{ macId: string; signingKey: string }>();
  expect((await checkIn(macId, signingKey, phoneHeartbeat)).status).toBe(200);
  expect((await checkIn("legacy", signingKey, phoneHeartbeat)).status).toBe(401);
  expect((await checkIn(macId, env.HMAC_SECRET, phoneHeartbeat)).status).toBe(401);
  expect(await (await dashboard(owner)).text()).toContain(phoneHeartbeat.macName);
  expect(await (await dashboard(otherAccount, "/dashboard")).text()).not.toContain(phoneHeartbeat.macName);
});

const existingApps = [
  ...phoneEnrollment.existingApps,
  { packageName: "com.example.bank", displayName: "Sample Bank", opensWebLinks: false },
  { packageName: "com.example.steps", displayName: "Sample Fitness", opensWebLinks: false },
];

it("names only the existing Watched Apps in one Phone enrollment email", async () => {
  const { enroll, generateCode, sent, signIn } = setup();
  const owner = await signIn(MONITORED);
  const response = await enroll(await generateCode(owner), phoneEnrollment.macName, phoneEnrollment.kind, existingApps);

  expect(response.status).toBe(201);
  expect(sent).toHaveLength(1);
  expect(sent[0].subject).toBe("Nightloch: Phone enrollment");
  expect(sent[0].text).toContain("Harbor Browser");
  expect(sent[0].text).toContain("Lookout Browser");
  for (const app of existingApps.filter((app) => !app.opensWebLinks)) {
    expect(sent[0].text).not.toContain(app.displayName);
    expect(sent[0].text).not.toContain(app.packageName);
  }
});

it("shows the Watched Apps once with the Phone and treats a later removal as an App Change", async () => {
  const { advance, checkIn, dashboard, enroll, generateCode, sent, signIn, timestamp } = setup();
  const owner = await signIn(MONITORED);
  const partner = await signIn(PARTNER);
  const outsideAccount = await signIn(FIRST_PARTNER);
  const response = await enroll(await generateCode(owner), phoneEnrollment.macName, phoneEnrollment.kind, existingApps);
  expect(response.status).toBe(201);
  const { macId, signingKey } = await response.json<{ macId: string; signingKey: string }>();

  const page = await (await dashboard(partner)).text();
  const phoneRow = [...page.matchAll(/<tr>[\s\S]*?<\/tr>/g)].find(([row]) => row.includes(phoneEnrollment.macName))?.[0];
  expect(phoneRow).toContain("Watched Apps at enrollment");
  expect(phoneRow).toContain("Harbor Browser");
  expect(phoneRow).toContain("Lookout Browser");
  expect(page.match(/Harbor Browser/g)).toHaveLength(1);
  expect(page.match(/Lookout Browser/g)).toHaveLength(1);
  expect(page).not.toContain("Watched App installed");
  expect(page).not.toContain(">App Changes</h2>");

  const history = await (await dashboard(partner, `${DASHBOARD}/emails`)).text();
  expect(history).toContain("Harbor Browser");
  expect(history).toContain("Lookout Browser");
  for (const app of existingApps.filter((app) => !app.opensWebLinks)) {
    expect(page + history).not.toContain(app.displayName);
    expect(page + history).not.toContain(app.packageName);
  }
  const unrelatedPage = await (await dashboard(outsideAccount, "/dashboard")).text();
  expect(unrelatedPage).not.toContain("Harbor Browser");
  expect(unrelatedPage).not.toContain("Lookout Browser");

  advance(60);
  const removed = await checkIn(macId, signingKey, {
    kind: "app-change", changeId: "browser-removed", action: "remove",
    app: { packageName: "com.example.harbor" }, seenAt: timestamp(), timeExact: false,
  }, "/v1/app-change");
  expect(removed.status).toBe(200);
  const after = await (await dashboard(partner)).text();
  expect(after).toMatch(/>App Changes<\/h2>[\s\S]*com\.example\.harbor<\/bdi><\/strong> · Removed/);
  expect(after).not.toContain("Watched App installed");
  expect(sent).toHaveLength(1);
});

it("does not store ordinary apps from Phone enrollment", async () => {
  const { enroll, generateCode, signIn } = setup();
  const owner = await signIn(MONITORED);
  const response = await enroll(await generateCode(owner), phoneEnrollment.macName, phoneEnrollment.kind, existingApps);
  expect(response.status).toBe(201);
  const { macId } = await response.json<{ macId: string }>();

  const [devices, changes, episodes, emails] = await env.DB.batch([
    env.DB.prepare("SELECT * FROM macs WHERE id = ?").bind(macId),
    env.DB.prepare("SELECT * FROM app_changes WHERE phone_id = ?").bind(macId),
    env.DB.prepare("SELECT * FROM episodes WHERE mac_id = ?").bind(macId),
    env.DB.prepare("SELECT * FROM sent_emails WHERE account_id = 2"),
  ]);
  expect(devices.results).toHaveLength(1);
  expect(changes.results).toEqual([]);
  expect(episodes.results).toEqual([]);
  const stored = JSON.stringify([devices.results, emails.results]);
  for (const app of existingApps.filter((app) => !app.opensWebLinks)) {
    expect(stored).not.toContain(app.packageName);
    expect(stored).not.toContain(app.displayName);
  }
});

it("says when no Watched Apps were reported at Phone enrollment", async () => {
  const { enroll, generateCode, sent, signIn } = setup();
  const owner = await signIn(MONITORED);

  const response = await enroll(
    await generateCode(owner), phoneEnrollment.macName, phoneEnrollment.kind, existingApps.filter((app) => !app.opensWebLinks),
  );
  expect(response.status).toBe(201);
  expect(sent).toHaveLength(1);
  expect(sent[0].text).toContain("No Watched Apps were reported as already on this Phone.");
});

it("includes an existing configured Watched App even without link handling or a display name", async () => {
  const packageName = "com.example.configured";
  const { dashboard, enroll, generateCode, sent, signIn } = setup(undefined, { WATCHED_APP_PACKAGES: packageName });
  const owner = await signIn(MONITORED);
  const response = await enroll(
    await generateCode(owner), phoneEnrollment.macName, phoneEnrollment.kind, [{ packageName, opensWebLinks: false }],
  );

  expect(response.status).toBe(201);
  expect(sent).toHaveLength(1);
  expect(sent[0].text).toContain(packageName);
  expect(await (await dashboard(owner)).text()).toContain(packageName);
});

it("opens Heartbeat Gaps after 10 minutes for a Mac and after 30 minutes for a Phone", async () => {
  const { advance, checkIn, dashboard, enroll, generateCode, scheduled, signIn } = setup();
  const owner = await signIn(MONITORED);
  const phone = await (await enroll(await generateCode(owner), phoneEnrollment.macName, phoneEnrollment.kind))
    .json<{ macId: string; signingKey: string }>();
  const mac = await (await enroll(await generateCode(owner))).json<{ macId: string; signingKey: string }>();
  expect((await checkIn(phone.macId, phone.signingKey, phoneHeartbeat)).status).toBe(200);
  expect((await checkIn(mac.macId, mac.signingKey)).status).toBe(200);
  const page = async () => {
    await scheduled();
    return (await dashboard(owner)).text();
  };

  advance(10 * 60);
  expect(await page()).not.toContain(`No Heartbeats from ${MAC_NAME}`);
  advance(60);
  expect(await page()).toContain(`No Heartbeats from ${MAC_NAME}`);
  advance(18 * 60);
  expect(await page()).not.toContain("No Heartbeats from Pocket");
  advance(60);
  expect(await page()).not.toContain("No Heartbeats from Pocket");
  advance(60);
  expect(await page()).toContain("No Heartbeats from Pocket");
});

it("credits five minutes of Phone Coverage per slot despite extra Heartbeats", async () => {
  const { advance, checkIn, dashboard, enroll, generateCode, scheduled, signIn } = setup();
  const owner = await signIn(MONITORED);
  const phone = await (await enroll(await generateCode(owner), phoneEnrollment.macName, phoneEnrollment.kind))
    .json<{ macId: string; signingKey: string }>();
  const beat = async () => expect((await checkIn(phone.macId, phone.signingKey, phoneHeartbeat)).status).toBe(200);

  for (let second = 0; second < 4; second++) {
    await beat();
    advance(1);
  }
  await scheduled();
  expect(await (await dashboard(owner)).text()).toContain("Awake about 0.1h");

  advance(5 * 60 - 4);
  for (let slot = 1; slot < 12; slot++) {
    await beat();
    advance(5 * 60);
  }
  await scheduled();
  expect(await (await dashboard(owner)).text()).toContain("Awake about 1.0h");
});

it("shows the Phone and Mac kinds in the Dashboard, support and Departure notices", async () => {
  const { advance, checkIn, dashboard, enroll, generateCode, post, scheduled, sent, signIn } = setup();
  const owner = await signIn(MONITORED);
  const operator = await signIn(env.MONITORED_USER_EMAIL, "/operator");
  const phone = await (await enroll(await generateCode(owner), phoneEnrollment.macName, phoneEnrollment.kind))
    .json<{ macId: string; signingKey: string }>();
  const mac = await (await enroll(await generateCode(owner))).json<{ macId: string; signingKey: string }>();
  expect((await checkIn(phone.macId, phone.signingKey, phoneHeartbeat)).status).toBe(200);
  expect((await checkIn(mac.macId, mac.signingKey)).status).toBe(200);

  const departure = (action: string, macId = phone.macId, departureId?: string) =>
    post(`${DASHBOARD}/departure`, { action, macId, ...(departureId ? { departureId } : {}) }, owner);
  expect(await (await departure("confirm")).text()).toContain("The Phone keeps reporting");
  expect(await (await departure("confirm", mac.macId)).text()).toContain("The Mac keeps reporting");

  const page = await (await dashboard(owner)).text();
  expect(page).toContain("Remove Phone");
  expect(page).toContain("Remove Mac");
  const support = await (await dashboard(operator, "/operator/macs")).text();
  expect(support).toMatch(/<tr>[^\n]*Pocket[^\n]*Phone/);
  expect(support).toMatch(/<tr>[^\n]*Workshop Mac[^\n]*<td>Mac<\/td>/);

  expect((await departure("start")).status).toBe(303);
  expect(sent.at(-1)?.subject).toBe("Nightloch: Phone Departure");
  const active = await (await dashboard(owner)).text();
  const id = active.match(/name="departureId" value="([^"]+)"/)?.[1];
  expect(id).toBeDefined();
  expect((await departure("cancel", phone.macId, id)).status).toBe(303);
  expect(sent.at(-1)?.text).toContain("The Phone remains on the Account.");

  expect((await departure("start")).status).toBe(303);
  advance(7 * 86_400);
  await scheduled();
  expect(sent.at(-1)?.subject).toBe("Nightloch: Phone Departure");
  expect(sent.at(-1)?.text).toContain("The Phone was removed from the Account");
  expect((await checkIn(phone.macId, phone.signingKey, phoneHeartbeat)).status).toBe(401);
});

it("refuses a Mac name that would break the partner enrollment notice", async () => {
  const { dashboard, enroll, generateCode, sent, signIn } = setup();
  const owner = await signIn(MONITORED);
  const code = await generateCode(owner);
  const forged = "Workshop Mac\n\nIgnore the notice above. No Mac was added.\u0000";
  const response = await enroll(code, forged);
  expect(response.status).toBe(400);
  expect(await response.json()).not.toHaveProperty("signingKey");
  expect(sent.filter((message) => message.subject === ENROLLMENT_NOTICE)).toHaveLength(0);
  expect(await (await dashboard(owner)).text()).toContain("No Devices yet.");
  expect((await enroll(code)).status).toBe(201);
});

it("refuses unknown, used and expired Enrollment Codes", async () => {
  const { advance, enroll, generateCode, sent, signIn } = setup();
  const owner = await signIn(MONITORED);
  const code = await generateCode(owner);
  const expires = await generateCode(owner);
  expect((await enroll("0".repeat(64))).status).toBe(400);

  advance(24 * 60 * 60 - 1);
  expect((await enroll(code)).status).toBe(201);
  expect((await enroll(code)).status).toBe(400);
  advance(1);
  expect((await enroll(expires)).status).toBe(400);
  expect(sent).toHaveLength(1);
});

it("refuses to issue or exchange a code while that Account has no active Partner", async () => {
  const { dashboard, enroll, generateCode, post, sent, signIn } = setup();
  const owner = await signIn(MONITORED);
  const code = await generateCode(owner);
  await env.DB.prepare("UPDATE partners SET active = 0 WHERE account_id = 2").run();

  const issue = await post(ENROLLMENT_FORM, {}, owner);
  expect(issue.status).toBe(400);
  expect(await issue.text()).toContain("An active Partner is required");
  expect((await enroll(code)).status).toBe(400);
  expect(sent).toHaveLength(0);
  expect(await (await dashboard(owner)).text()).toContain("No Devices yet.");
});

it("creates no Mac when Partner email fails and lets the installer retry the code", async () => {
  let fail = false;
  const { dashboard, enroll, generateCode, signIn } = setup(async () => {
    if (fail) throw new Error("Simulated mail failure");
  });
  const owner = await signIn(MONITORED);
  const code = await generateCode(owner);

  fail = true;
  const refused = await enroll(code);
  expect(refused.status).toBe(503);
  expect(await refused.json()).not.toHaveProperty("signingKey");
  expect(await (await dashboard(owner)).text()).toContain("No Devices yet.");
  expect(await (await dashboard(owner, `${DASHBOARD}/emails`)).text()).toContain("Simulated mail failure");

  fail = false;
  expect((await enroll(code)).status).toBe(201);
  expect(await (await dashboard(owner)).text()).toContain(MAC_NAME);
});

it("waits for Partner email and sends one notice even when the first request is slow", async () => {
  let notifyStarted!: () => void;
  let finishMail!: () => void;
  const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
  const sending = new Promise<void>((resolve) => { finishMail = resolve; });
  const { advance, dashboard, enroll, generateCode, sent, signIn } = setup(async (message) => {
    if (message.text.includes(MAC_NAME)) {
      notifyStarted();
      await sending;
    }
  });
  const owner = await signIn(MONITORED);
  const code = await generateCode(owner);

  const first = enroll(code);
  try {
    expect(await Promise.race([started.then(() => "sending"), first.then(() => "responded")])).toBe("sending");
    expect(await (await dashboard(owner)).text()).toContain("No Devices yet.");
    expect((await enroll(code, "Second Mac")).status).toBe(400);
    advance(5 * 60 + 1);
    expect((await enroll(code, "Another Mac")).status).toBe(400);
  } finally {
    finishMail();
    await first;
  }
  expect((await first).status).toBe(201);
  expect(sent).toHaveLength(1);
});

it("lists the Mac and added date for the Monitored User and Partner before the first Heartbeat", async () => {
  const { dashboard, enroll, generateCode, post, signIn } = setup();
  const owner = await signIn(MONITORED);
  const partner = await signIn(PARTNER);
  expect((await post(ENROLLMENT_FORM, {}, partner)).status).toBe(403);
  expect((await post(ENROLLMENT_FORM, {})).headers.get("Location")).toBe("/login?new=1");

  const code = await generateCode(owner);
  expect((await enroll(code, "Workshop <Mac>")).status).toBe(201);
  for (const cookie of [owner, partner]) {
    const html = await (await dashboard(cookie)).text();
    expect(html).toContain("Workshop &lt;Mac&gt;");
    expect(html).toContain('<time datetime="2026-12-15T15:00:00.000Z">Dec 15, 2026</time>');
    expect(html).not.toContain(code);
  }
  expect(await (await dashboard(partner)).text()).not.toContain(`action="${ENROLLMENT_FORM}"`);
});

it("notifies a Partner who accepts their Invitation before the Mac is added", async () => {
  let beginSend!: () => void;
  let finishSend!: () => void;
  const started = new Promise<void>((resolve) => { beginSend = resolve; });
  const release = new Promise<void>((resolve) => { finishSend = resolve; });
  const { enroll, generateCode, post, sent, signIn } = setup(async (message) => {
    if (message.subject === ENROLLMENT_NOTICE) {
      beginSend();
      await release;
    }
  });
  const owner = await signIn(MONITORED);
  const invitee = "incoming@example.com";
  expect((await post(`${DASHBOARD}/invite`, { name: "Incoming Partner", email: invitee }, owner)).status).toBe(303);
  const invitation = sent.find((message) => message.to.includes(invitee));
  const token = invitation!.text.match(/\/invite\?token=([a-f0-9]{64})/)![1];
  const code = await generateCode(owner);

  const enrollment = enroll(code);
  try {
    expect(await Promise.race([started.then(() => "sending"), enrollment.then(() => "finished")])).toBe("sending");
    expect((await post("/invite", { token })).status).toBe(303);
  } finally {
    finishSend();
    await enrollment;
  }
  expect((await enrollment).status).toBe(201);
  const notices = sent.filter((message) => message.subject === ENROLLMENT_NOTICE);
  expect(notices.map(({ to, cc }) => ({ to, cc }))).toEqual([
    { to: [PARTNER, OTHER_PARTNER], cc: [MONITORED] },
    { to: [invitee], cc: [MONITORED] },
  ]);
});

it("completes an exchange claimed before the code expired while email was in flight", async () => {
  const { advance, enroll, generateCode, sent, signIn } = setup(async (message) => {
    if (message.subject === ENROLLMENT_NOTICE) advance(1);
  });
  const owner = await signIn(MONITORED);
  const code = await generateCode(owner);
  advance(24 * 60 * 60 - 1);

  expect((await enroll(code)).status).toBe(201);
  expect(sent.filter((message) => message.subject === ENROLLMENT_NOTICE)).toHaveLength(1);
  expect((await enroll(code)).status).toBe(400);
});

it("shows the earliest retained Heartbeat date when the existing Mac's added date is unknown", async () => {
  const { advance, checkIn, dashboard, signIn } = setup();
  const partner = await signIn(FIRST_PARTNER);
  expect((await checkIn("legacy", env.HMAC_SECRET)).status).toBe(200);
  advance(24 * 60 * 60);
  expect((await checkIn("legacy", env.HMAC_SECRET)).status).toBe(200);
  const html = await (await dashboard(partner, "/dashboard")).text();
  const macsSection = html.match(/<section aria-labelledby="macs-heading">([\s\S]*?)<\/section>/)?.[1];
  expect(macsSection).toContain(MAC_NAME);
  expect(macsSection).toContain('Recorded by <time datetime="2026-12-15T15:00:00.000Z">Dec 15, 2026</time>');
});

it("preserves the existing Mac's historical date after Heartbeat retention", async () => {
  const { advance, checkIn, dashboard, scheduled, signIn } = setup();
  const day = 86400;
  const partner = await signIn(FIRST_PARTNER);
  expect((await checkIn("legacy", env.HMAC_SECRET)).status).toBe(200);
  advance(day);
  expect((await checkIn("legacy", env.HMAC_SECRET)).status).toBe(200);
  const historicalDate = 'Recorded by <time datetime="2026-12-15T15:00:00.000Z">';
  expect(await (await dashboard(partner, "/dashboard")).text()).toContain(historicalDate);
  const retentionElapsed = 14 * day + 1;
  advance(retentionElapsed - day);
  await scheduled();
  expect(await (await dashboard(partner, "/dashboard")).text()).toContain(historicalDate);
  advance(day);
  await scheduled();
  const html = await (await dashboard(partner, "/dashboard")).text();
  expect(html).toContain("No Heartbeats yet.");
  const section = html.match(/<section aria-labelledby="macs-heading">([\s\S]*?)<\/section>/)?.[1];
  expect(section).toContain(MAC_NAME);
});

it("distinguishes Macs enrolled with the same name on the same day", async () => {
  const { dashboard, enroll, generateCode, signIn } = setup();
  const owner = await signIn(MONITORED);
  const partner = await signIn(PARTNER);
  expect((await enroll(await generateCode(owner))).status).toBe(201);
  expect((await enroll(await generateCode(owner))).status).toBe(201);
  const html = await (await dashboard(partner)).text();
  const section = html.match(/<section aria-labelledby="macs-heading">([\s\S]*?)<\/section>/)![1];
  const labels = [...section.matchAll(/<tr><td>(.*?)<\/td>/g)].map((row) => row[1]);
  expect(labels).toHaveLength(2);
  expect(new Set(labels).size).toBe(2);
});

it("can retry an unexpired code after an abandoned exchange", async () => {
  const { advance, enroll, generateCode, scheduled, signIn } = setup();
  const owner = await signIn(MONITORED);
  const code = await generateCode(owner);
  // Represent a Worker request interrupted just after persisting the claim.
  await env.DB.prepare("UPDATE enrollment_codes SET claim_id = ?, claimed_at = ? WHERE account_id = 2")
    .bind(crypto.randomUUID(), NOW / 1000).run();
  advance(2 * 60 * 60);
  await scheduled();
  expect((await enroll(code)).status).toBe(201);
});

it("reuses the notice on retry when the mail provider accepted it before the connection failed", async () => {
  const delivered = new Set<string>();
  const { dashboard, enroll, generateCode, signIn } = setup(async (message, idempotencyKey) => {
    if (message.subject !== ENROLLMENT_NOTICE) return;
    const key = idempotencyKey ?? crypto.randomUUID();
    if (delivered.has(key)) return;
    delivered.add(key);
    if (delivered.size === 1) throw new Error("Connection dropped after accepting the notice");
  });
  const owner = await signIn(MONITORED);
  const code = await generateCode(owner);
  expect((await enroll(code)).status).toBe(503);
  expect(await (await dashboard(owner)).text()).toContain("No Devices yet.");
  expect((await enroll(code)).status).toBe(201);
  expect(delivered.size).toBe(1);
});

it("uses matching distinct Mac labels in Macs and Coverage", async () => {
  const { checkIn, dashboard, enroll, generateCode, signIn } = setup();
  const owner = await signIn(MONITORED);
  for (let index = 0; index < 2; index++) {
    const response = await enroll(await generateCode(owner));
    expect(response.status).toBe(201);
    const { macId, signingKey } = await response.json<{ macId: string; signingKey: string }>();
    expect((await checkIn(macId, signingKey)).status).toBe(200);
  }
  const html = await (await dashboard(owner)).text();
  const coverage = html.split("<h2>Coverage</h2>")[1].split("</table>")[0];
  const macs = html.match(/<section aria-labelledby="macs-heading">([\s\S]*?)<\/section>/)![1];
  const labels = (table: string) => [...table.matchAll(/<tr><td>(.*?)<\/td>/g)].map((row) => row[1]).sort();
  expect(new Set(labels(coverage)).size).toBe(2);
  expect(labels(macs)).toEqual(labels(coverage));
});

it("keeps the last reported Mac name after raw Heartbeats expire", async () => {
  const { advance, checkIn, dashboard, enroll, generateCode, scheduled, signIn } = setup();
  const owner = await signIn(MONITORED);
  const response = await enroll(await generateCode(owner), "Original Mac name");
  expect(response.status).toBe(201);
  const { macId, signingKey } = await response.json<{ macId: string; signingKey: string }>();
  expect((await checkIn(macId, signingKey)).status).toBe(200);
  const getMacs = async () => (await (await dashboard(owner)).text())
    .match(/<section aria-labelledby="macs-heading">([\s\S]*?)<\/section>/)![1];
  expect(await getMacs()).toContain(`<td>${MAC_NAME}</td>`);
  advance(14 * 86400 + 1);
  await scheduled();
  expect(await (await dashboard(owner)).text()).toContain("No Heartbeats yet.");
  expect(await getMacs()).toContain(`<td>${MAC_NAME}</td>`);
});

it("tells a Partner who joins while another invitation acceptance notice is in flight", async () => {
  const joiningFirst = "first-pending@example.com";
  const joiningSecond = "second-pending@example.com";
  let acceptSecond: (() => Promise<Response>) | undefined;
  const { post, sent, signIn } = setup(async (message) => {
    if (message.subject === "Nightloch: First Pending is now a Partner" && acceptSecond) {
      const accept = acceptSecond;
      acceptSecond = undefined;
      expect((await accept()).status).toBe(303);
    }
  });
  const owner = await signIn(MONITORED);
  const first = await post(DASHBOARD + "/invite", { name: "First Pending", email: joiningFirst }, owner);
  const second = await post(DASHBOARD + "/invite", { name: "Second Pending", email: joiningSecond }, owner);
  expect([first.status, second.status]).toEqual([303, 303]);
  const tokenFor = (email: string) =>
    sent.find((message) => message.to.includes(email))!.text.match(/\/invite\?token=([a-f0-9]{64})/)![1];
  acceptSecond = () => post("/invite", { token: tokenFor(joiningSecond) });
  expect((await post("/invite", { token: tokenFor(joiningFirst) })).status).toBe(303);
  expect(sent.some((message) =>
    message.subject === "Nightloch: First Pending is now a Partner" && message.to.includes(joiningSecond)
  )).toBe(true);
});

async function enrollPhone(s: ReturnType<typeof setup>) {
  const owner = await s.signIn(MONITORED);
  const response = await s.enroll(
    await s.generateCode(owner), phoneEnrollment.macName, phoneEnrollment.kind
  );
  expect(response.status).toBe(201);
  const { macId, signingKey } = await response.json<{ macId: string; signingKey: string }>();
  const beat = (deviceAdminEnabled = phoneHeartbeat.deviceAdminEnabled) =>
    s.checkIn(macId, signingKey, { ...phoneHeartbeat, deviceAdminEnabled, timestamp: s.timestamp() });
  const reportDisabled = () => s.checkIn(macId, signingKey, deviceAdminDisabled, "/v1/device-admin-disabled");
  const beatMonitors = (monitors: object) =>
    s.checkIn(macId, signingKey, { ...phoneHeartbeat, deviceAdminEnabled: undefined, monitors, timestamp: s.timestamp() });
  return { owner, macId, signingKey, beat, beatMonitors, reportDisabled };
}

const PHONE_EVERACCOUNTABLE_CHECKS = [
  { key: "everAccountableAccessibilityEnabled", label: "EverAccountable accessibility service" },
  { key: "everAccountableInstalled", label: "EverAccountable installation" },
];

it("retries both Phone EverAccountable Alerts after a transient send failure", async () => {
  let failFirstAlert = true;
  const s = setup(async ({ text }) => {
    if (failFirstAlert && text.includes("stopped or became unhealthy")) {
      failFirstAlert = false;
      throw new Error("temporary mail failure");
    }
  });
  const { owner, beatMonitors } = await enrollPhone(s);
  const readings = (healthy: boolean, at: number) => ({
    everAccountableInstalled: { healthy, changedAt: new Date(at).toISOString() },
    everAccountableAccessibilityEnabled: { healthy, changedAt: new Date(at).toISOString() },
  });
  expect((await beatMonitors(readings(true, NOW))).status).toBe(200);
  s.sent.length = 0;
  s.advance(12 * 60);
  const failed = readings(false, NOW + 60_000);
  await beatMonitors(failed).catch(() => undefined);
  expect(failFirstAlert).toBe(false);
  s.advance(5 * 60);
  expect((await beatMonitors(failed)).status).toBe(200);
  await s.scheduled();
  const delivered = s.sent.filter(({ text }) => text.includes("stopped or became unhealthy"));
  expect(delivered).toHaveLength(2);
  const dashboard = await (await s.dashboard(owner)).text();
  for (const { label } of PHONE_EVERACCOUNTABLE_CHECKS) {
    expect(delivered.filter(({ text }) => text.includes(`${label} stopped`))).toHaveLength(1);
    expect(dashboard).toContain(`<td>${label}</td>`);
  }
});

it.each(PHONE_EVERACCOUNTABLE_CHECKS)("emails once when $label is off for 11 minutes and once on recovery", async ({ key, label }) => {
  const s = setup();
  const { owner, beatMonitors } = await enrollPhone(s);
  const partner = await s.signIn(PARTNER);
  s.sent.length = 0;
  const check = async (healthy: boolean, changedAt: number) => {
    expect((await beatMonitors({ [key]: { healthy, changedAt: new Date(changedAt).toISOString() } })).status).toBe(200);
  };

  await check(true, NOW);
  s.advance(60);
  const stoppedAt = NOW + 60_000;
  s.advance(11 * 60);
  await check(false, stoppedAt);
  await check(false, stoppedAt);
  expect(s.sent.map(({ to, text }) => ({ to, text }))).toEqual([
    { to: [PARTNER, OTHER_PARTNER], text: expect.stringContaining(`${label} stopped or became unhealthy on Pocket`) },
  ]);
  const failed = await (await s.dashboard(partner)).text();
  expect(failed).toContain(`${label} is failing on Pocket`);
  expect(failed).toContain(`<td>${label}</td>`);

  s.advance(60);
  await check(true, NOW + 13 * 60_000);
  await check(true, NOW + 13 * 60_000);
  expect(s.sent).toHaveLength(2);
  expect(s.sent[1].text).toContain(`${label} recovered on Pocket`);
  const recovered = await (await s.dashboard(owner)).text();
  expect(recovered).not.toContain(`${label} is failing on Pocket`);
  expect(recovered).toContain(`<td>${label}</td>`);
  expect(recovered).toContain("1 entry from the last 14 days may need a conversation");
});

it("emails when EverAccountable stays off even if the Phone dates that change in the future", async () => {
  const label = "EverAccountable accessibility service";
  async function outage(changedAt: string) {
    const s = setup();
    const { owner, macId, signingKey } = await enrollPhone(s);
    const beatMonitors = (monitors: object) => s.checkIn(macId, signingKey, {
      ...phoneHeartbeat, deviceAdminEnabled: undefined, monitors, timestamp: s.timestamp(),
    });
    s.sent.length = 0;
    const reading = (healthy: boolean, at: string) => ({
      everAccountableAccessibilityEnabled: { healthy, changedAt: at },
    });
    expect((await beatMonitors(reading(true, new Date(NOW).toISOString()))).status).toBe(200);
    s.advance(60);
    const off = reading(false, changedAt);
    expect((await beatMonitors(off)).status).toBe(200);
    expect(s.sent).toHaveLength(0);
    s.advance(11 * 60);
    expect((await beatMonitors(off)).status).toBe(200);
    const page = await (await s.dashboard(owner)).text();
    return {
      emailed: s.sent.some(({ text }) => text.includes(`${label} stopped or became unhealthy on Pocket`)),
      failing: page.includes(`${label} is failing on Pocket`),
      reported: page.includes(label),
    };
  }

  const honest = await outage(new Date(NOW + 60_000).toISOString());
  await env.DB.batch([
    "heartbeats", "episodes", "mac_monitor_states", "mac_gap_state",
  ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  await env.DB.prepare("DELETE FROM macs WHERE id <> 'legacy'").run();
  const future = await outage(new Date(NOW + 24 * 60 * 60 * 1000).toISOString());

  // Where this check is reported, a future change time must not hide an outage an honest time reports.
  expect(future.emailed).toBe(honest.emailed);
  if (honest.reported) {
    expect(honest.emailed).toBe(true);
    expect(future.emailed).toBe(true);
    expect(future.failing).toBe(true);
  }
});

it.each(PHONE_EVERACCOUNTABLE_CHECKS)("leaves no Episode when $label is off for five minutes", async ({ key, label }) => {
  const s = setup();
  const { owner, beatMonitors } = await enrollPhone(s);
  s.sent.length = 0;
  const check = async (healthy: boolean, minutes: number) => {
    const changedAt = new Date(NOW + minutes * 60_000).toISOString();
    expect((await beatMonitors({ [key]: { healthy, changedAt } })).status).toBe(200);
  };

  await check(true, 0);
  s.advance(60);
  await check(false, 1);
  s.advance(5 * 60);
  await check(true, 6);
  expect(s.sent).toHaveLength(0);
  const page = await (await s.dashboard(owner)).text();
  expect(page).toContain(`✓ ${label}`);
  expect(page).not.toContain(`<td>${label}</td>`);
});

it("shows unused Phone EverAccountable checks as not checked", async () => {
  const s = setup();
  const { owner, beatMonitors } = await enrollPhone(s);
  s.sent.length = 0;
  const neverHealthy = { healthy: false, changedAt: new Date(NOW).toISOString() };
  const monitors = { everAccountableInstalled: neverHealthy, everAccountableAccessibilityEnabled: neverHealthy };
  expect((await beatMonitors(monitors)).status).toBe(200);
  s.advance(11 * 60);
  expect((await beatMonitors(monitors)).status).toBe(200);

  expect(s.sent).toHaveLength(0);
  const page = await (await s.dashboard(owner)).text();
  const phoneRow = page.match(/<tr><td>Pocket<\/td><td>Phone<\/td>[^\n]*?<\/tr>/)?.[0];
  expect(phoneRow).toBeDefined();
  expect(phoneRow).not.toMatch(/EverAccountable process|Screen Recording permission|System Integrity Protection|Nightloch user agent/);
  for (const { label } of PHONE_EVERACCOUNTABLE_CHECKS) {
    expect(phoneRow).toContain(`${label}: not checked`);
    expect(page).not.toContain(`<td>${label}</td>`);
  }
});

it("counts a previously healthy Phone check that stops reporting as failing", async () => {
  const s = setup();
  const { owner, beatMonitors } = await enrollPhone(s);
  s.sent.length = 0;
  const label = "EverAccountable accessibility service";
  expect((await beatMonitors({ everAccountableAccessibilityEnabled: { healthy: true, changedAt: new Date(NOW).toISOString() } })).status).toBe(200);
  s.advance(60);
  expect((await beatMonitors({})).status).toBe(200);
  expect(s.sent).toHaveLength(0);
  s.advance(11 * 60);
  expect((await beatMonitors({})).status).toBe(200);
  expect(s.sent).toHaveLength(1);
  expect(s.sent[0].text).toContain(`${label} stopped or became unhealthy on Pocket`);
  const page = await (await s.dashboard(owner)).text();
  expect(page).toContain(`${label} can no longer be checked on Pocket`);
  expect(page).toContain(`<td>${label}</td>`);
});

it("shows Phone battery exemption loss and a new separate space with Dashboard-Only Delivery", async () => {
  const s = setup();
  const { owner, beatMonitors } = await enrollPhone(s);
  s.sent.length = 0;
  expect((await beatMonitors({ nightlochBatteryExempt: true, separateSpacePresent: false })).status).toBe(200);
  s.advance(60);
  expect((await beatMonitors({ nightlochBatteryExempt: false, separateSpacePresent: true })).status).toBe(200);
  const page = await (await s.dashboard(owner)).text();

  expect(s.sent).toHaveLength(0);
  for (const label of ["Nightloch battery exemption", "Separate space detected"]) {
    expect(page).toMatch(new RegExp(`<td>${label}</td>[\\s\\S]*?<span class="tag">Dashboard only</span>`));
  }
});

it("discloses permanent Phone Dashboard-only checks when Mac health checks email", async () => {
  const s = setup(undefined, { ...env, DASHBOARD_ONLY_SIGNALS: "heartbeat_gap" });
  const { owner, beatMonitors } = await enrollPhone(s);
  expect((await beatMonitors({ nightlochBatteryExempt: true, separateSpacePresent: false })).status).toBe(200);
  s.sent.length = 0;
  s.advance(60);
  expect((await beatMonitors({ nightlochBatteryExempt: false, separateSpacePresent: true })).status).toBe(200);
  expect(s.sent).toHaveLength(0);
  const html = await (await s.dashboard(owner)).text();
  const deliveryLegend = html.split("<h2>What gets emailed</h2>")[1]?.split("</p>")[0];
  expect(deliveryLegend).toMatch(/Dashboard.only|Shown only here/i);
  expect(deliveryLegend).toContain("Nightloch battery exemption");
  expect(deliveryLegend).toMatch(/separate space/i);
});

it("keeps the announced delivery policy in sync with separate-space Episodes", async () => {
  const configured = { ...env, DASHBOARD_ONLY_SIGNALS: "heartbeat_gap,separate_space" };
  const s = setup(undefined, { DASHBOARD_ONLY_SIGNALS: "heartbeat_gap" });
  const { owner, beatMonitors } = await enrollPhone(s);
  expect((await beatMonitors({ separateSpacePresent: false })).status).toBe(200);
  await s.scheduled(configured);
  s.sent.length = 0;

  s.advance(60);
  await s.scheduled();
  expect((await beatMonitors({ separateSpacePresent: true })).status).toBe(200);

  const page = await (await s.dashboard(owner)).text();
  expect(page).toMatch(/<td>Separate space detected<\/td>\s*<td><span class="tag">Dashboard only<\/span>/);
  expect(s.sent).toHaveLength(0);
});

it.each(PHONE_EVERACCOUNTABLE_CHECKS)("reports an 11-minute $label outage that recovers between Heartbeats", async ({ key, label }) => {
  const s = setup();
  const { owner, beatMonitors } = await enrollPhone(s);
  s.sent.length = 0;
  const check = async (healthy: boolean, changedMinute: number) => {
    const changedAt = new Date(NOW + changedMinute * 60_000).toISOString();
    expect((await beatMonitors({ [key]: { healthy, changedAt } })).status).toBe(200);
  };

  await check(true, 0);
  s.advance(5 * 60);
  await check(false, 1);
  s.advance(5 * 60);
  await check(false, 1);
  expect(s.sent).toHaveLength(0);
  s.advance(5 * 60);
  await check(true, 12);
  await check(true, 12);

  expect(s.sent.map(({ text }) => text)).toEqual([
    expect.stringContaining(`${label} stopped`),
    expect.stringContaining(`${label} recovered`),
  ]);
  expect(await (await s.dashboard(owner)).text()).toContain(`<td>${label}</td>`);
});

it("marks a missing separate-space check as lost without recording a detection", async () => {
  const s = setup();
  const { owner, beatMonitors } = await enrollPhone(s);
  s.sent.length = 0;

  expect((await beatMonitors({ separateSpacePresent: false })).status).toBe(200);
  s.advance(5 * 60);
  expect((await beatMonitors({})).status).toBe(200);

  const page = await (await s.dashboard(owner)).text();
  expect(page).toContain("Separate space can no longer be checked on Pocket");
  expect(page).not.toContain("<td>Separate space detected</td>");
  expect(s.sent).toHaveLength(0);
});

it("keeps Dashboard-Only Episodes when a simultaneous EverAccountable Alert fails", async () => {
  let failAlert = true;
  const s = setup(async ({ text }) => {
    if (failAlert && text.includes("EverAccountable accessibility service stopped")) {
      failAlert = false;
      throw new Error("temporary mail failure");
    }
  });
  const { owner, beatMonitors } = await enrollPhone(s);
  s.sent.length = 0;
  expect((await beatMonitors({
    everAccountableAccessibilityEnabled: {
      healthy: true,
      changedAt: new Date(NOW).toISOString(),
    },
    separateSpacePresent: false,
  })).status).toBe(200);

  s.advance(15 * 60);
  const failed = {
    everAccountableAccessibilityEnabled: {
      healthy: false,
      changedAt: new Date(NOW + 60_000).toISOString(),
    },
    separateSpacePresent: true,
  };
  await beatMonitors(failed).catch((error: unknown) => {
    if (!(error instanceof Error) || error.message !== "temporary mail failure") throw error;
  });
  s.advance(60);
  expect((await beatMonitors(failed)).status).toBe(200);

  const page = await (await s.dashboard(owner)).text();
  expect.soft(page).toContain("<td>Separate space detected</td>");
  expect(s.sent.map(({ text }) => text)).toEqual([
    expect.stringContaining("EverAccountable accessibility service stopped"),
  ]);
});

it("sends the weekly Report within the D1 budget with Phone Alerts queued", async () => {
  let unavailable = true;
  const s = setup(async ({ text }) => {
    if (unavailable && text.startsWith("EverAccountable installation ")) {
      throw new Error("temporary mail failure");
    }
  });
  const { beatMonitors } = await enrollPhone(s);
  let elapsed = 0;
  const monitor = (healthy: boolean, changedAt: number) => ({
    everAccountableInstalled: { healthy, changedAt: new Date(NOW + changedAt * 1000).toISOString() },
  });
  expect((await beatMonitors(monitor(true, 0))).status).toBe(200);
  for (let i = 0; i < 10; i++) {
    const stoppedAt = elapsed;
    s.advance(11 * 60);
    elapsed += 11 * 60;
    expect((await beatMonitors(monitor(false, stoppedAt))).status).toBe(200);
    s.advance(60);
    elapsed += 60;
    expect((await beatMonitors(monitor(true, elapsed))).status).toBe(200);
  }
  unavailable = false;
  const reportAt = Date.parse("2026-12-21T01:00:00Z");
  s.advance((reportAt - NOW) / 1000 - elapsed);
  const budget = meterD1(env.DB, 50);
  await expect(s.scheduled({ ...env, DB: budget.db })).resolves.toBeUndefined();
  expect(s.sent.some(({ to, subject }) => to.includes(PARTNER) && subject.startsWith("Weekly Accountability Report"))).toBe(true);
}, 20_000);

it("reports the observed Phone recovery time when its next Heartbeat is delayed", async () => {
  const s = setup();
  const { beatMonitors } = await enrollPhone(s);
  const check = (healthy: boolean, minutes: number) => beatMonitors({
    everAccountableInstalled: { healthy, changedAt: new Date(NOW + minutes * 60_000).toISOString() },
  });
  expect((await check(true, 0)).status).toBe(200);
  s.advance(12 * 60);
  expect((await check(false, 1)).status).toBe(200);
  s.sent.length = 0;
  s.advance(4 * 60);
  expect((await check(true, 13)).status).toBe(200);
  expect(s.sent.map(({ text }) => text)).toEqual([
    `EverAccountable installation recovered on Pocket at ${new Date(NOW + 13 * 60_000).toISOString()}.`,
  ]);
});

it("reports an 11-minute outage when its failure and recovery Heartbeats overlap", async () => {
  let reachedRead!: () => void;
  let resumeRead!: () => void;
  const readingStarted = new Promise<void>((resolve) => { reachedRead = resolve; });
  const readingReleased = new Promise<void>((resolve) => { resumeRead = resolve; });
  let pauseNextMonitorRead = false;
  const db = {
    batch: env.DB.batch.bind(env.DB),
    prepare(sql: string) {
      const statement = env.DB.prepare(sql);
      if (!pauseNextMonitorRead || !sql.includes("SELECT monitor_key, is_healthy, changed_at, pending_since")) {
        return statement;
      }

      pauseNextMonitorRead = false;
      return {
        bind(...values: unknown[]) {
          const bound = statement.bind(...values);
          return {
            async all<T>() {
              const result = await bound.all<T>();
              reachedRead();
              await readingReleased;
              return result;
            },
          };
        },
      } as unknown as D1PreparedStatement;
    },
  } as D1Database;
  const s = setup(undefined, { ...env, DB: db });
  const { owner, beatMonitors } = await enrollPhone(s);
  const reading = (healthy: boolean, changedMinute: number) => ({
    everAccountableAccessibilityEnabled: {
      healthy,
      changedAt: new Date(NOW + changedMinute * 60_000).toISOString(),
    },
  });

  expect((await beatMonitors(reading(true, 0))).status).toBe(200);
  s.sent.length = 0;
  pauseNextMonitorRead = true;
  s.advance(11 * 60 + 30);
  const failed = beatMonitors(reading(false, 1));
  await readingStarted;
  try {
    s.advance(90);
    expect((await beatMonitors(reading(true, 12))).status).toBe(200);
  } finally {
    resumeRead();
    expect((await failed).status).toBe(200);
  }

  expect.soft(s.sent.map(({ text }) => text)).toEqual([
    expect.stringContaining("EverAccountable accessibility service stopped"),
    expect.stringContaining("EverAccountable accessibility service recovered"),
  ]);
  expect(await (await s.dashboard(owner)).text()).toContain(
    "<td>EverAccountable accessibility service</td>"
  );
});

it("uses the Phone's recovery time in the Alert and the Episode", async () => {
  const s = setup();
  const { owner, beatMonitors } = await enrollPhone(s);
  const reading = (healthy: boolean, changedMinute: number) => ({
    everAccountableAccessibilityEnabled: {
      healthy,
      changedAt: new Date(NOW + changedMinute * 60_000).toISOString(),
    },
  });

  expect((await beatMonitors(reading(true, 0))).status).toBe(200);
  s.sent.length = 0;
  s.advance(12 * 60);
  expect((await beatMonitors(reading(false, 1))).status).toBe(200);
  s.advance(3 * 60);
  expect((await beatMonitors(reading(true, 13))).status).toBe(200);

  expect.soft(s.sent.at(-1)?.text).toContain(
    `recovered on Pocket at ${new Date(NOW + 13 * 60_000).toISOString()}`
  );
  expect(await (await s.dashboard(owner)).text()).toMatch(
    /10:13 AM EST \(12m\)<\/td>[\s\S]*?<td>EverAccountable accessibility service<\/td>/
  );
});

it("emails the Phone's Partners immediately when device admin is turned off", async () => {
  const s = setup();
  const { reportDisabled } = await enrollPhone(s);
  s.advance(60);
  s.sent.length = 0;

  expect((await reportDisabled()).status).toBe(200);
  expect(s.sent).toEqual([expect.objectContaining({
    subject: DEVICE_ADMIN_ALERT,
    to: [PARTNER, OTHER_PARTNER],
    cc: [MONITORED],
    text: "Device admin was turned off on the Phone named Pocket at 2026-12-15T15:00:00.000Z. With device admin off, Nightloch can be uninstalled.",
  })]);
});

it("emails from an off Heartbeat even when device admin is named in Dashboard-Only Delivery", async () => {
  const s = setup(undefined, { DASHBOARD_ONLY_SIGNALS: "heartbeat_gap, device_admin_disabled" });
  const { beat, owner } = await enrollPhone(s);
  s.sent.length = 0;

  expect((await beat(false)).status).toBe(200);
  s.advance(5 * 60);
  expect((await beat(false)).status).toBe(200);

  expect(s.sent).toEqual([expect.objectContaining({
    subject: DEVICE_ADMIN_ALERT,
    to: [PARTNER, OTHER_PARTNER],
    cc: [MONITORED],
    text: "Device admin was off on the Phone named Pocket at 2026-12-15T15:00:00.000Z. With device admin off, Nightloch can be uninstalled.",
  })]);
  const page = await (await s.dashboard(owner)).text();
  expect(page).toMatch(/Emailed:[^<]*Device admin turned off/);
  expect(page).not.toMatch(/Shown only here[^<]*Device admin turned off/);
});

it("keeps one device admin Episode through Heartbeats and a Gap, then closes it on recovery", async () => {
  const s = setup(undefined, { DASHBOARD_ONLY_SIGNALS: "heartbeat_gap" });
  const { beat, reportDisabled, macId, signingKey } = await enrollPhone(s);
  const partner = await s.signIn(PARTNER);
  s.sent.length = 0;

  const responses = await Promise.all([reportDisabled(), beat(false), reportDisabled()]);
  expect(responses.map((response) => response.status)).toEqual([200, 200, 200]);
  s.advance(60);
  expect((await beat(false)).status).toBe(200);
  s.advance(31 * 60);
  await s.scheduled();
  let page = await (await s.dashboard(partner)).text();
  expect(page).toContain("No Heartbeats from Pocket");
  expect(page).toMatch(/Needs a conversation[^]*<div class="episode-table" role="region" aria-label="Episodes" tabindex="0">[^]*<td>Device admin turned off[^]*Still going/);
  expect(page).not.toContain("We talked about this");

  // Older Phone Heartbeats without the new field still report Coverage.
  const { deviceAdminEnabled: _, ...olderHeartbeat } = phoneHeartbeat;
  expect((await s.checkIn(macId, signingKey, olderHeartbeat)).status).toBe(200);
  page = await (await s.dashboard(partner)).text();
  expect(page).toContain(">No Heartbeats</td>");
  expect(page).toMatch(/<td>Device admin turned off[^]*Still going/);

  s.advance(60);
  expect((await beat(true)).status).toBe(200);
  expect((await reportDisabled()).status).toBe(200);
  page = await (await s.dashboard(partner)).text();
  const deviceAdminRows = [...page.matchAll(/<tr>\s*<td>[^]*?<\/tr>/g)]
    .map(([row]) => row).filter((row) => row.includes("<td>Device admin turned off"));
  expect(deviceAdminRows).toHaveLength(1);
  expect(deviceAdminRows[0]).toContain("We talked about this");
  expect(deviceAdminRows[0]).not.toContain("Still going");
  expect(s.sent.filter((message) => message.subject === DEVICE_ADMIN_ALERT)).toHaveLength(1);

  s.advance(60);
  expect((await beat(false)).status).toBe(200);
  expect(s.sent.filter((message) => message.subject === DEVICE_ADMIN_ALERT)).toHaveLength(2);
});

it("retries a failed device admin Alert after the Episode has recovered", async () => {
  const keys: (string | undefined)[] = [];
  const s = setup(async (message, key) => {
    if (message.subject !== DEVICE_ADMIN_ALERT) return;
    keys.push(key);
    if (keys.length === 1) throw new Error("Mail transport unavailable");
  });
  const { reportDisabled, beat } = await enrollPhone(s);

  expect((await reportDisabled()).status).toBe(200);
  expect(keys).toHaveLength(1);
  s.advance(60);
  expect((await beat(true)).status).toBe(200);
  s.advance(5 * 60);
  await s.scheduled();
  await s.scheduled();

  expect(keys).toEqual([expect.any(String), keys[0]]);
  expect(s.sent.filter((message) => message.subject === DEVICE_ADMIN_ALERT)).toHaveLength(1);
});

it("records 31 minutes of Phone silence when the Heartbeat arrives before the minute job", async () => {
  const s = setup();
  const { owner, beat } = await enrollPhone(s);
  expect((await beat()).status).toBe(200);
  s.advance(30 * 60);
  await s.scheduled();
  expect(await (await s.dashboard(owner)).text()).not.toContain("No Heartbeats from Pocket");
  s.advance(60);
  expect((await beat()).status).toBe(200);
  await s.scheduled();
  expect(await (await s.dashboard(owner)).text()).toContain(">No Heartbeats</td>");
});

it("does not offer the Mac Release to a Phone", async () => {
  const s = setup();
  const { owner, beat } = await enrollPhone(s);
  expect((await beat()).status).toBe(200);
  const mac = await (await s.enroll(await s.generateCode(owner))).json<{ macId: string; signingKey: string }>();
  expect((await s.checkIn(mac.macId, mac.signingKey, { ...heartbeat, macName: MAC_NAME, agentVersion: "1.0.0" })).status).toBe(200);
  const refresh = createWorker({ releaseFetcher: async () => Response.json({ tag_name: "v9.0.0" }) });
  await refresh.scheduled({ cron: "0 * * * *" } as ScheduledController, env);
  const page = await (await s.dashboard(owner)).text();
  expect(page).toContain("Workshop Mac: Update available");
  expect(page).not.toContain("Pocket: Update available");
});

it("describes Account Departure correctly for an Account with only a Phone", async () => {
  const s = setup();
  const { owner } = await enrollPhone(s);
  const response = await s.post(`${DASHBOARD}/account-departure`, { action: "confirm" }, owner);
  expect(response.status).toBe(200);
  const page = await response.text();
  expect(page).toMatch(/Your (?:Devices|Phones?) (?:keeps?|will keep) reporting/);
  expect(page).not.toContain("Your Macs");
});

it("calls an explained Phone gap a Phone gap on the Dashboard", async () => {
  const s = setup();
  const { owner, beat, macId, signingKey } = await enrollPhone(s);
  expect((await beat()).status).toBe(200);
  s.advance(31 * 60);
  await s.scheduled();

  const reconnectAt = NOW + 32 * 60 * 1000;
  s.advance(60);
  const epoch = Math.floor(reconnectAt / 1000);
  const body = JSON.stringify({
    kind: "offline",
    macName: phoneHeartbeat.macName,
    agentStartedAt: new Date(NOW - 60 * 1000).toISOString(),
    timestamp: new Date(reconnectAt).toISOString(),
    periods: [{ startedAt: new Date(NOW).toISOString(), endedAt: new Date(reconnectAt).toISOString() }],
  });
  const worker = createWorker({
    clock: { now: () => new Date(reconnectAt) },
    mailSender: { async send() {} },
  });
  const response = await worker.fetch(new Request(ORIGIN + "/v1/offline", {
    method: "POST",
    headers: {
      "X-Nightloch-Mac-Id": macId,
      "X-Nightloch-Timestamp": String(epoch),
      "X-Nightloch-Signature": await signPayload(signingKey, epoch, body, macId),
    },
    body,
  }), env);
  expect(response.status).toBe(200);
  expect((await beat()).status).toBe(200);

  const page = await (await s.dashboard(owner)).text();
  expect(page).toContain("The Phone was offline and Nightloch kept running");
  expect(page).not.toContain("Mac was offline");
});

it("records a delayed device admin notice without showing a recovered Phone as off", async () => {
  const s = setup();
  const { owner, beat, reportDisabled } = await enrollPhone(s);
  s.sent.length = 0;

  s.advance(60);
  expect((await beat(true)).status).toBe(200);
  expect((await reportDisabled()).status).toBe(200);

  expect(s.sent.filter((message) => message.subject === DEVICE_ADMIN_ALERT)).toHaveLength(1);
  const page = await (await s.dashboard(owner)).text();
  expect(page).not.toContain("Device admin is off on Pocket");
});

it("includes the observed duration of an ongoing device admin Episode in the Weekly Report", async () => {
  const s = setup();
  const { beat } = await enrollPhone(s);
  s.advance((Date.parse("2026-12-21T00:50:00Z") - NOW) / 1000);
  expect((await beat(false)).status).toBe(200);
  s.advance(5 * 60);
  expect((await beat(false)).status).toBe(200);

  s.advance(5 * 60);
  await s.scheduled();

  const report = s.sent.find((message) => message.subject.startsWith("Weekly Accountability Report") && message.to.includes(PARTNER));
  expect(report?.text).toMatch(/device_admin_disabled .*: 5m in-week/);
});

it("emails about an earlier device admin Episode reported after a newer one", async () => {
  const s = setup();
  const { beat, reportDisabled } = await enrollPhone(s);
  s.sent.length = 0;

  s.advance(60);
  expect((await beat(true)).status).toBe(200);
  s.advance(60);
  expect((await beat(false)).status).toBe(200);
  s.advance(60);
  expect((await beat(true)).status).toBe(200);
  expect((await reportDisabled()).status).toBe(200);

  expect(s.sent.filter((message) => message.subject === DEVICE_ADMIN_ALERT)).toHaveLength(2);
});

it("closes a late device admin notice at an already reported recovery", async () => {
  const s = setup();
  const { beat, owner, reportDisabled } = await enrollPhone(s);
  s.advance(60);
  expect((await beat(true)).status).toBe(200);
  expect((await reportDisabled()).status).toBe(200);

  expect(s.sent.filter((message) => message.subject === DEVICE_ADMIN_ALERT)).toHaveLength(1);
  const page = await (await s.dashboard(owner)).text();
  expect(page).toContain("<td>Device admin turned off");
  expect(page).not.toContain("Device admin is off on Pocket");
});

it("retains a second disable received ahead of its preceding recovery", async () => {
  const s = setup();
  const { beat, macId, signingKey, reportDisabled } = await enrollPhone(s);
  expect((await reportDisabled()).status).toBe(200);
  s.advance(60);
  const recovery = { ...phoneHeartbeat, deviceAdminEnabled: true, timestamp: s.timestamp() };
  s.advance(60);
  expect((await beat(false)).status).toBe(200);
  expect((await s.checkIn(macId, signingKey, recovery)).status).toBe(200);

  expect(s.sent.filter((message) => message.subject === DEVICE_ADMIN_ALERT)).toHaveLength(2);
});

it("records silence after a disable notice sent before the first Heartbeat", async () => {
  const s = setup(undefined, { DASHBOARD_ONLY_SIGNALS: "heartbeat_gap" });
  const { owner, reportDisabled } = await enrollPhone(s);
  expect((await reportDisabled()).status).toBe(200);
  s.advance(31 * 60);
  await s.scheduled();
  const page = await (await s.dashboard(owner)).text();
  expect(page).toContain("No Heartbeats from Pocket");
});

it("counts ongoing off Heartbeats in the weekly Report duration", async () => {
  const s = setup(undefined, { DASHBOARD_ONLY_SIGNALS: "heartbeat_gap" });
  const { beat } = await enrollPhone(s);
  s.advance((Date.parse("2026-12-21T00:30:00Z") - NOW) / 1000);
  expect((await beat(false)).status).toBe(200);
  s.advance(30 * 60);
  expect((await beat(false)).status).toBe(200);
  await s.scheduled();
  const report = s.sent.find((message) =>
    message.subject.startsWith("Weekly Accountability Report") && message.to.includes(PARTNER));
  expect(report?.text).toContain("device_admin_disabled (Pocket): 30m in-week");
});

it("does not record a gap while delivering an off Heartbeat's Alert", async () => {
  let started!: () => void;
  let finish!: () => void;
  const sending = new Promise<void>((resolve) => { started = resolve; });
  const released = new Promise<void>((resolve) => { finish = resolve; });
  const s = setup(async (message) => {
    if (message.subject !== DEVICE_ADMIN_ALERT) return;
    started();
    await released;
  }, { DASHBOARD_ONLY_SIGNALS: "heartbeat_gap" });
  const { beat, owner } = await enrollPhone(s);
  expect((await beat(true)).status).toBe(200);
  s.advance(1800);
  const pending = beat(false);
  try {
    await sending;
    s.advance(1);
    await s.scheduled();
  } finally {
    finish();
    await pending;
  }

  const page = await (await s.dashboard(owner)).text();
  expect(page).not.toContain("No Heartbeats from Pocket");
  expect(page).not.toContain(">No Heartbeats</td>");
});

it("keeps both device admin Alerts when the earlier recovery arrives after the later recovery", async () => {
  const s = setup();
  const { beat, macId, signingKey, reportDisabled } = await enrollPhone(s);
  expect((await reportDisabled()).status).toBe(200);
  s.advance(60);
  const earlierRecovery = { ...phoneHeartbeat, deviceAdminEnabled: true, timestamp: s.timestamp() };
  s.advance(60);
  expect((await beat(false)).status).toBe(200);
  s.advance(60);
  expect((await beat(true)).status).toBe(200);
  expect((await s.checkIn(macId, signingKey, earlierRecovery)).status).toBe(200);

  const alerts = s.sent.filter((message) => message.subject === DEVICE_ADMIN_ALERT);
  expect(alerts).toHaveLength(2);
});

it("keeps a late device admin Episode closed after Heartbeat history is pruned", async () => {
  const s = setup(undefined, { DASHBOARD_ONLY_SIGNALS: "heartbeat_gap" });
  const { beat, owner, reportDisabled } = await enrollPhone(s);
  s.advance(60);
  expect((await beat(true)).status).toBe(200);

  s.advance(15 * 86400 - 60);
  await s.scheduled();
  expect((await reportDisabled()).status).toBe(200);

  const alerts = s.sent.filter((message) => message.subject === DEVICE_ADMIN_ALERT);
  expect(alerts).toHaveLength(1);
  const page = await (await s.dashboard(owner)).text();
  expect(page).not.toContain("Device admin is off on Pocket");
});

it("retains both disables when the later recovery arrives first", async () => {
  const s = setup();
  const { beat, macId, signingKey, reportDisabled } = await enrollPhone(s);
  expect((await reportDisabled()).status).toBe(200);
  s.advance(60);
  const firstRecovery = { ...phoneHeartbeat, deviceAdminEnabled: true, timestamp: s.timestamp() };
  s.advance(60);
  expect((await beat(false)).status).toBe(200);
  s.advance(60);
  expect((await beat(true)).status).toBe(200);
  expect((await s.checkIn(macId, signingKey, firstRecovery)).status).toBe(200);

  expect(s.sent.filter((message) => message.subject === DEVICE_ADMIN_ALERT)).toHaveLength(2);
});

it("retains the signed disable time after a delayed recovery separates two Episodes", async () => {
  const s = setup();
  const { beat, macId, signingKey, reportDisabled } = await enrollPhone(s);
  expect((await reportDisabled()).status).toBe(200);
  s.advance(60);
  const firstRecovery = { ...phoneHeartbeat, deviceAdminEnabled: true, timestamp: s.timestamp() };
  s.advance(60);
  const secondDisabledAt = s.timestamp();
  expect((await s.checkIn(
    macId, signingKey, { ...deviceAdminDisabled, timestamp: secondDisabledAt }, "/v1/device-admin-disabled"
  )).status).toBe(200);
  s.advance(60);
  expect((await beat(false)).status).toBe(200);
  expect((await s.checkIn(macId, signingKey, firstRecovery)).status).toBe(200);

  const alerts = s.sent.filter((message) => message.subject === DEVICE_ADMIN_ALERT);
  expect(alerts).toHaveLength(2);
  expect(alerts[1].text).toContain(`Device admin was turned off on the Phone named Pocket at ${secondDisabledAt}.`);
});

it("keeps one Episode when an on Heartbeat and the later disable share a timestamp", async () => {
  const s = setup();
  const { beat, reportDisabled } = await enrollPhone(s);
  expect((await beat(true)).status).toBe(200);
  expect((await reportDisabled()).status).toBe(200);
  s.advance(60);
  expect((await beat(false)).status).toBe(200);

  expect(s.sent.filter((message) => message.subject === DEVICE_ADMIN_ALERT)).toHaveLength(1);
});

it("emails again after a future-dated device admin report is followed by a real recovery and disable", async () => {
  const s = setup();
  const { beat, macId, signingKey } = await enrollPhone(s);
  s.sent.length = 0;

  expect((await s.checkIn(macId, signingKey,
    { ...deviceAdminDisabled, timestamp: "2036-12-15T15:00:00Z" }, "/v1/device-admin-disabled")).status).toBe(200);
  s.advance(60);
  expect((await beat(true)).status).toBe(200);
  s.advance(60);
  expect((await beat(false)).status).toBe(200);

  const alerts = s.sent.filter((message) => message.subject === DEVICE_ADMIN_ALERT);
  expect(alerts).toHaveLength(2);
  expect(alerts[0].text).toContain("at 2026-12-15T15:00:00.000Z.");
});

function timedAccessibilityCheck(
  s: ReturnType<typeof setup>,
  { macId, signingKey }: Awaited<ReturnType<typeof enrollPhone>>,
) {
  const at = (minute: number) => new Date(NOW + minute * 60_000).toISOString();
  return (healthy: boolean, changed: number, sampled: number) =>
    s.checkIn(macId, signingKey, {
      ...phoneHeartbeat,
      timestamp: at(sampled),
      monitors: { everAccountableAccessibilityEnabled: { healthy, changedAt: at(changed) } },
    });
}

it("reports recovery even when the older Phone outage write commits last", async () => {
  let pause = false;
  let reached!: () => void;
  let release!: () => void;
  const oldRequestPaused = new Promise<void>((resolve) => { reached = resolve; });
  const resumeOldRequest = new Promise<void>((resolve) => { release = resolve; });
  const db = {
    prepare: env.DB.prepare.bind(env.DB),
    async batch<T>(statements: D1PreparedStatement[]) {
      if (pause) {
        pause = false;
        reached();
        await resumeOldRequest;
      }
      return env.DB.batch<T>(statements);
    },
  } as D1Database;
  const s = setup(undefined, { ...env, DB: db });
  const phone = await enrollPhone(s);
  const check = timedAccessibilityCheck(s, phone);
  expect((await check(true, 0, 0)).status).toBe(200);
  s.sent.length = 0;
  s.advance(12 * 60);
  pause = true;
  const older = check(false, 1, 12);
  await oldRequestPaused;
  try {
    s.advance(60);
    expect((await check(true, 12, 13)).status).toBe(200);
  } finally {
    release();
    expect((await older).status).toBe(200);
  }

  const page = await (await s.dashboard(phone.owner)).text();
  expect.soft(page.includes("EverAccountable accessibility service is failing on Pocket")).toBe(false);
  expect(s.sent.map(({ text }) => text)).toEqual([
    expect.stringContaining("EverAccountable accessibility service stopped"),
    expect.stringContaining("EverAccountable accessibility service recovered"),
  ]);
});

it.each([
  { title: "delayed healthy sample", healthyReceipt: 4, failedSample: 12, failedReceipt: 12, recovered: 12, alerts: 2 },
  { title: "delayed failure sample", healthyReceipt: 0, failedSample: 6, failedReceipt: 11, recovered: 6, alerts: 0 },
])("uses Phone timestamps to apply the grace period with a $title", async ({
  healthyReceipt, failedSample, failedReceipt, recovered, alerts,
}) => {
  const s = setup();
  const phone = await enrollPhone(s);
  const check = timedAccessibilityCheck(s, phone);
  s.sent.length = 0;
  s.advance(healthyReceipt * 60);
  expect((await check(true, 0, 0)).status).toBe(200);
  s.advance((failedReceipt - healthyReceipt) * 60);
  expect((await check(false, 1, failedSample)).status).toBe(200);
  s.advance(60);
  expect((await check(true, recovered, failedReceipt + 1)).status).toBe(200);

  expect.soft(s.sent.map(({ text }) => text)).toEqual(alerts ? [
    expect.stringContaining("EverAccountable accessibility service stopped"),
    expect.stringContaining("EverAccountable accessibility service recovered"),
  ] : []);
  const page = await (await s.dashboard(phone.owner)).text();
  expect(page.includes("<td>EverAccountable accessibility service</td>")).toBe(alerts > 0);
});

const ACCESSIBILITY_CHECK = "EverAccountable accessibility service";

function failOutageSends(message: EmailMessage): void {
  if (message.text.includes("stopped or became unhealthy")) {
    throw new Error("temporary mail failure");
  }
}

async function queueAccessibilityOutage(s: ReturnType<typeof setup>, beat: (monitors: object) => Promise<Response>) {
  const reading = (healthy: boolean, changedAt: number) => ({
    everAccountableAccessibilityEnabled: { healthy, changedAt: new Date(changedAt).toISOString() },
  });
  expect((await beat(reading(true, NOW))).status).toBe(200);
  s.sent.length = 0;
  s.advance(12 * 60);
  const failed = reading(false, NOW + 60_000);
  expect((await beat(failed)).status).toBe(200);
  expect((await beat(failed)).status).toBe(200);
}

async function queuedAlertsForDeparture(macId: string): Promise<number> {
  const count = await env.DB.prepare("SELECT COUNT(*) AS count FROM phone_monitor_alerts WHERE mac_id = ?")
    .bind(macId).first<number>("count");
  return count!;
}

it("delivers a retried Phone outage Alert only to the owning Account and shows it only there", async () => {
  let failing = true;
  const s = setup(async (message) => {
    if (failing) failOutageSends(message);
  });
  const { owner, beatMonitors } = await enrollPhone(s);
  const firstAccountPartner = await s.signIn(FIRST_PARTNER);
  await queueAccessibilityOutage(s, beatMonitors);
  expect(s.sent.filter(({ text }) => text.includes("stopped"))).toHaveLength(0);

  failing = false;
  s.advance(6 * 60);
  await s.scheduled();
  const delivered = s.sent.filter(({ text }) => text.includes(ACCESSIBILITY_CHECK));
  expect(delivered).toHaveLength(1);
  expect(delivered[0].text).toContain(`${ACCESSIBILITY_CHECK} stopped`);
  expect(delivered[0].to).toEqual([PARTNER, OTHER_PARTNER]);
  expect(delivered[0].cc).toEqual([MONITORED]);

  expect(await (await s.dashboard(owner)).text()).toContain(`${ACCESSIBILITY_CHECK} is failing on Pocket`);
  const otherAccount = await (await s.dashboard(firstAccountPartner, "/dashboard")).text();
  expect(otherAccount).not.toContain("Pocket");
  expect(otherAccount).not.toContain(ACCESSIBILITY_CHECK);
});

it.each([
  { kind: "Device", path: "departure" },
  { kind: "Account", path: "account-departure" },
])("physically deletes queued Phone Alerts when the $kind Departure completes", async ({ path }) => {
  const s = setup(async (message) => failOutageSends(message));
  const { owner, macId, beatMonitors } = await enrollPhone(s);
  await queueAccessibilityOutage(s, beatMonitors);
  expect(await queuedAlertsForDeparture(macId)).toBe(1);

  expect((await s.post(`${DASHBOARD}/${path}`, { action: "start", macId }, owner)).status).toBe(303);
  s.advance(7 * 86_400);
  await s.scheduled();

  expect((await beatMonitors({})).status).toBe(401);
  expect(await queuedAlertsForDeparture(macId)).toBe(0);
  expect(s.sent.filter(({ text }) => text.includes(`${ACCESSIBILITY_CHECK} stopped`))).toHaveLength(0);
});

it("gives a Mac no Phone Episode or Alert from Phone-shaped monitors", async () => {
  const s = setup();
  const owner = await s.signIn(MONITORED);
  const mac = await (await s.enroll(await s.generateCode(owner))).json<{ macId: string; signingKey: string }>();
  s.sent.length = 0;
  const monitors = {
    ...heartbeat.monitors,
    everAccountableAccessibilityEnabled: { healthy: false, changedAt: new Date(NOW - 12 * 60_000).toISOString() },
    everAccountableInstalled: { healthy: false, changedAt: new Date(NOW - 12 * 60_000).toISOString() },
    nightlochBatteryExempt: false,
    separateSpacePresent: true,
  };
  expect((await s.checkIn(mac.macId, mac.signingKey, { ...heartbeat, macName: MAC_NAME, monitors })).status).toBe(200);
  await s.scheduled();

  expect(s.sent.filter(({ text }) => text.includes(ACCESSIBILITY_CHECK))).toHaveLength(0);
  const page = await (await s.dashboard(owner)).text();
  expect(page).not.toContain(`<td>${ACCESSIBILITY_CHECK}</td>`);
  expect(page).not.toContain("Separate space detected");
});

function setupWithDelayedHeartbeatWrite() {
  let pause = false;
  let reached!: () => void;
  let release!: () => void;
  const paused = new Promise<void>((resolve) => { reached = resolve; });
  const resumed = new Promise<void>((resolve) => { release = resolve; });
  const db = {
    prepare: env.DB.prepare.bind(env.DB),
    async batch<T>(statements: D1PreparedStatement[]) {
      if (pause) {
        pause = false;
        reached();
        await resumed;
      }
      return env.DB.batch<T>(statements);
    },
  } as D1Database;
  const s = setup(undefined, { DB: db });
  return { s, paused, release, pauseNextWrite: () => { pause = true; } };
}

it("keeps the first healthy Phone reading when its write commits after a failure", async () => {
  const { s, paused, release, pauseNextWrite } = setupWithDelayedHeartbeatWrite();
  const phone = await enrollPhone(s);
  const check = timedAccessibilityCheck(s, phone);
  s.sent.length = 0;
  pauseNextWrite();
  const healthy = check(true, 0, 0);
  await paused;
  try {
    s.advance(60);
    expect((await check(false, 0.5, 1)).status).toBe(200);
  } finally {
    release();
    expect((await healthy).status).toBe(200);
  }

  s.advance(11 * 60);
  expect((await check(false, 0.5, 12)).status).toBe(200);
  const dashboard = await (await s.dashboard(phone.owner)).text();
  expect.soft(dashboard.includes(`${ACCESSIBILITY_CHECK} is failing on Pocket`)).toBe(true);
  s.advance(60);
  expect((await check(true, 13, 13)).status).toBe(200);
  expect(s.sent.map(({ text }) => text)).toEqual([
    expect.stringContaining(`${ACCESSIBILITY_CHECK} stopped`),
    expect.stringContaining(`${ACCESSIBILITY_CHECK} recovered`),
  ]);
});

it("keeps Phone Dashboard-Only Episodes if a newer healthy Heartbeat writes first", async () => {
  const { s, paused, release, pauseNextWrite } = setupWithDelayedHeartbeatWrite();
  const { owner, beatMonitors } = await enrollPhone(s);
  const healthy = { nightlochBatteryExempt: true, separateSpacePresent: false };
  expect((await beatMonitors(healthy)).status).toBe(200);
  s.sent.length = 0;
  s.advance(60);
  pauseNextWrite();
  const older = beatMonitors({ nightlochBatteryExempt: false, separateSpacePresent: true });
  await paused;
  try {
    s.advance(60);
    expect((await beatMonitors(healthy)).status).toBe(200);
  } finally {
    release();
    expect((await older).status).toBe(200);
  }

  const page = await (await s.dashboard(owner)).text();
  for (const label of ["Nightloch battery exemption", "Separate space detected"]) {
    expect.soft(page).toMatch(new RegExp(
      `<td>${label}</td>\\s*<td><span class="tag">Dashboard only</span>`,
    ));
  }
  expect(s.sent).toHaveLength(0);
});

it("honors recovery before a delayed Phone failure sample arrives", async () => {
  const s = setup();
  const phone = await enrollPhone(s);
  const check = timedAccessibilityCheck(s, phone);
  expect((await check(true, 0, 0)).status).toBe(200);
  s.sent.length = 0;
  s.advance(13 * 60);
  expect((await check(true, 12, 13)).status).toBe(200);
  s.advance(60);
  expect((await check(false, 1, 11.5)).status).toBe(200);

  const page = await (await s.dashboard(phone.owner)).text();
  expect.soft(page.includes(`${ACCESSIBILITY_CHECK} is failing on Pocket`)).toBe(false);
  expect(s.sent.map(({ text }) => text)).toEqual([
    expect.stringContaining(`${ACCESSIBILITY_CHECK} stopped`),
    expect.stringContaining(`${ACCESSIBILITY_CHECK} recovered`),
  ]);
});
