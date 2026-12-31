import { accountPath, mailbox, monitoredUserEmail, normalizeEmail } from "./accounts";
import { AuthDeps, DashboardViewer, isValidEmail, SIGN_IN_FORM_PATH, startSession } from "./auth";
import { randomToken, sha256Hex, TOKEN_PATTERN } from "./crypto";
import { AccountMailSender, DEFAULT_FROM_EMAIL } from "./email";
import { escapeHtml, htmlPage, redirect } from "./html";
import { hasInvitationLimit, INVITATION_ATTEMPTS, reserveInvitation } from "./signup";
import { Env } from "./types";

export const INVITATION_TTL_SECONDS = 7 * 86_400;
const INVITATION_TTL_DAYS = INVITATION_TTL_SECONDS / 86_400;
export const MAX_NAME_LENGTH = 80;
const MAX_NOTIFICATION_ROUNDS = 3;
const PRIVACY_URL = "https://nightloch.com/privacy";
export const WATCHDOG_GUIDE_URL = "https://github.com/JacobStephens2/nightloch/blob/main/docs/partner-watchdog-guide.md";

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

// Invitation writes bind the Account ID at ?1, notified addresses at ?4, and checked addresses at ?5.
const ROSTER_ALLOWS_INVITATION = `(
  NOT EXISTS (SELECT 1 FROM partners WHERE account_id = ?1)
  OR EXISTS (SELECT 1 FROM partners WHERE account_id = ?1 AND active = 1)
)`;
const ROSTER_CHECKED_AND_NOTIFIED = `NOT EXISTS (
  SELECT 1 FROM partners WHERE account_id = ?1 AND (
    email NOT IN (SELECT value FROM json_each(?5))
    OR (active = 1 AND email NOT IN (SELECT value FROM json_each(?4)))
  )
)`;

async function saveAfterNotifyingPartners(
  db: D1Database,
  { accountId, monitored, name, email }: { accountId: number; monitored: string; name: string; email: string },
  sender: AccountMailSender,
  { subject, text, additionalRecipients, idempotencyScope }: {
    subject: string; text: string; additionalRecipients?: string[]; idempotencyScope?: string;
  },
  save: (notifiedEmails: string, checkedEmails: string) => Promise<boolean>
): Promise<"saved" | "not-notified" | { refusal: string }> {
  if (name.length === 0 || name.length > MAX_NAME_LENGTH || !isValidEmail(email)) {
    return { refusal: `Give a name (up to ${MAX_NAME_LENGTH} characters) and an email address.` };
  }
  const inviteeMailbox = mailbox(email);
  if (inviteeMailbox === mailbox(monitored)) return { refusal: "You can't be your own Partner." };

  const notified = new Set<string>();
  for (let round = 0; round < MAX_NOTIFICATION_ROUNDS; round++) {
    const { results: roster } = await db.prepare(
      `SELECT p.email, p.active, ${ROSTER_ALLOWS_INVITATION} AS can_invite
       FROM accounts a LEFT JOIN partners p ON p.account_id = a.id WHERE a.id = ?1
       ORDER BY p.is_primary DESC, p.id`
    ).bind(accountId).all<{ email: string | null; active: number | null; can_invite: number }>();
    const match = roster.find((p) => p.email !== null && mailbox(p.email) === inviteeMailbox);
    if (match) {
      const reason = match.active
        ? "That address already belongs to a Partner."
        : "That address belongs to a removed Partner. Bringing them back takes a change to the database.";
      return { refusal: reason };
    }
    if (roster[0]?.can_invite !== 1) return { refusal: "There's no active Partner to tell about the invitation." };

    const checkedEmails = roster.flatMap((p) => p.email === null ? [] : [p.email]);
    const activeEmails = roster.filter((p) => p.active === 1).map((p) => p.email);
    const notice = await sender.notifyPartners(subject, text, {
      additionalRecipients, idempotencyScope, alreadyNotified: notified,
      audience: { monitored_user_email: monitored, partner_emails: JSON.stringify(activeEmails) },
    });
    for (const email of notice?.to ?? []) notified.add(email);
    // If the roster changes during the send, check the address and notify any new Partners before saving.
    if (await save(JSON.stringify([...notified]), JSON.stringify(checkedEmails))) return "saved";
  }
  return "not-notified";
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
  if (!await reserveInvitation(env.DB, accountId, deps.nowSec)) {
    return refusal(accountId, "Invitation limit reached", `You have used all ${INVITATION_ATTEMPTS} invitation attempts. Try again after your first week.`, 429);
  }
  const mailSender = deps.mailSenderFor(accountId);
  const token = randomToken();
  const tokenHash = await sha256Hex(token);

  try {
    const result = await saveAfterNotifyingPartners(
      env.DB, { accountId, monitored, name, email }, mailSender,
      {
        subject: `Nightloch: ${name} was invited as a Partner`,
        text: `${monitored} invited ${name} (${email}) to be a Partner.

${name} becomes a Partner only by accepting within ${INVITATION_TTL_DAYS} days. You'll get another email if they do. Every Partner gets the same Alerts and Reports, and any Partner can mark an Episode as Talked About.

If you don't know who this is, ask about it.`,
      },
      async (notifiedEmails, checkedEmails) => {
        // A saved Invitation replaces earlier links to the same address.
        const [inserted] = await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO invitations (token_hash, account_id, name, email, invited_at, expires_at)
             SELECT ?6, id, ?2, ?3, ?7, ?8 FROM accounts WHERE id = ?1
               AND ${ROSTER_ALLOWS_INVITATION}
               AND ${ROSTER_CHECKED_AND_NOTIFIED}`
          ).bind(accountId, name, email, notifiedEmails, checkedEmails, tokenHash, deps.nowSec, deps.nowSec + INVITATION_TTL_SECONDS),
          env.DB.prepare(
            `DELETE FROM invitations WHERE account_id = ?1 AND email = ?2 AND accepted_at IS NULL
               AND token_hash <> ?3 AND EXISTS (SELECT 1 FROM invitations WHERE token_hash = ?3)`
          ).bind(accountId, email, tokenHash),
        ]);
        return inserted.meta.changes === 1;
      }
    );
    if (typeof result === "object") return refusal(accountId, "Invitation not sent", result.refusal, 400);
    if (result === "not-notified") return NOT_TOLD(accountId);
  } catch (err) {
    console.error("could not notify Partners and save an invitation", err);
    return NOT_TOLD(accountId);
  }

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

  try {
    const sender = deps.mailSenderFor(accountId);
    const monitored = await monitoredUserEmail(env, accountId);
    const result = await saveAfterNotifyingPartners(
      env.DB, { accountId, monitored, name: row.name, email: row.email }, sender,
      {
        subject: `Nightloch: ${row.name} is now a Partner`,
        text: `${row.name} (${row.email}) accepted the invitation and is now a Partner. They'll get the same Alerts and Reports as everyone else.`,
        additionalRecipients: [row.email],
        idempotencyScope: `invite-accept/${tokenHash}`,
      },
      async (notifiedEmails, checkedEmails) => {
        const inserted = await env.DB.prepare(
          `INSERT INTO partners (account_id, name, email, is_primary, active)
           SELECT id, ?2, ?3, 0, 1 FROM accounts WHERE id = ?1
             AND ${ROSTER_ALLOWS_INVITATION}
             AND ${ROSTER_CHECKED_AND_NOTIFIED}`
        ).bind(accountId, row.name, row.email, notifiedEmails, checkedEmails).run();
        return inserted.meta.changes === 1;
      }
    );
    if (typeof result === "object") return invalid;
    if (result === "saved") return startSession(env, accountId, row.email, deps.nowSec);
  } catch (err) {
    console.error("could not tell Partners about an acceptance", err);
  }
  // Give the link back so the invitee can try again.
  await env.DB.prepare("UPDATE invitations SET accepted_at = NULL WHERE token_hash = ?").bind(tokenHash).run();
  return NOT_TOLD(accountId);
}

export interface PartnerRoster {
  partners: { name: string; email: string }[];
  invited: { name: string; email: string; invited_at: number; expires_at: number }[];
}

/** An Account's active Partners, and the Invitations that can still be accepted. */
export async function partnerRoster(db: D1Database, accountId: number, nowSec: number): Promise<PartnerRoster> {
  const { results: partners } = await db.prepare(
    "SELECT name, email FROM partners WHERE account_id = ? AND active = 1 ORDER BY is_primary DESC, id ASC"
  ).bind(accountId).all<PartnerRoster["partners"][number]>();
  const { results: invited } = await db.prepare(
    "SELECT name, email, invited_at, expires_at FROM invitations WHERE account_id = ? AND accepted_at IS NULL AND expires_at > ? ORDER BY invited_at"
  )
    .bind(accountId, nowSec)
    .all<PartnerRoster["invited"][number]>();
  return { partners, invited };
}

/** The Partners section of the dashboard: who's a Partner, who's invited, and the invite form for the Monitored User. */
export async function renderPartners(
  env: Env, viewer: DashboardViewer, { partners, invited }: PartnerRoster, nowSec: number,
): Promise<string> {
  const { accountId } = viewer;
  const rows = [
    ...partners.map((p) => `<tr><td>${escapeHtml(p.name)}</td><td>${escapeHtml(p.email)}</td><td>Partner</td></tr>`),
    ...invited.map(
      (i) =>
        `<tr><td>${escapeHtml(i.name)}</td><td>${escapeHtml(i.email)}</td><td><span class="muted">Invited ${escapeHtml(formatDay(i.invited_at))}, link expires ${escapeHtml(formatDay(i.expires_at))}</span></td></tr>`
    ),
  ].join("");

  const limited = viewer.isMonitoredUser && await hasInvitationLimit(env.DB, accountId, nowSec);
  const form = viewer.isMonitoredUser
    ? `<form method="post" action="${accountPath(accountId, "/dashboard/invite")}">
  <input type="text" name="name" required maxlength="${MAX_NAME_LENGTH}" placeholder="Name">
  <input type="email" name="email" required placeholder="their@email.com">
  <button type="submit">Invite as a Partner</button>
</form>
${limited ? `<p class="muted">You have ${INVITATION_ATTEMPTS} invitation attempts in your first week, including resends.</p>` : ""}
<p class="muted">They become a Partner only after accepting the emailed link. Every Partner is told when someone is invited and when they join.</p>`
    : "";

  return `<h2>Partners</h2>
<table><tr><th>Name</th><th>Email</th><th>Status</th></tr>${rows || `<tr><td colspan="3" class="muted">No Partners yet.</td></tr>`}</table>
${form}`;
}
