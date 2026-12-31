import { gt, lt } from "semver";
import { accountPath, FIRST_ACCOUNT_ID } from "./accounts";
import { accountAppChanges } from "./appChanges";
import { ACCESS_REQUESTS_PATH, authLanding, AuthDeps, currentViewer, DashboardViewer, handleAuth, handleLoginRequest, handleLogout, isOperator, loginForm, OPERATOR_AUTH_PATH, OPERATOR_LOGIN_PATH, OPERATOR_MACS_PATH, SIGN_IN_FORM_PATH, signInPath } from "./auth";
import { handleOperatorAccessRequests } from "./accessRequests";
import { Delivery, dashboardOnlySignals, PHONE_ONLY_DELIVERY, SIGNAL_LABELS } from "./delivery";
import { activeAccountDeparture, cancelAccountDeparture, cancelMacDeparture, deliverAccountDepartureNotices, deliverMacDepartureNotices, departureEndTime, startAccountDeparture, startMacDeparture } from "./departures";
import { handleSignup } from "./signup";
import { renderEmailHistory } from "./emailHistory";
import { accountEnrollmentWatchedApps, createEnrollmentCode } from "./enrollment";
import { endsOnRecovery, EVERACCOUNTABLE_KEYS, hasSeenEverAccountable, isEverAccountableCheck, MONITOR_LABELS } from "./episodes";
import { saysServerUnreachable } from "./clockGaps";
import { LATEST_HEARTBEATS_CTE, MacVersionChange, macVersionChanges } from "./heartbeats";
import { escapeHtml, htmlPage, redirect } from "./html";
import { handleAcceptInvitation, handleInvite, invitationLanding, PartnerRoster, partnerRoster, renderPartners } from "./invitations";
import { DEVICE_KIND_LABEL, DeviceKind, DeviceSupportDetails, deviceSupportDetails } from "./macs";
import { PHONE_CHECKS, PHONE_DASHBOARD_ONLY_CHECKS, phoneReading } from "./phoneMonitors";
import { latestReleaseVersions, ReleaseVersions } from "./releases";
import { Coverage, coverageBetween, formatDurationMinutes } from "./report";
import { formatAppChangeTime, formatEastern } from "./time";
import { BRIEF_STOP_REPEAT_SECONDS, DEVICE_ADMIN_DISABLED, Env, EPISODE_CLOSE_THRESHOLD_SECONDS, EpisodeSignal, HeartbeatMonitors, MonitorSnapshot, WATCHED_APP_INSTALL } from "./types";
import { INFERRED_INSTALL_DETAIL } from "./watchedApps";

const EPISODE_WINDOW_DAYS = 14;
const COVERAGE_WINDOW_DAYS = 7;
const EPISODE_LIMIT = 500;
const EPISODE_CLOSE_MINUTES = EPISODE_CLOSE_THRESHOLD_SECONDS / 60;

/** Signals a Partner should ask about, even once they're over. */
const CONVERSATION_SIGNALS: EpisodeSignal[] = [
  "tor_process",
  "tor_relay_connection",
  "monitor_down",
  "phone_monitor_down",
  "heartbeat_gap",
  DEVICE_ADMIN_DISABLED,
  WATCHED_APP_INSTALL,
];
/** The same rule in SQL. A gap the Mac explained as offline time isn't one. Bind CONVERSATION_SIGNALS. */
const NEEDS_CONVERSATION_SQL = `(explained = 0 AND signal IN (${CONVERSATION_SIGNALS.map(() => "?").join(", ")}))`;
function needsConversation(e: EpisodeRow): boolean {
  return e.explained === 0 && CONVERSATION_SIGNALS.includes(e.signal);
}
interface EpisodeRow {
  id: number;
  mac_id: string;
  mac_name: string;
  signal: EpisodeSignal;
  subject: string;
  detail: string | null;
  started_at: number;
  last_seen_at: number;
  ended_at: number | null;
  delivery: Delivery;
  false_alarm: string | null;
  explained: number;
  talked_at: number | null;
  talked_by: string | null;
  app_change_id: string | null;
  app_install_time_exact: number | null;
  app_install_inferred: number | null;
  app_removed_at_ms: number | null;
  app_removal_time_exact: number | null;
}

interface MacRow {
  mac_id: string;
  mac_name: string;
  kind: DeviceKind;
  received_at: number;
  monitors_json: string;
}

const DAY: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };
const TIME: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit", hour12: true };
const DAY_AND_ZONE: Intl.DateTimeFormatOptions = { ...DAY, timeZoneName: "short" };

function formatEasternDateTime(epochSec: number): string {
  return formatEastern(epochSec, { ...DAY_AND_ZONE, ...TIME });
}

function renderEasternTime(
  epochMs: number,
  time = formatEastern(epochMs / 1000, { ...DAY_AND_ZONE, year: "numeric", ...TIME })
): string {
  const date = new Date(epochMs).toISOString();
  return `<time datetime="${date}">${escapeHtml(time)}</time>`;
}

function sightingDeadline(e: EpisodeRow): number {
  return e.last_seen_at + EPISODE_CLOSE_THRESHOLD_SECONDS;
}

function formatSightingStatus(e: EpisodeRow, nowSec: number): string {
  const startDay = formatEastern(e.started_at, DAY_AND_ZONE);
  const formatTime = (at: number) =>
    formatEastern(at, DAY_AND_ZONE) === startDay ? formatEastern(at, TIME) : formatEasternDateTime(at);
  const lastSeen = formatTime(e.last_seen_at);
  const deadline = sightingDeadline(e);
  const status = nowSec > deadline ? "no new sighting by" : "over if not seen again by";
  return `Last seen ${lastSeen} · ${status} ${formatTime(deadline)}`;
}

async function renderOperatorDeviceSupport(request: Request, env: Env, nowSec: number): Promise<Response> {
  if (!(await isOperator(request, env, nowSec))) return redirect(OPERATOR_LOGIN_PATH);
  const macs = await deviceSupportDetails(env.DB, "all");
  const rows = macs.map((mac) => {
    const lastHeartbeat = mac.last_heartbeat_at === null
      ? "Last Heartbeat unavailable"
      : formatEastern(mac.last_heartbeat_at, { ...DAY, year: "numeric", ...TIME, timeZoneName: "short" });
    return `<tr><td>Account ${mac.account_id}</td><td>${escapeHtml(mac.mac_label)}</td><td>${DEVICE_KIND_LABEL[mac.kind]}</td><td>${escapeHtml(lastHeartbeat)}</td><td>${escapeHtml(mac.agent_version ?? "Unknown")}</td></tr>`;
  }).join("\n");
  return htmlPage("Device support", `<h1>Device support</h1>
<p><a href="${ACCESS_REQUESTS_PATH}">Access Requests</a></p>
<form action="/operator/logout" method="post"><button type="submit">Sign out</button></form>
<table class="device-table device-support"><tr><th>Account</th><th>Device</th><th>Kind</th><th>Last Heartbeat</th><th>Nightloch version</th></tr>
${rows || '<tr><td colspan="5" class="muted">No registered Devices.</td></tr>'}</table>`);
}

function renderUpdateNotices(devices: DeviceSupportDetails[], versions: ReleaseVersions): string {
  return devices.map((device) => {
    const latest = versions[device.kind];
    if (!latest || !device.agent_version || !lt(device.agent_version, latest)) return "";
    return `<p class="note">${escapeHtml(device.mac_label)}: Update available (Nightloch ${escapeHtml(latest)}).</p>`;
  }).filter(Boolean).join("\n");
}

function renderVersionChanges(changes: MacVersionChange[], macLabels: Map<string, string>): string {
  if (changes.length === 0) return "";
  const items = changes.map(({ mac_id, mac_name, previous_version, new_version, reported_at_ms }) => {
    const label = macLabels.get(mac_id) ?? `${mac_name} (${mac_id}, Departed)`;
    const verb = gt(new_version, previous_version) ? "updated" : "changed";
    return `<li>${escapeHtml(label)}: Nightloch ${verb} from ${escapeHtml(previous_version)} to ${escapeHtml(new_version)} · ${renderEasternTime(reported_at_ms)}</li>`;
  });
  return `<section aria-labelledby="version-changes-heading">
<h2 id="version-changes-heading">Nightloch version changes</h2>
<ul>${items.join("\n")}</ul>
</section>`;
}

async function renderAppChanges(
  db: D1Database, accountId: number, nowSec: number, devices: DeviceSupportDetails[]
): Promise<string> {
  const changes = await accountAppChanges(db, accountId, nowSec);
  if (changes.length === 0) return "";

  const phoneLabels = new Map(devices.filter((device) => device.kind === "phone")
    .map((device) => [device.mac_id, device.mac_label]));
  const items = changes.map((change) => {
    const phone = phoneLabels.get(change.phone_id) ?? `${change.phone_name} (${change.phone_id}, Departed)`;
    const action = change.inferred_install ? "Install inferred" : change.action === "install" ? "Installed" : "Removed";
    const when = renderEasternTime(change.seen_at_ms, formatAppChangeTime(change.seen_at_ms, Boolean(change.time_exact)));
    const timing = change.time_exact ? when : `Found ${when} · Exact time unknown`;
    const detail = change.inferred_install ? `${INFERRED_INSTALL_DETAIL} · ` : "";
    const late = change.reported_late ? " · Reported late" : "";
    const app = change.display_name ?? change.package_name;
    const packageLabel = change.display_name ? ` · <bdi>${escapeHtml(change.package_name)}</bdi>` : "";
    return `<li><strong><bdi>${escapeHtml(app)}</bdi></strong> · ${action}${packageLabel}
      <br><span class="muted">${detail}${timing}${late} · Phone: <bdi>${escapeHtml(phone)}</bdi> · Install source: <bdi>${escapeHtml(change.install_source ?? "Unknown")}</bdi></span></li>`;
  }).join("\n");
  return `<section aria-labelledby="app-changes-heading">
<h2 id="app-changes-heading">App Changes</h2>
<ul class="app-changes">${items}</ul>
</section>`;
}

/** "Dec 11, 11:34 AM – 12:25 PM EST (50m)", or a single time for one sighting. */
function formatWhen(e: EpisodeRow, nowSec: number): string {
  if (e.app_install_time_exact === 0) {
    const label = e.app_install_inferred ? "Install inferred · Found" : "Install found";
    return `${label} ${escapeHtml(formatEasternDateTime(e.started_at))}<br><span class="muted">Exact time unknown</span>`;
  }
  if (e.ended_at === null) {
    if (e.app_change_id !== null) return escapeHtml(formatEasternDateTime(e.started_at));
    const status = endsOnRecovery(e.signal)
      ? `<span class="bad">Ongoing</span>`
      : `<span class="muted">${escapeHtml(formatSightingStatus(e, nowSec))}</span>`;
    return `${escapeHtml(formatEasternDateTime(e.started_at))}<br>${status}`;
  }
  const end = formatEasternDateTime(e.ended_at);
  if (formatEasternDateTime(e.started_at) === end) return escapeHtml(end);
  const sameDay = formatEastern(e.started_at, DAY) === formatEastern(e.ended_at, DAY);
  const start = formatEastern(e.started_at, { ...DAY, ...TIME });
  const shortEnd = sameDay ? formatEastern(e.ended_at, { ...TIME, timeZoneName: "short" }) : end;
  return escapeHtml(`${start} – ${shortEnd} (${formatDurationMinutes(e.ended_at - e.started_at)})`);
}

function signalLabel(signal: string): string {
  return SIGNAL_LABELS[signal as EpisodeSignal] ?? signal;
}

function deliveryNote(env: Env, hasMac: boolean, hasPhone: boolean): string {
  const dashboardOnly = dashboardOnlySignals(env);
  const stillEmailed = (Object.keys(SIGNAL_LABELS) as EpisodeSignal[])
    .filter((signal) => signal !== WATCHED_APP_INSTALL)
    .filter((signal) => {
      const phoneOnly = PHONE_ONLY_DELIVERY.get(signal);
      return phoneOnly ? hasPhone && phoneOnly === "email" : !dashboardOnly.includes(signal);
    })
    .map((signal) => PHONE_ONLY_DELIVERY.has(signal) ? `${signalLabel(signal)} on a Phone` : signalLabel(signal));
  const emailed = [...stillEmailed, "Watched App installs", "uninstalls", "config changes"];
  const tuned = dashboardOnly.length > 0
    ? `<br>Shown only here while being tuned: ${escapeHtml(dashboardOnly.map(signalLabel).join("; "))}.` : "";
  const phone = hasPhone
    ? `<br>Phone checks shown only here: ${escapeHtml(PHONE_DASHBOARD_ONLY_CHECKS.map(({ label }) => label).join("; "))}.` : "";
  const briefStop = hasMac
    ? `<br>If EverAccountable stops on a Mac but is running again by the next check-in, about a minute later, it shows only here. A second stop within ${BRIEF_STOP_REPEAT_SECONDS / 3600} hours is emailed.` : "";
  return `<h2>What gets emailed</h2>
<p>Emailed: ${escapeHtml(emailed.join("; "))}.${briefStop}${tuned}${phone}</p>`;
}

function parseMonitors(json: string): HeartbeatMonitors {
  try {
    return JSON.parse(json) ?? {};
  } catch {
    return {};
  }
}

const CHECKS = Object.keys(MONITOR_LABELS) as (keyof MonitorSnapshot)[];

interface DashboardCheckState {
  mac_id: string;
  monitor_key: string;
  is_healthy: number;
  pending_since: number | null;
}

type CheckStatus = "healthy" | "failing" | "lost" | "unchecked" | "pending" | "unseen";

interface DashboardCheck {
  label: string;
  status: CheckStatus;
  separateSpace?: boolean;
}

function dashboardChecks(device: MacRow, states: Map<string, DashboardCheckState> | undefined): DashboardCheck[] {
  const monitors = parseMonitors(device.monitors_json);
  if (device.kind === "phone") {
    return PHONE_CHECKS.map((check) => {
      const state = states?.get(check.key);
      const reading = phoneReading(check, monitors);
      let status: CheckStatus = reading?.healthy ? "healthy" : "unchecked";
      if (state?.is_healthy === 0 || (check.kind === "separateSpace" && state && !reading)) {
        status = reading ? "failing" : "lost";
      } else if (state?.pending_since != null) {
        status = "pending";
      }
      return { label: check.label, status, separateSpace: check.kind === "separateSpace" };
    });
  }
  const unseen = monitors.everAccountableRunning === false && !hasSeenEverAccountable(states);
  const checks = CHECKS.filter((key) => !(unseen && isEverAccountableCheck(key))).map((key): DashboardCheck => {
    const reading = monitors[key];
    const status = reading == null ? (states?.has(key) ? "lost" : "unchecked") : reading ? "healthy" : "failing";
    return { label: MONITOR_LABELS[key], status };
  });
  return unseen ? [{ label: "EverAccountable", status: "unseen" }, ...checks] : checks;
}

function renderChecks(checks: DashboardCheck[]): string {
  return checks.map(({ label, status, separateSpace }) => {
    const name = escapeHtml(separateSpace && status !== "failing" ? "Separate space" : label);
    switch (status) {
      case "lost": return `<span class="bad">✗ ${name}: can no longer be checked</span>`;
      case "unchecked": return `<span class="muted">? ${name}: not checked</span>`;
      case "pending": return `<span class="muted">? ${name}: checking</span>`;
      case "unseen": return `<span class="muted">? ${name}: not seen on this Mac</span>`;
      case "healthy": return `<span class="ok">✓ ${separateSpace ? "No separate space detected" : name}</span>`;
      case "failing": return `<span class="bad">✗ ${name}</span>`;
    }
  }).join("<br>");
}

/** Marks an Episode as talked about, or undoes it. Only finished "Needs a conversation" Episodes count. */
async function markTalked(request: Request, env: Env, viewer: DashboardViewer, nowSec: number): Promise<Response> {
  const { accountId, partnerName } = viewer;
  const dashboard = accountPath(accountId, "/dashboard");
  if (!partnerName) {
    return htmlPage(
      "Not allowed",
      `<h1>Only a Partner can do that</h1><p>A Partner confirms that a conversation happened. <a href="${dashboard}">Back to the dashboard</a>.</p>`,
      403
    );
  }
  const form = await request.formData();
  const undo = form.get("undo") === "1";
  await env.DB.prepare(
    `UPDATE episodes SET talked_at = ?, talked_by = ?, ended_at = COALESCE(ended_at, app_install_deadline)
     WHERE account_id = ? AND id = ?
       AND (ended_at IS NOT NULL OR app_install_deadline <= ?)
       AND false_alarm IS NULL AND talked_at IS ${undo ? "NOT NULL" : "NULL"}
       AND ${NEEDS_CONVERSATION_SQL}`
  )
    .bind(undo ? null : nowSec, undo ? null : partnerName, accountId, Number(form.get("id")), nowSec, ...CONVERSATION_SIGNALS)
    .run();
  return redirect(dashboard);
}

function talkedForm(e: EpisodeRow, accountId: number, undo: boolean): string {
  return `<form method="post" action="${accountPath(accountId, "/dashboard/talked")}" class="inline"><input type="hidden" name="id" value="${e.id}">${
    undo ? `<input type="hidden" name="undo" value="1">` : ""
  }<button type="submit">${undo ? "Move back" : "We talked about this"}</button></form>`;
}

/** The last column for Episodes that need, or had, a conversation. */
function talkedCell(e: EpisodeRow, viewer: DashboardViewer, nowSec: number): string {
  if (e.talked_at !== null) {
    const by = `${escapeHtml(e.talked_by ?? "A Partner")}, ${escapeHtml(formatEasternDateTime(e.talked_at))}`;
    return viewer.partnerName !== null ? `${by}<br>${talkedForm(e, viewer.accountId, true)}` : by;
  }
  if (e.ended_at === null) {
    if (endsOnRecovery(e.signal)) return `<span class="muted">Still going</span>`;
    const status = nowSec > sightingDeadline(e) ? "Waiting for Nightloch to record the end" : "Waiting for the Episode to end";
    return `<span class="muted">${status}</span>`;
  }
  return viewer.partnerName !== null ? talkedForm(e, viewer.accountId, false) : `<span class="muted">Waiting for a Partner to confirm you talked</span>`;
}

type EpisodeDeviceLabel = (episode: EpisodeRow) => string;

function episodeDetail(e: EpisodeRow): string {
  if (e.app_change_id === null) return escapeHtml(e.detail ?? "");
  if (e.app_install_inferred) return INFERRED_INSTALL_DETAIL;
  if (e.app_removed_at_ms === null) return "Still installed";
  const when = renderEasternTime(e.app_removed_at_ms, formatAppChangeTime(e.app_removed_at_ms, Boolean(e.app_removal_time_exact)));
  return e.app_removal_time_exact ? `Removed ${when}` : `Removal found ${when} · Exact time unknown`;
}

function episodeLabel(e: EpisodeRow): string {
  if (!e.explained) return signalLabel(e.signal);
  return saysServerUnreachable(e.detail) ? "Server Unreachable" : "Offline Gap";
}

function renderEpisodes(episodes: EpisodeRow[], macLabel: EpisodeDeviceLabel | undefined, nowSec: number, lastCell?: (e: EpisodeRow) => string): string {
  const rows = episodes
    .map(
      (e) => `<tr>
<td>${formatWhen(e, nowSec)}</td>
<td>${escapeHtml(episodeLabel(e))}<br><span class="muted">${episodeDetail(e)}</span></td>
<td>${escapeHtml(e.subject)}</td>${macLabel ? `\n<td>${escapeHtml(macLabel(e))}</td>` : ""}
<td><span class="tag">${e.delivery === "dashboard" ? "Dashboard only" : "Emailed"}</span></td>${lastCell ? `\n<td>${lastCell(e)}</td>` : ""}
</tr>`
    )
    .join("");
  return `<div class="episode-table" role="region" aria-label="Episodes" tabindex="0"><table><tr><th>When</th><th>What</th><th>App / check</th>${macLabel ? "<th>Device</th>" : ""}<th>Delivery</th>${lastCell ? "<th>Conversation</th>" : ""}</tr>${rows}</table></div>`;
}

function renderFalseAlarms(episodes: EpisodeRow[], macLabel: EpisodeDeviceLabel | undefined, nowSec: number): string {
  if (episodes.length === 0) return "";
  const groups = new Map<string, EpisodeRow[]>();
  for (const e of episodes) {
    const reason = e.false_alarm ?? "";
    groups.set(reason, [...(groups.get(reason) ?? []), e]);
  }
  const sections = [...groups]
    .map(
      ([reason, rows]) =>
        `<details><summary>${escapeHtml(reason)} <span class="tag">${rows.length}</span></summary>${renderEpisodes(rows, macLabel, nowSec)}</details>`
    )
    .join("");
  return `<h2>Known false alarms (${episodes.length})</h2>
<p class="muted">Kept for the record. They can't be labelled from this page or from the Mac, only by a change in Nightloch's public code.</p>
${sections}`;
}

const DEPARTURE_PATH = "/dashboard/departure";
const ACCOUNT_DEPARTURE_PATH = "/dashboard/account-departure";
const SAME_ORIGIN_FORMS = { "Referrer-Policy": "same-origin" };

function departurePresentation(endsAt: number | null, nowSec: number, label: string) {
  if (endsAt === null) return { status: "Departure requested. Waiting to email Partners.", canCancel: true };
  const time = `<time datetime="${new Date(endsAt * 1000).toISOString()}">${escapeHtml(departureEndTime(endsAt))}</time>`;
  return { status: `${label} ends ${time}`, canCancel: endsAt > nowSec };
}

function departureForm(
  accountId: number, action: "confirm" | "start" | "cancel",
  { mac, departureId }: { mac?: Pick<DeviceSupportDetails, "mac_id" | "kind">; departureId?: string } = {}
): string {
  const path = mac ? DEPARTURE_PATH : ACCOUNT_DEPARTURE_PATH;
  const label = { confirm: mac ? `Remove ${DEVICE_KIND_LABEL[mac.kind]}` : "Delete Account", start: "Start Departure", cancel: "Cancel Departure" }[action];
  return `<form${mac ? ' class="inline"' : ""} method="post" action="${accountPath(accountId, path)}">
${mac ? `<input type="hidden" name="macId" value="${escapeHtml(mac.mac_id)}">` : ""}
${departureId ? `<input type="hidden" name="departureId" value="${escapeHtml(departureId)}">` : ""}
<button type="submit" name="action" value="${action}">${label}</button></form>`;
}

async function handleAccountDeparture(request: Request, env: Env, viewer: DashboardViewer, deps: AuthDeps): Promise<Response> {
  const { accountId } = viewer;
  const dashboardPath = accountPath(accountId, "/dashboard");
  const back = `<p><a href="${dashboardPath}">Back to the Dashboard</a></p>`;
  const origin = request.headers.get("Origin");
  if (!viewer.isMonitoredUser || (origin !== null && origin !== new URL(request.url).origin)) {
    return htmlPage("Account Departure", `<h1>Only the Monitored User can manage an Account Departure</h1>${back}`, 403);
  }
  const form = await request.formData();
  const action = form.get("action");
  if (action === "confirm") {
    if (await activeAccountDeparture(env.DB, accountId)) return redirect(dashboardPath);
    return htmlPage("Delete Account", `<h1>Delete your Account?</h1>
<p>This starts a 7-day Departure and emails your Partners. Your Devices keep reporting and Alerts continue. You can cancel from the Dashboard before the 7 days end.</p>
<p>After the Departure, Nightloch will email your Partners a final notice and permanently delete your Account and its data. Your Devices will stop being able to report.</p>
${departureForm(accountId, "start")}${back}`, 200, SAME_ORIGIN_FORMS);
  }
  if (action !== "start" && action !== "cancel") {
    return htmlPage("Account Departure", `<h1>Invalid Departure request</h1>${back}`, 400);
  }
  if (action === "start") {
    const id = await startAccountDeparture(env.DB, accountId, deps.nowSec);
    if (id) await deliverAccountDepartureNotices(env, deps.mailSenderFor, deps.nowSec, id);
  } else {
    const id = form.get("departureId");
    if (typeof id === "string" && await cancelAccountDeparture(env.DB, accountId, id, deps.nowSec)) {
      await deliverAccountDepartureNotices(env, deps.mailSenderFor, deps.nowSec, id);
    }
  }
  return redirect(dashboardPath);
}

async function renderAccountDeparture(db: D1Database, viewer: DashboardViewer, nowSec: number): Promise<string> {
  const { accountId, isMonitoredUser } = viewer;
  const departure = await activeAccountDeparture(db, accountId);
  if (!departure) return isMonitoredUser ? departureForm(accountId, "confirm") : "";
  const { status, canCancel } = departurePresentation(departure.endsAt, nowSec, "Account Departure");
  return `<section class="note" aria-labelledby="account-departure-heading">
<h2 id="account-departure-heading">Account Departure</h2>
<p>${status}${canCancel ? "" : ". Waiting to send the final notice."}</p>
${isMonitoredUser && canCancel ? departureForm(accountId, "cancel", { departureId: departure.id }) : ""}
</section>`;
}

async function handleDeviceDeparture(request: Request, env: Env, viewer: DashboardViewer, deps: AuthDeps): Promise<Response> {
  const { accountId } = viewer;
  const dashboardPath = accountPath(accountId, "/dashboard");
  const back = `<p><a href="${dashboardPath}">Back to the Dashboard</a></p>`;
  if (!viewer.isMonitoredUser) {
    return htmlPage("Device Departure", `<h1>Only the Monitored User can manage a Device Departure</h1>${back}`, 403);
  }

  const form = await request.formData();
  const action = form.get("action");
  const macId = form.get("macId");
  if (typeof macId !== "string" || (action !== "confirm" && action !== "start" && action !== "cancel")) {
    return htmlPage("Device Departure", `<h1>Invalid Departure request</h1>${back}`, 400);
  }
  if (action === "cancel") {
    const id = form.get("departureId");
    if (typeof id === "string" && await cancelMacDeparture(env.DB, accountId, macId, id, deps.nowSec)) {
      await deliverMacDepartureNotices(env.DB, deps.mailSenderFor, deps.nowSec, id);
    }
    return redirect(dashboardPath);
  }
  const mac = (await deviceSupportDetails(env.DB, accountId)).find((candidate) => candidate.mac_id === macId);
  if (!mac) return htmlPage("Device Departure", `<h1>Device unavailable</h1>${back}`, 404);
  if (mac.departure) return redirect(dashboardPath);

  if (action === "confirm") {
    const device = DEVICE_KIND_LABEL[mac.kind];
    return htmlPage(`Remove ${device}`, `<h1>Remove ${escapeHtml(mac.mac_label)}?</h1>
<p>This starts a 7-day Departure and emails your Partners. The ${device} keeps reporting and Alerts continue during the Departure. You can cancel from the Dashboard before the 7 days end.</p>
${departureForm(accountId, "start", { mac })}${back}`);
  }

  const id = await startMacDeparture(env.DB, accountId, macId, mac.mac_label, deps.nowSec);
  if (id) await deliverMacDepartureNotices(env.DB, deps.mailSenderFor, deps.nowSec, id);
  return redirect(dashboardPath);
}

function renderDevices(
  viewer: DashboardViewer, macs: DeviceSupportDetails[], enrollmentApps: ReadonlyMap<string, string[]>,
  roster: PartnerRoster, nowSec: number, code?: string,
): string {
  const { accountId } = viewer;
  const byAddedDate = [...macs].sort((left, right) =>
    (left.added_at ?? 0) - (right.added_at ?? 0) || left.mac_id.localeCompare(right.mac_id)
  );
  const rows = byAddedDate.map((mac) => {
    const date = mac.added_at ?? mac.first_reported_at;
    const added = date === null
      ? `<span class="muted">Unknown</span>`
      : `${mac.added_at === null ? "Recorded by " : ""}<time datetime="${new Date(date * 1000).toISOString()}">${formatEastern(date, { ...DAY, year: "numeric" })}</time>`;
    const { departure } = mac;
    const presentation = departure ? departurePresentation(departure.endsAt, nowSec, "Departure") : null;
    const status = presentation ? `<br>${presentation.status}` : "";
    const apps = enrollmentApps.get(mac.mac_id);
    const watched = apps?.length
      ? `<br><span class="muted">Watched Apps at enrollment</span><ul class="enrollment-apps">${apps.map((name) => `<li><bdi>${escapeHtml(name)}</bdi></li>`).join("")}</ul>`
      : "";
    let action = "";
    if (viewer.isMonitoredUser) {
      if (departure === null) action = departureForm(accountId, "confirm", { mac });
      else if (presentation?.canCancel) action = departureForm(accountId, "cancel", { mac, departureId: departure.id });
    }
    return `<tr><td>${escapeHtml(mac.mac_label)}${status}${watched}</td><td>${DEVICE_KIND_LABEL[mac.kind]}</td><td>${added}</td><td>${escapeHtml(mac.agent_version ?? "Unknown")}</td>${viewer.isMonitoredUser ? `<td>${action}</td>` : ""}</tr>`;
  }).join("");
  let form = "";
  if (viewer.isMonitoredUser) {
    form = roster.partners.length > 0
      ? `<form method="post" action="${accountPath(accountId, "/dashboard/enrollment-code")}"><button type="submit">Generate Enrollment Code</button></form>`
      : `<p>${roster.invited.length > 0 ? "Waiting for a Partner to accept your Invitation." : "Invite a Partner first."} You can add a Device here once a Partner accepts.</p>`;
  }
  return `<section aria-labelledby="macs-heading">
<h2 id="macs-heading">Devices</h2>
<table class="device-table"><tr><th>Device</th><th>Kind</th><th>Added</th><th>Nightloch version</th>${viewer.isMonitoredUser ? "<th>Actions</th>" : ""}</tr>${rows || `<tr><td colspan="${viewer.isMonitoredUser ? 5 : 4}" class="muted">No Devices yet.</td></tr>`}</table>
${code ? `<p>Enter this Enrollment Code during setup on your Mac or Phone. The code works once and expires in 24 hours.</p>
<p>If you enroll a Phone, Partners can see every App Change on the Dashboard. App Changes show app names when available, including health, banking, and dating apps.</p>
<pre>${escapeHtml(code)}</pre>` : ""}
${form}
</section>`;
}

function renderCoverage(coverage: Coverage): string {
  const hours = (minutes: number) => `${(minutes / 60).toFixed(1)}h`;
  const { awake_m, sleep_m, offline_m, gap_m } = coverage;
  return `Awake about ${hours(awake_m)}<br>Asleep or off ${hours(sleep_m)}<br>${offline_m > 0 ? `Offline ${hours(offline_m)}<br>` : ""}<span class="${gap_m > 0 ? "bad" : "ok"}">Unexplained ${hours(gap_m)}</span>`;
}

async function renderDashboard(env: Env, viewer: DashboardViewer, nowSec: number, enrollmentCode?: string): Promise<Response> {
  const { accountId } = viewer;
  const registeredDevices = await deviceSupportDetails(env.DB, accountId);
  const registeredLabels = new Map(registeredDevices.map((mac) => [mac.mac_id, mac.mac_label]));
  const macLabels = new Map(registeredDevices.filter((mac) => mac.last_heartbeat_at !== null)
    .map((mac) => [mac.mac_id, mac.mac_label]));
  const { results: macs } = await env.DB.prepare(
    `${LATEST_HEARTBEATS_CTE}
     SELECT mac_id, mac_name, kind, received_at, CASE WHEN kind = 'phone' THEN COALESCE((
       SELECT h.monitors_json FROM heartbeats h
       WHERE h.mac_id = latest.mac_id AND h.phone_monitors_observed_at IS NOT NULL AND h.phone_monitors_pending = 0
       ORDER BY h.phone_monitors_observed_at DESC, h.received_at_ms DESC, h.id DESC LIMIT 1
     ), monitors_json) ELSE monitors_json END AS monitors_json
     FROM latest WHERE account_id = ? ORDER BY mac_name, mac_id`
  ).bind(accountId).all<MacRow>();

  const { results: gaps } = await env.DB.prepare(
    `SELECT mac_id, mac_name, gap_started_at, alert_sent_at FROM mac_gap_state
     WHERE account_id = ? AND alert_sent_at IS NOT NULL AND departure_ended_at IS NULL`
  ).bind(accountId).all<Pick<MacRow, "mac_id" | "mac_name"> & { gap_started_at: number | null; alert_sent_at: number }>();

  const { results: uninstalls } = await env.DB.prepare(
    "SELECT mac_name, uninstalled_at FROM mac_uninstall_state WHERE account_id = ?"
  ).bind(accountId).all<{ mac_name: string; uninstalled_at: number }>();

  // Phone EverAccountable checks can be pending until their grace period expires. On a Mac,
  // any EverAccountable row shows it has been seen there.
  const { results: checkRows } = await env.DB.prepare(
    `SELECT mac_id, monitor_key, is_healthy, pending_since FROM mac_monitor_states
     WHERE account_id = ? AND (is_healthy = 0 OR pending_since IS NOT NULL OR monitor_key IN
       ('separateSpacePresent', ${EVERACCOUNTABLE_KEYS.map(() => "?").join(", ")}))`
  ).bind(accountId, ...EVERACCOUNTABLE_KEYS).all<DashboardCheckState>();
  const checkStates = new Map<string, Map<string, DashboardCheckState>>();
  for (const state of checkRows) {
    let deviceStates = checkStates.get(state.mac_id);
    if (!deviceStates) {
      deviceStates = new Map();
      checkStates.set(state.mac_id, deviceStates);
    }
    deviceStates.set(state.monitor_key, state);
  }
  const checksByDevice = new Map(macs.map((m) => [m.mac_id, dashboardChecks(m, checkStates.get(m.mac_id))]));

  const { results: sleeps } = await env.DB.prepare(
    "SELECT mac_id, kind, received_at FROM mac_power_notices WHERE account_id = ? AND kind != 'wake'"
  ).bind(accountId).all<{ mac_id: string; kind: string; received_at: number }>();

  // The order decides what the limit drops: false alarms first, Tor and outages last.
  const episodeCutoff = nowSec - EPISODE_WINDOW_DAYS * 86_400;
  const { results: episodes } = await env.DB.prepare(
    `SELECT e.id, e.mac_id, e.mac_name, e.signal, e.subject, e.detail, e.started_at, e.last_seen_at,
            COALESCE(e.ended_at, CASE WHEN e.app_install_deadline <= ? THEN e.app_install_deadline END) AS ended_at,
            e.delivery, e.false_alarm, e.explained, e.talked_at, e.talked_by, e.app_change_id,
            install.time_exact AS app_install_time_exact,
            install.inferred_install AS app_install_inferred,
            removal.seen_at_ms AS app_removed_at_ms, removal.time_exact AS app_removal_time_exact
     FROM episodes e LEFT JOIN app_changes install
       ON install.phone_id = e.mac_id AND install.change_id = e.app_change_id
     LEFT JOIN app_changes removal
       ON removal.phone_id = e.mac_id AND removal.change_id = e.app_removal_id
     WHERE e.account_id = ? AND (e.started_at >= ? OR e.ended_at IS NULL OR e.ended_at >= ? OR e.app_install_reported_at >= ?)
     ORDER BY false_alarm IS NOT NULL,
              NOT ${NEEDS_CONVERSATION_SQL},
              MAX(started_at, COALESCE(app_install_reported_at, started_at)) DESC,
              started_at DESC
     LIMIT ${EPISODE_LIMIT}`
  )
    .bind(nowSec, accountId, episodeCutoff, episodeCutoff, episodeCutoff, ...CONVERSATION_SIGNALS)
    .all<EpisodeRow>();

  const coverage = await coverageBetween(env.DB, accountId, nowSec - COVERAGE_WINDOW_DAYS * 86_400, nowSec);
  const registeredDeviceIds = new Set(registeredDevices.map((mac) => mac.mac_id));
  const pastCoverage = coverage.filter((row) => !registeredDeviceIds.has(row.mac_id));

  const open = episodes.filter((e) => e.false_alarm === null);
  const serious = open.filter(needsConversation);
  const conversation = serious.filter((e) => e.talked_at === null);
  const talked = serious.filter((e) => e.talked_at !== null);
  const lastCell = (e: EpisodeRow) => talkedCell(e, viewer, nowSec);
  const other = open.filter((e) => !needsConversation(e));
  const falseAlarms = episodes.filter((e) => e.false_alarm !== null);
  const showMac = new Set([...macs, ...episodes].map((r) => r.mac_id)).size > 1;
  const macLabel = ({ mac_id, mac_name }: Pick<EpisodeRow, "mac_id" | "mac_name">) => macLabels.get(mac_id) ?? mac_name;
  const episodeMacLabel = showMac || episodes.some((e) => e.app_change_id !== null)
    ? (e: EpisodeRow) => e.app_change_id === null ? macLabel(e)
      : registeredLabels.get(e.mac_id) ?? `${e.mac_name} (${e.mac_id}, Departed)`
    : undefined;

  const problems = [
    ...uninstalls.map((u) => `Nightloch was uninstalled from ${u.mac_name} on ${formatEasternDateTime(u.uninstalled_at)}`),
    ...gaps.map((g) => `No Heartbeats from ${macLabel(g)} since ${formatEasternDateTime(g.gap_started_at ?? g.alert_sent_at)}`),
    ...open.filter((e) => e.signal === DEVICE_ADMIN_DISABLED && e.ended_at === null)
      .map((e) => `Device admin is off on ${macLabel(e)}`),
    ...macs.flatMap((m) => checksByDevice.get(m.mac_id)!.flatMap(({ label, status, separateSpace }) => {
      if (status === "lost") return [`${separateSpace ? "Separate space" : label} can no longer be checked on ${macLabel(m)}`];
      if (status === "failing") return [`${label}${separateSpace ? "" : " is failing"} on ${macLabel(m)}`];
      return [];
    })),
    ...open
      .filter((e) => e.ended_at === null && e.app_change_id === null && !endsOnRecovery(e.signal) && nowSec <= sightingDeadline(e))
      .map((e) => `${signalLabel(e.signal)}: ${e.subject}, last seen ${formatEasternDateTime(e.last_seen_at)}`),
  ];
  const past = conversation.filter((e) => e.ended_at !== null).length;
  const pastNote =
    past > 0 ? ` ${past} ${past === 1 ? "entry" : "entries"} from the last ${EPISODE_WINDOW_DAYS} days may need a conversation.` : "";
  const headline =
    problems.length > 0
      ? `<strong class="bad">Needs attention now</strong><ul>${problems.map((p) => `<li>${escapeHtml(p)}</li>`).join("")}</ul>${pastNote}`
      : macs.length === 0
        ? pastCoverage.length > 0 ? "<strong>No Devices are currently reporting.</strong>" : "<strong>No Heartbeats yet.</strong>"
        : `<strong class="ok">No problems detected right now.</strong>${pastNote}`;

  const unseen = macs.filter((m) => checksByDevice.get(m.mac_id)!.some(({ status }) => status === "unseen"));
  const unseenNote = unseen.length > 0
    ? `<p>EverAccountable hasn't been seen on ${escapeHtml(unseen.map(macLabel).join(", "))}. Once it runs there, Nightloch will tell Partners if it stops.</p>` : "";

  // Nothing can be added until a Partner accepts, so inviting one comes first.
  const roster = await partnerRoster(env.DB, accountId, nowSec);
  const partners = await renderPartners(env, viewer, roster, nowSec);
  const needsPartner = roster.partners.length === 0;

  const currentRows = macs
    .map((m) => {
      const sleep = sleeps.find((s) => s.mac_id === m.mac_id && s.received_at >= m.received_at);
      const ageMin = Math.floor((nowSec - m.received_at) / 60);
      const state = sleep
        ? `${sleep.kind === "shutdown" ? "Shut down" : "Asleep"} since ${formatEasternDateTime(sleep.received_at)}`
        : `${ageMin} min ago`;
      const c = coverage.find((row) => row.mac_id === m.mac_id);
      const time = c ? renderCoverage(c) : "";
      const checks = renderChecks(checksByDevice.get(m.mac_id)!);
      return `<tr><td>${escapeHtml(macLabel(m))}</td><td>${DEVICE_KIND_LABEL[m.kind]}</td><td>${escapeHtml(formatEasternDateTime(m.received_at))}<br><span class="muted">${escapeHtml(state)}</span></td><td>${time}</td><td>${checks}</td></tr>`;
    });
  const pastRows = pastCoverage.map((row) =>
    `<tr><td>${escapeHtml(row.mac_name)}<br><span class="muted">Departed</span></td><td>${DEVICE_KIND_LABEL[row.device_kind]}</td><td>—</td><td>${renderCoverage(row)}</td><td>—</td></tr>`
  );
  const macRows = [...currentRows, ...pastRows].join("");

  return htmlPage(
    "Dashboard",
    `<h1>Nightloch</h1>
<p>Monitored User: ${escapeHtml(viewer.monitoredUserEmail || "Address unavailable")}</p>
<form method="post" action="${accountPath(accountId, "/logout")}" class="muted">Signed in as ${escapeHtml(viewer.email)} · <a href="${accountPath(accountId, "/dashboard/emails")}">Emails sent</a> · <a href="${SIGN_IN_FORM_PATH}">Request another sign-in link</a> · <button type="submit">Sign out</button></form>
<div class="note">${headline}${unseenNote}</div>
${needsPartner ? partners : ""}
${renderUpdateNotices(registeredDevices, await latestReleaseVersions(env.DB))}
<h2>Needs a conversation (last ${EPISODE_WINDOW_DAYS} days)</h2>
${conversation.length > 0 ? renderEpisodes(conversation, episodeMacLabel, nowSec, lastCell) : `<p class="muted">${talked.length > 0 ? "Nothing waiting." : "Nothing recorded."}</p>`}
${talked.length > 0 ? `<details><summary>Talked about <span class="tag">${talked.length}</span></summary>${renderEpisodes(talked, episodeMacLabel, nowSec, lastCell)}</details>` : ""}
${await renderAppChanges(env.DB, accountId, nowSec, registeredDevices)}
${other.length > 0 ? `<h2>Other detections</h2>\n${renderEpisodes(other, episodeMacLabel, nowSec)}` : ""}
<h2>Coverage</h2>
<table class="device-table"><tr><th>Device</th><th>Kind</th><th>Last Heartbeat</th><th>Last ${COVERAGE_WINDOW_DAYS} days</th><th>Checks</th></tr>${macRows || `<tr><td colspan="5" class="muted">No Heartbeats yet.</td></tr>`}</table>
${renderDevices(viewer, registeredDevices, await accountEnrollmentWatchedApps(env.DB, accountId), roster, nowSec, enrollmentCode)}
${renderVersionChanges(await macVersionChanges(env.DB, accountId), macLabels)}
${needsPartner ? "" : partners}
${await renderAccountDeparture(env.DB, viewer, nowSec)}
${renderFalseAlarms(falseAlarms, episodeMacLabel, nowSec)}
${deliveryNote(env, registeredDevices.some((device) => device.kind === "mac"), registeredDevices.some((device) => device.kind === "phone"))}
<p class="muted">Times are Eastern. Episodes based on sightings close after ${EPISODE_CLOSE_MINUTES} minutes without a new sighting.${episodes.length === EPISODE_LIMIT ? ` Only ${EPISODE_LIMIT} entries are shown; older false alarms are left out first.` : ""}</p>`,
    200,
    SAME_ORIGIN_FORMS
  );
}

/** Routes for the Partner dashboard. Returns null for paths it doesn't own. */
/** Pages Partners see. A database failure shows a plain try-again page, not Cloudflare's crash page. */
export async function handleDashboardRequest(request: Request, env: Env, deps: AuthDeps): Promise<Response | null> {
  try {
    return await routeDashboardRequest(request, env, deps);
  } catch (err) {
    console.error("dashboard request failed", err);
    return htmlPage(
      "Nightloch is unavailable",
      "<h1>Nightloch is unavailable</h1><p>The dashboard can't reach its database right now. Please try again later.</p>",
      503
    );
  }
}

async function routeDashboardRequest(request: Request, env: Env, deps: AuthDeps): Promise<Response | null> {
  const url = new URL(request.url);
  const { method } = request;

  const scoped = /^\/accounts\/([1-9]\d*)(\/dashboard(?:\/[^/]+)?|\/logout)$/.exec(url.pathname);
  const accountId = scoped ? Number(scoped[1]) : FIRST_ACCOUNT_ID;
  if (scoped && (accountId === FIRST_ACCOUNT_ID || !Number.isSafeInteger(accountId))) return null;
  const path = scoped ? scoped[2] : url.pathname;

  switch (path) {
    case "/":
      return method === "GET" ? redirect("/dashboard") : null;
    case "/signup":
    case "/signup/confirm":
      return handleSignup(request, env, deps);
    case "/login":
      if (method === "GET") {
        if (url.searchParams.get("new") === "1") return loginForm();
        const viewer = await currentViewer(request, env, FIRST_ACCOUNT_ID, deps.nowSec);
        return viewer ? redirect("/dashboard") : loginForm();
      }
      if (method === "POST") return handleLoginRequest(request, env, deps);
      return null;
    case "/auth":
    case OPERATOR_AUTH_PATH:
      if (method === "GET") return authLanding(url.searchParams.get("token") ?? "", path === OPERATOR_AUTH_PATH);
      if (method === "POST") return handleAuth(request, env, deps, path === OPERATOR_AUTH_PATH);
      return null;
    case OPERATOR_LOGIN_PATH:
      if (method === "GET") return loginForm("", true);
      if (method === "POST") return handleLoginRequest(request, env, deps, true);
      return null;
    case "/operator/logout":
      return method === "POST" ? handleLogout(request, env, null) : null;
    case ACCESS_REQUESTS_PATH:
      return method === "GET" || method === "POST" ? handleOperatorAccessRequests(request, env, deps) : null;
    case OPERATOR_MACS_PATH:
      return method === "GET" ? renderOperatorDeviceSupport(request, env, deps.nowSec) : null;
    case "/logout":
      return method === "POST" ? handleLogout(request, env, accountId) : null;
    case "/dashboard":
    case "/dashboard/emails":
    case "/dashboard/talked":
    case DEPARTURE_PATH:
    case ACCOUNT_DEPARTURE_PATH:
    case "/dashboard/enrollment-code":
    case "/dashboard/invite": {
      const read = path === "/dashboard" || path === "/dashboard/emails";
      if (method !== (read ? "GET" : "POST")) return null;
      const viewer = await currentViewer(request, env, accountId, deps.nowSec);
      if (!viewer) return redirect(signInPath(accountId));
      if (path === "/dashboard") return renderDashboard(env, viewer, deps.nowSec);
      if (path === "/dashboard/emails") return renderEmailHistory(env.DB, accountId, formatEasternDateTime);
      if (path === "/dashboard/talked") return markTalked(request, env, viewer, deps.nowSec);
      if (path === DEPARTURE_PATH) return handleDeviceDeparture(request, env, viewer, deps);
      if (path === ACCOUNT_DEPARTURE_PATH) return handleAccountDeparture(request, env, viewer, deps);
      if (path === "/dashboard/enrollment-code") {
        const back = `<a href="${accountPath(accountId, "/dashboard")}">Back to the dashboard</a>.`;
        if (!viewer.isMonitoredUser) {
          return htmlPage("Enrollment Code unavailable", `<h1>Only the Monitored User can add a Device</h1><p>${back}</p>`, 403);
        }
        const code = await createEnrollmentCode(env.DB, accountId, deps.nowSec);
        if (!code) {
          return htmlPage("Enrollment Code unavailable", `<h1>An active Partner is required</h1><p>Nightloch must be able to tell a Partner when a Device is added. ${back}</p>`, 400);
        }
        return renderDashboard(env, viewer, deps.nowSec, code);
      }
      return handleInvite(request, env, viewer, deps);
    }
    case "/invite":
      if (method === "GET") return invitationLanding(url.searchParams.get("token") ?? "");
      if (method === "POST") return handleAcceptInvitation(request, env, deps);
      return null;
    default:
      return null;
  }
}
