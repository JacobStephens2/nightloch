import { FIRST_ACCOUNT_ID, monitoredUserEmail, normalizeEmail } from "./accounts";
import { ACCESS_REQUESTS_PATH, AuthDeps, isOperator, OPERATOR_LOGIN_PATH, OPERATOR_MACS_PATH, sendSignInLink } from "./auth";
import { EMAIL_DELIVERY_LEASE_SECONDS } from "./email";
import { escapeHtml, htmlPage, redirect } from "./html";
import { Env } from "./types";

export const ACCESS_REQUEST_DAYS = 90;

const ACCOUNT_EXISTS = `EXISTS (SELECT 1 FROM accounts WHERE monitored_user_email = access_requests.email COLLATE NOCASE)`;

interface AccessRequest {
  id: number;
  created_at: number;
  name: string;
  email: string;
  note: string;
  approved_account_id: number | null;
  sign_in_sent_at: number | null;
  sign_in_lease_until: number | null;
  account_exists: number;
}

export async function handleOperatorAccessRequests(request: Request, env: Env, deps: AuthDeps): Promise<Response> {
  const authorized = await isOperator(request, env, deps.nowSec);
  const viewing = request.method === "GET";
  if (!authorized && viewing) return redirect(OPERATOR_LOGIN_PATH);

  const origin = new URL(request.url).origin;
  const submittedFrom = request.headers.get("Origin");
  if (!authorized || (submittedFrom !== null && submittedFrom !== origin)) {
    return htmlPage("Access denied", "<h1>Only the Operator can approve Access Requests</h1>", 403);
  }

  // Seed the legacy address before showing or checking whether a requester already has an Account.
  await monitoredUserEmail(env, FIRST_ACCOUNT_ID);
  if (viewing) return listAccessRequests(env, deps.nowSec);

  const form = await request.formData();
  const id = Number(form.get("id"));
  if (!Number.isSafeInteger(id) || id < 1) return listAccessRequests(env, deps.nowSec, "Choose an Access Request to approve.", 400);

  return approveAccessRequest(env, deps, id, origin);
}

function recentSince(nowSec: number): number {
  return nowSec - ACCESS_REQUEST_DAYS * 86_400;
}

export async function pruneAccessRequests(db: D1Database, nowSec: number): Promise<void> {
  await db.prepare("DELETE FROM access_requests WHERE created_at < ?").bind(recentSince(nowSec)).run();
}

async function legacyMonitoredUserEmails(db: D1Database): Promise<Set<string>> {
  // Like Dashboard sign-in, use JS normalization for addresses outside printable ASCII.
  const { results } = await db.prepare(
    "SELECT monitored_user_email FROM accounts WHERE monitored_user_email GLOB '*[^!-~]*'"
  ).all<{ monitored_user_email: string }>();
  return new Set(results.map(({ monitored_user_email }) => normalizeEmail(monitored_user_email)));
}

async function approveAccessRequest(env: Env, deps: AuthDeps, id: number, origin: string): Promise<Response> {
  const { nowSec } = deps;
  const pendingEmail = await env.DB.prepare("SELECT email FROM access_requests WHERE id = ? AND approved_account_id IS NULL")
    .bind(id).first<string>("email");
  if (pendingEmail && !(await legacyMonitoredUserEmails(env.DB)).has(pendingEmail)) {
    // New Accounts use normalized addresses. Guard concurrent creation and record approval in the same transaction.
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO accounts (monitored_user_email, created_at, signup_notice_due_at)
         SELECT email, ?1, ?1 FROM access_requests WHERE id = ? AND created_at >= ? AND emailed = 1
           AND approved_account_id IS NULL AND NOT ${ACCOUNT_EXISTS}`
      ).bind(nowSec, id, recentSince(nowSec)),
      env.DB.prepare(
        "UPDATE access_requests SET approved_account_id = last_insert_rowid() WHERE id = ? AND changes() = 1"
      ).bind(id),
    ]);
  }

  const leaseUntil = nowSec + EMAIL_DELIVERY_LEASE_SECONDS;
  const approved = await env.DB.prepare(
    `UPDATE access_requests SET sign_in_lease_until = ?
     WHERE id = ? AND created_at >= ? AND approved_account_id IS NOT NULL AND sign_in_sent_at IS NULL
       AND (sign_in_lease_until IS NULL OR sign_in_lease_until <= ?)
     RETURNING approved_account_id, email`
  ).bind(leaseUntil, id, recentSince(nowSec), nowSec).first<{ approved_account_id: number; email: string }>();
  if (!approved) return redirect(ACCESS_REQUESTS_PATH);

  try {
    await sendSignInLink(env, deps, origin, approved.approved_account_id, approved.email, "your Nightloch dashboard");
  } catch (err) {
    console.error("could not send an approval sign-in link", err);
    await env.DB.prepare("UPDATE access_requests SET sign_in_lease_until = NULL WHERE id = ? AND sign_in_lease_until = ?")
      .bind(id, leaseUntil).run();
    return listAccessRequests(env, nowSec, "The Account was created. Try sending its sign-in link again.", 503);
  }

  await env.DB.prepare(
    "UPDATE access_requests SET sign_in_sent_at = ?, sign_in_lease_until = NULL WHERE id = ? AND sign_in_lease_until = ?"
  ).bind(nowSec, id, leaseUntil).run();
  return redirect(ACCESS_REQUESTS_PATH);
}

function approvalAction(request: AccessRequest, nowSec: number, hasAccount: boolean): string {
  if (request.sign_in_sent_at !== null) return '<p class="ok">Sign-in link sent</p>';
  if (request.sign_in_lease_until !== null && request.sign_in_lease_until > nowSec) return '<p>Sending sign-in link…</p>';
  if (request.approved_account_id === null && hasAccount) return '<p>Already has an Account</p>';
  return `<form method="post" action="${ACCESS_REQUESTS_PATH}">
<input type="hidden" name="id" value="${request.id}">
<button type="submit">${request.approved_account_id === null ? "Approve" : "Retry sign-in email"}</button>
</form>`;
}

async function listAccessRequests(env: Env, nowSec: number, message = "", status = 200): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT id, created_at, name, email, note, approved_account_id, sign_in_sent_at, sign_in_lease_until,
            ${ACCOUNT_EXISTS} AS account_exists
     FROM access_requests WHERE created_at >= ? AND emailed = 1 ORDER BY created_at DESC, id DESC`
  ).bind(recentSince(nowSec)).all<AccessRequest>();
  const legacyEmails = results.length ? await legacyMonitoredUserEmails(env.DB) : new Set<string>();

  const items = results.map((request) => {
    const { created_at, name, email, note } = request;
    const date = new Date(created_at * 1000).toISOString().slice(0, 10);
    const hasAccount = Boolean(request.account_exists) || legacyEmails.has(email);
    return `<article style="overflow-wrap: anywhere">
<h2>${escapeHtml(name)}</h2>
<p>${escapeHtml(email)} · <time datetime="${date}">${date}</time></p>
${note ? `<p style="white-space: pre-wrap">${escapeHtml(note)}</p>` : ""}
${approvalAction(request, nowSec, hasAccount)}
</article>`;
  }).join("\n");

  return htmlPage("Access Requests", `<h1>Access Requests</h1>
<p><a href="${OPERATOR_MACS_PATH}">Device support</a></p>
<form action="/operator/logout" method="post"><button type="submit">Sign out</button></form>
${message ? `<p class="note" role="alert">${escapeHtml(message)}</p>` : ""}
${items || '<p class="muted">No recent Access Requests.</p>'}`, status, {
    // Send the Origin on same-origin form submissions while keeping it private from other sites.
    "Referrer-Policy": "same-origin",
  });
}
