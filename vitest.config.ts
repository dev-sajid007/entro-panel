import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Loads .env (DATABASE_URL, REDIS_URL) so database-backed suites run locally; CI sets them directly.
    setupFiles: ["./tests/setup-env.ts"],
  },
});
