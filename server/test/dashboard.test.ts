import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import detectionCaptureHidden from "../../contracts/detection-capture-hidden.json";
import detectionProtectedVideo from "../../contracts/detection-protected-video.json";
import detectionTorRelay from "../../contracts/detection-tor-relay.json";
import heartbeatContract from "../../contracts/heartbeat.json";
import wakeContract from "../../contracts/wake.json";
import { signPayload } from "../src/hmac";
import { escapeHtml } from "../src/html";
import { Clock, EmailMessage, Env, MailSender } from "../src/types";
import { createWorker } from "../src/worker";
import { meterD1 } from "./meter-d1";

const DASHBOARD_ONLY = "capture_hidden_window,protected_video";
const T0 = Math.floor(new Date(detectionCaptureHidden.timestamp).getTime() / 1000);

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

function makeWorkerEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: env.DB,
    HMAC_SECRET: env.HMAC_SECRET,
    RESEND_API_KEY: env.RESEND_API_KEY,
    MONITORED_USER_EMAIL: env.MONITORED_USER_EMAIL,
    FROM_EMAIL: env.FROM_EMAIL,
    DASHBOARD_ONLY_SIGNALS: DASHBOARD_ONLY,
    ...overrides,
  };
}

async function signedPost(
  worker: ReturnType<typeof createWorker>,
  path: string,
  payload: unknown,
  timestampSec: number,
  workerEnv = makeWorkerEnv()
): Promise<Response> {
  const rawBody = JSON.stringify(payload);
  const sig = await signPayload(env.HMAC_SECRET, timestampSec, rawBody);
  return worker.fetch(
    new Request(`https://app.nightloch.com${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Nightloch-Timestamp": String(timestampSec),
        "X-Nightloch-Signature": sig,
      },
      body: rawBody,
    }),
    workerEnv
  );
}

function formPost(path: string, fields: Record<string, string>, cookie?: string): Request {
  return new Request(`https://app.nightloch.com${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: new URLSearchParams(fields).toString(),
    redirect: "manual",
  });
}

function linkTokenFrom(message: EmailMessage): string {
  const match = message.text.match(/https:\/\/app\.nightloch\.com\/auth\?token=([0-9a-f]{64})/);
  expect(match).not.toBeNull();
  return match![1];
}

function dashboardHeadingLink(html: string): string {
  const href = html.match(/<h1><a href="([^"]+)">Nightloch<\/a><\/h1>/)?.[1];
  expect(href).toBe("/dashboard");
  return href!;
}

describe("Partner dashboard and dashboard-only delivery", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await env.DB.exec(
      "DELETE FROM partners; DELETE FROM heartbeats; DELETE FROM episodes; DELETE FROM account_config_baseline; DELETE FROM mac_monitor_states; DELETE FROM account_report_state;"
    );
    await env.DB
      .prepare("INSERT INTO partners (name, email, is_primary, active) VALUES (?, ?, 1, 1)")
      .bind("Primary Partner", "partner@example.com")
      .run();
  });

  it("records Capture-Hidden detections without emailing, while Tor detections still email", async () => {
    const mail = new FakeMailSender();
    const worker = createWorker({ clock: new FakeClock(T0), mailSender: mail });

    const hidden = await signedPost(worker, "/v1/detection", detectionCaptureHidden, T0);
    expect(hidden.status).toBe(200);
    expect(await hidden.json()).toMatchObject({ ok: true, opened: true });

    await signedPost(worker, "/v1/detection", { ...detectionProtectedVideo, timestamp: detectionCaptureHidden.timestamp }, T0);
    expect(mail.sent).toHaveLength(0);

    await signedPost(worker, "/v1/detection", { ...detectionTorRelay, timestamp: detectionCaptureHidden.timestamp }, T0);
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].text).toContain("Tor relay");
  });

  it("alerts Partners when signals move to dashboard-only delivery", async () => {
    const mail = new FakeMailSender();
    const worker = createWorker({
      clock: new FakeClock(T0),
      mailSender: mail,
      onionooFetcher: async () => JSON.stringify({ relays: [] }),
    });

    await worker.scheduled({} as ScheduledController, makeWorkerEnv({ DASHBOARD_ONLY_SIGNALS: "" }));
    expect(mail.sent).toHaveLength(0);

    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].to).toEqual(["partner@example.com"]);
    expect(mail.sent[0].text).toContain(
      "Signals recorded on the dashboard but no longer emailed changed:\n  old: (none)\n  new: capture_hidden_window, protected_video"
    );
  });

  it("emails a sign-in link only to registered addresses, with the same response either way", async () => {
    const mail = new FakeMailSender();
    const worker = createWorker({ clock: new FakeClock(T0), mailSender: mail });

    const known = await worker.fetch(formPost("/login", { email: " Partner@Example.com " }), makeWorkerEnv());
    const unknown = await worker.fetch(formPost("/login", { email: "stranger@example.com" }), makeWorkerEnv());

    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(await known.text()).toBe(await unknown.text());

    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].to).toEqual(["partner@example.com"]);
    expect(mail.sent[0].cc).toEqual([]);
    linkTokenFrom(mail.sent[0]);
  });

  it("signs a Partner in from the emailed link and shows every episode with how it was delivered", async () => {
    const mail = new FakeMailSender();
    const worker = createWorker({ clock: new FakeClock(T0), mailSender: mail });
    await signedPost(worker, "/v1/detection", detectionCaptureHidden, T0);
    await signedPost(worker, "/v1/detection", { ...detectionTorRelay, timestamp: detectionCaptureHidden.timestamp }, T0);

    const signedOut = await worker.fetch(new Request("https://app.nightloch.com/dashboard", { redirect: "manual" }), makeWorkerEnv());
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.get("Location")).toBe("/login");

    await worker.fetch(formPost("/login", { email: "partner@example.com" }), makeWorkerEnv());
    const token = linkTokenFrom(mail.sent[mail.sent.length - 1]);

    // Opening the link (as a mail scanner would) must not consume it.
    const landing = await worker.fetch(new Request(`https://app.nightloch.com/auth?token=${token}`), makeWorkerEnv());
    expect(landing.status).toBe(200);
    expect(landing.headers.get("Set-Cookie")).toBeNull();
    const landingHtml = await landing.text();
    expect(landingHtml).toContain("<h1>Nightloch</h1>");
    expect(landingHtml).toContain('<form method="post" action="/auth">');

    const signIn = await worker.fetch(formPost("/auth", { token }), makeWorkerEnv());
    expect(signIn.status).toBe(303);
    expect(signIn.headers.get("Location")).toBe("/dashboard");
    const setCookie = signIn.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toMatch(/^nl_session=[0-9a-f]{64};/);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    const cookie = setCookie.split(";")[0];

    const dashboard = await worker.fetch(
      new Request("https://app.nightloch.com/dashboard", { headers: { Cookie: cookie } }),
      makeWorkerEnv()
    );
    expect(dashboard.status).toBe(200);
    const html = await dashboard.text();
    expect(html).toContain("MysteryBrowser");
    expect(html).toContain("Dashboard only");
    expect(html).toContain("custom-browser");
    expect(html).toContain("Emailed");
    expect(html).toContain("Dec 10, 6:14 PM EST");

    const reused = await worker.fetch(formPost("/auth", { token }), makeWorkerEnv());
    expect(reused.status).toBe(400);
    expect(reused.headers.get("Set-Cookie")).toBeNull();
  });

  it("refuses an expired link and escapes app names on the dashboard", async () => {
    const clock = new FakeClock(T0);
    const mail = new FakeMailSender();
    const worker = createWorker({ clock, mailSender: mail });
    await signedPost(worker, "/v1/detection", { ...detectionCaptureHidden, subject: "<img src=x onerror=alert(1)>" }, T0);

    await worker.fetch(formPost("/login", { email: "partner@example.com" }), makeWorkerEnv());
    const stale = linkTokenFrom(mail.sent[mail.sent.length - 1]);
    clock.advanceSeconds(16 * 60);
    expect((await worker.fetch(formPost("/auth", { token: stale }), makeWorkerEnv())).status).toBe(400);

    await worker.fetch(formPost("/login", { email: "partner@example.com" }), makeWorkerEnv());
    const fresh = linkTokenFrom(mail.sent[mail.sent.length - 1]);
    const signIn = await worker.fetch(formPost("/auth", { token: fresh }), makeWorkerEnv());
    const cookie = (signIn.headers.get("Set-Cookie") ?? "").split(";")[0];

    const html = await (
      await worker.fetch(new Request("https://app.nightloch.com/dashboard", { headers: { Cookie: cookie } }), makeWorkerEnv())
    ).text();
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain("<img src=x");
  });

  it("sends someone already signed in from the sign-in page to the dashboard", async () => {
    const mail = new FakeMailSender();
    const worker = createWorker({ clock: new FakeClock(T0), mailSender: mail });
    const loginPage = (cookie?: string) =>
      worker.fetch(
        new Request("https://app.nightloch.com/login", { headers: cookie ? { Cookie: cookie } : {}, redirect: "manual" }),
        makeWorkerEnv()
      );

    const signedOut = await loginPage();
    expect(signedOut.status).toBe(200);
    expect(await signedOut.text()).toContain('action="/login"');
    expect((await loginPage("nl_session=" + "0".repeat(64))).status).toBe(200);

    await worker.fetch(formPost("/login", { email: "partner@example.com" }), makeWorkerEnv());
    const signIn = await worker.fetch(formPost("/auth", { token: linkTokenFrom(mail.sent[mail.sent.length - 1]) }), makeWorkerEnv());
    const cookie = (signIn.headers.get("Set-Cookie") ?? "").split(";")[0];

    const signedIn = await loginPage(cookie);
    expect(signedIn.status).toBe(303);
    expect(signedIn.headers.get("Location")).toBe("/dashboard");
  });

  it("returns a signed-out reader from the sign-in heading to the sign-in form", async () => {
    const worker = createWorker({ clock: new FakeClock(T0), mailSender: new FakeMailSender() });
    const loginUrl = "https://app.nightloch.com/login";
    const form = await worker.fetch(new Request(loginUrl), makeWorkerEnv());
    expect(form.status).toBe(200);
    const dashboardUrl = new URL(dashboardHeadingLink(await form.text()), loginUrl);

    const redirect = await worker.fetch(new Request(dashboardUrl, { redirect: "manual" }), makeWorkerEnv());
    expect(redirect.status).toBe(303);
    expect(redirect.headers.get("Location")).toBe("/login");
    expect(redirect.headers.get("Set-Cookie")).toBeNull();

    const returned = await worker.fetch(
      new Request(new URL(redirect.headers.get("Location")!, dashboardUrl)),
      makeWorkerEnv()
    );
    expect(returned.status).toBe(200);
    expect(await returned.text()).toContain('<form method="post" action="/login">');
  });

  it("returns a signed-in Partner from the sign-in heading to the Dashboard before and after requesting a link", async () => {
    const mail = new FakeMailSender();
    const worker = createWorker({ clock: new FakeClock(T0), mailSender: mail });
    const email = "partner@example.com";
    await worker.fetch(formPost("/login", { email }), makeWorkerEnv());
    const signIn = await worker.fetch(formPost("/auth", { token: linkTokenFrom(mail.sent[0]) }), makeWorkerEnv());
    const cookie = signIn.headers.get("Set-Cookie")!.split(";")[0];
    const get = (path: string) => worker.fetch(
      new Request(new URL(path, "https://app.nightloch.com"), { headers: { Cookie: cookie }, redirect: "manual" }),
      makeWorkerEnv()
    );

    const dashboard = await get("/dashboard");
    const requestAnother = (await dashboard.text()).match(/<a href="([^"]+)">Request another sign-in link<\/a>/)?.[1];
    expect(requestAnother).toBe("/login?new=1");
    const form = await get(requestAnother!);
    expect(form.status).toBe(200);
    const fromForm = await get(dashboardHeadingLink(await form.text()));
    expect(fromForm.status).toBe(200);
    expect(fromForm.headers.get("Set-Cookie")).toBeNull();
    expect(await fromForm.text()).toContain(`Signed in as ${email}`);

    const confirmation = await worker.fetch(formPost("/login", { email }, cookie), makeWorkerEnv());
    expect(confirmation.status).toBe(200);
    const confirmationHtml = await confirmation.text();
    expect(confirmationHtml).toContain("a sign-in link is on its way");
    const fromConfirmation = await get(dashboardHeadingLink(confirmationHtml));
    expect(fromConfirmation.status).toBe(200);
    expect(fromConfirmation.headers.get("Set-Cookie")).toBeNull();
    expect(await fromConfirmation.text()).toContain(`Signed in as ${email}`);
  });

  it("doesn't list Blind Spots on the dashboard, so it gives no ideas for getting around Nightloch", async () => {
    const mail = new FakeMailSender();
    const clock = new FakeClock(Date.parse("2026-12-14T01:00:00Z") / 1000);
    const worker = createWorker({ clock, mailSender: mail, onionooFetcher: async () => '{"relays":[]}' });
    await worker.fetch(formPost("/login", { email: "partner@example.com" }), makeWorkerEnv());
    const signIn = await worker.fetch(formPost("/auth", { token: linkTokenFrom(mail.sent[mail.sent.length - 1]) }), makeWorkerEnv());
    const cookie = (signIn.headers.get("Set-Cookie") ?? "").split(";")[0];
    const html = await (
      await worker.fetch(new Request("https://app.nightloch.com/dashboard", { headers: { Cookie: cookie } }), makeWorkerEnv())
    ).text();
    expect(html).not.toContain("can't see");
    expect(html).not.toContain("Blind Spots");
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    const report = mail.sent.find(({ subject }) => subject.startsWith("Weekly Accountability Report"));
    const blindSpots = report?.text.split("Blind Spots (a clean report is never proof against these):\n")[1];
    expect(blindSpots).toBeTruthy();
    for (const line of blindSpots!.split("\n")) expect(html).not.toContain(escapeHtml(line.trim().slice(2)));
  });

  it("summarises dashboard-only episodes in the weekly Report as a count, without their details", async () => {
    const reportEpoch = Math.floor(new Date("2026-12-14T01:00:00Z").getTime() / 1000); // Sun 8pm EST
    const mail = new FakeMailSender();
    const worker = createWorker({
      clock: new FakeClock(reportEpoch),
      mailSender: mail,
      onionooFetcher: async () => JSON.stringify({ relays: [] }),
    });
    await signedPost(worker, "/v1/detection", { ...detectionCaptureHidden, subject: "Dock" }, reportEpoch);
    await signedPost(worker, "/v1/detection", { ...detectionTorRelay, timestamp: detectionCaptureHidden.timestamp }, reportEpoch);

    await worker.scheduled({} as ScheduledController, makeWorkerEnv());

    const report = mail.sent.find((m) => m.subject.startsWith("Weekly Accountability Report"));
    expect(report).toBeDefined();
    expect(report!.text).toContain("tor_relay_connection (custom-browser)");
    expect(report!.text).not.toContain("Dock");
    expect(report!.text).toContain("Dashboard-only episodes: 1 (details at https://app.nightloch.com/dashboard)");
  });
});

describe("Heartbeat Gaps on dashboard-only delivery", () => {
  const gapEnv = () => makeWorkerEnv({ DASHBOARD_ONLY_SIGNALS: `${DASHBOARD_ONLY},heartbeat_gap` });
  // Lid closed on 2026-12-13: last Heartbeat 10:10:26 ET, lid opened 10:41:39.
  const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
  const tHeartbeat = at("2026-12-13T15:10:26Z");
  const tWake = at("2026-12-13T15:41:49Z");
  const heartbeat = (t: number) => ({ ...heartbeatContract, timestamp: new Date(t * 1000).toISOString() });
  const setup = () => {
    const mail = new FakeMailSender();
    const clock = new FakeClock(tHeartbeat);
    const worker = createWorker({ clock, mailSender: mail, onionooFetcher: async () => JSON.stringify({ relays: [] }) });
    return { mail, clock, worker };
  };
  const gaps = async () =>
    (await env.DB.prepare("SELECT delivery, ended_at - started_at AS secs FROM episodes WHERE signal = 'heartbeat_gap'")
      .all<{ delivery: string; secs: number }>()).results;

  beforeEach(async () => {
    await env.DB.exec(
      "DELETE FROM partners; DELETE FROM heartbeats; DELETE FROM episodes; DELETE FROM account_config_baseline; DELETE FROM mac_monitor_states; DELETE FROM mac_gap_state; DELETE FROM mac_power_notices;"
    );
    await env.DB.prepare("INSERT INTO partners (name, email, is_primary, active) VALUES ('P', 'partner@example.com', 1, 1)").run();
  });

  it("records an unexplained silence and its end without emailing", async () => {
    const { mail, clock, worker } = setup();
    await signedPost(worker, "/v1/heartbeat", heartbeat(tHeartbeat), tHeartbeat, gapEnv());
    mail.sent.length = 0;
    clock.advanceSeconds(1200);
    await worker.scheduled({} as ScheduledController, gapEnv());
    await signedPost(worker, "/v1/heartbeat", heartbeat(tHeartbeat + 1200), tHeartbeat + 1200, gapEnv());
    expect(mail.sent).toHaveLength(0);
    expect(await gaps()).toEqual([{ delivery: "dashboard", secs: 1200 }]);
  });

  it("still emails gaps when the policy doesn't list them", async () => {
    const { mail, clock, worker } = setup();
    await signedPost(worker, "/v1/heartbeat", heartbeat(tHeartbeat), tHeartbeat);
    mail.sent.length = 0;
    clock.advanceSeconds(1200);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    expect(mail.sent.map((m) => m.text)).toEqual([expect.stringContaining("has not received a Heartbeat")]);
  });

  it("explains the closed-lid gap with the events the fixed parser sends, and flags one without them", async () => {
    const { clock, worker } = setup();
    const macName = heartbeatContract.macName;
    const wake = (powerEvents: unknown[], t: number) =>
      signedPost(worker, "/v1/wake", { ...wakeContract, macName, powerEvents, timestamp: new Date(t * 1000).toISOString() }, t, gapEnv());
    await signedPost(worker, "/v1/heartbeat", heartbeat(tHeartbeat), tHeartbeat, gapEnv());
    clock.advanceSeconds(tWake - tHeartbeat);
    const explained = await wake(
      [
        { kind: "sleep", timestamp: "2026-12-13T15:10:26Z" },
        { kind: "sleep", timestamp: "2026-12-13T15:37:22Z" },
        { kind: "wake", timestamp: "2026-12-13T15:41:39Z" },
      ],
      tWake
    );
    expect(await explained.json()).toMatchObject({ covered: true });
    expect(await gaps()).toEqual([]);

    const unexplained = await wake([], tWake);
    expect(await unexplained.json()).toMatchObject({ covered: false });
    expect(await gaps()).toEqual([{ delivery: "dashboard", secs: tWake - tHeartbeat }]);
  });

  describe("between a wake report and the next Heartbeat", () => {
    // On 2026-12-14 the cron ran in the 5 s between them and recorded a false gap.
    const sleepThenWake = async (powerEvents: unknown[]) => {
      const { mail, clock, worker } = setup();
      const macName = heartbeatContract.macName;
      const iso = (t: number) => new Date(t * 1000).toISOString();
      await signedPost(worker, "/v1/heartbeat", heartbeat(tHeartbeat), tHeartbeat, gapEnv());
      const notice = { kind: "notice", noticeType: "sleep", macName, serial: "C02NIGHTLOCH1", timestamp: iso(tHeartbeat) };
      await signedPost(worker, "/v1/notice", notice, tHeartbeat, gapEnv());
      clock.advanceSeconds(tWake - tHeartbeat);
      await signedPost(worker, "/v1/wake", { ...wakeContract, macName, powerEvents, timestamp: iso(tWake) }, tWake, gapEnv());
      const tick = (seconds: number) => {
        clock.advanceSeconds(seconds);
        return worker.scheduled({} as ScheduledController, gapEnv());
      };
      return { mail, clock, worker, tick };
    };
    const slept = [
      { kind: "sleep", timestamp: "2026-12-13T15:10:27Z" },
      { kind: "wake", timestamp: "2026-12-13T15:41:39Z" },
    ];

    it("records no gap for an explained sleep", async () => {
      const { worker, tick } = await sleepThenWake(slept);
      await tick(1);
      await signedPost(worker, "/v1/heartbeat", heartbeat(tWake + 5), tWake + 5, gapEnv());
      expect(await gaps()).toEqual([]);
    });

    it("records an unexplained silence once", async () => {
      const { worker, tick } = await sleepThenWake([]);
      await tick(1);
      await signedPost(worker, "/v1/heartbeat", heartbeat(tWake + 5), tWake + 5, gapEnv());
      expect(await gaps()).toEqual([{ delivery: "dashboard", secs: tWake - tHeartbeat }]);
    });

    it("still records a gap, counted from the wake, if no Heartbeat follows", async () => {
      const { clock, worker, tick } = await sleepThenWake(slept);
      await tick(600);
      const open = () => env.DB.prepare("SELECT gap_started_at FROM mac_gap_state").all();
      expect((await open()).results).toEqual([]);
      await tick(60);
      expect((await open()).results).toEqual([{ gap_started_at: tWake }]);
      clock.advanceSeconds(60);
      await signedPost(worker, "/v1/heartbeat", heartbeat(tWake + 720), tWake + 720, gapEnv());
      expect(await gaps()).toEqual([{ delivery: "dashboard", secs: 720 }]);
    });
  });
});

describe("Nightloch's own health checks on dashboard-only delivery", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await env.DB.exec(
      "DELETE FROM partners; DELETE FROM heartbeats; DELETE FROM episodes; DELETE FROM account_config_baseline; DELETE FROM mac_monitor_states; DELETE FROM mac_gap_state; DELETE FROM mac_power_notices;"
    );
    await env.DB
      .prepare("INSERT INTO partners (name, email, is_primary, active) VALUES (?, ?, 1, 1)")
      .bind("Primary Partner", "partner@example.com")
      .run();
  });

  async function beat(
    worker: ReturnType<typeof createWorker>,
    atSec: number,
    monitors: Record<string, boolean>,
    workerEnv: Env
  ) {
    const payload = {
      ...heartbeatContract,
      activeDetections: [],
      monitors: {
        everAccountableRunning: true,
        everAccountableScreenRecordingGranted: true,
        sipEnabled: true,
        userAgentReachable: true,
        nightlochScreenRecordingGranted: true,
        ...monitors,
      },
    };
    expect((await signedPost(worker, "/v1/heartbeat", payload, atSec, workerEnv)).status).toBe(200);
  }

  const quiet = makeWorkerEnv({ DASHBOARD_ONLY_SIGNALS: "nightloch_health" });

  it("records an outage from start to recovery without emailing, however long it lasts", async () => {
    const mail = new FakeMailSender();
    const clock = new FakeClock(T0);
    const worker = createWorker({
      clock,
      mailSender: mail,
      onionooFetcher: async () => JSON.stringify({ relays: [] }),
    });
    const row = () =>
      env.DB.prepare("SELECT signal, subject, started_at, ended_at, delivery FROM episodes").all();

    await beat(worker, T0, {}, quiet);
    await beat(worker, T0, { userAgentReachable: false }, quiet);
    clock.advanceSeconds(3600);
    await beat(worker, T0 + 3600, { userAgentReachable: false }, quiet);
    await worker.scheduled({} as ScheduledController, quiet);
    const open = {
      signal: "nightloch_health",
      subject: "Nightloch user agent",
      started_at: T0,
      ended_at: null,
      delivery: "dashboard",
    };
    expect((await row()).results).toEqual([open]);

    await beat(worker, T0 + 3600, {}, quiet);
    expect((await row()).results).toEqual([{ ...open, ended_at: T0 + 3600 }]);
    expect(mail.sent).toHaveLength(0);
  });

  it("still emails when EverAccountable or SIP stops, or when the policy doesn't list health checks", async () => {
    const mail = new FakeMailSender();
    const clock = new FakeClock(T0);
    const worker = createWorker({ clock, mailSender: mail });

    await beat(worker, T0, {}, quiet);
    await beat(worker, T0, { everAccountableRunning: false, sipEnabled: false }, quiet);
    clock.advanceSeconds(60);
    await beat(worker, T0 + 60, { everAccountableRunning: false, sipEnabled: false }, quiet);
    expect(mail.sent.map((m) => m.text)).toEqual([
      expect.stringContaining("System Integrity Protection (SIP) stopped"),
      expect.stringContaining("EverAccountable process stopped"),
    ]);

    await beat(
      worker,
      T0 + 60,
      { everAccountableRunning: false, sipEnabled: false, userAgentReachable: false },
      makeWorkerEnv({ DASHBOARD_ONLY_SIGNALS: "" })
    );
    expect(mail.sent).toHaveLength(3);
    expect(mail.sent[2].text).toContain("Nightloch user agent stopped");
  });
});

describe("Dashboard when D1 refuses writes", () => {
  // D1 rejects every write once the free tier's daily row-write limit is hit.
  const limitError = new Error(
    "D1_ERROR: Your account has exceeded D1's free tier daily row write limit."
  );
  const refusingDb = {
    prepare: () => {
      const stmt = {
        bind: () => stmt,
        run: async () => { throw limitError; },
        first: async () => { throw limitError; },
        all: async () => { throw limitError; },
      };
      return stmt;
    },
  } as unknown as D1Database;

  it("shows a try-again page instead of crashing on sign-in", async () => {
    const worker = createWorker({ clock: new FakeClock(T0), mailSender: new FakeMailSender() });
    const res = await worker.fetch(
      new Request("https://app.nightloch.com/auth", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `token=${"a".repeat(64)}`,
      }),
      makeWorkerEnv({ DB: refusingDb })
    );
    expect(res.status).toBe(503);
    const html = await res.text();
    expect(html).toContain("try again");
    expect(html).not.toContain("D1_ERROR");
  });
});

describe("Dashboard priorities and Coverage", () => {
  const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
  const t0 = at("2026-12-16T15:00:00Z");
  const mac = heartbeatContract.macName;
  const iso = (t: number) => new Date(t * 1000).toISOString();

  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await env.DB.exec(
      "DELETE FROM partners; DELETE FROM heartbeats; DELETE FROM episodes; DELETE FROM account_config_baseline; DELETE FROM mac_monitor_states; DELETE FROM mac_gap_state; DELETE FROM mac_power_notices; DELETE FROM mac_coverage_rollups; DELETE FROM mac_uninstall_state; DELETE FROM account_report_state;"
    );
    await env.DB.prepare("INSERT INTO partners (name, email, is_primary, active) VALUES ('P', 'partner@example.com', 1, 1)").run();
  });

  const setup = (startAt = t0) => {
    const mail = new FakeMailSender();
    const clock = new FakeClock(startAt);
    const worker = createWorker({ clock, mailSender: mail, onionooFetcher: async () => JSON.stringify({ relays: [] }) });
    const beat = (t: number, monitors: Record<string, boolean | null> = {}) =>
      signedPost(
        worker,
        "/v1/heartbeat",
        { ...heartbeatContract, activeDetections: [], monitors: { ...heartbeatContract.monitors, ...monitors }, timestamp: iso(t) },
        t
      );
    const signIn = async (email: string) => {
      await worker.fetch(formPost("/login", { email }), makeWorkerEnv());
      const res = await worker.fetch(formPost("/auth", { token: linkTokenFrom(mail.sent[mail.sent.length - 1]) }), makeWorkerEnv());
      return (res.headers.get("Set-Cookie") ?? "").split(";")[0];
    };
    const view = async (email = "partner@example.com") => {
      const cookie = await signIn(email);
      const res = await worker.fetch(new Request("https://app.nightloch.com/dashboard", { headers: { Cookie: cookie } }), makeWorkerEnv());
      expect(res.status).toBe(200);
      return res.text();
    };
    return { mail, clock, worker, beat, signIn, view };
  };
  const coverage = () =>
    env.DB
      .prepare("SELECT SUM(explained_sleep_minutes) AS sleep, SUM(unexplained_gap_minutes) AS gap FROM mac_coverage_rollups")
      .first<{ sleep: number; gap: number }>();

  it("keeps an old Tor episode on top of hundreds of newer false alarms", async () => {
    const { beat, view } = setup();
    await beat(t0);
    const insert = env.DB.prepare(
      `INSERT INTO episodes (mac_name, signal, subject, detail, started_at, last_seen_at, ended_at, delivery, false_alarm)
       VALUES (?, ?, ?, NULL, ?, ?, ?, 'email', ?)`
    );
    const start = at("2026-12-11T16:34:56Z");
    const end = at("2026-12-11T17:25:10Z");
    await env.DB.batch([
      insert.bind(mac, "tor_process", "tor", start, end, end, null),
      ...Array.from({ length: 510 }, (_, i) =>
        insert.bind(mac, "capture_hidden_window", "Finder", t0 - i, t0 - i, t0 - i, "No <permission>")
      ),
    ]);

    const html = await view();
    expect(html).toContain("No problems detected right now.</strong> 1 entry from the last 14 days may need a conversation.");
    expect(html).toContain("Dec 11, 11:34 AM – 12:25 PM EST (50m)");
    expect(html.indexOf("Tor process running")).toBeLessThan(html.indexOf("Known false alarms"));
    expect(html.indexOf("<td>Finder</td>")).toBeGreaterThan(html.indexOf("Known false alarms"));
    expect(html).toContain("<summary>No &lt;permission&gt;");
    expect(html).toContain("Only 500 entries are shown");
  });

  it("keeps an unlabelled hidden window out of the false alarms", async () => {
    const { beat, view, worker } = setup();
    await beat(t0);
    await signedPost(worker, "/v1/detection", { ...detectionCaptureHidden, timestamp: iso(t0) }, t0);
    const html = await view();
    expect(html).toContain("Needs attention now");
    expect(html).toContain("Window hidden from screen capture: MysteryBrowser, last seen Dec 16, 10:00 AM EST");
    expect(html).toContain("Last seen 10:00 AM · over if not seen again by 10:30 AM");
    expect(html).not.toContain("Known false alarms");
  });

  it("shows when an open sighting-based Episode will count as over in both Dashboard views", async () => {
    const { clock, view, worker } = setup();
    const sighting = { ...detectionTorRelay, timestamp: iso(t0) };
    expect((await signedPost(worker, "/v1/detection", sighting, t0)).status).toBe(200);

    for (const viewer of ["partner@example.com", env.MONITORED_USER_EMAIL]) {
      const html = await view(viewer);
      expect(html).toContain("Last seen 10:00 AM · over if not seen again by 10:30 AM");
      expect(html).toContain("Waiting for the Episode to end");
      expect(html).not.toContain("Ongoing");
      expect(html).not.toContain("Still going");
      expect(html).not.toContain("We talked about this");
    }

    const seenAgain = t0 + 5 * 60;
    clock.advanceSeconds(5 * 60);
    const response = await signedPost(worker, "/v1/detection", { ...sighting, timestamp: iso(seenAgain) }, seenAgain);
    expect(await response.json()).toMatchObject({ ok: true, opened: false });
    const updated = await view();
    expect(updated).toContain("Last seen 10:05 AM · over if not seen again by 10:35 AM");
    expect(updated).not.toContain("over if not seen again by 10:30 AM");
  });

  it.each([
    ["2026-12-17T04:50:00Z", "11:50 PM", "Dec 17, 12:20 AM EST"],
    ["2026-11-01T05:50:00Z", "1:50 AM", "Nov 1, 1:20 AM EST"],
  ])("shows the closing date and zone when the 30-minute window from %s crosses either", async (start, lastSeen, deadline) => {
    const startedAt = at(start);
    const { view, worker } = setup(startedAt);
    await signedPost(worker, "/v1/detection", { ...detectionCaptureHidden, timestamp: start }, startedAt);
    expect(await view()).toContain(`Last seen ${lastSeen} · over if not seen again by ${deadline}`);
  });

  it("does not present a past sighting deadline as an upcoming closure", async () => {
    const { beat, clock, view, worker } = setup();
    await beat(t0);
    const detection = { ...detectionTorRelay, timestamp: iso(t0) };
    expect((await signedPost(worker, "/v1/detection", detection, t0)).status).toBe(200);
    expect(await view()).toContain("over if not seen again by 10:30 AM");

    clock.advanceSeconds(30 * 60);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    clock.advanceSeconds(30);

    const pendingClosure = await view();
    expect(pendingClosure).not.toContain("over if not seen again by 10:30 AM");
    expect(pendingClosure).toContain("Last seen 10:00 AM · no new sighting by 10:30 AM");
    expect(pendingClosure).toContain("Waiting for Nightloch to record the end");
    expect(pendingClosure).not.toContain("custom-browser, last seen");
    expect(pendingClosure).not.toContain("We talked about this");
  });

  it("updates times when a new sighting arrives five seconds into the next minute", async () => {
    const first = t0 + 55;
    const second = first + 5;
    const { clock, view, worker } = setup(first);
    const sighting = { ...detectionCaptureHidden, timestamp: iso(first) };

    expect((await signedPost(worker, "/v1/detection", sighting, first)).status).toBe(200);
    expect(await view()).toContain("Last seen 10:00 AM · over if not seen again by 10:30 AM");

    clock.advanceSeconds(5);
    const result = await signedPost(worker, "/v1/detection", { ...sighting, timestamp: iso(second) }, second);
    expect(await result.json()).toMatchObject({ ok: true, opened: false });
    expect(await view()).toContain("Last seen 10:01 AM · over if not seen again by 10:31 AM");
  });

  it("shows a status consistent with a closure deadline that has passed", async () => {
    const { clock, view, worker } = setup(t0);
    const sighting = { ...detectionTorRelay, timestamp: iso(t0) };

    expect((await signedPost(worker, "/v1/detection", sighting, t0)).status).toBe(200);
    expect(await view()).toContain("Last seen 10:00 AM · over if not seen again by 10:30 AM");

    clock.advanceSeconds(30 * 60);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    clock.advanceSeconds(1);
    expect(await view()).not.toContain("over if not seen again by 10:30 AM");
  });

  it("shows Monitor and Nightloch health failures as Ongoing until recovery", async () => {
    const { beat, clock, view, worker } = setup();
    const failed = { everAccountableRunning: false, userAgentReachable: false };
    await beat(t0, failed);
    clock.advanceSeconds(3600);
    await beat(t0 + 3600, failed);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());

    const ongoing = await view();
    expect(ongoing.match(/>Ongoing</g)).toHaveLength(2);
    expect(ongoing).toContain("Still going");
    expect(ongoing).not.toContain("over if not seen again");
    expect(ongoing).not.toContain("We talked about this");

    await beat(t0 + 3600);
    const recovered = await view();
    expect(recovered).not.toContain("Ongoing");
    expect(recovered).not.toContain("Still going");
    expect(recovered).toContain("We talked about this");
  });

  it("records an EverAccountable outage, still emails it, and shows checks that aren't made", async () => {
    const { beat, clock, mail, view, worker } = setup();
    await beat(t0, { everAccountableScreenRecordingGranted: null });
    clock.advanceSeconds(60);
    await beat(t0 + 60, { everAccountableRunning: false, everAccountableScreenRecordingGranted: null });
    expect(mail.sent).toEqual([]);
    const held = await view();
    expect(held).toContain("EverAccountable process is failing on");
    expect(held).toContain("Dashboard only");
    expect(held).toContain("running again by the next check-in, about a minute later, it shows only here");
    mail.sent.length = 0;
    clock.advanceSeconds(60);
    await beat(t0 + 120, { everAccountableRunning: false, everAccountableScreenRecordingGranted: null });
    expect(mail.sent.map((m) => m.text)).toEqual([expect.stringContaining("EverAccountable process stopped")]);
    const down = await view();
    expect(down).not.toContain("Dashboard only");
    expect(down).toContain("EverAccountable process is failing on");
    expect(down).toContain("EverAccountable Screen Recording permission: not checked");

    mail.sent.length = 0;
    clock.advanceSeconds(3540);
    await beat(t0 + 3660, { everAccountableRunning: false, everAccountableScreenRecordingGranted: null });
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    await beat(t0 + 3660, { everAccountableScreenRecordingGranted: null });
    expect(mail.sent.map((m) => m.text)).toEqual([expect.stringContaining("EverAccountable process recovered")]);
    const { results } = await env.DB.prepare("SELECT signal, subject, ended_at - started_at AS secs, delivery FROM episodes").all();
    expect(results).toEqual([{ signal: "monitor_down", subject: "EverAccountable process", secs: 3600, delivery: "email" }]);
  });

  it("says EverAccountable hasn't been seen on a Mac, in the summary and the Report, instead of failing", async () => {
    const sunday = at("2026-12-21T01:00:00Z");
    const { beat, clock, mail, view, worker } = setup(sunday - 60);
    const absent = { everAccountableRunning: false, everAccountableScreenRecordingGranted: false };
    await beat(sunday - 60, absent);
    const page = await view();
    expect(page).toContain("No problems detected right now.");
    expect(page).toContain(`EverAccountable hasn't been seen on ${mac}.`);
    expect(page).toContain("? EverAccountable: not seen on this Mac");
    expect(page).not.toContain("EverAccountable process");
    expect(page).not.toContain("EverAccountable Screen Recording permission");

    mail.sent.length = 0;
    clock.advanceSeconds(60);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    const report = mail.sent.find((m) => m.text.includes("Nightloch Weekly Report"))!.text;
    expect(report).toContain("EverAccountable: not seen on this Mac");
    expect(report).not.toContain("everAccountable");
    expect(report).toContain("sipEnabled: healthy");

    await beat(sunday);
    const seen = await view();
    expect(seen).not.toContain("hasn't been seen");
    expect(seen).toContain("✓ EverAccountable process");
  });

  it("shows a check that used to report and no longer can as failing, not as not checked", async () => {
    const { beat, clock, view } = setup();
    await beat(t0, { everAccountableScreenRecordingGranted: true });
    clock.advanceSeconds(60);
    await beat(t0 + 60, { everAccountableScreenRecordingGranted: null });
    const page = await view();
    expect(page).toContain("✗ EverAccountable Screen Recording permission: can no longer be checked");
    expect(page).toContain("EverAccountable Screen Recording permission can no longer be checked on");
    expect(page).not.toContain("EverAccountable Screen Recording permission: not checked");
  });

  it("counts a silence as sleep only, when a wake report explains a gap already opened", async () => {
    const { beat, clock, worker } = setup();
    await beat(t0);
    clock.advanceSeconds(1200);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    clock.advanceSeconds(600);
    const powerEvents = [
      { kind: "sleep", timestamp: iso(t0 + 1) },
      { kind: "wake", timestamp: iso(t0 + 1790) },
    ];
    const wake = await signedPost(worker, "/v1/wake", { ...wakeContract, macName: mac, powerEvents, timestamp: iso(t0 + 1800) }, t0 + 1800);
    expect(await wake.json()).toMatchObject({ covered: true });
    expect(await coverage()).toEqual({ sleep: 30, gap: 0 });
  });

  it("counts a gap's full length once, whether a Heartbeat or an uninstall ends it", async () => {
    const { beat, clock, worker } = setup();
    await beat(t0);
    clock.advanceSeconds(1200);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    clock.advanceSeconds(1200);
    await beat(t0 + 2400);
    expect(await coverage()).toMatchObject({ gap: 40 });

    clock.advanceSeconds(1200);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    await signedPost(worker, "/v1/uninstalling", { kind: "uninstalling", macName: mac, serial: "C02", timestamp: iso(t0 + 3600) }, t0 + 3600);
    expect(await coverage()).toMatchObject({ gap: 60 });
  });

  describe("marking an Episode as talked about", () => {
    const insert = async (signal: string, endedAt: number | null, falseAlarm: string | null = null) =>
      (await env.DB
        .prepare(
          `INSERT INTO episodes (mac_name, signal, subject, started_at, last_seen_at, ended_at, delivery, false_alarm)
           VALUES (?, ?, 'tor', ?, ?, ?, 'email', ?) RETURNING id`
        )
        .bind(mac, signal, t0 - 600, t0 - 60, endedAt, falseAlarm)
        .first<{ id: number }>())!.id;
    const mark = async (id: number) =>
      env.DB.prepare("SELECT talked_at, talked_by FROM episodes WHERE id = ?").bind(id).first();
    const unmarked = { talked_at: null, talked_by: null };

    it("lets a Partner mark it and move it back, without emailing", async () => {
      const { beat, mail, signIn, view, worker } = setup();
      await beat(t0);
      const id = await insert("tor_process", t0 - 60);
      const before = await view();
      expect(before).toContain("We talked about this");
      expect(before).toContain("1 entry from the last 14 days");

      const cookie = await signIn("partner@example.com");
      mail.sent.length = 0;
      const res = await worker.fetch(formPost("/dashboard/talked", { id: String(id) }, cookie), makeWorkerEnv());
      expect(res.status).toBe(303);
      expect(res.headers.get("Location")).toBe("/dashboard");
      expect(mail.sent).toHaveLength(0);
      expect(await mark(id)).toEqual({ talked_at: t0, talked_by: "P" });
      const after = await view();
      expect(after).toContain("Talked about <span");
      expect(after).toContain("Tor process running");
      expect(after).toContain("P, Dec 16, 10:00 AM EST");
      expect(after).not.toContain("need a conversation.");

      await worker.fetch(formPost("/dashboard/talked", { id: String(id), undo: "1" }, cookie), makeWorkerEnv());
      expect(await mark(id)).toEqual(unmarked);
    });

    it("refuses the Monitored User, even when registered as a Partner, and signed-out requests", async () => {
      const { signIn, view, worker } = setup();
      const id = await insert("tor_process", t0 - 60);
      const me = env.MONITORED_USER_EMAIL;
      const attempt = async () => {
        const cookie = await signIn(me);
        return worker.fetch(formPost("/dashboard/talked", { id: String(id) }, cookie), makeWorkerEnv());
      };
      expect((await attempt()).status).toBe(403);
      await env.DB.prepare("INSERT INTO partners (name, email, is_primary, active) VALUES ('Me', ?, 0, 1)").bind(me).run();
      expect((await attempt()).status).toBe(403);
      const page = await view(me);
      expect(page).toContain("Waiting for a Partner to confirm you talked");
      expect(page).not.toContain("We talked about this");

      const signedOut = await worker.fetch(formPost("/dashboard/talked", { id: String(id) }), makeWorkerEnv());
      expect(signedOut.headers.get("Location")).toBe("/login");
      expect(await mark(id)).toEqual(unmarked);
    });

    it("ignores ongoing Episodes, false alarms, and other detections", async () => {
      const { signIn, worker } = setup();
      const ids = [
        await insert("tor_process", null),
        await insert("tor_relay_connection", t0 - 60, "reason"),
        await insert("capture_hidden_window", t0 - 60),
      ];
      const cookie = await signIn("partner@example.com");
      for (const id of ids) {
        await worker.fetch(formPost("/dashboard/talked", { id: String(id) }, cookie), makeWorkerEnv());
        expect(await mark(id)).toEqual(unmarked);
      }
    });
  });

  it("includes a gap still open in the weekly Report", async () => {
    const report = at("2026-12-21T01:00:00Z"); // Sun 8pm EST
    const { beat, clock, mail, worker } = setup(report - 7200);
    await beat(report - 7200);
    clock.advanceSeconds(7200);
    await worker.scheduled({} as ScheduledController, makeWorkerEnv());
    const sent = mail.sent.find((m) => m.subject.startsWith("Weekly Accountability Report"));
    expect(sent!.text).toContain("Unexplained gaps 2.0h");
  });
});

describe("D1 rows read by the cron", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  it("stays far below the free tier's 5 million a day with 14 days of Heartbeats", async () => {
    await env.DB.exec(
      "DELETE FROM partners; DELETE FROM heartbeats; DELETE FROM episodes; DELETE FROM account_config_baseline; DELETE FROM mac_monitor_states; DELETE FROM mac_gap_state; DELETE FROM mac_power_notices; DELETE FROM mac_coverage_rollups; DELETE FROM tor_relay_state;"
    );
    const now = Math.floor(Date.parse("2026-12-16T15:30:00Z") / 1000);
    await env.DB
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 17999)
         INSERT INTO heartbeats (mac_name, serial, uptime_seconds, received_at, monitors_json, relay_list_version, active_detections_json)
         SELECT 'MacBook-Pro', 'C02', 1, ? - i * 67, '{}', 'v1', '[]' FROM n`
      )
      .bind(now - 30)
      .run();
    await env.DB
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 999)
         INSERT INTO episodes (mac_name, signal, subject, started_at, last_seen_at, ended_at, delivery)
         SELECT 'MacBook-Pro', 'capture_hidden_window', 'App', ? - i * 60, ? - i * 60, ? - i * 60, 'dashboard' FROM n`
      )
      .bind(now - 7200, now - 7200, now - 7200)
      .run();

    const clock = new FakeClock(now);
    const worker = createWorker({ clock, mailSender: new FakeMailSender(), onionooFetcher: async () => JSON.stringify({ relays: [] }) });
    const tick = async () => {
      const counter = meterD1(env.DB);
      await worker.scheduled({} as ScheduledController, makeWorkerEnv({ DB: counter.db }));
      return counter.rows;
    };
    await tick();
    const minute = await tick();
    clock.advanceSeconds(1800); // 16:00, when the hourly work runs
    await env.DB.prepare("UPDATE heartbeats SET received_at = ? WHERE id = (SELECT MIN(id) FROM heartbeats)").bind(now + 1790).run();
    const hour = await tick();

    expect(minute * 1380 + hour * 24).toBeLessThan(500_000);
  });
});
