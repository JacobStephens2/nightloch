import { FIRST_ACCOUNT_ID, monitoredUserEmail, normalizeEmail } from "./accounts";
import { sha256Hex } from "./crypto";
import { dashboardOnlySignals } from "./delivery";
import { getActivePartnerEmails, sendEmailToRecipients } from "./email";
import {
  EPISODE_CLOSE_THRESHOLD_SECONDS,
  Env,
  HEARTBEAT_GAP_THRESHOLD_SECONDS,
  MailSender,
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

async function buildConfigSnapshot(db: D1Database, env: Env): Promise<ConfigSnapshot> {
  const partnerEmails = (await getActivePartnerEmails(db, FIRST_ACCOUNT_ID)).sort();
  return {
    partnerEmails,
    monitoredUserEmail: await monitoredUserEmail(env, FIRST_ACCOUNT_ID),
    heartbeatGapThresholdSeconds: HEARTBEAT_GAP_THRESHOLD_SECONDS,
    episodeCloseThresholdSeconds: EPISODE_CLOSE_THRESHOLD_SECONDS,
    dashboardOnlySignals: dashboardOnlySignals(env),
    secrets: {
      HMAC_SECRET: await summarizeSecret(env.HMAC_SECRET),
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
  db: D1Database,
  env: Env,
  mailSender: MailSender,
  nowSec: number
): Promise<boolean> {
  const snapshot = await buildConfigSnapshot(db, env);
  const snapshotJson = JSON.stringify(snapshot);
  const configHash = await sha256Hex(snapshotJson);

  const existing = await db
    .prepare("SELECT config_hash, snapshot_json FROM config_baseline WHERE id = 1")
    .first<{ config_hash: string; snapshot_json: string }>();

  if (!existing) {
    await db
      .prepare(
        "INSERT INTO config_baseline (id, config_hash, snapshot_json, updated_at) VALUES (1, ?, ?, ?)"
      )
      .bind(configHash, snapshotJson, nowSec)
      .run();
    return false;
  }

  if (existing.config_hash === configHash) {
    return false;
  }

  const prev = JSON.parse(existing.snapshot_json) as ConfigSnapshot;
  const diffLines = diffConfigs(prev, snapshot);

  const unionRecipients = Array.from(
    new Set([...prev.partnerEmails, ...snapshot.partnerEmails])
  ).sort();

  // Save the new baseline first, so a failed write can't resend this every minute.
  await db
    .prepare(
      "UPDATE config_baseline SET config_hash = ?, snapshot_json = ?, updated_at = ? WHERE id = 1"
    )
    .bind(configHash, snapshotJson, nowSec)
    .run();

  if (diffLines.length > 0 && unionRecipients.length > 0) {
    const body = [
      "Nightloch server configuration changed:",
      "",
      ...diffLines,
    ].join("\n");

    await sendEmailToRecipients(
      env,
      mailSender,
      FIRST_ACCOUNT_ID,
      unionRecipients,
      "Accountability check-in needed (server config)",
      body
    );
  }

  return true;
}
