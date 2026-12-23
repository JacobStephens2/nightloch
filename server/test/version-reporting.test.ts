import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, expect, it } from "vitest";
import heartbeatContract from "../../contracts/heartbeat.json";
import { signPayload } from "../src/hmac";
import { EmailMessage, Env } from "../src/types";
import { createWorker } from "../src/worker";

const ORIGIN = "https://app.nightloch.com";
const SUPPORT = "/operator/macs";
const OPERATOR = "operator@example.com";
const SECOND_USER = "jamie@example.com";
const PARTNER = "partner@example.com";
const signingKeys = {
  legacy: env.HMAC_SECRET,
  jamie: "faux-second-mac-key",
  unseen: "faux-unseen-key",
};
const START = Date.parse("2026-12-15T18:00:00Z") / 1000;
const testEnv: Env = { ...env, OPERATOR_EMAIL: OPERATOR };

function release(tag_name: string, overrides: { draft?: boolean; prerelease?: boolean; published_at?: string } = {}) {
  const assets = [{ name: tag_name.startsWith("v") ? "Nightloch.pkg" : "Nightloch.apk", state: "uploaded" }];
  return { tag_name, draft: false, prerelease: false, published_at: "2026-12-15T12:00:00Z", assets, ...overrides };
}

let now = START;
let milliseconds = 0;
let releases = [release("v1.10.0")];
let releaseStatus = 200;
const sent: EmailMessage[] = [];
const overrides = {
  clock: { now: () => new Date(now * 1000 + milliseconds) },
  mailSender: { async send(message: EmailMessage) { sent.push(message); } },
  onionooFetcher: async () => '{"relays":[]}',
  releaseFetcher: async (input: RequestInfo | URL) => String(input).endsWith("/latest")
    ? new Response(null, { status: 404 })
    : Response.json(releases, { status: releaseStatus }),
};
const worker = createWorker(overrides);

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

async function heartbeat(macId: keyof typeof signingKeys, name: string, version?: unknown, heartbeatEnv = testEnv) {
  const body = JSON.stringify({
    ...heartbeatContract,
    macName: name,
    timestamp: new Date(now * 1000 + milliseconds).toISOString(),
    agentVersion: version,
  });
  const response = await worker.fetch(new Request(ORIGIN + "/v1/heartbeat", {
    method: "POST",
    headers: {
      "X-Nightloch-Mac-Id": macId,
      "X-Nightloch-Timestamp": String(now),
      "X-Nightloch-Signature": await signPayload(signingKeys[macId], now, body, macId),
    },
    body,
  }), heartbeatEnv);
  expect(response.status).toBe(200);
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO accounts (id, monitored_user_email, created_at) VALUES (2, ?, ?)").bind(SECOND_USER, START),
    env.DB.prepare("INSERT INTO macs (id, account_id, signing_key) VALUES ('jamie', 2, ?), ('unseen', 2, ?)")
      .bind(signingKeys.jamie, signingKeys.unseen),
    env.DB.prepare("INSERT INTO partners (account_id, name, email) VALUES (1, 'Partner', ?)").bind(PARTNER),
  ]);
});

beforeEach(async () => {
  now = START;
  milliseconds = 0;
  releases = [release("v1.10.0")];
  releaseStatus = 200;
  sent.length = 0;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM heartbeats"),
    env.DB.prepare("DELETE FROM latest_release"),
    env.DB.prepare("DELETE FROM latest_phone_release"),
    env.DB.prepare("DELETE FROM mac_version_changes"),
    env.DB.prepare("DELETE FROM mac_departures"),
    env.DB.prepare("INSERT OR IGNORE INTO macs (id, account_id) VALUES ('legacy', 1)"),
    env.DB.prepare("UPDATE macs SET last_heartbeat_at = NULL, last_heartbeat_at_ms = NULL, last_heartbeat_mac_name = NULL, agent_version = NULL"),
    env.DB.prepare("UPDATE macs SET account_id = 2 WHERE id <> 'legacy'"),
  ]);
});

it("gives only the Operator each registered Mac's latest Heartbeat and version", async () => {
  await heartbeat("legacy", "Alex Mac", "1.0.0");
  now += 60;
  await heartbeat("legacy", "Alex Mac", "1.1.0");
  await heartbeat("jamie", "Jamie <Mac>", "2.0.0");
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO episodes (mac_id, account_id, mac_name, signal, subject, started_at, last_seen_at)
      VALUES ('jamie', 2, 'Jamie Mac', 'tor_process', 'Private Episode', ?, ?)`).bind(now, now),
    env.DB.prepare(`INSERT INTO sent_emails (account_id, sent_at, to_json, cc_json, subject, text)
      VALUES (2, ?, '[]', '[]', 'Private Report Subject', 'Private Email Body')`).bind(now),
  ]);

  const operatorCookie = await signIn(OPERATOR, "/operator");
  const accessRequests = await request("/operator/access-requests", undefined, operatorCookie);
  expect(await accessRequests.text()).toContain(`href="${SUPPORT}"`);
  const response = await request(SUPPORT, undefined, operatorCookie);
  expect(response.status).toBe(200);
  const page = await response.text();
  expect(page).toMatch(/Alex Mac.*Dec 15, 2026, 1:01 PM EST.*1\.1\.0/);
  expect(page).toMatch(/Jamie &lt;Mac&gt;.*Dec 15, 2026, 1:01 PM EST.*2\.0\.0/);
  expect(page).toMatch(/unseen.*Last Heartbeat unavailable.*Unknown/);
  expect(page).not.toMatch(/1\.0\.0|Private Episode|Private Report Subject|Private Email Body|C02NIGHTLOCH1|jamie@example\.com/);

  for (const email of [null, env.MONITORED_USER_EMAIL, SECOND_USER, PARTNER]) {
    const cookie = email ? await signIn(email) : undefined;
    const denied = await request(SUPPORT, undefined, cookie);
    expect(denied.status).toBe(303);
    expect(denied.headers.get("Location")).toBe("/operator/login");
  }

  // The normal hourly prune removes raw Heartbeats after 14 days.
  now = START + 15 * 86_400;
  await worker.scheduled({ cron: "* * * * *" } as ScheduledController, testEnv);
  expect(await request(SUPPORT, undefined, operatorCookie).then((res) => res.text()))
    .toMatch(/Alex Mac.*Dec 15, 2026, 1:01 PM EST.*1\.1\.0/);
});

it("shows Update available only for older versions on the signed-in Account's Dashboard", async () => {
  now += 3600;
  const firstCookie = await signIn(env.MONITORED_USER_EMAIL);
  const partnerCookie = await signIn(PARTNER);
  const secondCookie = await signIn(SECOND_USER);
  const firstDashboard = () => request("/dashboard", undefined, firstCookie).then((res) => res.text());
  await heartbeat("legacy", "Alex Mac", "1.9.0");
  await heartbeat("jamie", "Jamie Mac", "1.10.0");
  expect(await firstDashboard()).not.toContain("Update available");

  await worker.scheduled({ cron: "0 * * * *" } as ScheduledController, testEnv);
  expect(await firstDashboard()).toMatch(/Alex Mac: Update available/);
  expect(await request("/dashboard", undefined, partnerCookie).then((res) => res.text()))
    .toMatch(/Alex Mac: Update available/);
  expect(await request("/accounts/2/dashboard", undefined, secondCookie).then((res) => res.text()))
    .not.toMatch(/Update available|Alex Mac/);

  for (const version of ["1.10.0+local.3", "1.11.0", undefined, { malformed: true }]) {
    now += 60;
    await heartbeat("legacy", "Alex Mac", version);
    expect(await firstDashboard()).not.toContain("Update available");
  }
  now += 60;
  await heartbeat("legacy", "Alex Mac", "1.10.0-rc.1");
  expect(await firstDashboard()).toContain("Update available");

  // A newly published Release changes the comparison without changing the agent.
  await heartbeat("legacy", "Alex Mac", "1.10.0");
  expect(await firstDashboard()).not.toContain("Update available");
  releases = [release("v1.10.1")];
  await worker.scheduled({ cron: "0 * * * *" } as ScheduledController, testEnv);
  expect(await firstDashboard()).toContain("Update available");

  releaseStatus = 503;
  await expect(worker.scheduled({ cron: "0 * * * *" } as ScheduledController, testEnv)).rejects.toThrow("HTTP 503");
  expect(await firstDashboard()).toContain("Update available");
});

it("shows the year of a long-silent Mac's last Heartbeat", async () => {
  await heartbeat("legacy", "Alex Mac", "1.0.0");
  now += 365 * 86_400;
  const cookie = await signIn(OPERATOR, "/operator");
  const page = await request(SUPPORT, undefined, cookie).then((res) => res.text());
  expect(page).toMatch(/Alex Mac[^\n]*Dec 15[^\n]*2026/);
});

it("identifies the outdated Mac when two Macs share a name", async () => {
  await env.DB.prepare("UPDATE macs SET account_id = 1 WHERE id = 'jamie'").run();
  await heartbeat("legacy", "MacBook Pro", "1.0.0");
  await heartbeat("jamie", "MacBook Pro", "1.10.0");
  await worker.scheduled({ cron: "0 * * * *" } as ScheduledController, testEnv);
  const cookie = await signIn(env.MONITORED_USER_EMAIL);
  const page = await request("/dashboard", undefined, cookie).then((res) => res.text());
  const coverageTable = page.split("<h2>Coverage</h2>")[1].split("</table>")[0];
  const macLabels = [...coverageTable.matchAll(/<tr><td>(.*?)<\/td>/g)].map((row) => row[1]);
  const noticeLabel = /<p class="note">(.*?): Update available/.exec(page)?.[1];
  expect(macLabels).toHaveLength(2);
  expect(macLabels.filter((label) => label === noticeLabel)).toHaveLength(1);
});

it("distinguishes last Heartbeats a year apart on the Operator support page", async () => {
  now = Date.parse("2025-12-15T18:00:00Z") / 1000;
  await heartbeat("jamie", "Jamie Mac", "1.1.0");
  now = START;
  await heartbeat("legacy", "Alex Mac", "1.1.0");
  const cookie = await signIn(OPERATOR, "/operator");
  const page = await request(SUPPORT, undefined, cookie).then(res => res.text());
  const older = page.match(/Jamie Mac<\/td><td>Mac<\/td><td>(.*?)<\/td>/)?.[1];
  const newer = page.match(/Alex Mac<\/td><td>Mac<\/td><td>(.*?)<\/td>/)?.[1];
  expect(older).toBeDefined();
  expect(newer).toBeDefined();
  expect(older).not.toEqual(newer);
});

it("keeps Mac support labels unique when a reported name looks like a generated label", async () => {
  await env.DB.prepare("UPDATE macs SET account_id = 1 WHERE id IN ('jamie', 'unseen')").run();
  await heartbeat("legacy", "MacBook Pro", "1.0.0");
  await heartbeat("jamie", "MacBook Pro", "1.10.0");
  await heartbeat("unseen", "MacBook Pro (legacy)", "1.10.0");
  const cookie = await signIn(OPERATOR, "/operator");
  const page = await request(SUPPORT, undefined, cookie).then(response => response.text());
  const labels = [...page.matchAll(/<td>Account 1<\/td><td>(.*?)<\/td>/g)].map(row => row[1]);
  expect(labels).toHaveLength(3);
  expect(new Set(labels).size).toBe(3);

  await worker.scheduled({ cron: "0 * * * *" } as ScheduledController, testEnv);
  const accountCookie = await signIn(env.MONITORED_USER_EMAIL);
  const dashboard = await request("/dashboard", undefined, accountCookie).then((res) => res.text());
  const coverage = dashboard.split("<h2>Coverage</h2>")[1].split("</table>")[0];
  const outdated = dashboard.match(/<p class="note">(.*?): Update available/)?.[1];
  expect(outdated).toBe("MacBook Pro (legacy)");
  expect([...coverage.matchAll(/<tr><td>(.*?)<\/td>/g)].map((row) => row[1]).filter((label) => label === outdated))
    .toEqual([outdated]);
});

it("matches the Dashboard's distinct Mac labels in emailed Coverage", async () => {
  now = Date.parse("2026-12-14T01:00:00Z") / 1000;
  await env.DB.prepare("UPDATE macs SET account_id = 1 WHERE id = 'jamie'").run();
  await heartbeat("legacy", "Shared Mac", "1.0.0");
  await heartbeat("jamie", "Shared Mac", "1.0.0");
  await worker.scheduled({ cron: "* * * * *" } as ScheduledController, testEnv);
  const report = sent.find(({ subject }) => subject.startsWith("Weekly Accountability Report"));
  expect(report?.text).toContain("Shared Mac (legacy): Awake & reporting");
  expect(report?.text).toContain("Shared Mac (jamie): Awake & reporting");
});

it("shows the installed version for each registered Mac on its Account Dashboard", async () => {
  const cookie = await signIn(env.MONITORED_USER_EMAIL);
  await heartbeat("legacy", "Alex Mac", "1.9.0");
  const page = await (await request("/dashboard", undefined, cookie)).text();
  const rows = page.match(/<tr>[\s\S]*?<\/tr>/g) ?? [];
  expect(rows.some((row) => row.includes("Alex Mac") && row.includes("1.9.0"))).toBe(true);
});

it("shows each Nightloch version change on the Account Dashboard without emailing", async () => {
  const monitoredCookie = await signIn(env.MONITORED_USER_EMAIL);
  const partnerCookie = await signIn(PARTNER);
  const otherAccountCookie = await signIn(SECOND_USER);
  const emailCount = sent.length;
  const dashboard = async (cookie: string, path = "/dashboard") => {
    const response = await request(path, undefined, cookie);
    expect(response.status).toBe(200);
    return response.text();
  };

  await heartbeat("legacy", "Alex <Mac>", "0.1.0");
  expect(await dashboard(partnerCookie)).not.toContain("Nightloch version changes");

  now += 60;
  await Promise.all([
    heartbeat("legacy", "Alex <Mac>", "0.2.0"),
    heartbeat("legacy", "Alex <Mac>", "0.2.0"),
  ]);
  now += 60;
  await heartbeat("legacy", "Alex <Mac>");
  await heartbeat("legacy", "Alex <Mac>", "invalid version");
  await heartbeat("legacy", "Alex <Mac>", "0.1.0");
  now += 60;
  await heartbeat("legacy", "Alex <Mac>", "0.1.0");

  for (const cookie of [partnerCookie, monitoredCookie]) {
    const page = await dashboard(cookie);
    expect(page).toMatch(/Alex &lt;Mac&gt;: Nightloch updated from 0\.1\.0 to 0\.2\.0.*Dec 15, 2026, 1:01 PM EST/);
    expect(page).toMatch(/Alex &lt;Mac&gt;: Nightloch changed from 0\.2\.0 to 0\.1\.0.*Dec 15, 2026, 1:02 PM EST/);
    expect(page.match(/Nightloch (?:updated|changed) from/g)).toHaveLength(2);
  }
  expect(await dashboard(otherAccountCookie, "/accounts/2/dashboard")).not.toContain("Nightloch version changes");
  expect(sent).toHaveLength(emailCount);
});

function pauseHeartbeatWrite() {
  let signalWriteStarted!: () => void;
  let finishWrite!: () => void;
  const writeStarted = new Promise<void>((resolve) => { signalWriteStarted = resolve; });
  const paused = new Promise<void>((resolve) => { finishWrite = resolve; });
  const delayedDB = {
    prepare: env.DB.prepare.bind(env.DB),
    async batch(statements: D1PreparedStatement[]) {
      signalWriteStarted();
      await paused;
      return env.DB.batch(statements);
    },
  } as D1Database;
  return { heartbeatEnv: { ...testEnv, DB: delayedDB }, writeStarted, finishWrite };
}

it("keeps both version changes when Heartbeat writes finish out of arrival order", async () => {
  const cookie = await signIn(PARTNER);
  await heartbeat("legacy", "Alex Mac", "0.1.0");
  const { heartbeatEnv, writeStarted, finishWrite } = pauseHeartbeatWrite();
  now += 60;
  const upgrade = heartbeat("legacy", "Alex Mac", "0.2.0", heartbeatEnv);
  await writeStarted;
  try {
    now += 1;
    await heartbeat("legacy", "Alex Mac", "0.1.0");
  } finally {
    finishWrite();
    await upgrade;
  }
  const html = await (await request("/dashboard", undefined, cookie)).text();
  expect(html).toContain("Nightloch updated from 0.1.0 to 0.2.0");
  expect(html).toContain("Nightloch changed from 0.2.0 to 0.1.0");
});

it("orders version reports received in the same second by receipt", async () => {
  const cookie = await signIn(PARTNER);
  await heartbeat("legacy", "Alex Mac", "0.1.0");
  const { heartbeatEnv, writeStarted, finishWrite } = pauseHeartbeatWrite();
  now += 60;
  milliseconds = 100;
  const old = heartbeat("legacy", "Alex Mac", "0.1.0", heartbeatEnv);
  await writeStarted;
  try {
    milliseconds = 900;
    await heartbeat("legacy", "Alex Mac", "0.2.0");
  } finally {
    finishWrite();
    await old;
  }
  const html = await (await request("/dashboard", undefined, cookie)).text();
  expect(html).toContain("Nightloch updated from 0.1.0 to 0.2.0");
  expect(html).not.toContain("Nightloch changed from 0.2.0 to 0.1.0");
  expect(html).toMatch(/<tr><td>Alex Mac<\/td><td>.*<\/td><td>0\.2\.0<\/td><\/tr>/);
});

it("shows the installed version as unknown after a versionless Heartbeat", async () => {
  const cookie = await signIn(PARTNER);
  await heartbeat("legacy", "Alex Mac", "0.2.0");
  await worker.scheduled({ cron: "0 * * * *" } as ScheduledController, testEnv);
  now += 60;
  await heartbeat("legacy", "Alex Mac");
  const html = await (await request("/dashboard", undefined, cookie)).text();
  expect(html).toContain("<tr><td>Alex Mac</td>");
  expect(html).toContain("<td>Unknown</td>");
  expect(html).not.toContain("Alex Mac: Update available");
});

it("retains version notices after a Mac Departure completes", async () => {
  const userCookie = await signIn(env.MONITORED_USER_EMAIL);
  const partnerCookie = await signIn(PARTNER);
  await heartbeat("legacy", "Alex Mac", "0.1.0");
  now += 60;
  await heartbeat("legacy", "Alex Mac", "0.2.0");
  const departure = await request("/dashboard/departure", { action: "start", macId: "legacy" }, userCookie);
  expect(departure.status).toBe(303);
  now += 8 * 86_400;
  await worker.scheduled({ cron: "* * * * *" } as ScheduledController, testEnv);
  const html = await (await request("/dashboard", undefined, partnerCookie)).text();
  expect(html).toContain("No Devices yet.");
  expect(html).toContain("Nightloch updated from 0.1.0 to 0.2.0");
});

it.each([
  {
    test: "distinguishes version notices for same-name Macs after one Mac departs",
    jamieFrom: "0.1.0",
    jamieTo: "0.2.0",
    notice: /<li>([^<]+): Nightloch updated from 0\.1\.0 to 0\.2\.0/g,
  },
  {
    test: "distinguishes version histories of same-named Macs after one departs",
    jamieFrom: "2.0.0",
    jamieTo: "2.1.0",
    notice: /<li>([^<]+): Nightloch updated from (?:0\.1\.0 to 0\.2\.0|2\.0\.0 to 2\.1\.0)/g,
  },
])("$test", async ({ jamieFrom, jamieTo, notice }) => {
  await env.DB.prepare("UPDATE macs SET account_id = 1 WHERE id = 'jamie'").run();
  const userCookie = await signIn(env.MONITORED_USER_EMAIL);
  const partnerCookie = await signIn(PARTNER);
  await heartbeat("legacy", "Shared Mac", "0.1.0");
  await heartbeat("jamie", "Shared Mac", jamieFrom);
  now += 60;
  await heartbeat("legacy", "Shared Mac", "0.2.0");
  await heartbeat("jamie", "Shared Mac", jamieTo);
  const departure = await request("/dashboard/departure", { action: "start", macId: "legacy" }, userCookie);
  expect(departure.status).toBe(303);
  now += 8 * 86_400;
  await worker.scheduled({ cron: "* * * * *" } as ScheduledController, testEnv);
  const html = await (await request("/dashboard", undefined, partnerCookie)).text();
  const labels = [...html.matchAll(notice)].map((match) => match[1]);
  expect(labels).toHaveLength(2);
  expect(new Set(labels).size).toBe(2);
});

async function enrollPhone() {
  const cookie = await signIn(env.MONITORED_USER_EMAIL);
  const codePage = await request("/dashboard/enrollment-code", {}, cookie);
  const code = (await codePage.text()).match(/<pre>([a-f0-9]{64})<\/pre>/)![1];
  const enrolled = await worker.fetch(new Request(ORIGIN + "/v1/enroll", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, kind: "phone", macName: "Pocket" }),
  }), testEnv);
  expect(enrolled.status).toBe(201);
  const { macId, signingKey } = await enrolled.json<{ macId: string; signingKey: string }>();
  return { cookie, macId, signingKey };
}

async function phoneHeartbeat({ macId, signingKey }: { macId: string; signingKey: string }, agentVersion: string) {
  const body = JSON.stringify({
    kind: "heartbeat", macName: "Pocket", agentVersion, uptimeSeconds: 60,
    timestamp: new Date(now * 1000).toISOString(), monitors: {}, relayListVersion: null, activeDetections: [],
  });
  const checkIn = await worker.fetch(new Request(ORIGIN + "/v1/heartbeat", {
    method: "POST", body, headers: {
      "X-Nightloch-Mac-Id": macId, "X-Nightloch-Timestamp": String(now),
      "X-Nightloch-Signature": await signPayload(signingKey, now, body, macId),
    },
  }), testEnv);
  expect(checkIn.status).toBe(200);
}

it("keeps the Mac Release update notice scoped to Macs before the first Android Release", async () => {
  const phone = await enrollPhone();
  await phoneHeartbeat(phone, "1.0.0");
  await heartbeat("legacy", "Alex Mac", "1.9.0");
  await expect(worker.scheduled({ cron: "0 * * * *" } as ScheduledController, testEnv)).resolves.toBeUndefined();
  const page = await request("/dashboard", undefined, phone.cookie).then((res) => res.text());
  expect(page).toContain("Alex Mac: Update available (Nightloch 1.10.0)");
  expect(page).not.toContain("Pocket: Update available");
});

it("compares a Phone and a Mac with only their own Releases", async () => {
  const phone = await enrollPhone();
  await phoneHeartbeat(phone, "1.0.0");
  await heartbeat("legacy", "Alex Mac", "1.10.0");
  const dashboard = () => request("/dashboard", undefined, phone.cookie).then((res) => res.text());
  const refresh = () => worker.scheduled({ cron: "0 * * * *" } as ScheduledController, testEnv);

  releases = [release("android-v2.0.0"), release("v1.10.0")];
  await refresh();
  const phoneUpdate = await dashboard();
  expect(phoneUpdate).toContain("Pocket: Update available (Nightloch 2.0.0)");
  expect(phoneUpdate).not.toContain("Alex Mac: Update available");

  now += 60;
  await phoneHeartbeat(phone, "2.0.0");
  releases = [release("v1.10.1"), release("android-v2.0.0")];
  await refresh();
  const macUpdate = await dashboard();
  expect(macUpdate).toContain("Alex Mac: Update available (Nightloch 1.10.1)");
  expect(macUpdate).not.toContain("Pocket: Update available");
  expect(macUpdate).toMatch(/Pocket: Nightloch updated from 1\.0\.0 to 2\.0\.0.*Dec 15, 2026, 1:01 PM EST/);
});

it("ignores drafts and prereleases for both kinds and clears missing Releases", async () => {
  const phone = await enrollPhone();
  await phoneHeartbeat(phone, "2.0.0");
  await heartbeat("legacy", "Alex Mac", "1.10.0");
  const dashboard = () => request("/dashboard", undefined, phone.cookie).then((res) => res.text());
  const cron = { cron: "0 * * * *" } as ScheduledController;

  releases = [release("v1.11.0"), release("android-v3.0.0")];
  await worker.scheduled(cron, testEnv);
  expect(await dashboard()).toContain("Pocket: Update available (Nightloch 3.0.0)");

  releases = [
    release("v2.0.0", { draft: true }),
    release("v3.0.0", { prerelease: true }),
    release("v4.0.0-rc.1"),
    release("android-v3.0.0", { draft: true }),
    release("android-v4.0.0", { prerelease: true }),
    release("android-v5.0.0-rc.1"),
    release("v1.10.0"),
  ];
  await worker.scheduled(cron, testEnv);
  expect(await dashboard()).not.toContain("Update available");
});

it("follows GitHub's designated Mac Release when a newer publication exists", async () => {
  const stable = release("v1.0.0", { published_at: "2026-12-10T12:00:00Z" });
  const newer = release("v2.0.0", { published_at: "2026-12-11T12:00:00Z" });
  const android = release("android-v3.0.0", { published_at: "2026-12-12T12:00:00Z" });
  const candidate = createWorker({
    ...overrides,
    releaseFetcher: async (input) => Response.json(
      new URL(String(input)).pathname.endsWith("/releases/latest") ? stable : [android, newer, stable],
    ),
  });
  const cookie = await signIn(env.MONITORED_USER_EMAIL);
  await heartbeat("legacy", "Alex Mac", "1.0.0");
  await candidate.scheduled({ cron: "0 * * * *" } as ScheduledController, testEnv);
  const home = await candidate.fetch(new Request("https://nightloch.com/"), testEnv);
  const html = await home.text();
  const dashboard = await candidate.fetch(new Request(ORIGIN + "/dashboard", {
    headers: { Cookie: cookie },
  }), testEnv);
  expect.soft(html.match(/Download Nightloch [^<]+ for Mac/)?.[0]).toBe("Download Nightloch 1.0.0 for Mac");
  expect.soft(await dashboard.text()).not.toContain("Alex Mac: Update available");
});

it("uses the Phone vocabulary for a recorded Offline Gap", async () => {
  const { cookie, macId } = await enrollPhone();
  const sql = "INSERT INTO episodes (mac_id, account_id, mac_name, signal, subject, detail, "
    + "started_at, last_seen_at, ended_at, delivery, explained) "
    + "VALUES (?, 1, 'Pocket', 'heartbeat_gap', 'No Heartbeats', "
    + "'The Phone was offline and Nightloch kept running', ?, ?, ?, 'dashboard', 1)";
  await env.DB.prepare(sql).bind(macId, now - 2400, now, now).run();
  const page = await request("/dashboard", undefined, cookie).then((res) => res.text());
  expect(page).toContain("The Phone was offline and Nightloch kept running");
  expect(page.includes("Mac was offline")).toBe(false);
});

it("updates Phones when the Mac designation lookup fails", async () => {
  const phone = await enrollPhone();
  await phoneHeartbeat(phone, "1.0.0");
  await heartbeat("legacy", "Alex Mac", "1.0.0");
  const cron = { cron: "0 * * * *" } as ScheduledController;
  await worker.scheduled(cron, testEnv);
  const candidate = createWorker({
    ...overrides,
    releaseFetcher: async (input) => String(input).endsWith("/latest")
      ? new Response(null, { status: 503 })
      : Response.json([release("v1.11.0"), release("android-v2.0.0")]),
  });
  await expect(candidate.scheduled(cron, testEnv)).rejects.toThrow("HTTP 503");
  const page = await request("/dashboard", undefined, phone.cookie).then((response) => response.text());
  expect(page).toContain("Pocket: Update available (Nightloch 2.0.0)");
  expect(page).toContain("Alex Mac: Update available (Nightloch 1.10.0)");
});

it("skips Android Releases without a published APK", async () => {
  const phone = await enrollPhone();
  await phoneHeartbeat(phone, "1.0.0");
  releases = [
    release("android-v2.0.0"),
    { ...release("android-v9.0.0", { published_at: "2026-12-15T13:00:00Z" }), assets: [] },
  ];
  await worker.scheduled({ cron: "0 * * * *" } as ScheduledController, testEnv);
  const page = await request("/dashboard", undefined, phone.cookie).then((response) => response.text());
  expect(page).toContain("Pocket: Update available (Nightloch 2.0.0)");
});
