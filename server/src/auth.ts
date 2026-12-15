import { randomToken, sha256Hex, TOKEN_PATTERN } from "./crypto";
import { DEFAULT_FROM_EMAIL, getActivePartnerEmails } from "./email";
import { escapeHtml, htmlPage, redirect } from "./html";
import { Env, MailSender } from "./types";

export const LOGIN_TOKEN_TTL_SECONDS = 15 * 60;
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const SESSION_COOKIE = "nl_session";
const LOGIN_TOKEN_TTL_MINUTES = LOGIN_TOKEN_TTL_SECONDS / 60;

export interface AuthDeps {
  nowSec: number;
  mailSender: MailSender;
}

function sessionCookie(value: string, maxAgeSeconds: number): string {
  return `${SESSION_COOKIE}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
}

/** An address as stored and compared: trimmed and lower-cased. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

const EMAIL_PATTERN = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

/** A plausible address: something@domain.tld, with no spaces or markup characters. */
export function isValidEmail(email: string): boolean {
  return EMAIL_PATTERN.test(email);
}

/** The Account every row belongs to until there is more than one (ADR 0006). */
export const FIRST_ACCOUNT_ID = 1;

/**
 * The Monitored User's address, from their Account. Account #1 starts empty and is filled
 * from the single-user server's MONITORED_USER_EMAIL secret on first use, so the real
 * address stays out of the repo and the secret can be removed afterwards.
 */
export async function monitoredUserEmail(env: Env): Promise<string> {
  const row = await env.DB.prepare("SELECT monitored_user_email FROM accounts WHERE id = ?")
    .bind(FIRST_ACCOUNT_ID)
    .first<{ monitored_user_email: string }>();
  const stored = normalizeEmail(row?.monitored_user_email ?? "");
  if (stored) return stored;
  const fromSecret = normalizeEmail(env.MONITORED_USER_EMAIL || "");
  if (fromSecret && row) {
    await env.DB.prepare("UPDATE accounts SET monitored_user_email = ? WHERE id = ? AND monitored_user_email = ''")
      .bind(fromSecret, FIRST_ACCOUNT_ID)
      .run();
  }
  return fromSecret;
}

/** Who runs the service and receives Access Requests: the Operator, or until one is set, Account #1's Monitored User. */
export async function operatorEmail(env: Env): Promise<string> {
  return normalizeEmail(env.OPERATOR_EMAIL || "") || (await monitoredUserEmail(env));
}

/** Active Partners and the Monitored User may sign in. */
async function allowedEmails(env: Env): Promise<string[]> {
  const partners = await getActivePartnerEmails(env.DB);
  return [...partners, await monitoredUserEmail(env)]
    .map(normalizeEmail)
    .filter((e) => e.length > 0);
}

function sessionTokenFrom(request: Request): string | null {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === SESSION_COOKIE) {
      const value = rest.join("=");
      return TOKEN_PATTERN.test(value) ? value : null;
    }
  }
  return null;
}

/** The signed-in email, or null. A Partner removed since sign-in loses access at once. */
export async function currentSessionEmail(request: Request, env: Env, nowSec: number): Promise<string | null> {
  const token = sessionTokenFrom(request);
  if (!token) return null;
  const row = await env.DB.prepare("SELECT email FROM sessions WHERE session_hash = ? AND expires_at > ?")
    .bind(await sha256Hex(token), nowSec)
    .first<{ email: string }>();
  if (!row) return null;
  return (await allowedEmails(env)).includes(row.email) ? row.email : null;
}

/**
 * The signed-in Partner's name, or null for anyone else. The Monitored User is never
 * a Partner here, even if their address is also registered as one (ADR 0004).
 */
export async function partnerName(env: Env, email: string): Promise<string | null> {
  const monitored = await monitoredUserEmail(env);
  if (!monitored || email === monitored) return null;
  const row = await env.DB.prepare("SELECT name FROM partners WHERE active = 1 AND LOWER(TRIM(email)) = ?")
    .bind(email)
    .first<{ name: string }>();
  return row?.name ?? null;
}

export function loginForm(message = ""): Response {
  return htmlPage(
    "Sign in",
    `<h1>Nightloch</h1>
<p>Partners and the Monitored User can sign in with an emailed link.</p>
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

  if (email && (await allowedEmails(env)).includes(email)) {
    const token = randomToken();
    await env.DB.prepare(
      "INSERT INTO login_tokens (token_hash, email, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, NULL)"
    )
      .bind(await sha256Hex(token), email, deps.nowSec, deps.nowSec + LOGIN_TOKEN_TTL_SECONDS)
      .run();

    const origin = new URL(request.url).origin;
    await deps.mailSender.send({
      from: env.FROM_EMAIL || DEFAULT_FROM_EMAIL,
      to: [email],
      cc: [],
      subject: "Your Nightloch sign-in link",
      text: `Sign in to the Nightloch dashboard:\n\n${origin}/auth?token=${token}\n\nThe link works once and expires in ${LOGIN_TOKEN_TTL_MINUTES} minutes. If you didn't ask for it, you can ignore this email.`,
    });
  }

  // Same response either way, so the form doesn't reveal who is registered.
  return loginForm(
    `If that address belongs to a Nightloch Partner or the Monitored User, a sign-in link is on its way. It works once, for ${LOGIN_TOKEN_TTL_MINUTES} minutes.`
  );
}

/** GET /auth only shows a button, so mail scanners that open links can't use up the token. */
export function authLanding(token: string): Response {
  if (!TOKEN_PATTERN.test(token)) {
    return htmlPage("Link not valid", `<h1>That link isn't valid</h1><p><a href="/login">Request a new one</a>.</p>`, 400);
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
    `<h1>That link has expired or was already used</h1><p><a href="/login">Request a new one</a>.</p>`,
    400
  );
  if (!TOKEN_PATTERN.test(token)) return invalid;

  // Consume atomically so a link works exactly once.
  const row = await env.DB.prepare(
    `UPDATE login_tokens SET used_at = ?
     WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?
     RETURNING email`
  )
    .bind(deps.nowSec, await sha256Hex(token), deps.nowSec)
    .first<{ email: string }>();
  if (!row || !(await allowedEmails(env)).includes(row.email)) return invalid;

  return startSession(env, row.email, deps.nowSec);
}

/** Signs the address in and sends it to the dashboard. */
export async function startSession(env: Env, email: string, nowSec: number): Promise<Response> {
  const session = randomToken();
  await env.DB.prepare("INSERT INTO sessions (session_hash, email, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(session), email, nowSec, nowSec + SESSION_TTL_SECONDS)
    .run();

  return redirect("/dashboard", { "Set-Cookie": sessionCookie(session, SESSION_TTL_SECONDS) });
}

export async function handleLogout(request: Request, env: Env): Promise<Response> {
  const token = sessionTokenFrom(request);
  if (token) {
    await env.DB.prepare("DELETE FROM sessions WHERE session_hash = ?").bind(await sha256Hex(token)).run();
  }
  return redirect("/login", { "Set-Cookie": sessionCookie("", 0) });
}

/** Drop used/expired sign-in links and expired sessions. */
export async function pruneAuth(db: D1Database, nowSec: number): Promise<void> {
  await db.prepare("DELETE FROM login_tokens WHERE expires_at < ? OR used_at IS NOT NULL").bind(nowSec).run();
  await db.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(nowSec).run();
}
