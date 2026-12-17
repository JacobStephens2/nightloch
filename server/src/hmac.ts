import { HMAC_MAX_SKEW_SECONDS } from "./types";

const encoder = new TextEncoder();

export async function signPayload(
  secret: string,
  timestampSec: number,
  rawBody: string,
  macId: string | null = null
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const prefix = macId === null ? `${timestampSec}.` : `mac:${macId}.${timestampSec}.`;
  const message = encoder.encode(prefix + rawBody);
  const sigBuf = await crypto.subtle.sign("HMAC", key, message);
  return Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  const normA = a.trim().toLowerCase();
  const normB = b.trim().toLowerCase();
  if (normA.length !== normB.length || normA.length === 0) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < normA.length; i += 1) {
    diff |= normA.charCodeAt(i) ^ normB.charCodeAt(i);
  }
  return diff === 0;
}

export async function verifySignedRequest(
  request: Request,
  rawBody: string,
  secret: string,
  nowSec: number,
  macId: string | null
): Promise<{ ok: true; timestampSec: number } | { ok: false; reason: string; keyRefused?: true }> {
  const tsHeader = request.headers.get("X-Nightloch-Timestamp");
  const sigHeader = request.headers.get("X-Nightloch-Signature");

  if (!tsHeader || !sigHeader) {
    return { ok: false, reason: "Missing signature headers" };
  }

  if (!/^\d+$/.test(tsHeader.trim())) {
    return { ok: false, reason: "Invalid timestamp header" };
  }

  const timestampSec = Number.parseInt(tsHeader.trim(), 10);
  if (Math.abs(nowSec - timestampSec) > HMAC_MAX_SKEW_SECONDS) {
    return { ok: false, reason: "Stale or future timestamp" };
  }

  const expected = await signPayload(secret, timestampSec, rawBody, macId);
  if (!timingSafeEqualHex(sigHeader, expected)) {
    return { ok: false, reason: "Invalid signature", keyRefused: true };
  }

  return { ok: true, timestampSec };
}
