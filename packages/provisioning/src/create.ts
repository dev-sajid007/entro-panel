import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { findRuntime } from "../../openclaw-sdk/src/catalog.js";
import { instanceNamespace } from "../../kubernetes/src/templates/labels.js";
import { resourceProfiles, validateProfile } from "../../kubernetes/src/templates/profiles.js";
import { IdempotencyConflictError, SlugTakenError, ValidationError } from "./errors.js";

/** Single-organization, single-cluster MVP (seeded by migration 0002). */
export const DEFAULT_ORGANIZATION_ID = "00000000-0000-4000-8000-000000000001";
export const PRIMARY_CLUSTER_ID = "00000000-0000-4000-8000-000000000101";
export const OPERATION_EVENT = "operation.requested";

export interface CreateInstanceRequest {
  readonly name: string;
  readonly profile: string;
  readonly runtimeVersion: string;
  readonly idempotencyKey: string;
  /** Who asked; scopes idempotency keys. Until M04 adds login this is a CLI identity like `cli:<user>`. */
  readonly actorId: string;
}

export interface CreateInstanceResult {
  readonly instanceId: string;
  readonly operationId: string;
  readonly namespace: string;
  /** True when this key had already been used with the same request; nothing new was created. */
  readonly replayed: boolean;
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;

export function slugFromName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/g, "");
}

/** Validates and normalizes a request; throws ValidationError with a user-facing message. */
export function validateCreateRequest(request: CreateInstanceRequest) {
  const name = request.name.trim();
  if (name.length < 1 || name.length > 63) throw new ValidationError("Name must be 1 to 63 characters.");
  const slug = slugFromName(name);
  if (!slug) throw new ValidationError("Name must contain at least one letter or digit.");
  if (!IDEMPOTENCY_KEY.test(request.idempotencyKey)) {
    throw new ValidationError("Idempotency key must be 8 to 128 characters of letters, digits, '.', '_', ':' or '-'.");
  }
  if (!request.actorId) throw new ValidationError("Actor is required.");
  const runtime = findRuntime(request.runtimeVersion);
  if (!runtime) throw new ValidationError(`OpenClaw ${request.runtimeVersion} is not an approved runtime.`);
  const profile = (resourceProfiles as Record<string, (typeof resourceProfiles)[keyof typeof resourceProfiles]>)[request.profile];
  if (!profile) {
    throw new ValidationError(`Unknown resource profile "${request.profile}"; use ${Object.keys(resourceProfiles).join(", ")}.`);
  }
  validateProfile(profile, runtime);
  return { name, slug, runtime, profile };
}

/** Fingerprint of everything that defines the request (not the key or actor). */
export function requestHash(request: CreateInstanceRequest): string {
  const canonical = JSON.stringify(["CREATE", request.name.trim(), request.profile, request.runtimeVersion]);
  return createHash("sha256").update(canonical).digest("hex");
}

function isUniqueViolation(error: unknown, constraint: string): boolean {
  const e = error as { code?: string; constraint?: string };
  return e?.code === "23505" && e.constraint === constraint;
}

async function findByKey(db: pg.Pool | pg.PoolClient, request: CreateInstanceRequest, hash: string) {
  const { rows } = await db.query(
    `select o.id, o.instance_id, o.request_hash from operations o
      where o.actor_id = $1 and o.type = 'CREATE' and o.idempotency_key = $2`,
    [request.actorId, request.idempotencyKey],
  );
  const row = rows[0];
  if (!row) return undefined;
  if (row.request_hash !== hash) throw new IdempotencyConflictError();
  return {
    instanceId: row.instance_id as string,
    operationId: row.id as string,
    namespace: instanceNamespace(row.instance_id),
    replayed: true,
  } satisfies CreateInstanceResult;
}

/**
 * Records a create request durably: instance desired state, resources, a QUEUED operation and its
 * outbox event, in one transaction. No Kubernetes calls happen here; the worker picks the event up.
 * No credentials are accepted or stored: the Gateway token is generated in-cluster by the worker.
 */
export async function requestCreateInstance(pool: pg.Pool, request: CreateInstanceRequest): Promise<CreateInstanceResult> {
  const { name, slug, runtime, profile } = validateCreateRequest(request);
  const hash = requestHash(request);

  const existing = await findByKey(pool, request, hash);
  if (existing) return existing;

  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query(
      `insert into runtime_versions (version, image_digest, adapter_version, capabilities_json)
       values ($1, $2, $3, '{}'::jsonb)
       on conflict (version) do update set adapter_version = excluded.adapter_version
       where runtime_versions.image_digest = excluded.image_digest`,
      [runtime.version, runtime.image, runtime.adapterVersion],
    );
    const { rows: versions } = await client.query(
      `select id, image_digest, status from runtime_versions where version = $1`,
      [runtime.version],
    );
    const version = versions[0];
    if (version.image_digest !== runtime.image || version.status !== "APPROVED") {
      throw new ValidationError(`OpenClaw ${runtime.version} is not approved with this image digest.`);
    }

    const instanceId = randomUUID();
    const namespace = instanceNamespace(instanceId);
    await client.query(
      `insert into instances (id, organization_id, cluster_id, namespace, name, slug, runtime_version_id, desired_state)
       values ($1, $2, $3, $4, $5, $6, $7, 'RUNNING')`,
      [instanceId, DEFAULT_ORGANIZATION_ID, PRIMARY_CLUSTER_ID, namespace, name, slug, version.id],
    );
    await client.query(
      `insert into instance_resources (instance_id, profile, cpu_request_m, cpu_limit_m, ram_request_mib, ram_limit_mib,
         storage_gib, auth_storage_mib, capture_storage_gib)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        instanceId,
        profile.name,
        profile.cpuRequestMillis,
        profile.cpuLimitMillis,
        profile.memoryRequestMiB,
        profile.memoryLimitMiB,
        profile.stateStorageGiB,
        profile.authStorageMiB,
        profile.updateCaptureStorageGiB,
      ],
    );
    const { rows: ops } = await client.query(
      `insert into operations (instance_id, actor_id, type, status, target_generation, idempotency_key, request_hash)
       values ($1, $2, 'CREATE', 'QUEUED', 1, $3, $4) returning id`,
      [instanceId, request.actorId, request.idempotencyKey, hash],
    );
    const operationId: string = ops[0].id;
    await client.query(
      `insert into instance_revisions (instance_id, generation, desired_state, profile, cpu_request_m, cpu_limit_m,
         ram_request_mib, ram_limit_mib, operation_id, actor_id)
       values ($1, 1, 'RUNNING', $2, $3, $4, $5, $6, $7, $8)`,
      [
        instanceId,
        profile.name,
        profile.cpuRequestMillis,
        profile.cpuLimitMillis,
        profile.memoryRequestMiB,
        profile.memoryLimitMiB,
        operationId,
        request.actorId,
      ],
    );
    await client.query(
      `insert into outbox_events (operation_id, event_type, payload_json) values ($1, $2, $3)`,
      [operationId, OPERATION_EVENT, JSON.stringify({ operationId, instanceId })],
    );
    await client.query("commit");
    return { instanceId, operationId, namespace, replayed: false };
  } catch (error) {
    await client.query("rollback");
    // A concurrent request with the same key won the race: answer as a replay (or conflict).
    if (isUniqueViolation(error, "operations_actor_type_idempotency_key")) {
      const raced = await findByKey(pool, request, hash);
      if (raced) return raced;
    }
    if (isUniqueViolation(error, "instances_org_slug_active_key")) throw new SlugTakenError(slug);
    throw error;
  } finally {
    client.release();
  }
}
