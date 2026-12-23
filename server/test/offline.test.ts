import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import detectionTorProcess from "../../contracts/detection-tor-process.json";
import heartbeatContract from "../../contracts/heartbeat.json";
import offlineContract from "../../contracts/offline.json";
import wakeContract from "../../contracts/wake.json";
import { signPayload } from "../src/hmac";
import { EmailMessage, Env } from "../src/types";
import { createWorker } from "../src/worker";

const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const iso = (t: number) => new Date(t * 1000).toISOString();
const mac = heartbeatContract.macName;
const MIN = 60;
const DETAIL = "The Mac was offline and Nightloch kept running";

const workerEnv: Env = {
  DB: env.DB,
  HMAC_SECRET: env.HMAC_SECRET,
  RESEND_API_KEY: env.RESEND_API_KEY,
  MONITORED_USER_EMAIL: env.MONITORED_USER_EMAIL,
  FROM_EMAIL: env.FROM_EMAIL,
  DASHBOARD_ONLY_SIGNALS: "capture_hidden_window,heartbeat_gap",
};

describe("Losing the network", () => {
  // The shared contract: offline from 22:01 to 22:12.
  const t0 = at("2026-12-10T22:00:00Z");

  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await env.DB.exec(
      "DELETE FROM partners; DELETE FROM heartbeats; DELETE FROM episodes; DELETE FROM account_config_baseline; DELETE FROM mac_monitor_states; DELETE FROM mac_gap_state; DELETE FROM mac_power_notices; DELETE FROM mac_coverage_rollups; DELETE FROM mac_uninstall_state; DELETE FROM account_report_state; DELETE FROM mac_offline_periods;"
    );
    await env.DB.prepare("INSERT INTO partners (name, email, is_primary, active) VALUES ('P', 'partner@example.com', 1, 1)").run();
  });

  const setup = () => {
    const sent: EmailMessage[] = [];
    let now = t0;
    const worker = createWorker({
      clock: { now: () => new Date(now * 1000) },
      mailSender: { send: async (m) => void sent.push(m) },
      onionooFetcher: async () => JSON.stringify({ relays: [] }),
    });
    const post = async (path: string, payload: object, t: number) => {
      now = t;
      const body = JSON.stringify(payload);
      const res = await worker.fetch(
        new Request(`https://app.nightloch.com${path}`, {
          method: "POST",
          headers: {
            "X-Nightloch-Timestamp": String(t),
            "X-Nightloch-Signature": await signPayload(env.HMAC_SECRET, t, body),
          },
          body,
        }),
        workerEnv
      );
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    const cron = (t: number) => {
      now = t;
      return worker.scheduled({} as ScheduledController, workerEnv);
    };
    const beat = (t: number) =>
      post("/v1/heartbeat", { ...heartbeatContract, activeDetections: [], timestamp: iso(t) }, t);
    const offline = (periods: [number, number][], t: number, agentStartedAt = t0 - 3600) =>
      post(
        "/v1/offline",
        {
          ...offlineContract,
          agentStartedAt: iso(agentStartedAt),
          periods: periods.map(([s, e]) => ({ startedAt: iso(s), endedAt: iso(e) })),
          timestamp: iso(t),
        },
        t
      );
    const view = async () => {
      const form = (path: string, fields: Record<string, string>) =>
        worker.fetch(
          new Request(`https://app.nightloch.com${path}`, { method: "POST", body: new URLSearchParams(fields), redirect: "manual" }),
          workerEnv
        );
      await form("/login", { email: "partner@example.com" });
      const token = sent[sent.length - 1].text.match(/token=([0-9a-f]{64})/)![1];
      const cookie = ((await form("/auth", { token })).headers.get("Set-Cookie") ?? "").split(";")[0];
      const page = await worker.fetch(new Request("https://app.nightloch.com/dashboard", { headers: { Cookie: cookie } }), workerEnv);
      return { html: await page.text(), cookie, form: (id: number) =>
        worker.fetch(
          new Request("https://app.nightloch.com/dashboard/talked", {
            method: "POST", headers: { Cookie: cookie }, body: new URLSearchParams({ id: String(id) }), redirect: "manual",
          }),
          workerEnv
        ) };
    };
    return { sent, post, cron, beat, offline, view };
  };

  const episodes = async () =>
    (
      await env.DB.prepare("SELECT signal, detail, explained, started_at - ? AS start, ended_at - started_at AS secs FROM episodes ORDER BY id")
        .bind(t0)
        .all()
    ).results;
  const coverage = () =>
    env.DB.prepare(
      "SELECT SUM(explained_sleep_minutes) AS sleep, SUM(unexplained_gap_minutes) AS gap, SUM(offline_minutes) AS offline FROM mac_coverage_rollups"
    ).first();

  it("explains a gap of sleep and offline time from a report sent during the outage and again after it", async () => {
    const { beat, offline, post, view } = setup();
    const wake = t0 + 60 * MIN;
    await beat(t0);
    const before: [number, number] = [t0 + MIN, t0 + 15 * MIN];
    await offline([before, [wake, wake + 5 * MIN]], wake + 5 * MIN);
    await offline([[wake, wake + 20 * MIN]], wake + 20 * MIN);
    await post("/v1/wake", {
      ...wakeContract, timestamp: iso(wake + 20 * MIN + 5), powerEvents: [
        { kind: "sleep", timestamp: iso(t0 + 15 * MIN) }, { kind: "wake", timestamp: iso(wake) },
      ],
    }, wake + 20 * MIN + 5);
    const { html } = await view();
    expect(html).toContain("The Mac was asleep or offline, and Nightloch kept running");
    expect(html).not.toContain("Not covered by the Mac&#39;s power log");
  });

  it("lists a gap the Mac was offline for under Other detections, with the reason", async () => {
    const { sent, post, cron, beat, view } = setup();
    await beat(t0);
    await cron(t0 + 11 * MIN);
    expect((await post("/v1/offline", offlineContract, t0 + 12 * MIN + 5)).status).toBe(200);
    await beat(t0 + 12 * MIN + 5);

    expect(await episodes()).toEqual([{ signal: "heartbeat_gap", detail: DETAIL, explained: 1, start: 0, secs: 725 }]);
    expect(await coverage()).toEqual({ sleep: 0, gap: 0, offline: 12 });
    expect(sent).toHaveLength(0);

    const { html, form } = await view();
    const [conversation, other] = html.split("<h2>Other detections</h2>");
    expect(conversation).toContain("Nothing recorded.");
    expect(other).toContain("Mac was offline");
    expect(other).toContain(DETAIL);
    expect(html).toContain("Offline 0.2h");
    expect(html).toContain("Unexplained 0.0h");

    // It doesn't need a conversation, so it can't be marked as talked about.
    const { id } = (await env.DB.prepare("SELECT id FROM episodes").first<{ id: number }>())!;
    await form(id);
    expect(await env.DB.prepare("SELECT talked_at FROM episodes").first()).toEqual({ talked_at: null });
  });

  const gapOf = async (minutes: number, report: (s: ReturnType<typeof setup>, end: number) => Promise<unknown>) => {
    const s = setup();
    const end = t0 + minutes * MIN;
    await s.beat(t0);
    await s.cron(t0 + 11 * MIN);
    await report(s, end);
    await s.beat(end);
    return s;
  };

  it.each([
    ["there is no offline report", async () => undefined],
    [
      "the report covers only part of it",
      (s: ReturnType<typeof setup>, end: number) => s.offline([[t0 + 60, t0 + 15 * MIN]], end),
    ],
    [
      "Nightloch started during it",
      (s: ReturnType<typeof setup>, end: number) => s.offline([[t0 + 60, end]], end, t0 + 5 * MIN),
    ],
    [
      "the offline time was before it",
      (s: ReturnType<typeof setup>, end: number) => s.offline([[t0 - 7200, t0 - 60]], end, t0 - 9000),
    ],
  ])("keeps a gap under Needs a conversation when %s", async (_name, report) => {
    const { view } = await gapOf(40, report);
    expect(await episodes()).toEqual([
      { signal: "heartbeat_gap", detail: "Heartbeats stopped without a sleep notice", explained: 0, start: 0, secs: 2400 },
    ]);
    expect(await coverage()).toEqual({ sleep: 0, gap: 40, offline: 0 });
    const { html } = await view();
    expect(html).not.toContain("<h2>Other detections</h2>");
    expect(html).toContain("may need a conversation");
  });

  it("counts overlapping and repeated reports of the same time once", async () => {
    await gapOf(40, async (s, end) => {
      const periods: [number, number][] = [[t0 + 60, t0 + 15 * MIN], [t0 + 2 * MIN, t0 + 15 * MIN]];
      await s.offline(periods, end);
      await s.offline(periods, end);
    });
    expect(await episodes()).toMatchObject([{ explained: 0 }]);
  });

  it("adds up sleep and offline time, without counting any minute twice", async () => {
    const { post, beat, offline } = setup();
    const end = t0 + 120 * MIN;
    await beat(t0);
    // Offline for 30 minutes, then asleep for 60 (still offline), then offline until the end.
    await offline([[t0, end]], end);
    const powerEvents = [
      { kind: "sleep", timestamp: iso(t0 + 30 * MIN) },
      { kind: "wake", timestamp: iso(t0 + 90 * MIN) },
    ];
    const wake = await post("/v1/wake", { ...wakeContract, powerEvents, timestamp: iso(end) }, end);
    expect(wake.json).toMatchObject({ covered: true });
    expect(await episodes()).toEqual([
      { signal: "heartbeat_gap", detail: "The Mac was asleep or offline, and Nightloch kept running", explained: 1, start: 0, secs: 7200 },
    ]);
    expect(await coverage()).toEqual({ sleep: 60, gap: 0, offline: 60 });
  });

  it("still records nothing for a closed-lid night, even if Wi-Fi was off", async () => {
    const { post, beat, offline } = setup();
    const end = t0 + 480 * MIN;
    await beat(t0);
    await offline([[t0 + 60, t0 + 120], [end - 60, end]], end);
    const powerEvents = [
      { kind: "sleep", timestamp: iso(t0 + 60) },
      { kind: "wake", timestamp: iso(end - 60) },
    ];
    await post("/v1/wake", { ...wakeContract, powerEvents, timestamp: iso(end) }, end);
    expect(await episodes()).toEqual([]);
    expect(await coverage()).toEqual({ sleep: 480, gap: 0, offline: 0 });
  });

  it("rejects malformed offline reports and ignores impossible periods", async () => {
    const { post, offline } = setup();
    expect((await post("/v1/offline", { ...offlineContract, periods: "all day" }, t0)).status).toBe(400);
    expect((await post("/v1/offline", { ...offlineContract, agentStartedAt: "whenever" }, t0)).status).toBe(400);
    await offline([[t0 - 60, t0 - 120], [t0 + 600, t0 + 900]], t0);
    expect((await env.DB.prepare("SELECT * FROM mac_offline_periods").all()).results).toEqual([]);
  });

  it("shows offline time in the weekly Report", async () => {
    const report = at("2026-12-14T01:00:00Z"); // Sun 8pm EST
    const { sent, beat, cron } = await gapOf(40, (s, end) => s.offline([[t0, end]], end));
    await beat(report - 30);
    await cron(report);
    const weekly = sent.find((m) => m.subject.startsWith("Weekly"));
    expect(weekly!.text).toContain("Offline 0.7h | Unexplained gaps 0.0h");
  });

  describe("shutting down or stopping", () => {
    const notice = (t: number) => ({ kind: "notice", noticeType: "shutdown", macName: mac, serial: "C02NIGHTLOCH1", timestamp: iso(t) });
    const started = (t: number, powerEvents: object[]) => ({ ...wakeContract, powerEvents, timestamp: iso(t) });
    const off = (from: number, to: number) => [
      { kind: "shutdown", timestamp: iso(from) },
      { kind: "boot", timestamp: iso(to) },
    ];
    const end = t0 + 120 * MIN;

    it.each([true, false])("explains a recorded shutdown (notice delivered: %s)", async (delivered) => {
      const { sent, post, cron, beat } = setup();
      await beat(t0);
      if (delivered) await post("/v1/notice", notice(t0 + 30), t0 + 30);
      await cron(t0 + 11 * MIN);
      await post("/v1/wake", started(end, off(t0 + 30, end - 30)), end);
      await beat(end + 5);
      expect(await episodes()).toEqual([]);
      expect(await coverage()).toEqual({ sleep: 120, gap: 0, offline: 0 });
      expect(sent).toHaveLength(0);
    });

    it("flags Nightloch being stopped, even though it sent a shutdown notice", async () => {
      const { post, cron, beat } = setup();
      await beat(t0);
      await post("/v1/notice", notice(t0 + 30), t0 + 30);
      await cron(t0 + 11 * MIN);
      await post("/v1/wake", started(end, []), end);
      await beat(end + 5);
      expect(await episodes()).toMatchObject([{ signal: "heartbeat_gap", explained: 0, secs: 7200 }]);
    });

    it("flags a shutdown that happened long after Nightloch stopped", async () => {
      const { post, beat } = setup();
      await beat(t0);
      await post("/v1/notice", notice(t0 + 30), t0 + 30);
      await post("/v1/wake", started(end, off(end - 10 * MIN, end - 30)), end);
      expect(await episodes()).toMatchObject([{ explained: 0, secs: 7200 }]);
    });

    it("flags a notice that no power log ever backs up, once", async () => {
      const { post, cron, beat } = setup();
      await beat(t0);
      await post("/v1/notice", notice(t0 + 30), t0 + 30);
      await cron(t0 + 11 * MIN);
      await beat(end);
      await beat(end + 60);
      expect(await episodes()).toMatchObject([
        { detail: "The Mac said it was going to sleep or shutting down, but its power log never confirmed it", explained: 0, secs: 7200 },
      ]);
      expect(await coverage()).toEqual({ sleep: 0, gap: 120, offline: 0 });
    });

    it("ignores a quick restart, such as an update", async () => {
      const { post, beat } = setup();
      await beat(t0);
      await post("/v1/notice", notice(t0 + 30), t0 + 30);
      await post("/v1/wake", started(t0 + 40, []), t0 + 40);
      await beat(t0 + 45);
      expect(await episodes()).toEqual([]);
    });

    it("explains starting up with no network, but not a later restart", async () => {
      for (const [agentStart, explained] of [[t0 + 60 * MIN + 20, 1], [t0 + 80 * MIN, 0]]) {
        await env.DB.exec("DELETE FROM episodes; DELETE FROM heartbeats; DELETE FROM mac_offline_periods; DELETE FROM mac_power_notices;");
        const { post, beat, offline } = setup();
        await beat(t0);
        await offline([[agentStart, end]], end, agentStart);
        await post("/v1/wake", started(end, off(t0 + 30, t0 + 60 * MIN)), end);
        expect(await episodes()).toMatchObject([{ explained, secs: 7200 }]);
      }
    });

    it("records no gap for the time after a reported uninstall", async () => {
      const { post, beat } = setup();
      await beat(t0);
      await post("/v1/uninstalling", { kind: "uninstalling", macName: mac, serial: "C02", timestamp: iso(t0 + 60) }, t0 + 60);
      await post("/v1/notice", notice(t0 + 62), t0 + 62);
      await post("/v1/wake", started(end, []), end);
      await beat(end + 5);
      expect(await episodes()).toEqual([]);
    });
  });

  describe("detections delivered late", () => {
    const detection = (t: number, subject = "tor") => ({ ...detectionTorProcess, subject, timestamp: iso(t) });

    it("records the time it was seen, and emails it", async () => {
      const { sent, post } = setup();
      const res = await post("/v1/detection", detection(t0), t0 + 120 * MIN);
      expect(res.json).toMatchObject({ opened: true });
      expect(await episodes()).toMatchObject([{ signal: "tor_process", start: 0, secs: 0 }]);
      expect(sent).toHaveLength(1);
      expect(sent[0].text).toContain("at 5:00 PM EST");
      expect(sent[0].text).toContain("Seen Dec 10 while the Mac couldn't reach Nightloch, and reported late.");
    });

    it("joins sightings within 30 minutes into one Episode, and emails once", async () => {
      const { sent, post } = setup();
      const later = t0 + 180 * MIN;
      for (const minute of [0, 20, 40, 100]) {
        await post("/v1/detection", detection(t0 + minute * MIN), later);
      }
      expect(await episodes()).toMatchObject([{ start: 0, secs: 2400 }, { start: 6000, secs: 0 }]);
      expect(sent).toHaveLength(2);
    });

    it("moves the start of an ongoing Episode back instead of opening another", async () => {
      const { sent, post } = setup();
      await post("/v1/detection", detection(t0 + 20 * MIN), t0 + 20 * MIN);
      await post("/v1/detection", detection(t0), t0 + 21 * MIN);
      expect(await episodes()).toMatchObject([{ start: 0, secs: null }]);
      expect(sent).toHaveLength(1);
    });

    it("never joins an Episode already talked about or labelled a false alarm", async () => {
      const { post } = setup();
      await env.DB.prepare(
        `INSERT INTO episodes (mac_name, signal, subject, started_at, last_seen_at, ended_at, talked_at, false_alarm)
         VALUES (?1, 'tor_process', 'talked', ?2, ?2, ?2, ?2, NULL), (?1, 'tor_process', 'labelled', ?2, ?2, ?2, NULL, 'reason')`
      ).bind(mac, t0).run();
      for (const subject of ["talked", "labelled"]) {
        expect((await post("/v1/detection", detection(t0 + 60, subject), t0 + 120 * MIN)).json).toMatchObject({ opened: true });
      }
    });

    it("limits how far back, and ignores the future", async () => {
      const { post } = setup();
      await post("/v1/detection", detection(t0 - 400 * 86_400, "old"), t0);
      await post("/v1/detection", detection(t0 + 86_400, "future"), t0);
      expect(await episodes()).toMatchObject([{ start: -14 * 86_400 }, { start: 0 }]);
    });
  });
});
