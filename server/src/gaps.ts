import { deliveryFor } from "./delivery";
import { sendAlertEmail } from "./email";
import { Env, MailSender } from "./types";

/** Records a finished Heartbeat Gap as an Episode, so the dashboard keeps its history. */
export async function recordGap(
  env: Env,
  macName: string,
  startedAt: number,
  endedAt: number,
  detail: string
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO episodes (mac_name, signal, subject, detail, started_at, last_seen_at, ended_at, delivery)
     VALUES (?, 'heartbeat_gap', 'No Heartbeats', ?, ?, ?, ?, ?)`
  )
    .bind(macName, detail, startedAt, endedAt, endedAt, deliveryFor(env, "heartbeat_gap"))
    .run();
}

/** Emails a Heartbeat Gap Alert unless gaps are on Dashboard-Only Delivery. */
export async function sendGapAlert(
  env: Env,
  mailSender: MailSender,
  macName: string,
  text: string
): Promise<void> {
  if (deliveryFor(env, "heartbeat_gap") === "email") {
    await sendAlertEmail(env.DB, env, mailSender, macName, text);
  }
}
