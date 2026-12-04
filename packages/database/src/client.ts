import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.js";

export function connectDatabase(url: string) {
  const pool = new pg.Pool({ connectionString: url, connectionTimeoutMillis: 5000 });
  return { pool, db: drizzle(pool, { schema }) };
}
