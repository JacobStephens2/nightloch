import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { createWorker } from "../src/worker";
import { EmailMessage, Env } from "../src/types";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO accounts (id, monitored_user_email, created_at) VALUES (2, 'user-two@example.com', 0)"),
    env.DB.prepare("INSERT INTO partners (account_id, name, email) VALUES (1, 'Partner One', 'one@example.com')"),
    env.DB.prepare("INSERT INTO partners (account_id, name, email) VALUES (2, 'Partner Two', 'two@example.com')"),
  ]);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM config_baseline"),
    env.DB.prepare("DELETE FROM report_state"),
  ]);
});

it.each(["weekly Report", "config-change Alert"])("keeps other Accounts going after a failed %s", async (kind) => {
  let now = new Date("2026-12-13T23:05:00Z");
  const attempted: EmailMessage[] = [];
  const sent: EmailMessage[] = [];
  const worker = createWorker({
    clock: { now: () => now },
    onionooFetcher: async () => '{"relays":[]}',
    mailSender: {
      async send(message) {
        attempted.push(message);
        if (message.to.includes("one@example.com")) throw new Error("Recipient One rejected");
        sent.push(message);
      },
    },
  });
  const run = (e: Env = env) => worker.scheduled({} as ScheduledController, e);
  await run();
  if (kind === "weekly Report") {
    now = new Date("2026-12-14T01:05:00Z");
    for (let minute = 0; minute < 3; minute++) {
      await run().catch(() => undefined);
      now = new Date(now.valueOf() + 60_000);
    }
  } else {
    await run({ ...env, DASHBOARD_ONLY_SIGNALS: "tor_process" }).catch(() => undefined);
  }
  expect(attempted[0].to).toEqual(["one@example.com"]);
  expect(sent.map((message) => [message.to, message.cc])).toEqual([
    [["two@example.com"], ["user-two@example.com"]],
  ]);
});
