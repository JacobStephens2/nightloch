import { monitoredUserEmail } from "./accounts";
import { randomToken, sha256Hex, TOKEN_PATTERN } from "./crypto";
import { DEFAULT_FROM_EMAIL, EMAIL_DELIVERY_LEASE_SECONDS, getActivePartnerEmails, MailSenderForAccount } from "./email";
import { Clock, Env } from "./types";

const CODE_TTL_SECONDS = 24 * 60 * 60;
const MAX_MAC_NAME_LENGTH = 128;

export async function createEnrollmentCode(db: D1Database, accountId: number, nowSec: number): Promise<string | null> {
  const code = randomToken();
  const result = await db.prepare(
    `INSERT INTO enrollment_codes (code_hash, account_id, expires_at)
     SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM partners WHERE account_id = ? AND active = 1)`
  ).bind(await sha256Hex(code), accountId, nowSec + CODE_TTL_SECONDS, accountId).run();
  return result.meta.changes === 1 ? code : null;
}

export async function pruneEnrollmentCodes(db: D1Database, nowSec: number): Promise<void> {
  await db.prepare("DELETE FROM enrollment_codes WHERE expires_at <= ?").bind(nowSec).run();
}

function enrollmentResponse(body: { error: string } | { macId: string; signingKey: string }, status: number): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function handleEnrollment(
  request: Request, env: Env, clock: Clock, mailSenderFor: MailSenderForAccount
): Promise<Response> {
  const invalid = () => enrollmentResponse({ error: "Enrollment Code unavailable. Check the code and make sure your Account has an active Partner." }, 400);
  let payload: { code?: unknown; macName?: unknown } | null;
  try {
    payload = await request.json();
  } catch {
    return enrollmentResponse({ error: "Invalid JSON" }, 400);
  }
  const code = typeof payload?.code === "string" ? payload.code.trim() : "";
  const macName = typeof payload?.macName === "string" ? payload.macName.trim() : "";
  if (!TOKEN_PATTERN.test(code)) return invalid();
  if (!macName || macName.length > MAX_MAC_NAME_LENGTH) {
    return enrollmentResponse({ error: `Give the Mac a name (up to ${MAX_MAC_NAME_LENGTH} characters).` }, 400);
  }

  const nowSec = () => Math.floor(clock.now().getTime() / 1000);
  const codeHash = await sha256Hex(code);
  const macId = crypto.randomUUID();
  const startedAt = nowSec();
  const { DB: db } = env;
  // Lease the code while email is in flight so concurrent requests cannot both send the notice.
  const claim = await db.prepare(
    `UPDATE enrollment_codes SET claim_id = ?, claim_expires_at = ?
     WHERE code_hash = ? AND expires_at > ? AND (claim_expires_at IS NULL OR claim_expires_at <= ?)
       AND EXISTS (SELECT 1 FROM partners WHERE account_id = enrollment_codes.account_id AND active = 1)
     RETURNING account_id`
  ).bind(macId, startedAt + EMAIL_DELIVERY_LEASE_SECONDS, codeHash, startedAt, startedAt).first<{ account_id: number }>();
  if (!claim) return invalid();

  try {
    const accountId = claim.account_id;
    const to = await getActivePartnerEmails(db, accountId);
    const monitored = await monitoredUserEmail(env, accountId);
    if (!to.length || !monitored) return invalid();

    await mailSenderFor(accountId).send({
      from: env.FROM_EMAIL || DEFAULT_FROM_EMAIL,
      to,
      cc: [monitored],
      subject: "Nightloch: Mac added to the Account",
      text: `${monitored} added ${macName} to their Nightloch Account. You can see the Mac on the Dashboard.`,
    });

    const signingKey = randomToken();
    const addedAt = nowSec();
    // Create the Mac and consume the code together, only after the provider accepts the email.
    const [created] = await db.batch([
      db.prepare(
        `INSERT INTO macs (id, account_id, signing_key, name, added_at)
         SELECT ?, account_id, ?, ?, ? FROM enrollment_codes
         WHERE code_hash = ? AND claim_id = ? AND expires_at > ?
           AND EXISTS (SELECT 1 FROM partners WHERE account_id = enrollment_codes.account_id AND active = 1)`
      ).bind(macId, signingKey, macName, addedAt, codeHash, macId, addedAt),
      db.prepare(
        "DELETE FROM enrollment_codes WHERE code_hash = ? AND claim_id = ? AND EXISTS (SELECT 1 FROM macs WHERE id = ?)"
      ).bind(codeHash, macId, macId),
    ]);
    if (created.meta.changes !== 1) return invalid();
    return enrollmentResponse({ macId, signingKey }, 201);
  } catch (err) {
    console.error("could not enroll a Mac", err);
    return enrollmentResponse({ error: "The Mac could not be added. Please try again later." }, 503);
  } finally {
    // If enrollment did not finish, the same code can be retried. A stale request cannot release someone else's claim.
    await db.prepare("UPDATE enrollment_codes SET claim_id = NULL, claim_expires_at = NULL WHERE code_hash = ? AND claim_id = ?")
      .bind(codeHash, macId).run().catch((err) => console.error("could not release Enrollment Code claim", err));
  }
}
