import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { EmailMessage, Env } from "../src/types";
import { createWorker } from "../src/worker";

const APP = "https://app.nightloch.com";
const REQUESTS = "/operator/access-requests";
const OPERATOR = "operator@example.net";
const MONITORED_USER = "monitored@example.com";
const PARTNER = "partner@example.net";

function setup(overrides: Partial<Env> = {}) {
  const sent: EmailMessage[] = [];
  let nextFailure: string | undefined;
  const worker = createWorker({
    mailSender: {
      async send(message) {
        if (nextFailure) {
          const failure = nextFailure;
          nextFailure = undefined;
          throw new Error(failure);
        }
        sent.push(message);
      },
    },
  });
  const bindings = { ...env, OPERATOR_EMAIL: " Operator@Example.net ", ...overrides };
  function fetch(url: string, fields?: Record<string, string>, cookie?: string) {
    const headers = new Headers();
    if (cookie) headers.set("Cookie", cookie);
    return worker.fetch(new Request(new URL(url, APP), {
      method: fields ? "POST" : "GET",
      headers,
      body: fields && new URLSearchParams(fields),
      redirect: "manual",
    }), bindings);
  }
  async function openLink(message: EmailMessage) {
    const link = message.text.match(/https:\/\/\S+\/(?:operator\/)?auth\?token=([a-f0-9]{64})/);
    expect(link).not.toBeNull();
    expect((await fetch(link![0])).status).toBe(200);
    return fetch(new URL(link![0]).pathname, { token: link![1] });
  }
  async function signIn(email: string, path = "/login") {
    expect((await fetch(path, { email })).status).toBe(200);
    expect(sent.at(-1)?.to).toEqual([email]);
    const response = await openLink(sent.at(-1)!);
    expect(response.status).toBe(303);
    return response.headers.get("Set-Cookie")!.split(";")[0];
  }
  return { fetch, openLink, sent, signIn, failNextEmail: (message: string) => { nextFailure = message; } };
}

function approvalId(page: string): string {
  const id = page.match(/name="id" value="(\d+)"/)?.[1];
  expect(id).toBeDefined();
  return id!;
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.exec("DELETE FROM access_requests; DELETE FROM sent_emails; DELETE FROM sessions; DELETE FROM login_tokens; DELETE FROM partners; DELETE FROM accounts WHERE id > 1;");
  await env.DB.prepare("INSERT INTO partners (name, email) VALUES ('Partner', ?)").bind(PARTNER).run();
});

it("shows Access Requests only to the configured Operator", async () => {
  const { fetch, sent, signIn } = setup();
  await fetch("https://nightloch.com/request-access", { name: "Robin", email: "robin@example.org" });

  expect((await fetch(REQUESTS)).headers.get("Location")).toBe("/operator/login");
  for (const email of [MONITORED_USER, PARTNER]) {
    const cookie = await signIn(email);
    expect((await fetch(REQUESTS, undefined, cookie)).headers.get("Location")).toBe("/operator/login");
    expect((await fetch(REQUESTS, { id: "1" }, cookie)).status).toBe(403);
  }
  const beforeOperatorLogin = sent.length;
  await fetch("/operator/login", { email: PARTNER });
  expect(sent).toHaveLength(beforeOperatorLogin);
  expect((await fetch("https://nightloch.com" + REQUESTS)).status).toBe(404);

  const operator = await signIn(OPERATOR, "/operator/login");
  const list = await fetch(REQUESTS, undefined, operator);
  expect(list.status).toBe(200);
  expect(await list.text()).toContain("robin@example.org");
  expect((await fetch("/dashboard", undefined, operator)).headers.get("Location")).toBe("/login");
});

it("approves an Access Request once and opens the new Monitored User's empty Dashboard", async () => {
  const { fetch, openLink, sent, signIn } = setup();
  const email = "robin@example.org";
  expect((await fetch("https://nightloch.com/request-access", {
    name: "Robin <Example>", email, note: "<b>New Mac</b>",
  })).status).toBe(200);
  expect(sent[0].to).toEqual([OPERATOR]);

  // Sending the public form alone grants no access.
  await fetch("/login", { email });
  expect(sent).toHaveLength(1);

  const operator = await signIn(OPERATOR, "/operator/login");
  const list = await (await fetch(REQUESTS, undefined, operator)).text();
  expect(list).toContain("Robin &lt;Example&gt;");
  expect(list).toContain("&lt;b&gt;New Mac&lt;/b&gt;");
  const id = approvalId(list);
  await Promise.all([fetch(REQUESTS, { id }, operator), fetch(REQUESTS, { id }, operator)]);
  const approved = await (await fetch(REQUESTS, undefined, operator)).text();
  expect(approved).toContain("Sign-in link sent");
  expect(approved).not.toContain('name="id"');

  const links = sent.filter((message) => message.to.includes(email));
  expect(links).toHaveLength(1);
  const signedIn = await openLink(links[0]);
  expect(signedIn.status).toBe(303);
  const dashboard = signedIn.headers.get("Location")!;
  expect(dashboard).toMatch(/^\/accounts\/[1-9]\d*\/dashboard$/);
  expect(dashboard).not.toBe("/accounts/1/dashboard");
  const cookie = signedIn.headers.get("Set-Cookie")!.split(";")[0];
  const page = await fetch(dashboard, undefined, cookie);
  expect(page.status).toBe(200);
  const empty = await page.text();
  expect(empty).toContain(`Monitored User: ${email}`);
  expect(empty).toContain("Nothing recorded.");
  expect(empty).toContain("No Heartbeats yet.");
  expect(empty).not.toContain(PARTNER);
  expect((await fetch("/dashboard", undefined, cookie)).headers.get("Location")).toBe("/login");
});

it("retries a failed approval email without creating another Account", async () => {
  const { fetch, failNextEmail, sent, signIn } = setup();
  const email = "robin@example.org";
  await fetch("https://nightloch.com/request-access", { name: "Robin", email });
  const operator = await signIn(OPERATOR, "/operator/login");
  const id = approvalId(await (await fetch(REQUESTS, undefined, operator)).text());

  failNextEmail("Temporarily unavailable");
  const failed = await fetch(REQUESTS, { id }, operator);
  expect(failed.status).toBe(503);
  expect(await failed.text()).toContain("Retry sign-in email");
  expect((await fetch(REQUESTS, { id }, operator)).headers.get("Location")).toBe(REQUESTS);
  expect(sent.filter((message) => message.to.includes(email))).toHaveLength(1);

  // Ordinary sign-in sends a link for every Account this address belongs to.
  const start = sent.length;
  await fetch("/login", { email });
  expect(sent.slice(start)).toHaveLength(1);
});

it("uses Account #1's Monitored User as the Operator when no separate address is configured", async () => {
  const { fetch, openLink, sent, signIn } = setup({ OPERATOR_EMAIL: undefined });
  const operator = await signIn(MONITORED_USER, "/operator/login");
  const page = await fetch(REQUESTS, undefined, operator);
  expect(await page.text()).toContain("No recent Access Requests.");

  const repeated = await openLink(sent.at(-1)!);
  expect(repeated.status).toBe(400);
  expect(await repeated.text()).toContain('href="/operator/login"');
  expect((await fetch("/operator/logout", {}, operator)).headers.get("Location")).toBe("/operator/login");
  expect((await fetch(REQUESTS, undefined, operator)).headers.get("Location")).toBe("/operator/login");
});

it("keeps Access Request details out of a Partner's Email History even when the provider echoes them", async () => {
  const { fetch, failNextEmail, sent, signIn } = setup();
  const fields = { name: "Robin", email: "robin@example.org", note: "Private setup details" };
  failNextEmail(`Resend rejected ${fields.name} <${fields.email}>: ${fields.note}`);
  expect((await fetch("https://nightloch.com/request-access", fields)).status).toBe(503);
  expect((await fetch("https://nightloch.com/request-access", fields)).status).toBe(200);
  expect(sent[0].to).toEqual([OPERATOR]);

  const partner = await signIn(PARTNER);
  const history = await (await fetch("/dashboard/emails", undefined, partner)).text();
  expect(history).toContain("Nightloch access request");
  expect(history).toContain("Failed");
  for (const value of Object.values(fields)) expect(history).not.toContain(value);
});
