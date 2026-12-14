import { checkConfigChanges } from "./config";
import { pruneAuth } from "./auth";
import { handleDashboardRequest } from "./dashboard";
import { deliveryFor } from "./delivery";
import { formatDetectionBody, ResendMailSender, sendAlertEmail } from "./email";
import {
  closeStaleEpisodes,
  isNightlochHealth,
  processMonitorTransitions,
  recordHealthTransition,
  recordSighting,
} from "./episodes";
import { recordGap, sendGapAlert } from "./gaps";
import { LATEST_HEARTBEATS_CTE } from "./heartbeats";
import { verifySignedRequest } from "./hmac";
import { defaultOnionooFetcher, getRelayStateForAgent, refreshTorRelays } from "./onionoo";
import { addCoverageMinutes, maybeSendWeeklyReport, rollupAndPrune } from "./report";
import {
  Clock,
  DetectionPayload,
  Env,
  HEARTBEAT_GAP_THRESHOLD_SECONDS,
  HeartbeatPayload,
  MailSender,
  NoticePayload,
  OnionooFetcher,
  PowerEvent,
  UninstallingPayload,
  WakePayload,
} from "./types";

export interface WorkerOverrides {
  clock?: Clock;
  mailSender?: MailSender;
  onionooFetcher?: OnionooFetcher;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function formatGapDuration(seconds: number): string {
  const mins = Math.max(1, Math.round(seconds / 60));
  if (mins < 60) {
    return `${mins} minutes`;
  }
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem === 0 ? `${hrs}h` : `${hrs}h ${rem}m`;
}

/** The Mac's latest power state since its last Heartbeat. The next Heartbeat clears it. */
async function setPowerNotice(
  db: D1Database,
  macName: string,
  kind: NoticePayload["noticeType"] | "wake",
  nowSec: number
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO power_notices (mac_name, kind, received_at) VALUES (?, ?, ?)
       ON CONFLICT(mac_name) DO UPDATE SET kind = excluded.kind, received_at = excluded.received_at`
    )
    .bind(macName, kind, nowSec)
    .run();
}

export function isGapCoveredByPowerLog(
  gapStartSec: number,
  gapEndSec: number,
  events: PowerEvent[]
): boolean {
  if (gapEndSec - gapStartSec <= HEARTBEAT_GAP_THRESHOLD_SECONDS) {
    return true;
  }

  const parsed = events
    .map((e) => ({ kind: e.kind, ts: Math.floor(Date.parse(e.timestamp) / 1000) }))
    .filter((e) => Number.isFinite(e.ts))
    .sort((a, b) => a.ts - b.ts);

  let coveredSeconds = 0;
  let sleepStart: number | null = null;

  for (const ev of parsed) {
    if (ev.kind === "sleep" || ev.kind === "shutdown") {
      if (sleepStart === null) {
        sleepStart = ev.ts;
      }
    } else if (ev.kind === "wake" || ev.kind === "boot") {
      if (sleepStart !== null) {
        const s = Math.max(sleepStart, gapStartSec);
        const e = Math.min(ev.ts, gapEndSec);
        if (e > s) {
          coveredSeconds += e - s;
        }
        sleepStart = null;
      }
    }
  }

  if (coveredSeconds === 0) {
    return false;
  }

  const uncovered = Math.max(0, gapEndSec - gapStartSec - coveredSeconds);
  return uncovered <= HEARTBEAT_GAP_THRESHOLD_SECONDS;
}

export function createWorker(overrides: WorkerOverrides = {}) {
  const getClock = (): Clock => overrides.clock ?? { now: () => new Date() };
  const getMailSender = (env: Env): MailSender =>
    overrides.mailSender ?? new ResendMailSender(env.RESEND_API_KEY);
  const getFetcher = (): OnionooFetcher => overrides.onionooFetcher ?? defaultOnionooFetcher;

  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/health") {
        return jsonResponse({ ok: true });
      }

      const dashboardResponse = await handleDashboardRequest(request, env, {
        nowSec: Math.floor(getClock().now().getTime() / 1000),
        mailSender: getMailSender(env),
      });
      if (dashboardResponse) {
        return dashboardResponse;
      }

      if (request.method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405);
      }

      const rawBody = await request.text();
      const nowSec = Math.floor(getClock().now().getTime() / 1000);
      const auth = await verifySignedRequest(request, rawBody, env.HMAC_SECRET, nowSec);
      if (!auth.ok) {
        return jsonResponse({ error: auth.reason }, 401);
      }

      const mailSender = getMailSender(env);

      if (url.pathname === "/v1/heartbeat") {
        let payload: HeartbeatPayload;
        try {
          payload = JSON.parse(rawBody) as HeartbeatPayload;
        } catch {
          return jsonResponse({ error: "Invalid JSON" }, 400);
        }
        if (payload.kind !== "heartbeat" || !payload.macName || !payload.serial) {
          return jsonResponse({ error: "Invalid heartbeat payload" }, 400);
        }

        const existingGap = await env.DB.prepare(
          "SELECT alert_sent_at, gap_started_at FROM gap_state WHERE mac_name = ?"
        )
          .bind(payload.macName)
          .first<{ alert_sent_at: number | null; gap_started_at: number | null }>();

        await env.DB.prepare(
          `INSERT INTO heartbeats
           (mac_name, serial, uptime_seconds, received_at, monitors_json, relay_list_version, active_detections_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(
            payload.macName,
            payload.serial,
            payload.uptimeSeconds,
            nowSec,
            JSON.stringify(payload.monitors),
            payload.relayListVersion ?? null,
            JSON.stringify(payload.activeDetections ?? [])
          )
          .run();

        await env.DB.prepare("DELETE FROM uninstall_state WHERE mac_name = ?")
          .bind(payload.macName)
          .run();
        await env.DB.prepare("DELETE FROM power_notices WHERE mac_name = ?")
          .bind(payload.macName)
          .run();

        if (existingGap?.alert_sent_at) {
          const gapStart = existingGap.gap_started_at ?? existingGap.alert_sent_at;
          const durationSec = Math.max(0, nowSec - gapStart);
          await env.DB.prepare("DELETE FROM gap_state WHERE mac_name = ?")
            .bind(payload.macName)
            .run();
          await recordGap(env, payload.macName, gapStart, nowSec, "Heartbeats stopped without a sleep notice");
          await sendGapAlert(
            env,
            mailSender,
            payload.macName,
            `Heartbeats resumed on ${payload.macName} after ${formatGapDuration(durationSec)}.`
          );
        }

        const transitions = await processMonitorTransitions(
          env.DB,
          nowSec,
          payload.macName,
          payload.monitors
        );
        for (const t of transitions) {
          const signal = isNightlochHealth(t.monitorKey) ? "nightloch_health" : "monitor_down";
          // EverAccountable and SIP always email (ADR 0004).
          const delivery = signal === "monitor_down" ? "email" : deliveryFor(env, signal);
          await recordHealthTransition(env.DB, nowSec, payload.macName, t, signal, delivery);
          if (delivery === "dashboard") {
            continue;
          }
          const text = t.isHealthy
            ? `${t.label} recovered on ${payload.macName} at ${payload.timestamp}.`
            : `${t.label} stopped or became unhealthy on ${payload.macName} at ${payload.timestamp}.`;
          await sendAlertEmail(env.DB, env, mailSender, payload.macName, text);
        }

        for (const det of payload.activeDetections ?? []) {
          const delivery = deliveryFor(env, det.signal);
          const { opened } = await recordSighting(
            env.DB,
            nowSec,
            payload.macName,
            det.signal,
            det.subject,
            null,
            delivery
          );
          if (opened && delivery === "email") {
            const syntheticDet: DetectionPayload = {
              kind: "detection",
              macName: payload.macName,
              signal: det.signal,
              subject: det.subject,
              detail: "reported in heartbeat",
              timestamp: payload.timestamp,
            };
            await sendAlertEmail(
              env.DB,
              env,
              mailSender,
              payload.macName,
              formatDetectionBody(syntheticDet)
            );
          }
        }

        const relayList = await getRelayStateForAgent(env.DB, payload.relayListVersion ?? null);
        return jsonResponse({ ok: true, relayList });
      }

      if (url.pathname === "/v1/detection") {
        let payload: DetectionPayload;
        try {
          payload = JSON.parse(rawBody) as DetectionPayload;
        } catch {
          return jsonResponse({ error: "Invalid JSON" }, 400);
        }
        if (payload.kind !== "detection" || !payload.macName || !payload.signal || !payload.subject) {
          return jsonResponse({ error: "Invalid detection payload" }, 400);
        }

        const delivery = deliveryFor(env, payload.signal);
        const { opened } = await recordSighting(
          env.DB,
          nowSec,
          payload.macName,
          payload.signal,
          payload.subject,
          payload.detail ?? null,
          delivery
        );
        if (opened && delivery === "email") {
          await sendAlertEmail(
            env.DB,
            env,
            mailSender,
            payload.macName,
            formatDetectionBody(payload)
          );
        }

        return jsonResponse({ ok: true, opened });
      }

      if (url.pathname === "/v1/notice") {
        let payload: NoticePayload;
        try {
          payload = JSON.parse(rawBody) as NoticePayload;
        } catch {
          return jsonResponse({ error: "Invalid JSON" }, 400);
        }
        if (payload.kind !== "notice" || !payload.macName || !payload.noticeType) {
          return jsonResponse({ error: "Invalid notice payload" }, 400);
        }

        await setPowerNotice(env.DB, payload.macName, payload.noticeType, nowSec);

        return jsonResponse({ ok: true });
      }

      if (url.pathname === "/v1/wake") {
        let payload: WakePayload;
        try {
          payload = JSON.parse(rawBody) as WakePayload;
        } catch {
          return jsonResponse({ error: "Invalid JSON" }, 400);
        }
        if (payload.kind !== "wake" || !payload.macName || !Array.isArray(payload.powerEvents)) {
          return jsonResponse({ error: "Invalid wake payload" }, 400);
        }

        const lastHb = await env.DB.prepare(
          "SELECT MAX(received_at) AS last_received_at FROM heartbeats WHERE mac_name = ?"
        )
          .bind(payload.macName)
          .first<{ last_received_at: number | null }>();

        const gapStart = lastHb?.last_received_at ?? nowSec;
        const gapDuration = Math.max(0, nowSec - gapStart);

        let covered = true;
        if (gapDuration > HEARTBEAT_GAP_THRESHOLD_SECONDS) {
          covered = isGapCoveredByPowerLog(gapStart, nowSec, payload.powerEvents);
          if (covered) {
            await addCoverageMinutes(
              env.DB,
              payload.macName,
              gapStart,
              nowSec,
              "explained_sleep_minutes"
            );
          } else {
            await recordGap(env, payload.macName, gapStart, nowSec, "Not covered by the Mac's power log");
            await sendGapAlert(
              env,
              mailSender,
              payload.macName,
              `Nightloch detected an unexplained Heartbeat Gap on ${payload.macName} (${formatGapDuration(gapDuration)}) not covered by the Mac's power log.`
            );
          }
        }

        // The silence up to now is settled, so any new gap counts from this wake.
        // Without this, a cron run before the next Heartbeat sees the whole sleep as a gap.
        await setPowerNotice(env.DB, payload.macName, "wake", nowSec);
        await env.DB.prepare("DELETE FROM gap_state WHERE mac_name = ?")
          .bind(payload.macName)
          .run();

        return jsonResponse({ ok: true, covered });
      }

      if (url.pathname === "/v1/uninstalling") {
        let payload: UninstallingPayload;
        try {
          payload = JSON.parse(rawBody) as UninstallingPayload;
        } catch {
          return jsonResponse({ error: "Invalid JSON" }, 400);
        }
        if (payload.kind !== "uninstalling" || !payload.macName) {
          return jsonResponse({ error: "Invalid uninstalling payload" }, 400);
        }

        await env.DB.prepare(
          `INSERT INTO uninstall_state (mac_name, uninstalled_at) VALUES (?, ?)
           ON CONFLICT(mac_name) DO UPDATE SET uninstalled_at = excluded.uninstalled_at`
        )
          .bind(payload.macName, nowSec)
          .run();

        const openGap = await env.DB.prepare(
          "SELECT gap_started_at FROM gap_state WHERE mac_name = ? AND gap_started_at IS NOT NULL"
        )
          .bind(payload.macName)
          .first<{ gap_started_at: number }>();
        await env.DB.prepare("DELETE FROM gap_state WHERE mac_name = ?")
          .bind(payload.macName)
          .run();
        if (openGap) {
          await recordGap(env, payload.macName, openGap.gap_started_at, nowSec, "Heartbeats stopped, then Nightloch was uninstalled");
        }

        await sendAlertEmail(
          env.DB,
          env,
          mailSender,
          payload.macName,
          `Nightloch was uninstalled from ${payload.macName} at ${payload.timestamp}.`
        );

        return jsonResponse({ ok: true });
      }

      return jsonResponse({ error: "Not found" }, 404);
    },

    async scheduled(_event: ScheduledController, env: Env): Promise<void> {
      const nowDate = getClock().now();
      const nowSec = Math.floor(nowDate.getTime() / 1000);
      const mailSender = getMailSender(env);

      // 1. Alert on server config changes (Issue #6)
      await checkConfigChanges(env.DB, env, mailSender, nowSec);

      // 2. Close episodes silent for > 30 minutes
      await closeStaleEpisodes(env.DB, nowSec);

      // 3. Check Heartbeat Gaps (> 10 minutes since last heartbeat per Mac)
      const { results: latestRows } = await env.DB.prepare(
        `${LATEST_HEARTBEATS_CTE} SELECT mac_name, received_at AS last_received_at FROM latest`
      ).all<{ mac_name: string; last_received_at: number }>();

      for (const row of latestRows) {
        if (nowSec - row.last_received_at <= HEARTBEAT_GAP_THRESHOLD_SECONDS) {
          continue;
        }

        const uninstalled = await env.DB.prepare(
          "SELECT uninstalled_at FROM uninstall_state WHERE mac_name = ?"
        )
          .bind(row.mac_name)
          .first<{ uninstalled_at: number }>();
        if (uninstalled && uninstalled.uninstalled_at >= row.last_received_at) {
          continue;
        }

        const notice = await env.DB.prepare(
          "SELECT kind, received_at FROM power_notices WHERE mac_name = ?"
        )
          .bind(row.mac_name)
          .first<{ kind: string; received_at: number }>();
        let silentSince = row.last_received_at;
        if (notice && notice.received_at >= row.last_received_at) {
          if (notice.kind !== "wake") {
            continue;
          }
          silentSince = notice.received_at;
          if (nowSec - silentSince <= HEARTBEAT_GAP_THRESHOLD_SECONDS) {
            continue;
          }
        }

        const existingGap = await env.DB.prepare(
          "SELECT alert_sent_at FROM gap_state WHERE mac_name = ?"
        )
          .bind(row.mac_name)
          .first<{ alert_sent_at: number | null }>();
        if (existingGap?.alert_sent_at) {
          continue;
        }

        // Record the alert before sending it: if D1 rejects the write (e.g. the
        // daily write limit), no email goes out, rather than one every minute.
        await env.DB.prepare(
          `INSERT INTO gap_state (mac_name, alert_sent_at, gap_started_at) VALUES (?, ?, ?)
           ON CONFLICT(mac_name) DO UPDATE SET
             alert_sent_at = excluded.alert_sent_at,
             gap_started_at = excluded.gap_started_at`
        )
          .bind(row.mac_name, nowSec, silentSince)
          .run();
        const minutesSilent = Math.floor((nowSec - silentSince) / 60);
        await sendGapAlert(
          env,
          mailSender,
          row.mac_name,
          `Nightloch has not received a Heartbeat from ${row.mac_name} for ${minutesSilent} minutes.`
        );
      }

      // 4. Refresh Tor relay list hourly from Onionoo
      await refreshTorRelays(env.DB, nowSec, getFetcher());

      // 5. Hourly: roll up Heartbeats and prune. Every minute would read too many D1 rows.
      if (nowDate.getUTCMinutes() === 0) {
        await rollupAndPrune(env.DB, nowSec);
        await pruneAuth(env.DB, nowSec);
      }

      // 6. Send the Sunday 8pm ET Report
      await maybeSendWeeklyReport(env.DB, env, mailSender, nowDate);
    },
  };
}
