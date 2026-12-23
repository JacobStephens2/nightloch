import { readSignatureHeaders, verifySignedRequest } from "./hmac";
import { Env } from "./types";

const LEGACY_MAC_ID = "legacy";
const MAC_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

export const DEVICE_KIND_LABEL = { mac: "Mac", phone: "Phone" } as const;
export type DeviceKind = keyof typeof DEVICE_KIND_LABEL;

export interface Device {
  mac_id: string;
  account_id: number;
  mac_name: string;
  kind: DeviceKind;
}

export interface DeviceSupportDetails {
  mac_id: string;
  account_id: number;
  kind: DeviceKind;
  mac_label: string;
  added_at: number | null;
  first_reported_at: number | null;
  last_heartbeat_at: number | null;
  agent_version: string | null;
  departure: { id: string; endsAt: number | null } | null;
}

interface DeviceSupportRow extends Omit<DeviceSupportDetails, "departure"> {
  departure_id: string | null;
  departure_ends_at: number | null;
}

export async function deviceSupportDetails(db: D1Database, scope: number | "all"): Promise<DeviceSupportDetails[]> {
  const where = scope === "all" ? "" : "WHERE account_id = ?";
  const fallbackName = scope === "all" ? "id"
    : "name, CASE WHEN id = 'legacy' THEN 'Existing Mac' WHEN kind = 'phone' THEN 'Unnamed Phone' ELSE 'Unnamed Mac' END";
  // When names collide, suffix every label in the Account. A name can itself
  // end in a lookalike suffix, but the final registered ID is always unique.
  const query = db.prepare(
    `WITH support AS (
       SELECT id AS mac_id, account_id, kind, COALESCE(last_heartbeat_mac_name, ${fallbackName}) AS mac_name,
              added_at, first_reported_at, last_heartbeat_at, agent_version
       FROM macs ${where}
     )
     SELECT support.mac_id, support.account_id, support.kind, added_at, first_reported_at, last_heartbeat_at, agent_version,
            d.id AS departure_id, CASE WHEN d.start_notified = 1 THEN d.ends_at END AS departure_ends_at,
            CASE WHEN support.account_id IN (
                   SELECT account_id FROM support GROUP BY account_id, mac_name HAVING COUNT(*) > 1
                 )
                 THEN mac_name || ' (' || support.mac_id || ')' ELSE mac_name END AS mac_label
     FROM support LEFT JOIN mac_departures d ON d.mac_id = support.mac_id AND d.outcome IS NULL
     ORDER BY support.account_id, mac_name, support.mac_id`
  );
  const { results } = await (scope === "all" ? query : query.bind(scope)).all<DeviceSupportRow>();
  return results.map(({ departure_id, departure_ends_at, ...mac }) => ({
    ...mac,
    departure: departure_id === null ? null : { id: departure_id, endsAt: departure_ends_at },
  }));
}

export async function authenticateDevice(request: Request, rawBody: string, env: Env, nowSec: number) {
  const claimedId = request.headers.get("X-Nightloch-Mac-Id");
  const macId = claimedId ?? LEGACY_MAC_ID;
  if (!MAC_ID_PATTERN.test(macId)) return { ok: false as const, reason: "Invalid Mac ID" };

  const headers = readSignatureHeaders(request, nowSec);
  if (!headers.ok) return headers;

  const row = await env.DB.prepare("SELECT account_id, signing_key, kind FROM macs WHERE id = ?")
    .bind(macId)
    .first<{ account_id: number; signing_key: string | null; kind: DeviceKind }>();
  const key = macId === LEGACY_MAC_ID ? env.HMAC_SECRET : row?.signing_key;
  if (!row || !key || (macId !== LEGACY_MAC_ID && key === env.HMAC_SECRET)) {
    return { ok: false as const, reason: "Unknown Mac key", keyRefused: true as const };
  }

  if (!(await verifySignedRequest(headers, rawBody, key, claimedId))) {
    return { ok: false as const, reason: "Invalid signature", keyRefused: true as const };
  }
  return { ok: true as const, mac_id: macId, account_id: row.account_id, kind: row.kind, signedAtSec: headers.timestampSec };
}
