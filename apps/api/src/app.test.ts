/**
 * API tests against a throwaway PostgreSQL database (created, migrated and dropped per run).
 * They need DATABASE_URL, which `pnpm test` reads from .env; skipped when it is not set.
 */
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createMemoryRateLimiter, type RateLimiter } from "../../../packages/auth/src/rate-limit.js";
import { createAuthStore, DEFAULT_SESSION_POLICY, SetupAlreadyCompleteError } from "../../../packages/auth/src/store.js";
import { createTestDatabase } from "../../../packages/database/src/testing.js";
import { createClusterHealthReader } from "../../../packages/kubernetes/src/health.js";
import {
  LogTargetNotFoundError,
  NoPreviousLogsError,
  type InstanceObserver,
  type InstanceStatusSnapshot,
} from "../../../packages/kubernetes/src/observer.js";
import { instanceStatus, logSnapshot } from "../../../packages/shared/src/api.js";
import type { ClusterHealth } from "../../../packages/shared/src/cluster.js";
import { openclaw_2026_10_34 } from "../../../packages/openclaw-sdk/src/catalog.js";
import { resourceProfiles } from "../../../packages/kubernetes/src/templates/profiles.js";
import { loadCredentialKey } from "../../../packages/provisioning/src/credentials.js";
import { createPostgresStore } from "../../../packages/provisioning/src/postgres-store.js";
import { createApp } from "./app.js";
import type { ApiConfig } from "./config.js";
import type { ObserveLimits } from "./routes/observe.js";

const ORIGIN = "http://127.0.0.1:5173";
const EMAIL = "admin@example.test";
const PASSWORD = "test-only password 1";
const NEW_PASSWORD = "a brand new password";
const credentialKey = loadCredentialKey({ ENTRO_CREDENTIAL_KEY: randomBytes(32).toString("base64") })!;
const config: ApiConfig = { allowedOrigins: [ORIGIN], secureCookies: false, session: DEFAULT_SESSION_POLICY };

interface Session {
  readonly cookie: string;
  readonly csrf: string;
}

describe.skipIf(!process.env.DATABASE_URL)("EntroPanel API", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let limiter: RateLimiter;
  let app: ReturnType<typeof createApp>;
  let readCluster: () => Promise<ClusterHealth>;
  let admin: Session;

  function build(overrides: Partial<Parameters<typeof createApp>[0]> = {}) {
    return createApp({
      pool,
      readCluster: () => readCluster(),
      rateLimiter: limiter,
      config,
      clientIp: () => "203.0.113.7",
      log: () => undefined,
      credentialKey,
      ...overrides,
    });
  }

  async function call(
    method: string,
    path: string,
    options: {
      session?: Session | undefined;
      body?: unknown;
      origin?: string | null;
      csrf?: string | null;
      headers?: Record<string, string>;
    } = {},
    target = app,
  ) {
    const headers: Record<string, string> = { ...options.headers };
    if (options.session) headers.Cookie = options.session.cookie;
    const csrf = options.csrf === undefined ? options.session?.csrf : options.csrf;
    if (csrf) headers["X-CSRF-Token"] = csrf;
    const origin = options.origin === undefined ? ORIGIN : options.origin;
    if (origin && method !== "GET") headers.Origin = origin;
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    return target.request(path, {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
  }

  async function sessionFrom(response: Response): Promise<Session> {
    const cookie = (response.headers.get("Set-Cookie") ?? "").split(";")[0]!;
    const body = (await response.json()) as { data: { csrfToken: string } };
    return { cookie, csrf: body.data.csrfToken };
  }

  function login(email = EMAIL, password = PASSWORD) {
    return call("POST", "/api/v1/auth/login", { body: { email, password } });
  }

  async function json<T>(response: Response | Promise<Response>): Promise<T> {
    return (await (await response).json()) as T;
  }

  beforeAll(async () => {
    database = await createTestDatabase(process.env.DATABASE_URL!);
    pool = database.pool;
  }, 60_000);

  afterAll(async () => {
    await database?.drop();
  });

  beforeEach(() => {
    limiter = createMemoryRateLimiter();
    readCluster = createClusterHealthReader();
    app = build();
  });

  describe("first admin setup", () => {
    it("requires a session everywhere except the public routes", async () => {
      expect((await call("GET", "/api/v1/health")).status).toBe(200);
      for (const path of ["/api/v1/instances", "/api/v1/clusters/primary/health", "/api/v1/auth/me", "/api/v1/audit-logs", "/api/v1/unknown"]) {
        const response = await call("GET", path);
        expect(response.status, path).toBe(401);
        expect(await response.json()).toMatchObject({ error: { code: "UNAUTHENTICATED" } });
      }
      expect(await json(call("GET", "/api/v1/setup/status"))).toEqual({ data: { setupRequired: true } });
    });

    it("rejects wrong codes and weak passwords, then creates the admin once with a valid code", async () => {
      const store = createAuthStore(pool);
      const { code } = await store.issueSetupCode(60_000);
      const body = { setupCode: code, email: EMAIL, password: PASSWORD };

      const wrong = await call("POST", "/api/v1/setup", { body: { ...body, setupCode: "AAAA-AAAA-AAAA-AAAA-AAAA" } });
      expect(wrong.status).toBe(400);
      expect(await wrong.json()).toMatchObject({ error: { code: "INVALID_SETUP_CODE" } });

      const weak = await call("POST", "/api/v1/setup", { body: { ...body, password: "short" } });
      expect(await weak.json()).toMatchObject({ error: { fields: { password: expect.any(String) } } });

      expect((await call("POST", "/api/v1/setup", { body, origin: null })).status).toBe(403);
      expect((await call("POST", "/api/v1/setup", { body, origin: "https://evil.example" })).status).toBe(403);

      const created = await call("POST", "/api/v1/setup", { body: { ...body, setupCode: code.toLowerCase() } });
      expect(created.status).toBe(201);
      const cookie = created.headers.get("Set-Cookie")!;
      expect(cookie).toMatch(/^entro_session=[A-Za-z0-9_-]{43};/);
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("SameSite=Strict");
      expect(cookie).toContain("Path=/");
      admin = await sessionFrom(created);

      expect((await call("POST", "/api/v1/setup", { body })).status).toBe(409);
      expect(await json(call("GET", "/api/v1/setup/status"))).toEqual({ data: { setupRequired: false } });
      await expect(store.issueSetupCode(60_000)).rejects.toBeInstanceOf(SetupAlreadyCompleteError);
    });

    it("stores only an Argon2id hash of the password and a hash of the session token", async () => {
      const { rows } = await pool.query("select password_hash from users where email = $1", [EMAIL]);
      expect(rows[0].password_hash).toMatch(/^\$argon2id\$/);
      const token = admin.cookie.split("=")[1]!;
      const { rows: sessions } = await pool.query<{ token_hash: string }>("select token_hash from sessions");
      expect(sessions.map((s) => s.token_hash)).not.toContain(token);
    });
  });

  describe("sessions", () => {
    it("returns the identity and CSRF token for a valid session", async () => {
      const response = await call("GET", "/api/v1/auth/me", { session: admin });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        data: { user: { email: EMAIL, role: "PLATFORM_ADMIN" }, csrfToken: admin.csrf },
      });
    });

    it("gives the same answer for unknown emails and wrong passwords", async () => {
      const unknown = await login("nobody@example.test");
      const wrong = await login(EMAIL, "wrong password value");
      expect(unknown.status).toBe(401);
      expect(wrong.status).toBe(401);
      expect(await unknown.json()).toEqual(await wrong.json());
      expect(unknown.headers.get("Set-Cookie")).toBeNull();
    });

    it("locks an account after 5 failures, even for the right password", async () => {
      for (let i = 0; i < 5; i++) expect((await login(EMAIL, `wrong password ${i}`)).status).toBe(401);
      const locked = await login();
      expect(locked.status).toBe(429);
      expect(Number(locked.headers.get("Retry-After"))).toBeGreaterThan(0);
    });

    it("limits attempts per client address across accounts", async () => {
      for (let i = 0; i < 30; i++) await login(`user${i}@example.test`, "wrong password value");
      expect((await login()).status).toBe(429);
    });

    it("fails closed when the rate limiter is unavailable", async () => {
      const down = () => Promise.reject(new Error("redis down"));
      const broken: RateLimiter = { hit: down, peek: down, reset: down };
      const response = await call("POST", "/api/v1/auth/login", { body: { email: EMAIL, password: PASSWORD } }, build({ rateLimiter: broken }));
      expect(response.status).toBe(503);
    });

    it("rotates the session on sign-in and revokes it on sign-out", async () => {
      const first = await sessionFrom(await login());
      const second = await sessionFrom(
        await call("POST", "/api/v1/auth/login", { body: { email: EMAIL, password: PASSWORD }, headers: { Cookie: first.cookie } }),
      );
      expect(second.cookie).not.toBe(first.cookie);
      expect(second.csrf).not.toBe(first.csrf);
      expect((await call("GET", "/api/v1/auth/me", { session: first })).status).toBe(401);
      expect((await call("GET", "/api/v1/auth/me", { session: second })).status).toBe(200);

      const out = await call("POST", "/api/v1/auth/logout", { session: second });
      expect(out.status).toBe(204);
      expect(out.headers.get("Set-Cookie")).toMatch(/^entro_session=;.*Max-Age=0/);
      expect((await call("GET", "/api/v1/auth/me", { session: second })).status).toBe(401);
    });

    it("expires idle and over-age sessions", async () => {
      const byToken = "token_hash = encode(sha256($1::text::bytea), 'hex')";
      const idle = await sessionFrom(await login());
      await pool.query(`update sessions set idle_expires_at = now() - interval '1 second' where ${byToken}`, [idle.cookie.split("=")[1]]);
      expect((await call("GET", "/api/v1/auth/me", { session: idle })).status).toBe(401);

      const old = await sessionFrom(await login());
      await pool.query(`update sessions set expires_at = now() - interval '1 second' where ${byToken}`, [old.cookie.split("=")[1]]);
      expect((await call("GET", "/api/v1/auth/me", { session: old })).status).toBe(401);
    });

    it("rejects sessions of disabled users", async () => {
      const session = await sessionFrom(await login());
      await pool.query("update users set status = 'DISABLED' where email = $1", [EMAIL]);
      try {
        expect((await call("GET", "/api/v1/auth/me", { session })).status).toBe(401);
        expect((await login()).status).toBe(401);
      } finally {
        await pool.query("update users set status = 'ACTIVE' where email = $1", [EMAIL]);
      }
    });

    it("uses a __Host- Secure cookie when secure cookies are on", async () => {
      const secure = build({ config: { ...config, secureCookies: true } });
      const response = await call("POST", "/api/v1/auth/login", { body: { email: EMAIL, password: PASSWORD } }, secure);
      const cookie = response.headers.get("Set-Cookie")!;
      expect(cookie).toMatch(/^__Host-entro_session=/);
      expect(cookie).toContain("Secure");
    });
  });

  describe("CSRF protection", () => {
    beforeEach(async () => {
      admin = await sessionFrom(await login());
    });

    it("requires the session's CSRF token and an allowed Origin on mutations", async () => {
      const body = { name: "csrf-check", profile: "small" };
      const headers = { "Idempotency-Key": "csrf-check-key" };
      expect((await call("POST", "/api/v1/instances", { session: admin, body, headers, csrf: null })).status).toBe(403);
      expect((await call("POST", "/api/v1/instances", { session: admin, body, headers, csrf: "forged" })).status).toBe(403);
      expect((await call("POST", "/api/v1/instances", { session: admin, body, headers, origin: "https://evil.example" })).status).toBe(403);
      expect((await call("POST", "/api/v1/instances", { session: admin, body, headers, origin: null })).status).toBe(403);
      const { rows } = await pool.query("select count(*)::int as n from instances");
      expect(rows[0].n).toBe(0);
    });

    it("rejects a CSRF token from another session", async () => {
      const other = await sessionFrom(await login());
      const response = await call("POST", "/api/v1/auth/password", {
        session: admin,
        csrf: other.csrf,
        body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
      });
      expect(response.status).toBe(403);
    });

    it("refuses oversized bodies", async () => {
      const response = await call("POST", "/api/v1/auth/login", { body: { email: EMAIL, password: "x".repeat(40_000) } });
      expect(response.status).toBe(413);
    });
  });

  describe("inventory", () => {
    beforeEach(async () => {
      admin = await sessionFrom(await login());
    });

    it("creates instances idempotently through the API", async () => {
      const body = { name: "API One", profile: "small" };
      const headers = { "Idempotency-Key": "api-one-request" };
      const created = await call("POST", "/api/v1/instances", { session: admin, body, headers });
      expect(created.status).toBe(202);
      const first = (await json<{ data: { instanceId: string; operationId: string; replayed: boolean } }>(created)).data;
      expect(first.replayed).toBe(false);

      const replay = await json<{ data: unknown }>(call("POST", "/api/v1/instances", { session: admin, body, headers }));
      expect(replay.data).toEqual({ ...first, replayed: true });

      const conflict = await call("POST", "/api/v1/instances", { session: admin, body: { ...body, profile: "standard" }, headers });
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ error: { code: "IDEMPOTENCY_CONFLICT" } });

      const taken = await call("POST", "/api/v1/instances", { session: admin, body, headers: { "Idempotency-Key": "api-one-again" } });
      expect(await taken.json()).toMatchObject({ error: { code: "NAME_TAKEN" } });

      expect((await call("POST", "/api/v1/instances", { session: admin, body })).status).toBe(400);
      const badProfile = await call("POST", "/api/v1/instances", {
        session: admin,
        body: { name: "x", profile: "tiny" },
        headers: { "Idempotency-Key": "bad-profile" },
      });
      expect(badProfile.status).toBe(400);

      const { rows } = await pool.query("select actor_id from operations where id = $1", [first.operationId]);
      expect(rows[0].actor_id).toMatch(/^user:[0-9a-f-]{36}$/);
    });

    it("lists instances with counts and stable cursor pagination", async () => {
      for (const name of ["API Two", "API Three"]) {
        await call("POST", "/api/v1/instances", {
          session: admin,
          body: { name, profile: "small" },
          headers: { "Idempotency-Key": `${name.replace(" ", "-")}-key` },
        });
      }
      type Page = {
        data: { name: string; observedState: string; lastOperation: { status: string } }[];
        meta: { nextCursor: string | null; counts: Record<string, number>; total: number };
      };
      const page1 = await json<Page>(call("GET", "/api/v1/instances?limit=2", { session: admin }));
      expect(page1.data.map((i) => i.name)).toEqual(["API Three", "API Two"]);
      expect(page1.data[0]).toMatchObject({ observedState: "PENDING", lastOperation: { status: "QUEUED" } });
      expect(page1.meta).toMatchObject({ counts: { PENDING: 3 }, total: 3 });

      const page2 = await json<Page>(call("GET", `/api/v1/instances?limit=2&cursor=${page1.meta.nextCursor}`, { session: admin }));
      expect(page2.data.map((i) => i.name)).toEqual(["API One"]);
      expect(page2.meta.nextCursor).toBeNull();

      const searched = await json<Page>(call("GET", "/api/v1/instances?q=two", { session: admin }));
      expect(searched.data.map((i) => i.name)).toEqual(["API Two"]);
      const filtered = await json<Page>(call("GET", "/api/v1/instances?state=RUNNING", { session: admin }));
      expect(filtered.data).toEqual([]);

      for (const query of ["limit=0", "limit=101", "cursor=garbage", "state=BOGUS"]) {
        expect((await call("GET", `/api/v1/instances?${query}`, { session: admin })).status, query).toBe(400);
      }
    });

    it("returns instance and operation details, and 404 for unknown or malformed IDs", async () => {
      const list = await json<{ data: { id: string }[] }>(call("GET", "/api/v1/instances?q=one", { session: admin }));
      const id = list.data[0]!.id;
      const detail = await json<{ data: { resources: { ramRequestMib: number }; operations: { id: string }[] } }>(
        call("GET", `/api/v1/instances/${id}`, { session: admin }),
      );
      expect(detail.data.resources.ramRequestMib).toBe(1536);
      expect(detail.data.operations).toHaveLength(1);

      const operation = await call("GET", `/api/v1/operations/${detail.data.operations[0]!.id}`, { session: admin });
      expect(await operation.json()).toMatchObject({ data: { type: "CREATE", instanceName: "API One" } });
      const recent = await json<{ data: unknown[] }>(call("GET", "/api/v1/operations?limit=5", { session: admin }));
      expect(recent.data).toHaveLength(3);

      for (const path of [
        "/api/v1/instances/00000000-0000-4000-8000-000000000000",
        "/api/v1/instances/not-a-uuid",
        "/api/v1/operations/not-a-uuid",
      ]) {
        expect((await call("GET", path, { session: admin })).status, path).toBe(404);
      }
    });

    it("hides instances that belong to another organization", async () => {
      const list = await json<{ data: { id: string }[] }>(call("GET", "/api/v1/instances?q=one", { session: admin }));
      const id = list.data[0]!.id;
      await pool.query("insert into organizations (id, name, slug) values ('00000000-0000-4000-8000-000000000002', 'Other', 'other')");
      await pool.query("update instances set organization_id = '00000000-0000-4000-8000-000000000002' where id = $1", [id]);
      try {
        expect((await call("GET", `/api/v1/instances/${id}`, { session: admin })).status).toBe(404);
        const after = await json<{ data: { id: string }[]; meta: { total: number } }>(call("GET", "/api/v1/instances", { session: admin }));
        expect(after.data.map((i) => i.id)).not.toContain(id);
        expect(after.meta.total).toBe(2);
      } finally {
        await pool.query("update instances set organization_id = '00000000-0000-4000-8000-000000000001' where id = $1", [id]);
      }
    });

    it("lists approved runtimes with only the profiles that fit them", async () => {
      const response = await json<{ data: { version: string; profiles: { name: string }[] }[] }>(
        call("GET", "/api/v1/runtime-versions", { session: admin }),
      );
      expect(response.data[0]).toMatchObject({ version: "2026.10.34" });
      expect(response.data[0]!.profiles.map((p) => p.name)).toEqual(["small", "standard", "heavy"]);
    });
  });

  describe("lifecycle", () => {
    type Accepted = { data: { instanceId: string; operationId: string; replayed: boolean } };
    type Detail = {
      data: {
        desiredState: string;
        generation: number;
        dataRetained: boolean;
        profile: string;
        resources: { ramRequestMib: number; storageGib: number };
        revisions: { generation: number; desiredState: string; profile: string; operationId: string | null }[];
      };
    };
    let key = 0;
    const nextKey = () => ({ "Idempotency-Key": `lifecycle-key-${++key}` });

    beforeEach(async () => {
      admin = await sessionFrom(await login());
    });

    /** Stands in for the worker: finishes the active operation with the given result. */
    async function settle(instanceId: string, observed: string, extra: { retained?: boolean; purged?: boolean } = {}) {
      await pool.query("update operations set status = 'SUCCEEDED', finished_at = now() where instance_id = $1 and status in ('QUEUED', 'RUNNING')", [
        instanceId,
      ]);
      await pool.query(
        `update instances set observed_state = $2, observed_generation = generation, initialized_at = coalesce(initialized_at, now()),
                data_retained_at = case when $3 then now() else data_retained_at end,
                deleted_at = case when $4 then now() else deleted_at end
          where id = $1`,
        [instanceId, observed, extra.retained ?? false, extra.purged ?? false],
      );
    }

    async function createInstance(name: string) {
      const created = await json<Accepted>(call("POST", "/api/v1/instances", { session: admin, body: { name, profile: "small" }, headers: nextKey() }));
      return created.data.instanceId;
    }

    const action = (id: string, kind: string, headers: Record<string, string> = nextKey()) =>
      call("POST", `/api/v1/instances/${id}/actions/${kind}`, { session: admin, headers });
    const detail = (id: string) => json<Detail>(call("GET", `/api/v1/instances/${id}`, { session: admin }));

    it("stops, starts, restarts and resizes an instance, one operation at a time", async () => {
      const id = await createInstance("Life One");
      // Nothing but delete works before the instance was ever initialized.
      expect(await (await action(id, "stop")).json()).toMatchObject({ error: { code: "INVALID_STATE" } });
      await settle(id, "RUNNING");

      expect(await (await action(id, "start")).json()).toMatchObject({ error: { code: "INVALID_STATE" } });
      expect((await call("POST", `/api/v1/instances/${id}/actions/stop`, { session: admin })).status).toBe(400);
      expect((await call("POST", `/api/v1/instances/${id}/actions/stop`, { session: admin, csrf: null, headers: nextKey() })).status).toBe(403);

      const stopKey = nextKey();
      const stop = await action(id, "stop", stopKey);
      expect(stop.status).toBe(202);
      const stopped = (await json<Accepted>(stop)).data;
      expect((await json<Accepted>(action(id, "stop", stopKey))).data).toEqual({ ...stopped, replayed: true });
      // Different action, same key: a new request, rejected because one is already running.
      const busy = await call("PATCH", `/api/v1/instances/${id}`, { session: admin, body: { profile: "standard" }, headers: nextKey() });
      expect(busy.status).toBe(409);
      expect(await busy.json()).toMatchObject({ error: { code: "OPERATION_IN_PROGRESS" } });

      let current = await detail(id);
      expect(current.data).toMatchObject({ desiredState: "STOPPED", generation: 2 });
      expect(current.data.revisions.map((r) => [r.generation, r.desiredState])).toEqual([[2, "STOPPED"], [1, "RUNNING"]]);
      expect(current.data.revisions[0]!.operationId).toBe(stopped.operationId);

      await settle(id, "STOPPED");
      expect(await (await action(id, "restart")).json()).toMatchObject({ error: { code: "INVALID_STATE" } });
      expect((await action(id, "start")).status).toBe(202);
      await settle(id, "RUNNING");
      expect((await action(id, "restart")).status).toBe(202);
      await settle(id, "RUNNING");

      for (const body of [{ profile: "tiny" }, { profile: "standard", storageGib: 50 }, {}]) {
        const bad = await call("PATCH", `/api/v1/instances/${id}`, { session: admin, body, headers: nextKey() });
        expect(bad.status, JSON.stringify(body)).toBe(400);
      }
      const resize = await call("PATCH", `/api/v1/instances/${id}`, { session: admin, body: { profile: "standard" }, headers: nextKey() });
      expect(resize.status).toBe(202);
      current = await detail(id);
      expect(current.data).toMatchObject({ desiredState: "RUNNING", generation: 5, profile: "standard" });
      expect(current.data.resources).toMatchObject({ ramRequestMib: 2048, storageGib: 5 });
      await settle(id, "RUNNING");
      const same = await call("PATCH", `/api/v1/instances/${id}`, { session: admin, body: { profile: "standard" }, headers: nextKey() });
      expect(await same.json()).toMatchObject({ error: { code: "INVALID_STATE" } });

      const { rows } = await pool.query<{ type: string; params_json: unknown }>(
        "select type, params_json from operations where instance_id = $1 order by created_at",
        [id],
      );
      expect(rows.map((r) => r.type)).toEqual(["CREATE", "STOP", "START", "RESTART", "UPDATE"]);
      const audit = await pool.query<{ action: string; outcome: string }>(
        "select action, outcome from audit_logs where target_id = $1 and action <> 'instance.create' order by created_at",
        [id],
      );
      expect(audit.rows).toContainEqual({ action: "instance.stop", outcome: "SUCCESS" });
      expect(audit.rows).toContainEqual({ action: "instance.start", outcome: "DENIED" });
      expect(audit.rows).toContainEqual({ action: "instance.update", outcome: "SUCCESS" });
      // The replayed stop request was not audited twice.
      expect(audit.rows.filter((r) => r.action === "instance.stop" && r.outcome === "SUCCESS")).toHaveLength(1);
    });

    it("deletes with a typed confirmation, keeping data or purging it", async () => {
      const id = await createInstance("Life Two");
      await settle(id, "RUNNING");
      const del = (body: unknown) => call("DELETE", `/api/v1/instances/${id}`, { session: admin, body, headers: nextKey() });

      expect((await del({ confirmName: "life two", mode: "purge" })).status).toBe(400);
      expect((await del({ confirmName: "Life Two", mode: "everything" })).status).toBe(400);
      expect((await del({ mode: "purge" })).status).toBe(400);

      expect((await del({ confirmName: "Life Two", mode: "retain" })).status).toBe(202);
      let current = await detail(id);
      expect(current.data).toMatchObject({ desiredState: "DELETED", dataRetained: false });
      await settle(id, "DELETED", { retained: true });
      current = await detail(id);
      expect(current.data).toMatchObject({ desiredState: "DELETED", dataRetained: true });
      const listed = await json<{ data: { id: string; dataRetained: boolean }[] }>(call("GET", "/api/v1/instances?q=life%20two", { session: admin }));
      expect(listed.data).toEqual([expect.objectContaining({ id, dataRetained: true })]);

      expect(await (await action(id, "start")).json()).toMatchObject({ error: { code: "INVALID_STATE" } });
      expect(await (await del({ confirmName: "Life Two", mode: "retain" })).json()).toMatchObject({ error: { code: "INVALID_STATE" } });
      expect((await del({ confirmName: "Life Two", mode: "purge" })).status).toBe(202);
      await settle(id, "DELETED", { purged: true });
      expect((await call("GET", `/api/v1/instances/${id}`, { session: admin })).status).toBe(404);
      expect((await del({ confirmName: "Life Two", mode: "purge" })).status).toBe(404);

      // The name is free again once purged.
      expect((await call("POST", "/api/v1/instances", { session: admin, body: { name: "Life Two", profile: "small" }, headers: nextKey() })).status).toBe(202);
      const { rows } = await pool.query("select params_json from operations where instance_id = $1 and type = 'DELETE' order by created_at", [id]);
      expect(rows.map((r) => r.params_json)).toEqual([{ deleteMode: "RETAIN" }, { deleteMode: "PURGE" }]);
    });

    it("retries only the latest failed operation, idempotently", async () => {
      const id = await createInstance("Life Three");
      const { rows } = await pool.query<{ id: string }>("select id from operations where instance_id = $1", [id]);
      const failedId = rows[0]!.id;
      const retry = (opId: string, headers: Record<string, string> = nextKey()) =>
        call("POST", `/api/v1/operations/${opId}/retry`, { session: admin, headers });

      expect(await (await retry(failedId)).json()).toMatchObject({ error: { code: "INVALID_STATE" } });
      await pool.query("update operations set status = 'FAILED', error_code = 'GATEWAY_TIMEOUT', finished_at = now() where id = $1", [failedId]);
      await pool.query("update instances set observed_state = 'FAILED' where id = $1", [id]);

      expect((await call("POST", `/api/v1/operations/${failedId}/retry`, { session: admin })).status).toBe(400);
      const retryKey = nextKey();
      const first = await retry(failedId, retryKey);
      expect(first.status).toBe(202);
      const accepted = (await json<Accepted>(first)).data;
      expect(accepted.operationId).not.toBe(failedId);
      expect((await json<Accepted>(retry(failedId, retryKey))).data).toEqual({ ...accepted, replayed: true });

      const { rows: ops } = await pool.query<{ type: string; status: string; target_generation: number; params_json: unknown }>(
        "select type, status, target_generation, params_json from operations where id = $1",
        [accepted.operationId],
      );
      expect(ops[0]).toEqual({ type: "CREATE", status: "QUEUED", target_generation: 1, params_json: { retryOf: failedId } });
      const outbox = await pool.query("select 1 from outbox_events where operation_id = $1", [accepted.operationId]);
      expect(outbox.rowCount).toBe(1);

      // The failed operation is no longer the latest one, so it can't be retried twice.
      expect(await (await retry(failedId)).json()).toMatchObject({ error: { code: "INVALID_STATE" } });
      expect((await retry("00000000-0000-4000-8000-000000000000")).status).toBe(404);
      expect((await retry("not-a-uuid")).status).toBe(404);
    });

    it("hides other organizations' instances from lifecycle actions", async () => {
      const id = await createInstance("Life Four");
      await settle(id, "RUNNING");
      await pool.query(
        "insert into organizations (id, name, slug) values ('00000000-0000-4000-8000-000000000003', 'Third', 'third') on conflict do nothing",
      );
      await pool.query("update instances set organization_id = '00000000-0000-4000-8000-000000000003' where id = $1", [id]);
      expect((await action(id, "stop")).status).toBe(404);
      const del = await call("DELETE", `/api/v1/instances/${id}`, { session: admin, body: { confirmName: "Life Four", mode: "purge" }, headers: nextKey() });
      expect(del.status).toBe(404);
      const { rows } = await pool.query<{ id: string }>("select id from operations where instance_id = $1", [id]);
      expect((await call("POST", `/api/v1/operations/${rows[0]!.id}/retry`, { session: admin, headers: nextKey() })).status).toBe(404);
      expect((await action("not-a-uuid", "stop")).status).toBe(404);
    });
  });

  describe("model configuration", () => {
    type Accepted = { data: { instanceId: string; operationId: string; replayed: boolean } };
    type ConfigView = {
      data: {
        revision: number;
        status: string;
        primaryModel: string | null;
        providers: { id: string; credential: null | { version: number; applied: boolean; removing: boolean } }[];
      };
    };
    // Test-only fake keys, generated per run. Each must never show up anywhere but the staged ciphertext.
    const ANTHROPIC = `sk-ant-test-${randomBytes(12).toString("hex")}`;
    const OPENAI = `sk-test-${randomBytes(12).toString("hex")}`;
    let instanceId = "";
    let key = 0;
    const nextKey = () => ({ "Idempotency-Key": `config-key-${++key}` });
    const store = () => createPostgresStore(pool, { credentialKey });

    beforeEach(async () => {
      admin = await sessionFrom(await login());
    });

    const view = (id = instanceId) => json<ConfigView>(call("GET", `/api/v1/instances/${id}/config`, { session: admin }));
    const patch = (body: unknown, headers = nextKey()) => call("PATCH", `/api/v1/instances/${instanceId}/config`, { session: admin, body, headers });

    /** Runs the worker's bookkeeping for an operation without a cluster: claim, then succeed or fail. */
    async function finish(operationId: string, outcome: "succeed" | "fail" = "succeed") {
      const s = store();
      const claimed = await s.claim(operationId, "test-worker", 60_000);
      if (!claimed) throw new Error("operation was not claimable");
      if (outcome === "succeed") await s.succeed(operationId, "test-worker", { observedState: "RUNNING" });
      else await s.fail(operationId, "test-worker", { code: "CONFIG_REJECTED", summary: "rejected", retryable: false } as never);
      return claimed;
    }

    async function leaks(secret: string) {
      const { rows } = await pool.query<{ n: number }>(
        `select (select count(*) from operations where params_json::text like $1 or request_hash like $1)
              + (select count(*) from audit_logs where metadata_json::text like $1)
              + (select count(*) from outbox_events where payload_json::text like $1)
              + (select count(*) from instance_configs where desired_config_json::text like $1)
              + (select count(*) from instance_secrets where secret_ref like $1)
              + (select count(*) from credential_staging where position(convert_to($2, 'UTF8') in coalesce(encrypted_payload, ''::bytea)) > 0) as n`,
        [`%${secret}%`, secret],
      );
      return Number(rows[0]!.n);
    }

    it("shows every approved provider and no config before the first change", async () => {
      const created = await json<Accepted>(call("POST", "/api/v1/instances", { session: admin, body: { name: "Config One", profile: "small" }, headers: nextKey() }));
      instanceId = created.data.instanceId;
      const initial = await view();
      expect(initial.data).toMatchObject({ revision: 0, status: "NONE", primaryModel: null });
      expect(initial.data.providers.map((p) => p.id).sort()).toEqual(["anthropic", "deepseek", "google", "openai", "openrouter"]);
      expect(initial.data.providers.every((p) => p.credential === null)).toBe(true);
      expect((await call("GET", "/api/v1/instances/00000000-0000-4000-8000-000000000000/config", { session: admin })).status).toBe(404);

      // Configuration needs an initialized instance.
      const early = await patch({ expectedRevision: 0, primaryModel: "anthropic/claude-sonnet-4-6", credentials: { anthropic: ANTHROPIC } });
      expect(await early.json()).toMatchObject({ error: { code: "INVALID_STATE" } });
      await finish(created.data.operationId);
      await pool.query("update instances set initialized_at = now() where id = $1", [instanceId]);
    });

    it("accepts a key write-only, stages it encrypted and keeps it out of every table and response", async () => {
      const headers = nextKey();
      const body = { expectedRevision: 0, primaryModel: "anthropic/claude-sonnet-4-6", credentials: { anthropic: ANTHROPIC } };
      const response = await patch(body, headers);
      expect(response.status).toBe(202);
      const text = await response.text();
      expect(text).not.toContain(ANTHROPIC);
      const accepted = (JSON.parse(text) as Accepted).data;
      expect((await json<Accepted>(patch(body, headers))).data).toEqual({ ...accepted, replayed: true });

      const current = await view();
      expect(JSON.stringify(current)).not.toContain(ANTHROPIC);
      expect(current.data).toMatchObject({ revision: 1, status: "PENDING", primaryModel: "anthropic/claude-sonnet-4-6" });
      expect(current.data.providers.find((p) => p.id === "anthropic")!.credential).toMatchObject({ version: 1, applied: false });
      expect(await leaks(ANTHROPIC)).toBe(0);

      const { rows } = await pool.query("select type, params_json from operations where id = $1", [accepted.operationId]);
      expect(rows[0].type).toBe("CONFIGURE");
      expect(rows[0].params_json).toMatchObject({ configRevision: 1, remove: [], credentials: [{ provider: "anthropic", stagingId: expect.any(String) }] });
      const secretRow = await pool.query("select secret_ref from instance_secrets where instance_id = $1", [instanceId]);
      expect(secretRow.rows[0].secret_ref).toBe("provider-credentials#ANTHROPIC_API_KEY");

      // A second change waits for the first; a stale revision is a conflict.
      expect(await (await patch({ expectedRevision: 1, primaryModel: "anthropic/claude-opus-4-6" })).json()).toMatchObject({
        error: { code: "OPERATION_IN_PROGRESS" },
      });

      // The worker decrypts exactly what was sent, bound to its instance and provider.
      const claimed = await finish(accepted.operationId);
      expect(claimed.params.credentials).toHaveLength(1);
      const { rows: staged } = await pool.query("select encrypted_payload from credential_staging where instance_id = $1", [instanceId]);
      expect(staged[0].encrypted_payload).toBeNull();
      const applied = await view();
      expect(applied.data).toMatchObject({ revision: 1, status: "APPLIED" });
      expect(applied.data.providers.find((p) => p.id === "anthropic")!.credential).toMatchObject({ version: 1, applied: true });
      expect((await patch({ expectedRevision: 0, primaryModel: "anthropic/claude-opus-4-6" })).status).toBe(409);
    });

    it("decrypts staged keys for the worker and refuses expired or foreign ones", async () => {
      const response = await call("PUT", `/api/v1/instances/${instanceId}/secrets/openai`, {
        session: admin,
        body: { value: OPENAI, expectedRevision: 1 },
        headers: nextKey(),
      });
      expect(response.status).toBe(202);
      const { operationId } = (await json<Accepted>(response)).data;
      const s = store();
      const claimed = (await s.claim(operationId, "test-worker", 60_000))!;
      const context = { instanceId, desiredState: "RUNNING", generation: 1, initializedAt: new Date(), runtime: openclaw_2026_10_34, profile: resourceProfiles.small };
      const configuration = await s.loadConfiguration(claimed, context);
      expect(configuration.config).toEqual({ primaryModel: "anthropic/claude-sonnet-4-6", providers: ["anthropic", "openai"] });
      expect(configuration.set).toEqual({ OPENAI_API_KEY: OPENAI });

      await expect(createPostgresStore(pool).loadConfiguration(claimed, context)).rejects.toMatchObject({ code: "CREDENTIAL_KEY_MISSING" });
      const otherKey = loadCredentialKey({ ENTRO_CREDENTIAL_KEY: randomBytes(32).toString("base64") })!;
      await expect(createPostgresStore(pool, { credentialKey: otherKey }).loadConfiguration(claimed, context)).rejects.toMatchObject({
        code: "CREDENTIAL_UNREADABLE",
      });
      await pool.query("update credential_staging set expires_at = now() - interval '1 second' where operation_id = $1", [operationId]);
      await expect(s.loadConfiguration(claimed, context)).rejects.toMatchObject({ code: "CREDENTIAL_EXPIRED" });
      await pool.query("update credential_staging set expires_at = now() + interval '1 hour' where operation_id = $1", [operationId]);

      // Failure keeps the staged key so the operation can be retried; the retry decrypts it again.
      await s.fail(operationId, "test-worker", { code: "CONFIG_REJECTED", summary: "rejected", retryable: false } as never);
      expect((await view()).data).toMatchObject({ revision: 2, status: "FAILED" });
      const retry = await call("POST", `/api/v1/operations/${operationId}/retry`, { session: admin, headers: nextKey() });
      expect(retry.status).toBe(202);
      const retried = (await json<Accepted>(retry)).data;
      const reclaimed = (await s.claim(retried.operationId, "test-worker", 60_000))!;
      expect((await s.loadConfiguration(reclaimed, context)).set).toEqual({ OPENAI_API_KEY: OPENAI });
      await s.succeed(retried.operationId, "test-worker", { observedState: "RUNNING" });
      expect((await view()).data).toMatchObject({ revision: 2, status: "APPLIED" });
      expect(await leaks(OPENAI)).toBe(0);
    });

    it("validates models, providers and keys, rotates and removes keys", async () => {
      for (const [body, code] of [
        [{ expectedRevision: 2, primaryModel: "google/gemini-2.5-pro" }, "INVALID_REQUEST"],
        [{ expectedRevision: 2, primaryModel: "deepseek/deepseek-v9", credentials: { deepseek: "sk-deepseek-test-1" } }, "INVALID_REQUEST"],
        [{ expectedRevision: 2, primaryModel: "anthropic/--help" }, "INVALID_REQUEST"],
        [{ expectedRevision: 2, primaryModel: "nobody/model" }, "INVALID_REQUEST"],
        [{ expectedRevision: 2, credentials: { mistral: "sk-mistral-test-1" } }, "INVALID_REQUEST"],
        [{ expectedRevision: 2, credentials: { openai: "has a space in it" } }, "INVALID_REQUEST"],
        [{ expectedRevision: 2, removeCredentials: ["anthropic"] }, "INVALID_REQUEST"],
        [{ expectedRevision: 2, removeCredentials: ["google"] }, "INVALID_REQUEST"],
        [{ expectedRevision: 2, primaryModel: "anthropic/claude-sonnet-4-6" }, "INVALID_STATE"],
        [{ expectedRevision: 2, baseUrl: "http://169.254.169.254/" }, "INVALID_REQUEST"],
        [{ expectedRevision: 1, primaryModel: "openai/gpt-6-astra" }, "CONFIG_CONFLICT"],
      ] as const) {
        const response = await patch(body);
        expect(await response.json(), JSON.stringify(body)).toMatchObject({ error: { code } });
      }

      const rotated = `sk-ant-test-${randomBytes(12).toString("hex")}`;
      const rotate = await call("PUT", `/api/v1/instances/${instanceId}/secrets/anthropic`, {
        session: admin,
        body: { value: rotated, expectedRevision: 2 },
        headers: nextKey(),
      });
      await finish((await json<Accepted>(rotate)).data.operationId);
      expect((await view()).data.providers.find((p) => p.id === "anthropic")!.credential).toMatchObject({ version: 2, applied: true });

      const switched = await patch({ expectedRevision: 3, primaryModel: "deepseek/deepseek-chat", credentials: { deepseek: "sk-deepseek-test-1" } });
      await finish((await json<Accepted>(switched)).data.operationId);
      const remove = await call("DELETE", `/api/v1/instances/${instanceId}/secrets/anthropic`, { session: admin, body: { expectedRevision: 4 }, headers: nextKey() });
      expect(remove.status).toBe(202);
      expect((await view()).data.providers.find((p) => p.id === "anthropic")!.credential).toMatchObject({ removing: true });
      await finish((await json<Accepted>(remove)).data.operationId);
      const final = await view();
      expect(final.data).toMatchObject({ revision: 5, status: "APPLIED", primaryModel: "deepseek/deepseek-chat" });
      expect(final.data.providers.find((p) => p.id === "anthropic")!.credential).toBeNull();
      const { rows } = await pool.query("select desired_config_json from instance_configs where instance_id = $1 and revision = 5", [instanceId]);
      expect(rows[0].desired_config_json).toEqual({ primaryModel: "deepseek/deepseek-chat", providers: ["deepseek", "openai"] });
      expect(await leaks(rotated)).toBe(0);

      const audit = await pool.query<{ outcome: string; metadata_json: Record<string, unknown> }>(
        "select outcome, metadata_json from audit_logs where action = 'instance.configure' and target_id = $1 order by created_at",
        [instanceId],
      );
      expect(audit.rows.filter((r) => r.outcome === "SUCCESS")).toHaveLength(5);
      expect(audit.rows).toContainEqual(expect.objectContaining({ outcome: "SUCCESS", metadata_json: expect.objectContaining({ credentialsSet: ["anthropic"] }) }));
      expect(audit.rows.some((r) => r.outcome === "DENIED")).toBe(true);
    });

    it("refuses keys when the server has no credential key, and hides other organizations' config", async () => {
      const keyless = build({ credentialKey: undefined });
      const refused = await call(
        "PUT",
        `/api/v1/instances/${instanceId}/secrets/google`,
        { session: admin, body: { value: "AIza-test-value-1", expectedRevision: 5 }, headers: nextKey() },
        keyless,
      );
      expect(refused.status).toBe(503);
      expect(await refused.json()).toMatchObject({ error: { code: "CREDENTIALS_UNAVAILABLE" } });

      await pool.query("insert into organizations (id, name, slug) values ('00000000-0000-4000-8000-000000000004', 'Fourth', 'fourth') on conflict do nothing");
      await pool.query("update instances set organization_id = '00000000-0000-4000-8000-000000000004' where id = $1", [instanceId]);
      try {
        expect((await call("GET", `/api/v1/instances/${instanceId}/config`, { session: admin })).status).toBe(404);
        expect((await patch({ expectedRevision: 5, primaryModel: "openai/gpt-6-astra" })).status).toBe(404);
      } finally {
        await pool.query("update instances set organization_id = '00000000-0000-4000-8000-000000000001' where id = $1", [instanceId]);
      }
    });
  });

  describe("logs and status", () => {
    type Accepted = { data: { instanceId: string } };
    let key = 0;
    const nextKey = () => ({ "Idempotency-Key": `observe-key-${++key}` });
    const POD = "openclaw-gateway-7d9f-abcde";
    const SNAPSHOT: InstanceStatusSnapshot = {
      pods: [
        {
          name: POD,
          component: "gateway",
          phase: "Running",
          ready: true,
          restarts: 2,
          createdAt: "2026-12-07T10:00:00.000Z",
          terminating: false,
          containers: [{ name: "gateway", init: false, ready: true, restarts: 2, state: "running" }],
          usage: { cpuMillicores: 12, memoryBytes: 300 * 1024 ** 2 },
        },
      ],
      events: [{ type: "Warning", reason: "BackOff", message: "Back-off restarting failed container", object: `Pod/${POD}`, count: 3 }],
      metrics: { status: "available", cpuMillicores: 12, memoryBytes: 300 * 1024 ** 2 },
    };

    /** Stands in for the cluster. Streams send `lines`, then end or stay open until aborted. */
    function fakeObserver(options: { failStatus?: boolean; streamLines?: number; holdOpen?: boolean } = {}) {
      const calls: string[] = [];
      const observer: InstanceObserver = {
        async status(instanceId) {
          calls.push(`status:${instanceId}`);
          if (options.failStatus) throw new Error("connect ECONNREFUSED 10.0.0.1:6443 token=abc");
          return SNAPSHOT;
        },
        async readLogs(instanceId, target, opts) {
          calls.push(`logs:${instanceId}:${opts.tailLines}:${opts.limitBytes}`);
          if (target.pod === "gone") throw new LogTargetNotFoundError("That pod no longer exists.");
          if (target.previous) throw new NoPreviousLogsError();
          return {
            target: { pod: target.pod ?? POD, container: target.container ?? "gateway", previous: false },
            lines: [{ time: "2026-12-07T10:00:01.123456789Z", text: "gateway listening" }, { text: "agent ready" }],
            truncated: false,
          };
        },
        async followLogs(instanceId, target, opts, signal) {
          calls.push(`follow:${instanceId}:${opts.tailLines}`);
          if (target.pod === "gone") throw new LogTargetNotFoundError("That pod no longer exists.");
          async function* lines() {
            for (let i = 0; i < (options.streamLines ?? 3); i += 1) yield { text: `line ${i}` };
            if (options.holdOpen) {
              await new Promise<void>((resolve) => {
                if (signal.aborted) resolve();
                signal.addEventListener("abort", () => resolve(), { once: true });
              });
            }
          }
          return { target: { pod: POD, container: "gateway", previous: false }, lines: lines() };
        },
      };
      return { observer, calls };
    }

    const FAST: Partial<ObserveLimits> = { flushMs: 10, heartbeatMs: 50, sessionCheckMs: 30 };

    async function readEvents(response: Response) {
      const text = await response.text();
      return text
        .split("\n\n")
        .filter((block) => block.includes("data:"))
        .map((block) => {
          const event = /^event: (.*)$/m.exec(block)?.[1] ?? "message";
          const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
          return { event, data: JSON.parse(data) as unknown };
        });
    }

    async function createInstance(name: string) {
      const created = await json<Accepted>(call("POST", "/api/v1/instances", { session: admin, body: { name, profile: "small" }, headers: nextKey() }));
      await pool.query("update instances set initialized_at = now(), observed_state = 'RUNNING' where id = $1", [created.data.instanceId]);
      return created.data.instanceId;
    }

    beforeEach(async () => {
      admin = await sessionFrom(await login());
    });

    it("reports pods, restarts, events and metrics, and says plainly when they are unavailable", async () => {
      const id = await createInstance("Watch One");
      const unconfigured = await json<{ data: { cluster: string; pods: unknown[]; metrics: { status: string } } }>(
        call("GET", `/api/v1/instances/${id}/status`, { session: admin }),
      );
      expect(unconfigured.data).toMatchObject({ cluster: "unconfigured", pods: [], metrics: { status: "unavailable" } });

      const fake = fakeObserver();
      const withCluster = build({ observer: fake.observer });
      const status = await call("GET", `/api/v1/instances/${id}/status`, { session: admin }, withCluster);
      expect(status.headers.get("Cache-Control")).toBe("no-store");
      const body = await json<{ data: Record<string, unknown> }>(status);
      expect(instanceStatus.parse(body.data)).toMatchObject({ cluster: "reachable", pods: [{ name: POD, restarts: 2 }], events: [{ reason: "BackOff" }] });
      const metrics = await json<{ data: Record<string, unknown> }>(call("GET", `/api/v1/instances/${id}/metrics`, { session: admin }, withCluster));
      expect(metrics.data).toMatchObject({ cluster: "reachable", status: "available", cpuMillicores: 12 });

      // A failing cluster read becomes "unavailable" without leaking upstream details.
      const failing = build({ observer: fakeObserver({ failStatus: true }).observer });
      const down = await call("GET", `/api/v1/instances/${id}/status`, { session: admin }, failing);
      const downText = await down.text();
      expect(JSON.parse(downText)).toMatchObject({ data: { cluster: "unavailable", metrics: { status: "unavailable" } } });
      expect(downText).not.toMatch(/ECONNREFUSED|token|10\.0\.0\.1/);

      // Purged instances have nothing to read; the cluster is not asked.
      await pool.query("update instances set desired_state = 'DELETED', deleted_at = now() where id = $1", [id]);
      fake.calls.length = 0;
      expect((await call("GET", `/api/v1/instances/${id}/status`, { session: admin }, withCluster)).status).toBe(404);
      expect((await call("GET", `/api/v1/instances/${id}/logs`, { session: admin }, withCluster)).status).toBe(404);
      expect(fake.calls).toEqual([]);
    });

    it("returns bounded, audited log snapshots and maps missing targets", async () => {
      const id = await createInstance("Watch Two");
      const none = await call("GET", `/api/v1/instances/${id}/logs`, { session: admin });
      expect(none.status).toBe(503);
      expect(await none.json()).toMatchObject({ error: { code: "CLUSTER_UNCONFIGURED" } });

      const fake = fakeObserver();
      const withCluster = build({ observer: fake.observer, observeLimits: { requestsPerMinute: 4 } });
      const get = (query = "") => call("GET", `/api/v1/instances/${id}/logs${query}`, { session: admin }, withCluster);

      const snapshot = await get("?tailLines=50");
      expect(snapshot.status).toBe(200);
      expect(logSnapshot.parse((await json<{ data: unknown }>(snapshot)).data)).toMatchObject({
        target: { pod: POD, container: "gateway" },
        lines: [{ text: "gateway listening" }, { text: "agent ready" }],
      });
      expect(fake.calls).toContain(`logs:${id}:50:${512 * 1024}`);
      expect((await get("?tailLines=5000")).status).toBe(400);
      expect((await get("?previous=maybe")).status).toBe(400);
      expect(await json(get("?pod=gone"))).toMatchObject({ error: { code: "LOG_TARGET_NOT_FOUND" } });
      expect(await json(get("?previous=true"))).toMatchObject({ error: { code: "NO_PREVIOUS_LOGS" } });
      // Four log requests per minute in this test (invalid queries don't count); the fifth is refused.
      await get();
      const limited = await get();
      expect(limited.status).toBe(429);
      expect(limited.headers.get("Retry-After")).toMatch(/^\d+$/);

      // Every read is audited with its target, never with log text.
      const { rows } = await pool.query<{ action: string; metadata_json: Record<string, unknown> }>(
        "select action, metadata_json from audit_logs where target_id = $1 and action like 'instance.logs.%' order by created_at",
        [id],
      );
      expect(rows[0]).toMatchObject({ action: "instance.logs.read", metadata_json: { pod: POD, container: "gateway", tailLines: 50 } });
      expect(JSON.stringify(rows)).not.toContain("gateway listening");

      // Other organizations' instances are not found.
      await pool.query(
        "insert into organizations (id, name, slug) values ('00000000-0000-4000-8000-000000000004', 'Fourth', 'fourth') on conflict do nothing",
      );
      await pool.query("update instances set organization_id = '00000000-0000-4000-8000-000000000004' where id = $1", [id]);
      const other = build({ observer: fake.observer });
      for (const path of ["status", "metrics", "logs", "logs/stream"]) {
        expect((await call("GET", `/api/v1/instances/${id}/${path}`, { session: admin }, other)).status, path).toBe(404);
      }
    });

    it("streams logs as server-sent events within time, size and session limits", async () => {
      const id = await createInstance("Watch Three");
      const ended = build({ observer: fakeObserver({ streamLines: 3 }).observer, observeLimits: FAST });
      const stream = await call("GET", `/api/v1/instances/${id}/logs/stream?tailLines=10`, { session: admin }, ended);
      expect(stream.status).toBe(200);
      expect(stream.headers.get("Content-Type")).toContain("text/event-stream");
      expect(stream.headers.get("Cache-Control")).toBe("no-store");
      const events = await readEvents(stream);
      expect(events[0]).toMatchObject({ event: "ready", data: { target: { pod: POD, container: "gateway" } } });
      expect(events.filter((e) => e.event === "lines").flatMap((e) => e.data as { text: string }[]).map((l) => l.text)).toEqual(["line 0", "line 1", "line 2"]);
      expect(events.at(-1)).toMatchObject({ event: "end", data: { reason: "ended" } });

      // Size limit.
      const big = build({ observer: fakeObserver({ streamLines: 1000, holdOpen: true }).observer, observeLimits: { ...FAST, streamMaxBytes: 2000 } });
      const sized = await readEvents(await call("GET", `/api/v1/instances/${id}/logs/stream`, { session: admin }, big));
      expect(sized.at(-1)).toMatchObject({ event: "end", data: { reason: "limit" } });

      // Time limit.
      const slow = build({ observer: fakeObserver({ holdOpen: true }).observer, observeLimits: { ...FAST, streamMaxMs: 200 } });
      const timed = await readEvents(await call("GET", `/api/v1/instances/${id}/logs/stream`, { session: admin }, slow));
      expect(timed.at(-1)).toMatchObject({ event: "end", data: { reason: "timeout" } });

      // One open stream per user here: a second one is refused until the first closes.
      const held = build({ observer: fakeObserver({ holdOpen: true }).observer, observeLimits: { ...FAST, maxStreamsPerUser: 1 } });
      const first = await call("GET", `/api/v1/instances/${id}/logs/stream`, { session: admin }, held);
      const second = await call("GET", `/api/v1/instances/${id}/logs/stream`, { session: admin }, held);
      expect(second.status).toBe(429);
      expect(await second.json()).toMatchObject({ error: { code: "TOO_MANY_STREAMS" } });
      await first.body!.cancel();
      await new Promise((resolve) => setTimeout(resolve, 50));
      const third = await call("GET", `/api/v1/instances/${id}/logs/stream`, { session: admin }, held);
      expect(third.status).toBe(200);

      // Signing out ends the open stream.
      const logout = call("POST", "/api/v1/auth/logout", { session: admin });
      const closed = readEvents(third);
      await logout;
      expect((await closed).at(-1)).toMatchObject({ event: "end", data: { reason: "session" } });

      // Missing targets fail before the stream starts, with a JSON error.
      admin = await sessionFrom(await login());
      const missing = await call("GET", `/api/v1/instances/${id}/logs/stream?pod=gone`, { session: admin }, ended);
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({ error: { code: "LOG_TARGET_NOT_FOUND" } });
      const { rows } = await pool.query<{ n: number }>(
        "select count(*)::int as n from audit_logs where target_id = $1 and action = 'instance.logs.stream'",
        [id],
      );
      expect(rows[0]!.n).toBe(5);
    });
  });

  describe("cluster health", () => {
    beforeEach(async () => {
      admin = await sessionFrom(await login());
    });

    it("reports a missing connection and prevents caching", async () => {
      const response = await call("GET", "/api/v1/clusters/primary/health", { session: admin });
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual({ data: { id: "primary", status: "unconfigured" } });
    });

    it("returns the observed version and hides upstream failure details", async () => {
      readCluster = createClusterHealthReader({ version: async () => "v1.35.0+k3s1" });
      expect(await json(call("GET", "/api/v1/clusters/primary/health", { session: admin }))).toEqual({
        data: { id: "primary", status: "reachable", version: "v1.35.0+k3s1", checkedAt: expect.any(String) },
      });
      readCluster = createClusterHealthReader({
        version: async () => {
          throw new Error("private upstream address");
        },
      });
      const failed = await (await call("GET", "/api/v1/clusters/primary/health", { session: admin })).text();
      expect(failed).not.toContain("private upstream address");
      expect(JSON.parse(failed)).toMatchObject({ data: { status: "unavailable" } });
    });

    it("rejects an unknown cluster without probing", async () => {
      readCluster = async () => {
        throw new Error("Unexpected probe");
      };
      expect((await call("GET", "/api/v1/clusters/missing/health", { session: admin })).status).toBe(404);
    });
  });

  describe("password change and audit", () => {
    it("requires the current password, signs out other sessions and keeps this browser signed in", async () => {
      const here = await sessionFrom(await login());
      const elsewhere = await sessionFrom(await login());
      const wrong = await call("POST", "/api/v1/auth/password", {
        session: here,
        body: { currentPassword: "not my password", newPassword: NEW_PASSWORD },
      });
      expect(await wrong.json()).toMatchObject({ error: { fields: { currentPassword: expect.any(String) } } });

      const changed = await call("POST", "/api/v1/auth/password", {
        session: here,
        body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
      });
      expect(changed.status).toBe(200);
      const fresh = await sessionFrom(changed);
      expect((await call("GET", "/api/v1/auth/me", { session: elsewhere })).status).toBe(401);
      expect((await call("GET", "/api/v1/auth/me", { session: here })).status).toBe(401);
      expect((await call("GET", "/api/v1/auth/me", { session: fresh })).status).toBe(200);
      expect((await login()).status).toBe(401);
      expect((await login(EMAIL, NEW_PASSWORD)).status).toBe(200);
      admin = fresh;
    });

    it("records security events without secrets, and the audit log is append-only", async () => {
      const response = await json<{ data: { action: string; outcome: string }[] }>(call("GET", "/api/v1/audit-logs?limit=200", { session: admin }));
      const events = new Set(response.data.map((e) => `${e.action}:${e.outcome}`));
      for (const event of [
        "admin.setup:SUCCESS",
        "admin.setup:FAILURE",
        "auth.login:SUCCESS",
        "auth.login:FAILURE",
        "auth.login:DENIED",
        "auth.logout:SUCCESS",
        "auth.password_change:SUCCESS",
        "auth.password_change:FAILURE",
        "instance.create:SUCCESS",
      ]) {
        expect(events, event).toContain(event);
      }
      const { rows } = await pool.query<{ row: string }>("select row_to_json(a)::text as row from audit_logs a");
      const dump = rows.map((r) => r.row).join("\n");
      for (const secret of [PASSWORD, NEW_PASSWORD, "nobody@example.test", admin.cookie.split("=")[1]!, admin.csrf]) {
        expect(dump).not.toContain(secret);
      }
      await expect(pool.query("delete from audit_logs")).rejects.toThrow(/append-only/);
      await expect(pool.query("update audit_logs set outcome = 'SUCCESS'")).rejects.toThrow(/append-only/);
    });
  });
});
