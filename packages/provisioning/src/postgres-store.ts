import type pg from "pg";
import { findRuntime } from "../../openclaw-sdk/src/catalog.js";
import type { ResourceProfile } from "../../kubernetes/src/templates/profiles.js";
import type { ManagedModelConfig } from "../../openclaw-sdk/src/contracts.js";
import { decryptCredential, type CredentialKey } from "./credentials.js";
import type { ClaimedOperation, Configuration, OperationContext, OperationParams, OperationStore, Stage } from "./engine.js";
import { LeaseLostError, ProvisioningError } from "./errors.js";

type Queryable = pg.Pool | pg.PoolClient;

/** Only the current lease holder of a RUNNING operation may write. */
const FENCE = `o.id = $1 and o.lease_owner = $2 and o.status = 'RUNNING' and o.lease_expires_at > now()`;

async function fenced(db: Queryable, operationId: string, sql: string, params: unknown[]): Promise<void> {
  const result = await db.query(sql, params);
  if (result.rowCount === 0) throw new LeaseLostError(operationId);
}

async function inTransaction<T>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const result = await work(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}

/** Configure bookkeeping on success. Each statement is a no-op for other operation types. */
const CONFIGURE_SUCCEEDED = [
  `update instance_configs c set status = 'APPLIED', applied_at = now(), updated_at = now()
     from operations o
    where o.id = $1 and o.type = 'CONFIGURE' and c.instance_id = o.instance_id
      and c.revision = (o.params_json->>'configRevision')::int`,
  `update instance_secrets s set applied_version = s.rotation_version, updated_at = now()
     from operations o
    where o.id = $1 and o.type = 'CONFIGURE' and s.instance_id = o.instance_id and not s.removing
      and s.logical_key in (select c->>'provider' from jsonb_array_elements(coalesce(o.params_json->'credentials', '[]')) c)`,
  `delete from instance_secrets s using operations o
    where o.id = $1 and o.type = 'CONFIGURE' and s.instance_id = o.instance_id and s.removing
      and s.logical_key in (select jsonb_array_elements_text(coalesce(o.params_json->'remove', '[]')))`,
];

/** Erases the staged ciphertexts of an operation (its own and, for retries, the original's). */
const SCRUB_STAGED = `update credential_staging set encrypted_payload = null, consumed_at = coalesce(consumed_at, now())
  where encrypted_payload is not null and id in (
    select (c->>'stagingId')::uuid from operations o, jsonb_array_elements(coalesce(o.params_json->'credentials', '[]')) c
     where o.id = $1)`;

export interface PostgresStoreOptions {
  /** Needed to decrypt staged provider keys for CONFIGURE operations. */
  readonly credentialKey?: CredentialKey | undefined;
}

export function createPostgresStore(pool: pg.Pool, options: PostgresStoreOptions = {}): OperationStore {
  const interval = (ms: number) => `${Math.max(1, Math.round(ms))} milliseconds`;

  return {
    async claim(operationId, owner, leaseMs) {
      const { rows } = await pool.query(
        `update operations o
            set status = 'RUNNING', lease_owner = $2, lease_expires_at = now() + $3::interval,
                attempt_count = attempt_count + 1, started_at = coalesce(started_at, now()), updated_at = now()
          where o.id = $1
            and (o.status = 'QUEUED' or (o.status = 'RUNNING' and (o.lease_expires_at is null or o.lease_expires_at < now())))
        returning id, instance_id, type, stage, target_generation, attempt_count, params_json`,
        [operationId, owner, interval(leaseMs)],
      );
      const row = rows[0];
      if (!row) return undefined;
      return {
        id: row.id,
        instanceId: row.instance_id,
        type: row.type,
        stage: row.stage,
        targetGeneration: row.target_generation,
        attemptCount: row.attempt_count,
        params: (row.params_json ?? {}) as OperationParams,
      } satisfies ClaimedOperation;
    },

    async loadContext(operation) {
      const { rows } = await pool.query(
        `select i.id, i.desired_state, i.generation, i.initialized_at,
                rv.version, rv.image_digest,
                r.profile, r.cpu_request_m, r.cpu_limit_m, r.ram_request_mib, r.ram_limit_mib,
                r.storage_gib, r.auth_storage_mib, r.capture_storage_gib
           from instances i
           join runtime_versions rv on rv.id = i.runtime_version_id
           join instance_resources r on r.instance_id = i.id
          where i.id = $1`,
        [operation.instanceId],
      );
      const row = rows[0];
      if (!row) throw new ProvisioningError("INSTANCE_MISSING", "The instance record no longer exists.", false);
      const runtime = findRuntime(row.version);
      if (!runtime || runtime.image !== row.image_digest) {
        throw new ProvisioningError(
          "RUNTIME_UNAVAILABLE",
          `OpenClaw ${row.version} is not in this worker's catalog with the recorded image digest.`,
          false,
        );
      }
      const profile: ResourceProfile = {
        name: row.profile,
        cpuRequestMillis: row.cpu_request_m,
        cpuLimitMillis: row.cpu_limit_m,
        memoryRequestMiB: row.ram_request_mib,
        memoryLimitMiB: row.ram_limit_mib,
        stateStorageGiB: row.storage_gib,
        authStorageMiB: row.auth_storage_mib,
        updateCaptureStorageGiB: row.capture_storage_gib,
      };
      return {
        instanceId: row.id,
        desiredState: row.desired_state,
        generation: row.generation,
        initializedAt: row.initialized_at,
        runtime,
        profile,
      } satisfies OperationContext;
    },

    async loadConfiguration(operation, context): Promise<Configuration> {
      const params = operation.params;
      const revision = params.configRevision;
      if (!Number.isInteger(revision)) {
        throw new ProvisioningError("INVALID_OPERATION", "The configure operation has no config revision.", false);
      }
      const { rows } = await pool.query<{ desired_config_json: ManagedModelConfig }>(
        "select desired_config_json from instance_configs where instance_id = $1 and revision = $2",
        [operation.instanceId, revision],
      );
      if (!rows[0]) throw new ProvisioningError("CONFIG_MISSING", `Config revision ${revision} no longer exists.`, false);
      const envVarOf = (provider: string) => {
        const match = context.runtime.modelProviders.find((p) => p.id === provider);
        if (!match) throw new ProvisioningError("PROVIDER_UNSUPPORTED", `Provider ${provider} is not supported by this runtime.`, false);
        return match.envVar;
      };
      const set: Record<string, string> = {};
      for (const { provider, stagingId } of params.credentials ?? []) {
        const key = options.credentialKey;
        if (!key) throw new ProvisioningError("CREDENTIAL_KEY_MISSING", "The worker has no ENTRO_CREDENTIAL_KEY to decrypt provider keys.", false);
        const { rows: staged } = await pool.query<{ encrypted_payload: Buffer | null; key_version: string; live: boolean }>(
          `select encrypted_payload, key_version, expires_at > now() as live from credential_staging
            where id = $1 and instance_id = $2 and logical_key = $3`,
          [stagingId, operation.instanceId, provider],
        );
        const row = staged[0];
        if (!row?.encrypted_payload || !row.live) {
          throw new ProvisioningError("CREDENTIAL_EXPIRED", `The ${provider} key is no longer available to the worker. Enter it again.`, false);
        }
        if (row.key_version !== key.version) {
          throw new ProvisioningError("CREDENTIAL_KEY_MISMATCH", "The provider key was encrypted with a different credential key version.", false);
        }
        try {
          set[envVarOf(provider)] = decryptCredential(key, row.encrypted_payload, { stagingId, instanceId: operation.instanceId, logicalKey: provider });
        } catch {
          throw new ProvisioningError("CREDENTIAL_UNREADABLE", "A staged provider key could not be decrypted.", false);
        }
      }
      return { revision: revision!, config: rows[0].desired_config_json, set, remove: (params.remove ?? []).map(envVarOf) };
    },

    async enterStage(operationId, owner, stage: Stage, leaseMs) {
      await fenced(
        pool,
        operationId,
        `update operations o set stage = $3, lease_expires_at = now() + $4::interval, updated_at = now() where ${FENCE}`,
        [operationId, owner, stage, interval(leaseMs)],
      );
    },

    async heartbeat(operationId, owner, leaseMs) {
      await fenced(
        pool,
        operationId,
        `update operations o set lease_expires_at = now() + $3::interval, updated_at = now() where ${FENCE}`,
        [operationId, owner, interval(leaseMs)],
      );
    },

    async setObservedState(operationId, owner, state) {
      await fenced(
        pool,
        operationId,
        `update instances i set observed_state = $3, last_observed_at = now(), updated_at = now()
           from operations o where i.id = o.instance_id and ${FENCE}`,
        [operationId, owner, state],
      );
    },

    async markInitialized(operationId, owner) {
      await fenced(
        pool,
        operationId,
        `update instances i set initialized_at = coalesce(i.initialized_at, now()), updated_at = now()
           from operations o where i.id = o.instance_id and ${FENCE}`,
        [operationId, owner],
      );
    },

    async succeed(operationId, owner, final) {
      await inTransaction(pool, async (client) => {
        await fenced(
          client,
          operationId,
          `update instances i
              set observed_state = $3, observed_generation = o.target_generation,
                  data_retained_at = case when $4 then coalesce(i.data_retained_at, now()) else i.data_retained_at end,
                  deleted_at = case when $5 then now() else i.deleted_at end,
                  last_observed_at = now(), updated_at = now()
             from operations o where i.id = o.instance_id and ${FENCE}`,
          [operationId, owner, final.observedState, final.dataRetained === true, final.purged === true],
        );
        for (const statement of CONFIGURE_SUCCEEDED) await client.query(statement, [operationId]);
        await client.query(SCRUB_STAGED, [operationId]);
        if (final.purged) {
          await client.query(
            `update credential_staging set encrypted_payload = null, consumed_at = coalesce(consumed_at, now())
              where encrypted_payload is not null and instance_id = (select instance_id from operations where id = $1)`,
            [operationId],
          );
        }
        await fenced(
          client,
          operationId,
          `update operations o
              set status = 'SUCCEEDED', stage = 'done', finished_at = now(), lease_owner = null,
                  lease_expires_at = null, error_code = null, error_summary = null, updated_at = now()
            where ${FENCE}`,
          [operationId, owner],
        );
      });
    },

    async releaseForRetry(operationId, owner, error) {
      await fenced(
        pool,
        operationId,
        `update operations o
            set lease_owner = null, lease_expires_at = now() - interval '1 millisecond',
                error_code = $3, error_summary = $4, updated_at = now()
          where ${FENCE}`,
        [operationId, owner, error.code, error.summary],
      );
    },

    async fail(operationId, owner, error) {
      await inTransaction(pool, async (client) => {
        await fenced(
          client,
          operationId,
          `update instances i set observed_state = 'FAILED', last_observed_at = now(), updated_at = now()
             from operations o where i.id = o.instance_id and ${FENCE}`,
          [operationId, owner],
        );
        // Staged keys stay (until they expire) so the operation can be retried.
        await client.query(
          `update instance_configs c set status = 'FAILED', updated_at = now() from operations o
            where o.id = $1 and o.type = 'CONFIGURE' and c.instance_id = o.instance_id
              and c.revision = (o.params_json->>'configRevision')::int and c.status = 'PENDING'`,
          [operationId],
        );
        await fenced(
          client,
          operationId,
          `update operations o
              set status = 'FAILED', finished_at = now(), lease_owner = null, lease_expires_at = null,
                  error_code = $3, error_summary = $4, updated_at = now()
            where ${FENCE}`,
          [operationId, owner, error.code, error.summary],
        );
      });
    },

    async cancel(operationId, owner, reason) {
      await inTransaction(pool, async (client) => {
        await fenced(
          client,
          operationId,
          `update operations o
              set status = 'CANCELLED', finished_at = now(), lease_owner = null, lease_expires_at = null,
                  error_code = 'CANCELLED', error_summary = $3, updated_at = now()
            where ${FENCE}`,
          [operationId, owner, reason],
        );
        await client.query(SCRUB_STAGED, [operationId]);
      });
    },
  };
}

export interface DispatchedEvent {
  readonly operationId: string;
}

/**
 * Publishes unpublished outbox rows. Rows are locked (SKIP LOCKED) so concurrent dispatchers never
 * double-publish, and marked published only after `enqueue` succeeds for all of them; a failure
 * rolls back and the rows are retried on the next pass. Enqueue must be idempotent per operation.
 */
export async function dispatchOutbox(
  pool: pg.Pool,
  enqueue: (event: DispatchedEvent) => Promise<void>,
  limit = 20,
): Promise<number> {
  return inTransaction(pool, async (client) => {
    const { rows } = await client.query(
      `select id, operation_id from outbox_events
        where published_at is null
        order by created_at
        for update skip locked
        limit $1`,
      [limit],
    );
    for (const row of rows) await enqueue({ operationId: row.operation_id });
    if (rows.length) {
      await client.query(
        `update outbox_events set published_at = now(), attempts = attempts + 1 where id = any($1::uuid[])`,
        [rows.map((row) => row.id)],
      );
    }
    return rows.length;
  });
}

export interface RecoverableOperation {
  readonly id: string;
  readonly attemptCount: number;
}

/**
 * Operations whose queue job may have been lost: RUNNING with an expired lease (worker died or a
 * retry job vanished), or QUEUED long after their outbox event was published (Redis lost the job).
 */
export async function findRecoverableOperations(pool: pg.Pool, queuedGraceMs: number): Promise<RecoverableOperation[]> {
  const { rows } = await pool.query(
    `select o.id, o.attempt_count
       from operations o
      where (o.status = 'RUNNING' and (o.lease_expires_at is null or o.lease_expires_at < now()))
         or (o.status = 'QUEUED' and o.updated_at < now() - $1::interval
             and not exists (select 1 from outbox_events e where e.operation_id = o.id and e.published_at is null))
      order by o.created_at
      limit 100`,
    [`${Math.max(1, Math.round(queuedGraceMs))} milliseconds`],
  );
  return rows.map((row) => ({ id: row.id, attemptCount: row.attempt_count }));
}
