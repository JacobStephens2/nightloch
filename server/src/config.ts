import { FIRST_ACCOUNT_ID, monitoredUserEmail, normalizeEmail } from "./accounts";
import { sha256Hex } from "./crypto";
import { dashboardOnlySignals, explainsServerUnreachable } from "./delivery";
import { EMAIL_DELIVERY_LEASE_SECONDS, MailSenderForAccount } from "./email";
import {
  BRIEF_STOP_HOLD_SECONDS,
  BRIEF_STOP_REPEAT_SECONDS,
  EPISODE_CLOSE_THRESHOLD_SECONDS,
  Env,
  HEARTBEAT_GAP_THRESHOLD_SECONDS,
  PHONE_HEARTBEAT_GAP_THRESHOLD_SECONDS,
} from "./types";
import { watchedAppPackages } from "./watchedApps";

interface SecretSummary {
  present: boolean;
  fingerprint: string | null;
}

interface ConfigSnapshot {
  partnerEmails: string[];
  monitoredUserEmail: string;
  heartbeatGapThresholdSeconds: number;
  /** Absent in baselines from before Phone enrollment. */
  phoneHeartbeatGapThresholdSeconds?: number;
  episodeCloseThresholdSeconds: number;
  /** Absent in baselines written before dashboard-only delivery existed. */
  dashboardOnlySignals?: string[];
  /** Absent in baselines written before Watched App Alerts. */
  watchedAppPackages?: string[];
  /** Absent in baselines from when every EverAccountable stop on a Mac was emailed. */
  briefStop?: { holdSeconds: number; repeatSeconds: number };
  /** Present only while it's on, so Accounts that never had it see no change. */
  explainServerUnreachable?: true;
  secrets: {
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

function diffList(label: string, before: string[] = [], after: string[] = []): string | null {
  if (JSON.stringify(before) === JSON.stringify(after)) return null;
  return `${label} changed:\n  old: ${before.join(", ") || "(none)"}\n  new: ${after.join(", ") || "(none)"}`;
}

function diffConfigs(
  prev: ConfigSnapshot,
  next: ConfigSnapshot & Required<Pick<ConfigSnapshot, "phoneHeartbeatGapThresholdSeconds" | "briefStop">>
): string[] {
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
  const oldPhoneLimit = prev.phoneHeartbeatGapThresholdSeconds;
  const newPhoneLimit = next.phoneHeartbeatGapThresholdSeconds;
  if (oldPhoneLimit === undefined) {
    changes.push(`Phone Heartbeat Gap threshold added: ${newPhoneLimit / 60} minutes.`);
  } else if (oldPhoneLimit !== newPhoneLimit) {
    changes.push(`Phone Heartbeat Gap threshold changed from ${oldPhoneLimit / 60} to ${newPhoneLimit / 60} minutes.`);
  }
  if (prev.episodeCloseThresholdSeconds !== next.episodeCloseThresholdSeconds) {
    changes.push(
      `Episode close threshold changed: old=${prev.episodeCloseThresholdSeconds}s -> new=${next.episodeCloseThresholdSeconds}s`
    );
  }

  const deliveryChange = diffList("Signals recorded on the dashboard but no longer emailed",
    prev.dashboardOnlySignals, next.dashboardOnlySignals);
  if (deliveryChange) changes.push(deliveryChange);
  const watchedAppsChange = diffList("Watched App packages", prev.watchedAppPackages, next.watchedAppPackages);
  if (watchedAppsChange) changes.push(watchedAppsChange);

  if (JSON.stringify(prev.briefStop) !== JSON.stringify(next.briefStop)) {
    const { holdSeconds, repeatSeconds } = next.briefStop;
    changes.push(
      "EverAccountable stopping on a Mac is no longer always emailed. If it's running again by the Mac's next check-in, " +
      "about a minute later, the stop is only shown on the Dashboard and counted in the weekly Report. " +
      `It's emailed if EverAccountable is still off at that check-in, if there's no check-in within ${holdSeconds / 60} minutes, ` +
      `or if it had already stopped in the past ${repeatSeconds / 3600} hours.`
    );
  }

  if (prev.explainServerUnreachable !== next.explainServerUnreachable) {
    changes.push(
      "When a Device was online but couldn't reach Nightloch's server, and Nightloch kept running, the silence " +
      (next.explainServerUnreachable ? "is no longer listed as needing a conversation." : "is listed as needing a conversation again.")
    );
  }

  const oldResend = prev.secrets.RESEND_API_KEY;
  const newResend = next.secrets.RESEND_API_KEY;
  if (!oldResend.present && newResend.present) {
    changes.push("Secret RESEND_API_KEY was added.");
  } else if (oldResend.present && !newResend.present) {
    changes.push("Secret RESEND_API_KEY was removed.");
  } else if (oldResend.fingerprint !== newResend.fingerprint) {
    changes.push("Secret RESEND_API_KEY was rotated.");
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
     FROM accounts LEFT JOIN account_config_baseline ON account_config_baseline.account_id = accounts.id
     ORDER BY accounts.id`
  ).all<{
    id: number;
    monitored_user_email: string;
    config_hash: string | null;
    snapshot_json: string | null;
    partner_emails: string;
  }>();
  const resend = await summarizeSecret(env.RESEND_API_KEY);
  const dashboardOnly = dashboardOnlySignals(env);
  const watchedPackages = watchedAppPackages(env);
  const updates: D1PreparedStatement[] = [];

  for (const account of accounts) {
    const id = account.id;
    const monitored = normalizeEmail(account.monitored_user_email);
    const snapshot = {
      partnerEmails: (JSON.parse(account.partner_emails) as string[]).sort(),
      monitoredUserEmail: monitored || (id === FIRST_ACCOUNT_ID ? await monitoredUserEmail(env, id) : ""),
      heartbeatGapThresholdSeconds: HEARTBEAT_GAP_THRESHOLD_SECONDS,
      phoneHeartbeatGapThresholdSeconds: PHONE_HEARTBEAT_GAP_THRESHOLD_SECONDS,
      episodeCloseThresholdSeconds: EPISODE_CLOSE_THRESHOLD_SECONDS,
      dashboardOnlySignals: dashboardOnly,
      watchedAppPackages: watchedPackages,
      briefStop: { holdSeconds: BRIEF_STOP_HOLD_SECONDS, repeatSeconds: BRIEF_STOP_REPEAT_SECONDS },
      ...(explainsServerUnreachable(env) ? { explainServerUnreachable: true as const } : {}),
      secrets: { RESEND_API_KEY: resend },
    } satisfies ConfigSnapshot;
    const snapshotJson = JSON.stringify(snapshot);
    const configHash = await sha256Hex(snapshotJson);
    if (account.config_hash === configHash) continue;

    // Advance the baseline and queue its notification atomically, before any external delivery.
    updates.push(db.prepare(
      `INSERT INTO account_config_baseline (account_id, config_hash, snapshot_json, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET config_hash = excluded.config_hash,
         snapshot_json = excluded.snapshot_json, updated_at = excluded.updated_at
       WHERE account_config_baseline.config_hash = ?`
    ).bind(id, configHash, snapshotJson, nowSec, account.config_hash));

    if (account.snapshot_json) {
      const prev = JSON.parse(account.snapshot_json) as ConfigSnapshot;
      const changes = diffConfigs(prev, snapshot);
      if (changes.length > 0 && snapshot.partnerEmails.length > 0) {
        const body = "Nightloch server configuration changed:\n\n" + changes.join("\n");
        // Only queue a transition if the preceding upsert advanced the baseline.
        updates.push(db.prepare(
          `INSERT INTO config_alerts (account_id, body, email_retry_at)
           SELECT ?, ?, ? WHERE changes() > 0`
        ).bind(id, body, nowSec));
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
     RETURNING id, account_id, body`
  ).bind(leasedUntil, nowSec).all<{ id: number; account_id: number; body: string }>();

  const completed: D1PreparedStatement[] = [];
  for (const alert of pending) {
    try {
      await mailSenderFor(alert.account_id).notifyPartners(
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
