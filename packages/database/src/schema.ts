import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
};

export const clusters = pgTable("clusters", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull(),
  connectionRef: text("connection_ref").notNull(),
  status: text("status", { enum: ["UNKNOWN", "REACHABLE", "UNAVAILABLE"] }).notNull().default("UNKNOWN"),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
  ...timestamps,
});

export const organizations = pgTable("organizations", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  status: text("status", { enum: ["ACTIVE", "SUSPENDED"] }).notNull().default("ACTIVE"),
  ...timestamps,
});

export const runtimeVersions = pgTable("runtime_versions", {
  id: uuid("id").defaultRandom().primaryKey(),
  version: text("version").notNull().unique(),
  imageDigest: text("image_digest").notNull(),
  adapterVersion: text("adapter_version").notNull(),
  capabilitiesJson: jsonb("capabilities_json").notNull().default({}),
  status: text("status", { enum: ["APPROVED", "DEPRECATED", "BLOCKED"] }).notNull().default("APPROVED"),
  ...timestamps,
});

export const DESIRED_STATES = ["RUNNING", "STOPPED", "DELETED"] as const;
export const OBSERVED_STATES = [
  "PENDING", "PROVISIONING", "STARTING", "RUNNING", "STOPPING", "STOPPED",
  "RESTARTING", "UPDATING", "DELETING", "DELETED", "FAILED", "UNKNOWN",
] as const;

export const instances = pgTable(
  "instances",
  {
    id: uuid("id").primaryKey(),
    organizationId: uuid("organization_id").notNull().references(() => organizations.id),
    clusterId: uuid("cluster_id").notNull().references(() => clusters.id),
    namespace: text("namespace").notNull(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    runtimeVersionId: uuid("runtime_version_id").notNull().references(() => runtimeVersions.id),
    desiredState: text("desired_state", { enum: DESIRED_STATES }).notNull(),
    observedState: text("observed_state", { enum: OBSERVED_STATES }).notNull().default("PENDING"),
    generation: integer("generation").notNull().default(1),
    observedGeneration: integer("observed_generation").notNull().default(0),
    lastObservedAt: timestamp("last_observed_at", { withTimezone: true }),
    /** Durable marker: the one-time init Job has completed; never re-run onboarding over existing state. */
    initializedAt: timestamp("initialized_at", { withTimezone: true }),
    /** Deleted with "keep data": Gateway removed, namespace locked, volumes and Secret kept until purge. */
    dataRetainedAt: timestamp("data_retained_at", { withTimezone: true }),
    /** Tombstone: set when the instance and its data are purged. */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("instances_cluster_namespace_key").on(t.clusterId, t.namespace),
    uniqueIndex("instances_org_slug_active_key").on(t.organizationId, t.slug).where(sql`${t.deletedAt} is null`),
    check("instances_namespace_matches_id", sql`${t.namespace} = 'oc-' || ${t.id}::text`),
    check("instances_slug_format", sql`${t.slug} ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'`),
  ],
);

export const instanceResources = pgTable(
  "instance_resources",
  {
    instanceId: uuid("instance_id").primaryKey().references(() => instances.id, { onDelete: "cascade" }),
    profile: text("profile").notNull(),
    cpuRequestM: integer("cpu_request_m").notNull(),
    cpuLimitM: integer("cpu_limit_m").notNull(),
    ramRequestMib: integer("ram_request_mib").notNull(),
    ramLimitMib: integer("ram_limit_mib").notNull(),
    storageGib: integer("storage_gib").notNull(),
    authStorageMib: integer("auth_storage_mib").notNull(),
    captureStorageGib: integer("capture_storage_gib").notNull(),
    ...timestamps,
  },
  (t) => [
    check(
      "instance_resources_positive",
      sql`${t.cpuRequestM} > 0 and ${t.cpuLimitM} >= ${t.cpuRequestM} and ${t.ramRequestMib} > 0 and ${t.ramLimitMib} >= ${t.ramRequestMib} and ${t.storageGib} > 0 and ${t.authStorageMib} > 0 and ${t.captureStorageGib} > 0`,
    ),
  ],
);

export const OPERATION_TYPES = ["CREATE", "START", "STOP", "RESTART", "UPDATE", "DELETE", "CONFIGURE"] as const;
export const OPERATION_STATUSES = ["QUEUED", "RUNNING", "SUCCEEDED", "FAILED", "CANCELLED"] as const;

export const operations = pgTable(
  "operations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    instanceId: uuid("instance_id").notNull().references(() => instances.id),
    actorId: text("actor_id").notNull(),
    type: text("type", { enum: OPERATION_TYPES }).notNull(),
    status: text("status", { enum: OPERATION_STATUSES }).notNull().default("QUEUED"),
    stage: text("stage"),
    targetGeneration: integer("target_generation").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    /** Validated, non-secret operation parameters, e.g. `{ "deleteMode": "RETAIN" }`. */
    paramsJson: jsonb("params_json").notNull().default({}),
    requestHash: text("request_hash").notNull(),
    attemptCount: integer("attempt_count").notNull().default(0),
    errorCode: text("error_code"),
    errorSummary: text("error_summary"),
    /** Fencing token: only the worker holding an unexpired lease may advance the operation. */
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("operations_actor_type_idempotency_key").on(t.actorId, t.type, t.idempotencyKey),
    uniqueIndex("operations_one_active_per_instance")
      .on(t.instanceId)
      .where(sql`${t.status} in ('QUEUED', 'RUNNING')`),
    index("operations_instance_status_idx").on(t.instanceId, t.status),
    check("operations_idempotency_key_length", sql`length(${t.idempotencyKey}) between 8 and 128`),
  ],
);

export const outboxEvents = pgTable(
  "outbox_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    operationId: uuid("operation_id").notNull().references(() => operations.id),
    eventType: text("event_type").notNull(),
    /** Identifiers only. Never put credentials or user payloads here. */
    payloadJson: jsonb("payload_json").notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    attempts: integer("attempts").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("outbox_events_unpublished_idx").on(t.createdAt).where(sql`${t.publishedAt} is null`)],
);

export const USER_ROLES = ["PLATFORM_ADMIN"] as const;
export const USER_STATUSES = ["ACTIVE", "DISABLED"] as const;

export const users = pgTable(
  "users",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id").notNull().references(() => organizations.id),
    /** Stored lowercased and trimmed. */
    email: text("email").notNull(),
    /** Argon2id PHC string. */
    passwordHash: text("password_hash").notNull(),
    role: text("role", { enum: USER_ROLES }).notNull().default("PLATFORM_ADMIN"),
    status: text("status", { enum: USER_STATUSES }).notNull().default("ACTIVE"),
    passwordChangedAt: timestamp("password_changed_at", { withTimezone: true }).defaultNow().notNull(),
    lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("users_email_key").on(t.email),
    check("users_email_normalized", sql`${t.email} = lower(btrim(${t.email})) and length(${t.email}) between 3 and 254`),
    check("users_role_check", sql`${t.role} in ('PLATFORM_ADMIN')`),
    check("users_status_check", sql`${t.status} in ('ACTIVE', 'DISABLED')`),
  ],
);

export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    /** SHA-256 of the cookie token. The token itself is never stored. */
    tokenHash: text("token_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).defaultNow().notNull(),
    idleExpiresAt: timestamp("idle_expires_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
  },
  (t) => [
    uniqueIndex("sessions_token_hash_key").on(t.tokenHash),
    index("sessions_user_active_idx").on(t.userId).where(sql`${t.revokedAt} is null`),
  ],
);

/** One-time codes for creating the first admin, issued from the server's command line. */
export const setupCodes = pgTable("setup_codes", {
  id: uuid("id").defaultRandom().primaryKey(),
  codeHash: text("code_hash").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

/** Append-only: a trigger rejects UPDATE and DELETE. Never record secrets or passwords. */
export const auditLogs = pgTable(
  "audit_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id").references(() => organizations.id),
    /** `user:<id>`, `cli:<name>`, `anonymous` or `system`. Not a foreign key, so history survives user deletion. */
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    outcome: text("outcome", { enum: ["SUCCESS", "FAILURE", "DENIED"] }).notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    ipAddress: text("ip_address"),
    metadataJson: jsonb("metadata_json").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("audit_logs_org_created_idx").on(t.organizationId, t.createdAt),
    check("audit_logs_outcome_check", sql`${t.outcome} in ('SUCCESS', 'FAILURE', 'DENIED')`),
  ],
);

/** The instance spec at each generation: who asked for what, and through which operation. */
export const instanceRevisions = pgTable(
  "instance_revisions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    instanceId: uuid("instance_id").notNull().references(() => instances.id, { onDelete: "cascade" }),
    generation: integer("generation").notNull(),
    desiredState: text("desired_state", { enum: DESIRED_STATES }).notNull(),
    profile: text("profile").notNull(),
    cpuRequestM: integer("cpu_request_m").notNull(),
    cpuLimitM: integer("cpu_limit_m").notNull(),
    ramRequestMib: integer("ram_request_mib").notNull(),
    ramLimitMib: integer("ram_limit_mib").notNull(),
    operationId: uuid("operation_id").references(() => operations.id),
    actorId: text("actor_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("instance_revisions_instance_generation_key").on(t.instanceId, t.generation)],
);

export const CONFIG_STATUSES = ["PENDING", "APPLIED", "FAILED", "SUPERSEDED"] as const;

/**
 * Managed OpenClaw model configuration, one row per revision. Holds only the EntroPanel-owned,
 * non-secret subset (default model and enabled providers); never credentials.
 */
export const instanceConfigs = pgTable(
  "instance_configs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    instanceId: uuid("instance_id").notNull().references(() => instances.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    desiredConfigJson: jsonb("desired_config_json").notNull(),
    status: text("status", { enum: CONFIG_STATUSES }).notNull().default("PENDING"),
    operationId: uuid("operation_id").references(() => operations.id),
    actorId: text("actor_id").notNull(),
    appliedAt: timestamp("applied_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [uniqueIndex("instance_configs_instance_revision_key").on(t.instanceId, t.revision)],
);

/**
 * Metadata about provider credentials. The values live only in the instance's Kubernetes Secret;
 * `secret_ref` names where. `applied_version` trails `rotation_version` until the worker has written it.
 */
export const instanceSecrets = pgTable(
  "instance_secrets",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    instanceId: uuid("instance_id").notNull().references(() => instances.id, { onDelete: "cascade" }),
    logicalKey: text("logical_key").notNull(),
    secretRef: text("secret_ref").notNull(),
    rotationVersion: integer("rotation_version").notNull().default(1),
    appliedVersion: integer("applied_version"),
    /** Removal requested; the row is deleted once the worker has removed the value. */
    removing: boolean("removing").notNull().default(false),
    updatedBy: text("updated_by").notNull(),
    ...timestamps,
  },
  (t) => [uniqueIndex("instance_secrets_instance_key").on(t.instanceId, t.logicalKey)],
);

/**
 * Short-lived, encrypted hand-off of a credential from the API to the worker (AES-256-GCM).
 * The ciphertext is erased once the operation succeeds or is cancelled, and rows expire.
 */
export const credentialStaging = pgTable(
  "credential_staging",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    instanceId: uuid("instance_id").notNull().references(() => instances.id, { onDelete: "cascade" }),
    operationId: uuid("operation_id").references(() => operations.id),
    logicalKey: text("logical_key").notNull(),
    encryptedPayload: bytea("encrypted_payload"),
    keyVersion: text("key_version").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("credential_staging_expires_idx").on(t.expiresAt).where(sql`${t.encryptedPayload} is not null`)],
);
