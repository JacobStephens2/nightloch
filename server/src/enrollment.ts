import { randomToken, sha256Hex, TOKEN_PATTERN } from "./crypto";
import { MailSenderForAccount } from "./email";
import { DEVICE_KIND_LABEL } from "./macs";
import { Clock, Env } from "./types";

const CODE_TTL_SECONDS = 24 * 60 * 60;
const CLAIM_LEASE_SECONDS = 60 * 60;
const MAX_MAC_NAME_LENGTH = 128;
const MAX_NOTIFICATION_ROUNDS = 3;
// The name is placed inside the partner notice. Control characters would start a new
// line or cut the sentence off, so a Mac could be added behind a contradictory message.
const MAC_NAME_CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;

export async function createEnrollmentCode(db: D1Database, accountId: number, nowSec: number): Promise<string | null> {
  const code = randomToken();
  const result = await db.prepare(
    `INSERT INTO enrollment_codes (code_hash, account_id, expires_at)
     SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM partners WHERE account_id = ? AND active = 1)`
  ).bind(await sha256Hex(code), accountId, nowSec + CODE_TTL_SECONDS, accountId).run();
  return result.meta.changes === 1 ? code : null;
}

export async function pruneEnrollmentCodes(db: D1Database, nowSec: number): Promise<void> {
  // Give an exchange that started before expiry time to finish. Discard abandoned claims eventually.
  await db.prepare("DELETE FROM enrollment_codes WHERE expires_at <= ? AND (claimed_at IS NULL OR claimed_at <= ?)")
    .bind(nowSec, nowSec - CLAIM_LEASE_SECONDS).run();
}

function enrollmentResponse(body: { error: string } | { macId: string; signingKey: string }, status: number): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function handleEnrollment(
  request: Request, env: Env, clock: Clock, mailSenderFor: MailSenderForAccount
): Promise<Response> {
  const invalid = () => enrollmentResponse({ error: "Enrollment Code unavailable. Check the code and make sure your Account has an active Partner." }, 400);
  let payload: { code?: unknown; macName?: unknown; kind?: unknown } | null;
  try {
    payload = await request.json();
  } catch {
    return enrollmentResponse({ error: "Invalid JSON" }, 400);
  }
  const code = typeof payload?.code === "string" ? payload.code.trim() : "";
  const macName = typeof payload?.macName === "string" ? payload.macName.trim() : "";
  if (!TOKEN_PATTERN.test(code)) return invalid();
  const kind = payload?.kind === undefined ? "mac" : payload.kind;
  if (kind !== "mac" && kind !== "phone") {
    return enrollmentResponse({ error: "Choose Mac or Phone for the Device kind." }, 400);
  }
  const device = DEVICE_KIND_LABEL[kind];
  if (!macName || macName.length > MAX_MAC_NAME_LENGTH || MAC_NAME_CONTROL.test(macName)) {
    return enrollmentResponse({ error: `Give the ${device} a name (up to ${MAX_MAC_NAME_LENGTH} characters).` }, 400);
  }

  const nowSec = () => Math.floor(clock.now().getTime() / 1000);
  const codeHash = await sha256Hex(code);
  const macId = crypto.randomUUID();
  const startedAt = nowSec();
  const { DB: db } = env;
  // Keep live exchanges exclusive while allowing an unexpired code to recover from an abandoned exchange.
  const claim = await db.prepare(
    `UPDATE enrollment_codes SET claim_id = ?, claimed_at = ?
     WHERE code_hash = ? AND expires_at > ? AND (claimed_at IS NULL OR claimed_at <= ?)
       AND EXISTS (SELECT 1 FROM partners WHERE account_id = enrollment_codes.account_id AND active = 1)
     RETURNING account_id`
  ).bind(macId, startedAt, codeHash, startedAt, startedAt - CLAIM_LEASE_SECONDS).first<{ account_id: number }>();
  if (!claim) return invalid();

  try {
    const sender = mailSenderFor(claim.account_id);
    const notified = new Set<string>();
    const signingKey = randomToken();
    for (let round = 0; round < MAX_NOTIFICATION_ROUNDS; round++) {
      const notice = await sender.notifyPartners(
        `Nightloch: ${device} enrollment`,
        `A request was made to add a ${device} named ${macName} to this Nightloch Account. The ${device} will appear on the Dashboard once enrollment finishes.`,
        { alreadyNotified: notified, idempotencyScope: `enrollment/${codeHash}` }
      );
      if (notice && !notice.cc.length) return invalid();
      for (const email of notice?.to ?? []) notified.add(email);
      if (!notified.size) return invalid();

      // Commit only once every currently active Partner has been told. If an Invitation was just
      // accepted, tell the new Partner in the next round before creating the Mac.
      const [created] = await db.batch([
        db.prepare(
          `INSERT INTO macs (id, account_id, signing_key, name, added_at, kind)
           SELECT ?, account_id, ?, ?, ?, ? FROM enrollment_codes
           WHERE code_hash = ? AND claim_id = ?
             AND EXISTS (SELECT 1 FROM partners WHERE account_id = enrollment_codes.account_id AND active = 1)
             AND NOT EXISTS (
               SELECT 1 FROM partners WHERE account_id = enrollment_codes.account_id AND active = 1
                 AND email NOT IN (SELECT value FROM json_each(?))
             )`
        ).bind(macId, signingKey, macName, nowSec(), kind, codeHash, macId, JSON.stringify([...notified])),
        db.prepare(
          "DELETE FROM enrollment_codes WHERE code_hash = ? AND claim_id = ? AND EXISTS (SELECT 1 FROM macs WHERE id = ?)"
        ).bind(codeHash, macId, macId),
      ]);
      if (created.meta.changes === 1) return enrollmentResponse({ macId, signingKey }, 201);
      if (!notice || !await db.prepare("SELECT 1 FROM enrollment_codes WHERE code_hash = ? AND claim_id = ?")
        .bind(codeHash, macId).first()) return invalid();
    }
    return enrollmentResponse({ error: "The active Partners changed during enrollment. Please try again." }, 409);
  } catch (err) {
    console.error(`could not enroll a ${device}`, err);
    return enrollmentResponse({ error: `The ${device} could not be added. Please try again later.` }, 503);
  } finally {
    // Release the claim after a handled failure, so the installer can try again with the same code.
    await db.prepare("UPDATE enrollment_codes SET claim_id = NULL, claimed_at = NULL WHERE code_hash = ? AND claim_id = ?")
      .bind(codeHash, macId).run().catch((err) => console.error("could not release Enrollment Code claim", err));
  }
}
