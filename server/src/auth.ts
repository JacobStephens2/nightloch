import { accountPath, FIRST_ACCOUNT_ID, monitoredUserEmail, normalizeEmail } from "./accounts";
import { randomToken, sha256Hex, TOKEN_PATTERN } from "./crypto";
import { DEFAULT_FROM_EMAIL, MailSenderForAccount } from "./email";
import { escapeHtml, htmlPage, redirect } from "./html";
import { Env } from "./types";

export const LOGIN_TOKEN_TTL_SECONDS = 15 * 60;
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
export const SIGN_IN_FORM_PATH = "/login?new=1";
const LOGIN_TOKEN_TTL_MINUTES = LOGIN_TOKEN_TTL_SECONDS / 60;

export interface AuthDeps {
  nowSec: number;
  mailSenderFor: MailSenderForAccount;
}

export function signInPath(accountId: number): string {
  return accountId === FIRST_ACCOUNT_ID ? "/login" : SIGN_IN_FORM_PATH;
}

function sessionCookieName(accountId: number): string {
  return accountId === FIRST_ACCOUNT_ID ? "nl_session" : `nl_session_${accountId}`;
}

function sessionCookie(accountId: number, value: string, maxAgeSeconds: number): string {
  return `${sessionCookieName(accountId)}=${value}; HttpOnly; Secure; SameSite=Lax; Path=${accountPath(accountId, "/")}; Max-Age=${maxAgeSeconds}`;
}

const EMAIL_PATTERN = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

/** A plausible address: something@domain.tld, with no spaces or markup characters. */
export function isValidEmail(email: string): boolean {
  return EMAIL_PATTERN.test(email);
}

interface SignInAccount {
  id: number;
  monitored_user_email: string;
}

function sessionTokenFrom(request: Request, accountId: number): string | null {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === sessionCookieName(accountId)) {
      const value = rest.join("=");
      return TOKEN_PATTERN.test(value) ? value : null;
    }
  }
  return null;
}

export interface DashboardViewer {
  accountId: number;
  email: string;
  monitoredUserEmail: string;
  isMonitoredUser: boolean;
  partnerName: string | null;
}

async function dashboardViewer(env: Env, accountId: number, email: string): Promise<DashboardViewer | null> {
  const monitored = await monitoredUserEmail(env, accountId);
  if (monitored && email === monitored) {
    // The Monitored User cannot mark an Episode as Talked About, even with a Partner row (ADR 0004).
    return { accountId, email, monitoredUserEmail: monitored, isMonitoredUser: true, partnerName: null };
  }
  const { results } = await env.DB.prepare(
    `SELECT partners.name, partners.email FROM partners JOIN accounts ON accounts.id = partners.account_id
     WHERE partners.account_id = ? AND active = 1 ORDER BY is_primary DESC, partners.id`
  ).bind(accountId).all<{ name: string; email: string }>();
  const partner = results.find((p) => normalizeEmail(p.email) === email);
  if (!partner || !email) return null;
  return { accountId, email, monitoredUserEmail: monitored, isMonitoredUser: false, partnerName: monitored ? partner.name : null };
}

/** A Partner removed since sign-in loses access to that Account at once. */
export async function currentViewer(
  request: Request, env: Env, accountId: number, nowSec: number
): Promise<DashboardViewer | null> {
  const token = sessionTokenFrom(request, accountId);
  if (!token) return null;
  const row = await env.DB.prepare("SELECT email FROM sessions WHERE session_hash = ? AND account_id = ? AND expires_at > ?")
    .bind(await sha256Hex(token), accountId, nowSec)
    .first<{ email: string }>();
  return row ? dashboardViewer(env, accountId, row.email) : null;
}

export function loginForm(message = ""): Response {
  return htmlPage(
    "Sign in",
    `<h1>Nightloch</h1>
<p>Partners and Monitored Users can sign in with an emailed link.</p>
${message ? `<p class="note">${escapeHtml(message)}</p>` : ""}
<form method="post" action="/login">
  <input type="email" name="email" required placeholder="you@example.com" autocomplete="email">
  <button type="submit">Email me a link</button>
</form>`
  );
}

export async function handleLoginRequest(request: Request, env: Env, deps: AuthDeps): Promise<Response> {
  const form = await request.formData();
  const email = normalizeEmail(String(form.get("email") ?? ""));

  if (email) {
    await monitoredUserEmail(env, FIRST_ACCOUNT_ID);
    const [{ results: accounts }, { results: partners }] = await Promise.all([
      env.DB.prepare("SELECT id, monitored_user_email FROM accounts ORDER BY id").all<SignInAccount>(),
      env.DB.prepare("SELECT account_id, email FROM partners WHERE active = 1").all<{ account_id: number; email: string }>(),
    ]);
    // Account #1 can contain addresses entered by hand before invitations normalized them.
    const partnerAccounts = new Set(partners.filter((p) => normalizeEmail(p.email) === email).map((p) => p.account_id));
    const origin = new URL(request.url).origin;
    for (const account of accounts) {
      const monitored = normalizeEmail(account.monitored_user_email);
      if (monitored !== email && !partnerAccounts.has(account.id)) continue;
      const token = randomToken();
      await env.DB.prepare(
        "INSERT INTO login_tokens (token_hash, account_id, email, created_at, expires_at) VALUES (?, ?, ?, ?, ?)"
      )
        .bind(await sha256Hex(token), account.id, email, deps.nowSec, deps.nowSec + LOGIN_TOKEN_TTL_SECONDS)
        .run();

      const dashboard = monitored ? `the Nightloch dashboard for ${monitored}` : "the Nightloch dashboard";
      try {
        await deps.mailSenderFor(account.id).send({
          from: env.FROM_EMAIL || DEFAULT_FROM_EMAIL,
          to: [email],
          cc: [],
          subject: "Your Nightloch sign-in link",
          text: `Sign in to ${dashboard}:\n\n${origin}/auth?token=${token}\n\nThe link works once and expires in ${LOGIN_TOKEN_TTL_MINUTES} minutes. If you didn't ask for it, you can ignore this email.`,
        });
      } catch (err) {
        console.error("could not send a sign-in link", err);
      }
    }
  }

  // Same response either way, so the form doesn't reveal who is registered.
  return loginForm(
    `If that address belongs to a Nightloch Partner or Monitored User, a sign-in link is on its way for each Account. Each link works once, for ${LOGIN_TOKEN_TTL_MINUTES} minutes.`
  );
}

/** GET /auth only shows a button, so mail scanners that open links can't use up the token. */
export function authLanding(token: string): Response {
  if (!TOKEN_PATTERN.test(token)) {
    return htmlPage("Link not valid", `<h1>That link isn't valid</h1><p><a href="${SIGN_IN_FORM_PATH}">Request a new one</a>.</p>`, 400);
  }
  return htmlPage(
    "Sign in",
    `<h1>Nightloch</h1>
<form method="post" action="/auth">
  <input type="hidden" name="token" value="${escapeHtml(token)}">
  <button type="submit">Sign in to the dashboard</button>
</form>`
  );
}

export async function handleAuth(request: Request, env: Env, deps: AuthDeps): Promise<Response> {
  const form = await request.formData();
  const token = String(form.get("token") ?? "");
  const invalid = htmlPage(
    "Link expired",
    `<h1>That link has expired or was already used</h1><p><a href="${SIGN_IN_FORM_PATH}">Request a new one</a>.</p>`,
    400
  );
  if (!TOKEN_PATTERN.test(token)) return invalid;

  // Consume atomically so a link works exactly once.
  const row = await env.DB.prepare(
    `UPDATE login_tokens SET used_at = ?
     WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?
     RETURNING account_id, email`
  )
    .bind(deps.nowSec, await sha256Hex(token), deps.nowSec)
    .first<{ account_id: number; email: string }>();
  if (!row || !(await dashboardViewer(env, row.account_id, row.email))) return invalid;

  return startSession(env, row.account_id, row.email, deps.nowSec);
}

/** Signs the address in and sends it to the dashboard. */
export async function startSession(env: Env, accountId: number, email: string, nowSec: number): Promise<Response> {
  const session = randomToken();
  await env.DB.prepare("INSERT INTO sessions (session_hash, account_id, email, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256Hex(session), accountId, email, nowSec, nowSec + SESSION_TTL_SECONDS)
    .run();

  return redirect(accountPath(accountId, "/dashboard"), { "Set-Cookie": sessionCookie(accountId, session, SESSION_TTL_SECONDS) });
}

export async function handleLogout(request: Request, env: Env, accountId: number): Promise<Response> {
  const token = sessionTokenFrom(request, accountId);
  if (token) {
    await env.DB.prepare("DELETE FROM sessions WHERE session_hash = ? AND account_id = ?").bind(await sha256Hex(token), accountId).run();
  }
  return redirect(signInPath(accountId), { "Set-Cookie": sessionCookie(accountId, "", 0) });
}

/** Drop used/expired sign-in links and expired sessions. */
export async function pruneAuth(db: D1Database, nowSec: number): Promise<void> {
  await db.prepare("DELETE FROM login_tokens WHERE expires_at < ? OR used_at IS NOT NULL").bind(nowSec).run();
  await db.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(nowSec).run();
}
