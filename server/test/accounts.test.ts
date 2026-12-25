import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import detectionTorProcess from "../../contracts/detection-tor-process.json";
import heartbeatContract from "../../contracts/heartbeat.json";
import { sha256Hex } from "../src/crypto";
import { signPayload } from "../src/hmac";
import { Clock, EmailMessage, Env, EPISODE_CLOSE_THRESHOLD_SECONDS, HEARTBEAT_GAP_THRESHOLD_SECONDS, MailSender } from "../src/types";
import { createWorker } from "../src/worker";

const T0 = Math.floor(new Date(heartbeatContract.timestamp).getTime() / 1000);
const PARTNER = "partner@example.com";
const SESSION_TOKEN = "a".repeat(64);
/** The last migration of the single-user server, before Accounts. */
const SINGLE_USER_MIGRATIONS = 11;
/** The Monitored User's address as it might have been typed into the secret. */
const SECRET_AS_TYPED = ` ${env.MONITORED_USER_EMAIL.toUpperCase()}\n`;

class FakeClock implements Clock {
  constructor(private epochSeconds: number) {}
  now(): Date {
    return new Date(this.epochSeconds * 1000);
  }
  advanceSeconds(delta: number): void {
    this.epochSeconds += delta;
  }
}

class FakeMailSender implements MailSender {
  public readonly sent: EmailMessage[] = [];
  async send(message: EmailMessage): Promise<void> {
    this.sent.push(message);
  }
}

function workerEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: env.DB,
    HMAC_SECRET: env.HMAC_SECRET,
    RESEND_API_KEY: env.RESEND_API_KEY,
    MONITORED_USER_EMAIL: SECRET_AS_TYPED,
    FROM_EMAIL: env.FROM_EMAIL,
    ...overrides,
  };
}

async function heartbeatAt(worker: ReturnType<typeof createWorker>, sec: number, e: Env, macId: string | null = null): Promise<Response> {
  const body = JSON.stringify({ ...heartbeatContract, timestamp: new Date(sec * 1000).toISOString() });
  return worker.fetch(
    new Request("https://app.nightloch.com/v1/heartbeat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Nightloch-Timestamp": String(sec),
        "X-Nightloch-Signature": await signPayload(env.HMAC_SECRET, sec, body, macId),
        ...(macId === null ? {} : { "X-Nightloch-Mac-Id": macId }),
      },
      body,
    }),
    e
  );
}

async function fingerprint(value: string): Promise<{ present: boolean; fingerprint: string }> {
  return { present: true, fingerprint: (await sha256Hex(value)).slice(0, 12) };
}

/** Today's single-user server, as it stands in production before Accounts exist. */
async function seedSingleUserServer(): Promise<void> {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(0, SINGLE_USER_MIGRATIONS));
  const monitors = heartbeatContract.monitors as Record<string, boolean>;
  const statements = [
    env.DB.prepare("INSERT INTO partners (name, email, is_primary, active) VALUES ('Robin', ?, 1, 1)").bind(PARTNER),
    env.DB.prepare(
      `INSERT INTO heartbeats (mac_name, serial, uptime_seconds, received_at, monitors_json, relay_list_version, active_detections_json)
       VALUES (?, ?, 1000, ?, ?, NULL, '[]')`
    ).bind(heartbeatContract.macName, heartbeatContract.serial, T0 - 60, JSON.stringify(monitors)),
    ...Object.keys(monitors).map((key) =>
      env.DB.prepare("INSERT INTO monitor_states (mac_name, monitor_key, is_healthy, changed_at) VALUES (?, ?, 1, ?)").bind(
        heartbeatContract.macName,
        key,
        T0 - 86_400
      )
    ),
    env.DB.prepare("INSERT INTO sessions (session_hash, email, created_at, expires_at) VALUES (?, ?, ?, ?)").bind(
      await sha256Hex(SESSION_TOKEN),
      PARTNER,
      T0 - 3600,
      T0 + 86_400
    ),
  ];
  // The config baseline the single-user server wrote, field for field.
  const snapshot = {
    partnerEmails: [PARTNER],
    monitoredUserEmail: SECRET_AS_TYPED,
    heartbeatGapThresholdSeconds: HEARTBEAT_GAP_THRESHOLD_SECONDS,
    episodeCloseThresholdSeconds: EPISODE_CLOSE_THRESHOLD_SECONDS,
    dashboardOnlySignals: [],
    secrets: { HMAC_SECRET: await fingerprint(env.HMAC_SECRET), RESEND_API_KEY: await fingerprint(env.RESEND_API_KEY) },
  };
  const snapshotJson = JSON.stringify(snapshot);
  statements.push(
    env.DB.prepare("INSERT INTO config_baseline (id, config_hash, snapshot_json, updated_at) VALUES (1, ?, ?, ?)").bind(
      await sha256Hex(snapshotJson),
      snapshotJson,
      T0 - 86_400
    )
  );
  await env.DB.batch(statements);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO heartbeats
         (mac_name, serial, uptime_seconds, received_at, monitors_json, relay_list_version, active_detections_json)
       SELECT 'Former Mac name', serial, uptime_seconds, ?, monitors_json, relay_list_version, active_detections_json
       FROM heartbeats WHERE mac_name = ?`
    ).bind(T0 - 3_600, heartbeatContract.macName),
    env.DB.prepare(
      `INSERT INTO gap_state (mac_name, alert_sent_at, gap_started_at)
       VALUES ('Former Mac name', ?, ?)`
    ).bind(T0 - 2_900, T0 - 3_600),
    env.DB.prepare("INSERT INTO power_notices (mac_name, kind, received_at) VALUES ('Former Mac name', 'shutdown', ?)")
      .bind(T0 - 3_000),
  ]);
}

describe("Accounts: the single-user server becomes Account #1", () => {
  beforeAll(async () => {
    await seedSingleUserServer();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  it("ignores an old-name shutdown notice after migration", async () => {
    const later = T0 + 11 * 60;
    const mail = new FakeMailSender();
    const worker = createWorker({ clock: new FakeClock(later), mailSender: mail });
    expect((await heartbeatAt(worker, later, workerEnv())).status).toBe(200);
    expect(mail.sent).toEqual([]);
  });

  it("keeps accepting Mac Heartbeats and emails the new Phone limit once for a saved config baseline", async () => {
    const clock = new FakeClock(T0);
    const mail = new FakeMailSender();
    const worker = createWorker({ clock, mailSender: mail, onionooFetcher: async () => '{"relays":[]}' });

    expect((await heartbeatAt(worker, T0, workerEnv())).status).toBe(200);
    // The updated agent's signed Mac ID uses the same key as the installed agent.
    expect((await heartbeatAt(worker, T0, workerEnv(), "legacy")).status).toBe(200);
    await worker.scheduled({} as ScheduledController, workerEnv());
    clock.advanceSeconds(60);
    expect((await heartbeatAt(worker, T0 + 60, workerEnv())).status).toBe(200);
    await worker.scheduled({} as ScheduledController, workerEnv());

    expect(mail.sent).toEqual([expect.objectContaining({
      to: [PARTNER],
      subject: "Accountability check-in needed (server config)",
      text: expect.stringMatching(/^Nightloch server configuration changed:\n\nPhone Heartbeat Gap threshold added: 30 minutes\.\nEverAccountable stopping on a Mac is no longer always emailed\. [^\n]*$/),
    })]);
  });

  it("keeps a Partner signed in across the move", async () => {
    const worker = createWorker({ clock: new FakeClock(T0), mailSender: new FakeMailSender() });
    const res = await worker.fetch(
      new Request("https://app.nightloch.com/dashboard", { headers: { Cookie: `nl_session=${SESSION_TOKEN}` }, redirect: "manual" }),
      workerEnv()
    );
    expect(res.status).toBe(200);
  });

  it("takes the Monitored User's address from Account #1 once it's there, not from the Worker secret", async () => {
    const mail = new FakeMailSender();
    const worker = createWorker({ clock: new FakeClock(T0), mailSender: mail });
    const signInLink = (e: Env) =>
      worker.fetch(
        new Request("https://app.nightloch.com/login", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ email: env.MONITORED_USER_EMAIL }).toString(),
          redirect: "manual",
        }),
        e
      );

    // The first use fills Account #1 from the secret the single-user server relied on.
    await signInLink(workerEnv());
    expect(mail.sent.map((m) => m.to)).toEqual([[env.MONITORED_USER_EMAIL]]);

    // With the secret gone, the Monitored User can still sign in, and is still copied on Alerts.
    const noSecret = workerEnv({ MONITORED_USER_EMAIL: "" });
    await signInLink(noSecret);
    const body = JSON.stringify({ ...detectionTorProcess, timestamp: new Date(T0 * 1000).toISOString() });
    await worker.fetch(
      new Request("https://app.nightloch.com/v1/detection", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Nightloch-Timestamp": String(T0),
          "X-Nightloch-Signature": await signPayload(env.HMAC_SECRET, T0, body),
        },
        body,
      }),
      noSecret
    );
    expect(mail.sent.map((m) => [m.to, m.cc])).toEqual([
      [[env.MONITORED_USER_EMAIL], []],
      [[env.MONITORED_USER_EMAIL], []],
      [[PARTNER], [env.MONITORED_USER_EMAIL]],
    ]);
  });
});
