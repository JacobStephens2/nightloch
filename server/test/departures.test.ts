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
  function request(path: string, init?: RequestInit, database?: D1Database) {
    return worker.fetch(new Request(new URL(path, ORIGIN), init), database ? { ...env, DB: database } : env);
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
  async function signedPost(path: string, body: string, macId: string | null, key: string, sec = now / 1000, database?: D1Database) {
    return request(path, {
      method: "POST",
      headers: {
        ...(macId === null ? {} : { "X-Nightloch-Mac-Id": macId }),
        "X-Nightloch-Timestamp": String(sec),
        "X-Nightloch-Signature": await signPayload(key, sec, body, macId),
      },
      body,
    }, database);
  }
  function checkKey(macId: string | null = MAC_ID, key = KEY, sec = now / 1000) {
    return signedPost("/v1/check-key", '{"kind":"key-check"}', macId, key, sec);
  }
  async function checkIn(macId: string | null = MAC_ID, key = KEY, running = true, database?: D1Database) {
    const body = JSON.stringify({
      ...heartbeat, macName: MAC_NAME, timestamp: new Date(now).toISOString(),
      monitors: { ...heartbeat.monitors, everAccountableRunning: running },
    });
    return signedPost("/v1/heartbeat", body, macId, key, now / 1000, database);
  }
  const advance = (seconds: number) => { now += seconds * 1000; };
  const scheduled = () => worker.scheduled({ cron: "* * * * *" } as ScheduledController, env);
  const notices = () => sent.filter((message) => message.subject === SUBJECT);
  return { advance, change, checkIn, checkKey, dashboard, notices, post, request, scheduled, sent, signIn };
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    ...["mac_departures", "heartbeats", "episodes", "mac_gap_state", "mac_monitor_states", "sessions", "login_tokens", "sent_emails"]
      .map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    env.DB.prepare("DELETE FROM macs WHERE id <> 'legacy'"),
    env.DB.prepare("INSERT OR IGNORE INTO macs (id, account_id) VALUES ('legacy', 1)"),
    env.DB.prepare("INSERT OR REPLACE INTO accounts (id, monitored_user_email, created_at) VALUES (2, ?, 1)").bind(MONITORED),
    env.DB.prepare("DELETE FROM partners WHERE account_id = 2"),
    env.DB.prepare(`INSERT OR REPLACE INTO partners (account_id, name, email, active) VALUES
      (1, 'Pat', 'pat@example.com', 1), (2, 'Sam', ?, 1), (2, 'Jo', ?, 1), (2, 'Former Partner', 'former@example.com', 0)`)
      .bind(PARTNER, OTHER_PARTNER),
    env.DB.prepare("INSERT INTO macs (id, account_id, signing_key, name, added_at) VALUES (?, 2, ?, ?, 1)")
      .bind(MAC_ID, KEY, MAC_NAME),
  ]);
});

it("starts a seven-day Mac Departure and tells every active Partner on that Account at once", async () => {
  const { change, dashboard, notices, signIn } = setup();
  const monitoredUserCookie = await signIn(MONITORED);
  const partner = await signIn(PARTNER);

  expect((await change("start", monitoredUserCookie)).status).toBe(303);
  expect(notices()).toEqual([expect.objectContaining({ to: [PARTNER, OTHER_PARTNER], cc: [MONITORED] })]);
  expect(notices()[0].text).toContain(MAC_NAME);
  expect(notices()[0].text).toContain("Dec 22, 2026");
  for (const cookie of [monitoredUserCookie, partner]) {
    const html = await (await dashboard(cookie)).text();
    expect(html).toContain("Departure ends");
    expect(html).toContain('datetime="2026-12-22T15:01:00.000Z"');
  }
});

it("emails a Partner who accepts during the Mac Departure start notice", async () => {
  const newPartner = "new-partner@example.com";
  let token = "";
  let acceptance: Response | undefined;
  const { advance, change, notices, post, scheduled, sent, signIn } = setup(async (message) => {
    if (message.subject === SUBJECT && message.text.includes("started a 7-day Departure") && !acceptance) {
      acceptance = await post("/invite", { token });
    }
  });

  const session = await signIn(MONITORED);
  expect((await post(`${DASHBOARD}/invite`, { name: "New Partner", email: newPartner }, session)).status)
    .toBe(303);
  token = sent.at(-1)!.text.match(/\/invite\?token=([a-f0-9]{64})/)![1];

  expect((await change("start", session)).status).toBe(303);
  expect(acceptance?.status).toBe(303);
  advance(6 * 60);
  await scheduled();

  const startNotices = notices().filter(({ text }) => text.includes("started a 7-day Departure"));
  expect(startNotices.some(({ to }) => to.includes(newPartner))).toBe(true);
});

it("cancels a Departure, tells the Partners and leaves the Mac reporting past the old deadline", async () => {
  const { advance, change, checkIn, dashboard, notices, scheduled, signIn } = setup();
  const monitoredUserCookie = await signIn(MONITORED);
  const partner = await signIn(PARTNER);
  expect((await change("start", monitoredUserCookie)).status).toBe(303);
  const active = await (await dashboard(monitoredUserCookie)).text();
  const departureId = active.match(/name="departureId" value="([^"]+)"/)?.[1];
  expect(departureId).toBeDefined();

  expect((await change("cancel", monitoredUserCookie, MAC_ID, DEPARTURE, departureId)).status).toBe(303);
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
  const monitoredUserCookie = await signIn(MONITORED);
  expect((await checkIn()).status).toBe(200);
  expect((await change("start", monitoredUserCookie)).status).toBe(303);

  advance(WEEK - 61);
  await scheduled();
  expect(notices()).toHaveLength(1);
  expect((await checkIn(MAC_ID, KEY, false)).status).toBe(200);
  advance(60);
  expect((await checkIn(MAC_ID, KEY, false)).status).toBe(200);
  expect(sent).toContainEqual(expect.objectContaining({
    to: [PARTNER, OTHER_PARTNER], text: expect.stringContaining(`EverAccountable process stopped or became unhealthy on ${MAC_NAME}`),
  }));

  advance(1);
  await scheduled();
  expect((await checkIn()).status).toBe(401);
  expect(notices()).toHaveLength(2);
  expect(notices()[1]).toMatchObject({ to: [PARTNER, OTHER_PARTNER], text: expect.stringContaining(`The Departure for ${MAC_NAME} completed`) });
  const html = await (await dashboard(monitoredUserCookie)).text();
  expect(html).toContain("No Devices yet.");
  expect(html).toContain("EverAccountable"); // The historical Episode is still visible.
  await scheduled();
  expect(notices()).toHaveLength(2);
});

it("lets only the Monitored User start or cancel a Departure for their own Mac", async () => {
  const { change, dashboard, notices, signIn } = setup();
  const monitoredUserCookie = await signIn(MONITORED);
  const partner = await signIn(PARTNER);
  const otherMonitoredUserCookie = await signIn(env.MONITORED_USER_EMAIL!);
  expect((await change("start")).headers.get("Location")).toBe("/login?new=1");
  expect((await change("start", partner)).status).toBe(403);
  expect((await change("start", otherMonitoredUserCookie, MAC_ID, "/dashboard/departure")).status).toBe(404);
  expect(await (await dashboard(partner)).text()).not.toContain("Remove Mac");
  expect(notices()).toHaveLength(0);

  expect((await change("start", monitoredUserCookie)).status).toBe(303);
  const departureId = (await (await dashboard(monitoredUserCookie)).text()).match(/name="departureId" value="([^"]+)"/)![1];
  expect((await change("cancel", partner, MAC_ID, DEPARTURE, departureId)).status).toBe(403);
  expect((await change("cancel", otherMonitoredUserCookie, MAC_ID, "/dashboard/departure", departureId)).status).toBe(303);
  expect(await (await dashboard(partner)).text()).toContain("Departure ends");
  expect(await (await dashboard(partner)).text()).not.toContain("Cancel Departure");
  expect(notices()).toHaveLength(1);
});

it("refuses the existing Mac's legacy key after its Departure", async () => {
  const { advance, change, checkIn, notices, scheduled, signIn } = setup();
  const monitoredUserCookie = await signIn(env.MONITORED_USER_EMAIL!);
  expect((await checkIn(null, env.HMAC_SECRET)).status).toBe(200);
  expect((await change("start", monitoredUserCookie, "legacy", "/dashboard/departure")).status).toBe(303);
  advance(WEEK);
  await scheduled();
  expect((await checkIn(null, env.HMAC_SECRET)).status).toBe(401);
  expect((await checkIn()).status).toBe(200);
  expect(notices().map((message) => message.to)).toEqual([["pat@example.com"], ["pat@example.com"]]);
});

it("checks active, unknown and revoked keys without recording a Heartbeat or notifying Partners", async () => {
  const { advance, change, checkKey, dashboard, request, scheduled, sent, signIn } = setup();
  const monitoredUser = await signIn(MONITORED);

  for (const response of [await checkKey(), await checkKey(null, env.HMAC_SECRET)]) {
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ accepted: true });
  }
  for (const response of [await checkKey("unknown-mac"), await checkKey(MAC_ID, "wrong-key")]) {
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ accepted: false });
  }
  const stale = await checkKey(MAC_ID, KEY, NOW / 1000 - 301);
  expect(stale.status).toBe(401);
  expect(await stale.json()).not.toHaveProperty("accepted");
  for (const headers of [undefined, { "X-Nightloch-Mac-Id": "unknown-mac" }]) {
    const unsigned = await request("/v1/check-key", { method: "POST", body: '{"kind":"key-check"}', headers });
    expect(unsigned.status).toBe(401);
    expect(await unsigned.json()).not.toHaveProperty("accepted");
  }
  expect(await (await dashboard(monitoredUser)).text()).toContain("No Heartbeats yet.");
  expect(sent).toHaveLength(0);

  expect((await change("start", monitoredUser)).status).toBe(303);
  expect((await checkKey()).status).toBe(200);
  advance(WEEK);
  await scheduled();
  const revoked = await checkKey();
  expect(revoked.status).toBe(401);
  expect(await revoked.json()).toEqual({ accepted: false });
});

it("gives no key decision for a stale check from a synthetic unknown Mac", async () => {
  const { checkKey } = setup();
  const stale = await checkKey("unknown-mac", KEY, NOW / 1000 - 301);
  expect(stale.status).toBe(401);
  expect(await stale.json()).not.toHaveProperty("accepted");
});

it("retries failed notices in order and keeps concurrent requests from starting the same Departure twice", async () => {
  let fail = true;
  const { advance, change, dashboard, notices, scheduled, signIn } = setup(async (message) => {
    if (message.subject === SUBJECT && fail) throw new Error("Simulated mail failure");
  });
  const monitoredUserCookie = await signIn(MONITORED);
  const starts = await Promise.all([change("start", monitoredUserCookie), change("start", monitoredUserCookie)]);
  expect(starts.map((response) => response.status)).toEqual([303, 303]);
  const departureId = (await (await dashboard(monitoredUserCookie)).text()).match(/name="departureId" value="([^"]+)"/)![1];
  await change("cancel", monitoredUserCookie, MAC_ID, DEPARTURE, departureId);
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

it("leaves the Mac reporting when Partners were never told", async () => {
  let canSend = false;
  const { advance, change, checkIn, dashboard, notices, scheduled, signIn } = setup(async (message) => {
    if (message.subject === SUBJECT && !canSend) throw new Error("Simulated mail outage");
  });
  const monitoredUserCookie = await signIn(MONITORED);
  await change("start", monitoredUserCookie);
  expect(notices()).toHaveLength(0);
  expect(await (await dashboard(monitoredUserCookie)).text()).toContain("Waiting to email Partners");
  advance(WEEK);
  canSend = true;
  await scheduled();
  expect((await checkIn()).status).toBe(200);
  expect(notices()[0].text).toContain("Dec 29, 2026");
  advance(WEEK - 1);
  await scheduled();
  expect((await checkIn()).status).toBe(200);
  advance(1);
  await scheduled();
  expect((await checkIn()).status).toBe(401);
});

it("retries a Heartbeat Gap Alert detected before removal", async () => {
  const { change, checkIn, signIn } = setup();
  const monitoredUserCookie = await signIn(MONITORED);
  expect((await checkIn()).status).toBe(200);
  expect((await change("start", monitoredUserCookie)).status).toBe(303);

  let now = NOW + (WEEK - 60) * 1000;
  let gapAttempts = 0;
  const worker = createWorker({
    clock: { now: () => new Date(now) },
    onionooFetcher: async () => '{"relays":[]}',
    mailSender: {
      async send(message) {
        if (message.text.includes(`has not received a Heartbeat from ${MAC_NAME}`) && ++gapAttempts === 1) {
          throw new Error("Simulated mail failure");
        }
      },
    },
  });
  const gapEnv = { ...env, DASHBOARD_ONLY_SIGNALS: "" };
  const event = { cron: "* * * * *" } as ScheduledController;
  await worker.scheduled(event, gapEnv);
  expect(gapAttempts).toBe(1);
  now += 60_000;
  await worker.scheduled(event, gapEnv);
  expect(gapAttempts).toBe(2);
});

it("preserves a Dashboard-only Heartbeat Gap when the Mac is removed", async () => {
  const { advance, change, checkIn, dashboard, scheduled, signIn } = setup();
  const monitoredUserCookie = await signIn(MONITORED);
  expect((await change("start", monitoredUserCookie)).status).toBe(303);
  advance(WEEK - 20 * 60);
  expect((await checkIn()).status).toBe(200);
  advance(11 * 60);
  await scheduled();
  expect(await (await dashboard(monitoredUserCookie)).text()).toContain(`No Heartbeats from ${MAC_NAME}`);
  advance(9 * 60);
  await scheduled();
  const episode = gapEpisodeRows(await (await dashboard(monitoredUserCookie)).text());
  expect(episode).toHaveLength(1);
  expect(episode[0]).toContain("(20m)");
  expect(episode[0]).toContain("Dashboard only");
});

function gapEpisodeRows(html: string): string[] {
  return (html.match(/<tr>[\s\S]*?<\/tr>/g) ?? []).filter((row) => row.includes(">No Heartbeats</td>"));
}

it("preserves the Heartbeat Gap that is ongoing when a Mac Departure completes", async () => {
  const { advance, change, checkIn, dashboard, scheduled, signIn } = setup();
  const monitoredUserCookie = await signIn(MONITORED);
  const partnerCookie = await signIn(PARTNER);
  expect((await checkIn()).status).toBe(200);
  expect((await change("start", monitoredUserCookie)).status).toBe(303);
  advance(WEEK - 60);
  await scheduled();
  expect(await (await dashboard(partnerCookie)).text()).toContain("No Heartbeats from Workshop Mac");
  advance(60);
  await scheduled();
  const episodes = gapEpisodeRows(await (await dashboard(partnerCookie)).text());
  expect(episodes).toHaveLength(1);
  expect(episodes[0]).toContain("Dec 15, 10:01 AM – Dec 22, 10:01 AM EST (168h)");
});

it("checks Heartbeat Gaps when the Departure notice lease fails", async () => {
  const { advance, change, checkIn, dashboard, scheduled, signIn } = setup(async (message) => {
    if (message.subject === SUBJECT) throw new Error("Temporary mail failure");
  });
  const monitoredUserCookie = await signIn(MONITORED);
  const partnerCookie = await signIn(PARTNER);
  expect((await checkIn()).status).toBe(200);
  expect((await change("start", monitoredUserCookie)).status).toBe(303);
  await env.DB.prepare(
    "CREATE TRIGGER departure_lease_error BEFORE UPDATE OF notice_retry_at ON mac_departures " +
    "BEGIN SELECT RAISE(ABORT, 'Temporary D1 failure for Departure notices'); END"
  ).run();
  try {
    advance(20 * 60);
    await scheduled().catch(() => undefined);
    expect(await (await dashboard(partnerCookie)).text()).toContain("No Heartbeats from Workshop Mac");
  } finally {
    await env.DB.prepare("DROP TRIGGER departure_lease_error").run();
  }
});

it("keeps the Heartbeat Gap when a check-in closes it as Departure revokes the Mac", async () => {
  const { advance, change, checkIn, dashboard, scheduled, signIn } = setup();
  const monitoredUserCookie = await signIn(MONITORED);
  expect((await checkIn()).status).toBe(200);
  expect((await change("start", monitoredUserCookie)).status).toBe(303);
  advance(WEEK - 60);
  await scheduled();
  expect(await (await dashboard(monitoredUserCookie)).text()).toContain(`No Heartbeats from ${MAC_NAME}`);

  // The check-in deletes the open Gap before it writes the Episode. Completion can revoke the
  // Mac in that gap, and the Episode insert then matches no Mac, so neither side keeps the record.
  let releaseCheckIn!: () => void;
  const checkInWaiting = new Promise<void>((resolve) => { releaseCheckIn = resolve; });
  let gapClosed!: () => void;
  const gapCloseStarted = new Promise<void>((resolve) => { gapClosed = resolve; });
  const deletedGaps = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const racingDb = new Proxy(env.DB, {
    get(target, property) {
      if (property === "prepare") {
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (!sql.includes("DELETE FROM mac_gap_state") || !sql.includes("departure_ended_at IS NULL")) return statement;
          return {
            bind(...values: unknown[]) {
              const bound = statement.bind(...values);
              const wrapped = {
                async run() {
                  const result = await bound.run();
                  gapClosed();
                  await checkInWaiting;
                  return result;
                },
              } as D1PreparedStatement;
              deletedGaps.set(wrapped, bound);
              return wrapped;
            },
          };
        };
      }
      if (property === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          const underlying = statements.map((statement) => deletedGaps.get(statement) ?? statement);
          const result = await target.batch(underlying);
          if (statements.some((statement) => deletedGaps.has(statement))) {
            gapClosed();
            await checkInWaiting;
          }
          return result;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  advance(60);
  const closing = checkIn(MAC_ID, KEY, true, racingDb);
  try {
    await Promise.race([gapCloseStarted, closing]);
    await scheduled();
  } finally {
    releaseCheckIn();
  }
  expect((await closing).status).toBe(200);
  expect((await checkIn()).status).toBe(401);
  const html = await (await dashboard(monitoredUserCookie)).text();
  expect(gapEpisodeRows(html)).toHaveLength(1);
});

it("identifies same-named Macs in the Episodes table and Gap summary", async () => {
  const { advance, checkIn, dashboard, post, request, scheduled, signIn } = setup();
  const owner = await signIn(MONITORED);
  const codeReply = await post(`${DASHBOARD}/enrollment-code`, {}, owner);
  const code = (await codeReply.text()).match(/<pre>([a-f0-9]{64})<\/pre>/)?.[1];
  expect(code).toBeDefined();
  const enrolled = await request("/v1/enroll", {
    method: "POST", body: JSON.stringify({ code, macName: MAC_NAME }),
  });
  expect(enrolled.status).toBe(201);
  const { macId, signingKey } = await enrolled.json<{ macId: string; signingKey: string }>();
  expect((await checkIn(macId, signingKey, false)).status).toBe(200);
  expect((await checkIn(MAC_ID, KEY, false)).status).toBe(200);
  advance(11 * 60);
  expect((await checkIn()).status).toBe(200);
  await scheduled();
  const page = await (await dashboard(owner)).text();
  expect(page).toContain(`${MAC_NAME} (${MAC_ID})`);
  expect(page).toContain(`${MAC_NAME} (${macId})`);
  const episodeRows = page.split("<h2>Coverage</h2>")[0];
  expect.soft(episodeRows).toContain(`<td>${MAC_NAME} (${MAC_ID})</td>`);
  expect.soft(episodeRows).toContain(`<td>${MAC_NAME} (${macId})</td>`);
  expect.soft(page).toContain(`No Heartbeats from ${MAC_NAME} (${macId})`);
});

it("closes the Monitor Episode when the Mac finishes Departure", async () => {
  const { advance, change, checkIn, dashboard, scheduled, signIn } = setup();
  const owner = await signIn(MONITORED);
  expect((await checkIn(MAC_ID, KEY, false)).status).toBe(200);
  expect((await change("start", owner)).status).toBe(303);
  advance(WEEK);
  await scheduled();
  expect((await checkIn()).status).toBe(401);
  const page = await (await dashboard(owner)).text();
  expect(page).toContain("EverAccountable");
  const rows = page.match(/<tr>[\s\S]*?<\/tr>/g)!;
  const episode = rows.find((row) => row.includes("Stopped or became unhealthy"))!;
  expect(episode).toBeDefined();
  expect(episode).not.toContain("Ongoing");
});

it("delivers a deferred opening Heartbeat Gap Alert if the Mac reconnects before retry", async () => {
  let now = NOW;
  let failOpening = true;
  const received: EmailMessage[] = [];
  const worker = createWorker({
    clock: { now: () => new Date(now) },
    onionooFetcher: async () => '{"relays":[]}',
    mailSender: {
      async send(message) {
        if (message.text.includes("has not received a Heartbeat") && failOpening) {
          failOpening = false;
          throw new Error("Temporary mail failure");
        }
        received.push(message);
      },
    },
  });
  const envWithAlerts = { ...env, DASHBOARD_ONLY_SIGNALS: "" };
  const event = { cron: "* * * * *" } as ScheduledController;
  const beat = async () => {
    const sec = now / 1000;
    const body = JSON.stringify({ ...heartbeat, macName: MAC_NAME, timestamp: new Date(now).toISOString() });
    const request = new Request(ORIGIN + "/v1/heartbeat", {
      method: "POST",
      headers: {
        "X-Nightloch-Mac-Id": MAC_ID,
        "X-Nightloch-Timestamp": String(sec),
        "X-Nightloch-Signature": await signPayload(KEY, sec, body, MAC_ID),
      },
      body,
    });
    expect((await worker.fetch(request, envWithAlerts)).status).toBe(200);
  };

  await beat();
  now += 11 * 60_000;
  await worker.scheduled(event, envWithAlerts);
  expect(failOpening).toBe(false);
  now += 1000;
  await beat();
  expect(received.some(({ text }) => text.includes("Heartbeats resumed"))).toBe(false);
  now += 60_000;
  await worker.scheduled(event, envWithAlerts);
  expect(received.filter(({ text }) => text.includes(`did not receive a Heartbeat from ${MAC_NAME} for 11 minutes`)))
    .toEqual([expect.objectContaining({ to: [PARTNER, OTHER_PARTNER], cc: [MONITORED] })]);
});

it("allows a Mac to depart after seven days when there are no active Partners", async () => {
  const { advance, change, checkIn, dashboard, notices, scheduled, signIn } = setup();
  const owner = await signIn(MONITORED);
  await env.DB.prepare("UPDATE partners SET active = 0 WHERE account_id = 2").run();
  expect((await change("start", owner)).status).toBe(303);
  expect(await (await dashboard(owner)).text()).toContain("Departure ends");
  expect((await checkIn()).status).toBe(200);
  advance(WEEK);
  await scheduled();
  expect(notices()).toHaveLength(0);
  expect((await checkIn()).status).toBe(401);
});

it.each([20, 2])("retains per-Mac Dashboard Coverage after Mac Departure completes (%i minutes since the last Heartbeat)", async (minutes) => {
  const { advance, change, checkIn, dashboard, scheduled, signIn } = setup();
  const cookie = await signIn(MONITORED);
  expect((await change("start", cookie)).status).toBe(303);
  advance(WEEK - minutes * 60);
  expect((await checkIn()).status).toBe(200);
  advance(minutes * 60);
  await scheduled();
  const html = await (await dashboard(cookie)).text();
  const coverage = html.split("<h2>Coverage</h2>")[1].split("</table>")[0];
  expect(coverage).toContain(MAC_NAME);
});
