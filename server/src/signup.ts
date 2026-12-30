import { FIRST_ACCOUNT_ID, mailbox, monitoredUserEmail, normalizeEmail, operatorEmail } from "./accounts";
import { AuthDeps, dashboardViewers, isValidEmail, LOGIN_TOKEN_TTL_SECONDS, sendSignInLink, startSession } from "./auth";
import { randomToken, sha256Hex, TOKEN_PATTERN } from "./crypto";
import { DEFAULT_FROM_EMAIL, EMAIL_DELIVERY_LEASE_SECONDS } from "./email";
import { htmlPage } from "./html";
import { Env, MailSender } from "./types";

const DAY = 86_400;
const HOUR = 3600;
const SIGNUP_WINDOW_SECONDS = 7 * DAY;
export const INVITATION_ATTEMPTS = 5;
const FIRST_WEEK = "id = ? AND created_at > ? AND invitation_attempts IS NOT NULL";
export const WEEKLY_LIMIT = 10;
const FORM_HEADERS = { "Referrer-Policy": "same-origin" };
const APP = "https://app.nightloch.com";

async function signupPage(db: D1Database, now: number): Promise<Response> {
  const count = await db.prepare("SELECT count(*) AS total FROM signups WHERE confirmed_at > ?")
    .bind(now - SIGNUP_WINDOW_SECONDS).first<number>("total");
  if (count !== null && count >= WEEKLY_LIMIT) {
    return htmlPage("Beta full", `<h1>All beta spots are taken for now</h1>
<p>Places reopen seven days after each signup. You can also <a href="https://nightloch.com/#request">request access from the Operator</a>.</p>
<p>Already have an account? <a href="/login">Sign in</a>.</p>`);
  }
  return signupForm();
}

function signupForm(problem = ""): Response {
  return htmlPage("Create an account", `<h1>Create your Nightloch account</h1>
<p>The beta is free. No card required. We accept ${WEEKLY_LIMIT} new accounts every seven days.</p>
${problem ? `<p role="alert">${problem}</p>` : ""}
<form method="post" action="/signup">
  <input type="email" aria-label="Email address" name="email" autocomplete="email" required maxlength="254" placeholder="you@example.com">
  <button type="submit">Email me a link</button>
</form>
<p>Already have an account or a Partner invitation? <a href="/login">Sign in</a> or use your invitation link.</p>
<p><a href="https://nightloch.com/privacy">Privacy</a></p>`, problem ? 400 : 200, FORM_HEADERS);
}

async function requestSignup(request: Request, env: Env, deps: AuthDeps): Promise<Response> {
  const form = await request.formData();
  const email = normalizeEmail(String(form.get("email") ?? ""));
  if (email.length > 254 || !isValidEmail(email)) return signupForm("Enter a valid email address.");

  const token = randomToken();
  const hash = await sha256Hex(token);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const queued = await env.DB.prepare(
    `INSERT INTO signups (token_hash, email, requested_at, mailbox_hash, ip_hash)
     SELECT ?1, ?2, ?3, ?4, ?5
     WHERE (SELECT count(*) FROM signups WHERE requested_at > ?3 - ${DAY}) < 40
       AND (SELECT count(*) FROM signups WHERE requested_at > ?3 - ${HOUR} AND mailbox_hash = ?4) < 3
       AND (SELECT count(*) FROM signups WHERE requested_at > ?3 - ${HOUR} AND ip_hash = ?5) < 15`
  ).bind(hash, email, deps.nowSec, await sha256Hex(mailbox(email)), await sha256Hex(ip)).run();
  const checkEmail = htmlPage("Check your email", `<h1>Check your email</h1>
<p>Use the link to create your account or sign in if you already have one. If it doesn't arrive, check spam or try again later.</p>`);
  if (!queued.meta.changes) return checkEmail;

  try {
    const owner = (await dashboardViewers(env, email)).find(viewer => viewer.isMonitoredUser);
    if (owner) {
      await sendSignInLink(env, deps, APP, owner.accountId, email, "your Nightloch dashboard");
    } else {
      await deps.operatorMailSender.send({
        from: env.FROM_EMAIL || DEFAULT_FROM_EMAIL, to: [email], cc: [],
        subject: "Confirm your Nightloch account",
        text: `Open this link and press Create my account to join the free beta:\n\n${APP}/signup?token=${token}\n\nThe link works once and expires in ${LOGIN_TOKEN_TTL_SECONDS / 60} minutes. If you didn't ask for it, ignore this email.`,
      });
    }
  } catch {
    await env.DB.prepare("UPDATE signups SET email = NULL WHERE token_hash = ?").bind(hash).run();
    return htmlPage("Email unavailable", '<h1>We could not send the link</h1><p><a href="/signup">Try again later</a>.</p>', 503);
  }
  return checkEmail;
}

function invalidLink(): Response {
  return htmlPage("Link unavailable", '<h1>That link expired or was already used</h1><p><a href="/signup">Request a new link</a>.</p>', 400);
}

async function confirmSignup(token: string, env: Env, now: number): Promise<Response> {
  if (!TOKEN_PATTERN.test(token)) return invalidLink();
  await monitoredUserEmail(env, FIRST_ACCOUNT_ID);
  const hash = await sha256Hex(token);
  // Serialize the cap check and creation with Operator approvals and competing confirmations.
  const [created, consumed] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO accounts (monitored_user_email, created_at, signup_notice_due_at)
       SELECT email, ?1, ?1 FROM signups WHERE token_hash = ?2 AND requested_at > ?3 AND email IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM accounts WHERE monitored_user_email = signups.email COLLATE NOCASE)
         AND (SELECT count(*) FROM signups WHERE confirmed_at > ?4) < ?5
       RETURNING id, monitored_user_email`
    ).bind(now, hash, now - LOGIN_TOKEN_TTL_SECONDS, now - SIGNUP_WINDOW_SECONDS, WEEKLY_LIMIT),
    env.DB.prepare(
      `UPDATE signups SET email = NULL,
         confirmed_at = CASE WHEN changes() = 1 THEN ?1 END
       WHERE token_hash = ?2 AND requested_at > ?3 AND email IS NOT NULL`
    ).bind(now, hash, now - LOGIN_TOKEN_TTL_SECONDS),
  ]);
  const account = created.results[0] as { id: number; monitored_user_email: string } | undefined;
  if (account) return startSession(env, account.id, account.monitored_user_email, now);
  if (!consumed.meta.changes) return invalidLink();
  return htmlPage("Signup unavailable", `<h1>We couldn't create an account</h1>
<p>If you already have one, <a href="/login">sign in</a>. If this week's places filled up, try later or
<a href="https://nightloch.com/#request">request access from the Operator</a>.</p>`, 409);
}

export async function handleSignup(request: Request, env: Env, deps: AuthDeps): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "POST" && request.headers.has("Origin") && request.headers.get("Origin") !== url.origin) {
    return new Response(null, { status: 403 });
  }
  if (url.pathname === "/signup/confirm" && request.method === "POST") {
    const form = await request.formData();
    return confirmSignup(String(form.get("token") ?? ""), env, deps.nowSec);
  }
  if (url.pathname === "/signup") {
    if (request.method === "POST") return requestSignup(request, env, deps);
    if (request.method === "GET") {
      const token = url.searchParams.get("token");
      if (token === null) return signupPage(env.DB, deps.nowSec);
      if (!TOKEN_PATTERN.test(token)) return invalidLink();
      return htmlPage("Confirm signup", `<h1>Join the free Nightloch beta</h1>
<form method="post" action="/signup/confirm">
  <input type="hidden" name="token" value="${token}">
  <button type="submit">Create my account</button>
</form>`, 200, FORM_HEADERS);
    }
  }
  return new Response(null, { status: 405 });
}

/** Clear verification details and keep only the counters still needed for abuse limits. */
export async function pruneSignups(db: D1Database, nowSec: number): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM signups WHERE confirmed_at IS NULL AND requested_at <= ?").bind(nowSec - DAY),
    db.prepare("DELETE FROM signups WHERE confirmed_at <= ?").bind(nowSec - SIGNUP_WINDOW_SECONDS),
    db.prepare("UPDATE signups SET email = NULL WHERE email IS NOT NULL AND requested_at <= ?").bind(nowSec - LOGIN_TOKEN_TTL_SECONDS),
    db.prepare("UPDATE signups SET mailbox_hash = NULL, ip_hash = NULL WHERE ip_hash IS NOT NULL AND requested_at <= ?").bind(nowSec - HOUR),
  ]);
}

export async function hasInvitationLimit(db: D1Database, accountId: number, now: number): Promise<boolean> {
  const row = await db.prepare(`SELECT 1 FROM accounts WHERE ${FIRST_WEEK}`)
    .bind(accountId, now - SIGNUP_WINDOW_SECONDS).first();
  return row !== null;
}

export async function reserveInvitation(db: D1Database, accountId: number, now: number): Promise<boolean> {
  // Count resends too, before any roster notifications or delivery.
  const attempts = await db.prepare(
    `UPDATE accounts SET invitation_attempts = invitation_attempts + 1
     WHERE ${FIRST_WEEK} RETURNING invitation_attempts`
  ).bind(accountId, now - SIGNUP_WINDOW_SECONDS).first<number>("invitation_attempts");
  return attempts === null || attempts <= INVITATION_ATTEMPTS;
}

/** Claim one notice per tick. Mail failures leave it due after the lease expires. */
export async function sendSignupNotice(env: Env, sender: MailSender, now: number): Promise<void> {
  const account = await env.DB.prepare(
    `UPDATE accounts SET signup_notice_due_at = ?
     WHERE id = (SELECT id FROM accounts WHERE signup_notice_due_at <= ? ORDER BY signup_notice_due_at, id LIMIT 1)
     RETURNING id, monitored_user_email, created_at`
  ).bind(now + EMAIL_DELIVERY_LEASE_SECONDS, now).first<{ id: number; monitored_user_email: string; created_at: number }>();
  if (!account) return;

  const recipient = await operatorEmail(env);
  if (!recipient) throw new Error("No Operator email configured");
  // Send outside Account Email History so the address is private to the Operator.
  await sender.send({
    from: env.FROM_EMAIL || DEFAULT_FROM_EMAIL,
    to: [recipient],
    cc: [],
    subject: "Nightloch — New Account Created",
    text: `A new account was created on Nightloch.\n\nEmail: ${account.monitored_user_email}\nDate: ${new Date(account.created_at * 1000).toISOString()}`,
  }, `nightloch-signup-${account.id}`);
  await env.DB.prepare("UPDATE accounts SET signup_notice_due_at = NULL WHERE id = ?").bind(account.id).run();
}
