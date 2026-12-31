import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { EmailMessage } from "../src/types";
import { createWorker } from "../src/worker";

const APP = "https://app.nightloch.com";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.exec("DELETE FROM signups; DELETE FROM partners; DELETE FROM accounts WHERE id > 1; DELETE FROM access_requests; DELETE FROM invitations;");
});

function setup() {
  let now = Date.parse("2026-12-29T15:00:00Z");
  const sent: EmailMessage[] = [];
  let fail = false;
  const worker = createWorker({
    clock: { now: () => new Date(now) },
    mailSender: { async send(message) {
      if (fail) {
        fail = false;
        throw new Error("Mail unavailable");
      }
      sent.push(message);
    } },
  });
  function fetch(path: string, fields?: Record<string, string>, cookie?: string, ip = "192.0.2.1") {
    const headers = new Headers({ "CF-Connecting-IP": ip });
    if (cookie) headers.set("Cookie", cookie);
    return worker.fetch(new Request(new URL(path, APP), {
      method: fields ? "POST" : "GET", headers,
      body: fields && new URLSearchParams(fields), redirect: "manual",
    }), env);
  }
  async function signup(email: string) {
    expect((await fetch("/signup", { email })).status).toBe(200);
    const message = sent.at(-1)!;
    expect(message.to).toEqual([email.trim().toLowerCase()]);
    const link = message.text.match(/https:\/\/app\.nightloch\.com\/signup\?token=([a-f0-9]{64})/)!;
    const landing = await fetch(link[0]);
    expect(landing.headers.get("Referrer-Policy")).toBe("same-origin");
    expect(await landing.text()).toContain('action="/signup/confirm"');
    return () => fetch("/signup/confirm", { token: link[1] });
  }
  const tick = () => worker.scheduled({ cron: "* * * * *" } as ScheduledController, {
    ...env, OPERATOR_EMAIL: "operator@example.org",
  });
  return { fetch, signup, sent, tick, failNextEmail: () => { fail = true; }, advance: (seconds: number) => { now += seconds * 1000; } };
}

it("creates a private Dashboard for a Partner only on explicit confirmation, once", async () => {
  const { fetch, signup, sent } = setup();
  const email = "partner@example.org";
  await fetch("/login", { email: env.MONITORED_USER_EMAIL });
  const loginToken = sent.at(-1)!.text.match(/auth\?token=([a-f0-9]{64})/)![1];
  const owner = await fetch("/auth", { token: loginToken });
  const ownerCookie = owner.headers.get("Set-Cookie")!.split(";")[0];
  await fetch("/dashboard/invite", { name: "Robin", email }, ownerCookie);
  const invitation = sent.at(-1)!.text.match(/\/invite\?token=([a-f0-9]{64})/)!;
  expect((await fetch("/invite", { token: invitation[1] })).status).toBe(303);
  const beforeSignup = sent.length;
  const confirm = await signup(" Partner@Example.org ");
  await fetch("/login", { email });
  expect(sent).toHaveLength(beforeSignup + 2);
  const session = await confirm();
  expect(session.status).toBe(303);
  const dashboard = session.headers.get("Location")!;
  expect(dashboard).toMatch(/^\/accounts\/\d+\/dashboard$/);
  const cookie = session.headers.get("Set-Cookie")!.split(";")[0];
  expect(await (await fetch(dashboard, undefined, cookie)).text()).toContain(`Monitored User: ${email}`);
  expect((await fetch("/dashboard", undefined, cookie)).headers.get("Location")).toBe("/login");
  expect((await confirm()).status).toBe(400);
  await fetch("/login", { email });
  expect(sent).toHaveLength(beforeSignup + 4);
});

it("reserves only the last place under contention and reopens exactly seven days later", async () => {
  const { signup, fetch, sent, advance, tick } = setup();
  for (let i = 0; i < 9; i++) {
    expect((await (await signup(`owner${i}@example.net`))()).status).toBe(303);
  }
  advance(60);
  const first = await signup("first@example.org");
  const second = await signup("second@example.org");
  const results = await Promise.all([first(), second()]);
  expect(results.map(r => r.status).sort()).toEqual([303, 409]);
  expect(await results.find(r => r.status === 409)!.text()).toContain("https://nightloch.com/#request");

  expect(await (await fetch("/signup")).text()).toContain("https://nightloch.com/#request");
  const manual = "manual@example.org";
  await fetch("https://nightloch.com/request-access", { name: "Robin", email: manual });
  await fetch("/operator/login", { email: env.MONITORED_USER_EMAIL });
  const token = sent.at(-1)!.text.match(/operator\/auth\?token=([a-f0-9]{64})/)![1];
  const operator = await fetch("/operator/auth", { token });
  const cookie = operator.headers.get("Set-Cookie")!.split(";")[0];
  const path = "/operator/access-requests";
  const page = await (await fetch(path, undefined, cookie)).text();
  const id = page.match(/name="id" value="(\d+)"/)![1];
  expect((await fetch(path, { id }, cookie)).status).toBe(303);
  expect(sent.at(-1)?.to).toEqual([manual]);
  const link = sent.at(-1)!.text.match(/\/auth\?token=([a-f0-9]{64})/)!;
  const approved = await fetch("/auth", { token: link[1] });
  const manualCookie = approved.headers.get("Set-Cookie")!.split(";")[0];
  const dashboard = approved.headers.get("Location")!;
  expect(await (await fetch(dashboard, undefined, manualCookie)).text()).toContain("5 invitation attempts");

  for (let i = 0; i < 11; i++) await tick();
  const notices = sent.filter(m => m.subject === "Nightloch — New Account Created");
  expect(notices).toHaveLength(11);
  expect(notices.filter(m => m.text.includes(manual))).toHaveLength(1);

  advance(7 * 86400 - 61);
  expect((await (await signup("early@example.org"))()).status).toBe(409);
  advance(1);
  expect((await (await signup("next@example.org"))()).status).toBe(303);
});

it("expires links at 15 minutes, and an existing owner receives only a sign-in link", async () => {
  const { signup, fetch, advance, sent } = setup();
  const email = "owner@example.org";
  const expired = await signup(email);
  advance(900);
  expect((await expired()).status).toBe(400);
  await fetch("/login", { email });
  expect(sent).toHaveLength(1);
  const created = await (await signup(email))();
  expect(created.status).toBe(303);
  await fetch("/signup", { email: email.toUpperCase() });
  expect(sent.at(-1)?.text).toContain("/auth?token=");
  const token = sent.at(-1)!.text.split("?token=")[1].slice(0, 64);
  expect((await fetch("/auth", { token })).headers.get("Location")).toBe(created.headers.get("Location"));
});

it("limits signup mail by mailbox, source IP, and daily service volume", async () => {
  const { fetch, sent, advance } = setup();
  for (let i = 0; i < 4; i++) {
    await fetch("/signup", { email: `Robin+${i}@example.org` }, undefined, `192.0.2.${i}`);
  }
  expect(sent).toHaveLength(3);
  for (let i = 0; i < 16; i++) await fetch("/signup", { email: `person${i}@example.org` }, undefined, "192.0.2.8");
  expect(sent).toHaveLength(18);
  for (let i = 0; i < 23; i++) {
    await fetch("/signup", { email: `more${i}@example.org` }, undefined, `192.0.2.${20 + i}`);
  }
  expect(sent).toHaveLength(40);
  advance(86_400);
  await fetch("/signup", { email: "robin@example.org" });
  expect(sent).toHaveLength(41);
});

it("limits a new Account to five Partner Invitations in its first seven days, including resends", async () => {
  const { signup, fetch, sent, advance } = setup();
  const response = await (await signup("new@example.org"))();
  const invite = response.headers.get("Location") + "/invite";
  const cookie = response.headers.get("Set-Cookie")!.split(";")[0];
  const send = () => fetch(invite, { name: "Alex", email: "alex@example.org" }, cookie);
  for (let i = 0; i < 5; i++) expect((await send()).status).toBe(303);
  expect((await send()).status).toBe(429);
  expect(sent.filter(m => m.to.includes("alex@example.org"))).toHaveLength(5);
  advance(7 * 86_400);
  expect((await send()).status).toBe(303);
});

it("refuses an invalid address and lets someone retry after a delivery failure", async () => {
  const { fetch, signup, sent, failNextEmail } = setup();
  expect((await fetch("/signup")).headers.get("Referrer-Policy")).toBe("same-origin");
  expect((await fetch("/signup", { email: "invalid" })).status).toBe(400);
  failNextEmail();
  const email = "retry@example.org";
  expect((await fetch("/signup", { email })).status).toBe(503);
  expect(sent).toHaveLength(0);
  const a = await signup(email);
  const b = await signup(email.toUpperCase());
  const confirmations = await Promise.all([a(), b()]);
  expect(confirmations.filter(r => r.status === 303)).toHaveLength(1);
  await fetch("/login", { email });
  expect(sent).toHaveLength(3);
});

it("lets the Monitored User enroll only after the invited Partner accepts", async () => {
  const { signup, fetch, sent } = setup();
  const session = await (await signup("pat@example.org"))();
  const dashboard = session.headers.get("Location")!;
  const cookie = session.headers.get("Set-Cookie")!.split(";")[0];
  const code = () => fetch(dashboard + "/enrollment-code", {}, cookie);
  const view = async () => (await fetch(dashboard, undefined, cookie)).text();
  const buttons = (page: string) => [...page.matchAll(/<button type="submit">([^<]+)</g)].map((match) => match[1]);
  expect((await code()).status).toBe(400);
  const before = await view();
  expect(before).toContain("5 invitation attempts");
  expect(before).toContain("Invite a Partner first.");
  expect(buttons(before).slice(0, 2)).toEqual(["Sign out", "Invite as a Partner"]);
  expect(buttons(before)).not.toContain("Generate Enrollment Code");
  await fetch(dashboard + "/invite", { name: "Sam", email: "sam@example.org" }, cookie);
  const invitation = sent.at(-1)!.text.match(/\/invite\?token=([a-f0-9]{64})/)!;
  expect((await code()).status).toBe(400);
  const waiting = await view();
  expect(waiting).toContain("Waiting for a Partner to accept your Invitation.");
  expect(buttons(waiting)).not.toContain("Generate Enrollment Code");
  expect((await fetch("/invite", { token: invitation[1] })).status).toBe(303);
  const accepted = await view();
  expect(accepted).not.toContain("Waiting for a Partner");
  expect(buttons(accepted)).toContain("Generate Enrollment Code");
  expect(await (await code()).text()).toMatch(/<pre>[a-f0-9]{64}<\/pre>/);
});

it("emails the Operator once after signup, retrying an unavailable mail service", async () => {
  const { signup, tick, sent, failNextEmail, advance, fetch } = setup();
  const confirm = await signup("new@example.org");
  const notices = () => sent.filter(m => m.subject === "Nightloch — New Account Created");
  await tick();
  expect(notices()).toHaveLength(0);
  expect((await confirm()).status).toBe(303);
  failNextEmail();
  await tick();
  expect(notices()).toHaveLength(0);
  advance(360);
  await tick();
  await fetch("/signup", { email: "new@example.org" });
  await tick();
  expect(notices()).toHaveLength(1);
  expect(notices()[0].to).toEqual(["operator@example.org"]);
  expect(notices()[0].cc).toEqual([]);
  expect(notices()[0].text).toContain("new@example.org");
  expect(notices()[0].text).not.toContain("token=");
});
