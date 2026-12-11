import { getActivePartnerEmails } from "./email";
import { Env, MailSender } from "./types";

export const LOGIN_TOKEN_TTL_SECONDS = 15 * 60;
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const SESSION_COOKIE = "nl_session";
const EPISODE_WINDOW_SECONDS = 14 * 24 * 60 * 60;

const SIGNAL_LABELS: Record<string, string> = {
  capture_hidden_window: "Window hidden from screen capture",
  protected_video: "Protected video capture couldn't see",
  tor_relay_connection: "Connection to a Tor relay",
  tor_process: "Tor process running",
  relay_list_stale: "Tor relay list stale",
};

const MONITOR_LABELS: Record<string, string> = {
  everAccountableRunning: "EverAccountable running",
  everAccountableScreenRecordingGranted: "EverAccountable Screen Recording",
  sipEnabled: "System Integrity Protection",
  userAgentReachable: "Nightloch user agent reachable",
  nightlochScreenRecordingGranted: "Nightloch Screen Recording",
};

const LOGIN_SENT_MESSAGE =
  "If that address belongs to a Nightloch Partner or the Monitored User, a sign-in link is on its way. It works once, for 15 minutes.";

export interface DashboardDeps {
  nowSec: number;
  mailSender: MailSender;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function page(title: string, body: string, status = 200, headers: Record<string, string> = {}): Response {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} · Nightloch</title>
<style>
  body { font: 15px/1.5 -apple-system, system-ui, sans-serif; margin: 0 auto; max-width: 960px; padding: 24px; color: #1d1d1f; }
  h1 { font-size: 22px; } h2 { font-size: 17px; margin-top: 28px; }
  table { border-collapse: collapse; width: 100%; font-size: 14px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #e5e5e5; vertical-align: top; }
  .muted { color: #6e6e73; } .tag { font-size: 12px; padding: 1px 6px; border-radius: 4px; background: #f0f0f2; }
  .bad { color: #b3261e; } .ok { color: #1e7b34; } .note { background: #f5f5f7; padding: 10px 14px; border-radius: 8px; }
  input[type=email] { font: inherit; padding: 6px 8px; width: 280px; } button { font: inherit; padding: 6px 14px; }
</style>
</head>
<body>
${body}
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function formatEastern(epochSec: number): string {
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

function redirect(location: string, headers: Record<string, string> = {}): Response {
  return new Response(null, { status: 303, headers: { Location: location, "Cache-Control": "no-store", ...headers } });
}

function sessionCookieFrom(request: Request): string | null {
  const header = request.headers.get("Cookie") ?? "";
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === SESSION_COOKIE) {
      const value = rest.join("=");
      return /^[0-9a-f]{64}$/.test(value) ? value : null;
    }
  }
  return null;
}

async function currentSessionEmail(request: Request, env: Env, nowSec: number): Promise<string | null> {
  const token = sessionCookieFrom(request);
  if (!token) return null;
  const row = await env.DB.prepare("SELECT email FROM sessions WHERE session_hash = ? AND expires_at > ?")
    .bind(await sha256Hex(token), nowSec)
    .first<{ email: string }>();
  if (!row) return null;
  // A Partner removed since sign-in loses access at once.
  return (await allowedEmails(env)).includes(row.email) ? row.email : null;
}

async function allowedEmails(env: Env): Promise<string[]> {
  const partners = await getActivePartnerEmails(env.DB);
  const all = [...partners, env.MONITORED_USER_EMAIL || ""];
  return all.map((e) => e.trim().toLowerCase()).filter((e) => e.length > 0);
}

function loginForm(message = ""): Response {
  return page(
    "Sign in",
    `<h1>Nightloch</h1>
<p>Partners and the Monitored User can sign in with an emailed link.</p>
${message ? `<p class="note">${escapeHtml(message)}</p>` : ""}
<form method="post" action="/login">
  <input type="email" name="email" required placeholder="you@example.com" autocomplete="email">
  <button type="submit">Email me a link</button>
</form>`
  );
}

async function handleLoginRequest(request: Request, env: Env, deps: DashboardDeps): Promise<Response> {
  const form = await request.formData();
  const email = String(form.get("email") ?? "").trim().toLowerCase();

  if (email && (await allowedEmails(env)).includes(email)) {
    const token = randomToken();
    await env.DB.prepare(
      "INSERT INTO login_tokens (token_hash, email, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, NULL)"
    )
      .bind(await sha256Hex(token), email, deps.nowSec, deps.nowSec + LOGIN_TOKEN_TTL_SECONDS)
      .run();

    const origin = new URL(request.url).origin;
    await deps.mailSender.send({
      from: env.FROM_EMAIL || "alerts@nightloch.com",
      to: [email],
      cc: [],
      subject: "Your Nightloch sign-in link",
      text: `Sign in to the Nightloch dashboard:\n\n${origin}/auth?token=${token}\n\nThe link works once and expires in 15 minutes. If you didn't ask for it, you can ignore this email.`,
    });
  }

  return loginForm(LOGIN_SENT_MESSAGE);
}

function authLanding(token: string): Response {
  if (!/^[0-9a-f]{64}$/.test(token)) {
    return page("Link not valid", `<h1>That link isn't valid</h1><p><a href="/login">Request a new one</a>.</p>`, 400);
  }
  return page(
    "Sign in",
    `<h1>Nightloch</h1>
<form method="post" action="/auth">
  <input type="hidden" name="token" value="${escapeHtml(token)}">
  <button type="submit">Sign in to the dashboard</button>
</form>`
  );
}

async function handleAuth(request: Request, env: Env, deps: DashboardDeps): Promise<Response> {
  const form = await request.formData();
  const token = String(form.get("token") ?? "");
  const invalid = page(
    "Link expired",
    `<h1>That link has expired or was already used</h1><p><a href="/login">Request a new one</a>.</p>`,
    400
  );
  if (!/^[0-9a-f]{64}$/.test(token)) return invalid;

  // Consume atomically so a link works exactly once.
  const row = await env.DB.prepare(
    `UPDATE login_tokens SET used_at = ?
     WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?
     RETURNING email`
  )
    .bind(deps.nowSec, await sha256Hex(token), deps.nowSec)
    .first<{ email: string }>();
  if (!row || !(await allowedEmails(env)).includes(row.email)) return invalid;

  const session = randomToken();
  await env.DB.prepare("INSERT INTO sessions (session_hash, email, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(session), row.email, deps.nowSec, deps.nowSec + SESSION_TTL_SECONDS)
    .run();

  return redirect("/dashboard", {
    "Set-Cookie": `${SESSION_COOKIE}=${session}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SECONDS}`,
  });
}

async function handleLogout(request: Request, env: Env): Promise<Response> {
  const token = sessionCookieFrom(request);
  if (token) {
    await env.DB.prepare("DELETE FROM sessions WHERE session_hash = ?").bind(await sha256Hex(token)).run();
  }
  return redirect("/login", { "Set-Cookie": `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0` });
}

interface EpisodeRow {
  mac_name: string;
  signal: string;
  subject: string;
  detail: string | null;
  started_at: number;
  last_seen_at: number;
  ended_at: number | null;
  delivery: string;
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
    .bind(nowSec - EPISODE_WINDOW_SECONDS)
    .all<EpisodeRow>();

  const policy = (env.DASHBOARD_ONLY_SIGNALS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => SIGNAL_LABELS[s] ?? s);

  const macRows = macs
    .map((m) => {
      let monitors: Record<string, unknown> = {};
      try {
        monitors = JSON.parse(m.monitors_json) as Record<string, unknown>;
      } catch {
        monitors = {};
      }
      const checks = Object.entries(monitors)
        .filter(([, v]) => v !== null && v !== undefined)
        .map(([k, v]) => `<span class="${v ? "ok" : "bad"}">${v ? "✓" : "✗"} ${escapeHtml(MONITOR_LABELS[k] ?? k)}</span>`)
        .join("<br>");
      const ageMin = Math.floor((nowSec - m.received_at) / 60);
      return `<tr><td>${escapeHtml(m.mac_name)}</td><td>${escapeHtml(formatEastern(m.received_at))}<br><span class="muted">${ageMin} min ago</span></td><td>${checks}</td></tr>`;
    })
    .join("");

  const gapRows = gaps
    .map(
      (g) =>
        `<tr><td>${escapeHtml(g.mac_name)}</td><td>${escapeHtml(formatEastern(g.gap_started_at ?? g.alert_sent_at))}</td><td class="bad">No Heartbeats since then</td></tr>`
    )
    .join("");

  const episodeRows = episodes
    .map((e) => {
      const status = e.ended_at === null ? `<span class="bad">Ongoing</span>` : `Ended ${escapeHtml(formatEastern(e.ended_at))}`;
      const delivery = e.delivery === "dashboard" ? `<span class="tag">Dashboard only</span>` : `<span class="tag">Emailed</span>`;
      return `<tr>
<td>${escapeHtml(formatEastern(e.started_at))}</td>
<td>${escapeHtml(SIGNAL_LABELS[e.signal] ?? e.signal)}<br><span class="muted">${escapeHtml(e.detail ?? "")}</span></td>
<td>${escapeHtml(e.subject)}</td>
<td>${escapeHtml(e.mac_name)}</td>
<td>Last seen ${escapeHtml(formatEastern(e.last_seen_at))}<br>${status}</td>
<td>${delivery}</td>
</tr>`;
    })
    .join("");

  return page(
    "Dashboard",
    `<h1>Nightloch</h1>
<p class="muted">Signed in as ${escapeHtml(email)} · <form method="post" action="/logout" style="display:inline"><button type="submit">Sign out</button></form></p>
${
  policy.length
    ? `<p class="note">While these sensors are being tuned, their detections are recorded here but not emailed: <strong>${policy.map(escapeHtml).join("; ")}</strong>. Tor, Heartbeat Gaps, monitor changes, uninstalls, and config changes are still emailed.</p>`
    : ""
}
<h2>Macs</h2>
<table><tr><th>Mac</th><th>Last Heartbeat</th><th>Checks</th></tr>${macRows || `<tr><td colspan="3" class="muted">No Heartbeats yet.</td></tr>`}</table>
${gapRows ? `<h2>Heartbeat Gaps</h2><table><tr><th>Mac</th><th>Since</th><th></th></tr>${gapRows}</table>` : ""}
<h2>Episodes (last 14 days)</h2>
<table><tr><th>Started</th><th>What</th><th>App / process</th><th>Mac</th><th>Status</th><th>Delivery</th></tr>${episodeRows || `<tr><td colspan="6" class="muted">No episodes.</td></tr>`}</table>
<p class="muted">Times are Eastern. Episodes close after 30 minutes without a new sighting.</p>`
  );
}

/** Routes for the Partner dashboard. Returns null for paths it doesn't own. */
export async function handleDashboardRequest(
  request: Request,
  env: Env,
  deps: DashboardDeps
): Promise<Response | null> {
  const { pathname } = new URL(request.url);

  if (pathname === "/" && request.method === "GET") {
    return redirect("/dashboard");
  }

  if (pathname === "/auth") {
    if (request.method === "GET") return authLanding(new URL(request.url).searchParams.get("token") ?? "");
    if (request.method === "POST") return handleAuth(request, env, deps);
  }

  if (pathname === "/logout" && request.method === "POST") {
    return handleLogout(request, env);
  }

  if (pathname === "/dashboard" && request.method === "GET") {
    const email = await currentSessionEmail(request, env, deps.nowSec);
    if (!email) return redirect("/login");
    return renderDashboard(env, email, deps.nowSec);
  }

  if (pathname === "/login") {
    if (request.method === "GET") return loginForm();
    if (request.method === "POST") return handleLoginRequest(request, env, deps);
  }

  return null;
}
