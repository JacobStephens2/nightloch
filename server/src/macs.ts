import { verifySignedRequest } from "./hmac";
import { Env } from "./types";

const LEGACY_MAC_ID = "legacy";
const MAC_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

export interface Mac {
  mac_id: string;
  account_id: number;
  mac_name: string;
}

export interface MacSupportDetails {
  mac_id: string;
  account_id: number;
  mac_label: string;
  added_at: number | null;
  first_reported_at: number | null;
  last_heartbeat_at: number | null;
  agent_version: string | null;
}

export async function macSupportDetails(db: D1Database, scope: number | "all"): Promise<MacSupportDetails[]> {
  const where = scope === "all" ? "" : "WHERE account_id = ?";
  const fallbackName = scope === "all" ? "id" : "name, CASE WHEN id = 'legacy' THEN 'Existing Mac' ELSE 'Unnamed Mac' END";
  // When names collide, suffix every label in the Account. A name can itself
  // end in a lookalike suffix, but the final registered ID is always unique.
  const query = db.prepare(
    `WITH support AS (
       SELECT id AS mac_id, account_id, COALESCE(last_heartbeat_mac_name, ${fallbackName}) AS mac_name,
              added_at, first_reported_at, last_heartbeat_at, agent_version
       FROM macs ${where}
     )
     SELECT mac_id, account_id, added_at, first_reported_at, last_heartbeat_at, agent_version,
            CASE WHEN account_id IN (
                   SELECT account_id FROM support GROUP BY account_id, mac_name HAVING COUNT(*) > 1
                 )
                 THEN mac_name || ' (' || mac_id || ')' ELSE mac_name END AS mac_label
     FROM support ORDER BY account_id, mac_name, mac_id`
  );
  return (await (scope === "all" ? query : query.bind(scope)).all<MacSupportDetails>()).results;
}

export async function authenticateMac(request: Request, rawBody: string, env: Env, nowSec: number) {
  const claimedId = request.headers.get("X-Nightloch-Mac-Id");
  const macId = claimedId ?? LEGACY_MAC_ID;
  if (!MAC_ID_PATTERN.test(macId)) return { ok: false as const, reason: "Invalid Mac ID" };

  const row = await env.DB.prepare("SELECT account_id, signing_key FROM macs WHERE id = ?")
    .bind(macId)
    .first<{ account_id: number; signing_key: string | null }>();
  const key = macId === LEGACY_MAC_ID ? env.HMAC_SECRET : row?.signing_key;
  if (!row || !key || (macId !== LEGACY_MAC_ID && key === env.HMAC_SECRET)) {
    return { ok: false as const, reason: "Unknown Mac key" };
  }

  const auth = await verifySignedRequest(request, rawBody, key, nowSec, claimedId);
  if (!auth.ok) return auth;
  return { ok: true as const, mac_id: macId, account_id: row.account_id };
}
