import { randomUUID } from "node:crypto";
import type pg from "pg";
import { findRuntime } from "../../openclaw-sdk/src/catalog.js";
import type { ManagedModelConfig, ModelProvider, RuntimeContract } from "../../openclaw-sdk/src/contracts.js";
import { PROVIDER_SECRET } from "../../kubernetes/src/templates/instance.js";
import { credentialFingerprint, CredentialKeyMissingError, encryptCredential, isPlausibleApiKey, type CredentialKey } from "./credentials.js";
import type { OperationParams } from "./engine.js";
import {
  InstanceNotFoundError,
  InvalidStateError,
  OperationInProgressError,
  ValidationError,
} from "./errors.js";
import {
  enqueueOperation,
  ensureNoActiveOperation,
  hashOf,
  IDEMPOTENCY_KEY,
  inTransaction,
  isUniqueViolation,
  lockInstance,
  replay,
  type LifecycleResult,
} from "./lifecycle.js";

/** A staged key is usable by the worker for this long, so a failed operation can still be retried. */
export const STAGING_TTL_HOURS = 24;

/** Someone else changed the config since the caller read it. */
export class ConfigConflictError extends Error {
  constructor(readonly currentRevision: number) {
    super("The configuration changed since you loaded it. Reload and try again.");
    this.name = "ConfigConflictError";
  }
}

export interface ConfigureRequest {
  readonly instanceId: string;
  readonly organizationId: string;
  readonly actorId: string;
  readonly idempotencyKey: string;
  /** The revision the caller based the change on; 0 when the instance has no config yet. */
  readonly expectedRevision: number;
  /** "provider/model"; omitted keeps the current default model. */
  readonly primaryModel?: string | undefined;
  /** New or rotated API keys by provider id. Write-only: never stored in plaintext or returned. */
  readonly setCredentials?: Readonly<Record<string, string>> | undefined;
  readonly removeCredentials?: readonly string[] | undefined;
}

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

/** Validates "provider/model" against the runtime's providers; the model id can't start with "-" (it becomes a CLI argument). */
export function parseModelRef(runtime: RuntimeContract, ref: string, enabled: ReadonlySet<string>): { provider: ModelProvider; model: string } {
  const slash = ref.indexOf("/");
  const providerId = slash > 0 ? ref.slice(0, slash) : "";
  const model = ref.slice(slash + 1);
  const provider = runtime.modelProviders.find((p) => p.id === providerId);
  if (!provider) throw new ValidationError(`Use a model reference like "anthropic/claude-sonnet-4-6" with an approved provider.`);
  if (!MODEL_ID.test(model)) throw new ValidationError("The model name has characters that aren't allowed.");
  if (provider.fixedModels && !provider.fixedModels.includes(model)) {
    throw new ValidationError(`${provider.label} supports ${provider.fixedModels.join(" and ")}.`);
  }
  if (!enabled.has(provider.id)) throw new ValidationError(`Add an API key for ${provider.label} before choosing one of its models.`);
  return { provider, model };
}

interface SecretRow {
  logical_key: string;
  rotation_version: number;
  applied_version: number | null;
  removing: boolean;
  updated_at: Date;
}

async function currentConfig(db: pg.Pool | pg.PoolClient, instanceId: string) {
  const { rows } = await db.query<{ revision: number; desired_config_json: ManagedModelConfig; status: string; applied_at: Date | null; created_at: Date }>(
    "select revision, desired_config_json, status, applied_at, created_at from instance_configs where instance_id = $1 order by revision desc limit 1",
    [instanceId],
  );
  return rows[0];
}

/**
 * Records a configuration change: a new config revision, credential metadata, encrypted staged
 * keys, a generation bump and a CONFIGURE operation with its outbox event, in one transaction.
 * Optimistic concurrency: `expectedRevision` must match the latest revision.
 */
export async function requestConfigure(pool: pg.Pool, credentialKey: CredentialKey | undefined, request: ConfigureRequest): Promise<LifecycleResult> {
  if (!IDEMPOTENCY_KEY.test(request.idempotencyKey)) {
    throw new ValidationError("Idempotency key must be 8 to 128 characters of letters, digits, '.', '_', ':' or '-'.");
  }
  if (!Number.isInteger(request.expectedRevision) || request.expectedRevision < 0) throw new ValidationError("expectedRevision must be a whole number.");
  const set = Object.entries(request.setCredentials ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const remove = [...new Set(request.removeCredentials ?? [])].sort();
  for (const [, value] of set) {
    if (!isPlausibleApiKey(value)) throw new ValidationError("API keys must be 8 to 512 characters with no spaces.");
  }
  if (set.length && !credentialKey) throw new CredentialKeyMissingError();
  if (set.some(([provider]) => remove.includes(provider))) throw new ValidationError("A provider key can't be set and removed in one request.");

  // The hash binds the request without holding an unkeyed hash of any credential.
  const hash = hashOf([
    "CONFIGURE",
    request.instanceId,
    request.expectedRevision,
    request.primaryModel ?? null,
    set.map(([provider, value]) => [provider, credentialFingerprint(credentialKey!, value)]),
    remove,
  ]);
  const existing = await replay(pool, request.actorId, "CONFIGURE", request.idempotencyKey, hash);
  if (existing) return existing;

  try {
    return await inTransaction(pool, async (client) => {
      const instance = await lockInstance(client, request.instanceId, request.organizationId);
      if (instance.desired_state === "DELETED") throw new InvalidStateError("A deleted instance can't be configured.");
      if (!instance.initialized) throw new InvalidStateError("This instance was never fully created. Retry its create operation first.");
      const runtime = findRuntime(instance.version);
      if (!runtime) throw new InvalidStateError(`OpenClaw ${instance.version} is no longer in the approved catalog.`);
      await ensureNoActiveOperation(client, instance.id);

      const current = await currentConfig(client, instance.id);
      const currentRevision = current?.revision ?? 0;
      if (request.expectedRevision !== currentRevision) throw new ConfigConflictError(currentRevision);

      const { rows: secrets } = await client.query<SecretRow>(
        "select logical_key, rotation_version, applied_version, removing, updated_at from instance_secrets where instance_id = $1",
        [instance.id],
      );
      const active = new Set(secrets.filter((s) => !s.removing).map((s) => s.logical_key));
      for (const [provider] of set) {
        if (!runtime.modelProviders.some((p) => p.id === provider)) throw new ValidationError(`"${provider}" is not an approved provider.`);
      }
      for (const provider of remove) {
        if (!active.has(provider)) throw new ValidationError(`There is no ${provider} key to remove.`);
      }
      const providers = new Set([...active, ...set.map(([provider]) => provider)]);
      for (const provider of remove) providers.delete(provider);

      const primaryModel = request.primaryModel ?? current?.desired_config_json.primaryModel;
      if (!primaryModel) throw new ValidationError("Choose a default model.");
      const removedPrimary = remove.find((provider) => primaryModel.startsWith(`${provider}/`));
      if (removedPrimary) throw new ValidationError(`Choose a default model from another provider before removing the ${removedPrimary} key.`);
      parseModelRef(runtime, primaryModel, providers);
      if (!set.length && !remove.length && primaryModel === current?.desired_config_json.primaryModel) {
        throw new InvalidStateError("Nothing changed.");
      }

      const config: ManagedModelConfig = { primaryModel, providers: [...providers].sort() };
      const revision = currentRevision + 1;
      const generation = instance.generation + 1;
      await client.query("update instances set generation = $2, updated_at = now() where id = $1", [instance.id, generation]);

      const staged = set.map(([provider, value]) => ({ provider, value, stagingId: randomUUID() }));
      const params: OperationParams & Record<string, unknown> = {
        configRevision: revision,
        credentials: staged.map(({ provider, stagingId }) => ({ provider, stagingId })),
        remove,
      };
      const operationId = await enqueueOperation(client, {
        instanceId: instance.id,
        actorId: request.actorId,
        type: "CONFIGURE",
        generation,
        idempotencyKey: request.idempotencyKey,
        hash,
        params,
      });

      await client.query(
        "update instance_configs set status = 'SUPERSEDED', updated_at = now() where instance_id = $1 and status in ('PENDING', 'FAILED')",
        [instance.id],
      );
      await client.query(
        `insert into instance_configs (instance_id, revision, desired_config_json, status, operation_id, actor_id)
         values ($1, $2, $3, 'PENDING', $4, $5)`,
        [instance.id, revision, JSON.stringify(config), operationId, request.actorId],
      );
      for (const { provider, value, stagingId } of staged) {
        const envVar = runtime.modelProviders.find((p) => p.id === provider)!.envVar;
        await client.query(
          `insert into instance_secrets (instance_id, logical_key, secret_ref, updated_by)
           values ($1, $2, $3, $4)
           on conflict (instance_id, logical_key) do update
             set rotation_version = instance_secrets.rotation_version + 1, removing = false,
                 secret_ref = excluded.secret_ref, updated_by = excluded.updated_by, updated_at = now()`,
          [instance.id, provider, `${PROVIDER_SECRET}#${envVar}`, request.actorId],
        );
        await client.query(
          `insert into credential_staging (id, instance_id, operation_id, logical_key, encrypted_payload, key_version, expires_at)
           values ($1, $2, $3, $4, $5, $6, now() + make_interval(hours => $7))`,
          [
            stagingId,
            instance.id,
            operationId,
            provider,
            encryptCredential(credentialKey!, value, { stagingId, instanceId: instance.id, logicalKey: provider }),
            credentialKey!.version,
            STAGING_TTL_HOURS,
          ],
        );
      }
      if (remove.length) {
        await client.query(
          "update instance_secrets set removing = true, updated_by = $3, updated_at = now() where instance_id = $1 and logical_key = any($2)",
          [instance.id, remove, request.actorId],
        );
      }
      await client.query(
        `insert into instance_revisions (instance_id, generation, desired_state, profile, cpu_request_m, cpu_limit_m,
           ram_request_mib, ram_limit_mib, operation_id, actor_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          instance.id,
          generation,
          instance.desired_state,
          instance.profile,
          instance.cpu_request_m,
          instance.cpu_limit_m,
          instance.ram_request_mib,
          instance.ram_limit_mib,
          operationId,
          request.actorId,
        ],
      );
      // Housekeeping: expired hand-offs are erased even if their operation never ran.
      await client.query(
        "update credential_staging set encrypted_payload = null where encrypted_payload is not null and expires_at < now()",
      );
      return { instanceId: instance.id, operationId, replayed: false };
    });
  } catch (error) {
    if (isUniqueViolation(error, "operations_actor_type_idempotency_key")) {
      const raced = await replay(pool, request.actorId, "CONFIGURE", request.idempotencyKey, hash);
      if (raced) return raced;
    }
    if (isUniqueViolation(error, "operations_one_active_per_instance")) throw new OperationInProgressError();
    throw error;
  }
}

export interface InstanceConfigView {
  readonly revision: number;
  readonly status: "NONE" | "PENDING" | "APPLIED" | "FAILED" | "SUPERSEDED";
  readonly primaryModel: string | null;
  readonly appliedAt: string | null;
  readonly updatedAt: string | null;
  /** Every approved provider with its credential metadata. Never a key, prefix or fingerprint. */
  readonly providers: readonly {
    readonly id: string;
    readonly label: string;
    readonly suggestedModels: readonly string[];
    readonly fixedModels: readonly string[] | null;
    readonly credential: null | {
      readonly version: number;
      readonly applied: boolean;
      readonly removing: boolean;
      readonly updatedAt: string;
    };
  }[];
}

/** The redacted managed config for the dashboard (SPEC: GET /instances/:id/config). */
export async function readInstanceConfig(pool: pg.Pool, organizationId: string, instanceId: string): Promise<InstanceConfigView> {
  const { rows } = await pool.query<{ id: string; version: string }>(
    `select i.id, rv.version from instances i join runtime_versions rv on rv.id = i.runtime_version_id
      where i.id = $1 and i.organization_id = $2 and i.deleted_at is null`,
    [instanceId, organizationId],
  );
  if (!rows[0]) throw new InstanceNotFoundError();
  const runtime = findRuntime(rows[0].version);
  const current = await currentConfig(pool, instanceId);
  const { rows: secrets } = await pool.query<SecretRow>(
    "select logical_key, rotation_version, applied_version, removing, updated_at from instance_secrets where instance_id = $1",
    [instanceId],
  );
  return {
    revision: current?.revision ?? 0,
    status: (current?.status as InstanceConfigView["status"]) ?? "NONE",
    primaryModel: current?.desired_config_json.primaryModel ?? null,
    appliedAt: current?.applied_at?.toISOString() ?? null,
    updatedAt: current?.created_at.toISOString() ?? null,
    providers: (runtime?.modelProviders ?? []).map((provider) => {
      const secret = secrets.find((s) => s.logical_key === provider.id);
      return {
        id: provider.id,
        label: provider.label,
        suggestedModels: provider.suggestedModels,
        fixedModels: provider.fixedModels ?? null,
        credential: secret
          ? {
              version: secret.rotation_version,
              applied: secret.applied_version === secret.rotation_version && !secret.removing,
              removing: secret.removing,
              updatedAt: secret.updated_at.toISOString(),
            }
          : null,
      };
    }),
  };
}
