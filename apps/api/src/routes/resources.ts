import type { Context, Hono } from "hono";
import type pg from "pg";
import type { AuthStore } from "../../../../packages/auth/src/store.js";
import { resourceProfiles } from "../../../../packages/kubernetes/src/templates/profiles.js";
import { runtimeCatalog } from "../../../../packages/openclaw-sdk/src/catalog.js";
import { requestCreateInstance } from "../../../../packages/provisioning/src/create.js";
import {
  IdempotencyConflictError,
  InstanceNotFoundError,
  InvalidStateError,
  OperationInProgressError,
  OperationNotFoundError,
  SlugTakenError,
  ValidationError,
} from "../../../../packages/provisioning/src/errors.js";
import { requestLifecycle, retryOperation, type LifecycleAction, type LifecycleResult } from "../../../../packages/provisioning/src/lifecycle.js";
import { OBSERVED_STATES, type ObservedState } from "../../../../packages/shared/src/api.js";
import type { ClusterHealth } from "../../../../packages/shared/src/cluster.js";
import type { AppEnv } from "../app.js";
import { apiError, jsonObject, stringField } from "../http.js";
import { decodeCursor, type Inventory } from "../services/inventory.js";

interface ResourceRouteDeps {
  readonly pool: pg.Pool;
  readonly inventory: Inventory;
  readonly auth: AuthStore;
  readonly readCluster: () => Promise<ClusterHealth>;
}

function boundedInt(raw: string | undefined, fallback: number, max: number): number | undefined {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1 && value <= max ? value : undefined;
}

/** Maps request-layer errors to API errors; anything else is a 500. */
function lifecycleError(c: Context, error: unknown) {
  if (error instanceof ValidationError) return apiError(c, 400, "INVALID_REQUEST", error.message);
  if (error instanceof InstanceNotFoundError) return apiError(c, 404, "INSTANCE_NOT_FOUND", error.message);
  if (error instanceof OperationNotFoundError) return apiError(c, 404, "OPERATION_NOT_FOUND", error.message);
  if (error instanceof InvalidStateError) return apiError(c, 409, "INVALID_STATE", error.message);
  if (error instanceof OperationInProgressError) return apiError(c, 409, "OPERATION_IN_PROGRESS", error.message);
  if (error instanceof IdempotencyConflictError) return apiError(c, 409, "IDEMPOTENCY_CONFLICT", error.message);
  throw error;
}

export function registerResourceRoutes(app: Hono<AppEnv>, deps: ResourceRouteDeps) {
  const { inventory, auth } = deps;

  app.get("/api/v1/clusters", async (c) => c.json({ data: [await deps.readCluster()] }));
  app.get("/api/v1/clusters/:id/health", async (c) => {
    if (c.req.param("id") !== "primary") return apiError(c, 404, "CLUSTER_NOT_FOUND", "Cluster not found.");
    return c.json({ data: await deps.readCluster() });
  });

  app.get("/api/v1/runtime-versions", (c) =>
    c.json({
      data: runtimeCatalog.map((runtime) => ({
        version: runtime.version,
        image: runtime.image,
        profiles: Object.values(resourceProfiles)
          .filter((profile) => profile.memoryRequestMiB >= runtime.minMemoryRequestMiB && profile.memoryLimitMiB >= runtime.minMemoryLimitMiB)
          .map((profile) => ({
            name: profile.name,
            cpuRequestM: profile.cpuRequestMillis,
            cpuLimitM: profile.cpuLimitMillis,
            ramRequestMib: profile.memoryRequestMiB,
            ramLimitMib: profile.memoryLimitMiB,
            storageGib: profile.stateStorageGiB,
          })),
      })),
    }),
  );

  app.get("/api/v1/instances", async (c) => {
    const session = c.get("session")!;
    const limit = boundedInt(c.req.query("limit"), 25, 100);
    const rawCursor = c.req.query("cursor");
    const cursor = rawCursor ? decodeCursor(rawCursor) : undefined;
    const state = c.req.query("state");
    const search = c.req.query("q")?.trim();
    if (limit === undefined) return apiError(c, 400, "INVALID_REQUEST", "limit must be between 1 and 100.");
    if (rawCursor && !cursor) return apiError(c, 400, "INVALID_REQUEST", "cursor is invalid.");
    if (state && !OBSERVED_STATES.includes(state as ObservedState)) return apiError(c, 400, "INVALID_REQUEST", "state is not a known state.");
    if (search && search.length > 63) return apiError(c, 400, "INVALID_REQUEST", "Search text is too long.");
    return c.json(
      await inventory.listInstances({
        organizationId: session.organizationId,
        limit,
        cursor,
        state: state as ObservedState | undefined,
        search: search || undefined,
      }),
    );
  });

  app.get("/api/v1/instances/:id", async (c) => {
    const instance = await inventory.getInstance(c.get("session")!.organizationId, c.req.param("id"));
    return instance ? c.json({ data: instance }) : apiError(c, 404, "INSTANCE_NOT_FOUND", "Instance not found.");
  });

  app.post("/api/v1/instances", async (c) => {
    const session = c.get("session")!;
    const idempotencyKey = c.req.header("Idempotency-Key");
    if (!idempotencyKey) return apiError(c, 400, "INVALID_REQUEST", "The Idempotency-Key header is required.");
    const body = await jsonObject(c);
    const name = body && stringField(body, "name", 200);
    const profile = body && stringField(body, "profile", 32);
    const runtimeVersion = (body && stringField(body, "runtimeVersion", 64)) ?? runtimeCatalog[0]!.version;
    if (name === undefined || profile === undefined) return apiError(c, 400, "INVALID_REQUEST", "Name and profile are required.");
    try {
      const result = await requestCreateInstance(deps.pool, {
        name,
        profile,
        runtimeVersion,
        idempotencyKey,
        actorId: `user:${session.userId}`,
      });
      if (!result.replayed) {
        await auth.audit({
          organizationId: session.organizationId,
          actor: `user:${session.userId}`,
          action: "instance.create",
          outcome: "SUCCESS",
          targetType: "instance",
          targetId: result.instanceId,
          ipAddress: c.get("clientIp"),
          metadata: { operationId: result.operationId, profile, runtimeVersion },
        });
      }
      return c.json({ data: result }, 202);
    } catch (error) {
      if (error instanceof ValidationError) return apiError(c, 400, "INVALID_REQUEST", error.message);
      if (error instanceof SlugTakenError) {
        return apiError(c, 409, "NAME_TAKEN", error.message, { fields: { name: "An instance with this name already exists." } });
      }
      if (error instanceof IdempotencyConflictError) return apiError(c, 409, "IDEMPOTENCY_CONFLICT", error.message);
      throw error;
    }
  });

  /** Shared path for every lifecycle request: idempotency header, request layer, audit, 202. */
  async function lifecycle(c: Context<AppEnv>, action: LifecycleAction, auditAction: string, metadata: Record<string, unknown> = {}) {
    const session = c.get("session")!;
    const idempotencyKey = c.req.header("Idempotency-Key");
    if (!idempotencyKey) return apiError(c, 400, "INVALID_REQUEST", "The Idempotency-Key header is required.");
    const instanceId = c.req.param("id")!;
    const actor = `user:${session.userId}`;
    let result: LifecycleResult;
    try {
      result = await requestLifecycle(deps.pool, { instanceId, organizationId: session.organizationId, actorId: actor, idempotencyKey, action });
    } catch (error) {
      if (error instanceof InvalidStateError || error instanceof OperationInProgressError || error instanceof ValidationError) {
        await auth.audit({
          organizationId: session.organizationId,
          actor,
          action: auditAction,
          outcome: "DENIED",
          targetType: "instance",
          targetId: instanceId,
          ipAddress: c.get("clientIp"),
          metadata: { reason: error.name, ...metadata },
        });
      }
      return lifecycleError(c, error);
    }
    if (!result.replayed) {
      await auth.audit({
        organizationId: session.organizationId,
        actor,
        action: auditAction,
        outcome: "SUCCESS",
        targetType: "instance",
        targetId: result.instanceId,
        ipAddress: c.get("clientIp"),
        metadata: { operationId: result.operationId, ...metadata },
      });
    }
    return c.json({ data: result }, 202);
  }

  for (const kind of ["start", "stop", "restart"] as const) {
    app.post(`/api/v1/instances/:id/actions/${kind}`, (c) => lifecycle(c, { kind }, `instance.${kind}`));
  }

  app.patch("/api/v1/instances/:id", async (c) => {
    const body = await jsonObject(c);
    const profile = body && stringField(body, "profile", 32);
    if (profile === undefined) return apiError(c, 400, "INVALID_REQUEST", "profile is required; only compute resources can be changed.");
    const unknown = Object.keys(body!).filter((key) => key !== "profile");
    if (unknown.length) return apiError(c, 400, "INVALID_REQUEST", `These fields can't be changed: ${unknown.join(", ")}.`);
    return lifecycle(c, { kind: "update", profile }, "instance.update", { profile });
  });

  app.delete("/api/v1/instances/:id", async (c) => {
    const body = await jsonObject(c);
    const confirmName = body && stringField(body, "confirmName", 200);
    const mode = body && stringField(body, "mode", 16);
    if (confirmName === undefined) return apiError(c, 400, "INVALID_REQUEST", "confirmName is required.", { fields: { confirmName: "Type the instance name to confirm." } });
    if (mode !== "purge" && mode !== "retain") return apiError(c, 400, "INVALID_REQUEST", 'mode must be "purge" or "retain".');
    const deleteMode = mode === "purge" ? "PURGE" : "RETAIN";
    return lifecycle(c, { kind: "delete", mode: deleteMode, confirmName }, "instance.delete", { mode: deleteMode });
  });

  app.post("/api/v1/operations/:id/retry", async (c) => {
    const session = c.get("session")!;
    const idempotencyKey = c.req.header("Idempotency-Key");
    if (!idempotencyKey) return apiError(c, 400, "INVALID_REQUEST", "The Idempotency-Key header is required.");
    const actor = `user:${session.userId}`;
    try {
      const result = await retryOperation(deps.pool, {
        operationId: c.req.param("id"),
        organizationId: session.organizationId,
        actorId: actor,
        idempotencyKey,
      });
      if (!result.replayed) {
        await auth.audit({
          organizationId: session.organizationId,
          actor,
          action: "operation.retry",
          outcome: "SUCCESS",
          targetType: "instance",
          targetId: result.instanceId,
          ipAddress: c.get("clientIp"),
          metadata: { operationId: result.operationId, retryOf: c.req.param("id") },
        });
      }
      return c.json({ data: result }, 202);
    } catch (error) {
      return lifecycleError(c, error);
    }
  });

  app.get("/api/v1/operations", async (c) => {
    const limit = boundedInt(c.req.query("limit"), 10, 50);
    if (limit === undefined) return apiError(c, 400, "INVALID_REQUEST", "limit must be between 1 and 50.");
    return c.json({ data: await inventory.listOperations(c.get("session")!.organizationId, limit) });
  });

  app.get("/api/v1/operations/:id", async (c) => {
    const operation = await inventory.getOperation(c.get("session")!.organizationId, c.req.param("id"));
    return operation ? c.json({ data: operation }) : apiError(c, 404, "OPERATION_NOT_FOUND", "Operation not found.");
  });

  app.get("/api/v1/audit-logs", async (c) => {
    const limit = boundedInt(c.req.query("limit"), 50, 200);
    if (limit === undefined) return apiError(c, 400, "INVALID_REQUEST", "limit must be between 1 and 200.");
    return c.json({ data: await inventory.listAudit(c.get("session")!.organizationId, limit) });
  });
}
