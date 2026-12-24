#!/usr/bin/env bash
# Exercise the actual previous Worker against the new schema before switching Workers.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
previous_worker=${1:-3d6c0436314c132b8a7e14fc5288187585320a37}
# Legacy requests can still use the bridge after the new Worker answers health checks.
if [[ $(<"$repo/.github/workflows/deploy.yml") == *account-cutover.sql* ]]; then
  echo 'Deploy must leave the compatibility tables for the previous Worker to drain.' >&2
  exit 1
fi
fixture=$(mktemp -d "${TMPDIR:-/tmp}/nightloch-cutover-test.XXXXXX")
trap 'rm -rf "$fixture"' EXIT

mkdir -p "$fixture/server/test" "$fixture/old"
git -C "$repo" archive "$previous_worker" server/src | tar -x -C "$fixture/old"
mv "$fixture/old/server/src" "$fixture/server/previous"
cp -R "$repo/server/src" "$repo/server/migrations" "$fixture/server/"
cp "$repo/server/"{package.json,vitest.config.ts,wrangler.toml,account-cutover.sql} "$fixture/server/"
cp -R "$repo/contracts" "$fixture/"
ln -s "$repo/server/node_modules" "$fixture/server/node_modules"

cat > "$fixture/server/test/spec-rollout.test.ts" <<'EOF'
import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, expect, it } from "vitest";
import heartbeat from "../../contracts/heartbeat.json";
import notice from "../../contracts/notice-sleep.json";
import cleanup from "../account-cutover.sql?raw";
import { createWorker as createPreviousWorker } from "../previous/worker";
import { signPayload } from "../src/hmac";
import { EmailMessage } from "../src/types";
import { createWorker } from "../src/worker";

const origin = "https://app.nightloch.com";
const partner = "partner@example.com";
const sent: EmailMessage[] = [];
let now = 1797418800;
const overrides = {
  clock: { now: () => new Date(now * 1000) },
  mailSender: { async send(message: EmailMessage) { sent.push(message); } },
  onionooFetcher: async () => '{"relays":[]}',
};
const previous = createPreviousWorker(overrides);
const current = createWorker(overrides);
const minute = { cron: "* * * * *" } as ScheduledController;
let cookie: string;

async function signedPost(worker: typeof previous | typeof current, path: string, payload: object) {
  const body = JSON.stringify(payload);
  return worker.fetch(new Request(origin + path, {
    method: "POST", body,
    headers: {
      "X-Nightloch-Timestamp": String(now),
      "X-Nightloch-Signature": await signPayload(env.HMAC_SECRET, now, body),
    },
  }), env);
}

beforeAll(async () => {
  // Set up an existing deployment and obtain a real Dashboard session before migration.
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(0, 12));
  await env.DB.prepare("INSERT INTO partners (name, email) VALUES ('Existing Partner', ?)").bind(partner).run();
  await previous.fetch(new Request(origin + "/login", { method: "POST", body: new URLSearchParams({ email: partner }) }), env);
  const token = sent.pop()!.text.match(/\/auth\?token=([a-f0-9]{64})/)![1];
  const response = await previous.fetch(new Request(origin + "/auth", {
    method: "POST", body: new URLSearchParams({ token }),
  }), env);
  expect(response.status).toBe(303);
  cookie = response.headers.get("Set-Cookie")!.split(";")[0];
  expect((await signedPost(previous, "/v1/heartbeat", heartbeat)).status).toBe(200);
  await previous.scheduled(minute, env);
  sent.length = 0;
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

it("continues accepting legacy sleep notices after migrations and before Worker deployment", async () => {
  now += 60;
  expect((await signedPost(previous, "/v1/heartbeat", heartbeat)).status).toBe(200);
  expect((await signedPost(previous, "/v1/notice", { ...notice, macName: heartbeat.macName })).status).toBe(200);
});

it("continues scheduled Gap checks after migrations and before Worker deployment", async () => {
  await expect(previous.scheduled(minute, env)).resolves.toBeUndefined();
  expect(sent).toEqual([]);
});

it("lets an in-flight legacy hourly run finish after the Account-aware Worker starts serving", async () => {
  const previousTime = now;
  let beginFetch!: () => void;
  let finishFetch!: () => void;
  const fetching = new Promise<void>((resolve) => { beginFetch = resolve; });
  const release = new Promise<void>((resolve) => { finishFetch = resolve; });
  now = Date.parse("2026-12-15T15:00:00Z") / 1000;
  const drainingWorker = createPreviousWorker({
    ...overrides,
    onionooFetcher: async () => {
      beginFetch();
      await release;
      return '{"relays":[]}';
    },
  });
  const cron = drainingWorker.scheduled(minute, env);
  try {
    expect(await Promise.race([fetching.then(() => "fetching"), cron.then(() => "finished")])).toBe("fetching");
    expect((await current.fetch(new Request(origin + "/operator/login"), env)).status).toBe(200);
    now += 61;
  } finally {
    finishFetch();
  }
  await expect(cron).resolves.toBeUndefined();
  now = previousTime;
});

it("preserves a sleep notice and the existing session after the switch and cleanup", async () => {
  const statements = cleanup.replace(/^--.*$/gm, "").split(";").map((sql) => sql.trim()).filter(Boolean);
  await env.DB.batch(statements.map((sql) => env.DB.prepare(sql)));
  now += 20 * 60;
  await current.scheduled(minute, { ...env, WATCHED_APP_PACKAGES: "example.watched" });
  const dashboard = await current.fetch(new Request(origin + "/dashboard", { headers: { Cookie: cookie } }), env);
  expect(dashboard.status).toBe(200);
  const page = await dashboard.text();
  expect(page).toContain("Asleep since");
  expect(page).not.toContain("No Heartbeats from");
  expect((await signedPost(current, "/v1/heartbeat", heartbeat)).status).toBe(200);
  expect(sent).toEqual([expect.objectContaining({
    to: [partner],
    subject: "Accountability check-in needed (server config)",
    text: [
      "Nightloch server configuration changed:\n",
      "Phone Heartbeat Gap threshold added: 30 minutes.",
      "Watched App packages changed:",
      "  old: (none)",
      "  new: example.watched",
      "EverAccountable stopping on a Mac is no longer always emailed. If it's running again by the Mac's next check-in, " +
      "about a minute later, the stop is only shown on the Dashboard and counted in the weekly Report. " +
      "It's emailed if EverAccountable is still off at that check-in, if there's no check-in within 2 minutes, " +
      "or if it had already stopped in the past 24 hours.",
    ].join("\n"),
  })]);
});
EOF

cd "$fixture/server"
npm test -- test/spec-rollout.test.ts
