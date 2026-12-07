import { z } from "zod";

/** Response shapes shared by the API and the dashboard. The dashboard validates every response. */

export const apiErrorBody = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    fields: z.record(z.string(), z.string()).optional(),
    retryAfterSeconds: z.number().optional(),
  }),
});
export type ApiErrorBody = z.infer<typeof apiErrorBody>;

export const sessionInfo = z.object({
  user: z.object({ id: z.uuid(), email: z.string(), role: z.literal("PLATFORM_ADMIN") }),
  csrfToken: z.string(),
  expiresAt: z.iso.datetime({ offset: true }),
});
export type SessionInfo = z.infer<typeof sessionInfo>;

export const setupStatus = z.object({ setupRequired: z.boolean() });

export const OBSERVED_STATES = [
  "PENDING", "PROVISIONING", "STARTING", "RUNNING", "STOPPING", "STOPPED",
  "RESTARTING", "UPDATING", "DELETING", "DELETED", "FAILED", "UNKNOWN",
] as const;
export const observedState = z.enum(OBSERVED_STATES);
export type ObservedState = z.infer<typeof observedState>;

const timestamp = z.iso.datetime({ offset: true });

export const operationSummary = z.object({
  id: z.uuid(),
  instanceId: z.uuid(),
  instanceName: z.string(),
  type: z.enum(["CREATE", "START", "STOP", "RESTART", "UPDATE", "DELETE", "CONFIGURE"]),
  status: z.enum(["QUEUED", "RUNNING", "SUCCEEDED", "FAILED", "CANCELLED"]),
  stage: z.string().nullable(),
  attemptCount: z.number().int(),
  errorCode: z.string().nullable(),
  errorSummary: z.string().nullable(),
  actor: z.string(),
  createdAt: timestamp,
  startedAt: timestamp.nullable(),
  finishedAt: timestamp.nullable(),
});
export type OperationSummary = z.infer<typeof operationSummary>;

export const instanceSummary = z.object({
  id: z.uuid(),
  name: z.string(),
  slug: z.string(),
  namespace: z.string(),
  desiredState: z.enum(["RUNNING", "STOPPED", "DELETED"]),
  observedState,
  runtimeVersion: z.string(),
  profile: z.string(),
  generation: z.number().int(),
  observedGeneration: z.number().int(),
  initialized: z.boolean(),
  /** Deleted with "keep data": namespace and volumes remain, locked, until purged. */
  dataRetained: z.boolean(),
  createdAt: timestamp,
  lastObservedAt: timestamp.nullable(),
  lastOperation: operationSummary.omit({ instanceName: true }).nullable(),
});
export type InstanceSummary = z.infer<typeof instanceSummary>;

export const instanceList = z.object({
  data: z.array(instanceSummary),
  meta: z.object({
    nextCursor: z.string().nullable(),
    counts: z.partialRecord(observedState, z.number().int()),
    total: z.number().int(),
  }),
});

export const instanceDetail = instanceSummary.extend({
  resources: z.object({
    cpuRequestM: z.number().int(),
    cpuLimitM: z.number().int(),
    ramRequestMib: z.number().int(),
    ramLimitMib: z.number().int(),
    storageGib: z.number().int(),
    authStorageMib: z.number().int(),
    captureStorageGib: z.number().int(),
  }),
  operations: z.array(operationSummary),
  revisions: z.array(z.object({
    generation: z.number().int(),
    desiredState: z.enum(["RUNNING", "STOPPED", "DELETED"]),
    profile: z.string(),
    cpuRequestM: z.number().int(),
    cpuLimitM: z.number().int(),
    ramRequestMib: z.number().int(),
    ramLimitMib: z.number().int(),
    operationId: z.uuid().nullable(),
    actor: z.string(),
    createdAt: timestamp,
  })),
});
export type InstanceDetail = z.infer<typeof instanceDetail>;

export const runtimeVersionInfo = z.object({
  version: z.string(),
  image: z.string(),
  profiles: z.array(z.object({
    name: z.string(),
    cpuRequestM: z.number().int(),
    cpuLimitM: z.number().int(),
    ramRequestMib: z.number().int(),
    ramLimitMib: z.number().int(),
    storageGib: z.number().int(),
  })),
});
export type RuntimeVersionInfo = z.infer<typeof runtimeVersionInfo>;

export const createInstanceResponse = z.object({
  instanceId: z.uuid(),
  operationId: z.uuid(),
  namespace: z.string(),
  replayed: z.boolean(),
});

export const lifecycleResponse = z.object({
  instanceId: z.uuid(),
  operationId: z.uuid(),
  replayed: z.boolean(),
});

/** Redacted managed model config. Credentials appear only as metadata (version and status). */
export const instanceConfig = z.object({
  revision: z.number().int(),
  status: z.enum(["NONE", "PENDING", "APPLIED", "FAILED", "SUPERSEDED"]),
  primaryModel: z.string().nullable(),
  appliedAt: timestamp.nullable(),
  updatedAt: timestamp.nullable(),
  providers: z.array(z.object({
    id: z.string(),
    label: z.string(),
    suggestedModels: z.array(z.string()),
    fixedModels: z.array(z.string()).nullable(),
    credential: z.object({
      version: z.number().int(),
      applied: z.boolean(),
      removing: z.boolean(),
      updatedAt: timestamp,
    }).nullable(),
  })),
});
export type InstanceConfig = z.infer<typeof instanceConfig>;

export const auditEntry = z.object({
  id: z.uuid(),
  actor: z.string(),
  actorEmail: z.string().nullable(),
  action: z.string(),
  outcome: z.enum(["SUCCESS", "FAILURE", "DENIED"]),
  targetType: z.string().nullable(),
  targetId: z.string().nullable(),
  ipAddress: z.string().nullable(),
  createdAt: timestamp,
});
export type AuditEntry = z.infer<typeof auditEntry>;

const containerStatus = z.object({
  name: z.string(),
  init: z.boolean(),
  ready: z.boolean(),
  restarts: z.number().int(),
  state: z.enum(["running", "waiting", "terminated", "unknown"]),
  reason: z.string().optional(),
  message: z.string().optional(),
  exitCode: z.number().int().optional(),
  startedAt: timestamp.optional(),
  lastTermination: z.object({ reason: z.string().optional(), exitCode: z.number().int().optional(), finishedAt: timestamp.optional() }).optional(),
});

/** Live workload status. `cluster` is "unavailable" when the API can't read the cluster; metrics may be missing on their own. */
export const instanceStatus = z.object({
  cluster: z.enum(["reachable", "unavailable", "unconfigured"]),
  checkedAt: timestamp,
  pods: z.array(z.object({
    name: z.string(),
    component: z.string().optional(),
    phase: z.string(),
    ready: z.boolean(),
    restarts: z.number().int(),
    createdAt: timestamp.optional(),
    terminating: z.boolean(),
    containers: z.array(containerStatus),
    usage: z.object({ cpuMillicores: z.number(), memoryBytes: z.number() }).optional(),
  })),
  events: z.array(z.object({
    type: z.string(),
    reason: z.string(),
    message: z.string(),
    object: z.string(),
    count: z.number().int(),
    lastSeen: timestamp.optional(),
  })),
  metrics: z.discriminatedUnion("status", [
    z.object({ status: z.literal("available"), cpuMillicores: z.number(), memoryBytes: z.number(), sampledAt: timestamp.optional(), windowSeconds: z.number().optional() }),
    z.object({ status: z.literal("unavailable"), reason: z.string() }),
  ]),
});
export type InstanceStatus = z.infer<typeof instanceStatus>;

export const logLine = z.object({ time: timestamp.optional(), text: z.string() });
export type LogLine = z.infer<typeof logLine>;

export const logTarget = z.object({ pod: z.string(), container: z.string(), previous: z.boolean() });

/** A bounded snapshot of recent container log lines, redacted where feasible. */
export const logSnapshot = z.object({
  target: logTarget,
  lines: z.array(logLine),
  truncated: z.boolean(),
});
export type LogSnapshot = z.infer<typeof logSnapshot>;
