import { randomBytes } from "node:crypto";
import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end tests run against their own API (port 3101, database `entropanel_e2e`, recreated on
 * every run) and web server (port 5174), so they never touch development data or a running `pnpm dev`.
 */
const API_PORT = "3101";
const WEB_ORIGIN = "http://127.0.0.1:5174";

export default defineConfig({
  testDir: "./tests/e2e",
  workers: 1,
  use: { ...devices["Desktop Chrome"], baseURL: WEB_ORIGIN, trace: "retain-on-failure" },
  webServer: [
    {
      command: "node --env-file-if-exists=.env --import tsx tests/e2e/server.ts",
      url: `http://127.0.0.1:${API_PORT}/api/v1/health`,
      reuseExistingServer: false,
      env: {
        ENTRO_API_PORT: API_PORT,
        ENTRO_ALLOWED_ORIGINS: WEB_ORIGIN,
        ENTRO_RATE_LIMIT_PREFIX: "entropanel-e2e:rl:",
        // Throwaway key per run: e2e credentials are fake and never reach a worker.
        ENTRO_CREDENTIAL_KEY: randomBytes(32).toString("base64"),
      },
    },
    {
      command: "pnpm --filter @entro/web exec vite --port 5174",
      url: WEB_ORIGIN,
      reuseExistingServer: false,
      env: { ENTRO_API_PORT: API_PORT },
    },
  ],
});
