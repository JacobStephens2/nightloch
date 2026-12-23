export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function htmlPage(title: string, body: string, status = 200, headers: Record<string, string> = {}): Response {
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
  .episode-table { overflow-x: auto; }
  @media (max-width: 600px) {
    .device-table th, .device-table td, .episode-table th, .episode-table td { padding-inline: 2px; }
    .device-table td:first-child, .device-table td:last-child, .device-support td:nth-child(2) { overflow-wrap: anywhere; }
  }
  .muted { color: #6e6e73; } .tag { font-size: 12px; padding: 1px 6px; border-radius: 4px; background: #f0f0f2; }
  .bad { color: #b3261e; } .ok { color: #1e7b34; } .note { background: #f5f5f7; padding: 10px 14px; border-radius: 8px; }
  form { margin-bottom: 14px; } form.inline { margin: 0; } form.inline button { font-size: 13px; padding: 3px 8px; } .note ul { margin: 6px 0; } details { margin: 8px 0; } summary { cursor: pointer; } pre { white-space: pre-wrap; font: 13px/1.45 ui-monospace, monospace; background: #f5f5f7; padding: 10px; border-radius: 6px; }
  #macs-heading ~ pre { overflow-wrap: anywhere; }
  .enrollment-apps { margin: 0; padding-inline-start: 1.25em; overflow-wrap: anywhere; }
  .app-changes { overflow-wrap: anywhere; padding-inline-start: 24px; }
  .app-changes li + li { margin-top: 8px; }
  input[type=email], input[type=text] { font: inherit; padding: 6px 8px; width: 280px; } input[type=text] { width: 160px; } button { font: inherit; padding: 6px 14px; }
</style>
</head>
<body>
${body}
</body>
</html>`;
  return htmlResponse(html, status, headers);
}

/** An HTML response with the headers every Nightloch page gets: no scripts, no framing. */
export function htmlResponse(html: string, status = 200, headers: Record<string, string> = {}): Response {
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

export function redirect(location: string, headers: Record<string, string> = {}): Response {
  return new Response(null, { status: 303, headers: { Location: location, "Cache-Control": "no-store", ...headers } });
}
