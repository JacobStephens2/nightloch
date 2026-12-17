import { accountPath, monitoredUserEmail, normalizeEmail } from "./accounts";
import { AuthDeps, DashboardViewer, isValidEmail, SIGN_IN_FORM_PATH, startSession } from "./auth";
import { randomToken, sha256Hex, TOKEN_PATTERN } from "./crypto";
import { DEFAULT_FROM_EMAIL } from "./email";
import { escapeHtml, htmlPage, redirect } from "./html";
import { Env } from "./types";

export const INVITATION_TTL_SECONDS = 7 * 86_400;
const INVITATION_TTL_DAYS = INVITATION_TTL_SECONDS / 86_400;
export const MAX_NAME_LENGTH = 80;
const PRIVACY_URL = "https://nightloch.com/privacy";
const WATCHDOG_GUIDE_URL = "https://github.com/JacobStephens2/nightloch/blob/main/docs/partner-watchdog-guide.md";

/** The mailbox an address delivers to: no "+tag", and no dots for Gmail. */
function mailbox(email: string): string {
  const [local, domain] = normalizeEmail(email).split("@");
  const base = (local ?? "").split("+")[0];
  const gmail = domain === "gmail.com" || domain === "googlemail.com";
  return `${gmail ? base.replace(/\./g, "") : base}@${gmail ? "gmail.com" : domain}`;
}

function formatDay(epochSec: number): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" }).format(
    new Date(epochSec * 1000)
  );
}

function refusal(accountId: number, title: string, message: string, status: number): Response {
  return htmlPage(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)} <a href="${accountPath(accountId, "/dashboard")}">Back to the dashboard</a>.</p>`, status);
}

const NOT_TOLD = (accountId: number) =>
  refusal(accountId, "Nothing changed", "The Partners couldn't be emailed, so nothing was changed. Please try again later.", 503);

/** Why this address can't be invited, or null if it can. Every Partner row counts, removed ones too. */
async function inviteRefusal(env: Env, accountId: number, monitored: string, name: string, email: string): Promise<string | null> {
  if (name.length === 0 || name.length > MAX_NAME_LENGTH || !isValidEmail(email)) {
    return `Give a name (up to ${MAX_NAME_LENGTH} characters) and an email address.`;
  }
  if (mailbox(email) === mailbox(monitored)) return "You can't be your own Partner.";
  const { results } = await env.DB.prepare("SELECT email, active FROM partners WHERE account_id = ?")
    .bind(accountId).all<{ email: string; active: number }>();
  const match = results.find((p) => mailbox(p.email) === mailbox(email));
  if (match) {
    return match.active
      ? "That address already belongs to a Partner."
      : "That address belongs to a removed Partner. Bringing them back takes a change to the database.";
  }
  if (results.length > 0 && !results.some((p) => p.active)) return "There's no active Partner to tell about the invitation.";
  return null;
}

/**
 * The Monitored User invites someone to become a Partner. Nobody is added until the
 * invitee accepts, and any existing Partners are told before the invitee is emailed (ADR 0005).
 */
export async function handleInvite(request: Request, env: Env, viewer: DashboardViewer, deps: AuthDeps): Promise<Response> {
  const { accountId, monitoredUserEmail: monitored } = viewer;
  if (!viewer.isMonitoredUser) {
    return refusal(accountId, "Only the Monitored User can invite", "Partners are invited by the person they hold accountable.", 403);
  }

  const form = await request.formData();
  const name = String(form.get("name") ?? "").trim();
  const email = normalizeEmail(String(form.get("email") ?? ""));
  const refused = await inviteRefusal(env, accountId, monitored, name, email);
  if (refused) return refusal(accountId, "Invitation not sent", refused, 400);
  const mailSender = deps.mailSenderFor(accountId);

  try {
    await mailSender.notifyPartners(
      `Nightloch: ${name} was invited as a Partner`,
      `${monitored} invited ${name} (${email}) to be a Partner.

${name} becomes a Partner only by accepting within ${INVITATION_TTL_DAYS} days. You'll get another email if they do. Every Partner gets the same Alerts and Reports, and any Partner can mark an Episode as Talked About.

If you don't know who this is, ask about it.`
    );
  } catch (err) {
    console.error("could not tell Partners about an invitation", err);
    return NOT_TOLD(accountId);
  }

  // A new invitation to the same address replaces any earlier link.
  const token = randomToken();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM invitations WHERE account_id = ? AND email = ? AND accepted_at IS NULL").bind(accountId, email),
    env.DB.prepare(
      "INSERT INTO invitations (token_hash, account_id, name, email, invited_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).bind(await sha256Hex(token), accountId, name, email, deps.nowSec, deps.nowSec + INVITATION_TTL_SECONDS),
  ]);

  const origin = new URL(request.url).origin;
  await mailSender.send({
    from: env.FROM_EMAIL || DEFAULT_FROM_EMAIL,
    to: [email],
    cc: [],
    subject: "You're invited to be a Nightloch Partner",
    text: `Hi ${name},

${monitored} has invited you to be one of their accountability Partners in Nightloch.

Nightloch watches their Mac for signs that its accountability software was stopped or got around: Tor, content hidden from screen capture, Monitors that stop, and long silences. As a Partner you'd get an email Alert when one of those happens, a weekly Report, and a dashboard showing what needs a conversation. You'd never see their screen.

Privacy: ${PRIVACY_URL}

You can also set up an optional Watchdog in your own account: ${WATCHDOG_GUIDE_URL}

To accept, open this link and press the button:

${origin}/invite?token=${token}

The link expires in ${INVITATION_TTL_DAYS} days. If you'd rather not, ignore this email and nothing changes.`,
  });

  return redirect(accountPath(accountId, "/dashboard"));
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
<p>Read the <a href="${PRIVACY_URL}">Privacy page</a> and see how to set up an <a href="${WATCHDOG_GUIDE_URL}">optional Watchdog</a>.</p>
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
    `<h1>That invitation has expired or was already used</h1><p>Ask for a new one, or <a href="${SIGN_IN_FORM_PATH}">sign in</a> if you've already accepted.</p>`,
    400
  );
  if (!TOKEN_PATTERN.test(token)) return invalid;

  // Consume atomically so a link works exactly once.
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `UPDATE invitations SET accepted_at = ?
     WHERE token_hash = ? AND accepted_at IS NULL AND expires_at > ?
       AND EXISTS (SELECT 1 FROM accounts WHERE id = invitations.account_id)
     RETURNING account_id, name, email`
  )
    .bind(deps.nowSec, tokenHash, deps.nowSec)
    .first<{ account_id: number; name: string; email: string }>();
  if (!row) return invalid;
  const { account_id: accountId } = row;
  // Rules may have changed since the invitation was sent, e.g. the address was added another way.
  if (await inviteRefusal(env, accountId, await monitoredUserEmail(env, accountId), row.name, row.email)) return invalid;

  try {
    const sender = deps.mailSenderFor(accountId);
    const notified = new Set<string>();
    for (let attempt = 0; attempt < 3; attempt++) {
      const notice = await sender.notifyPartners(
        `Nightloch: ${row.name} is now a Partner`,
        `${row.name} (${row.email}) accepted the invitation and is now a Partner. They'll get the same Alerts and Reports as everyone else.`,
        { additionalRecipients: [row.email], alreadyNotified: notified, idempotencyScope: `invite-accept/${tokenHash}` }
      );
      for (const email of notice?.to ?? []) notified.add(email);
      // A Partner can join during the send. Commit only when the current roster has been told.
      const inserted = await env.DB.prepare(
        `INSERT INTO partners (account_id, name, email, is_primary, active)
         SELECT id, ?2, ?3, 0, 1 FROM accounts WHERE id = ?1
           AND (
             NOT EXISTS (SELECT 1 FROM partners WHERE account_id = ?1)
             OR EXISTS (SELECT 1 FROM partners WHERE account_id = ?1 AND active = 1)
           )
           AND NOT EXISTS (
             SELECT 1 FROM partners WHERE account_id = ?1 AND active = 1
               AND email NOT IN (SELECT value FROM json_each(?4))
           )`
      ).bind(accountId, row.name, row.email, JSON.stringify([...notified])).run();
      if (inserted.meta.changes === 1) return startSession(env, accountId, row.email, deps.nowSec);
      if (!notice) break;
    }
  } catch (err) {
    console.error("could not tell Partners about an acceptance", err);
  }
  // Give the link back so the invitee can try again.
  await env.DB.prepare("UPDATE invitations SET accepted_at = NULL WHERE token_hash = ?").bind(tokenHash).run();
  return NOT_TOLD(accountId);
}

/** The Partners section of the dashboard: who's a Partner, who's invited, and the invite form for the Monitored User. */
export async function renderPartners(env: Env, viewer: DashboardViewer, nowSec: number): Promise<string> {
  const { accountId } = viewer;
  const { results: partners } = await env.DB.prepare(
    "SELECT name, email FROM partners WHERE account_id = ? AND active = 1 ORDER BY is_primary DESC, id ASC"
  ).bind(accountId).all<{ name: string; email: string }>();
  const { results: invited } = await env.DB.prepare(
    "SELECT name, email, invited_at, expires_at FROM invitations WHERE account_id = ? AND accepted_at IS NULL AND expires_at > ? ORDER BY invited_at"
  )
    .bind(accountId, nowSec)
    .all<{ name: string; email: string; invited_at: number; expires_at: number }>();

  const rows = [
    ...partners.map((p) => `<tr><td>${escapeHtml(p.name)}</td><td>${escapeHtml(p.email)}</td><td>Partner</td></tr>`),
    ...invited.map(
      (i) =>
        `<tr><td>${escapeHtml(i.name)}</td><td>${escapeHtml(i.email)}</td><td><span class="muted">Invited ${escapeHtml(formatDay(i.invited_at))}, link expires ${escapeHtml(formatDay(i.expires_at))}</span></td></tr>`
    ),
  ].join("");

  const form = viewer.isMonitoredUser
    ? `<form method="post" action="${accountPath(accountId, "/dashboard/invite")}">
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
