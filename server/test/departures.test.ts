import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, expect, it } from "vitest";
import heartbeat from "../../contracts/heartbeat.json";
import { signPayload } from "../src/hmac";
import { EmailMessage } from "../src/types";
import { createWorker } from "../src/worker";

const ORIGIN = "https://app.nightloch.com";
const NOW = Date.parse("2026-12-15T15:01:00Z");
const WEEK = 7 * 86_400;
const MONITORED = "alex@example.com";
const PARTNER = "sam@example.com";
const OTHER_PARTNER = "jo@example.com";
const MAC_ID = "workshop-mac";
const MAC_NAME = "Workshop Mac";
const KEY = "workshop-signing-key";
const DASHBOARD = "/accounts/2/dashboard";
const DEPARTURE = `${DASHBOARD}/departure`;
const SUBJECT = "Nightloch: Mac Departure";

function setup(deliver?: (message: EmailMessage) => Promise<void>) {
  let now = NOW;
  const sent: EmailMessage[] = [];
  const worker = createWorker({
    clock: { now: () => new Date(now) },
    onionooFetcher: async () => '{"relays":[]}',
    mailSender: {
      async send(message) {
        await deliver?.(message);
        sent.push(message);
      },
    },
  });
  function request(path: string, init?: RequestInit) {
    return worker.fetch(new Request(new URL(path, ORIGIN), init), env);
  }
  function post(path: string, form: Record<string, string>, cookie?: string) {
    return request(path, {
      method: "POST",
      headers: cookie ? { Cookie: cookie } : {},
      body: new URLSearchParams(form),
    });
  }
  async function signIn(email: string) {
    expect((await post("/login", { email })).status).toBe(200);
    const token = sent.pop()!.text.match(/\/auth\?token=([a-f0-9]{64})/)![1];
    const response = await post("/auth", { token });
    expect(response.status).toBe(303);
    return response.headers.get("Set-Cookie")!.split(";")[0];
  }
  const dashboard = (cookie: string, path = DASHBOARD) => request(path, { headers: { Cookie: cookie } });
  const change = (action: string, cookie?: string, macId = MAC_ID, path = DEPARTURE, departureId = "") =>
    post(path, { action, macId, departureId }, cookie);
  async function checkIn(macId: string | null = MAC_ID, key = KEY, running = true) {
    const sec = now / 1000;
    const body = JSON.stringify({
      ...heartbeat, macName: MAC_NAME, timestamp: new Date(now).toISOString(),
      monitors: { ...heartbeat.monitors, everAccountableRunning: running },
    });
    return request("/v1/heartbeat", {
      method: "POST",
      headers: {
        ...(macId === null ? {} : { "X-Nightloch-Mac-Id": macId }),
        "X-Nightloch-Timestamp": String(sec),
        "X-Nightloch-Signature": await signPayload(key, sec, body, macId),
      },
      body,
    });
  }
  const advance = (seconds: number) => { now += seconds * 1000; };
  const scheduled = () => worker.scheduled({ cron: "* * * * *" } as ScheduledController, env);
  const notices = () => sent.filter((message) => message.subject === SUBJECT);
  return { advance, change, checkIn, dashboard, notices, scheduled, sent, signIn };
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    ...["mac_departures", "heartbeats", "episodes", "gap_state", "monitor_states", "sessions", "login_tokens", "sent_emails"]
      .map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    env.DB.prepare("DELETE FROM macs WHERE id <> 'legacy'"),
    env.DB.prepare("INSERT OR IGNORE INTO macs (id, account_id) VALUES ('legacy', 1)"),
    env.DB.prepare("INSERT OR REPLACE INTO accounts (id, monitored_user_email, created_at) VALUES (2, ?, 1)").bind(MONITORED),
    env.DB.prepare(`INSERT OR REPLACE INTO partners (account_id, name, email, active) VALUES
      (1, 'Pat', 'pat@example.com', 1), (2, 'Sam', ?, 1), (2, 'Jo', ?, 1), (2, 'Former Partner', 'former@example.com', 0)`)
      .bind(PARTNER, OTHER_PARTNER),
    env.DB.prepare("INSERT INTO macs (id, account_id, signing_key, name, added_at) VALUES (?, 2, ?, ?, 1)")
      .bind(MAC_ID, KEY, MAC_NAME),
  ]);
});

it("starts a seven-day Mac Departure and tells every active Partner on that Account at once", async () => {
  const { change, dashboard, notices, signIn } = setup();
  const owner = await signIn(MONITORED);
  const partner = await signIn(PARTNER);

  expect((await change("start", owner)).status).toBe(303);
  expect(notices()).toEqual([expect.objectContaining({ to: [PARTNER, OTHER_PARTNER], cc: [MONITORED] })]);
  expect(notices()[0].text).toContain(MAC_NAME);
  expect(notices()[0].text).toContain("Dec 22, 2026");
  for (const cookie of [owner, partner]) {
    const html = await (await dashboard(cookie)).text();
    expect(html).toContain("Departure ends");
    expect(html).toContain('datetime="2026-12-22T15:01:00.000Z"');
  }
});

it("cancels a Departure, tells the Partners and leaves the Mac reporting past the old deadline", async () => {
  const { advance, change, checkIn, dashboard, notices, scheduled, signIn } = setup();
  const owner = await signIn(MONITORED);
  const partner = await signIn(PARTNER);
  expect((await change("start", owner)).status).toBe(303);
  const active = await (await dashboard(owner)).text();
  const departureId = active.match(/name="departureId" value="([^"]+)"/)?.[1];
  expect(departureId).toBeDefined();

  expect((await change("cancel", owner, MAC_ID, DEPARTURE, departureId)).status).toBe(303);
  expect(notices()).toHaveLength(2);
  expect(notices()[1]).toMatchObject({ to: [PARTNER, OTHER_PARTNER], text: expect.stringContaining(`cancelled the Departure for ${MAC_NAME}`) });
  expect(await (await dashboard(partner)).text()).not.toContain("Departure ends");
  advance(WEEK);
  await scheduled();
  expect((await checkIn()).status).toBe(200);
  expect(notices()).toHaveLength(2);
});

it("keeps check-ins and Alerts working until the scheduled job completes the Departure and revokes the key", async () => {
  const { advance, change, checkIn, dashboard, notices, scheduled, sent, signIn } = setup();
  const owner = await signIn(MONITORED);
  expect((await checkIn()).status).toBe(200);
  expect((await change("start", owner)).status).toBe(303);

  advance(WEEK - 1);
  await scheduled();
  expect(notices()).toHaveLength(1);
  expect((await checkIn(MAC_ID, KEY, false)).status).toBe(200);
  expect(sent).toContainEqual(expect.objectContaining({
    to: [PARTNER, OTHER_PARTNER], text: expect.stringContaining(`EverAccountable process stopped or became unhealthy on ${MAC_NAME}`),
  }));

  advance(1);
  await scheduled();
  expect((await checkIn()).status).toBe(401);
  expect(notices()).toHaveLength(2);
  expect(notices()[1]).toMatchObject({ to: [PARTNER, OTHER_PARTNER], text: expect.stringContaining(`The Departure for ${MAC_NAME} completed`) });
  const html = await (await dashboard(owner)).text();
  expect(html).toContain("No Macs yet.");
  expect(html).toContain("EverAccountable"); // The historical Episode is still visible.
  await scheduled();
  expect(notices()).toHaveLength(2);
});

it("lets only the Monitored User start or cancel a Departure for their own Mac", async () => {
  const { change, dashboard, notices, signIn } = setup();
  const owner = await signIn(MONITORED);
  const partner = await signIn(PARTNER);
  const otherOwner = await signIn(env.MONITORED_USER_EMAIL!);
  expect((await change("start")).headers.get("Location")).toBe("/login?new=1");
  expect((await change("start", partner)).status).toBe(403);
  expect((await change("start", otherOwner, MAC_ID, "/dashboard/departure")).status).toBe(404);
  expect(await (await dashboard(partner)).text()).not.toContain("Remove Mac");
  expect(notices()).toHaveLength(0);

  expect((await change("start", owner)).status).toBe(303);
  const departureId = (await (await dashboard(owner)).text()).match(/name="departureId" value="([^"]+)"/)![1];
  expect((await change("cancel", partner, MAC_ID, DEPARTURE, departureId)).status).toBe(403);
  expect((await change("cancel", otherOwner, MAC_ID, "/dashboard/departure", departureId)).status).toBe(303);
  expect(await (await dashboard(partner)).text()).toContain("Departure ends");
  expect(await (await dashboard(partner)).text()).not.toContain("Cancel Departure");
  expect(notices()).toHaveLength(1);
});

it("refuses the existing Mac's legacy key after its Departure", async () => {
  const { advance, change, checkIn, notices, scheduled, signIn } = setup();
  const owner = await signIn(env.MONITORED_USER_EMAIL!);
  expect((await checkIn(null, env.HMAC_SECRET)).status).toBe(200);
  expect((await change("start", owner, "legacy", "/dashboard/departure")).status).toBe(303);
  advance(WEEK);
  await scheduled();
  expect((await checkIn(null, env.HMAC_SECRET)).status).toBe(401);
  expect((await checkIn()).status).toBe(200);
  expect(notices().map((message) => message.to)).toEqual([["pat@example.com"], ["pat@example.com"]]);
});

it("retries failed notices in order and keeps concurrent requests from starting the same Departure twice", async () => {
  let fail = true;
  const { advance, change, dashboard, notices, scheduled, signIn } = setup(async (message) => {
    if (message.subject === SUBJECT && fail) throw new Error("Simulated mail failure");
  });
  const owner = await signIn(MONITORED);
  const starts = await Promise.all([change("start", owner), change("start", owner)]);
  expect(starts.map((response) => response.status)).toEqual([303, 303]);
  const departureId = (await (await dashboard(owner)).text()).match(/name="departureId" value="([^"]+)"/)![1];
  await change("cancel", owner, MAC_ID, DEPARTURE, departureId);
  expect(notices()).toHaveLength(0);

  fail = false;
  advance(6 * 60);
  await Promise.all([scheduled(), scheduled()]);
  await scheduled();
  expect(notices().map((notice) => notice.text)).toEqual([
    expect.stringContaining(`started a 7-day Departure for ${MAC_NAME}`),
    expect.stringContaining(`cancelled the Departure for ${MAC_NAME}`),
  ]);
});
