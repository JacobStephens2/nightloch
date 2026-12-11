import type { D1Migration } from "@cloudflare/vitest-pool-workers";

declare global {
  namespace Cloudflare {
    interface Env {
      DB: D1Database;
      HMAC_SECRET: string;
      RESEND_API_KEY: string;
      MONITORED_USER_EMAIL: string;
      FROM_EMAIL: string;
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
