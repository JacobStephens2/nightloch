import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, expect, it } from "vitest";
import install from "../../contracts/app-change-install.json";
import packageOnlyRemoval from "../../contracts/app-change-remove-package-only.json";
import removal from "../../contracts/app-change-remove.json";
import { signPayload } from "../src/hmac";
import { EmailMessage } from "../src/types";
import { createWorker } from "../src/worker";

const ORIGIN = "https://app.nightloch.com";
const NOW = Date.parse("2026-12-15T15:10:00Z") / 1000;
const OWNER = "alex@example.com";
const PARTNER = "sam@example.com";
const OPERATOR = "operator@example.com";
const DASHBOARD = "/accounts/2/dashboard";
const PHONE_ID = "pocket-phone";
const PHONE_KEY = "pocket-signing-key";

function setup() {
  let now = NOW;
  const sent: EmailMessage[] = [];
  const settings = { ...env, OPERATOR_EMAIL: OPERATOR };
  const worker = createWorker({
    clock: { now: () => new Date(now * 1000) },
    mailSender: { async send(message) { sent.push(message); } },
    onionooFetcher: async () => '{"relays":[]}',
  });
  function request(path: string, init?: RequestInit) {
    return worker.fetch(new Request(new URL(path, ORIGIN), init), settings);
  }
  function post(path: string, fields: Record<string, string>, cookie?: string) {
    return request(path, {
      method: "POST",
      body: new URLSearchParams(fields),
      headers: cookie ? { Cookie: cookie } : {},
    });
  }
  async function signIn(email: string, prefix = "") {
    expect((await post(`${prefix}/login`, { email })).status).toBe(200);
    const token = sent.pop()!.text.match(/\/auth\?token=([a-f0-9]{64})/)![1];
    const response = await post(`${prefix}/auth`, { token });
    expect(response.status).toBe(303);
    return response.headers.get("Set-Cookie")!.split(";")[0];
  }
  async function checkIn(payload: unknown, macId = PHONE_ID, key = PHONE_KEY) {
    const body = JSON.stringify(payload);
    return request("/v1/app-change", {
      method: "POST",
      body,
      headers: {
        "X-Nightloch-Mac-Id": macId,
        "X-Nightloch-Timestamp": String(now),
        "X-Nightloch-Signature": await signPayload(key, now, body, macId),
      },
    });
  }
  const dashboard = (cookie: string, path = DASHBOARD) => request(path, { headers: { Cookie: cookie } });
  const advance = (seconds: number) => { now += seconds; };
  const scheduled = () => worker.scheduled({ cron: "* * * * *" } as ScheduledController, settings);
  return { advance, checkIn, dashboard, post, request, scheduled, sent, signIn };
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM accounts WHERE id IN (1, 2)"),
    env.DB.prepare("DELETE FROM sessions WHERE is_operator = 1"),
    env.DB.prepare("INSERT INTO accounts (id, monitored_user_email, created_at) VALUES (1, ?, ?), (2, ?, ?)")
      .bind("other@example.com", NOW, OWNER, NOW),
    env.DB.prepare("INSERT INTO partners (account_id, name, email) VALUES (2, 'Sam', ?)")
      .bind(PARTNER),
    env.DB.prepare("INSERT INTO macs (id, account_id, signing_key, kind, name) VALUES (?, 2, ?, 'phone', 'Pocket')")
      .bind(PHONE_ID, PHONE_KEY),
  ]);
});

function appChanges(page: string): string {
  return page.match(/<h2[^>]*>App Changes<\/h2>([\s\S]*?)<\/section>/)?.[1] ?? "";
}

it("shows installs and removals below what needs a conversation for the Account's Partner and Monitored User", async () => {
  const { checkIn, dashboard, request, sent, signIn } = setup();
  const partner = await signIn(PARTNER);
  const owner = await signIn(OWNER);
  const other = await signIn("other@example.com");
  expect((await checkIn(install)).status).toBe(200);
  expect((await checkIn(removal)).status).toBe(200);
  expect(sent).toEqual([]);

  for (const cookie of [partner, owner]) {
    const response = await dashboard(cookie);
    expect(response.status).toBe(200);
    const page = await response.text();
    const changes = appChanges(page);
    expect(page).toMatch(/Needs a conversation[\s\S]*<h2[^>]*>App Changes<\/h2>/);
    expect(changes.match(/Paper Notes/g)).toHaveLength(2);
    expect(changes.match(/com\.example\.notes/g)).toHaveLength(2);
    expect(changes.match(/Google Play/g)).toHaveLength(2);
    expect(changes.match(/Pocket/g)).toHaveLength(2);
    expect(changes).toContain("Installed");
    expect(changes).toContain("Removed");
    expect(changes).toContain("10:00 AM EST");
    expect(changes).toContain("10:10 AM EST");
  }

  const otherAccount = await dashboard(other, "/dashboard");
  expect(otherAccount.status).toBe(200);
  expect(await otherAccount.text()).not.toContain("Paper Notes");
  for (const response of [await dashboard(other), await request(DASHBOARD)]) {
    expect(response.status).toBe(303);
    expect(await response.text()).not.toContain("Paper Notes");
  }
});

it("keeps one App Change when the Phone retries, including concurrent deliveries", async () => {
  const { advance, checkIn, dashboard, signIn } = setup();
  const partner = await signIn(PARTNER);
  const responses = await Promise.all([checkIn(removal), checkIn(removal)]);
  expect(responses.map((response) => response.status)).toEqual([200, 200]);
  advance(120);
  expect((await checkIn(removal)).status).toBe(200);
  const changes = appChanges(await (await dashboard(partner)).text());
  expect(changes.match(/Paper Notes/g)).toHaveLength(1);
  expect(changes).not.toContain("Reported late");
});

it("shows when a late change was seen and calls out an unknown exact time", async () => {
  const { checkIn, dashboard, signIn } = setup();
  const partner = await signIn(PARTNER);
  expect((await checkIn(install)).status).toBe(200);
  expect((await checkIn(packageOnlyRemoval)).status).toBe(200);
  const changes = appChanges(await (await dashboard(partner)).text());
  expect(changes).toMatch(/Paper Notes[\s\S]*?10:00 AM EST<\/time> · Reported late/);
  expect(changes).toMatch(/com\.example\.weather[\s\S]*?Found <time[^>]+>[^<]+10:05 AM EST<\/time> · Exact time unknown/);
  expect(changes).toContain("Install source: <bdi>Unknown</bdi>");
});

it("renders a name with controls, markup and an overlong suffix as bounded plain text", async () => {
  const { checkIn, dashboard, signIn } = setup();
  const partner = await signIn(PARTNER);
  const displayName = `<strong>Notes</strong>\u0000\n\u0085\u202e${"x".repeat(400)}`;
  expect((await checkIn({ ...install, app: { ...install.app, displayName } })).status).toBe(200);
  const changes = appChanges(await (await dashboard(partner)).text());
  expect(changes).toContain("&lt;strong&gt;Notes&lt;/strong&gt;");
  expect(changes).not.toContain("<strong>Notes</strong>");
  expect(changes).not.toMatch(/[\u0000\u0085\u202e]/);
  expect(changes).not.toContain("x".repeat(128));
  expect(changes).toContain("com.example.notes");
});

it("accepts App Changes only from a signed Phone and requires a valid change", async () => {
  const { checkIn, dashboard, signIn } = setup();
  const partner = await signIn(PARTNER);
  await env.DB.prepare(
    "INSERT INTO macs (id, account_id, signing_key, name) VALUES ('workshop', 2, 'mac-key', 'Workshop')"
  ).run();
  expect((await checkIn(install, PHONE_ID, "wrong-key")).status).toBe(401);
  expect((await checkIn(install, "workshop", "mac-key")).status).toBe(403);
  for (const invalid of [
    { ...install, kind: "heartbeat" },
    { ...install, changeId: "" },
    { ...install, action: "update" },
    { ...install, seenAt: "no time" },
    { ...install, timeExact: "false" },
    { ...install, app: {} },
  ]) {
    expect((await checkIn(invalid)).status).toBe(400);
  }
  expect(await (await dashboard(partner)).text()).not.toContain("Paper Notes");
});

it("keeps App Changes out of the Operator support view", async () => {
  const { checkIn, dashboard, signIn } = setup();
  const operator = await signIn(OPERATOR, "/operator");
  expect((await checkIn(install)).status).toBe(200);
  const response = await dashboard(operator, "/operator/macs");
  expect(response.status).toBe(200);
  const support = await response.text();
  expect(support).toContain("Device support");
  expect(support).not.toMatch(/App Changes|Paper Notes|com\.example\.notes|Google Play/);
  expect((await dashboard(operator)).status).toBe(303);
});

it("discloses Phone reporting, who sees every app, and retention on the public privacy page", async () => {
  const { request } = setup();
  const response = await request("https://nightloch.com/privacy");
  expect(response.status).toBe(200);
  const page = await response.text();
  expect(page).toMatch(/Phone sends[\s\S]*installed or removed[\s\S]*app name[\s\S]*package name[\s\S]*opens web links[\s\S]*install source[\s\S]*signing certificate fingerprint[\s\S]*when it was seen/);
  expect(page).toContain("Partners see every app by name");
  expect(page).toContain("App Changes for 365 days");
});

it("physically prunes App Changes older than 365 days and keeps newer ones", async () => {
  const { advance, checkIn, scheduled } = setup();
  const oldInstall = { ...install, seenAt: "2026-12-15T14:59:59Z" };
  expect((await checkIn(oldInstall)).status).toBe(200);
  expect((await checkIn(removal)).status).toBe(200);
  advance(365 * 86_400 - 600);
  await scheduled();
  // Lifecycle exception: the Dashboard can't tell us whether a row was physically deleted.
  const storedIds = async () => (await env.DB.prepare("SELECT change_id FROM app_changes").all<{ change_id: string }>())
    .results.map((row) => row.change_id);
  expect(await storedIds()).toEqual([removal.changeId]);
  expect((await checkIn(oldInstall)).status).toBe(200);
  expect(await storedIds()).toEqual([removal.changeId]);
});

it("physically deletes only the departing Account's App Changes when its Departure completes", async () => {
  const { advance, checkIn, dashboard, post, scheduled, signIn } = setup();
  const owner = await signIn(OWNER);
  await env.DB.prepare(
    "INSERT INTO macs (id, account_id, signing_key, kind, name) VALUES ('other-phone', 1, 'other-key', 'phone', 'Spare')"
  ).run();
  expect((await checkIn(install)).status).toBe(200);
  expect((await checkIn(install, "other-phone", "other-key")).status).toBe(200);
  expect((await post(`${DASHBOARD}/account-departure`, { action: "start" }, owner)).status).toBe(303);
  expect((await checkIn(removal)).status).toBe(200);
  expect(appChanges(await (await dashboard(owner)).text()).match(/Paper Notes/g)).toHaveLength(2);
  advance(7 * 86_400);
  await scheduled();
  expect((await checkIn(removal)).status).toBe(401);
  const { results } = await env.DB.prepare("SELECT account_id, change_id FROM app_changes").all();
  expect(results).toEqual([{ account_id: 1, change_id: install.changeId }]);
});

it("does not mark a promptly sent App Change late when the Phone clock is slow", async () => {
  const { dashboard, request, signIn } = setup();
  const partner = await signIn(PARTNER);
  const phoneNow = NOW - 120;
  const body = JSON.stringify({ ...install, seenAt: new Date(phoneNow * 1000).toISOString() });

  const response = await request("/v1/app-change", {
    method: "POST",
    body,
    headers: {
      "X-Nightloch-Mac-Id": PHONE_ID,
      "X-Nightloch-Timestamp": String(phoneNow),
      "X-Nightloch-Signature": await signPayload(PHONE_KEY, phoneNow, body, PHONE_ID),
    },
  });

  expect(response.status).toBe(200);
  const changes = appChanges(await (await dashboard(partner)).text());
  expect(changes).toContain("Paper Notes");
  expect(changes).not.toContain("Reported late");
});

it("shows the precise event order of an install and removal in the same second", async () => {
  const { checkIn, dashboard, signIn } = setup();
  const partner = await signIn(PARTNER);
  const installedAt = "2026-12-15T15:09:59.100Z";
  const removedAt = "2026-12-15T15:09:59.900Z";

  expect((await checkIn({ ...install, changeId: "a-install", seenAt: installedAt })).status).toBe(200);
  expect((await checkIn({ ...removal, changeId: "z-remove", seenAt: removedAt })).status).toBe(200);

  const changes = appChanges(await (await dashboard(partner)).text());
  expect(Array.from(changes.matchAll(/datetime="([^"]+)"/g), (match) => match[1]))
    .toEqual([removedAt, installedAt]);
  expect(changes.indexOf("Removed")).toBeLessThan(changes.indexOf("Installed"));
});

it("requires app details for a live exact-time install", async () => {
  const { checkIn } = setup();
  const incomplete = {
    ...install,
    seenAt: new Date(NOW * 1000).toISOString(),
    app: { packageName: install.app.packageName },
  };

  expect((await checkIn(incomplete)).status).toBe(400);
});

it("rejects a Phone App Change with an impossible calendar date", async () => {
  const { checkIn, dashboard, signIn } = setup();
  const partner = await signIn(PARTNER);
  const response = await checkIn({ ...install, seenAt: "2026-11-31T15:00:00Z" });
  expect(response.status).toBe(400);
  expect(appChanges(await (await dashboard(partner)).text())).not.toContain("Paper Notes");
});

it("discloses which apps Partners see before a Monitored User enrolls a Phone", async () => {
  const { post, signIn } = setup();
  const monitoredUser = await signIn(OWNER);
  const response = await post(DASHBOARD + "/enrollment-code", {}, monitoredUser);
  expect(response.status).toBe(200);
  expect(await response.text()).toMatch(
    /App Changes[\s\S]*health, banking, and dating apps[\s\S]*<pre>/,
  );
});

it("accepts an App Change with additional trailing zeros in its ISO timestamp", async () => {
  const { checkIn, dashboard, signIn } = setup();
  const partner = await signIn(PARTNER);
  const result = await checkIn({ ...install, seenAt: "2026-12-15T15:09:59.123000Z" });

  expect(result.status).toBe(200);
  expect(appChanges(await (await dashboard(partner)).text()))
    .toContain('datetime="2026-12-15T15:09:59.123Z"');
});

it("records an App Change with a valid sub-millisecond observation timestamp", async () => {
  const { checkIn, dashboard, signIn } = setup();
  const partner = await signIn(PARTNER);

  const response = await checkIn({ ...install, seenAt: "2026-12-15T15:09:59.123456Z" });

  expect(response.status).toBe(200);
  expect(appChanges(await (await dashboard(partner)).text())).toContain("Paper Notes");
});
