import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Clock, EmailMessage, Env, MailSender } from "../src/types";
import { createWorker } from "../src/worker";

const T0 = Math.floor(Date.parse("2026-12-15T17:00:00Z") / 1000);
const OWNER = "monitored@example.com";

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

function workerEnv(): Env {
  return {
    DB: env.DB,
    HMAC_SECRET: env.HMAC_SECRET,
    RESEND_API_KEY: env.RESEND_API_KEY,
    MONITORED_USER_EMAIL: env.MONITORED_USER_EMAIL,
    FROM_EMAIL: env.FROM_EMAIL,
  };
}

function setup() {
  const clock = new FakeClock(T0);
  const mail = new FakeMailSender();
  const worker = createWorker({ clock, mailSender: mail });
  const get = (url: string) => worker.fetch(new Request(url, { redirect: "manual" }), workerEnv());
  const request = (fields: Record<string, string>) =>
    worker.fetch(
      new Request("https://nightloch.com/request-access", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
        redirect: "manual",
      }),
      workerEnv()
    );
  return { clock, get, mail, request };
}

describe("nightloch.com", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await env.DB.exec("DELETE FROM access_requests; DELETE FROM sent_emails;");
  });

  it("shows the Nightloch page with a sign-in link in the header and a request-access form", async () => {
    const { get } = setup();
    const res = await get("https://nightloch.com/");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    const html = await res.text();
    expect(html).toMatch(/<header[\s\S]*href="https:\/\/app\.nightloch\.com\/login"[\s\S]*<\/header>/);
    expect(html).toContain('action="/request-access"');
    expect(html).toContain("https://github.com/JacobStephens2/nightloch");
  });

  it("sends www to the bare domain", async () => {
    const { get } = setup();
    const res = await get("https://www.nightloch.com/anything");
    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe("https://nightloch.com/");
  });

  it("emails the owner an access request they can reply to, and thanks the visitor", async () => {
    const { mail, request } = setup();
    const res = await request({ name: "Robin", email: " Robin@Example.org ", note: "I use a Mac with EverAccountable." });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Thanks");
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].to).toEqual([OWNER]);
    expect(mail.sent[0].cc).toEqual([]);
    expect(mail.sent[0].reply_to).toEqual(["robin@example.org"]);
    expect(mail.sent[0].subject).toContain("Robin");
    expect(mail.sent[0].text).toContain("robin@example.org");
    expect(mail.sent[0].text).toContain("I use a Mac with EverAccountable.");
  });

  it("refuses a request without a name or a valid email", async () => {
    const { mail, request } = setup();
    expect((await request({ name: "", email: "robin@example.org" })).status).toBe(400);
    expect((await request({ name: "Robin", email: "not-an-email" })).status).toBe(400);
    expect(mail.sent).toHaveLength(0);
  });

  it("quietly drops a request that fills the hidden field bots fill", async () => {
    const { mail, request } = setup();
    const res = await request({ name: "Bot", email: "bot@example.org", website: "http://spam.example" });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Thanks");
    expect(mail.sent).toHaveLength(0);
  });

  it("emails at most 20 requests a day, and one a day per address", async () => {
    const { clock, mail, request } = setup();
    await request({ name: "Robin", email: "robin@example.org" });
    await request({ name: "Robin", email: "robin@example.org" });
    expect(mail.sent).toHaveLength(1);
    for (let i = 0; i < 25; i++) await request({ name: `R${i}`, email: `r${i}@example.org` });
    expect(mail.sent).toHaveLength(20);
    clock.advanceSeconds(86_400 + 1);
    await request({ name: "Robin", email: "robin@example.org" });
    expect(mail.sent).toHaveLength(21);
  });

  it("serves none of the app on nightloch.com, and the app is unchanged", async () => {
    const { get } = setup();
    expect((await get("https://nightloch.com/dashboard")).status).toBe(404);
    expect((await get("https://nightloch.com/login")).status).toBe(404);
    const app = await get("https://app.nightloch.com/");
    expect(app.status).toBe(303);
    expect(app.headers.get("Location")).toBe("/dashboard");
  });
});
