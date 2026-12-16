import { FIRST_ACCOUNT_ID, monitoredUserEmail, normalizeEmail } from "./accounts";
import { sha256Hex } from "./crypto";
import { dashboardOnlySignals } from "./delivery";
import { MailSenderForAccount } from "./email";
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

    if (account.snapshot_json) {
      const prev = JSON.parse(account.snapshot_json) as ConfigSnapshot;
      const changes = diffConfigs(prev, snapshot);
      const recipients = Array.from(new Set([...prev.partnerEmails, ...snapshot.partnerEmails])).sort();
      if (changes.length > 0 && recipients.length > 0) {
        try {
          await mailSenderFor(id).sendToRecipients(
            recipients,
            "Accountability check-in needed (server config)",
            "Nightloch server configuration changed:\n\n" + changes.join("\n")
          );
        } catch (err) {
          console.error("could not send config-change Alert", err);
          continue;
        }
      }
    }
    // A failed delivery leaves just this Account's previous baseline available for retry.
    await db.prepare(
      `INSERT INTO config_baseline (account_id, config_hash, snapshot_json, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET config_hash = excluded.config_hash,
         snapshot_json = excluded.snapshot_json, updated_at = excluded.updated_at`
    ).bind(id, configHash, snapshotJson, nowSec).run();
  }
}
