/**
 * Starts the API for Playwright against its own database, so end-to-end tests never touch
 * development data and can exercise first-admin setup from an empty database.
 *
 * The database named E2E_DATABASE (default `entropanel_e2e`) is dropped and re-created from the
 * migrations on every start. It lives on the server in DATABASE_URL. Rate-limit keys under the
 * e2e prefix are cleared too.
 */
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Redis } from "ioredis";
import pg from "pg";
import { connectDatabase } from "../../packages/database/src/client.js";

const baseUrl = process.env.DATABASE_URL;
if (!baseUrl) throw new Error("DATABASE_URL is required.");
const name = process.env.E2E_DATABASE ?? "entropanel_e2e";
if (!/^entropanel_e2e[a-z0-9_]*$/.test(name)) throw new Error("E2E_DATABASE must start with entropanel_e2e.");

const admin = new pg.Pool({ connectionString: baseUrl, max: 1 });
await admin.query(`drop database if exists ${name} with (force)`);
await admin.query(`create database ${name}`);
await admin.end();

const url = new URL(baseUrl);
url.pathname = `/${name}`;
const { db, pool } = connectDatabase(url.toString());
await migrate(db, { migrationsFolder: fileURLToPath(new URL("../../packages/database/migrations/", import.meta.url)) });
await pool.end();

// Rate-limit counters from earlier runs would block the setup and sign-in tests.
const prefix = process.env.ENTRO_RATE_LIMIT_PREFIX;
if (!prefix?.startsWith("entropanel-e2e:")) throw new Error("ENTRO_RATE_LIMIT_PREFIX must start with entropanel-e2e: for e2e runs.");
const redis = new Redis(process.env.REDIS_URL ?? "redis://127.0.0.1:6379");
const stale = await redis.keys(`${prefix}*`);
if (stale.length) await redis.del(...stale);
redis.disconnect();

process.env.DATABASE_URL = url.toString();
// Deterministic cluster state for the tests: no Kubernetes connection.
delete process.env.ENTRO_KUBECONFIG;
await import("../../apps/api/src/index.js");
