import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import appChangeContract from "../../contracts/app-change-install.json";
import detectionCaptureHidden from "../../contracts/detection-capture-hidden.json";
import detectionProtectedVideo from "../../contracts/detection-protected-video.json";
import detectionRelayStale from "../../contracts/detection-relay-stale.json";
import detectionTorProcess from "../../contracts/detection-tor-process.json";
import detectionTorRelay from "../../contracts/detection-tor-relay.json";
import heartbeatContract from "../../contracts/heartbeat.json";
import hmacVector from "../../contracts/hmac-test-vector.json";
import noticeSleepContract from "../../contracts/notice-sleep.json";
import phoneHeartbeatContract from "../../contracts/heartbeat-phone.json";
import uninstallingContract from "../../contracts/uninstalling.json";
import wakeContract from "../../contracts/wake.json";
import { signPayload } from "../src/hmac";
import { Clock, EmailMessage, Env, MailSender } from "../src/types";
import { createWorker } from "../src/worker";
import { meterD1 } from "./meter-d1";

class FakeClock implements Clock {
  constructor(private epochSeconds: number) {}

  now(): Date {
    return new Date(this.epochSeconds * 1000);
  }

  setEpochSeconds(sec: number): void {
    this.epochSeconds = sec;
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

function makeWorkerEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: env.DB,
    HMAC_SECRET: env.HMAC_SECRET,
    RESEND_API_KEY: env.RESEND_API_KEY,
    MONITORED_USER_EMAIL: env.MONITORED_USER_EMAIL,
    FROM_EMAIL: env.FROM_EMAIL,
    ...overrides,
  };
}

async function signedPost(
  worker: ReturnType<typeof createWorker>,
  path: string,
  payload: unknown,
  timestampSec: number,
  secret = env.HMAC_SECRET,
  workerEnv = makeWorkerEnv(),
  macId: string | null = null
): Promise<Response> {
  const rawBody = typeof payload === "string" ? payload : JSON.stringify(payload);
  const sig = await signPayload(secret, timestampSec, rawBody, macId);
  const req = new Request(`https://app.nightloch.com${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Nightloch-Timestamp": String(timestampSec),
      "X-Nightloch-Signature": sig,
      ...(macId === null ? {} : { "X-Nightloch-Mac-Id": macId }),
    },
    body: rawBody,
  });
  return worker.fetch(req, workerEnv);
}

describe("Seam A: Nightloch Worker + D1", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await env.DB.exec(
      [
        "DELETE FROM partners;",
        "DELETE FROM heartbeats;",
        "DELETE FROM episodes;",
        "DELETE FROM tor_relay_state;",
        "DELETE FROM mac_gap_state;",
        "DELETE FROM mac_monitor_states;",
        "DELETE FROM mac_power_notices;",
        "DELETE FROM mac_uninstall_state;",
        "DELETE FROM config_alerts;",
        "DELETE FROM account_config_baseline;",
        "DELETE FROM mac_coverage_rollups;",
        "DELETE FROM account_report_state;",
        "DELETE FROM mac_departures;",
        "DELETE FROM account_departures;",
        "DELETE FROM operator_fallback;",
        "DELETE FROM macs;",
        "INSERT OR IGNORE INTO accounts (id, monitored_user_email, created_at) VALUES (1, '', 0);",
        "INSERT OR IGNORE INTO macs (id, account_id) VALUES ('legacy', 1);",
        "DELETE FROM accounts WHERE id <> 1;",
      ].join(" ")
    );
    await env.DB
      .prepare("INSERT INTO partners (name, email, is_primary, active) VALUES (?, ?, 1, 1)")
      .bind("Primary Partner", "partner@example.com")
      .run();
  });

  it("verifies the shared HMAC test vector and rejects unsigned, invalid, or stale requests", async () => {
    const baseSec = hmacVector.timestamp;
    const clock = new FakeClock(baseSec);
    const mail = new FakeMailSender();
    const worker = createWorker({ clock, mailSender: mail });

    const computed = await signPayload(hmacVector.key, hmacVector.timestamp, hmacVector.body);
    expect(computed).toBe(hmacVector.signatureHex);

    const bodyStr = JSON.stringify(heartbeatContract);

    const unsignedRes = await worker.fetch(
      new Request("https://app.nightloch.com/v1/heartbeat", {
        method: "POST",
        body: bodyStr,
      }),
      makeWorkerEnv()
    );
    expect(unsignedRes.status).toBe(401);

    const badSigRes = await signedPost(worker, "/v1/heartbeat", heartbeatContract, baseSec, "wrong-secret");
    expect(badSigRes.status).toBe(401);

    const staleRes = await signedPost(worker, "/v1/heartbeat", heartbeatContract, baseSec - 301);
    expect(staleRes.status).toBe(401);

    const countRow = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM heartbeats").first<{ cnt: number }>();
    expect(countRow?.cnt).toBe(0);
    expect(mail.sent).toHaveLength(0);
  });

  it("accepts the Mac ID and Heartbeat signature from the shared wire contract", async () => {
    const { macId, key, timestamp, signatureHex } = hmacVector.macHeartbeat;
    await env.DB.prepare("INSERT INTO macs (id, account_id, signing_key) VALUES (?, 1, ?)").bind(macId, key).run();
    const worker = createWorker({ clock: new FakeClock(timestamp), mailSender: new FakeMailSender() });
    const response = await worker.fetch(new Request("https://app.nightloch.com/v1/heartbeat", {
      method: "POST",
      headers: {
        "X-Nightloch-Mac-Id": macId,
        "X-Nightloch-Timestamp": String(timestamp),
        "X-Nightloch-Signature": signatureHex,
      },
      body: JSON.stringify(heartbeatContract),
    }), makeWorkerEnv());
    expect(response.status).toBe(200);
  });

  it("refuses an unknown Mac ID even when signed with the legacy key", async () => {
    const now = Math.floor(Date.parse(heartbeatContract.timestamp) / 1000);
    const worker = createWorker({ clock: new FakeClock(now), mailSender: new FakeMailSender() });
    const response = await signedPost(worker, "/v1/heartbeat", heartbeatContract, now, env.HMAC_SECRET, makeWorkerEnv(), "unknown-mac");
    expect(response.status).toBe(401);
  });

  it("keeps same-name Macs' Alerts, Heartbeat Gaps, Coverage and weekly Reports in their Accounts", async () => {
    const sunday = Date.parse("2026-12-14T02:05:00Z") / 1000;
    const now = sunday - 15 * 60;
    const clock = new FakeClock(now);
    const mail = new FakeMailSender();
    const worker = createWorker({ clock, mailSender: mail, onionooFetcher: async () => '{"relays":[]}' });
    const config = makeWorkerEnv();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO accounts (id, monitored_user_email, created_at) VALUES (2, 'other-user@example.com', 0)"),
      env.DB.prepare("INSERT INTO partners (account_id, name, email) VALUES (2, 'Other Partner', 'other-partner@example.com')"),
      env.DB.prepare("INSERT INTO macs (id, account_id, signing_key) VALUES ('other-mac', 2, 'other-mac-key')"),
    ]);
    const first = (path: string, payload: unknown, time = now) => signedPost(worker, path, payload, time);
    const other = (path: string, payload: unknown, time = now, key = "other-mac-key") =>
      signedPost(worker, path, payload, time, key, config, "other-mac");
    const detect = (subject: string) => ({ ...detectionTorProcess, subject, timestamp: new Date(now * 1000).toISOString() });
    const beat = (time: number) => ({ ...heartbeatContract, timestamp: new Date(time * 1000).toISOString() });

    expect((await other("/v1/heartbeat", beat(now), now, env.HMAC_SECRET)).status).toBe(401);
    expect((await first("/v1/heartbeat", beat(now), now)).status).toBe(200);
    expect((await other("/v1/heartbeat", beat(now))).status).toBe(200);
    expect((await first("/v1/detection", detect("first-only"))).status).toBe(200);
    expect((await other("/v1/detection", detect("other-only"))).status).toBe(200);
    expect((await other("/v1/detection", detect("first-only"))).status).toBe(200);
    expect((await other("/v1/heartbeat", {
      ...beat(now), monitors: { ...heartbeatContract.monitors, sipEnabled: false },
    })).status).toBe(200);
    expect(mail.sent.map((m) => [m.to, m.cc])).toEqual([
      [["partner@example.com"], [env.MONITORED_USER_EMAIL]],
      [["other-partner@example.com"], ["other-user@example.com"]],
      [["other-partner@example.com"], ["other-user@example.com"]],
      [["other-partner@example.com"], ["other-user@example.com"]],
    ]);

    clock.setEpochSeconds(sunday);
    await first("/v1/heartbeat", beat(sunday), sunday);
    await worker.scheduled({} as ScheduledController, config);
    await worker.scheduled({} as ScheduledController, config);
    const gaps = mail.sent.filter((m) => m.text.includes("has not received a Heartbeat"));
    expect(gaps.map((m) => [m.to, m.cc])).toEqual([[["other-partner@example.com"], ["other-user@example.com"]]]);
    const reports = mail.sent.filter((m) => m.subject.startsWith("Weekly Accountability Report"));
    expect(reports.map((m) => [m.to, m.cc])).toEqual([
      [["partner@example.com"], [env.MONITORED_USER_EMAIL]],
      [["other-partner@example.com"], ["other-user@example.com"]],
    ]);
    const [firstReport, otherReport] = reports.map((m) => m.text);
    expect(firstReport).toContain("first-only");
    expect(firstReport).not.toContain("other-only");
    expect(firstReport).toContain("sipEnabled: healthy");
    expect(firstReport).toContain("Unexplained gaps 0.0h");
    expect(otherReport).toContain("other-only");
    expect(otherReport).toContain("sipEnabled: UNHEALTHY");
    expect(otherReport).toContain("Unexplained gaps 0.3h");

    await env.DB.prepare("UPDATE partners SET email = 'new-other@example.com' WHERE account_id = 2").run();
    clock.advanceSeconds(60);
    await worker.scheduled({} as ScheduledController, config);
    const changes = mail.sent.filter((m) => m.subject.includes("server config"));
    expect(changes.map((m) => [m.to, m.cc])).toEqual([
      [["new-other@example.com"], ["other-user@example.com"]],
    ]);
    expect(changes[0].text).toContain("old: other-partner@example.com\n  new: new-other@example.com");
  });

  it("retries a Dashboard-Only Delivery change Alert with current Account recipients", async () => {
    const clock = new FakeClock(Date.parse("2026-12-15T18:05:00Z") / 1000);
    const sent: EmailMessage[] = [];
    let failNext = true;
    const worker = createWorker({
      clock,
      onionooFetcher: async () => '{"relays":[]}',
      mailSender: {
        async send(message) {
          if (failNext) {
            failNext = false;
            throw new Error("temporary email failure");
          }
          sent.push(message);
        },
      },
    });
    const scheduled = {} as ScheduledController;

    await worker.scheduled(scheduled, makeWorkerEnv({ DASHBOARD_ONLY_SIGNALS: "" }));
    clock.advanceSeconds(60);
    const changed = makeWorkerEnv({ DASHBOARD_ONLY_SIGNALS: "tor_process" });
    await worker.scheduled(scheduled, changed);
    expect(failNext).toBe(false);
    expect(sent).toHaveLength(0);

    await env.DB.prepare("UPDATE partners SET email = 'new-partner@example.com' WHERE account_id = 1").run();
    clock.advanceSeconds(60);
    await worker.scheduled(scheduled, changed);
    expect(sent.map((message) => [message.to, message.cc])).toEqual([
      [["new-partner@example.com"], [env.MONITORED_USER_EMAIL]],
    ]);
    expect(sent[0].text).toContain("old: (none)\n  new: tor_process");
  });

  it.each(["weekly Report", "config-change Alert", "scheduled Heartbeat Gap Alert"])(
    "keeps other Accounts going after a failed %s",
    async (kind) => {
      const start = Date.parse("2026-12-13T23:05:00Z") / 1000;
      const clock = new FakeClock(start);
      const attempted: EmailMessage[] = [];
      const sent: EmailMessage[] = [];
      const worker = createWorker({
        clock,
        onionooFetcher: async () => '{"relays":[]}',
        mailSender: {
          async send(message) {
            attempted.push(message);
            if (message.to.includes("partner@example.com")) throw new Error("Account #1 delivery failed");
            sent.push(message);
          },
        },
      });
      await env.DB.batch([
        env.DB.prepare("INSERT INTO accounts (id, monitored_user_email, created_at) VALUES (2, 'other-user@example.com', 0)"),
        env.DB.prepare("INSERT INTO partners (account_id, name, email) VALUES (2, 'Other Partner', 'other-partner@example.com')"),
      ]);
      const run = (e = makeWorkerEnv()) => worker.scheduled({} as ScheduledController, e);
      await run();

      if (kind === "weekly Report") {
        clock.setEpochSeconds(Date.parse("2026-12-14T01:05:00Z") / 1000);
        for (let minute = 0; minute < 3; minute++) {
          await run();
          clock.advanceSeconds(60);
        }
        expect(attempted.map((message) => message.to)).toEqual([
          ["partner@example.com"], ["other-partner@example.com"], ["partner@example.com"], ["partner@example.com"],
        ]);
        expect(attempted.map((message) => message.subject)).toEqual(
          Array(4).fill("Weekly Accountability Report (2026-12-13)")
        );
      } else if (kind === "config-change Alert") {
        await run(makeWorkerEnv({ DASHBOARD_ONLY_SIGNALS: "tor_process" }));
      } else {
        await env.DB.prepare("INSERT INTO macs (id, account_id, signing_key) VALUES ('other-mac', 2, 'other-mac-key')").run();
        const beat = { ...heartbeatContract, timestamp: new Date(start * 1000).toISOString() };
        expect((await signedPost(worker, "/v1/heartbeat", beat, start)).status).toBe(200);
        expect((await signedPost(worker, "/v1/heartbeat", beat, start, "other-mac-key", makeWorkerEnv(), "other-mac")).status).toBe(200);
        clock.advanceSeconds(11 * 60);
        await run();
      }

      expect(attempted[0].to).toEqual(["partner@example.com"]);
      expect(sent.map((message) => [message.to, message.cc])).toEqual([
        [["other-partner@example.com"], ["other-user@example.com"]],
      ]);
    }
  );

  it("labels a renamed Mac's Coverage and Monitor states with its current name", async () => {
    const t = Date.parse("2026-12-14T02:05:00Z") / 1000;
    const clock = new FakeClock(t - 120);
    const mail = new FakeMailSender();
    const worker = createWorker({ clock, mailSender: mail, onionooFetcher: async () => '{"relays":[]}' });
    for (const [time, macName] of [[t - 120, "Zebra"], [t - 60, "Alpha"]] as const) {
      clock.setEpochSeconds(time);
      const payload = { ...heartbeatContract, macName, timestamp: new Date(time * 1000).toISOString() };
      expect((await signedPost(worker, "/v1/heartbeat", payload, time)).status).toBe(200);
    }
    clock.setEpochSeconds(t);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    const report = mail.sent.find((message) => message.subject.startsWith("Weekly Accountability Report"));
    expect(report?.text).toContain("Alpha: Awake & reporting");
    expect(report?.text).toContain("[Alpha] sipEnabled: healthy");
    expect(report?.text).not.toContain("Zebra");
  });

  it("stores Heartbeats, returns updated vs unchanged relay list, and alerts once on >10m Heartbeat Gap", async () => {
    const t0 = Math.floor(new Date(heartbeatContract.timestamp).getTime() / 1000);
    const clock = new FakeClock(t0);
    const mail = new FakeMailSender();
    const onionooJson = JSON.stringify({
      relays: [
        { or_addresses: ["198.51.100.10:443", "[2001:DB8::10]:9001"], dir_address: "198.51.100.10:80" },
        { or_addresses: ["198.51.100.11:9001", "10.0.0.5:9001", "198.51.100.12", "198.51.100.13:0"] },
      ],
    });
    const worker = createWorker({
      clock,
      mailSender: mail,
      onionooFetcher: async () => onionooJson,
    });

    // Add second partner before baseline config snapshot
    await env.DB
      .prepare("INSERT INTO partners (name, email, is_primary, active) VALUES (?, ?, 0, 1)")
      .bind("Second Partner", "partner2@example.com")
      .run();

    // Seed relay list + baseline config via cron
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());

    // First-boot heartbeat with relayListVersion omitted (undefined in JSON) succeeds
    const { relayListVersion: _omitted, ...firstBootHeartbeat } = heartbeatContract;
    const hbBoot = await signedPost(worker, "/v1/heartbeat", firstBootHeartbeat, t0 - 60);
    expect(hbBoot.status).toBe(200);
    const hbBootJson = (await hbBoot.json()) as { ok: boolean; relayList: { status: string; version: string } };
    expect(hbBootJson.ok).toBe(true);
    expect(hbBootJson.relayList.status).toBe("updated");

    // First heartbeat has older relayListVersion -> receives updated relay list
    const hb1 = await signedPost(worker, "/v1/heartbeat", heartbeatContract, t0);
    expect(hb1.status).toBe(200);
    const hb1Json = (await hb1.json()) as {
      ok: boolean;
      relayList: { status: string; version: string; ips?: string[]; endpoints?: string[] };
    };
    expect(hb1Json.ok).toBe(true);
    expect(hb1Json.relayList.status).toBe("updated");
    expect(hb1Json.relayList.endpoints).toEqual([
      "198.51.100.10:443",
      "198.51.100.10:80",
      "198.51.100.11:9001",
      "[2001:db8::10]:9001",
    ]);
    // Agents installed before endpoints existed still match on address alone.
    expect(new Set(hb1Json.relayList.ips)).toEqual(new Set(["198.51.100.10", "198.51.100.11", "2001:db8::10"]));

    // Second heartbeat with matching version -> unchanged
    clock.advanceSeconds(60);
    const hb2Payload = { ...heartbeatContract, relayListVersion: hb1Json.relayList.version };
    const hb2 = await signedPost(worker, "/v1/heartbeat", hb2Payload, t0 + 60);
    const hb2Json = (await hb2.json()) as { ok: boolean; relayList: { status: string; version: string } };
    expect(hb2Json.relayList.status).toBe("unchanged");
    expect(hb2Json.relayList.version).toBe(hb1Json.relayList.version);

    // Advance 600s -> not yet > 10m
    clock.advanceSeconds(600);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    expect(mail.sent).toHaveLength(0);

    // Advance 60s more (660s total since last heartbeat) -> exactly one Heartbeat Gap alert
    clock.advanceSeconds(60);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].to).toEqual(["partner@example.com", "partner2@example.com"]);
    expect(mail.sent[0].cc).toEqual(["monitored@example.com"]);
    expect(mail.sent[0].subject).toContain("MacBook-Pro");
    expect(mail.sent[0].text).toContain("Heartbeat");

    // Another cron tick while still silent sends no duplicate gap alert
    clock.advanceSeconds(60);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    expect(mail.sent).toHaveLength(1);

    // Resuming heartbeats sends exactly one resumed alert with duration
    clock.advanceSeconds(60);
    await signedPost(worker, "/v1/heartbeat", hb2Payload, clock.now().getTime() / 1000);
    expect(mail.sent).toHaveLength(2);
    expect(mail.sent[1].text).toContain("Heartbeats resumed on MacBook-Pro after");
  });

  it("handles sleep notice + power log clearing and alerts on uncovered wake gaps (#4)", async () => {
    const tHb = Math.floor(new Date("2026-12-10T22:00:00Z").getTime() / 1000);
    const clock = new FakeClock(tHb);
    const mail = new FakeMailSender();
    const worker = createWorker({
      clock,
      mailSender: mail,
      onionooFetcher: async () => JSON.stringify({ relays: [{ or_addresses: ["198.51.100.10:443"] }] }),
    });

    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    await signedPost(worker, "/v1/heartbeat", { ...heartbeatContract, timestamp: "2026-12-10T22:00:00Z" }, tHb);
    await signedPost(worker, "/v1/notice", noticeSleepContract, tHb);

    // Overnight sleep (no alert during sleep because sleep notice is active)
    clock.advanceSeconds(3600);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    expect(mail.sent).toHaveLength(0);

    // Wake with covering power log -> covered, no alert
    const tWake = Math.floor(new Date(wakeContract.timestamp).getTime() / 1000);
    clock.setEpochSeconds(tWake);
    const wakeOk = await signedPost(worker, "/v1/wake", wakeContract, tWake);
    expect(wakeOk.status).toBe(200);
    expect((await wakeOk.json()) as { covered: boolean }).toMatchObject({ covered: true });
    expect(mail.sent).toHaveLength(0);

    // Forged sleep notice followed by wake with NO covering sleep events -> alerts after wake!
    await signedPost(worker, "/v1/heartbeat", { ...heartbeatContract, timestamp: wakeContract.timestamp }, tWake);
    await signedPost(worker, "/v1/notice", { ...noticeSleepContract, timestamp: wakeContract.timestamp }, tWake);

    const tBadWake = tWake + 7200;
    clock.setEpochSeconds(tBadWake);
    const wakeBad = await signedPost(
      worker,
      "/v1/wake",
      { ...wakeContract, timestamp: new Date(tBadWake * 1000).toISOString(), powerEvents: [] },
      tBadWake
    );
    expect((await wakeBad.json()) as { covered: boolean }).toMatchObject({ covered: false });
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].text).toContain("unexplained Heartbeat Gap");
  });

  it("refreshes Onionoo hourly and preserves previous relay set when fetch fails (#9)", async () => {
    const t0 = 1_765_400_000;
    const clock = new FakeClock(t0);
    const mail = new FakeMailSender();
    let shouldFail = false;
    let fetchCalls = 0;

    const worker = createWorker({
      clock,
      mailSender: mail,
      onionooFetcher: async () => {
        fetchCalls += 1;
        if (shouldFail) {
          throw new Error("network down");
        }
        return JSON.stringify({ relays: [{ or_addresses: ["198.51.100.10:443"] }] });
      },
    });

    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    expect(fetchCalls).toBe(1);
    const firstRow = await env.DB
      .prepare("SELECT version, fetched_at, ips_json FROM tor_relay_state WHERE id = 1")
      .first<{ version: string; fetched_at: number; ips_json: string }>();
    expect(firstRow?.fetched_at).toBe(t0);
    expect(JSON.parse(firstRow!.ips_json)).toEqual(["198.51.100.10"]);

    clock.advanceSeconds(1800);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    expect(fetchCalls).toBe(1);

    shouldFail = true;
    clock.advanceSeconds(2000);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    expect(fetchCalls).toBe(2);
    const preserved = await env.DB
      .prepare("SELECT version, fetched_at, ips_json FROM tor_relay_state WHERE id = 1")
      .first<{ version: string; fetched_at: number; ips_json: string }>();
    expect(preserved?.version).toBe(firstRow?.version);
    expect(preserved?.fetched_at).toBe(t0);
  });

  it("sends a relay set stored before endpoints existed, without endpoints", async () => {
    const t0 = Math.floor(new Date(heartbeatContract.timestamp).getTime() / 1000);
    const worker = createWorker({ clock: new FakeClock(t0), mailSender: new FakeMailSender() });
    await env.DB
      .prepare("INSERT INTO tor_relay_state (id, version, fetched_at, ips_json) VALUES (1, 'old', ?, ?)")
      .bind(t0, JSON.stringify(["198.51.100.10"]))
      .run();
    const resp = await signedPost(worker, "/v1/heartbeat", heartbeatContract, t0);
    const { relayList } = (await resp.json()) as { relayList: Record<string, unknown> };
    expect(relayList).toMatchObject({ status: "updated", version: "old", ips: ["198.51.100.10"] });
    expect(relayList).not.toHaveProperty("endpoints");
  });

  it("opens, deduplicates, closes after 30m, and re-opens Tor, Capture-Hidden, and Protected-Video episodes (#7, #9, #10, #13)", async () => {
    const tRelay = Math.floor(new Date(detectionTorRelay.timestamp).getTime() / 1000);
    const clock = new FakeClock(tRelay);
    const mail = new FakeMailSender();
    const worker = createWorker({
      clock,
      mailSender: mail,
      onionooFetcher: async () => JSON.stringify({ relays: [{ or_addresses: ["198.51.100.10:443"] }] }),
    });

    await worker.scheduled({} as ScheduledController, makeWorkerEnv());

    const res1 = await signedPost(worker, "/v1/detection", detectionTorRelay, tRelay);
    expect(res1.status).toBe(200);
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].text).toContain("custom-browser");
    expect(mail.sent[0].text).toContain("Tor relay");

    clock.advanceSeconds(300);
    await signedPost(worker, "/v1/detection", detectionTorRelay, tRelay + 300);
    expect(mail.sent).toHaveLength(1);

    clock.advanceSeconds(1801);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());

    const tAgain = new Date((tRelay + 2101) * 1000).toISOString();
    await signedPost(worker, "/v1/detection", { ...detectionTorRelay, timestamp: tAgain }, tRelay + 2101);
    expect(mail.sent).toHaveLength(2);

    await signedPost(worker, "/v1/detection", detectionTorProcess, tRelay + 2101);
    expect(mail.sent).toHaveLength(3);
    expect(mail.sent[2].text).toContain("tor");

    await signedPost(worker, "/v1/detection", detectionCaptureHidden, tRelay + 2101);
    expect(mail.sent).toHaveLength(4);
    expect(mail.sent[3].text).toContain("MysteryBrowser hid its window from screen capture at 6:14 PM EST");

    await signedPost(worker, "/v1/detection", detectionRelayStale, tRelay + 2101);
    expect(mail.sent).toHaveLength(5);
    expect(mail.sent[4].text).toContain("24 hours stale");

    await signedPost(worker, "/v1/detection", detectionProtectedVideo, tRelay + 2101);
    expect(mail.sent).toHaveLength(6);
    expect(mail.sent[5].text).toContain("Safari played protected video that screen capture couldn't see at 6:20 PM EST");
  });

  it("alerts once on Monitor degradation (including EverAccountable TCC) and once on recovery (#7, #8)", async () => {
    const t0 = Math.floor(new Date(heartbeatContract.timestamp).getTime() / 1000);
    const clock = new FakeClock(t0);
    const mail = new FakeMailSender();
    const worker = createWorker({ clock, mailSender: mail });

    await signedPost(worker, "/v1/heartbeat", heartbeatContract, t0);
    expect(mail.sent).toHaveLength(0);

    clock.advanceSeconds(60);
    const degraded = {
      ...heartbeatContract,
      monitors: {
        ...heartbeatContract.monitors,
        everAccountableRunning: false,
        everAccountableScreenRecordingGranted: false,
        nightlochScreenRecordingGranted: false,
      },
    };
    // The EverAccountable process gets one check-in to come back. The permissions don't.
    await signedPost(worker, "/v1/heartbeat", degraded, t0 + 60);
    expect(mail.sent).toHaveLength(2);

    clock.advanceSeconds(60);
    await signedPost(worker, "/v1/heartbeat", degraded, t0 + 120);
    expect(mail.sent).toHaveLength(3);
    expect(mail.sent[2].text).toContain("EverAccountable process stopped");

    clock.advanceSeconds(60);
    await signedPost(worker, "/v1/heartbeat", heartbeatContract, t0 + 180);
    expect(mail.sent).toHaveLength(6);
    expect(mail.sent[3].text).toContain("recovered");
  });

  describe("EverAccountable stopping briefly on a Mac", () => {
    const t0 = Math.floor(new Date(heartbeatContract.timestamp).getTime() / 1000);
    const minuteJob = {} as ScheduledController;

    async function setup(transport?: MailSender) {
      const clock = new FakeClock(t0);
      const mail = new FakeMailSender();
      const worker = createWorker({ clock, mailSender: transport ?? mail, onionooFetcher: async () => '{"relays":[]}' });
      let at = t0;
      const wait = (seconds: number) => { at += seconds; clock.advanceSeconds(seconds); };
      const beat = async (monitors: Record<string, boolean | undefined> = {}) => {
        const payload = { ...heartbeatContract, activeDetections: [], monitors: { ...heartbeatContract.monitors, ...monitors } };
        expect((await signedPost(worker, "/v1/heartbeat", payload, at)).status).toBe(200);
      };
      const notice = async () => expect((await signedPost(worker, "/v1/notice", noticeSleepContract, at)).status).toBe(200);
      const minute = () => worker.scheduled(minuteJob, makeWorkerEnv());
      const episodes = async () => (await env.DB.prepare(
        "SELECT ended_at - started_at AS secs, delivery, monitor_alert_due_at AS due FROM episodes WHERE signal = 'monitor_down' ORDER BY id"
      ).all()).results;
      await beat();
      await minute();
      const texts = () => mail.sent.map((m) => m.text);
      return { beat, episodes, minute, notice, texts, wait };
    }
    const off = { everAccountableRunning: false };

    it("records it without an email when it's back by the next check-in", async () => {
      const { beat, episodes, minute, texts, wait } = await setup();
      wait(60);
      await beat(off);
      await minute();
      wait(69);
      await beat();
      wait(600);
      await minute();
      expect(texts()).toEqual([]);
      expect(await episodes()).toEqual([{ secs: 69, delivery: "dashboard", due: null }]);
    });

    it("emails the time it stopped if it's still off at the next check-in, then the recovery", async () => {
      const { beat, episodes, minute, texts, wait } = await setup();
      wait(60);
      await beat(off);
      expect(texts()).toEqual([]);
      wait(60);
      await beat(off);
      await minute();
      const stoppedAt = new Date((t0 + 60) * 1000).toISOString();
      expect(texts()).toEqual([expect.stringMatching(new RegExp(`EverAccountable process stopped or became unhealthy on .* at ${stoppedAt}`))]);
      wait(60);
      await beat(off);
      await minute();
      expect(texts()).toHaveLength(1);
      wait(60);
      await beat();
      expect(texts()).toEqual([expect.anything(), expect.stringContaining("EverAccountable process recovered")]);
      expect(await episodes()).toEqual([{ secs: 180, delivery: "email", due: null }]);
    });

    it("emails if the Mac then goes silent, even after saying it's going to sleep", async () => {
      const { beat, minute, notice, texts, wait } = await setup();
      wait(60);
      await beat(off);
      wait(60);
      await notice();
      await minute();
      expect(texts()).toEqual([]);
      wait(60);
      await minute();
      expect(texts()).toEqual([expect.stringContaining("EverAccountable process stopped")]);
      wait(60);
      await minute();
      expect(texts()).toHaveLength(1);
    });

    it("emails a second stop within 24 hours at once, but not one after a quiet day", async () => {
      const { beat, texts, wait } = await setup();
      for (const seconds of [60, 86_401]) {
        wait(seconds);
        await beat(off);
        wait(60);
        await beat();
      }
      expect(texts()).toEqual([]);
      wait(86_400);
      await beat(off);
      expect(texts()).toEqual([expect.stringContaining("EverAccountable process stopped")]);
      wait(60);
      await beat();
      expect(texts()).toEqual([expect.anything(), expect.stringContaining("EverAccountable process recovered")]);
    });

    it("doesn't wait when the reading goes missing, or for SIP and the Screen Recording permission", async () => {
      const { beat, texts, wait } = await setup();
      wait(60);
      await beat({ everAccountableRunning: undefined, everAccountableScreenRecordingGranted: false, sipEnabled: false });
      expect(texts()).toEqual([
        expect.stringContaining("EverAccountable process stopped"),
        expect.stringContaining("EverAccountable Screen Recording permission stopped"),
        expect.stringContaining("System Integrity Protection (SIP) stopped"),
      ]);
    });

    it("tries again when a held Alert can't be sent", async () => {
      let refuse = true;
      const sent: string[] = [];
      const { beat, minute, wait } = await setup({
        send: async (message: EmailMessage) => {
          if (refuse) throw new Error("mail provider is down");
          sent.push(message.text);
        },
      } as MailSender);
      wait(60);
      await beat(off);
      wait(60);
      await beat(off);
      refuse = false;
      wait(60);
      await minute();
      await minute();
      expect(sent).toEqual([expect.stringContaining("EverAccountable process stopped")]);
    });

    it("tells Partners once that brief stops are no longer emailed", async () => {
      const { minute, texts } = await setup();
      const { snapshot_json } = (await env.DB.prepare("SELECT snapshot_json FROM account_config_baseline").first<{ snapshot_json: string }>())!;
      const { briefStop: _, ...before } = JSON.parse(snapshot_json);
      await env.DB.prepare("UPDATE account_config_baseline SET config_hash = 'old', snapshot_json = ?").bind(JSON.stringify(before)).run();
      await minute();
      await minute();
      expect(texts()).toEqual([
        "Nightloch server configuration changed:\n\n" +
        "EverAccountable stopping on a Mac is no longer always emailed. If it's running again by the Mac's next check-in, " +
        "about a minute later, the stop is only shown on the Dashboard and counted in the weekly Report. " +
        "It's emailed if EverAccountable is still off at that check-in, if there's no check-in within 2 minutes, " +
        "or if it had already stopped in the past 24 hours.",
      ]);
    });
  });

  describe("a Mac where EverAccountable hasn't been seen", () => {
    const t0 = Math.floor(new Date(heartbeatContract.timestamp).getTime() / 1000);
    const absent = { everAccountableRunning: false, everAccountableScreenRecordingGranted: false };

    function setup() {
      const clock = new FakeClock(t0);
      const mail = new FakeMailSender();
      const worker = createWorker({ clock, mailSender: mail, onionooFetcher: async () => '{"relays":[]}' });
      let at = t0;
      const beat = async (monitors: Record<string, boolean | null>) => {
        at += 60;
        clock.advanceSeconds(60);
        const payload = { ...heartbeatContract, activeDetections: [], monitors: { ...heartbeatContract.monitors, ...monitors } };
        expect((await signedPost(worker, "/v1/heartbeat", payload, at)).status).toBe(200);
        await worker.scheduled({} as ScheduledController, makeWorkerEnv());
      };
      const quietYear = async () => {
        const seconds = 366 * 86_400 - (at % 3600);
        at += seconds;
        clock.advanceSeconds(seconds);
        await worker.scheduled({} as ScheduledController, makeWorkerEnv());
      };
      return { beat, quietYear, texts: () => mail.sent.map((m) => m.text) };
    }

    it("sends nothing about it, whether or not Full Disk Access lets the permission be read", async () => {
      const { beat, texts } = setup();
      await beat({ ...absent, everAccountableScreenRecordingGranted: null });
      await beat({ ...absent, everAccountableScreenRecordingGranted: null });
      await beat(absent);
      await beat(absent);
      expect(texts()).toEqual([]);
      expect((await env.DB.prepare("SELECT 1 FROM episodes WHERE signal = 'monitor_down'").all()).results).toEqual([]);
    });

    it("still emails when SIP is off at the first check-in", async () => {
      const { beat, texts } = setup();
      await beat({ ...absent, sipEnabled: false });
      expect(texts()).toEqual([expect.stringContaining("System Integrity Protection (SIP) stopped")]);
    });

    it("emails a stop once EverAccountable has run there", async () => {
      const { beat, texts } = setup();
      await beat(absent);
      await beat({});
      expect(texts()).toEqual([]);
      await beat({ everAccountableRunning: false });
      await beat({ everAccountableRunning: false });
      expect(texts()).toEqual([expect.stringContaining("EverAccountable process stopped")]);
    });

    it("remembers EverAccountable after a year without a change", async () => {
      const { beat, quietYear, texts } = setup();
      await beat({});
      await quietYear();
      await beat(absent);
      await beat(absent);
      expect(texts()).toEqual(expect.arrayContaining([
        expect.stringContaining("EverAccountable process stopped"),
        expect.stringContaining("EverAccountable Screen Recording permission stopped"),
      ]));
    });

    it.each([
      ["has its permission but isn't running", { everAccountableRunning: false }, "EverAccountable process stopped"],
      ["runs without its permission", { everAccountableScreenRecordingGranted: false }, "EverAccountable Screen Recording permission stopped"],
    ])("emails at the first check-in when EverAccountable %s", async (_, monitors, text) => {
      const { beat, texts } = setup();
      await beat(monitors);
      expect(texts()).toEqual([expect.stringContaining(text)]);
    });

    it("emails when Full Disk Access later shows EverAccountable had its permission", async () => {
      const { beat, texts } = setup();
      await beat({ ...absent, everAccountableScreenRecordingGranted: null });
      expect(texts()).toEqual([]);
      await beat({ everAccountableRunning: false });
      expect(texts()).toEqual([expect.stringContaining("EverAccountable process stopped")]);
    });
  });

  it("treats a check that stops reporting as failing, but not one that never reported (#8)", async () => {
    const t0 = Math.floor(new Date(heartbeatContract.timestamp).getTime() / 1000);
    const clock = new FakeClock(t0);
    const mail = new FakeMailSender();
    const worker = createWorker({ clock, mailSender: mail });
    const beat = (granted: boolean | null, at: number) =>
      signedPost(
        worker,
        "/v1/heartbeat",
        { ...heartbeatContract, monitors: { ...heartbeatContract.monitors, everAccountableScreenRecordingGranted: granted } },
        at
      );

    // Never checked (no Full Disk Access yet): nothing to report.
    await beat(null, t0);
    await beat(null, t0 + 60);
    expect(mail.sent).toHaveLength(0);

    // Checked once, then unreadable: Nightloch's Full Disk Access was taken away.
    await beat(true, t0 + 120);
    await beat(null, t0 + 180);
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].text).toContain("EverAccountable Screen Recording permission");
    await beat(null, t0 + 240);
    expect(mail.sent).toHaveLength(1);

    await beat(true, t0 + 300);
    expect(mail.sent).toHaveLength(2);
    expect(mail.sent[1].text).toContain("recovered");
  });

  it("alerts current recipients about config changes and never exposes secret values (#6)", async () => {
    const t0 = 1_765_400_000;
    const clock = new FakeClock(t0);
    const mail = new FakeMailSender();
    const worker = createWorker({
      clock,
      mailSender: mail,
      onionooFetcher: async () => JSON.stringify({ relays: [{ or_addresses: ["198.51.100.10:443"] }] }),
    });

    // Baseline run -> silent
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    expect(mail.sent).toHaveLength(0);

    // The new Partner sees what changed. The former address no longer receives this Account's Alerts.
    await env.DB
      .prepare("UPDATE partners SET email = ? WHERE email = ?")
      .bind("new-partner@example.com", "partner@example.com")
      .run();
    clock.advanceSeconds(60);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].to).toEqual(["new-partner@example.com"]);
    expect(mail.sent[0].text).toContain("partner@example.com");
    expect(mail.sent[0].text).toContain("new-partner@example.com");

    // The existing Mac key is no longer part of the server configuration snapshot.
    const rotatedSecret = "super-secret-rotated-value-12345";
    clock.advanceSeconds(60);
    await worker.scheduled(
      {} as ScheduledController,
      makeWorkerEnv({ HMAC_SECRET: rotatedSecret })
    );
    expect(mail.sent).toHaveLength(1);

    clock.advanceSeconds(60);
    await worker.scheduled(
      {} as ScheduledController,
      makeWorkerEnv({ HMAC_SECRET: rotatedSecret, RESEND_API_KEY: rotatedSecret })
    );
    expect(mail.sent).toHaveLength(2);
    expect(mail.sent[1].text).toContain("RESEND_API_KEY");
    expect(mail.sent[1].text).not.toContain("HMAC_SECRET");
    expect(mail.sent[1].text).not.toContain(rotatedSecret);
  });

  it("does not send an Account config Alert to a Partner remaining only on another Account", async () => {
    const clock = new FakeClock(Date.parse("2026-12-15T18:05:00Z") / 1000);
    const mail = new FakeMailSender();
    const worker = createWorker({ clock, mailSender: mail, onionooFetcher: async () => '{"relays":[]}' });
    await env.DB.batch([
      env.DB.prepare("INSERT INTO accounts (id, monitored_user_email, created_at) VALUES (2, 'other-user@example.com', 0)"),
      env.DB.prepare("INSERT INTO partners (account_id, name, email) VALUES (2, 'Shared Partner', 'partner@example.com')"),
    ]);
    const run = () => worker.scheduled({} as ScheduledController, makeWorkerEnv());
    await run();
    await env.DB.prepare("UPDATE partners SET email = 'new-first-partner@example.com' WHERE account_id = 1 AND email = 'partner@example.com'").run();
    clock.advanceSeconds(60);
    await run();
    expect(mail.sent.map(({ to, cc }) => [to, cc])).toEqual([
      [["new-first-partner@example.com"], [env.MONITORED_USER_EMAIL]],
    ]);
  });

  it("sends uninstalling alert and suppresses Heartbeat Gap alerts until reinstall (#12)", async () => {
    const t0 = Math.floor(new Date(uninstallingContract.timestamp).getTime() / 1000);
    const clock = new FakeClock(t0);
    const mail = new FakeMailSender();
    const worker = createWorker({
      clock,
      mailSender: mail,
      onionooFetcher: async () => JSON.stringify({ relays: [{ or_addresses: ["198.51.100.10:443"] }] }),
    });

    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    await signedPost(worker, "/v1/heartbeat", { ...heartbeatContract, timestamp: uninstallingContract.timestamp }, t0);

    const res = await signedPost(worker, "/v1/uninstalling", uninstallingContract, t0);
    expect(res.status).toBe(200);
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].text).toContain("Nightloch was uninstalled from MacBook-Pro");

    // 20 minutes later -> NO Heartbeat Gap alert after acknowledged uninstall
    clock.advanceSeconds(1200);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    expect(mail.sent).toHaveLength(1);

    // Reinstall heartbeat re-arms gap detection
    const tReinstall = t0 + 1260;
    await signedPost(
      worker,
      "/v1/heartbeat",
      { ...heartbeatContract, timestamp: new Date(tReinstall * 1000).toISOString() },
      tReinstall
    );
    clock.advanceSeconds(660);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    expect(mail.sent).toHaveLength(2);
    expect(mail.sent[1].text).toContain("has not received a Heartbeat");
  });

  it("sends Weekly Report once at Sunday 8pm ET across DST, clips week-boundary episodes, and retains rollups after 14d (#11)", async () => {
    // Winter EST: 2026-12-14 01:00:00Z == Sunday 2026-12-13 20:00 EST (-05:00)
    const winterReportEpoch = Math.floor(new Date("2026-12-14T01:00:00Z").getTime() / 1000);
    const clock = new FakeClock(winterReportEpoch - 3600);
    const mail = new FakeMailSender();
    const worker = createWorker({
      clock,
      mailSender: mail,
      onionooFetcher: async () => JSON.stringify({ relays: [{ or_addresses: ["198.51.100.10:443"] }] }),
    });

    // Seed old raw heartbeat > 14 days ago (should roll up & prune) + recent heartbeat within 600s of clock
    const oldTs = winterReportEpoch - 15 * 86_400;
    const recentTs = winterReportEpoch - 3600;
    await env.DB
      .prepare(
        `INSERT INTO heartbeats (mac_name, serial, uptime_seconds, received_at, monitors_json, relay_list_version, active_detections_json)
         VALUES ('MacBook-Pro', 'C02', 100, ?, '{}', 'v1', '[]'),
                ('MacBook-Pro', 'C02', 200, ?, '{}', 'v1', '[]')`
      )
      .bind(oldTs, recentTs)
      .run();

    // Seed an episode that started 1 hour BEFORE the week boundary and ended 30m INTO the week
    const weekStart = winterReportEpoch - 7 * 86_400;
    await env.DB
      .prepare(
        `INSERT INTO episodes (mac_name, signal, subject, detail, started_at, last_seen_at, ended_at)
         VALUES ('MacBook-Pro', 'tor_process', 'tor', 'running', ?, ?, ?)`
      )
      .bind(weekStart - 3600, weekStart + 1800, weekStart + 1800)
      .run();

    // At 19:00 EST -> NOT 20:00 yet, no Report (but rollups + 14-day pruning run!)
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    expect(mail.sent).toHaveLength(0);

    const remainingOld = await env.DB
      .prepare("SELECT COUNT(*) AS cnt FROM heartbeats WHERE received_at < ?")
      .bind(winterReportEpoch - 14 * 86_400)
      .first<{ cnt: number }>();
    expect(remainingOld?.cnt).toBe(0);

    const rollups = await env.DB
      .prepare("SELECT COUNT(*) AS cnt FROM mac_coverage_rollups")
      .first<{ cnt: number }>();
    expect(rollups?.cnt).toBeGreaterThanOrEqual(2);

    // Keep heartbeat fresh before 20:00 EST tick so only the Weekly Report fires
    await env.DB
      .prepare("UPDATE heartbeats SET received_at = ?")
      .bind(winterReportEpoch - 60)
      .run();

    // At 20:00 EST (Sunday) -> sends Weekly Report with clipped 30m in-week episode, Coverage, Blind Spots
    clock.setEpochSeconds(winterReportEpoch);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].subject).toContain("2026-12-13");
    expect(mail.sent[0].text).toContain("30m in-week");
    expect(mail.sent[0].text).toContain("Coverage:");
    expect(mail.sent[0].text).not.toContain("App Changes:");
    expect(mail.sent[0].text.split("Blind Spots (a clean report is never proof against these):\n")[1]).toBe([
      "  - bridged Tor (obfs4, webtunnel, Snowflake)",
      "  - other devices (phone, hotspot, another computer)",
      "  - VPN, proxy, and DNS-over-HTTPS (DoH)",
      "  - TechLockdown tampering",
      "  - a deliberately forged agent",
      "  - windows hidden without the capture-exclusion flag",
    ].join("\n"));

    // 1 minute later -> does not duplicate
    clock.advanceSeconds(60);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    expect(mail.sent).toHaveLength(1);

    // Summer EDT: 2026-07-13 00:00:00Z == Sunday 2026-07-12 20:00 EDT (-04:00)
    const summerReportEpoch = Math.floor(new Date("2026-07-13T00:00:00Z").getTime() / 1000);
    await env.DB
      .prepare("UPDATE heartbeats SET received_at = ?")
      .bind(summerReportEpoch - 60)
      .run();
    clock.setEpochSeconds(summerReportEpoch);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    expect(mail.sent).toHaveLength(2);
    expect(mail.sent[1].subject).toContain("2026-07-12");
    expect(mail.sent[1].text).toContain("quiet week");
  });

  it("delivers both weekly Reports within the D1 Free invocation budget", async () => {
    const sunday = Date.parse("2026-12-14T01:00:00Z") / 1000;
    const mail = new FakeMailSender();
    const worker = createWorker({ clock: new FakeClock(sunday), mailSender: mail, onionooFetcher: async () => '{"relays":[]}' });
    const phoneKey = "synthetic-phone-key";
    await env.DB.batch([
      env.DB.prepare("INSERT INTO accounts (id, monitored_user_email, created_at) VALUES (2, 'other-user@example.com', 0)"),
      env.DB.prepare("INSERT INTO partners (account_id, name, email) VALUES (2, 'Other Partner', 'other-partner@example.com')"),
      env.DB.prepare("INSERT INTO macs (id, account_id, signing_key, name) VALUES ('other-mac', 2, 'synthetic-other-key', 'Mac 2')"),
      env.DB.prepare("INSERT INTO macs (id, account_id, signing_key, kind, name) VALUES ('pocket', 2, ?, 'phone', 'Pocket')")
        .bind(phoneKey),
    ]);
    const changedAt = new Date((sunday - 60) * 1000).toISOString();
    const phoneHeartbeat = {
      ...phoneHeartbeatContract, timestamp: new Date(sunday * 1000).toISOString(),
      monitors: {
        ...phoneHeartbeatContract.monitors,
        everAccountableInstalled: { healthy: true, changedAt },
        everAccountableAccessibilityEnabled: { healthy: true, changedAt },
      },
    };
    expect((await signedPost(worker, "/v1/heartbeat", phoneHeartbeat, sunday, phoneKey, makeWorkerEnv(), "pocket")).status).toBe(200);
    expect((await signedPost(worker, "/v1/app-change", { ...appChangeContract, seenAt: changedAt },
      sunday, phoneKey, makeWorkerEnv(), "pocket")).status).toBe(200);
    for (const [macId, accountId] of [["legacy", 1], ["other-mac", 2]] as const) {
      await env.DB.prepare(
        `WITH RECURSIVE hours(i) AS (VALUES (0) UNION ALL SELECT i + 1 FROM hours WHERE i < 23)
         INSERT INTO heartbeats (mac_id, account_id, mac_name, serial, uptime_seconds, received_at, monitors_json, active_detections_json)
         SELECT ?, ?, ?, ?, 3600, ? - i * 3600, '{}', '[]' FROM hours`
      ).bind(macId, accountId, `Mac ${accountId}`, `serial-${accountId}`, sunday - 30).run();
    }
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < 20)
       INSERT INTO mac_departures (id, mac_id, account_id, mac_label, ends_at, outcome, start_notified, notice_retry_at)
       SELECT 'queued-' || i, 'other-mac', 2, 'Mac 2', ?, 'cancelled', 1, ? FROM n`
    ).bind(sunday - 60, sunday).run();
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < 20)
       INSERT INTO mac_gap_state (mac_id, account_id, mac_name, alert_sent_at, gap_started_at, email_retry_at, departure_ended_at)
       SELECT 'departed-' || i, 2, 'Departed Mac ' || i, ?, ?, ?, ? FROM n`
    ).bind(sunday - 1200, sunday - 1800, sunday, sunday - 300).run();
    await env.DB.prepare(`INSERT INTO account_departures (id, account_id, ends_at, start_notified)
      VALUES ('first-account-departure', 1, ?, 1), ('second-account-departure', 2, ?, 1)`)
      .bind(sunday, sunday).run();
    const budget = meterD1(env.DB, 50);
    await expect(worker.scheduled({} as ScheduledController, makeWorkerEnv({ DB: budget.db }))).resolves.toBeUndefined();
    expect(mail.sent.filter((message) => message.subject === "Nightloch: Mac Departure")).toHaveLength(2);
    expect(mail.sent.filter((message) => message.subject === "Nightloch: Account Departure")).toHaveLength(2);
    expect(mail.sent.filter((message) => message.text.includes("before the Mac completed its Departure"))).toHaveLength(1);
    expect(budget.calls).toBeLessThanOrEqual(50);
    expect((await signedPost(worker, "/v1/heartbeat", heartbeatContract, sunday)).status).toBe(401);
    expect((await signedPost(worker, "/v1/heartbeat", heartbeatContract, sunday, "synthetic-other-key", makeWorkerEnv(), "other-mac")).status).toBe(401);
    const reports = mail.sent.filter((message) => message.subject.startsWith("Weekly Accountability Report"));
    expect(reports.map(({ to, cc }) => [to, cc])).toEqual([
      [["partner@example.com"], [env.MONITORED_USER_EMAIL]],
      [["other-partner@example.com"], ["other-user@example.com"]],
    ]);
    expect(reports[0].text).not.toContain("App Changes:");
    expect(reports[1].text).toMatch(/  - Mac 2: Awake & reporting 0\.4h/);
    expect(reports[1].text).toMatch(/  - Phone Pocket: Awake & reporting 0\.1h/);
    expect(reports[1].text).toContain("[Phone Pocket] EverAccountable installation: healthy");
    expect(reports[1].text).toContain("[Phone Pocket] EverAccountable accessibility service: healthy");
    expect(reports[1].text).not.toContain("Nightloch battery exemption:");
    expect(reports[1].text).toContain("1 other App Change (details at https://app.nightloch.com/accounts/2/dashboard)");
  });

  it("keeps a wake-explained gap from becoming an unexplained Episode during Departure completion", async () => {
    const deadline = Date.parse("2026-12-16T01:11:00Z") / 1000;
    const lastHeartbeat = deadline - 20 * 60;
    const clock = new FakeClock(lastHeartbeat);
    const mail = new FakeMailSender();
    const worker = createWorker({
      clock,
      mailSender: mail,
      onionooFetcher: async () => '{"relays":[]}',
    });
    const workerEnv = makeWorkerEnv({ DASHBOARD_ONLY_SIGNALS: "heartbeat_gap" });
    const cron = {} as ScheduledController;
    const iso = (sec: number) => new Date(sec * 1000).toISOString();

    const heartbeat = { ...heartbeatContract, timestamp: iso(lastHeartbeat) };
    expect((await signedPost(worker, "/v1/heartbeat", heartbeat, lastHeartbeat)).status).toBe(200);
    await env.DB.prepare(
      "INSERT INTO mac_departures (id, mac_id, account_id, mac_label, ends_at, start_notified) " +
      "VALUES ('departing', 'legacy', 1, 'MacBook-Pro', ?, 1)"
    ).bind(deadline).run();
    clock.setEpochSeconds(deadline - 60);
    await worker.scheduled(cron, workerEnv);

    let pauseWake!: () => void;
    const beforePowerNotice = new Promise<void>((resolve) => { pauseWake = resolve; });
    let releaseWake!: () => void;
    const resumeWake = new Promise<void>((resolve) => { releaseWake = resolve; });
    const powerNotices = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
    const wakeDb = new Proxy(env.DB, {
      get(target, property) {
        if (property === "prepare") {
          return (sql: string) => {
            const statement = target.prepare(sql);
            if (!sql.includes("INSERT INTO mac_power_notices")) return statement;
            return {
              bind(...values: unknown[]) {
                const bound = statement.bind(...values);
                const paused = {
                  async run() {
                    pauseWake();
                    await resumeWake;
                    return bound.run();
                  },
                } as D1PreparedStatement;
                powerNotices.set(paused, bound);
                return paused;
              },
            };
          };
        }
        if (property === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            const result = await target.batch(statements.map((statement) => powerNotices.get(statement) ?? statement));
            if (statements.some((statement) => powerNotices.has(statement))) {
              pauseWake();
              await resumeWake;
            }
            return result;
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    clock.setEpochSeconds(deadline - 1);
    const wake = signedPost(worker, "/v1/wake", {
      ...wakeContract,
      timestamp: iso(deadline - 1),
      powerEvents: [
        { kind: "sleep", timestamp: iso(lastHeartbeat) },
        { kind: "wake", timestamp: iso(deadline - 1) },
      ],
    }, deadline - 1, env.HMAC_SECRET, { ...workerEnv, DB: wakeDb });
    try {
      await Promise.race([beforePowerNotice, wake]);
      clock.setEpochSeconds(deadline);
      await worker.scheduled(cron, workerEnv);
    } finally {
      releaseWake();
    }

    const response = await wake;
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ covered: true });
    const origin = "https://app.nightloch.com";
    await worker.fetch(new Request(`${origin}/login`, {
      method: "POST", body: new URLSearchParams({ email: "partner@example.com" }),
    }), workerEnv);
    const token = mail.sent.at(-1)!.text.match(/\/auth\?token=([a-f0-9]{64})/)![1];
    const session = await worker.fetch(new Request(`${origin}/auth`, {
      method: "POST", body: new URLSearchParams({ token }),
    }), workerEnv);
    expect(session.status).toBe(303);
    const page = await worker.fetch(new Request(`${origin}/dashboard`, {
      headers: { Cookie: session.headers.get("Set-Cookie")!.split(";")[0] },
    }), workerEnv);
    expect(page.status).toBe(200);
    expect(await page.text()).not.toContain(">No Heartbeats</td>");
  });

  it("sends one weekly Report while scheduled calls overlap", async () => {
    const clock = new FakeClock(Date.parse("2026-12-14T01:05:00Z") / 1000);
    const config = makeWorkerEnv();
    const sent: EmailMessage[] = [];
    let started!: () => void;
    const sendStarted = new Promise<void>((resolve) => { started = resolve; });
    let release!: () => void;
    const releaseSend = new Promise<void>((resolve) => { release = resolve; });
    const worker = createWorker({
      clock,
      onionooFetcher: async () => '{"relays":[{"or_addresses":["198.51.100.1:9001"]}]}',
      mailSender: {
        async send(message) {
          sent.push(message);
          if (sent.length === 1) {
            started();
            await releaseSend;
          }
        },
      },
    });
    const first = worker.scheduled({} as ScheduledController, config);
    await sendStarted;
    try {
      await worker.scheduled({} as ScheduledController, config);
    } finally {
      release();
      await first;
    }
    expect(sent.map((message) => message.subject)).toEqual(["Weekly Accountability Report (2026-12-13)"]);
  });
});
