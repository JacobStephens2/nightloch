import { normalizeEmail, operatorEmail } from "./accounts";
import { ACCESS_REQUEST_DAYS } from "./accessRequests";
import { APP_CHANGE_RETENTION_DAYS } from "./appChanges";
import { ACCESS_REQUESTS_PATH, isValidEmail } from "./auth";
import { dashboardOnlySignals, deliveryFor } from "./delivery";
import { DEFAULT_FROM_EMAIL } from "./email";
import { EMAIL_HISTORY_DAYS } from "./emailHistory";
import { escapeHtml, htmlResponse } from "./html";
import { MAX_NAME_LENGTH, WATCHDOG_GUIDE_URL } from "./invitations";
import { latestReleaseVersions, macInstallerUrl } from "./releases";
import { HEARTBEAT_RETENTION_DAYS, REPORT_HISTORY_DAYS } from "./report";
import { WEEKLY_LIMIT } from "./signup";
import { Env, EpisodeSignal, MailSender } from "./types";

/** The public site at nightloch.com: what Nightloch does and how to join the beta. */

export const SITE_HOST = "nightloch.com";
export const SITE_WWW_HOST = "www.nightloch.com";
const APP_LOGIN_URL = "https://app.nightloch.com/login";
const CODE_URL = "https://github.com/JacobStephens2/nightloch";
const COMPARISON_URL = `${CODE_URL}/blob/main/docs/research/competitors.md`;
const PRIVACY_PATH = "/privacy";
const FAVICON_PATH = "/favicon.svg";
const SITEMAP_PATH = "/sitemap.xml";
/** The pages meant to be found in a search. Every other page asks not to be listed. */
const LISTED_PATHS = ["/", PRIVACY_PATH];
const siteUrl = (path: string) => `https://${SITE_HOST}${path}`;

/** The Android app's icon. */
const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#247a69" d="M12 1l10 4v6c0 6-4 10-10 12C6 21 2 17 2 11V5z"/><path fill="none" stroke="#fff" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" d="M5.7 12.3H9l2.2-4.8 2.3 8.7 1.7-3.9h3.1"/></svg>`;

const MAX_NOTE = 2000;
/** Caps on what a public form can make Nightloch email the Operator. */
const DAILY_EMAIL_LIMIT = 20;
const DAY_SECONDS = 86_400;

export interface SiteDeps {
  nowSec: number;
  mailSender: MailSender;
}

const STYLE = `
  :root { --bg: #0b1020; --panel: #121a30; --line: #24304f; --text: #e8ecf4; --muted: #a3adc2; --accent: #9cc7ff; --accent-ink: #0b1020; }
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 17px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
  a { color: var(--accent); }
  .wrap { max-width: 1040px; margin: 0 auto; padding: 0 24px; }
  header { position: sticky; top: 0; background: rgba(11, 16, 32, 0.92); border-bottom: 1px solid var(--line); z-index: 1; }
  header .wrap { display: flex; align-items: center; justify-content: space-between; height: 64px; }
  .brand { color: var(--text); text-decoration: none; font-weight: 700; font-size: 19px; letter-spacing: 0.02em; }
  .brand span { color: var(--accent); }
  .signin { color: var(--text); text-decoration: none; border: 1px solid var(--line); padding: 7px 16px; border-radius: 8px; font-size: 15px; }
  .signin:hover { border-color: var(--accent); }
  .hero { padding: 96px 0 72px; }
  .hero h1 { font-size: clamp(34px, 5vw, 54px); line-height: 1.12; margin: 0 0 22px; max-width: 820px; letter-spacing: -0.01em; }
  p, h1, h2, h3 { text-wrap: pretty; }
  .hero p { color: var(--muted); font-size: 20px; max-width: 700px; margin: 0 0 34px; }
  .hero .eyebrow { color: var(--accent); font-size: 15px; font-weight: 600; margin: 0 0 14px; }
  .cta { display: flex; gap: 14px; flex-wrap: wrap; }
  .button { display: inline-block; background: var(--accent); color: var(--accent-ink); font-weight: 600; text-decoration: none; padding: 12px 22px; border-radius: 10px; border: 1px solid var(--accent); line-height: 1.4; font: inherit; font-weight: 600; cursor: pointer; }
  .button.ghost { background: transparent; color: var(--text); border: 1px solid var(--line); }
  section { padding: 64px 0; border-top: 1px solid var(--line); }
  h2 { font-size: 28px; margin: 0 0 12px; letter-spacing: -0.005em; }
  .lead { color: var(--muted); max-width: 720px; margin: 0 0 32px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 16px; }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 22px; }
  .card h3 { margin: 0 0 6px; font-size: 18px; }
  .card p { margin: 0; color: var(--muted); font-size: 16px; }
  .steps { counter-reset: step; }
  .steps .card h3::before { counter-increment: step; content: counter(step); display: inline-grid; place-items: center; width: 26px; height: 26px; margin-right: 10px; border-radius: 50%; background: var(--accent); color: var(--accent-ink); font-size: 14px; }
  form.request { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 28px; max-width: 620px; }
  label { display: block; font-size: 15px; color: var(--muted); margin: 0 0 6px; }
  input, textarea { width: 100%; font: inherit; color: var(--text); background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; margin: 0 0 18px; }
  input:focus, textarea:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
  textarea { min-height: 110px; resize: vertical; }
  .trap { position: absolute; left: -10000px; width: 1px; height: 1px; overflow: hidden; }
  .fine { color: var(--muted); font-size: 14px; margin: 14px 0 0; }
  .hero .fine { font-size: 14px; margin: 14px 0 0; }
  .problem { color: #ffb4a8; font-size: 15px; margin: 0 0 16px; }
  .hero-grid { display: grid; grid-template-columns: 1.15fr 0.85fr; gap: 48px; align-items: center; }
  .hero-grid > * { min-width: 0; }
  @media (max-width: 880px) { .hero-grid { grid-template-columns: 1fr; } }
  figure { margin: 0; }
  figcaption { color: var(--muted); font-size: 14px; margin-top: 12px; }
  .mail { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; overflow: hidden; box-shadow: 0 24px 60px rgba(0, 0, 0, 0.35); }
  .mail-bar { display: flex; gap: 6px; padding: 12px 14px; border-bottom: 1px solid var(--line); }
  .mail-bar span { width: 10px; height: 10px; border-radius: 50%; background: var(--line); }
  .mail-head { padding: 14px 18px; border-bottom: 1px solid var(--line); font-size: 14px; color: var(--muted); }
  .mail-head div { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .mail-head strong { color: var(--text); font-weight: 600; }
  .mail-body { padding: 18px; font-size: 15px; }
  .hero .mail-body p { font-size: 15px; color: var(--text); max-width: none; margin: 0 0 14px; }
  .facts { display: flex; flex-wrap: wrap; gap: 8px; margin: 0 0 14px; padding: 0; list-style: none; }
  .facts li { font-size: 13px; border: 1px solid var(--line); border-radius: 999px; padding: 2px 10px; color: var(--muted); }
  .hero .mail-body .no-screen { font-size: 13px; color: var(--accent); margin: 0; }
  .diagram { overflow-x: auto; margin: 0 0 32px; }
  .diagram svg { display: block; width: 100%; min-width: 640px; height: auto; }
  .dg text { fill: var(--text); font-size: 15px; font-family: inherit; }
  .dg text.muted { fill: var(--muted); font-size: 13px; }
  .dg text.title { font-weight: 600; font-size: 16px; }
  .dg text.hot { fill: var(--accent); }
  .dg .box { fill: var(--panel); stroke: var(--line); stroke-width: 1.5; }
  .dg .box.hot { stroke: var(--accent); }
  .dg .ln { fill: none; stroke: var(--muted); stroke-width: 1.5; }
  .dg .ln.hot { stroke: var(--accent); stroke-dasharray: 7 5; }
  .dg .head { fill: var(--muted); }
  .dg .head.hot { fill: var(--accent); }
  .questions h3 { margin: 28px 0 6px; font-size: 18px; }
  .questions p { margin: 0; color: var(--muted); max-width: 720px; }
  section.first { border-top: 0; }
  .privacy h2 { font-size: 22px; margin-top: 28px; }
  .privacy p { max-width: 680px; }
  .message { padding: 120px 0; }
  footer { border-top: 1px solid var(--line); padding: 28px 0 48px; color: var(--muted); font-size: 14px; }
  footer .wrap { display: flex; gap: 20px; flex-wrap: wrap; justify-content: space-between; }
  footer a { color: var(--muted); }
`;

/** What a page tells search engines and link previews. */
interface Listing {
  path: string;
  description: string;
  data?: object;
}

function listingTags(title: string, { path, description, data }: Listing): string {
  const url = siteUrl(path);
  return `<meta name="description" content="${escapeHtml(description)}">
<link rel="canonical" href="${url}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Nightloch">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${url}">
<meta name="twitter:card" content="summary">${
    // Data for search engines, not a script: the browser never runs it.
    data ? `\n<script type="application/ld+json">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>` : ""
  }`;
}

function sitePage(title: string, main: string, { status = 200, listing }: { status?: number; listing?: Listing } = {}): Response {
  return htmlResponse(
    `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
${listing ? listingTags(title, listing) : '<meta name="robots" content="noindex">'}
<link rel="icon" type="image/svg+xml" href="${FAVICON_PATH}">
<style>${STYLE}</style>
</head>
<body>
<header><div class="wrap">
  <a class="brand" href="/">Night<span>loch</span></a>
  <a class="signin" href="${APP_LOGIN_URL}">Sign in</a>
</div></header>
<main>
${main}
</main>
<footer><div class="wrap">
  <span>Nightloch · accountability software for Mac and Android</span>
  <span><a href="${PRIVACY_PATH}">Privacy</a> · <a href="${CODE_URL}">Source code</a> · <a href="${APP_LOGIN_URL}">Partner and member sign-in</a></span>
</div></footer>
</body>
</html>`,
    status,
    // As on every Nightloch page, plus the icon.
    { "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" }
  );
}

function requestForm(values: { name?: string; email?: string; note?: string } = {}, problem = ""): string {
  return `<form class="request" method="post" action="/request-access">
  ${problem ? `<p class="problem" role="alert">${escapeHtml(problem)}</p>` : ""}
  <label for="name">Your name</label>
  <input id="name" name="name" required maxlength="${MAX_NAME_LENGTH}" autocomplete="name" value="${escapeHtml(values.name ?? "")}">
  <label for="email">Email</label>
  <input id="email" name="email" type="email" required autocomplete="email" value="${escapeHtml(values.email ?? "")}">
  <label for="note">Anything about your setup (optional)</label>
  <textarea id="note" name="note" maxlength="${MAX_NOTE}" placeholder="Which Mac, which accountability tools you use now, who your partners are.">${escapeHtml(values.note ?? "")}</textarea>
  <div class="trap" aria-hidden="true"><label for="website">Leave this empty</label><input id="website" name="website" tabindex="-1" autocomplete="off"></div>
  <button class="button" type="submit">Request access</button>
  <p class="fine">Your request is emailed to the person who runs Nightloch, who will reply personally. It's kept for ${ACCESS_REQUEST_DAYS} days to limit spam, then deleted, and it's never shared. <a href="${PRIVACY_PATH}">Privacy</a></p>
</form>`;
}

function homePage(env: Env, latestVersion: string | null): Response {
  // From the live setting, so the page can't promise an email that isn't sent (ADR 0004).
  const told = (signal: EpisodeSignal) => (deliveryFor(env, signal) === "email" ? "is emailed" : "shows on the dashboard");
  const tuning = dashboardOnlySignals(env).length > 0
    ? `\n  <p class="fine">Some checks only show on the dashboard while false alarms are worked out. Partners are emailed when that changes.</p>`
    : "";
  const download = latestVersion
    ? {
        button: `\n    <a class="button ghost" href="${macInstallerUrl(latestVersion)}">Download Nightloch ${escapeHtml(latestVersion)} for Mac</a>`,
        note: `\n  <p class="fine">The installer asks for an Enrollment Code from your Nightloch Dashboard.</p>`,
      }
    : { button: "", note: "" };
  const description =
    "Accountability software for Mac that tells your partners when Tor, a hidden window or a stopped monitor gets around your other tools. Android app in testing.";
  const data = {
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "WebSite", name: "Nightloch", url: siteUrl("/") },
      {
        "@type": "SoftwareApplication",
        name: "Nightloch",
        description,
        url: siteUrl("/"),
        sameAs: CODE_URL,
        applicationCategory: "UtilitiesApplication",
        operatingSystem: "macOS 14.2 or later",
        offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
        ...(latestVersion && { softwareVersion: latestVersion, downloadUrl: macInstallerUrl(latestVersion) }),
      },
    ],
  };
  return sitePage(
    "Nightloch · Accountability software for Mac and Android",
    `<div class="hero"><div class="wrap hero-grid">
  <div>
  <p class="eyebrow">Accountability software for Mac and Android</p>
  <h1>Accountability that notices when it's being got around.</h1>
  <p>Nightloch is accountability software for someone who wants to stop looking at pornography and has chosen to put friction and accountability in place. It watches your Mac for the quiet ways around your other accountability tools, and tells your accountability&nbsp;partners. An Android app is in early testing.</p>
  <div class="cta">
    <a class="button" href="https://app.nightloch.com/signup">Join the free beta</a>
    <a class="button ghost" href="${CODE_URL}">Read the source</a>${download.button}
  </div>${download.note}
  </div>
  <figure class="mail" aria-label="An example Alert email a Partner receives">
    <div class="mail-bar"><span></span><span></span><span></span></div>
    <div class="mail-head">
      <div>From: <strong>Nightloch</strong></div>
      <div>To: <strong>Robin</strong> (Partner)</div>
      <div>Subject: <strong>Accountability check-in needed (Pat's MacBook)</strong></div>
    </div>
    <div class="mail-body">
      <p>Tor/Arti process <strong>tor</strong> was detected running at 11:42 PM EST on Pat's MacBook.</p>
      <ul class="facts"><li>What</li><li>When</li><li>Which app</li></ul>
      <p class="no-screen">No screenshot. Partners never see the screen.</p>
    </div>
  </figure>
</div></div>

<section><div class="wrap">
  <h2>The gap it closes</h2>
  <p class="lead">Screenshot-based accountability apps and filters work well until the person they protect, who usually keeps admin rights on their own Mac, steps around them. Nightloch doesn't try to block that. Anything it blocked, an admin could unblock. It makes stepping around visible, so the conversation happens.</p>
  <figure class="diagram">
    <svg class="dg" viewBox="0 0 960 300" role="img" aria-label="The usual path runs through the screenshot accountability app to your Partners. A way around skips that app, and that is the path Nightloch watches: it tells your Partners the facts.">
      <rect class="box" x="20" y="40" width="200" height="220" rx="12"/>
      <text class="title" x="120" y="144" text-anchor="middle">What you do</text>
      <text class="title" x="120" y="166" text-anchor="middle">on your Mac</text>
      <rect class="box" x="330" y="60" width="260" height="70" rx="12"/>
      <text class="title" x="460" y="90" text-anchor="middle">Screenshot accountability app</text>
      <text class="muted" x="460" y="113" text-anchor="middle">e.g. EverAccountable</text>
      <text class="muted" x="460" y="155" text-anchor="middle">can't see what goes around it</text>
      <rect class="box hot" x="330" y="170" width="260" height="70" rx="12"/>
      <text class="title hot" x="460" y="200" text-anchor="middle">Nightloch</text>
      <text class="muted" x="460" y="223" text-anchor="middle">notices the way around</text>
      <rect class="box" x="740" y="40" width="200" height="220" rx="12"/>
      <text class="title" x="840" y="155" text-anchor="middle">Your Partners</text>
      <line class="ln" x1="220" y1="95" x2="321" y2="95"/><polygon class="head" points="330,95 321,90 321,100"/>
      <text class="muted" x="275" y="85" text-anchor="middle">captured</text>
      <line class="ln" x1="590" y1="95" x2="731" y2="95"/><polygon class="head" points="740,95 731,90 731,100"/>
      <text class="muted" x="665" y="85" text-anchor="middle">screenshots</text>
      <line class="ln hot" x1="220" y1="205" x2="321" y2="205"/><polygon class="head hot" points="330,205 321,200 321,210"/>
      <text class="muted" x="275" y="195" text-anchor="middle">a way around</text>
      <line class="ln hot" x1="590" y1="205" x2="731" y2="205"/><polygon class="head hot" points="740,205 731,200 731,210"/>
      <text class="hot" x="665" y="195" text-anchor="middle">what happened</text>
      <text class="muted" x="665" y="226" text-anchor="middle">the facts only</text>
    </svg>
    <figcaption>Your other accountability tools cover the usual path. Nightloch covers the way around them.</figcaption>
  </figure>
  <div class="grid">
    <div class="card"><h3>Tor</h3><p>Tor running on the Mac ${told("tor_process")}. A connection to a Tor relay ${told("tor_relay_connection")}.</p></div>
    <div class="card"><h3>Hidden from screen capture</h3><p>A window that opts out of screenshots ${told("capture_hidden_window")}. Copy-protected video, such as a streaming film, ${told("protected_video")}.</p></div>
    <div class="card"><h3>Monitors that stop</h3><p>EverAccountable staying off or losing its Screen Recording permission ${told("monitor_down")}. The same goes for the Mac's System Integrity Protection being turned off. If EverAccountable is back within about a minute, that shows on the dashboard, and a second stop in 24 hours is emailed. If a Mac has never had EverAccountable, the dashboard says so and nothing is emailed about it.</p></div>
    <div class="card"><h3>Silence</h3><p>Nightloch going quiet ${told("heartbeat_gap")}, told apart from the Mac being asleep, shut down or without Wi-Fi.</p></div>
    <div class="card"><h3>Nightloch being removed</h3><p>Uninstalling it from the Mac is emailed. So is turning off its device admin permission on a phone, and any change to the server's settings.</p></div>
    <div class="card"><h3>Apps on an Android phone</h3><p>Every app installed or removed shows on the dashboard, by name. A new browser is emailed too. The Android app is in early testing.</p></div>
  </div>${tuning}
</div></section>

<section><div class="wrap steps">
  <h2>How it works</h2>
  <p class="lead">The server notices if your Mac goes quiet. An optional watchdog notices if the server does.</p>
  <figure class="diagram">
    <svg class="dg" viewBox="0 0 960 320" role="img" aria-label="The Nightloch agent on your Mac sends a signed check-in to the Nightloch server about once a minute, and the server sends your Partners Alerts and Reports. The Mac can also ping an optional watchdog in your Partner's own account, which emails them if the pings stop, without going through the server.">
      <rect class="box" x="20" y="40" width="200" height="150" rx="12"/>
      <text class="title" x="120" y="82" text-anchor="middle">Your Mac</text>
      <text class="muted" x="120" y="108" text-anchor="middle">Nightloch agent</text>
      <text class="muted" x="120" y="130" text-anchor="middle">checks every few seconds</text>
      <rect class="box" x="380" y="40" width="200" height="150" rx="12"/>
      <text class="title" x="480" y="82" text-anchor="middle">Nightloch server</text>
      <text class="muted" x="480" y="108" text-anchor="middle">tells silence apart from</text>
      <text class="muted" x="480" y="130" text-anchor="middle">sleep, shutdown and Wi-Fi</text>
      <rect class="box" x="740" y="40" width="200" height="150" rx="12"/>
      <text class="title" x="840" y="82" text-anchor="middle">Your Partners</text>
      <text class="muted" x="840" y="108" text-anchor="middle">Alert emails</text>
      <text class="muted" x="840" y="130" text-anchor="middle">a weekly Report</text>
      <text class="muted" x="840" y="152" text-anchor="middle">a dashboard</text>
      <line class="ln" x1="220" y1="105" x2="371" y2="105"/><polygon class="head" points="380,105 371,100 371,110"/>
      <text class="muted" x="300" y="93" text-anchor="middle">signed check-in</text>
      <text class="muted" x="300" y="126" text-anchor="middle">about once a minute</text>
      <line class="ln" x1="580" y1="105" x2="731" y2="105"/><polygon class="head" points="740,105 731,100 731,110"/>
      <text class="muted" x="660" y="93" text-anchor="middle">Alerts and</text>
      <text class="muted" x="660" y="126" text-anchor="middle">Reports</text>
      <rect class="box hot" x="740" y="230" width="200" height="70" rx="12"/>
      <text class="title hot" x="840" y="259" text-anchor="middle">Watchdog</text>
      <text class="muted" x="840" y="282" text-anchor="middle">optional, your Partner's own</text>
      <polyline class="ln hot" points="120,190 120,265 731,265"/><polygon class="head hot" points="740,265 731,260 731,270"/>
      <text class="muted" x="430" y="255" text-anchor="middle">ping, without going through the server</text>
      <line class="ln hot" x1="840" y1="230" x2="840" y2="199"/><polygon class="head hot" points="840,190 835,199 845,199"/>
      <text class="muted" x="828" y="216" text-anchor="end">emails if the pings stop</text>
    </svg>
    <figcaption>With a watchdog, your Partners still hear about it if the server is switched off.</figcaption>
  </figure>
  <div class="grid">
    <div class="card"><h3>On the Mac</h3><p>A small agent checks every few seconds and sends a signed check-in about once a minute.</p></div>
    <div class="card"><h3>To your partners</h3><p>An email the moment something serious happens, a weekly report that covers the quiet weeks too, and a dashboard of what needs a conversation.</p></div>
    <div class="card"><h3>In their hands</h3><p>Your partner can add a free <a href="${WATCHDOG_GUIDE_URL}">watchdog</a> in an account of their own. It emails them if the Mac stops checking in, even if Nightloch's server is turned off. It's optional and takes extra setup.</p></div>
  </div>
</div></section>

<section><div class="wrap">
  <h2>What it will never do</h2>
  <div class="grid">
    <div class="card"><h3>Never shows anyone your screen</h3><p>Partners get the facts of an event: what, when, and which app. Never a screenshot. No picture of your screen is saved or leaves your Mac.</p></div>
    <div class="card"><h3>Never blocks</h3><p>It only observes and reports, so there's nothing to defeat and no false sense of safety.</p></div>
    <div class="card"><h3>Nothing hidden</h3><p>The code is public, each installer is signed and built from it, and your partners see every update. They can check exactly what Nightloch does and doesn't do.</p></div>
  </div>
</div></section>

<section id="start"><div class="wrap steps">
  <h2>Getting started</h2>
  <div class="grid">
    <div class="card"><h3>Create your account</h3><p><a href="https://app.nightloch.com/signup">Join the free beta</a> for macOS 14.2 or later. Confirm your email to open your dashboard.</p></div>
    <div class="card"><h3>Invite a partner</h3><p>From your dashboard, invite someone you trust. Once they accept, you can add your Mac.</p></div>
    <div class="card"><h3>Install on your Mac</h3><p>Download the signed installer and enter the enrollment code from your dashboard. Your partners are told when a Mac is added.</p></div>
  </div>
</div></section>

<section id="questions"><div class="wrap questions">
  <h2>Common questions</h2>
  <h3>Does Nightloch replace EverAccountable or Covenant Eyes?</h3>
  <p>No. It doesn't filter or block anything, or send screenshots. Use it alongside a tool that does. It checks that EverAccountable is still running. The other checks work whichever tool you use.</p>
  <h3>Can other accountability apps detect Tor or hidden windows on a Mac?</h3>
  <p>A December 2026 comparison covered Ever Accountable, Covenant Eyes, Accountable2You, Canopy, Best Accountability and BlockerX. None of them says it can, on the pages that could be read. That doesn't prove they can't. <a href="${COMPARISON_URL}">Read the comparison and its sources</a>.</p>
  <h3>Does Nightloch look at my screen?</h3>
  <p>Only on your Mac, and only to spot copy-protected video. When a window is playing sound, Nightloch checks a gray sample 64 dots wide for a large black area, then discards it. That's too small to show what's on the screen. The sample is never saved or sent.</p>
  <h3>What do my partners see?</h3>
  <p>What happened, when, and which app. On a phone they see every app you install or remove by name, including health, banking and dating apps. They never see your screen or the sites you visit.</p>
  <h3>Can I turn it off?</h3>
  <p>Yes. It's your device, and Nightloch doesn't lock you in. Uninstalling it tells your partners, and if it just goes quiet, that shows on their dashboard.</p>
  <h3>Which devices does it run on?</h3>
  <p>Macs with macOS 14.2 or later. The Android app needs Android 11 or later. It's in early testing and isn't offered to new accounts yet. There's no version for iPhone, iPad or Windows.</p>
  <h3>What does it cost?</h3>
  <p>The Mac beta is free. You don’t need a payment card, and there’s no trial countdown. <a href="https://app.nightloch.com/signup">Create your account</a> with your email.</p>
</div></section>

<section id="request"><div class="wrap">
  <h2>Are the beta spots full?</h2>
  <p class="lead">Up to ${WEEKLY_LIMIT} people can join on their own in any seven days. If all spots are taken, you can wait for the next opening or ask the person who runs Nightloch to approve your request.</p>
  ${requestForm()}
</div></section>`,
    { listing: { path: "/", description, data } }
  );
}

function privacyPage(): Response {
  return sitePage(
    "Privacy · Nightloch",
    `<section class="first privacy"><div class="wrap">
  <h1>Privacy</h1>
  <h2>What Nightloch collects</h2>
  <p>Your Account holds your email address, and your Partners' names and email addresses.</p>
  <p>Your Mac sends a Heartbeat about once a minute, with its name, serial number, how long it has been on, its Nightloch version, and whether its checks are passing. It also sends when it slept, shut down or had no network, and event facts: what happened, when, and which app or process was involved. For a connection to a Tor relay, that includes the relay's address.</p>
  <p>The server never receives screen contents. To spot copy-protected video, Nightloch checks tiny gray samples of windows that are playing sound. It does this on the Mac and discards each sample at once, without saving or sending it.</p>
  <p>Your Partners receive Alerts and Reports and can see Episodes on your Dashboard.</p>
  <p>When you add a Phone, it sends the name of every app already on it. The server names any browsers or Tor apps to your Partners and doesn't keep the rest.</p>
  <p>Your Phone sends a Heartbeat every 5 minutes, with its name, how long it has been on, its Nightloch version, and whether device admin and the battery exemption are on. It sends a signed App Change whenever it sees an app installed or removed. Each App Change includes a unique ID, the app name and package name, whether it opens web links, its install source and signing certificate fingerprint, and when it was seen and whether that time is exact. Sometimes only the package name is available.</p>
  <h2>Who can see it</h2>
  <p>You and your Partners see every app by name on your Dashboard when it is installed or removed, including health, banking, and dating apps. The Dashboard shows the package name if the app name is unavailable. You cannot hide an App Change.</p>
  <p>The Operator runs the hosted Nightloch server on Cloudflare and receives Access Requests by email. When you create an account, Nightloch emails the Operator your email address and signup time. For other Accounts, the Operator's support view shows each Device's last Heartbeat and Nightloch version. The Operator could read the database directly and has chosen not to build a way to view other Accounts' Episodes, Reports, Email History, or App Changes through Nightloch.</p>
  <p>Emails are sent through Resend. If your Partner sets up a Watchdog, your Mac also pings Healthchecks.io, which records the time and your Mac's IP address in your Partner's account there.</p>
  <h2>Retention and deletion</h2>
  <p>Signup links expire in 15 minutes. Hourly cleanup removes expired signup addresses, clears email and IP address hashes after an hour, and removes unsuccessful attempts after a day. For seven days we count confirmed signups and invitation attempts to limit abuse. Your account keeps your email for sign-in.</p>
  <p>The server keeps Access Requests for ${ACCESS_REQUEST_DAYS} days, Email History for ${EMAIL_HISTORY_DAYS} days, raw Heartbeats for ${HEARTBEAT_RETENTION_DAYS} days, and hourly Coverage and finished Episodes for ${REPORT_HISTORY_DAYS} days.</p>
  <p>The server keeps App Changes for ${APP_CHANGE_RETENTION_DAYS} days from when the Phone saw them, even if the Phone leaves the Account before then.</p>
  <p>Asking to remove a Device or delete your Account starts a 7-day Departure. Nightloch emails your Partners right away, the Device keeps reporting, and you can cancel during those 7 days. When the Departure completes, Nightloch removes the Device or deletes your Account's data from the service.</p>
</div></section>`,
    {
      listing: {
        path: PRIVACY_PATH,
        description: "What Nightloch collects from your Mac and Android phone, who can see it, how long it's kept, and how to have it deleted.",
      },
    }
  );
}

function thanksPage(): Response {
  return sitePage(
    "Thanks · Nightloch",
    `<div class="message"><div class="wrap">
  <h1>Thanks, your request is in.</h1>
  <p class="lead">You'll get a reply by email. <a href="/">Back to Nightloch</a></p>
</div></div>`
  );
}

/** The request form again, with what the visitor typed and why it didn't go through. */
function retryPage(values: { name: string; email: string; note: string }, problem: string, status: number): Response {
  return sitePage(
    "Request access · Nightloch",
    `<section id="request" class="first"><div class="wrap"><h2>Request access</h2>${requestForm(values, problem)}</div></section>`,
    { status }
  );
}

/** Drops control characters, so a name can't add lines to an email's headers. */
function plainText(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
}

async function handleAccessRequest(request: Request, env: Env, deps: SiteDeps): Promise<Response> {
  const form = await request.formData();
  const name = plainText(String(form.get("name") ?? "")).replace(/[\r\n\t]+/g, " ");
  const email = normalizeEmail(String(form.get("email") ?? ""));
  const note = plainText(String(form.get("note") ?? "")).slice(0, MAX_NOTE);
  const values = { name, email, note };

  // Bots fill every field; people never see this one.
  if (String(form.get("website") ?? "") !== "") return thanksPage();

  if (name.length === 0 || name.length > MAX_NAME_LENGTH || !isValidEmail(email)) {
    return retryPage(values, "Please give your name and a valid email address.", 400);
  }

  const operator = await operatorEmail(env);
  if (!operator) return retryPage(values, "Requests can't be sent right now. Please try again later.", 503);

  const counts = await env.DB.prepare(
    "SELECT COUNT(*) AS today, SUM(email = ?) AS fromThem FROM access_requests WHERE created_at > ?"
  )
    .bind(email, deps.nowSec - DAY_SECONDS)
    .first<{ today: number; fromThem: number | null }>();
  if ((counts?.fromThem ?? 0) > 0) {
    return sitePage(
      "Thanks · Nightloch",
      `<div class="message"><div class="wrap"><h1>We already have your request from today.</h1><p class="lead">You'll get a reply by email. <a href="/">Back to Nightloch</a></p></div></div>`
    );
  }
  if ((counts?.today ?? 0) >= DAILY_EMAIL_LIMIT) {
    return retryPage(values, "Nightloch has had a lot of requests today. Please try again tomorrow.", 429);
  }

  try {
    await deps.mailSender.send({
      from: env.FROM_EMAIL || DEFAULT_FROM_EMAIL,
      to: [operator],
      cc: [],
      reply_to: [email],
      subject: `Nightloch access request from ${name}`,
      text: `${name} (${email}) asked for access to Nightloch on nightloch.com.\n\n${note ? `They wrote:\n\n${note}\n\n` : ""}Review the request at https://app.nightloch.com${ACCESS_REQUESTS_PATH} or reply to answer them.`,
      // The requester is a stranger to the Partners who read the Email History.
      history: {
        subject: "Nightloch access request",
        text: "Someone asked for access on nightloch.com. Their details went only to this email's recipient.",
      },
    });
  } catch (err) {
    console.error("could not send access request", err);
    return retryPage(values, "Your request couldn't be sent. Please try again in a few minutes.", 503);
  }

  // Only requests that were emailed are kept, for the daily limits above.
  await env.DB.prepare("INSERT INTO access_requests (created_at, name, email, note, emailed) VALUES (?, ?, ?, ?, 1)")
    .bind(deps.nowSec, name, email, note)
    .run();
  return thanksPage();
}

/** Cloudflare puts its own rules for AI crawlers above these. */
const ROBOTS = `User-agent: *
Allow: /

Sitemap: ${siteUrl(SITEMAP_PATH)}
`;

const SITEMAP = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${LISTED_PATHS.map((path) => `  <url><loc>${siteUrl(path)}</loc></url>`).join("\n")}
</urlset>
`;

const FILES: Record<string, { type: string; body: string }> = {
  "/robots.txt": { type: "text/plain; charset=utf-8", body: ROBOTS },
  [SITEMAP_PATH]: { type: "application/xml; charset=utf-8", body: SITEMAP },
  [FAVICON_PATH]: { type: "image/svg+xml", body: FAVICON },
};

/** Every request to nightloch.com. The app's pages and API are never served here. */
export async function handleSiteRequest(request: Request, env: Env, deps: SiteDeps): Promise<Response> {
  // Crawlers and link checkers ask for the headers alone first.
  if (request.method === "HEAD") {
    const response = await handleSiteRequest(new Request(request, { method: "GET" }), env, deps);
    return new Response(null, response);
  }
  const url = new URL(request.url);
  const file = request.method === "GET" && Object.hasOwn(FILES, url.pathname) ? FILES[url.pathname] : undefined;
  if (file) {
    return new Response(file.body, {
      headers: { "Content-Type": file.type, "Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff" },
    });
  }
  if (url.pathname === "/" && request.method === "GET") return homePage(env, (await latestReleaseVersions(env.DB)).mac);
  if (url.pathname === PRIVACY_PATH && request.method === "GET") return privacyPage();
  if (url.pathname === "/request-access" && request.method === "POST") return handleAccessRequest(request, env, deps);
  return sitePage("Not found · Nightloch", `<div class="message"><div class="wrap"><h1>Page not found</h1><p class="lead"><a href="/">Back to Nightloch</a></p></div></div>`, { status: 404 });
}
