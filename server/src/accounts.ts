import { Env } from "./types";

/** Accounts (ADR 0006): each Monitored User's space on the hosted service. */

/** An address as stored and compared: trimmed and lower-cased. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** The single-user server's Account (ADR 0006). */
export const FIRST_ACCOUNT_ID = 1;

/**
 * The Monitored User's address, from their Account. Account #1 starts empty and is filled
 * from the single-user server's MONITORED_USER_EMAIL secret on first use, so the real
 * address stays out of the repo and the secret can be removed afterwards.
 */
export async function monitoredUserEmail(env: Env, accountId = FIRST_ACCOUNT_ID): Promise<string> {
  const row = await env.DB.prepare("SELECT monitored_user_email FROM accounts WHERE id = ?")
    .bind(accountId)
    .first<{ monitored_user_email: string }>();
  const stored = normalizeEmail(row?.monitored_user_email ?? "");
  if (stored || accountId !== FIRST_ACCOUNT_ID) return stored;
  const fromSecret = normalizeEmail(env.MONITORED_USER_EMAIL || "");
  if (fromSecret && row) {
    await env.DB.prepare("UPDATE accounts SET monitored_user_email = ? WHERE id = ? AND monitored_user_email = ''")
      .bind(fromSecret, FIRST_ACCOUNT_ID)
      .run();
  }
  return fromSecret;
}

/** Who runs the service and receives Access Requests: the Operator, or until one is set, Account #1's Monitored User. */
export async function operatorEmail(env: Env): Promise<string> {
  return normalizeEmail(env.OPERATOR_EMAIL || "") || (await monitoredUserEmail(env));
}

