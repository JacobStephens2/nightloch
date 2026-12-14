import { ONIONOO_REFRESH_INTERVAL_SECONDS, OnionooFetcher } from "./types";

/** Details, not summary: only details gives each relay's ports. */
export const ONIONOO_RELAYS_URL =
  "https://onionoo.torproject.org/details?type=relay&running=true&fields=or_addresses,dir_address";

export async function defaultOnionooFetcher(): Promise<string> {
  const resp = await fetch(ONIONOO_RELAYS_URL, {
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

/** Splits "1.2.3.4:443" or "[2001:db8::1]:443". Null unless it's a public address with a port. */
function splitEndpoint(endpoint: string): { ip: string } | null {
  const colon = endpoint.lastIndexOf(":");
  const port = Number(endpoint.slice(colon + 1));
  if (colon < 1 || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const ip = endpoint.slice(0, colon).replace(/^\[|\]$/g, "");
  return isGlobalIpLiteral(ip) ? { ip } : null;
}

export async function parseOnionooRelays(
  rawJson: string
): Promise<{ version: string; ips: string[]; endpoints: string[] }> {
  const parsed = JSON.parse(rawJson) as {
    relays?: Array<{ or_addresses?: string[]; dir_address?: string }>;
  };
  if (!Array.isArray(parsed.relays)) {
    throw new Error("Invalid Onionoo JSON: missing relays array");
  }

  const endpointSet = new Set<string>();
  const ipSet = new Set<string>();
  for (const relay of parsed.relays) {
    const addresses = [...(relay.or_addresses ?? [])];
    if (relay.dir_address) addresses.push(relay.dir_address);
    for (const raw of addresses) {
      const endpoint = raw.trim().toLowerCase();
      const split = splitEndpoint(endpoint);
      if (split) {
        endpointSet.add(endpoint);
        ipSet.add(split.ip);
      }
    }
  }

  // Only endpoints are sorted (for a stable version): sorting both would double the CPU cost.
  const endpoints = Array.from(endpointSet).sort();
  const ips = Array.from(ipSet);
  if (endpoints.length === 0) {
    throw new Error("Onionoo returned 0 relay addresses");
  }

  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(endpoints.join("\n"))
  );
  const version = Array.from(new Uint8Array(digest))
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  return { version, ips, endpoints };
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
    const { version, ips, endpoints } = await parseOnionooRelays(raw);

    await db
      .prepare(
        `INSERT INTO tor_relay_state (id, version, fetched_at, ips_json, endpoints_json)
         VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           version = excluded.version,
           fetched_at = excluded.fetched_at,
           ips_json = excluded.ips_json,
           endpoints_json = excluded.endpoints_json`
      )
      .bind(version, nowSec, JSON.stringify(ips), JSON.stringify(endpoints))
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
  | { status: "updated"; version: string; fetchedAt: string; ips: string[]; endpoints?: string[] }
> {
  const row = await db
    .prepare("SELECT version, fetched_at, ips_json, endpoints_json FROM tor_relay_state WHERE id = 1")
    .first<{ version: string; fetched_at: number; ips_json: string; endpoints_json: string | null }>();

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
    ...(row.endpoints_json ? { endpoints: JSON.parse(row.endpoints_json) as string[] } : {}),
  };
}
