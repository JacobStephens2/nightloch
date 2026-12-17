import { accountPath, FIRST_ACCOUNT_ID } from "./accounts";
import { escapeHtml, htmlPage } from "./html";
import { Clock, EmailMessage, MailSender } from "./types";

export const EMAIL_HISTORY_DAYS = 90;
// Account IDs are positive. Access Requests belong to the service and survive any Account's Departure.
export const ACCESS_REQUEST_EMAIL_HISTORY_SCOPE = 0;
const EMAIL_HISTORY_LIMIT = 200;

/**
 * Links that sign someone in must never be readable from the history. Any 64-hex token
 * is removed, whatever URL carries it, so a new link format can't slip through.
 */
function withoutLinks(text: string): string {
  return text
    .replace(/\S*\/auth\?token=[0-9a-f]{64}\S*/g, "[sign-in link removed]")
    .replace(/\S*\/invite\?token=[0-9a-f]{64}\S*/g, "[invitation link removed]")
    .replace(/\S*[0-9a-f]{64}\S*/gi, "[link removed]");
}

/**
 * Wraps the real sender so every email, sent or failed, lands in the history.
 * A history write that fails is logged and never stops the email.
 */
export class RecordingMailSender implements MailSender {
  constructor(
    private readonly db: D1Database,
    private readonly inner: MailSender,
    private readonly clock: Clock,
    private readonly accountId: number
  ) {}

  async send(message: EmailMessage, idempotencyKey?: string): Promise<void> {
    const { history, ...outgoing } = message;
    let error: string | null = null;
    try {
      await this.inner.send(outgoing, idempotencyKey);
    } catch (err) {
      // A provider error can echo the private details omitted from the history.
      if (history) {
        error = "The email could not be sent.";
      } else {
        error = err instanceof Error ? err.message : String(err);
      }
      throw err;
    } finally {
      await this.record(history ? { ...outgoing, ...history } : outgoing, error);
    }
  }

  private async record(message: EmailMessage, error: string | null): Promise<void> {
    try {
      await this.db
        .prepare("INSERT INTO sent_emails (account_id, sent_at, to_json, cc_json, subject, text, error) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind(
          this.accountId,
          Math.floor(this.clock.now().getTime() / 1000),
          JSON.stringify(message.to),
          JSON.stringify(message.cc),
          message.subject,
          withoutLinks(message.text),
          error === null ? null : withoutLinks(error)
        )
        .run();
    } catch (err) {
      console.error("could not record sent email", err);
    }
  }
}

export async function pruneEmailHistory(db: D1Database, nowSec: number): Promise<void> {
  await db.prepare("DELETE FROM sent_emails WHERE sent_at < ?").bind(nowSec - EMAIL_HISTORY_DAYS * 86_400).run();
}

interface SentEmailRow {
  sent_at: number;
  to_json: string;
  cc_json: string;
  subject: string;
  text: string;
  error: string | null;
}

function addresses(json: string): string {
  try {
    return (JSON.parse(json) as string[]).join(", ");
  } catch {
    return json;
  }
}

export async function renderEmailHistory(
  db: D1Database, accountId: number, formatTime: (epochSec: number) => string
): Promise<Response> {
  // Account #1 has always shown redacted Access Request mail to its Monitored User and Partners.
  const accessRequestScope = accountId === FIRST_ACCOUNT_ID ? ACCESS_REQUEST_EMAIL_HISTORY_SCOPE : accountId;
  const { results } = await db
    .prepare(
      `SELECT sent_at, to_json, cc_json, subject, text, error FROM sent_emails
       WHERE account_id IN (?, ?) ORDER BY sent_at DESC, id DESC LIMIT ${EMAIL_HISTORY_LIMIT}`
    )
    .bind(accountId, accessRequestScope)
    .all<SentEmailRow>();

  const items = results
    .map((e) => {
      const cc = addresses(e.cc_json);
      const status = e.error
        ? `<span class="bad">Failed</span> <span class="muted">${escapeHtml(e.error)}</span>`
        : `<span class="ok">Sent</span>`;
      return `<details><summary>${escapeHtml(formatTime(e.sent_at))} · ${escapeHtml(e.subject)} · ${status}</summary>
<p class="muted">To: ${escapeHtml(addresses(e.to_json))}${cc ? `<br>Cc: ${escapeHtml(cc)}` : ""}</p>
<pre>${escapeHtml(e.text)}</pre></details>`;
    })
    .join("");

  return htmlPage(
    "Emails",
    `<h1>Emails sent</h1>
<p><a href="${accountPath(accountId, "/dashboard")}">Back to the dashboard</a></p>
<p class="muted">Every email Nightloch sent or tried to send in the last ${EMAIL_HISTORY_DAYS} days, newest first${results.length === EMAIL_HISTORY_LIMIT ? ` (the latest ${EMAIL_HISTORY_LIMIT})` : ""}. Sign-in and invitation links are removed. Times are Eastern.</p>
${items || `<p class="muted">No emails yet.</p>`}`
  );
}
