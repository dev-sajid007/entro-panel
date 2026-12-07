import { createHash } from "node:crypto";
import type pg from "pg";
import { findRuntime } from "../../openclaw-sdk/src/catalog.js";
import { resourceProfiles, validateProfile, type ResourceProfile } from "../../kubernetes/src/templates/profiles.js";
import { OPERATION_EVENT } from "./create.js";
import type { DeleteMode, OperationParams, OperationType } from "./engine.js";
import {
  IdempotencyConflictError,
  InstanceNotFoundError,
  InvalidStateError,
  OperationInProgressError,
  OperationNotFoundError,
  ValidationError,
} from "./errors.js";

export type LifecycleAction =
  | { readonly kind: "start" }
  | { readonly kind: "stop" }
  | { readonly kind: "restart" }
  | { readonly kind: "update"; readonly profile: string }
  | { readonly kind: "delete"; readonly mode: DeleteMode; readonly confirmName: string };

export interface LifecycleRequest {
  readonly instanceId: string;
  readonly organizationId: string;
  readonly actorId: string;
  readonly idempotencyKey: string;
  readonly action: LifecycleAction;
}

export interface LifecycleResult {
  readonly instanceId: string;
  readonly operationId: string;
  readonly replayed: boolean;
}

export const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const OPERATION_TYPE: Record<LifecycleAction["kind"], OperationType> = {
  start: "START",
  stop: "STOP",
  restart: "RESTART",
  update: "UPDATE",
  delete: "DELETE",
};

export interface InstanceRow {
  id: string;
  name: string;
  desired_state: "RUNNING" | "STOPPED" | "DELETED";
  observed_state: string;
  generation: number;
  initialized: boolean;
  data_retained: boolean;
  version: string;
  profile: string;
  cpu_request_m: number;
  cpu_limit_m: number;
  ram_request_mib: number;
  ram_limit_mib: number;
  storage_gib: number;
  auth_storage_mib: number;
  capture_storage_gib: number;
}

export function hashOf(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function isUniqueViolation(error: unknown, constraint: string): boolean {
  const e = error as { code?: string; constraint?: string };
  return e?.code === "23505" && e.constraint === constraint;
}

export async function inTransaction<T>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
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

/** Same actor, type and key: the same request returns its original operation; a different one conflicts. */
export async function replay(db: pg.Pool | pg.PoolClient, actorId: string, type: OperationType, key: string, hash: string) {
  const { rows } = await db.query<{ id: string; instance_id: string; request_hash: string }>(
    "select id, instance_id, request_hash from operations where actor_id = $1 and type = $2 and idempotency_key = $3",
    [actorId, type, key],
  );
  const row = rows[0];
  if (!row) return undefined;
  if (row.request_hash !== hash) throw new IdempotencyConflictError();
  return { instanceId: row.instance_id, operationId: row.id, replayed: true } satisfies LifecycleResult;
}

export async function lockInstance(client: pg.PoolClient, instanceId: string, organizationId: string): Promise<InstanceRow> {
  if (!UUID.test(instanceId)) throw new InstanceNotFoundError();
  const { rows } = await client.query<InstanceRow>(
    `select i.id, i.name, i.desired_state, i.observed_state, i.generation,
            i.initialized_at is not null as initialized, i.data_retained_at is not null as data_retained,
            rv.version, r.profile, r.cpu_request_m, r.cpu_limit_m, r.ram_request_mib, r.ram_limit_mib,
            r.storage_gib, r.auth_storage_mib, r.capture_storage_gib
       from instances i
       join runtime_versions rv on rv.id = i.runtime_version_id
       join instance_resources r on r.instance_id = i.id
      where i.id = $1 and i.organization_id = $2 and i.deleted_at is null
      for update of i`,
    [instanceId, organizationId],
  );
  if (!rows[0]) throw new InstanceNotFoundError();
  return rows[0];
}

export async function ensureNoActiveOperation(client: pg.PoolClient, instanceId: string) {
  const { rows } = await client.query("select 1 from operations where instance_id = $1 and status in ('QUEUED', 'RUNNING')", [instanceId]);
  if (rows.length) throw new OperationInProgressError();
}

/** Checks that the action makes sense now. Messages are shown to the admin as-is. */
function checkTransition(instance: InstanceRow, action: LifecycleAction) {
  const retained = instance.data_retained;
  const needsInit = "This instance was never fully created. Retry its create operation first.";
  switch (action.kind) {
    case "start":
      if (instance.desired_state !== "STOPPED") throw new InvalidStateError("Only a stopped instance can be started.");
      if (!instance.initialized) throw new InvalidStateError(needsInit);
      return;
    case "stop":
      if (instance.desired_state !== "RUNNING") throw new InvalidStateError("Only a running instance can be stopped.");
      if (!instance.initialized) throw new InvalidStateError(needsInit);
      return;
    case "restart":
      if (instance.desired_state !== "RUNNING") throw new InvalidStateError("Only a running instance can be restarted. Start it instead.");
      if (!instance.initialized) throw new InvalidStateError(needsInit);
      return;
    case "update":
      if (instance.desired_state === "DELETED") throw new InvalidStateError("A deleted instance can't be changed.");
      if (!instance.initialized) throw new InvalidStateError(needsInit);
      return;
    case "delete":
      if (action.confirmName.trim() !== instance.name) {
        throw new ValidationError("Type the instance name exactly to confirm deletion.");
      }
      if (instance.desired_state === "DELETED") {
        if (!(retained && action.mode === "PURGE")) throw new InvalidStateError("This instance is already deleted.");
      }
      return;
  }
}

/** Compute resources from the new profile; storage stays as provisioned (volumes can't shrink, and local-path can't grow). */
function resizedProfile(instance: InstanceRow, profileName: string): ResourceProfile {
  const next = (resourceProfiles as Record<string, ResourceProfile>)[profileName];
  if (!next) throw new ValidationError(`Unknown resource profile "${profileName}"; use ${Object.keys(resourceProfiles).join(", ")}.`);
  const runtime = findRuntime(instance.version);
  if (!runtime) throw new InvalidStateError(`OpenClaw ${instance.version} is no longer in the approved catalog.`);
  const profile: ResourceProfile = {
    name: next.name,
    cpuRequestMillis: next.cpuRequestMillis,
    cpuLimitMillis: next.cpuLimitMillis,
    memoryRequestMiB: next.memoryRequestMiB,
    memoryLimitMiB: next.memoryLimitMiB,
    stateStorageGiB: instance.storage_gib,
    authStorageMiB: instance.auth_storage_mib,
    updateCaptureStorageGiB: instance.capture_storage_gib,
  };
  try {
    validateProfile(profile, runtime);
  } catch (error) {
    throw new ValidationError(error instanceof Error ? error.message : "The profile does not fit this runtime.");
  }
  if (
    profile.cpuRequestMillis === instance.cpu_request_m &&
    profile.cpuLimitMillis === instance.cpu_limit_m &&
    profile.memoryRequestMiB === instance.ram_request_mib &&
    profile.memoryLimitMiB === instance.ram_limit_mib
  ) {
    throw new InvalidStateError(`The instance already uses the ${profile.name} profile.`);
  }
  return profile;
}

export async function enqueueOperation(
  client: pg.PoolClient,
  input: {
    instanceId: string;
    actorId: string;
    type: OperationType;
    generation: number;
    idempotencyKey: string;
    hash: string;
    params: OperationParams & Record<string, unknown>;
  },
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `insert into operations (instance_id, actor_id, type, status, target_generation, idempotency_key, request_hash, params_json)
     values ($1, $2, $3, 'QUEUED', $4, $5, $6, $7) returning id`,
    [input.instanceId, input.actorId, input.type, input.generation, input.idempotencyKey, input.hash, JSON.stringify(input.params)],
  );
  const operationId = rows[0]!.id;
  await client.query("insert into outbox_events (operation_id, event_type, payload_json) values ($1, $2, $3)", [
    operationId,
    OPERATION_EVENT,
    JSON.stringify({ operationId, instanceId: input.instanceId }),
  ]);
  return operationId;
}

/**
 * Records a lifecycle request durably: the new desired state and generation, a revision, a QUEUED
 * operation and its outbox event, in one transaction. The worker carries it out.
 */
export async function requestLifecycle(pool: pg.Pool, request: LifecycleRequest): Promise<LifecycleResult> {
  if (!IDEMPOTENCY_KEY.test(request.idempotencyKey)) {
    throw new ValidationError("Idempotency key must be 8 to 128 characters of letters, digits, '.', '_', ':' or '-'.");
  }
  const { action } = request;
  const type = OPERATION_TYPE[action.kind];
  const params: OperationParams & Record<string, unknown> =
    action.kind === "delete" ? { deleteMode: action.mode } : action.kind === "update" ? { profile: action.profile } : {};
  const hash = hashOf([type, request.instanceId, params]);

  const existing = await replay(pool, request.actorId, type, request.idempotencyKey, hash);
  if (existing) return existing;

  try {
    return await inTransaction(pool, async (client) => {
      const instance = await lockInstance(client, request.instanceId, request.organizationId);
      checkTransition(instance, action);
      await ensureNoActiveOperation(client, instance.id);

      const generation = instance.generation + 1;
      const desired =
        action.kind === "start" ? "RUNNING" : action.kind === "stop" ? "STOPPED" : action.kind === "delete" ? "DELETED" : instance.desired_state;
      let resources = {
        profile: instance.profile,
        cpuRequestM: instance.cpu_request_m,
        cpuLimitM: instance.cpu_limit_m,
        ramRequestMib: instance.ram_request_mib,
        ramLimitMib: instance.ram_limit_mib,
      };
      if (action.kind === "update") {
        const profile = resizedProfile(instance, action.profile);
        resources = {
          profile: profile.name,
          cpuRequestM: profile.cpuRequestMillis,
          cpuLimitM: profile.cpuLimitMillis,
          ramRequestMib: profile.memoryRequestMiB,
          ramLimitMib: profile.memoryLimitMiB,
        };
        await client.query(
          `update instance_resources set profile = $2, cpu_request_m = $3, cpu_limit_m = $4, ram_request_mib = $5,
                  ram_limit_mib = $6, updated_at = now() where instance_id = $1`,
          [instance.id, resources.profile, resources.cpuRequestM, resources.cpuLimitM, resources.ramRequestMib, resources.ramLimitMib],
        );
      }
      await client.query("update instances set desired_state = $2, generation = $3, updated_at = now() where id = $1", [
        instance.id,
        desired,
        generation,
      ]);
      const operationId = await enqueueOperation(client, {
        instanceId: instance.id,
        actorId: request.actorId,
        type,
        generation,
        idempotencyKey: request.idempotencyKey,
        hash,
        params,
      });
      await client.query(
        `insert into instance_revisions (instance_id, generation, desired_state, profile, cpu_request_m, cpu_limit_m,
           ram_request_mib, ram_limit_mib, operation_id, actor_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          instance.id,
          generation,
          desired,
          resources.profile,
          resources.cpuRequestM,
          resources.cpuLimitM,
          resources.ramRequestMib,
          resources.ramLimitMib,
          operationId,
          request.actorId,
        ],
      );
      return { instanceId: instance.id, operationId, replayed: false };
    });
  } catch (error) {
    if (isUniqueViolation(error, "operations_actor_type_idempotency_key")) {
      const raced = await replay(pool, request.actorId, type, request.idempotencyKey, hash);
      if (raced) return raced;
    }
    if (isUniqueViolation(error, "operations_one_active_per_instance")) throw new OperationInProgressError();
    throw error;
  }
}

export interface RetryRequest {
  readonly operationId: string;
  readonly organizationId: string;
  readonly actorId: string;
  readonly idempotencyKey: string;
}

/**
 * Retries a failed operation as a new operation with the same type, parameters and target
 * generation. Only the instance's latest operation can be retried, and only while nothing newer
 * was requested, so a retry never re-applies stale intent. Stages are idempotent and init never re-runs.
 */
export async function retryOperation(pool: pg.Pool, request: RetryRequest): Promise<LifecycleResult> {
  if (!IDEMPOTENCY_KEY.test(request.idempotencyKey)) {
    throw new ValidationError("Idempotency key must be 8 to 128 characters of letters, digits, '.', '_', ':' or '-'.");
  }
  if (!UUID.test(request.operationId)) throw new OperationNotFoundError();
  const { rows: found } = await pool.query<{ type: OperationType }>(
    `select o.type from operations o join instances i on i.id = o.instance_id where o.id = $1 and i.organization_id = $2`,
    [request.operationId, request.organizationId],
  );
  if (!found[0]) throw new OperationNotFoundError();
  const type = found[0].type;
  const hash = hashOf(["RETRY", request.operationId]);
  const existing = await replay(pool, request.actorId, type, request.idempotencyKey, hash);
  if (existing) return existing;

  try {
    return await inTransaction(pool, async (client) => {
      const { rows } = await client.query<{ instance_id: string; status: string; target_generation: number; params_json: OperationParams }>(
        "select instance_id, status, target_generation, params_json from operations where id = $1",
        [request.operationId],
      );
      const failed = rows[0]!;
      const instance = await lockInstance(client, failed.instance_id, request.organizationId);
      if (failed.status !== "FAILED") throw new InvalidStateError("Only a failed operation can be retried.");
      const { rows: latest } = await client.query<{ id: string }>(
        "select id from operations where instance_id = $1 order by created_at desc, id desc limit 1",
        [instance.id],
      );
      if (latest[0]?.id !== request.operationId || instance.generation !== failed.target_generation) {
        throw new InvalidStateError("A newer request replaced this operation; it can no longer be retried.");
      }
      await ensureNoActiveOperation(client, instance.id);
      const operationId = await enqueueOperation(client, {
        instanceId: instance.id,
        actorId: request.actorId,
        type,
        generation: failed.target_generation,
        idempotencyKey: request.idempotencyKey,
        hash,
        params: { ...failed.params_json, retryOf: request.operationId },
      });
      return { instanceId: instance.id, operationId, replayed: false };
    });
  } catch (error) {
    if (isUniqueViolation(error, "operations_actor_type_idempotency_key")) {
      const raced = await replay(pool, request.actorId, type, request.idempotencyKey, hash);
      if (raced) return raced;
    }
    if (isUniqueViolation(error, "operations_one_active_per_instance")) throw new OperationInProgressError();
    throw error;
  }
}
