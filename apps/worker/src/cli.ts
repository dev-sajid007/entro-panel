/**
 * Developer CLI for M03, until admin login and the HTTP API arrive in M04.
 *
 *   pnpm instance:create --name demo [--profile small] [--runtime 2026.10.34] [--idempotency-key KEY]
 *   pnpm instance:status [--instance ID]
 *
 * `create` only records the request (instance, operation, outbox event); the worker provisions it.
 * Re-run with the same --idempotency-key to safely retry: the original result is returned.
 */
import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import { parseArgs } from "node:util";
import { connectDatabase } from "../../../packages/database/src/client.js";
import { openclaw_2026_10_34 } from "../../../packages/openclaw-sdk/src/catalog.js";
import { requestCreateInstance } from "../../../packages/provisioning/src/create.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required.");
  process.exit(1);
}

const [command, ...rest] = process.argv.slice(2);
const { pool } = connectDatabase(databaseUrl);

async function create() {
  const { values } = parseArgs({
    args: rest,
    options: {
      name: { type: "string" },
      profile: { type: "string", default: "small" },
      runtime: { type: "string", default: openclaw_2026_10_34.version },
      "idempotency-key": { type: "string" },
    },
    strict: true,
  });
  if (!values.name) throw new Error("--name is required.");
  const key = values["idempotency-key"] ?? `cli-${randomUUID()}`;
  const result = await requestCreateInstance(pool, {
    name: values.name,
    profile: values.profile,
    runtimeVersion: values.runtime,
    idempotencyKey: key,
    actorId: `cli:${userInfo().username}`,
  });
  console.log(JSON.stringify({ ...result, idempotencyKey: key }, null, 2));
  if (!values["idempotency-key"]) console.error(`To retry safely, re-run with --idempotency-key ${key}`);
}

async function status() {
  const { values } = parseArgs({ args: rest, options: { instance: { type: "string" } }, strict: true });
  const { rows } = await pool.query(
    `select i.id, i.name, i.namespace, i.desired_state, i.observed_state, i.observed_generation, i.generation,
            i.initialized_at is not null as initialized,
            o.type as op, o.status as op_status, o.stage, o.attempt_count, o.error_code, o.error_summary
       from instances i
       left join lateral (
         select * from operations o where o.instance_id = i.id order by o.created_at desc limit 1
       ) o on true
      where i.deleted_at is null and ($1::uuid is null or i.id = $1::uuid)
      order by i.created_at`,
    [values.instance ?? null],
  );
  console.table(
    rows.map((row) => ({
      name: row.name,
      id: row.id,
      desired: row.desired_state,
      observed: row.observed_state,
      generation: `${row.observed_generation}/${row.generation}`,
      initialized: row.initialized,
      operation: row.op ? `${row.op} ${row.op_status}` : "",
      stage: row.stage ?? "",
      attempts: row.attempt_count ?? 0,
      error: row.error_code ? `${row.error_code}: ${row.error_summary}` : "",
    })),
  );
}

try {
  if (command === "create") await create();
  else if (command === "status") await status();
  else {
    console.error("usage: cli.ts create --name NAME [--profile small] [--idempotency-key KEY] | status [--instance ID]");
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  process.exitCode = 1;
} finally {
  await pool.end();
}
