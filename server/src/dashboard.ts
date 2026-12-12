import { authLanding, AuthDeps, currentSessionEmail, handleAuth, handleLoginRequest, handleLogout, loginForm } from "./auth";
import { Delivery, dashboardOnlySignals, SIGNAL_LABELS } from "./delivery";
import { MONITOR_LABELS } from "./episodes";
import { escapeHtml, htmlPage, redirect } from "./html";
import { Env, EPISODE_CLOSE_THRESHOLD_SECONDS, MonitorSnapshot, SignalType } from "./types";

const EPISODE_WINDOW_DAYS = 14;
const EPISODE_CLOSE_MINUTES = EPISODE_CLOSE_THRESHOLD_SECONDS / 60;

interface EpisodeRow {
  mac_name: string;
  signal: SignalType;
  subject: string;
  detail: string | null;
  started_at: number;
  last_seen_at: number;
  ended_at: number | null;
  delivery: Delivery;
}

function formatEasternDateTime(epochSec: number): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZoneName: "short",
  }).format(new Date(epochSec * 1000));
}

function signalLabel(signal: string): string {
  return SIGNAL_LABELS[signal as SignalType] ?? signal;
}

function deliveryNote(env: Env): string {
  const dashboardOnly = dashboardOnlySignals(env);
  if (dashboardOnly.length === 0) return "";
  const stillEmailed = (Object.keys(SIGNAL_LABELS) as SignalType[])
    .filter((s) => !dashboardOnly.includes(s))
    .map(signalLabel);
  const emailed = [...stillEmailed, "Heartbeat Gaps", "monitor changes", "uninstalls", "config changes"];
  return `<p class="note">While these detectors are being tuned, their episodes are recorded here but not emailed: <strong>${dashboardOnly
    .map((s) => escapeHtml(signalLabel(s)))
    .join("; ")}</strong>. Still emailed: ${escapeHtml(emailed.join(", "))}.</p>`;
}

async function renderDashboard(env: Env, email: string, nowSec: number): Promise<Response> {
  const { results: macs } = await env.DB.prepare(
    `SELECT h.mac_name, h.received_at, h.monitors_json
     FROM heartbeats h
     JOIN (SELECT mac_name, MAX(received_at) AS last FROM heartbeats GROUP BY mac_name) m
       ON m.mac_name = h.mac_name AND m.last = h.received_at
     GROUP BY h.mac_name
     ORDER BY h.mac_name`
  ).all<{ mac_name: string; received_at: number; monitors_json: string }>();

  const { results: gaps } = await env.DB.prepare(
    "SELECT mac_name, gap_started_at, alert_sent_at FROM gap_state WHERE alert_sent_at IS NOT NULL"
  ).all<{ mac_name: string; gap_started_at: number | null; alert_sent_at: number }>();

  const { results: episodes } = await env.DB.prepare(
    `SELECT mac_name, signal, subject, detail, started_at, last_seen_at, ended_at, delivery
     FROM episodes
     WHERE started_at >= ? OR ended_at IS NULL
     ORDER BY started_at DESC
     LIMIT 500`
  )
    .bind(nowSec - EPISODE_WINDOW_DAYS * 86_400)
    .all<EpisodeRow>();

  const macRows = macs
    .map((m) => {
      let monitors: Partial<Record<keyof MonitorSnapshot, boolean | null>> = {};
      try {
        monitors = JSON.parse(m.monitors_json);
      } catch {
        monitors = {};
      }
      const checks = (Object.entries(monitors) as [keyof MonitorSnapshot, boolean | null][])
        .filter(([, healthy]) => healthy !== null && healthy !== undefined)
        .map(
          ([key, healthy]) =>
            `<span class="${healthy ? "ok" : "bad"}">${healthy ? "✓" : "✗"} ${escapeHtml(MONITOR_LABELS[key] ?? key)}</span>`
        )
        .join("<br>");
      const ageMin = Math.floor((nowSec - m.received_at) / 60);
      return `<tr><td>${escapeHtml(m.mac_name)}</td><td>${escapeHtml(formatEasternDateTime(m.received_at))}<br><span class="muted">${ageMin} min ago</span></td><td>${checks}</td></tr>`;
    })
    .join("");

  const gapRows = gaps
    .map(
      (g) =>
        `<tr><td>${escapeHtml(g.mac_name)}</td><td>${escapeHtml(formatEasternDateTime(g.gap_started_at ?? g.alert_sent_at))}</td><td class="bad">No Heartbeats since then</td></tr>`
    )
    .join("");

  const episodeRows = episodes
    .map((e) => {
      const status =
        e.ended_at === null ? `<span class="bad">Ongoing</span>` : `Ended ${escapeHtml(formatEasternDateTime(e.ended_at))}`;
      const delivery = e.delivery === "dashboard" ? "Dashboard only" : "Emailed";
      return `<tr>
<td>${escapeHtml(formatEasternDateTime(e.started_at))}</td>
<td>${escapeHtml(signalLabel(e.signal))}<br><span class="muted">${escapeHtml(e.detail ?? "")}</span></td>
<td>${escapeHtml(e.subject)}</td>
<td>${escapeHtml(e.mac_name)}</td>
<td>Last seen ${escapeHtml(formatEasternDateTime(e.last_seen_at))}<br>${status}</td>
<td><span class="tag">${delivery}</span></td>
</tr>`;
    })
    .join("");

  return htmlPage(
    "Dashboard",
    `<h1>Nightloch</h1>
<p class="muted">Signed in as ${escapeHtml(email)} · <form method="post" action="/logout" style="display:inline"><button type="submit">Sign out</button></form></p>
${deliveryNote(env)}
<h2>Macs</h2>
<table><tr><th>Mac</th><th>Last Heartbeat</th><th>Checks</th></tr>${macRows || `<tr><td colspan="3" class="muted">No Heartbeats yet.</td></tr>`}</table>
${gapRows ? `<h2>Heartbeat Gaps</h2><table><tr><th>Mac</th><th>Since</th><th></th></tr>${gapRows}</table>` : ""}
<h2>Episodes (last ${EPISODE_WINDOW_DAYS} days)</h2>
<table><tr><th>Started</th><th>What</th><th>App / process</th><th>Mac</th><th>Status</th><th>Delivery</th></tr>${episodeRows || `<tr><td colspan="6" class="muted">No episodes.</td></tr>`}</table>
<p class="muted">Times are Eastern. An episode closes after ${EPISODE_CLOSE_MINUTES} minutes without a new sighting.</p>`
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

  switch (url.pathname) {
    case "/":
      return method === "GET" ? redirect("/dashboard") : null;
    case "/login":
      if (method === "GET") return loginForm();
      if (method === "POST") return handleLoginRequest(request, env, deps);
      return null;
    case "/auth":
      if (method === "GET") return authLanding(url.searchParams.get("token") ?? "");
      if (method === "POST") return handleAuth(request, env, deps);
      return null;
    case "/logout":
      return method === "POST" ? handleLogout(request, env) : null;
    case "/dashboard": {
      if (method !== "GET") return null;
      const email = await currentSessionEmail(request, env, deps.nowSec);
      return email ? renderDashboard(env, email, deps.nowSec) : redirect("/login");
    }
    default:
      return null;
  }
}
