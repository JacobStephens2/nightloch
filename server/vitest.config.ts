import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrationsPath = path.join(import.meta.dirname, "migrations");
  const migrations = await readD1Migrations(migrationsPath);

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.toml" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            HMAC_SECRET: "nightloch-test-secret-key",
            RESEND_API_KEY: "re_test_fake",
            MONITORED_USER_EMAIL: "monitored@example.com",
            FROM_EMAIL: "alerts@nightloch.com",
          },
        },
      }),
    ],
  };
});
