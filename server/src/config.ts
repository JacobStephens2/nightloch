import { monitoredUserEmail, normalizeEmail } from "./accounts";
import { sha256Hex } from "./crypto";
import { dashboardOnlySignals } from "./delivery";
import { getActivePartnerEmails, sendEmailToRecipients } from "./email";
import {
  AccountMailSender,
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

async function buildConfigSnapshot(env: Env, accountId: number): Promise<ConfigSnapshot> {
  const partnerEmails = (await getActivePartnerEmails(env.DB, accountId)).sort();
  return {
    partnerEmails,
    monitoredUserEmail: await monitoredUserEmail(env, accountId),
    heartbeatGapThresholdSeconds: HEARTBEAT_GAP_THRESHOLD_SECONDS,
    episodeCloseThresholdSeconds: EPISODE_CLOSE_THRESHOLD_SECONDS,
    dashboardOnlySignals: dashboardOnlySignals(env),
    secrets: {
      RESEND_API_KEY: await summarizeSecret(env.RESEND_API_KEY),
    },
  };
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

  const prevDashboardOnly = prev.dashboardOnlySignals ?? [];
  const nextDashboardOnly = next.dashboardOnlySignals ?? [];
  if (JSON.stringify(prevDashboardOnly) !== JSON.stringify(nextDashboardOnly)) {
    changes.push(
      `Signals recorded on the dashboard but no longer emailed changed:\n  old: ${prevDashboardOnly.join(", ") || "(none)"}\n  new: ${nextDashboardOnly.join(", ") || "(none)"}`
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
  mailSender: AccountMailSender,
  nowSec: number
): Promise<void> {
  const db = env.DB;
  const { accountId } = mailSender;
  const snapshot = await buildConfigSnapshot(env, accountId);
  const snapshotJson = JSON.stringify(snapshot);
  const configHash = await sha256Hex(snapshotJson);

  const existing = await db
    .prepare("SELECT config_hash, snapshot_json, updated_at FROM config_baseline WHERE account_id = ?")
    .bind(accountId)
    .first<{ config_hash: string; snapshot_json: string; updated_at: number }>();

  if (!existing) {
    await db
      .prepare(
        "INSERT INTO config_baseline (account_id, config_hash, snapshot_json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(account_id) DO NOTHING"
      )
      .bind(accountId, configHash, snapshotJson, nowSec)
      .run();
    return;
  }

  if (existing.config_hash === configHash) {
    return;
  }

  const prev = JSON.parse(existing.snapshot_json) as ConfigSnapshot;
  const diffLines = diffConfigs(prev, snapshot);

  const unionRecipients = Array.from(
    new Set([...prev.partnerEmails, ...snapshot.partnerEmails])
  ).sort();

  // Claim the change before sending so concurrent runs only send it once.
  const updated = await db
    .prepare(
      `UPDATE config_baseline SET config_hash = ?, snapshot_json = ?, updated_at = ?
       WHERE account_id = ? AND config_hash = ?`
    )
    .bind(configHash, snapshotJson, nowSec, accountId, existing.config_hash)
    .run();

  if (updated.meta.changes > 0 && diffLines.length > 0 && unionRecipients.length > 0) {
    const body = [
      "Nightloch server configuration changed:",
      "",
      ...diffLines,
    ].join("\n");

    try {
      await sendEmailToRecipients(
        env,
        mailSender,
        unionRecipients,
        "Accountability check-in needed (server config)",
        body
      );
    } catch (error) {
      // Let the next scheduled run retry unless a newer run changed this Account's baseline.
      await db.prepare(
        `UPDATE config_baseline SET config_hash = ?, snapshot_json = ?, updated_at = ?
         WHERE account_id = ? AND config_hash = ? AND updated_at = ?`
      )
        .bind(existing.config_hash, existing.snapshot_json, existing.updated_at, accountId, configHash, nowSec)
        .run();
      throw error;
    }
  }
}
