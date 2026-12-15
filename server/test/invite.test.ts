import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Clock, EmailMessage, Env, MailSender } from "../src/types";
import { createWorker } from "../src/worker";

const T0 = Math.floor(Date.parse("2026-12-15T15:00:00Z") / 1000);
const MONITORED = "monitored@example.com";
const PARTNER = "partner@example.com";
const INVITEE = "new.partner@example.com";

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
      throw new Error("Resend API error 500");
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

function tokenFrom(message: EmailMessage, path: string): string {
  const match = message.text.match(new RegExp(`https://app\\.nightloch\\.com${path}\\?token=([0-9a-f]{64})`));
  expect(match).not.toBeNull();
  return match![1];
}

function setup() {
  const clock = new FakeClock(T0);
  const mail = new FakeMailSender();
  const worker = createWorker({ clock, mailSender: mail });
  const signIn = async (email: string) => {
    await worker.fetch(formPost("/login", { email }), workerEnv());
    const token = tokenFrom(mail.sent[mail.sent.length - 1], "/auth");
    const res = await worker.fetch(formPost("/auth", { token }), workerEnv());
    mail.sent.length = 0;
    return (res.headers.get("Set-Cookie") ?? "").split(";")[0];
  };
  const view = async (cookie: string) =>
    (await worker.fetch(new Request("https://app.nightloch.com/dashboard", { headers: { Cookie: cookie } }), workerEnv())).text();
  const invite = (cookie: string, name: string, email: string) =>
    worker.fetch(formPost("/dashboard/invite", { name, email }, cookie), workerEnv());
  const accept = (token: string) => worker.fetch(formPost("/invite", { token }), workerEnv());
  const partners = async () =>
    (await env.DB.prepare("SELECT name, email, active FROM partners ORDER BY id").all()).results;
  return { accept, clock, invite, mail, partners, signIn, view, worker };
}

describe("Inviting a Partner from the dashboard", () => {
  beforeAll(async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  });

  beforeEach(async () => {
    await env.DB.exec("DELETE FROM partners; DELETE FROM invitations; DELETE FROM sessions; DELETE FROM login_tokens;");
    await env.DB.prepare("INSERT INTO partners (name, email, is_primary, active) VALUES ('Logan', ?, 1, 1)").bind(PARTNER).run();
  });

  it("emails the invitee a link and tells the existing Partners, without adding anyone yet", async () => {
    const { invite, mail, partners, signIn, view } = setup();
    const me = await signIn(MONITORED);
    expect(await view(me)).toContain('action="/dashboard/invite"');

    const res = await invite(me, "Milan", " New.Partner@Example.com ");
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/dashboard");

    expect(mail.sent).toHaveLength(2);
    const [toPartners, toInvitee] = mail.sent;
    expect(toInvitee.to).toEqual([INVITEE]);
    expect(toInvitee.cc).toEqual([]);
    expect(toInvitee.subject).toContain("Partner");
    tokenFrom(toInvitee, "/invite");
    expect(toPartners.to).toEqual([PARTNER]);
    expect(toPartners.cc).toEqual([MONITORED]);
    expect(toPartners.text).toContain("Milan");
    expect(toPartners.text).toContain(INVITEE);

    expect(await partners()).toHaveLength(1);
    const page = await view(me);
    expect(page).toContain("Logan");
    expect(page).toContain("Milan");
    expect(page).toContain("Invited");
  });

  it("makes the invitee an active Partner who can sign in, once they accept, and tells the Partners", async () => {
    const { accept, invite, mail, partners, signIn, view, worker } = setup();
    const me = await signIn(MONITORED);
    await invite(me, "Milan", INVITEE);
    const token = tokenFrom(mail.sent[1], "/invite");
    mail.sent.length = 0;

    // Opening the link (as a mail scanner would) must not accept it.
    const landing = await worker.fetch(new Request(`https://app.nightloch.com/invite?token=${token}`), workerEnv());
    expect(landing.status).toBe(200);
    expect(await landing.text()).toContain('<form method="post" action="/invite">');
    expect(await partners()).toHaveLength(1);

    const res = await accept(token);
    expect(res.status).toBe(303);
    expect(res.headers.get("Location")).toBe("/dashboard");
    const cookie = (res.headers.get("Set-Cookie") ?? "").split(";")[0];
    expect(cookie).toMatch(/^nl_session=[0-9a-f]{64}$/);

    expect(await partners()).toEqual([
      { name: "Logan", email: PARTNER, active: 1 },
      { name: "Milan", email: INVITEE, active: 1 },
    ]);
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].to).toEqual([PARTNER, INVITEE]);
    expect(mail.sent[0].text).toContain("Milan");

    const page = await view(cookie);
    expect(page).toContain(`Signed in as ${INVITEE}`);
    expect(page).not.toContain('action="/dashboard/invite"');

    expect((await accept(token)).status).toBe(400);
    expect(await partners()).toHaveLength(2);
  });

  it("refuses an invitation link after 7 days", async () => {
    const { accept, clock, invite, mail, partners, signIn } = setup();
    await invite(await signIn(MONITORED), "Milan", INVITEE);
    const token = tokenFrom(mail.sent[1], "/invite");
    clock.advanceSeconds(7 * 86_400 + 1);
    expect((await accept(token)).status).toBe(400);
    expect(await partners()).toHaveLength(1);
  });

  it("lets only the Monitored User invite, and refuses their own address or an existing Partner", async () => {
    const { invite, mail, signIn, view } = setup();
    const logan = await signIn(PARTNER);
    expect(await view(logan)).not.toContain('action="/dashboard/invite"');
    expect((await invite(logan, "Milan", INVITEE)).status).toBe(403);
    expect((await invite("", "Milan", INVITEE)).headers.get("Location")).toBe("/login");

    const me = await signIn(MONITORED);
    for (const email of [MONITORED, PARTNER, "not-an-email"]) {
      expect((await invite(me, "Someone", email)).status).toBe(400);
    }
    expect((await invite(me, "", INVITEE)).status).toBe(400);
    expect(mail.sent).toHaveLength(0);
  });

  it("escapes the invitee's name on the dashboard", async () => {
    const { invite, signIn, view } = setup();
    const me = await signIn(MONITORED);
    await invite(me, "<b>Milan</b>", INVITEE);
    const page = await view(me);
    expect(page).toContain("&lt;b&gt;Milan&lt;/b&gt;");
    expect(page).not.toContain("<b>Milan</b>");
  });

  it("refuses a removed Partner, an existing one written differently, and variants of the Monitored User's address", async () => {
    const { invite, mail, signIn } = setup();
    await env.DB.exec("DELETE FROM partners");
    await env.DB.prepare("INSERT INTO partners (name, email, is_primary, active) VALUES ('P', 'Partner@Example.com ', 1, 1)").run();
    await env.DB.prepare("INSERT INTO partners (name, email, is_primary, active) VALUES ('Gone', 'gone@example.com', 0, 0)").run();
    const me = await signIn(MONITORED);
    for (const email of [PARTNER, "gone@example.com", "monitored+alt@example.com", "MONITORED@example.com"]) {
      expect((await invite(me, "Someone", email)).status).toBe(400);
    }
    expect(mail.sent).toHaveLength(0);
  });

  it("refuses to invite when there's no active Partner to tell", async () => {
    const { invite, mail, signIn } = setup();
    const me = await signIn(MONITORED);
    await env.DB.exec("UPDATE partners SET active = 0");
    expect((await invite(me, "Milan", INVITEE)).status).toBe(400);
    expect(mail.sent).toHaveLength(0);
  });

  it("sends no invitation when the Partners can't be told", async () => {
    const { invite, mail, signIn } = setup();
    const me = await signIn(MONITORED);
    mail.failNext = true;
    expect((await invite(me, "Milan", INVITEE)).status).toBe(503);
    expect(mail.sent).toHaveLength(0);
    const { results } = await env.DB.prepare("SELECT 1 FROM invitations").all();
    expect(results).toHaveLength(0);
  });

  it("adds nobody when the Partners can't be told of the acceptance, and the link still works after", async () => {
    const { accept, invite, mail, partners, signIn } = setup();
    await invite(await signIn(MONITORED), "Milan", INVITEE);
    const token = tokenFrom(mail.sent[1], "/invite");
    mail.failNext = true;
    expect((await accept(token)).status).toBe(503);
    expect(await partners()).toHaveLength(1);
    expect((await accept(token)).status).toBe(303);
    expect(await partners()).toHaveLength(2);
  });
});
