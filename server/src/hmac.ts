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

export function readSignatureHeaders(request: Request, nowSec: number) {
  const tsHeader = request.headers.get("X-Nightloch-Timestamp");
  const signature = request.headers.get("X-Nightloch-Signature")?.trim();

  if (!tsHeader || !signature) {
    return { ok: false as const, reason: "Missing signature headers" };
  }

  if (!/^\d+$/.test(tsHeader.trim())) {
    return { ok: false as const, reason: "Invalid timestamp header" };
  }

  const timestampSec = Number.parseInt(tsHeader.trim(), 10);
  if (Math.abs(nowSec - timestampSec) > HMAC_MAX_SKEW_SECONDS) {
    return { ok: false as const, reason: "Stale or future timestamp" };
  }

  if (!/^[0-9a-f]{64}$/i.test(signature)) {
    return { ok: false as const, reason: "Invalid signature" };
  }

  return { ok: true as const, timestampSec, signature };
}

export async function verifySignedRequest(
  headers: { timestampSec: number; signature: string },
  rawBody: string,
  secret: string,
  macId: string | null
): Promise<boolean> {
  const expected = await signPayload(secret, headers.timestampSec, rawBody, macId);
  return timingSafeEqualHex(headers.signature, expected);
}
