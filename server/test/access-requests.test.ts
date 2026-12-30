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
  await env.DB.prepare("UPDATE accounts SET monitored_user_email = ? WHERE id = 1").bind(MONITORED_USER).run();
  await env.DB.prepare("INSERT INTO partners (name, email) VALUES ('Partner', ?)").bind(PARTNER).run();
});

it("keeps the Operator sign-in heading as plain text before and after requesting a link", async () => {
  const { fetch } = setup();
  const form = await fetch("/operator/login");
  const confirmation = await fetch("/operator/login", { email: OPERATOR });

  expect(form.status).toBe(200);
  expect(await form.text()).toContain("<h1>Operator sign-in</h1>");
  expect(confirmation.status).toBe(200);
  expect(await confirmation.text()).toContain("<h1>Operator sign-in</h1>");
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

it("lets a newly approved Account invite its first Partner and requires acceptance before issuing an Enrollment Code", async () => {
  const { fetch, openLink, sent, signIn } = setup();
  const email = "robin@example.org";
  const invitee = "alex@example.org";
  expect((await fetch("https://nightloch.com/request-access", { name: "Robin", email })).status).toBe(200);
  const operator = await signIn(OPERATOR, "/operator/login");
  const id = approvalId(await (await fetch(REQUESTS, undefined, operator)).text());
  expect((await fetch(REQUESTS, { id }, operator)).status).toBe(303);
  const signedIn = await openLink(sent.at(-1)!);
  expect(signedIn.status).toBe(303);
  const dashboard = signedIn.headers.get("Location")!;
  const cookie = signedIn.headers.get("Set-Cookie")!.split(";")[0];
  const enrollmentCode = () => fetch(`${dashboard}/enrollment-code`, {}, cookie);
  expect((await enrollmentCode()).status).toBe(400);

  const invitationStart = sent.length;
  expect((await fetch(`${dashboard}/invite`, { name: "Alex", email: invitee }, cookie)).status).toBe(303);
  const invitations = sent.slice(invitationStart);
  expect(invitations.map(({ to, cc }) => ({ to, cc }))).toEqual([{ to: [invitee], cc: [] }]);
  const token = invitations[0].text.match(/\/invite\?token=([a-f0-9]{64})/)?.[1];
  expect(token).toBeDefined();
  expect((await fetch(`/invite?token=${token}`)).status).toBe(200);
  expect((await enrollmentCode()).status).toBe(400);

  expect((await fetch("/invite", { token: token! })).status).toBe(303);
  expect(sent.slice(invitationStart + 1)).toMatchObject([
    { to: [invitee], cc: [email], subject: "Nightloch: Alex is now a Partner" },
  ]);
  const code = await enrollmentCode();
  expect(code.status).toBe(200);
  expect(await code.text()).toMatch(/<pre>[a-f0-9]{64}<\/pre>/);

  const nextStart = sent.length;
  const nextInvitee = "sam@example.org";
  expect((await fetch(`${dashboard}/invite`, { name: "Sam", email: nextInvitee }, cookie)).status).toBe(303);
  expect(sent.slice(nextStart)).toMatchObject([
    { to: [invitee], cc: [email], subject: "Nightloch: Sam was invited as a Partner" },
    { to: [nextInvitee], cc: [], subject: "You're invited to be a Nightloch Partner" },
  ]);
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

it.each([
  { stored: "\tRobin@Example.org\t", firstAccount: true, email: "robin@example.org" },
  { stored: "\tRobin@Example.org\n", firstAccount: false, email: "robin@example.org" },
  { stored: "Élodie@example.org", firstAccount: false, email: "élodie@example.org" },
])("recognizes the legacy Monitored User address $stored during approval", async ({ stored, firstAccount, email }) => {
  const { fetch, sent, signIn } = setup();
  expect((await fetch("https://nightloch.com/request-access", { name: "Robin", email })).status).toBe(200);
  const operator = await signIn(OPERATOR, "/operator/login");
  const id = approvalId(await (await fetch(REQUESTS, undefined, operator)).text());

  if (firstAccount) {
    await env.DB.prepare("UPDATE accounts SET monitored_user_email = ? WHERE id = 1").bind(stored).run();
  } else {
    await env.DB.prepare("INSERT INTO accounts (monitored_user_email, created_at) VALUES (?, 1)").bind(stored).run();
  }
  await signIn(email);
  expect(sent.filter((message) => message.to.includes(email))).toHaveLength(1);

  const page = await (await fetch(REQUESTS, undefined, operator)).text();
  expect(page).toContain("Already has an Account");
  expect(page).not.toContain('name="id"');

  const before = sent.length;
  expect((await fetch(REQUESTS, { id }, operator)).status).toBe(303);
  expect(sent).toHaveLength(before);
  await fetch("/login", { email });
  expect(sent.slice(before)).toHaveLength(1);
});

it("keeps a separate Operator's sign-in email out of Account #1 Email History", async () => {
  const { fetch, signIn } = setup();
  const partner = await signIn(PARTNER);
  await signIn(OPERATOR, "/operator/login");
  const history = await fetch("/dashboard/emails", undefined, partner);
  expect(history.status).toBe(200);
  const page = await history.text();
  expect(page).toContain(PARTNER);
  expect(page).not.toContain("Nightloch&#39;s Access Requests");
  expect(page).not.toContain(OPERATOR);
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

async function sendInvitationWhileFirstPartnerJoins(name: string, email: string) {
  let joinBeforeSave: (() => Promise<Response>) | undefined;
  let accepted: Response | undefined;
  // Pause the real D1 batch to order the concurrent Worker requests deterministically.
  const DB = new Proxy(env.DB, {
    get(db, key) {
      if (key === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          if (joinBeforeSave) {
            const join = joinBeforeSave;
            joinBeforeSave = undefined;
            accepted = await join();
          }
          return db.batch(statements);
        };
      }
      const value = Reflect.get(db, key, db);
      return typeof value === "function" ? value.bind(db) : value;
    },
  });
  const { fetch, openLink, sent, signIn } = setup({ DB });
  await fetch("https://nightloch.com/request-access", { name: "Robin", email: "robin@example.org" });
  const operator = await signIn(OPERATOR, "/operator/login");
  const id = approvalId(await (await fetch(REQUESTS, undefined, operator)).text());
  expect((await fetch(REQUESTS, { id }, operator)).status).toBe(303);
  const signedIn = await openLink(sent.at(-1)!);
  const dashboard = signedIn.headers.get("Location")!;
  const cookie = signedIn.headers.get("Set-Cookie")!.split(";")[0];
  const alex = "alex@example.org";
  expect((await fetch(dashboard + "/invite", { name: "Alex", email: alex }, cookie)).status).toBe(303);
  const token = sent.at(-1)!.text.match(/\/invite\?token=([a-f0-9]{64})/)![1];

  joinBeforeSave = () => fetch("/invite", { token });
  const nextStart = sent.length;
  const response = await fetch(dashboard + "/invite", { name, email }, cookie);
  expect(accepted?.status).toBe(303);
  return { response, messages: sent.slice(nextStart) };
}

it("notifies the first Partner before delivering an Invitation created as they join", async () => {
  const { response, messages } = await sendInvitationWhileFirstPartnerJoins("Sam", "sam@example.org");
  expect(response.status).toBe(303);
  expect(messages).toMatchObject([
    { to: ["alex@example.org"], subject: "Nightloch: Alex is now a Partner" },
    { to: ["alex@example.org"], subject: "Nightloch: Sam was invited as a Partner" },
    { to: ["sam@example.org"], subject: "You're invited to be a Nightloch Partner" },
  ]);
});

it("refuses a resend when the original invitee joins before it is saved", async () => {
  const { response, messages } = await sendInvitationWhileFirstPartnerJoins("Alex", "alex@example.org");
  expect(messages.map(({ subject }) => subject)).toEqual(["Nightloch: Alex is now a Partner"]);
  expect(response.status).toBe(400);
});

it("refuses an address alias when the original invitee joins before it is saved", async () => {
  const { response, messages } = await sendInvitationWhileFirstPartnerJoins("Alex", "alex+tag@example.org");
  expect(messages.map(({ subject }) => subject)).toEqual(["Nightloch: Alex is now a Partner"]);
  expect(response.status).toBe(400);
});
