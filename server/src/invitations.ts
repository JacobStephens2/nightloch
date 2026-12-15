import { AuthDeps, currentSessionEmail, startSession } from "./auth";
import { randomToken, sha256Hex, TOKEN_PATTERN } from "./crypto";
import { DEFAULT_FROM_EMAIL, getActivePartnerEmails, sendEmailToRecipients } from "./email";
import { escapeHtml, htmlPage, redirect } from "./html";
import { Env } from "./types";

export const INVITATION_TTL_SECONDS = 7 * 86_400;
const INVITATION_TTL_DAYS = INVITATION_TTL_SECONDS / 86_400;
const EMAIL_PATTERN = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
const MAX_NAME_LENGTH = 80;

function monitoredEmail(env: Env): string {
  return (env.MONITORED_USER_EMAIL || "").trim().toLowerCase();
}

function isMonitoredUser(env: Env, email: string): boolean {
  const monitored = monitoredEmail(env);
  return monitored.length > 0 && email === monitored;
}

function formatDay(epochSec: number): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" }).format(
    new Date(epochSec * 1000)
  );
}

function refusal(title: string, message: string, status: number): Response {
  return htmlPage(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)} <a href="/dashboard">Back to the dashboard</a>.</p>`, status);
}

/**
 * The Monitored User invites someone to become a Partner. Nobody is added until the
 * invitee accepts, and every Partner hears about the invitation, so nobody joins quietly.
 */
export async function handleInvite(request: Request, env: Env, deps: AuthDeps): Promise<Response> {
  const viewer = await currentSessionEmail(request, env, deps.nowSec);
  if (!viewer) return redirect("/login");
  if (!isMonitoredUser(env, viewer)) {
    return refusal("Only the Monitored User can invite", "Partners are invited by the person they hold accountable.", 403);
  }

  const form = await request.formData();
  const name = String(form.get("name") ?? "").trim();
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  if (name.length === 0 || name.length > MAX_NAME_LENGTH || !EMAIL_PATTERN.test(email)) {
    return refusal("Invitation not sent", `Give a name (up to ${MAX_NAME_LENGTH} characters) and an email address.`, 400);
  }
  if (email === monitoredEmail(env)) {
    return refusal("Invitation not sent", "You can't be your own Partner.", 400);
  }
  const partners = await getActivePartnerEmails(env.DB);
  if (partners.some((p) => p.trim().toLowerCase() === email)) {
    return refusal("Invitation not sent", "That address already belongs to a Partner.", 400);
  }

  // A new invitation to the same address replaces any earlier link.
  const token = randomToken();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM invitations WHERE email = ? AND accepted_at IS NULL").bind(email),
    env.DB.prepare(
      "INSERT INTO invitations (token_hash, name, email, invited_at, expires_at, accepted_at) VALUES (?, ?, ?, ?, ?, NULL)"
    ).bind(await sha256Hex(token), name, email, deps.nowSec, deps.nowSec + INVITATION_TTL_SECONDS),
  ]);

  const origin = new URL(request.url).origin;
  await deps.mailSender.send({
    from: env.FROM_EMAIL || DEFAULT_FROM_EMAIL,
    to: [email],
    cc: [],
    subject: "You're invited to be a Nightloch Partner",
    text: `Hi ${name},

${monitoredEmail(env)} has invited you to be one of their accountability Partners in Nightloch.

Nightloch watches their Mac for signs that its accountability software was stopped or got around: Tor, content hidden from screen capture, Monitors that stop, and long silences. As a Partner you'd get an email Alert when one of those happens, a weekly Report, and a dashboard showing what needs a conversation. You'd never see their screen.

To accept, open this link and press the button:

${origin}/invite?token=${token}

The link expires in ${INVITATION_TTL_DAYS} days. If you'd rather not, ignore this email and nothing changes.`,
  });

  await sendEmailToRecipients(
    env,
    deps.mailSender,
    partners,
    `Nightloch: ${name} was invited as a Partner`,
    `${monitoredEmail(env)} invited ${name} (${email}) to be a Partner.

${name} becomes a Partner only by accepting within ${INVITATION_TTL_DAYS} days. You'll get another email if they do. Every Partner gets the same Alerts and Reports, and any Partner can mark an Episode as talked about.

If you don't know who this is, ask about it.`
  );

  return redirect("/dashboard");
}

/** GET /invite only shows a button, so mail scanners that open links can't accept for the invitee. */
export function invitationLanding(token: string): Response {
  if (!TOKEN_PATTERN.test(token)) {
    return htmlPage("Link not valid", `<h1>That invitation link isn't valid</h1>`, 400);
  }
  return htmlPage(
    "Accept invitation",
    `<h1>Nightloch</h1>
<p>Accepting makes you a Partner. You'll get email Alerts and a weekly Report, and you can sign in to the dashboard.</p>
<form method="post" action="/invite">
  <input type="hidden" name="token" value="${escapeHtml(token)}">
  <button type="submit">Accept and open the dashboard</button>
</form>`
  );
}

export async function handleAcceptInvitation(request: Request, env: Env, deps: AuthDeps): Promise<Response> {
  const form = await request.formData();
  const token = String(form.get("token") ?? "");
  const invalid = htmlPage(
    "Invitation expired",
    `<h1>That invitation has expired or was already used</h1><p>Ask for a new one, or <a href="/login">sign in</a> if you've already accepted.</p>`,
    400
  );
  if (!TOKEN_PATTERN.test(token)) return invalid;

  // Consume atomically so a link works exactly once.
  const row = await env.DB.prepare(
    `UPDATE invitations SET accepted_at = ?
     WHERE token_hash = ? AND accepted_at IS NULL AND expires_at > ?
     RETURNING name, email`
  )
    .bind(deps.nowSec, await sha256Hex(token), deps.nowSec)
    .first<{ name: string; email: string }>();
  if (!row || isMonitoredUser(env, row.email)) return invalid;

  await env.DB.prepare(
    `INSERT INTO partners (name, email, is_primary, active) VALUES (?, ?, 0, 1)
     ON CONFLICT (email) DO UPDATE SET name = excluded.name, active = 1`
  )
    .bind(row.name, row.email)
    .run();

  await sendEmailToRecipients(
    env,
    deps.mailSender,
    await getActivePartnerEmails(env.DB),
    `Nightloch: ${row.name} is now a Partner`,
    `${row.name} (${row.email}) accepted the invitation and is now a Partner. They'll get the same Alerts and Reports as everyone else.`
  );

  return startSession(env, row.email, deps.nowSec);
}

/** The Partners section of the dashboard: who's a Partner, who's invited, and the invite form for the Monitored User. */
export async function renderPartners(env: Env, viewer: string, nowSec: number): Promise<string> {
  const { results: partners } = await env.DB.prepare(
    "SELECT name, email FROM partners WHERE active = 1 ORDER BY is_primary DESC, id ASC"
  ).all<{ name: string; email: string }>();
  const { results: invited } = await env.DB.prepare(
    "SELECT name, email, invited_at, expires_at FROM invitations WHERE accepted_at IS NULL AND expires_at > ? ORDER BY invited_at"
  )
    .bind(nowSec)
    .all<{ name: string; email: string; invited_at: number; expires_at: number }>();

  const rows = [
    ...partners.map((p) => `<tr><td>${escapeHtml(p.name)}</td><td>${escapeHtml(p.email)}</td><td>Partner</td></tr>`),
    ...invited.map(
      (i) =>
        `<tr><td>${escapeHtml(i.name)}</td><td>${escapeHtml(i.email)}</td><td><span class="muted">Invited ${escapeHtml(formatDay(i.invited_at))}, link expires ${escapeHtml(formatDay(i.expires_at))}</span></td></tr>`
    ),
  ].join("");

  const form = isMonitoredUser(env, viewer)
    ? `<form method="post" action="/dashboard/invite">
  <input type="text" name="name" required maxlength="${MAX_NAME_LENGTH}" placeholder="Name">
  <input type="email" name="email" required placeholder="their@email.com">
  <button type="submit">Invite as a Partner</button>
</form>
<p class="muted">They become a Partner only after accepting the emailed link. Every Partner is told when someone is invited and when they join.</p>`
    : "";

  return `<h2>Partners</h2>
<table><tr><th>Name</th><th>Email</th><th>Status</th></tr>${rows || `<tr><td colspan="3" class="muted">No Partners yet.</td></tr>`}</table>
${form}`;
}
