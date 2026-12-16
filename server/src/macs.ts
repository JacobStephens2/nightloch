import { verifySignedRequest } from "./hmac";
import { Env } from "./types";

const LEGACY_MAC_ID = "legacy";
const MAC_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

export interface Mac {
  mac_id: string;
  account_id: number;
  mac_name: string;
}

interface MacSupportDetails {
  account_id: number;
  mac_name: string;
  last_heartbeat_at: number | null;
  agent_version: string | null;
}

export async function macSupportDetails(db: D1Database, accountId?: number): Promise<MacSupportDetails[]> {
  const where = accountId === undefined ? "" : "WHERE account_id = ?";
  const query = db.prepare(
    `SELECT account_id, COALESCE(last_heartbeat_mac_name, id) AS mac_name, last_heartbeat_at, agent_version
     FROM macs ${where} ORDER BY account_id, mac_name, id`
  );
  return (await (accountId === undefined ? query : query.bind(accountId)).all<MacSupportDetails>()).results;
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
