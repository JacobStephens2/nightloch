import { monitoredUserEmail } from "./accounts";
import { sha256Hex } from "./crypto";
import { RecordingMailSender } from "./emailHistory";
import { Clock, DetectionPayload, EmailMessage, Env, MailSender } from "./types";

export const DEFAULT_FROM_EMAIL = "alerts@nightloch.com";
export const EMAIL_DELIVERY_LEASE_SECONDS = 5 * 60;

export class ResendMailSender implements MailSender {
  private readonly apiKey: string;

  constructor(apiKey: string) {
    this.apiKey = apiKey;
  }

  async send(message: EmailMessage, idempotencyKey?: string): Promise<void> {
    const headers = new Headers({
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json",
    });
    if (idempotencyKey) headers.set("Idempotency-Key", idempotencyKey);
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers,
      body: JSON.stringify(message),
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`Resend API error ${resp.status}: ${text}`);
    }
  }
}

export async function getActivePartnerEmails(db: D1Database, accountId: number): Promise<string[]> {
  const { results } = await db
    .prepare("SELECT email FROM partners WHERE account_id = ? AND active = 1 ORDER BY is_primary DESC, id ASC")
    .bind(accountId)
    .all<{ email: string }>();
  return results.map((r) => r.email);
}

export interface AccountMailSender extends MailSender {
  notifyPartners(subject: string, text: string, options?: {
    additionalRecipients?: string[];
    alreadyNotified?: ReadonlySet<string>;
    idempotencyScope?: string;
  }): Promise<EmailMessage | null>;
}

export type MailSenderForAccount = (accountId: number) => AccountMailSender;

/** Bind recipients, the Monitored User and Email History to the same Account. */
export function accountMailSender(
  env: Env,
  accountId: number,
  inner: MailSender,
  clock: Clock
): AccountMailSender {
  const sender = new RecordingMailSender(env.DB, inner, clock, accountId);
  return {
    send: (message, idempotencyKey) => sender.send(message, idempotencyKey),
    async notifyPartners(subject, text, { additionalRecipients = [], alreadyNotified, idempotencyScope } = {}) {
      const recipients = [...(await getActivePartnerEmails(env.DB, accountId)), ...additionalRecipients]
        .filter((email) => !alreadyNotified?.has(email));
      if (recipients.length === 0) return null;
      const monitored = await monitoredUserEmail(env, accountId);
      const message = {
        from: env.FROM_EMAIL || DEFAULT_FROM_EMAIL,
        to: recipients,
        cc: monitored ? [monitored] : [],
        subject,
        text,
      };
      // Resend deduplicates identical requests for 24 hours. Changes to the notice or
      // its recipients need a new key so those recipients still receive the notice.
      const idempotencyKey = idempotencyScope === undefined
        ? undefined
        : await sha256Hex(JSON.stringify([idempotencyScope, message]));
      await sender.send(message, idempotencyKey);
      return message;
    },
  };
}

export async function sendAlertEmail(mailSender: AccountMailSender, macName: string, text: string): Promise<void> {
  await mailSender.notifyPartners(`Accountability check-in needed (${macName})`, text);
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
