/**
 * Server-side admin commands. Run on the machine that hosts EntroPanel:
 *
 *   pnpm admin:setup-code     Issue a one-time code for creating the first admin account.
 *
 * The code is shown once and only its hash is stored. It expires after 30 minutes, and issuing a
 * new one replaces any unused code. Once an admin exists, no further codes are issued.
 */
import { userInfo } from "node:os";
import { createAuthStore, SetupAlreadyCompleteError } from "../../../packages/auth/src/store.js";
import { connectDatabase } from "../../../packages/database/src/client.js";

const SETUP_CODE_TTL_MS = 30 * 60_000;

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required.");
  process.exit(1);
}

const [command] = process.argv.slice(2);
const { pool } = connectDatabase(databaseUrl);
const auth = createAuthStore(pool);

try {
  if (command === "setup-code") {
    const { code, expiresAt } = await auth.issueSetupCode(SETUP_CODE_TTL_MS);
    await auth.audit({ actor: `cli:${userInfo().username}`, action: "admin.setup_code_issued", outcome: "SUCCESS" });
    console.log(`Setup code: ${code}`);
    console.log(`Expires: ${expiresAt.toISOString()}`);
    console.log("Open the dashboard and choose “Create admin account”. The code works once.");
  } else {
    console.error("usage: cli.ts setup-code");
    process.exitCode = 2;
  }
} catch (error) {
  if (error instanceof SetupAlreadyCompleteError) console.error(error.message);
  else console.error(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  process.exitCode = 1;
} finally {
  await pool.end();
}
