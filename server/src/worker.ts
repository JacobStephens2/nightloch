import { FIRST_ACCOUNT_ID } from "./accounts";
import { checkConfigChanges } from "./config";
import { pruneAuth } from "./auth";
import { pruneEmailHistory, RecordingMailSender } from "./emailHistory";
import { handleSiteRequest, pruneAccessRequests, SITE_HOST, SITE_WWW_HOST } from "./site";
import { handleDashboardRequest } from "./dashboard";
import { deliveryFor } from "./delivery";
import { formatDetectionBody, lateNote, ResendMailSender, sendAlertEmail } from "./email";
import {
  closeStaleEpisodes,
  isNightlochHealth,
  processMonitorTransitions,
  recordHealthTransition,
  recordLateSighting,
  recordSighting,
} from "./episodes";
import { explainGap, recordGap, sendGapAlert, storeOfflinePeriods } from "./gaps";
import { LATEST_HEARTBEATS_CTE } from "./heartbeats";
import { Interval } from "./intervals";
import { authenticateMac, Mac } from "./macs";
import { defaultOnionooFetcher, getRelayStateForAgent, refreshTorRelays } from "./onionoo";
import { addCoverage, maybeSendWeeklyReports, rollupAndPrune } from "./report";
import {
  AccountMailSender,
  Clock,
  DetectionPayload,
  Env,
  HEARTBEAT_GAP_THRESHOLD_SECONDS,
  HeartbeatPayload,
  LATE_DETECTION_MAX_AGE_SECONDS,
  LATE_DETECTION_SECONDS,
  MailSender,
  NoticePayload,
  OfflinePayload,
  OnionooFetcher,
  UninstallingPayload,
  WakePayload,
} from "./types";

export interface WorkerOverrides {
  clock?: Clock;
  mailSender?: MailSender;
  onionooFetcher?: OnionooFetcher;
}

type CheckIn = HeartbeatPayload | DetectionPayload | NoticePayload | OfflinePayload | WakePayload | UninstallingPayload;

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
  mac: Mac,
  kind: NoticePayload["noticeType"] | "wake",
  nowSec: number
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO power_notices (mac_id, account_id, mac_name, kind, received_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(mac_id) DO UPDATE SET mac_name = excluded.mac_name, kind = excluded.kind, received_at = excluded.received_at`
    )
    .bind(mac.mac_id, mac.account_id, mac.mac_name, kind, nowSec)
    .run();
}

async function uninstalledSince(db: D1Database, macId: string, sinceSec: number): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 FROM uninstall_state WHERE mac_id = ? AND uninstalled_at >= ?")
    .bind(macId, sinceSec)
    .first();
  return row !== null;
}

/**
 * A sleep or shutdown notice holds off the gap check, but stopping Nightloch sends one too.
 * The wake report settles it. If a Heartbeat comes first, nothing ever confirmed the notice.
 * Returns when the silence began, or null if there's nothing to record.
 */
async function unconfirmedSilence(db: D1Database, macId: string, nowSec: number): Promise<number | null> {
  const notice = await db
    .prepare("SELECT kind FROM power_notices WHERE mac_id = ? AND kind != 'wake'")
    .bind(macId)
    .first();
  if (!notice) {
    return null;
  }
  const last = await db
    .prepare("SELECT MAX(received_at) AS at FROM heartbeats WHERE mac_id = ?")
    .bind(macId)
    .first<{ at: number | null }>();
  if (!last?.at || nowSec - last.at <= HEARTBEAT_GAP_THRESHOLD_SECONDS) {
    return null;
  }
  return (await uninstalledSince(db, macId, last.at)) ? null : last.at;
}

export function createWorker(overrides: WorkerOverrides = {}) {
  const getClock = (): Clock => overrides.clock ?? { now: () => new Date() };
  const getMailSender = (env: Env, accountId: number): AccountMailSender =>
    new RecordingMailSender(env.DB, overrides.mailSender ?? new ResendMailSender(env.RESEND_API_KEY), getClock(), accountId);
  const getFetcher = (): OnionooFetcher => overrides.onionooFetcher ?? defaultOnionooFetcher;

  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      if (url.hostname === SITE_WWW_HOST) {
        return new Response(null, { status: 301, headers: { Location: `https://${SITE_HOST}/` } });
      }
      if (url.hostname === SITE_HOST) {
        return handleSiteRequest(request, env, {
          nowSec: Math.floor(getClock().now().getTime() / 1000),
          mailSender: getMailSender(env, FIRST_ACCOUNT_ID),
        });
      }
      if (request.method === "GET" && url.pathname === "/health") {
        return jsonResponse({ ok: true });
      }

      const dashboardResponse = await handleDashboardRequest(request, env, {
        nowSec: Math.floor(getClock().now().getTime() / 1000),
        mailSender: getMailSender(env, FIRST_ACCOUNT_ID),
      });
      if (dashboardResponse) {
        return dashboardResponse;
      }

      if (request.method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405);
      }

      const rawBody = await request.text();
      const nowSec = Math.floor(getClock().now().getTime() / 1000);
      const auth = await authenticateMac(request, rawBody, env, nowSec);
      if (!auth.ok) {
        return jsonResponse({ error: auth.reason }, 401);
      }

      let payload: CheckIn;
      try {
        payload = JSON.parse(rawBody) as CheckIn;
      } catch {
        return jsonResponse({ error: "Invalid JSON" }, 400);
      }
      if (typeof payload?.macName !== "string" || !payload.macName) {
        return jsonResponse({ error: "Missing Mac name" }, 400);
      }
      const mac: Mac = { mac_id: auth.mac_id, account_id: auth.account_id, mac_name: payload.macName };
      const mailSender = getMailSender(env, mac.account_id);

      if (url.pathname === "/v1/heartbeat") {
        if (payload.kind !== "heartbeat" || !payload.serial) {
          return jsonResponse({ error: "Invalid heartbeat payload" }, 400);
        }

        const existingGap = await env.DB.prepare(
          "SELECT alert_sent_at, gap_started_at FROM gap_state WHERE mac_id = ?"
        )
          .bind(mac.mac_id)
          .first<{ alert_sent_at: number | null; gap_started_at: number | null }>();
        const unconfirmedSince = existingGap?.alert_sent_at
          ? null
          : await unconfirmedSilence(env.DB, mac.mac_id, nowSec);

        await env.DB.prepare(
          `INSERT INTO heartbeats
           (mac_id, account_id, mac_name, serial, uptime_seconds, received_at, monitors_json, relay_list_version, active_detections_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(
            mac.mac_id,
            mac.account_id,
            mac.mac_name,
            payload.serial,
            payload.uptimeSeconds,
            nowSec,
            JSON.stringify(payload.monitors),
            payload.relayListVersion ?? null,
            JSON.stringify(payload.activeDetections ?? [])
          )
          .run();

        await env.DB.prepare("DELETE FROM uninstall_state WHERE mac_id = ?")
          .bind(mac.mac_id)
          .run();
        await env.DB.prepare("DELETE FROM power_notices WHERE mac_id = ?")
          .bind(mac.mac_id)
          .run();

        if (existingGap?.alert_sent_at) {
          const gapStart = existingGap.gap_started_at ?? existingGap.alert_sent_at;
          const durationSec = Math.max(0, nowSec - gapStart);
          await env.DB.prepare("DELETE FROM gap_state WHERE mac_id = ?")
            .bind(mac.mac_id)
            .run();
          const explanation = await explainGap(env.DB, mac.mac_id, [gapStart, nowSec], []);
          await recordGap(
            env,
            mac,
            [gapStart, nowSec],
            "Heartbeats stopped without a sleep notice",
            explanation
          );
          const reason = explanation.kind === "offline" ? ` ${explanation.detail}.` : "";
          await sendGapAlert(
            env,
            mailSender,
            mac.mac_name,
            `Heartbeats resumed on ${payload.macName} after ${formatGapDuration(durationSec)}.${reason}`
          );
        }

        if (unconfirmedSince !== null) {
          const detail = "The Mac said it was going to sleep or shutting down, but its power log never confirmed it";
          await recordGap(env, mac, [unconfirmedSince, nowSec], detail);
          await sendGapAlert(
            env,
            mailSender,
            mac.mac_name,
            `Nightloch detected an unexplained Heartbeat Gap on ${payload.macName} (${formatGapDuration(nowSec - unconfirmedSince)}). ${detail}.`
          );
        }

        const transitions = await processMonitorTransitions(
          env.DB,
          nowSec,
          mac,
          payload.monitors
        );
        for (const t of transitions) {
          const signal = isNightlochHealth(t.monitorKey) ? "nightloch_health" : "monitor_down";
          // EverAccountable and SIP always email (ADR 0004).
          const delivery = signal === "monitor_down" ? "email" : deliveryFor(env, signal);
          await recordHealthTransition(env.DB, nowSec, mac, t, signal, delivery);
          if (delivery === "dashboard") {
            continue;
          }
          const text = t.isHealthy
            ? `${t.label} recovered on ${payload.macName} at ${payload.timestamp}.`
            : `${t.label} stopped or became unhealthy on ${payload.macName} at ${payload.timestamp}.`;
          await sendAlertEmail(env, mailSender, mac.mac_name, text);
        }

        for (const det of payload.activeDetections ?? []) {
          const delivery = deliveryFor(env, det.signal);
          const { opened } = await recordSighting(
            env.DB,
            nowSec,
            mac,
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
              env,
              mailSender,
              mac.mac_name,
              formatDetectionBody(syntheticDet)
            );
          }
        }

        const relayList = await getRelayStateForAgent(env.DB, payload.relayListVersion ?? null);
        return jsonResponse({ ok: true, relayList });
      }

      if (url.pathname === "/v1/detection") {
        if (payload.kind !== "detection" || !payload.signal || !payload.subject) {
          return jsonResponse({ error: "Invalid detection payload" }, 400);
        }

        const delivery = deliveryFor(env, payload.signal);
        const seen = Math.floor(Date.parse(payload.timestamp) / 1000);
        const late = nowSec - seen > LATE_DETECTION_SECONDS; // false if the timestamp is invalid
        const seenAt = Math.max(seen, nowSec - LATE_DETECTION_MAX_AGE_SECONDS);
        const detail = payload.detail ?? null;
        const { signal, subject } = payload;
        const { opened } = late
          ? await recordLateSighting(env.DB, nowSec, seenAt, mac, signal, subject, detail, delivery)
          : await recordSighting(env.DB, nowSec, mac, signal, subject, detail, delivery);
        if (opened && delivery === "email") {
          await sendAlertEmail(
            env,
            mailSender,
            mac.mac_name,
            formatDetectionBody(payload) + (late ? lateNote(seen) : "")
          );
        }

        return jsonResponse({ ok: true, opened });
      }

      if (url.pathname === "/v1/notice") {
        if (payload.kind !== "notice" || !payload.noticeType) {
          return jsonResponse({ error: "Invalid notice payload" }, 400);
        }

        await setPowerNotice(env.DB, mac, payload.noticeType, nowSec);

        return jsonResponse({ ok: true });
      }

      // Sent on reconnecting, before the Heartbeat or wake report that settles the gap.
      if (url.pathname === "/v1/offline") {
        if (payload.kind !== "offline" || !(await storeOfflinePeriods(env.DB, mac, payload, nowSec))) {
          return jsonResponse({ error: "Invalid offline payload" }, 400);
        }
        return jsonResponse({ ok: true });
      }

      if (url.pathname === "/v1/wake") {
        if (payload.kind !== "wake" || !Array.isArray(payload.powerEvents)) {
          return jsonResponse({ error: "Invalid wake payload" }, 400);
        }

        const lastHb = await env.DB.prepare(
          "SELECT MAX(received_at) AS last_received_at FROM heartbeats WHERE mac_id = ?"
        )
          .bind(mac.mac_id)
          .first<{ last_received_at: number | null }>();

        const gapStart = lastHb?.last_received_at ?? nowSec;
        const gapDuration = Math.max(0, nowSec - gapStart);

        let covered = true;
        if (
          gapDuration > HEARTBEAT_GAP_THRESHOLD_SECONDS &&
          !(await uninstalledSince(env.DB, mac.mac_id, gapStart))
        ) {
          const gap: Interval = [gapStart, nowSec];
          const explanation = await explainGap(env.DB, mac.mac_id, gap, payload.powerEvents);
          covered = explanation.kind !== "unexplained";
          if (explanation.kind === "sleep") {
            await addCoverage(env.DB, mac, [gap], "explained_sleep_minutes");
          } else {
            await recordGap(env, mac, gap, "Not covered by the Mac's power log", explanation);
          }
          if (!covered) {
            await sendGapAlert(
              env,
              mailSender,
              mac.mac_name,
              `Nightloch detected an unexplained Heartbeat Gap on ${payload.macName} (${formatGapDuration(gapDuration)}) not covered by the Mac's power log.`
            );
          }
        }

        // The silence up to now is settled, so any new gap counts from this wake.
        // Without this, a cron run before the next Heartbeat sees the whole sleep as a gap.
        await setPowerNotice(env.DB, mac, "wake", nowSec);
        await env.DB.prepare("DELETE FROM gap_state WHERE mac_id = ?")
          .bind(mac.mac_id)
          .run();

        return jsonResponse({ ok: true, covered });
      }

      if (url.pathname === "/v1/uninstalling") {
        if (payload.kind !== "uninstalling") {
          return jsonResponse({ error: "Invalid uninstalling payload" }, 400);
        }

        await env.DB.prepare(
          `INSERT INTO uninstall_state (mac_id, account_id, mac_name, uninstalled_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(mac_id) DO UPDATE SET mac_name = excluded.mac_name, uninstalled_at = excluded.uninstalled_at`
        )
          .bind(mac.mac_id, mac.account_id, mac.mac_name, nowSec)
          .run();

        const openGap = await env.DB.prepare(
          "SELECT gap_started_at FROM gap_state WHERE mac_id = ? AND gap_started_at IS NOT NULL"
        )
          .bind(mac.mac_id)
          .first<{ gap_started_at: number }>();
        await env.DB.prepare("DELETE FROM gap_state WHERE mac_id = ?")
          .bind(mac.mac_id)
          .run();
        if (openGap) {
          await recordGap(env, mac, [openGap.gap_started_at, nowSec], "Heartbeats stopped, then Nightloch was uninstalled");
        }

        await sendAlertEmail(
          env,
          mailSender,
          mac.mac_name,
          `Nightloch was uninstalled from ${payload.macName} at ${payload.timestamp}.`
        );

        return jsonResponse({ ok: true });
      }

      return jsonResponse({ error: "Not found" }, 404);
    },

    async scheduled(_event: ScheduledController, env: Env): Promise<void> {
      const nowDate = getClock().now();
      const nowSec = Math.floor(nowDate.getTime() / 1000);
      const mailSenderFor = (accountId: number) => getMailSender(env, accountId);

      // 1. Alert on server config changes (Issue #6)
      const { results: accounts } = await env.DB.prepare("SELECT id FROM accounts ORDER BY id").all<{ id: number }>();
      for (const { id } of accounts) {
        try {
          await checkConfigChanges(env, mailSenderFor(id), nowSec);
        } catch (err) {
          console.error("could not check configuration changes for Account", id, err);
        }
      }

      // 2. Close episodes silent for > 30 minutes
      await closeStaleEpisodes(env.DB, nowSec);

      // 3. Check Heartbeat Gaps (> 10 minutes since last heartbeat per Mac)
      const { results: latestRows } = await env.DB.prepare(
        `${LATEST_HEARTBEATS_CTE}
         SELECT mac_id, account_id, mac_name, received_at AS last_received_at FROM latest WHERE received_at < ?`
      ).bind(nowSec - HEARTBEAT_GAP_THRESHOLD_SECONDS).all<Mac & { last_received_at: number }>();

      for (const row of latestRows) {
        if (await uninstalledSince(env.DB, row.mac_id, row.last_received_at)) {
          continue;
        }

        const notice = await env.DB.prepare(
          "SELECT kind, received_at FROM power_notices WHERE mac_id = ?"
        )
          .bind(row.mac_id)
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
          "SELECT alert_sent_at FROM gap_state WHERE mac_id = ?"
        )
          .bind(row.mac_id)
          .first<{ alert_sent_at: number | null }>();
        if (existingGap?.alert_sent_at) {
          continue;
        }

        // Record the alert before sending it: if D1 rejects the write (e.g. the
        // daily write limit), no email goes out, rather than one every minute.
        await env.DB.prepare(
          `INSERT INTO gap_state (mac_id, account_id, mac_name, alert_sent_at, gap_started_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(mac_id) DO UPDATE SET
             mac_name = excluded.mac_name,
             alert_sent_at = excluded.alert_sent_at,
             gap_started_at = excluded.gap_started_at`
        )
          .bind(row.mac_id, row.account_id, row.mac_name, nowSec, silentSince)
          .run();
        const minutesSilent = Math.floor((nowSec - silentSince) / 60);
        try {
          await sendGapAlert(
            env,
            mailSenderFor(row.account_id),
            row.mac_name,
            `Nightloch has not received a Heartbeat from ${row.mac_name} for ${minutesSilent} minutes.`
          );
        } catch (err) {
          console.error("could not send the Heartbeat Gap Alert for Mac", row.mac_id, err);
        }
      }

      // 4. Refresh Tor relay list hourly from Onionoo
      await refreshTorRelays(env.DB, nowSec, getFetcher());

      // 5. Hourly: roll up Heartbeats and prune. Every minute would read too many D1 rows.
      if (nowDate.getUTCMinutes() === 0) {
        await rollupAndPrune(env.DB, nowSec);
        await pruneAuth(env.DB, nowSec);
        await pruneEmailHistory(env.DB, nowSec);
        await pruneAccessRequests(env.DB, nowSec);
      }

      // 6. Send the Sunday 8pm ET Report
      await maybeSendWeeklyReports(env, accounts.map(({ id }) => id), mailSenderFor, nowDate);
    },
  };
}
