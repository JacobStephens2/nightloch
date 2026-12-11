import { ONIONOO_REFRESH_INTERVAL_SECONDS, OnionooFetcher } from "./types";

export const ONIONOO_SUMMARY_URL =
  "https://onionoo.torproject.org/summary?type=relay&running=true";

export async function defaultOnionooFetcher(): Promise<string> {
  const resp = await fetch(ONIONOO_SUMMARY_URL, {
    headers: { "User-Agent": "nightloch-server/0.1" },
  });
  if (!resp.ok) {
    throw new Error(`Onionoo HTTP ${resp.status}`);
  }
  return resp.text();
}

function isGlobalIpLiteral(ip: string): boolean {
  if (!ip) return false;
  if (ip === "0.0.0.0" || ip === "::" || ip === "::1") return false;
  if (ip.startsWith("127.") || ip.startsWith("10.") || ip.startsWith("192.168.")) return false;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return false;
  if (ip.startsWith("169.254.") || ip.startsWith("fe80:") || ip.startsWith("fc") || ip.startsWith("fd")) return false;
  return /^[\da-fA-F:.]+$/.test(ip);
}

export async function parseOnionooRelays(rawJson: string): Promise<{ version: string; ips: string[] }> {
  const parsed = JSON.parse(rawJson) as { relays?: Array<{ a?: string[] }> };
  if (!Array.isArray(parsed.relays)) {
    throw new Error("Invalid Onionoo JSON: missing relays array");
  }

  const ipSet = new Set<string>();
  for (const relay of parsed.relays) {
    if (!Array.isArray(relay.a)) continue;
    for (const raw of relay.a) {
      const cleaned = raw.trim().replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
      if (isGlobalIpLiteral(cleaned)) {
        ipSet.add(cleaned);
      }
    }
  }

  const ips = Array.from(ipSet).sort();
  if (ips.length === 0) {
    throw new Error("Onionoo returned 0 relay IPs");
  }

  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(ips.join("\n"))
  );
  const version = Array.from(new Uint8Array(digest))
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  return { version, ips };
}

export async function refreshTorRelays(
  db: D1Database,
  nowSec: number,
  fetcher: OnionooFetcher
): Promise<{ refreshed: boolean; version?: string; count?: number }> {
  const existing = await db
    .prepare("SELECT version, fetched_at FROM tor_relay_state WHERE id = 1")
    .first<{ version: string; fetched_at: number }>();

  if (existing && nowSec - existing.fetched_at < ONIONOO_REFRESH_INTERVAL_SECONDS) {
    return { refreshed: false, version: existing.version };
  }

  try {
    const raw = await fetcher();
    const { version, ips } = await parseOnionooRelays(raw);
    const ipsJson = JSON.stringify(ips);

    await db
      .prepare(
        `INSERT INTO tor_relay_state (id, version, fetched_at, ips_json)
         VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           version = excluded.version,
           fetched_at = excluded.fetched_at,
           ips_json = excluded.ips_json`
      )
      .bind(version, nowSec, ipsJson)
      .run();

    return { refreshed: true, version, count: ips.length };
  } catch {
    return { refreshed: false, version: existing?.version };
  }
}

export async function getRelayStateForAgent(
  db: D1Database,
  agentVersion: string | null
): Promise<
  | { status: "unchanged"; version: string | null }
  | { status: "updated"; version: string; fetchedAt: string; ips: string[] }
> {
  const row = await db
    .prepare("SELECT version, fetched_at, ips_json FROM tor_relay_state WHERE id = 1")
    .first<{ version: string; fetched_at: number; ips_json: string }>();

  if (!row) {
    return { status: "unchanged", version: agentVersion };
  }

  if (agentVersion === row.version) {
    return { status: "unchanged", version: row.version };
  }

  return {
    status: "updated",
    version: row.version,
    fetchedAt: new Date(row.fetched_at * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    ips: JSON.parse(row.ips_json) as string[],
  };
}
