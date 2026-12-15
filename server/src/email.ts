import { FIRST_ACCOUNT_ID, monitoredUserEmail } from "./accounts";
import { Mac } from "./macs";
import { DetectionPayload, EmailMessage, Env, MailSender } from "./types";

export const DEFAULT_FROM_EMAIL = "alerts@nightloch.com";

export class ResendMailSender implements MailSender {
  private readonly apiKey: string;

  constructor(apiKey: string) {
    this.apiKey = apiKey;
  }

  async send(message: EmailMessage): Promise<void> {
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(message),
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`Resend API error ${resp.status}: ${text}`);
    }
  }
}

export async function getActivePartnerEmails(db: D1Database, accountId = FIRST_ACCOUNT_ID): Promise<string[]> {
  const { results } = await db
    .prepare("SELECT email FROM partners WHERE account_id = ? AND active = 1 ORDER BY is_primary DESC, id ASC")
    .bind(accountId)
    .all<{ email: string }>();
  return results.map((r) => r.email);
}

export async function sendEmailToRecipients(
  env: Env,
  mailSender: MailSender,
  accountId: number,
  recipients: string[],
  subject: string,
  text: string
): Promise<void> {
  if (recipients.length === 0) {
    return;
  }
  const monitored = await monitoredUserEmail(env, accountId);
  const cc = monitored ? [monitored] : [];
  await mailSender.send({
    from: env.FROM_EMAIL || DEFAULT_FROM_EMAIL,
    to: recipients,
    cc,
    subject,
    text,
  });
}

export async function sendAlertEmail(
  env: Env,
  mailSender: MailSender,
  mac: Mac,
  text: string
): Promise<void> {
  const recipients = await getActivePartnerEmails(env.DB, mac.account_id);
  await sendEmailToRecipients(
    env,
    mailSender,
    mac.account_id,
    recipients,
    `Accountability check-in needed (${mac.mac_name})`,
    text
  );
}

function formatEasternTime(isoTimestamp: string): string {
  const d = new Date(isoTimestamp);
  if (Number.isNaN(d.getTime())) {
    return "unknown time";
  }
  // e.g. "12:22 PM EST" (EDT in summer).
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZoneName: "short",
  }).format(d);
}

/** For a detection the Mac held while it couldn't reach the server: the time alone would look like today's. */
export function lateNote(seenAt: number): string {
  const day = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" }).format(
    new Date(seenAt * 1000)
  );
  return `\nSeen ${day} while the Mac couldn't reach Nightloch, and reported late.`;
}

export function formatDetectionBody(payload: DetectionPayload): string {
  const when = formatEasternTime(payload.timestamp);
  switch (payload.signal) {
    case "capture_hidden_window":
      return `${payload.subject} hid its window from screen capture at ${when} on ${payload.macName}.\nDetails: ${payload.detail}`;
    case "protected_video":
      return `${payload.subject} played protected video that screen capture couldn't see at ${when} on ${payload.macName}.\nDetails: ${payload.detail}`;
    case "tor_relay_connection":
      return `Process ${payload.subject} opened a connection to a public Tor relay at ${when} on ${payload.macName}.\nDetails: ${payload.detail}`;
    case "tor_process":
      return `Tor/Arti process ${payload.subject} was detected running at ${when} on ${payload.macName}.\nDetails: ${payload.detail}`;
    case "relay_list_stale":
      return `Nightloch's Tor relay list on ${payload.macName} is more than 24 hours stale as of ${when}.\nDetails: ${payload.detail}`;
  }
}
