import { Env } from "./types";

/** Accounts (ADR 0012): each Monitored User's space on the hosted service. */

/** An address as stored and compared: trimmed and lower-cased. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** The mailbox an address delivers to: no "+tag", and no dots for Gmail. */
export function mailbox(email: string): string {
  const [local, domain] = normalizeEmail(email).split("@");
  const base = (local ?? "").split("+")[0];
  const gmail = domain === "gmail.com" || domain === "googlemail.com";
  return `${gmail ? base.replace(/\./g, "") : base}@${gmail ? "gmail.com" : domain}`;
}

/** The original Account, which owns the legacy Mac. */
export const FIRST_ACCOUNT_ID = 1;

/** Preserve existing Account #1 URLs. Other Accounts have independent Dashboards. */
export function accountPath(accountId: number, path: string): string {
  return accountId === FIRST_ACCOUNT_ID ? path : `/accounts/${accountId}${path}`;
}

/**
 * The Monitored User's address, from their Account. Account #1 starts empty and is filled
 * from the single-user server's MONITORED_USER_EMAIL secret on first use, so the real
 * address stays out of the repo and the secret can be removed afterwards.
 */
export async function monitoredUserEmail(env: Env, accountId: number): Promise<string> {
  const lookup = env.DB.prepare("SELECT monitored_user_email FROM accounts WHERE id = ?").bind(accountId);
  const row = await lookup.first<{ monitored_user_email: string }>();
  const stored = normalizeEmail(row?.monitored_user_email ?? "");
  if (stored || !row || accountId !== FIRST_ACCOUNT_ID) return stored;
  const fromSecret = normalizeEmail(env.MONITORED_USER_EMAIL || "");
  if (!fromSecret) return "";
  const seeded = await env.DB.prepare(
    "UPDATE accounts SET monitored_user_email = ? WHERE id = ? AND monitored_user_email = '' RETURNING monitored_user_email"
  ).bind(fromSecret, accountId).first<{ monitored_user_email: string }>();
  return seeded ? fromSecret : normalizeEmail(
    (await lookup.first<{ monitored_user_email: string }>())?.monitored_user_email ?? ""
  );
}

/** Who runs the service and receives Access Requests: the Operator, or until one is set, Account #1's Monitored User. */
export async function operatorEmail(env: Env): Promise<string> {
  const current = normalizeEmail(env.OPERATOR_EMAIL || "") || (await monitoredUserEmail(env, FIRST_ACCOUNT_ID));
  if (current) return current;
  // Account #1 may have left while its address was serving as the Operator's identity.
  const retained = await env.DB.prepare("SELECT email FROM operator_fallback WHERE id = 1").first<string>("email");
  return normalizeEmail(retained ?? "");
}

