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
import { ConfigConflictError, readInstanceConfig, requestConfigure, type ConfigureRequest } from "../../../../packages/provisioning/src/config.js";
import { CredentialKeyMissingError, type CredentialKey } from "../../../../packages/provisioning/src/credentials.js";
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
  readonly credentialKey?: CredentialKey | undefined;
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
  if (error instanceof ConfigConflictError) return apiError(c, 409, "CONFIG_CONFLICT", error.message);
  if (error instanceof CredentialKeyMissingError) {
    return apiError(c, 503, "CREDENTIALS_UNAVAILABLE", "This server can't accept provider keys until ENTRO_CREDENTIAL_KEY is configured.");
  }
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
  /**
   * Shared path for every operation request: idempotency header, request layer, audit, 202.
   * Audit metadata names what changed (providers, model, mode); it never holds credential values.
   */
  async function accept(
    c: Context<AppEnv>,
    auditAction: string,
    metadata: Record<string, unknown>,
    run: (input: { organizationId: string; actorId: string; idempotencyKey: string; instanceId: string }) => Promise<LifecycleResult>,
  ) {
    const session = c.get("session")!;
    const idempotencyKey = c.req.header("Idempotency-Key");
    if (!idempotencyKey) return apiError(c, 400, "INVALID_REQUEST", "The Idempotency-Key header is required.");
    const instanceId = c.req.param("id")!;
    const actor = `user:${session.userId}`;
    let result: LifecycleResult;
    try {
      result = await run({ organizationId: session.organizationId, actorId: actor, idempotencyKey, instanceId });
    } catch (error) {
      if (
        error instanceof InvalidStateError ||
        error instanceof OperationInProgressError ||
        error instanceof ValidationError ||
        error instanceof ConfigConflictError
      ) {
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

  const lifecycle = (c: Context<AppEnv>, action: LifecycleAction, auditAction: string, metadata: Record<string, unknown> = {}) =>
    accept(c, auditAction, metadata, (input) => requestLifecycle(deps.pool, { ...input, action }));

  const configure = (c: Context<AppEnv>, change: Omit<ConfigureRequest, "organizationId" | "actorId" | "idempotencyKey" | "instanceId">) =>
    accept(
      c,
      "instance.configure",
      {
        revision: change.expectedRevision + 1,
        ...(change.primaryModel ? { primaryModel: change.primaryModel } : {}),
        credentialsSet: Object.keys(change.setCredentials ?? {}).sort(),
        credentialsRemoved: [...(change.removeCredentials ?? [])].sort(),
      },
      (input) => requestConfigure(deps.pool, deps.credentialKey, { ...input, ...change }),
    );

  app.get("/api/v1/instances/:id/config", async (c) => {
    try {
      return c.json({ data: await readInstanceConfig(deps.pool, c.get("session")!.organizationId, c.req.param("id")) });
    } catch (error) {
      if (error instanceof InstanceNotFoundError) return apiError(c, 404, "INSTANCE_NOT_FOUND", error.message);
      throw error;
    }
  });

  const PROVIDER_ID = /^[a-z][a-z0-9-]{0,31}$/;
  const expectedRevisionOf = (body: Record<string, unknown> | undefined) => {
    const value = body?.expectedRevision;
    return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
  };

  app.patch("/api/v1/instances/:id/config", async (c) => {
    const body = await jsonObject(c);
    const expectedRevision = expectedRevisionOf(body);
    if (!body || expectedRevision === undefined) return apiError(c, 400, "INVALID_REQUEST", "expectedRevision is required.");
    const unknown = Object.keys(body).filter((key) => !["expectedRevision", "primaryModel", "credentials", "removeCredentials"].includes(key));
    if (unknown.length) return apiError(c, 400, "INVALID_REQUEST", `These fields can't be changed: ${unknown.join(", ")}.`);
    const primaryModel = body.primaryModel === undefined ? undefined : stringField(body, "primaryModel", 200);
    if (body.primaryModel !== undefined && primaryModel === undefined) return apiError(c, 400, "INVALID_REQUEST", "primaryModel must be a string.");
    const credentials = body.credentials ?? {};
    if (
      typeof credentials !== "object" || credentials === null || Array.isArray(credentials) ||
      !Object.entries(credentials).every(([key, value]) => PROVIDER_ID.test(key) && typeof value === "string" && value.length <= 512)
    ) {
      return apiError(c, 400, "INVALID_REQUEST", "credentials must map provider ids to API keys.");
    }
    const removeCredentials = body.removeCredentials ?? [];
    if (!Array.isArray(removeCredentials) || !removeCredentials.every((key) => typeof key === "string" && PROVIDER_ID.test(key))) {
      return apiError(c, 400, "INVALID_REQUEST", "removeCredentials must list provider ids.");
    }
    return configure(c, {
      expectedRevision,
      primaryModel,
      setCredentials: credentials as Record<string, string>,
      removeCredentials: removeCredentials as string[],
    });
  });

  /** Write-only credential rotation (SPEC: PUT /instances/:id/secrets/:key). The response never echoes the value. */
  app.put("/api/v1/instances/:id/secrets/:key", async (c) => {
    const key = c.req.param("key");
    if (!PROVIDER_ID.test(key)) return apiError(c, 404, "PROVIDER_NOT_FOUND", "Unknown provider.");
    const body = await jsonObject(c);
    const expectedRevision = expectedRevisionOf(body);
    const value = body && stringField(body, "value", 512);
    if (expectedRevision === undefined || value === undefined) return apiError(c, 400, "INVALID_REQUEST", "value and expectedRevision are required.");
    return configure(c, { expectedRevision, setCredentials: { [key]: value } });
  });

  app.delete("/api/v1/instances/:id/secrets/:key", async (c) => {
    const key = c.req.param("key");
    if (!PROVIDER_ID.test(key)) return apiError(c, 404, "PROVIDER_NOT_FOUND", "Unknown provider.");
    const expectedRevision = expectedRevisionOf(await jsonObject(c));
    if (expectedRevision === undefined) return apiError(c, 400, "INVALID_REQUEST", "expectedRevision is required.");
    return configure(c, { expectedRevision, removeCredentials: [key] });
  });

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
