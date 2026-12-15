import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import detectionTorRelay from "../../contracts/detection-tor-relay.json";
import { signPayload } from "../src/hmac";
import { Clock, EmailMessage, Env, MailSender } from "../src/types";
import { createWorker } from "../src/worker";

const T0 = Math.floor(new Date(detectionTorRelay.timestamp).getTime() / 1000);
const ME = "monitored@example.com";
const PARTNER = "partner@example.com";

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
  public failNext = false;
  async send(message: EmailMessage): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("Resend API error 500: <down>");
    }
    this.sent.push(message);
  }
}

function workerEnv(): Env {
  return {
    DB: env.DB,
    HMAC_SECRET: env.HMAC_SECRET,
    RESEND_API_KEY: env.RESEND_API_KEY,
    MONITORED_USER_EMAIL: env.MONITORED_USER_EMAIL,
    FROM_EMAIL: env.FROM_EMAIL,
  };
}

function formPost(path: string, fields: Record<string, string>, cookie?: string): Request {
  return new Request(`https://app.nightloch.com${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...(cookie ? { Cookie: cookie } : {}) },
    body: new URLSearchParams(fields).toString(),
    redirect: "manual",
  });
}

function setup() {
  const clock = new FakeClock(T0);
  const mail = new FakeMailSender();
  const worker = createWorker({ clock, mailSender: mail });
  const signIn = async (email: string) => {
    await worker.fetch(formPost("/login", { email }), workerEnv());
    const token = mail.sent[mail.sent.length - 1].text.match(/token=([0-9a-f]{64})/)![1];
    const res = await worker.fetch(formPost("/auth", { token }), workerEnv());
    return { cookie: (res.headers.get("Set-Cookie") ?? "").split(";")[0], token };
  };
  const history = (cookie: string) =>
    worker.fetch(new Request("https://app.nightloch.com/dashboard/emails", { headers: { Cookie: cookie }, redirect: "manual" }), workerEnv());
  const detect = async () => {
    const body = JSON.stringify(detectionTorRelay);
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
      workerEnv()
    );
  };
  return { clock, detect, history, mail, signIn, worker };
}

describe("Email history on the dashboard", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await env.DB.exec(
      "DELETE FROM partners; DELETE FROM sessions; DELETE FROM login_tokens; DELETE FROM episodes; DELETE FROM sent_emails;"
    );
    await env.DB.prepare("INSERT INTO partners (name, email, is_primary, active) VALUES ('Pat', ?, 1, 1)").bind(PARTNER).run();
  });

  it("lists every email that went out, newest first, with its recipients and text", async () => {
    const { detect, history, mail, signIn } = setup();
    await detect();
    const alert = mail.sent[0];
    const { cookie } = await signIn(PARTNER);

    const res = await history(cookie);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(alert.subject.replace(/&/g, "&amp;"));
    expect(html).toContain(PARTNER);
    expect(html).toContain(ME);
    expect(html).toContain("Your Nightloch sign-in link");
    expect(html.indexOf("Your Nightloch sign-in link")).toBeLessThan(html.indexOf("Tor"));
    expect(html).toContain("Sent");
  });

  it("never shows a usable sign-in link", async () => {
    const { history, signIn } = setup();
    const { cookie, token } = await signIn(ME);
    const html = await (await history(cookie)).text();
    expect(html).not.toContain(token);
    expect(html).toContain("[sign-in link removed]");
  });

  it("records an email that failed to send", async () => {
    const { history, mail, signIn, worker } = setup();
    mail.failNext = true;
    await worker.fetch(formPost("/login", { email: PARTNER }), workerEnv());
    const { cookie } = await signIn(ME);
    const html = await (await history(cookie)).text();
    expect(html).toContain("Failed");
    expect(html).toContain("Resend API error 500: &lt;down&gt;");
  });

  it("is linked from the dashboard and needs sign-in", async () => {
    const { history, signIn, worker } = setup();
    expect((await history("")).headers.get("Location")).toBe("/login");
    const { cookie } = await signIn(PARTNER);
    const dashboard = await (
      await worker.fetch(new Request("https://app.nightloch.com/dashboard", { headers: { Cookie: cookie } }), workerEnv())
    ).text();
    expect(dashboard).toContain('href="/dashboard/emails"');
  });

  it("never shows a usable invitation link", async () => {
    const { history, mail, signIn, worker } = setup();
    const { cookie } = await signIn(ME);
    await worker.fetch(formPost("/dashboard/invite", { name: "Robin", email: "new.partner@example.com" }, cookie), workerEnv());
    const token = mail.sent[mail.sent.length - 1].text.match(/invite\?token=([0-9a-f]{64})/)![1];
    const html = await (await history(cookie)).text();
    expect(html).not.toContain(token);
    expect(html).toContain("[invitation link removed]");
  });
});
