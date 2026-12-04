import type pg from "pg";
import type { InstanceDetail, InstanceSummary, ObservedState, OperationSummary } from "../../../../packages/shared/src/api.js";

/**
 * Read models for the dashboard. Every query is scoped to the caller's organization, so an
 * instance or operation of another organization is indistinguishable from a missing one.
 */

const OPERATION_COLUMNS = `
  o.id, o.instance_id as "instanceId", i.name as "instanceName", o.type, o.status, o.stage,
  o.attempt_count as "attemptCount", o.error_code as "errorCode", o.error_summary as "errorSummary",
  o.actor_id as actor, o.created_at as "createdAt", o.started_at as "startedAt", o.finished_at as "finishedAt"`;

const INSTANCE_COLUMNS = `
  i.id, i.name, i.slug, i.namespace, i.desired_state as "desiredState", i.observed_state as "observedState",
  rv.version as "runtimeVersion", r.profile, i.generation, i.observed_generation as "observedGeneration",
  i.initialized_at is not null as initialized, i.data_retained_at is not null as "dataRetained", i.created_at as "createdAt", i.last_observed_at as "lastObservedAt",
  case when lo.id is null then null else json_build_object(
    'id', lo.id, 'instanceId', lo.instance_id, 'type', lo.type, 'status', lo.status, 'stage', lo.stage,
    'attemptCount', lo.attempt_count, 'errorCode', lo.error_code, 'errorSummary', lo.error_summary,
    'actor', lo.actor_id, 'createdAt', lo.created_at, 'startedAt', lo.started_at, 'finishedAt', lo.finished_at
  ) end as "lastOperation"`;

const INSTANCE_FROM = `
  from instances i
  join runtime_versions rv on rv.id = i.runtime_version_id
  join instance_resources r on r.instance_id = i.id
  left join lateral (
    select * from operations o where o.instance_id = i.id order by o.created_at desc, o.id desc limit 1
  ) lo on true`;

/** json_build_object renders timestamps without a zone designator; normalize to ISO strings. */
function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return new Date(value as string).toISOString();
}

function normalizeOperation<T extends { createdAt: unknown; startedAt: unknown; finishedAt: unknown }>(op: T) {
  return { ...op, createdAt: iso(op.createdAt)!, startedAt: iso(op.startedAt), finishedAt: iso(op.finishedAt) };
}

function normalizeInstance(row: Record<string, unknown>): InstanceSummary {
  const lastOperation = row.lastOperation as Parameters<typeof normalizeOperation>[0] | null;
  return {
    ...(row as unknown as InstanceSummary),
    createdAt: iso(row.createdAt)!,
    lastObservedAt: iso(row.lastObservedAt),
    lastOperation: lastOperation ? (normalizeOperation(lastOperation) as InstanceSummary["lastOperation"]) : null,
  };
}

export interface Cursor {
  readonly createdAt: string;
  readonly id: string;
}

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify([cursor.createdAt, cursor.id])).toString("base64url");
}

const PG_TIMESTAMP = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:?\d{2})?|Z)$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID.test(value);
}

export function decodeCursor(value: string): Cursor | undefined {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString());
    if (!Array.isArray(parsed) || parsed.length !== 2) return undefined;
    const [createdAt, id] = parsed as [unknown, unknown];
    if (typeof createdAt !== "string" || typeof id !== "string" || !isUuid(id) || !PG_TIMESTAMP.test(createdAt)) return undefined;
    return { createdAt, id };
  } catch {
    return undefined;
  }
}

export interface ListInstancesQuery {
  readonly organizationId: string;
  readonly limit: number;
  readonly cursor?: Cursor | undefined;
  readonly state?: ObservedState | undefined;
  readonly search?: string | undefined;
}

export function createInventory(pool: pg.Pool) {
  return {
    async listInstances(query: ListInstancesQuery) {
      const search = query.search ? `%${query.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
      const { rows } = await pool.query(
        `select ${INSTANCE_COLUMNS}, i.created_at::text as "cursorAt" ${INSTANCE_FROM}
          where i.organization_id = $1 and i.deleted_at is null
            and ($2::text is null or i.observed_state = $2)
            and ($3::text is null or i.name ilike $3 or i.slug ilike $3)
            and ($4::timestamptz is null or (i.created_at, i.id) < ($4::timestamptz, $5::uuid))
          order by i.created_at desc, i.id desc
          limit $6`,
        [query.organizationId, query.state ?? null, search, query.cursor?.createdAt ?? null, query.cursor?.id ?? null, query.limit + 1],
      );
      const pageRows = rows.slice(0, query.limit);
      const page = pageRows.map((row: Record<string, unknown>) => {
        const rest = { ...row };
        delete rest.cursorAt;
        return normalizeInstance(rest);
      });
      // Full-precision PostgreSQL timestamp text, so rows created within the same millisecond are not skipped.
      const last = pageRows.at(-1);
      const nextCursor = rows.length > query.limit && last ? encodeCursor({ createdAt: last.cursorAt, id: last.id }) : null;

      const { rows: countRows } = await pool.query<{ state: ObservedState; n: number }>(
        `select observed_state as state, count(*)::int as n from instances
          where organization_id = $1 and deleted_at is null group by observed_state`,
        [query.organizationId],
      );
      const counts: Partial<Record<ObservedState, number>> = {};
      let total = 0;
      for (const row of countRows) {
        counts[row.state] = row.n;
        total += row.n;
      }
      return { data: page, meta: { nextCursor, counts, total } };
    },

    async getInstance(organizationId: string, id: string): Promise<InstanceDetail | undefined> {
      if (!isUuid(id)) return undefined;
      const { rows } = await pool.query(
        `select ${INSTANCE_COLUMNS},
                json_build_object(
                  'cpuRequestM', r.cpu_request_m, 'cpuLimitM', r.cpu_limit_m, 'ramRequestMib', r.ram_request_mib,
                  'ramLimitMib', r.ram_limit_mib, 'storageGib', r.storage_gib, 'authStorageMib', r.auth_storage_mib,
                  'captureStorageGib', r.capture_storage_gib
                ) as resources
           ${INSTANCE_FROM}
          where i.organization_id = $1 and i.id = $2 and i.deleted_at is null`,
        [organizationId, id],
      );
      const row = rows[0];
      if (!row) return undefined;
      const { rows: operations } = await pool.query(
        `select ${OPERATION_COLUMNS} from operations o join instances i on i.id = o.instance_id
          where i.organization_id = $1 and o.instance_id = $2 order by o.created_at desc, o.id desc limit 20`,
        [organizationId, id],
      );
      const { rows: revisions } = await pool.query(
        `select generation, desired_state as "desiredState", profile, cpu_request_m as "cpuRequestM", cpu_limit_m as "cpuLimitM",
                ram_request_mib as "ramRequestMib", ram_limit_mib as "ramLimitMib", operation_id as "operationId",
                actor_id as actor, created_at as "createdAt"
           from instance_revisions where instance_id = $1 order by generation desc limit 20`,
        [id],
      );
      return {
        ...normalizeInstance(row),
        resources: row.resources,
        operations: operations.map((op) => normalizeOperation(op) as OperationSummary),
        revisions: revisions.map((rev) => ({ ...rev, createdAt: iso(rev.createdAt)! })),
      };
    },

    async listOperations(organizationId: string, limit: number): Promise<OperationSummary[]> {
      const { rows } = await pool.query(
        `select ${OPERATION_COLUMNS} from operations o join instances i on i.id = o.instance_id
          where i.organization_id = $1 order by o.created_at desc, o.id desc limit $2`,
        [organizationId, limit],
      );
      return rows.map((op) => normalizeOperation(op) as OperationSummary);
    },

    async getOperation(organizationId: string, id: string): Promise<OperationSummary | undefined> {
      if (!isUuid(id)) return undefined;
      const { rows } = await pool.query(
        `select ${OPERATION_COLUMNS} from operations o join instances i on i.id = o.instance_id
          where i.organization_id = $1 and o.id = $2`,
        [organizationId, id],
      );
      return rows[0] ? (normalizeOperation(rows[0]) as OperationSummary) : undefined;
    },

    /** Organization-scoped entries plus anonymous sign-in failures, which belong to no organization. */
    async listAudit(organizationId: string, limit: number) {
      const { rows } = await pool.query(
        `select a.id, a.actor, u.email as "actorEmail", a.action, a.outcome, a.target_type as "targetType",
                a.target_id as "targetId", a.ip_address as "ipAddress", a.created_at as "createdAt"
           from audit_logs a
           left join users u on a.actor = 'user:' || u.id::text
          where a.organization_id = $1 or a.organization_id is null
          order by a.created_at desc, a.id desc limit $2`,
        [organizationId, limit],
      );
      return rows.map((row) => ({ ...row, createdAt: iso(row.createdAt) }));
    },
  };
}

export type Inventory = ReturnType<typeof createInventory>;
