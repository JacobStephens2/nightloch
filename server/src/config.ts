import { FIRST_ACCOUNT_ID, monitoredUserEmail, normalizeEmail } from "./accounts";
import { sha256Hex } from "./crypto";
import { dashboardOnlySignals } from "./delivery";
import { EMAIL_DELIVERY_LEASE_SECONDS, MailSenderForAccount } from "./email";
import {
  EPISODE_CLOSE_THRESHOLD_SECONDS,
  Env,
  HEARTBEAT_GAP_THRESHOLD_SECONDS,
} from "./types";

interface SecretSummary {
  present: boolean;
  fingerprint: string | null;
}

interface ConfigSnapshot {
  partnerEmails: string[];
  monitoredUserEmail: string;
  heartbeatGapThresholdSeconds: number;
  episodeCloseThresholdSeconds: number;
  /** Absent in baselines written before dashboard-only delivery existed. */
  dashboardOnlySignals?: string[];
  secrets: {
    HMAC_SECRET: SecretSummary;
    RESEND_API_KEY: SecretSummary;
  };
}

async function summarizeSecret(value: string | undefined): Promise<SecretSummary> {
  if (!value) {
    return { present: false, fingerprint: null };
  }
  const full = await sha256Hex(value);
  return { present: true, fingerprint: full.slice(0, 12) };
}

function diffDeliveryPolicy(prev: ConfigSnapshot, next: ConfigSnapshot): string | null {
  const before = prev.dashboardOnlySignals ?? [];
  const after = next.dashboardOnlySignals ?? [];
  if (JSON.stringify(before) === JSON.stringify(after)) return null;
  return `Signals recorded on the dashboard but no longer emailed changed:\n  old: ${before.join(", ") || "(none)"}\n  new: ${after.join(", ") || "(none)"}`;
}

function diffConfigs(prev: ConfigSnapshot, next: ConfigSnapshot): string[] {
  const changes: string[] = [];

  if (JSON.stringify(prev.partnerEmails) !== JSON.stringify(next.partnerEmails)) {
    changes.push(
      `Partner recipients changed:\n  old: ${prev.partnerEmails.join(", ") || "(none)"}\n  new: ${next.partnerEmails.join(", ") || "(none)"}`
    );
  }
  // Older baselines stored the secret as typed; compare addresses, not spelling.
  if (normalizeEmail(prev.monitoredUserEmail) !== normalizeEmail(next.monitoredUserEmail)) {
    changes.push(
      `Monitored User email changed: old="${prev.monitoredUserEmail}" -> new="${next.monitoredUserEmail}"`
    );
  }
  if (prev.heartbeatGapThresholdSeconds !== next.heartbeatGapThresholdSeconds) {
    changes.push(
      `Heartbeat Gap threshold changed: old=${prev.heartbeatGapThresholdSeconds}s -> new=${next.heartbeatGapThresholdSeconds}s`
    );
  }
  if (prev.episodeCloseThresholdSeconds !== next.episodeCloseThresholdSeconds) {
    changes.push(
      `Episode close threshold changed: old=${prev.episodeCloseThresholdSeconds}s -> new=${next.episodeCloseThresholdSeconds}s`
    );
  }

  const deliveryChange = diffDeliveryPolicy(prev, next);
  if (deliveryChange) changes.push(deliveryChange);

  for (const key of ["HMAC_SECRET", "RESEND_API_KEY"] as const) {
    const oldS = prev.secrets[key];
    const newS = next.secrets[key];
    if (!oldS.present && newS.present) {
      changes.push(`Secret ${key} was added.`);
    } else if (oldS.present && !newS.present) {
      changes.push(`Secret ${key} was removed.`);
    } else if (oldS.fingerprint !== newS.fingerprint) {
      changes.push(`Secret ${key} was rotated.`);
    }
  }

  return changes;
}

export async function checkConfigChanges(
  env: Env,
  mailSenderFor: MailSenderForAccount,
  nowSec: number
): Promise<void> {
  const { DB: db } = env;
  const { results: accounts } = await db.prepare(
    `SELECT accounts.id, monitored_user_email, config_hash, snapshot_json,
            (SELECT json_group_array(email) FROM partners WHERE account_id = accounts.id AND active = 1) AS partner_emails
     FROM accounts LEFT JOIN config_baseline ON config_baseline.account_id = accounts.id
     ORDER BY accounts.id`
  ).all<{
    id: number;
    monitored_user_email: string;
    config_hash: string | null;
    snapshot_json: string | null;
    partner_emails: string;
  }>();
  const [hmac, resend] = await Promise.all([summarizeSecret(env.HMAC_SECRET), summarizeSecret(env.RESEND_API_KEY)]);
  const dashboardOnly = dashboardOnlySignals(env);
  const updates: D1PreparedStatement[] = [];

  for (const account of accounts) {
    const id = account.id;
    const monitored = normalizeEmail(account.monitored_user_email);
    const snapshot: ConfigSnapshot = {
      partnerEmails: (JSON.parse(account.partner_emails) as string[]).sort(),
      monitoredUserEmail: monitored || (id === FIRST_ACCOUNT_ID ? await monitoredUserEmail(env, id) : ""),
      heartbeatGapThresholdSeconds: HEARTBEAT_GAP_THRESHOLD_SECONDS,
      episodeCloseThresholdSeconds: EPISODE_CLOSE_THRESHOLD_SECONDS,
      dashboardOnlySignals: dashboardOnly,
      secrets: {
        HMAC_SECRET: id === FIRST_ACCOUNT_ID ? hmac : { present: false, fingerprint: null },
        RESEND_API_KEY: resend,
      },
    };
    const snapshotJson = JSON.stringify(snapshot);
    const configHash = await sha256Hex(snapshotJson);
    if (account.config_hash === configHash) continue;

    // Advance the baseline and queue its notification atomically, before any external delivery.
    updates.push(db.prepare(
      `INSERT INTO config_baseline (account_id, config_hash, snapshot_json, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET config_hash = excluded.config_hash,
         snapshot_json = excluded.snapshot_json, updated_at = excluded.updated_at
       WHERE config_baseline.config_hash = ?`
    ).bind(id, configHash, snapshotJson, nowSec, account.config_hash));

    if (account.snapshot_json) {
      const prev = JSON.parse(account.snapshot_json) as ConfigSnapshot;
      const changes = diffConfigs(prev, snapshot);
      const recipients = Array.from(new Set([...prev.partnerEmails, ...snapshot.partnerEmails])).sort();
      if (changes.length > 0 && recipients.length > 0) {
        const body = "Nightloch server configuration changed:\n\n" + changes.join("\n");
        // Only queue a transition if the preceding upsert advanced the baseline.
        updates.push(db.prepare(
          `INSERT INTO config_alerts (account_id, recipients_json, body, email_retry_at)
           SELECT ?, ?, ?, ? WHERE changes() > 0`
        ).bind(id, JSON.stringify(recipients), body, nowSec));
      }
    }
  }
  if (updates.length > 0) await db.batch(updates);

  // Keep each Account's transitions in order and leave D1 capacity for the other scheduled work.
  const leasedUntil = nowSec + EMAIL_DELIVERY_LEASE_SECONDS;
  const { results: pending } = await db.prepare(
    `UPDATE config_alerts SET email_retry_at = ?
     WHERE id IN (
       SELECT alert.id FROM config_alerts alert
       WHERE alert.email_retry_at <= ? AND NOT EXISTS (
         SELECT 1 FROM config_alerts older WHERE older.account_id = alert.account_id AND older.id < alert.id
       )
       ORDER BY alert.email_retry_at, alert.id LIMIT 4
     )
     RETURNING id, account_id, recipients_json, body`
  ).bind(leasedUntil, nowSec).all<{ id: number; account_id: number; recipients_json: string; body: string }>();

  const completed: D1PreparedStatement[] = [];
  for (const alert of pending) {
    try {
      await mailSenderFor(alert.account_id).sendToRecipients(
        JSON.parse(alert.recipients_json) as string[],
        "Accountability check-in needed (server config)",
        alert.body
      );
      completed.push(db.prepare("DELETE FROM config_alerts WHERE id = ? AND email_retry_at = ?").bind(alert.id, leasedUntil));
    } catch (err) {
      console.error("could not send config-change Alert", err);
      completed.push(db.prepare(
        "UPDATE config_alerts SET email_retry_at = ? WHERE id = ? AND email_retry_at = ?"
      ).bind(nowSec, alert.id, leasedUntil));
    }
  }
  if (completed.length > 0) await db.batch(completed);
}
