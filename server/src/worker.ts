import { pruneSignups, sendSignupNotice } from "./signup";
import { pruneAccessRequests } from "./accessRequests";
import { pruneAppChanges, recordAppChange } from "./appChanges";
import { prepareClockReading, settleFromClocks } from "./clockGaps";
import { parseClockReading, StoredClockReading } from "./clocks";
import { checkConfigChanges } from "./config";
import { pruneAuth } from "./auth";
import { ACCESS_REQUEST_EMAIL_HISTORY_SCOPE, pruneEmailHistory, RecordingMailSender } from "./emailHistory";
import { handleSiteRequest, SITE_HOST, SITE_WWW_HOST } from "./site";
import { handleDashboardRequest } from "./dashboard";
import { deliveryFor } from "./delivery";
import { deliverPendingDeviceAdminAlert, deviceAdminObservedAt, pruneDeviceAdminObservations, recordDeviceAdminDisabled, recordDeviceAdminEnabled } from "./deviceAdmin";
import { ACCOUNT_DEPARTURE_NOTICE_DUE, completeMacDepartures, deliverAccountDepartureNotices, deliverMacDepartureNotices } from "./departures";
import { accountMailSender, AccountMailSender, formatDetectionBody, lateNote, ResendMailSender, sendAlertEmail } from "./email";
import { handleEnrollment, pruneEnrollmentCodes } from "./enrollment";
import {
  closeStaleEpisodes,
  deliverHeldMonitorAlert,
  isNightlochHealth,
  processMonitorTransitions,
  recordHealthTransition,
  recordLateSighting,
  recordSighting,
  releaseHeldMonitorAlert,
} from "./episodes";
import { deliverClosedGapAlert, deliverHeartbeatGapAlerts, explainGap, explainPhoneGap, heartbeatGapThreshold, prepareGapRecord, prepareOpenHeartbeatGaps, recordClosedGap, recordGap, sendGapAlert, storeOfflinePeriods, uninstalledSince } from "./gaps";
import { prepareHeartbeat } from "./heartbeats";
import { Interval } from "./intervals";
import { authenticateDevice, DEVICE_KIND_LABEL, Device } from "./macs";
import { defaultOnionooFetcher, getRelayStateForAgent, refreshTorRelays } from "./onionoo";
import { parsePhoneGapHistory } from "./phoneGaps";
import { deliverPhoneMonitorAlerts, recordPhoneMonitorReadings } from "./phoneMonitors";
import { refreshLatestReleases, RELEASE_REFRESH_CRON } from "./releases";
import { phoneHeartbeatSlot, REPORT_HISTORY_DAYS, rollupAndPrune } from "./report";
import {
  Clock,
  DEVICE_ADMIN_DISABLED,
  DetectionPayload,
  DeviceAdminDisabledPayload,
  Env,
  HeartbeatPayload,
  LATE_DETECTION_MAX_AGE_SECONDS,
  LATE_DETECTION_SECONDS,
  MailSender,
  NoticePayload,
  OfflinePayload,
  OnionooFetcher,
  UninstallingPayload,
  WATCHED_APP_INSTALL,
  WakePayload,
  WriteGuard,
} from "./types";
import { deliverWatchedAppAlerts } from "./watchedApps";
import { sendWeeklyReports } from "./weeklyReports";

export interface WorkerOverrides {
  clock?: Clock;
  mailSender?: MailSender;
  onionooFetcher?: OnionooFetcher;
  releaseFetcher?: typeof fetch;
}

type CheckIn = HeartbeatPayload | DetectionPayload | NoticePayload | OfflinePayload | WakePayload | UninstallingPayload | DeviceAdminDisabledPayload;
const SERVER_ONLY_PHONE_SIGNALS: readonly string[] = [DEVICE_ADMIN_DISABLED, WATCHED_APP_INSTALL];
type OpenGap = {
  alert_sent_at: number | null;
  gap_started_at: number | null;
  last_heartbeat_at: number | null;
  last_phone_heartbeat_sent_at: number | null;
};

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

/** Null if the check-in has no Clock Ledger, undefined if it's malformed. */
function clockReading(clocks: unknown, receivedAt: number, signedAt: number): StoredClockReading | null | undefined {
  if (clocks === undefined) return null;
  const reading = parseClockReading(clocks);
  return reading ? { ...reading, receivedAt, signedAt } : undefined;
}

/** The Mac's latest power state since its last Heartbeat. The next Heartbeat clears it. */
function preparePowerNotice(
  db: D1Database,
  mac: Device,
  kind: NoticePayload["noticeType"] | "wake",
  nowSec: number,
  guard?: WriteGuard
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO mac_power_notices (mac_id, account_id, mac_name, kind, received_at)
       SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM macs WHERE id = ?1)${guard?.sql ?? ""}
       ON CONFLICT(mac_id) DO UPDATE SET mac_name = excluded.mac_name, kind = excluded.kind, received_at = excluded.received_at`
    )
    .bind(mac.mac_id, mac.account_id, mac.mac_name, kind, nowSec, ...(guard?.values ?? []));
}

/**
 * A sleep or shutdown notice holds off the gap check, but stopping Nightloch sends one too.
 * The wake report settles it. If a Heartbeat comes first, nothing ever confirmed the notice.
 * Returns when the silence began, or null if there's nothing to record.
 */
async function unconfirmedSilence(db: D1Database, mac: Device, nowSec: number): Promise<number | null> {
  const notice = await db
    .prepare("SELECT kind FROM mac_power_notices WHERE mac_id = ? AND kind != 'wake'")
    .bind(mac.mac_id)
    .first();
  if (!notice) {
    return null;
  }
  const last = await db
    .prepare("SELECT MAX(received_at) AS at FROM heartbeats WHERE mac_id = ?")
    .bind(mac.mac_id)
    .first<{ at: number | null }>();
  if (!last?.at || nowSec - last.at <= heartbeatGapThreshold(mac.kind)) {
    return null;
  }
  return (await uninstalledSince(db, mac.mac_id, last.at)) ? null : last.at;
}

export function createWorker(overrides: WorkerOverrides = {}) {
  const getClock = (): Clock => overrides.clock ?? { now: () => new Date() };
  const getMailTransport = (env: Env): MailSender => overrides.mailSender ?? new ResendMailSender(env.RESEND_API_KEY);
  const getMailSender = (env: Env, accountId: number): AccountMailSender =>
    accountMailSender(env, accountId, getMailTransport(env), getClock());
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
          mailSender: new RecordingMailSender(env.DB, getMailTransport(env), getClock(), ACCESS_REQUEST_EMAIL_HISTORY_SCOPE),
        });
      }
      if (request.method === "GET" && url.pathname === "/health") {
        return jsonResponse({ ok: true });
      }
      if (request.method === "POST" && url.pathname === "/v1/enroll") {
        return handleEnrollment(request, env, getClock(), (accountId) => getMailSender(env, accountId));
      }

      const dashboardResponse = await handleDashboardRequest(request, env, {
        nowSec: Math.floor(getClock().now().getTime() / 1000),
        mailSenderFor: (accountId) => getMailSender(env, accountId),
        operatorMailSender: getMailTransport(env),
      });
      if (dashboardResponse) {
        return dashboardResponse;
      }

      if (request.method !== "POST") {
        return jsonResponse({ error: "Method not allowed" }, 405);
      }

      const rawBody = await request.text();
      const checkingKey = url.pathname === "/v1/check-key";
      // The HMAC covers the body but not the path. Require a body specific to this check.
      if (checkingKey && rawBody !== '{"kind":"key-check"}') {
        return jsonResponse({ error: "Invalid key check payload" }, 400);
      }
      const receivedAtMs = getClock().now().getTime();
      const nowSec = Math.floor(receivedAtMs / 1000);
      const auth = await authenticateDevice(request, rawBody, env, nowSec);
      if (checkingKey && (auth.ok || "keyRefused" in auth)) {
        return jsonResponse({ accepted: auth.ok }, auth.ok ? 200 : 401);
      }
      if (!auth.ok) {
        return jsonResponse({ error: auth.reason }, 401);
      }

      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch {
        return jsonResponse({ error: "Invalid JSON" }, 400);
      }
      if (url.pathname === "/v1/app-change") {
        if (auth.kind !== "phone") return jsonResponse({ error: "Only Phones can send App Changes" }, 403);
        return await recordAppChange(env, auth.mac_id, auth.account_id, body, nowSec, auth.signedAtSec,
          (accountId) => getMailSender(env, accountId))
          ? jsonResponse({ ok: true })
          : jsonResponse({ error: "Invalid App Change payload" }, 400);
      }

      const payload = body as CheckIn;
      if (typeof payload?.macName !== "string" || !payload.macName) {
        return jsonResponse({ error: `Missing ${DEVICE_KIND_LABEL[auth.kind]} name` }, 400);
      }
      const mac: Device = { mac_id: auth.mac_id, account_id: auth.account_id, mac_name: payload.macName, kind: auth.kind };
      const mailSender = getMailSender(env, mac.account_id);

      if (url.pathname === "/v1/device-admin-disabled") {
        const observedAt = deviceAdminObservedAt(payload.timestamp, nowSec);
        if (mac.kind !== "phone" || payload.kind !== "device-admin-disabled" || observedAt === null) {
          return jsonResponse({ error: "Invalid device admin payload" }, 400);
        }
        await recordDeviceAdminDisabled(env.DB, mac, observedAt, nowSec, "notice", mailSender);
        return jsonResponse({ ok: true });
      }

      if (url.pathname === "/v1/heartbeat") {
        if (payload.kind !== "heartbeat" || (mac.kind === "mac" && !payload.serial)) {
          return jsonResponse({ error: "Invalid heartbeat payload" }, 400);
        }

        const reportsDeviceAdmin = mac.kind === "phone" && payload.deviceAdminEnabled !== undefined;
        const observedAt = reportsDeviceAdmin ? deviceAdminObservedAt(payload.timestamp, nowSec) : null;
        if (reportsDeviceAdmin && (typeof payload.deviceAdminEnabled !== "boolean" || observedAt === null)) {
          return jsonResponse({ error: "Invalid device admin state" }, 400);
        }
        const reportedGapHistory = mac.kind === "phone" ? payload.gapHistory : undefined;
        const gapHistory = reportedGapHistory === undefined ? null : parsePhoneGapHistory(reportedGapHistory);
        if (reportedGapHistory !== undefined && !gapHistory) {
          return jsonResponse({ error: "Invalid Phone gap history" }, 400);
        }
        const reading = clockReading(payload.clocks, nowSec, auth.signedAtSec);
        if (reading === undefined) {
          return jsonResponse({ error: "Invalid clocks" }, 400);
        }

        if (observedAt !== null && payload.deviceAdminEnabled === true && !gapHistory && (
          payload.deviceAdminObservationOnly === true
          // Older queues also signed their historical activation anew at delivery.
          || Date.parse(payload.timestamp) < (auth.signedAtSec - heartbeatGapThreshold("phone")) * 1000
        )) {
          await recordDeviceAdminEnabled(env.DB, mac, observedAt, nowSec, mailSender);
          return jsonResponse({ ok: true });
        }

        const answer = async () =>
          jsonResponse({ ok: true, relayList: await getRelayStateForAgent(env.DB, payload.relayListVersion ?? null) });
        const prepareWrites = (guard?: WriteGuard) =>
          prepareHeartbeat(env.DB, mac, payload, receivedAtMs, auth.signedAtSec, reading, guard);
        const settlement = reading && await settleFromClocks(env, mac, reading, prepareWrites, gapHistory);
        if (settlement?.kind === "stale") return answer();

        const openGap = env.DB.prepare(
          `SELECT g.alert_sent_at, g.gap_started_at, m.last_heartbeat_at, m.last_phone_heartbeat_sent_at
           FROM mac_gap_state g JOIN macs m ON m.id = g.mac_id
           WHERE g.mac_id = ? AND g.departure_ended_at IS NULL`
        ).bind(mac.mac_id);
        let existingGap = settlement ? null : await openGap.first<OpenGap>();
        const unconfirmedSince = settlement || existingGap?.alert_sent_at
          ? null
          : await unconfirmedSilence(env.DB, mac, nowSec);

        if (settlement) {
          // The Clock Ledger settled the silence and wrote the Heartbeat together.
        } else if (mac.kind === "phone" && !existingGap?.alert_sent_at) {
          // A Phone can resume between cron runs. Check the previous receipt and
          // write the new Heartbeat in one batch, so neither cron nor another
          // Heartbeat can hide the silence or open a second Gap for it.
          const [, { results }] = await env.DB.batch<OpenGap>([
            prepareOpenHeartbeatGaps(env, nowSec, mac.mac_id), openGap, ...prepareWrites(),
          ]);
          existingGap = results[0] ?? null;
        } else {
          await env.DB.batch(prepareWrites());
        }

        const monitors = payload.monitors ?? {};
        if (mac.kind === "phone") {
          await recordPhoneMonitorReadings(env.DB, mac);
        }

        await env.DB.prepare("DELETE FROM mac_uninstall_state WHERE mac_id = ?")
          .bind(mac.mac_id)
          .run();
        await env.DB.prepare("DELETE FROM mac_power_notices WHERE mac_id = ?")
          .bind(mac.mac_id)
          .run();

        if (observedAt !== null) {
          if (payload.deviceAdminEnabled) {
            await recordDeviceAdminEnabled(env.DB, mac, observedAt, nowSec, mailSender);
          } else {
            await recordDeviceAdminDisabled(env.DB, mac, observedAt, nowSec, "disabled", mailSender);
          }
        }

        if (settlement) {
          if (settlement.alert) await sendGapAlert(env, mailSender, mac.mac_name, settlement.alert);
        } else if (existingGap?.alert_sent_at) {
          const gapStart = existingGap.gap_started_at ?? existingGap.alert_sent_at;
          const durationSec = Math.max(0, nowSec - gapStart);
          const gap: Interval = [gapStart, nowSec];
          // Old Heartbeats and first device-admin notices have no Phone time to pair with the gap start.
          const beganAtHeartbeat = existingGap.last_heartbeat_at === gapStart;
          const previousSignedAt = beganAtHeartbeat
            ? existingGap.last_phone_heartbeat_sent_at
            : null;
          // A resuming Phone's history takes precedence over older standalone offline reports.
          const explanation = gapHistory
            ? explainPhoneGap(gap, gapHistory, previousSignedAt ?? auth.signedAtSec - durationSec, auth.signedAtSec)
            : await explainGap(env.DB, mac, gap, []);
          // Keep the full silence in the Episode. Coverage already counts the Heartbeat slots.
          const coverageGap: Interval = mac.kind === "phone" ? [
            beganAtHeartbeat ? phoneHeartbeatSlot(gapStart)[1] : gapStart,
            phoneHeartbeatSlot(nowSec)[0],
          ] : gap;
          const recorded = await recordClosedGap(
            env,
            mac,
            gap,
            mac.kind === "phone" ? "Heartbeats stopped" : "Heartbeats stopped without a sleep notice",
            explanation,
            "alerted",
            coverageGap
          );
          if (recorded === "closed" && explanation.kind !== "sleep") {
            const reason = explanation.detail ? ` ${explanation.detail}.` : "";
            await sendGapAlert(
              env,
              mailSender,
              mac.mac_name,
              `Heartbeats resumed on ${payload.macName} after ${formatGapDuration(durationSec)}.${reason}`
            );
          }
        } else if (unconfirmedSince !== null) {
          const detail = `The ${DEVICE_KIND_LABEL[mac.kind]} said it was going to sleep or shutting down, but its power log never confirmed it`;
          await recordGap(env, mac, [unconfirmedSince, nowSec], detail);
          await sendGapAlert(
            env,
            mailSender,
            mac.mac_name,
            `Nightloch detected an unexplained Heartbeat Gap on ${payload.macName} (${formatGapDuration(nowSec - unconfirmedSince)}). ${detail}.`
          );
        }

        if (mac.kind === "phone") {
          await deliverPhoneMonitorAlerts(env.DB, nowSec, () => mailSender, mac.mac_id);
        }
        const transitions = mac.kind === "mac" ? await processMonitorTransitions(env.DB, nowSec, mac, monitors) : [];
        for (const t of transitions) {
          const signal = isNightlochHealth(t.monitorKey) ? "nightloch_health" : "monitor_down";
          // EverAccountable and SIP email whatever the config says, except a brief EverAccountable stop (ADR 0004).
          const delivery = await recordHealthTransition(env.DB, nowSec, mac, t, signal,
            signal === "monitor_down" ? "email" : deliveryFor(env, signal));
          if (delivery === "dashboard") {
            continue;
          }
          const text = t.isHealthy
            ? `${t.label} recovered on ${payload.macName} at ${payload.timestamp}.`
            : `${t.label} stopped or became unhealthy on ${payload.macName} at ${payload.timestamp}.`;
          await sendAlertEmail(mailSender, mac.mac_name, text);
        }
        if (mac.kind === "mac" && !monitors.everAccountableRunning) {
          await releaseHeldMonitorAlert(env.DB, nowSec, mac);
          await deliverHeldMonitorAlert(env.DB, (accountId) => getMailSender(env, accountId), nowSec);
        }

        for (const det of payload.activeDetections ?? []) {
          if (SERVER_ONLY_PHONE_SIGNALS.includes(det.signal)) continue;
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
              mailSender,
              mac.mac_name,
              formatDetectionBody(syntheticDet)
            );
          }
        }

        return answer();
      }

      if (url.pathname === "/v1/detection") {
        if (payload.kind !== "detection" || !payload.signal || !payload.subject || SERVER_ONLY_PHONE_SIGNALS.includes(payload.signal)) {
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
            mailSender,
            mac.mac_name,
            formatDetectionBody(payload) + (late ? lateNote(seen) : "")
          );
        }

        return jsonResponse({ ok: true, opened });
      }

      if (url.pathname === "/v1/notice") {
        if (mac.kind !== "mac") return jsonResponse({ error: "Only Macs can send power notices" }, 403);
        if (payload.kind !== "notice" || !payload.noticeType) {
          return jsonResponse({ error: "Invalid notice payload" }, 400);
        }

        await preparePowerNotice(env.DB, mac, payload.noticeType, nowSec).run();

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
        if (mac.kind !== "mac") return jsonResponse({ error: "Only Macs can send wake reports" }, 403);
        if (payload.kind !== "wake" || !Array.isArray(payload.powerEvents)) {
          return jsonResponse({ error: "Invalid wake payload" }, 400);
        }
        const reading = clockReading(payload.clocks, nowSec, auth.signedAtSec);
        if (reading === undefined) {
          return jsonResponse({ error: "Invalid clocks" }, 400);
        }
        const settlement = reading && await settleFromClocks(env, mac, reading, (guard) => [
          preparePowerNotice(env.DB, mac, "wake", nowSec, guard),
          prepareClockReading(env.DB, mac.mac_id, reading, guard),
        ]);
        if (settlement) {
          if (settlement.kind === "stale") return jsonResponse({ ok: true, covered: true });
          if (settlement.alert) await sendGapAlert(env, mailSender, mac.mac_name, settlement.alert);
          return jsonResponse({ ok: true, covered: settlement.covered });
        }

        const lastHb = await env.DB.prepare(
          "SELECT MAX(received_at) AS last_received_at FROM heartbeats WHERE mac_id = ?"
        )
          .bind(mac.mac_id)
          .first<{ last_received_at: number | null }>();

        const gapStart = lastHb?.last_received_at ?? nowSec;
        const gapDuration = Math.max(0, nowSec - gapStart);

        // Publish the wake, clear the live Gap and save its explanation together. Completion
        // can then close only a Gap that is still open when it revokes the Mac.
        const settled = [
          preparePowerNotice(env.DB, mac, "wake", nowSec),
          env.DB.prepare("DELETE FROM mac_gap_state WHERE mac_id = ? AND departure_ended_at IS NULL").bind(mac.mac_id),
          prepareClockReading(env.DB, mac.mac_id, reading),
        ];
        let covered = true;
        if (
          gapDuration > heartbeatGapThreshold(mac.kind) &&
          !(await uninstalledSince(env.DB, mac.mac_id, gapStart))
        ) {
          const gap: Interval = [gapStart, nowSec];
          const explanation = await explainGap(env.DB, mac, gap, payload.powerEvents);
          covered = explanation.kind !== "unexplained";
          settled.push(...prepareGapRecord(env, mac, gap, `Not covered by the ${DEVICE_KIND_LABEL[mac.kind]}'s power log`, explanation));
        }

        const [notice] = await env.DB.batch(settled);
        if (!covered && notice.meta.changes === 1) {
          await sendGapAlert(
            env,
            mailSender,
            mac.mac_name,
            `Nightloch detected an unexplained Heartbeat Gap on ${payload.macName} (${formatGapDuration(gapDuration)}) not covered by the ${DEVICE_KIND_LABEL[mac.kind]}'s power log.`
          );
        }

        return jsonResponse({ ok: true, covered });
      }

      if (url.pathname === "/v1/uninstalling") {
        if (payload.kind !== "uninstalling") {
          return jsonResponse({ error: "Invalid uninstalling payload" }, 400);
        }

        await env.DB.prepare(
          `INSERT INTO mac_uninstall_state (mac_id, account_id, mac_name, uninstalled_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(mac_id) DO UPDATE SET mac_name = excluded.mac_name, uninstalled_at = excluded.uninstalled_at`
        )
          .bind(mac.mac_id, mac.account_id, mac.mac_name, nowSec)
          .run();

        const openGap = await env.DB.prepare(
          "SELECT gap_started_at FROM mac_gap_state WHERE mac_id = ? AND departure_ended_at IS NULL"
        )
          .bind(mac.mac_id)
          .first<{ gap_started_at: number | null }>();
        if (openGap?.gap_started_at != null) {
          await recordClosedGap(
            env, mac, [openGap.gap_started_at, nowSec],
            "Heartbeats stopped, then Nightloch was uninstalled", undefined, "started"
          );
        } else if (openGap) {
          await env.DB.prepare("DELETE FROM mac_gap_state WHERE mac_id = ? AND departure_ended_at IS NULL")
            .bind(mac.mac_id)
            .run();
        }

        await sendAlertEmail(
          mailSender,
          mac.mac_name,
          `Nightloch was uninstalled from ${payload.macName} at ${payload.timestamp}.`
        );

        return jsonResponse({ ok: true });
      }

      return jsonResponse({ error: "Not found" }, 404);
    },

    async scheduled(event: ScheduledController, env: Env): Promise<void> {
      if (event.cron === RELEASE_REFRESH_CRON) {
        await refreshLatestReleases(env.DB, overrides.releaseFetcher);
        return;
      }

      const nowDate = getClock().now();
      const nowSec = Math.floor(nowDate.getTime() / 1000);
      const mailSenderFor = (accountId: number) => getMailSender(env, accountId);

      // 1. Alert on server config changes (Issue #6)
      try {
        await checkConfigChanges(env, mailSenderFor, nowSec);
      } catch (err) {
        console.error("could not check configuration changes", err);
      }

      try {
        await sendSignupNotice(env, getMailTransport(env), nowSec);
      } catch {
        console.error("Could not send the Operator signup notice. Will retry.");
      }

      // 2. Close stale sightings and Watched App Episodes past their deadline.
      await closeStaleEpisodes(env.DB, nowSec);

      // 3. Check Heartbeat Gaps and look for due Departures and Alerts in the same D1 call.
      const hourly = nowDate.getUTCMinutes() === 0;
      const [, { results: [departureWork] }] = await env.DB.batch<{
        completion_due: number; notice_due: number; gap_alert_due: number; closed_gap_alert_due: number; account_notice_due: number;
        device_admin_alert_due: number; app_alert_due: number; monitor_alert_due: number;
      }>([
        prepareOpenHeartbeatGaps(env, nowSec),
        env.DB.prepare(`SELECT
          EXISTS (SELECT 1 FROM mac_departures WHERE outcome IS NULL AND start_notified = 1 AND ends_at <= ?1) AS completion_due,
          EXISTS (SELECT 1 FROM mac_departures WHERE notice_retry_at <= ?1) AS notice_due,
          EXISTS (SELECT 1 FROM account_departures WHERE ${ACCOUNT_DEPARTURE_NOTICE_DUE}) AS account_notice_due,
          EXISTS (SELECT 1 FROM mac_gap_state WHERE departure_ended_at IS NOT NULL AND email_retry_at <= ?1) AS gap_alert_due,
          EXISTS (SELECT 1 FROM episodes WHERE gap_alert_retry_at <= ?1) AS closed_gap_alert_due,
          EXISTS (SELECT 1 FROM episodes WHERE device_admin_alert_retry_at <= ?1) AS device_admin_alert_due,
          EXISTS (SELECT 1 FROM episodes WHERE app_alert_retry_at <= ?1) AS app_alert_due,
          EXISTS (SELECT 1 FROM episodes WHERE monitor_alert_due_at <= ?1) AS monitor_alert_due`
        ).bind(nowSec),
        ...(hourly ? [env.DB.prepare("DELETE FROM mac_gap_state WHERE departure_ended_at < ? AND email_retry_at IS NULL")
          .bind(nowSec - REPORT_HISTORY_DAYS * 86_400)] : []),
      ]);
      if (departureWork.completion_due) {
        try {
          await completeMacDepartures(env, nowSec);
        } catch (err) {
          console.error("could not complete Mac Departures", err);
        }
      }
      await deliverHeartbeatGapAlerts(env, mailSenderFor, nowSec, "current");
      if (departureWork.closed_gap_alert_due && deliveryFor(env, "heartbeat_gap") === "email") {
        try {
          await deliverClosedGapAlert(env, mailSenderFor, nowSec);
        } catch (err) {
          console.error("could not process closed Heartbeat Gap Alert", err);
        }
      }
      if (departureWork.device_admin_alert_due) {
        try {
          await deliverPendingDeviceAdminAlert(env.DB, mailSenderFor, nowSec);
        } catch (err) {
          console.error("could not process device admin Alert", err);
        }
      }
      if (departureWork.monitor_alert_due) {
        try {
          await deliverHeldMonitorAlert(env.DB, mailSenderFor, nowSec);
        } catch (err) {
          console.error("could not process held Monitor Alert", err);
        }
      }
      if (departureWork.app_alert_due) {
        try {
          await deliverWatchedAppAlerts(env.DB, mailSenderFor, nowSec);
        } catch (err) {
          console.error("could not process Watched App install Alert", err);
        }
      }

      // 4. Refresh Tor relay list hourly from Onionoo
      await refreshTorRelays(env.DB, nowSec, getFetcher());

      // 5. Hourly: roll up Heartbeats and prune. Every minute would read too many D1 rows.
      if (hourly) {
        await rollupAndPrune(env.DB, nowSec);
        await pruneDeviceAdminObservations(env.DB, nowSec - REPORT_HISTORY_DAYS * 86_400);
        await pruneAppChanges(env.DB, nowSec);
        await pruneAuth(env.DB, nowSec);
        await pruneSignups(env.DB, nowSec);
        await pruneEmailHistory(env.DB, nowSec);
        await pruneAccessRequests(env.DB, nowSec);
        await pruneEnrollmentCodes(env.DB, nowSec);
      }

      // 6. Send the Sunday 8pm ET Report
      await sendWeeklyReports(env.DB, mailSenderFor, nowDate);

      if (departureWork.completion_due || departureWork.gap_alert_due) {
        try {
          await deliverHeartbeatGapAlerts(env, mailSenderFor, nowSec, "departed");
        } catch (err) {
          console.error("could not process departed Mac Heartbeat Gap Alerts", err);
        }
      }
      if (departureWork.completion_due || departureWork.notice_due) {
        try {
          await deliverMacDepartureNotices(env.DB, mailSenderFor, nowSec);
        } catch (err) {
          console.error("could not process Mac Departure notices", err);
        }
      }
      if (departureWork.account_notice_due) {
        try {
          await deliverAccountDepartureNotices(env, mailSenderFor, nowSec);
        } catch (err) {
          console.error("could not process Account Departure notices", err);
        }
      }
      await deliverPhoneMonitorAlerts(env.DB, nowSec, mailSenderFor);
    },
  };
}
