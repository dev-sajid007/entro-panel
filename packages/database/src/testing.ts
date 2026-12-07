import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { connectDatabase } from "./client.js";

/**
 * Creates a throwaway, fully migrated database next to the one in `baseUrl` (which needs the
 * CREATEDB privilege), so tests never touch development data. Call `drop()` when finished.
 */
export async function createTestDatabase(baseUrl: string) {
  const name = `entropanel_test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Pool({ connectionString: baseUrl, max: 1 });
  await admin.query(`create database ${name}`);
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;
  const { db, pool } = connectDatabase(url.toString());
  await migrate(db, { migrationsFolder: fileURLToPath(new URL("../migrations/", import.meta.url)) });
  return {
    pool,
    /** Connection string of the throwaway database, for child processes such as a worker. */
    url: url.toString(),
    async drop() {
      await pool.end();
      await admin.query(`drop database if exists ${name} with (force)`);
      await admin.end();
    },
  };
}
