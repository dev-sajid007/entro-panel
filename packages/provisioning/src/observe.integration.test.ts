/**
 * M06 logs and status test against real PostgreSQL, Redis and the disposable K3s cluster.
 * Run with `pnpm test:m06` after `docker compose up -d` and `infra/dev-k3s/cluster.sh up` (re-run
 * `up` after pulling M06: it installs the observer role and policy). Stop `pnpm dev:worker` first.
 *
 * Everything runs in a throwaway database with a test-only admin; the development database is
 * never touched. A real worker creates one instance. The test then reads its status and logs
 * through the real API app, using the API's own read-only kubeconfig (ENTRO_KUBECONFIG), and
 * checks what that identity can't do: read Secrets, read other namespaces, exec into pods. It
 * also checks that the worker can't bind the observer role to anyone else, and that a missing
 * binding is restored by the next operation (instances created before M06).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ApiException, CoreV1Api, KubeConfig, RbacAuthorizationV1Api } from "@kubernetes/client-node";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../../apps/api/src/app.js";
import { createMemoryRateLimiter } from "../../auth/src/rate-limit.js";
import { createAuthStore, DEFAULT_SESSION_POLICY } from "../../auth/src/store.js";
import { createTestDatabase } from "../../database/src/testing.js";
import { createInstanceProvisioner } from "../../kubernetes/src/client/provisioner.js";
import { createClusterHealthReader } from "../../kubernetes/src/health.js";
import { loadInstanceObserver } from "../../kubernetes/src/observer.js";
import { GATEWAY_SECRET, INSTANCE_OBSERVER_ROLE, OBSERVER_ROLE_BINDING } from "../../kubernetes/src/templates/instance.js";
import { openclaw_2026_10_34 } from "../../openclaw-sdk/src/catalog.js";
import { instanceStatus, logLine, logSnapshot } from "../../shared/src/api.js";
import { DEFAULT_ORGANIZATION_ID, requestCreateInstance, type CreateInstanceResult } from "./create.js";
import { requestLifecycle } from "./lifecycle.js";

const enabled = process.env.ENTRO_M06_INTEGRATION === "1";
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
if (enabled && existsSync(`${repoRoot}.env`)) process.loadEnvFile(`${repoRoot}.env`);

const runtime = openclaw_2026_10_34;
const ORIGIN = "http://127.0.0.1:5173";
const suffix = randomUUID().slice(0, 8);
const STEP_TIMEOUT_MS = 900_000;

async function waitFor<T>(what: string, timeoutMs: number, probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

async function status(action: () => Promise<unknown>): Promise<number> {
  try {
    await action();
    return 200;
  } catch (error) {
    if (error instanceof ApiException) return error.code;
    throw error;
  }
}

describe.skipIf(!enabled)("M06 logs and status on K3s", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let worker: ChildProcess | undefined;
  const workerLogs: string[] = [];
  let instance: CreateInstanceResult | undefined;
  let app: ReturnType<typeof createApp>;
  let cookie = "";
  let adminCore: CoreV1Api;
  let token = "";

  const get = (path: string) => app.request(`/api/v1${path}`, { headers: { Cookie: cookie } });

  async function finish(operationId: string) {
    return waitFor(`operation ${operationId} to finish`, STEP_TIMEOUT_MS, async () => {
      const { rows } = await pool.query<{ status: string; error_code: string | null }>("select status, error_code from operations where id = $1", [operationId]);
      return ["SUCCEEDED", "FAILED", "CANCELLED"].includes(rows[0]!.status) ? rows[0] : undefined;
    });
  }

  beforeAll(async () => {
    const { DATABASE_URL, REDIS_URL, ENTRO_WORKER_KUBECONFIG, ENTRO_KUBECONFIG } = process.env;
    if (!DATABASE_URL || !REDIS_URL || !ENTRO_WORKER_KUBECONFIG || !ENTRO_KUBECONFIG) {
      throw new Error("DATABASE_URL, REDIS_URL, ENTRO_KUBECONFIG and ENTRO_WORKER_KUBECONFIG must be set (see .env.example).");
    }
    database = await createTestDatabase(DATABASE_URL);
    pool = database.pool;
    const admin = new KubeConfig();
    admin.loadFromFile(`${repoRoot}infra/dev-k3s/.kube/config`);
    adminCore = admin.makeApiClient(CoreV1Api);

    app = createApp({
      pool,
      readCluster: createClusterHealthReader(),
      rateLimiter: createMemoryRateLimiter(),
      config: { allowedOrigins: [ORIGIN], secureCookies: false, session: DEFAULT_SESSION_POLICY },
      clientIp: () => "127.0.0.1",
      log: () => undefined,
      observer: loadInstanceObserver(ENTRO_KUBECONFIG),
    });
    // A test-only admin in the throwaway database; the password is random and never printed.
    const { code } = await createAuthStore(pool).issueSetupCode(60_000);
    const setup = await app.request("/api/v1/setup", {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ setupCode: code, email: `m06-${suffix}@example.test`, password: randomBytes(18).toString("base64url") }),
    });
    expect(setup.status).toBe(201);
    cookie = setup.headers.get("Set-Cookie")!.split(";")[0]!;

    worker = spawn(process.execPath, ["--import", "tsx", "apps/worker/src/index.ts"], {
      cwd: repoRoot,
      env: { ...process.env, DATABASE_URL: database.url, ENTRO_WORKER_RECOVERY_INTERVAL_MS: "2000", ENTRO_WORKER_QUEUED_GRACE_MS: "5000" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    worker.stdout?.on("data", (chunk: Buffer) => workerLogs.push(chunk.toString()));
    worker.stderr?.on("data", (chunk: Buffer) => workerLogs.push(chunk.toString()));
  }, 120_000);

  afterAll(async () => {
    if (worker && worker.exitCode === null && worker.signalCode === null) {
      const exited = new Promise((resolve) => worker!.once("exit", resolve));
      worker.kill("SIGTERM");
      await exited;
    }
    if (instance) {
      const workerConfig = new KubeConfig();
      workerConfig.loadFromFile(process.env.ENTRO_WORKER_KUBECONFIG!);
      await createInstanceProvisioner(workerConfig, { worker: { serviceAccount: "entropanel-worker", namespace: "entropanel-system" } }).deleteInstance(
        instance.instanceId,
      );
    }
    await database?.drop();
  }, 600_000);

  it("creates an instance whose namespace binds the API's read-only identity", async () => {
    instance = await requestCreateInstance(pool, {
      name: `m06-it-${suffix}`,
      profile: "small",
      runtimeVersion: runtime.version,
      idempotencyKey: `m06-it-${suffix}`,
      actorId: `test:m06-${suffix}`,
    });
    expect(await finish(instance.operationId)).toMatchObject({ status: "SUCCEEDED" });
    const secret = await adminCore.readNamespacedSecret({ name: GATEWAY_SECRET, namespace: instance.namespace });
    token = Buffer.from(secret.data?.[runtime.tokenEnv] ?? "", "base64").toString();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
  }, STEP_TIMEOUT_MS);

  it("reports the ready Gateway, restarts and events, and metrics as unavailable without a metrics server", async () => {
    const response = await get(`/instances/${instance!.instanceId}/status`);
    expect(response.status).toBe(200);
    const body = instanceStatus.parse(((await response.json()) as { data: unknown }).data);
    expect(body.cluster).toBe("reachable");
    const gateway = body.pods.find((p) => p.component === "gateway" && !p.terminating);
    expect(gateway).toMatchObject({ phase: "Running", ready: true, restarts: 0 });
    expect(gateway!.containers.find((c) => !c.init)).toMatchObject({ name: "gateway", state: "running", ready: true });
    // Init and health-check Job pods are listed too, with their roles.
    expect(body.pods.map((p) => p.component)).toContain("gateway");
    expect(body.events.length).toBeGreaterThan(0);
    // The development cluster runs without metrics-server: say so, never report zero.
    expect(body.metrics).toEqual({ status: "unavailable", reason: "The cluster has no metrics server (metrics.k8s.io is not available)." });
    expect(JSON.stringify(body)).not.toContain(token);
  });

  it("returns a redacted log snapshot of the Gateway, and audits it", async () => {
    const response = await get(`/instances/${instance!.instanceId}/logs?tailLines=500`);
    expect(response.status).toBe(200);
    const text = await response.text();
    const snapshot = logSnapshot.parse((JSON.parse(text) as { data: unknown }).data);
    expect(snapshot.target).toMatchObject({ container: "gateway", previous: false });
    expect(snapshot.lines.length).toBeGreaterThan(0);
    expect(snapshot.lines.every((line) => line.time)).toBe(true);
    expect(text).not.toContain(token);

    // Setup containers' logs are readable too; an unknown container is refused.
    const init = await get(`/instances/${instance!.instanceId}/logs?pod=${snapshot.target.pod}&container=nope`);
    expect(init.status).toBe(404);
    const previous = await get(`/instances/${instance!.instanceId}/logs?previous=true`);
    expect(previous.status).toBe(409);

    const { rows } = await pool.query<{ action: string }>("select action from audit_logs where target_id = $1", [instance!.instanceId]);
    expect(rows.map((r) => r.action)).toContain("instance.logs.read");
  });

  it("follows the Gateway log over server-sent events and stops when the client disconnects", async () => {
    const response = await get(`/instances/${instance!.instanceId}/logs/stream?tailLines=5`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("text/event-stream");
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let received = "";
    const deadline = Date.now() + 30_000;
    while (!received.includes("event: lines") && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      received += value;
    }
    expect(received).toContain("event: ready");
    expect(received).toContain("event: lines");
    const block = received.split("\n\n").find((b) => b.startsWith("event: lines"))!;
    const lines = logLine.array().parse(JSON.parse(block.slice(block.indexOf("data:") + 5).trim()));
    expect(lines.length).toBeGreaterThan(0);
    expect(received).not.toContain(token);
    await reader.cancel();
  });

  it("gives the API identity nothing beyond pods, logs and events of instance namespaces", async () => {
    const api = new KubeConfig();
    api.loadFromFile(process.env.ENTRO_KUBECONFIG!);
    const core = api.makeApiClient(CoreV1Api);
    const ns = instance!.namespace;
    expect(await status(() => core.listNamespacedPod({ namespace: ns }))).toBe(200);
    expect(await status(() => core.listNamespacedEvent({ namespace: ns }))).toBe(200);
    expect(await status(() => core.readNamespacedSecret({ name: GATEWAY_SECRET, namespace: ns }))).toBe(403);
    expect(await status(() => core.listNamespacedSecret({ namespace: ns }))).toBe(403);
    expect(await status(() => core.listNamespacedPod({ namespace: "kube-system" }))).toBe(403);
    expect(await status(() => core.listNamespacedPod({ namespace: "entropanel-system" }))).toBe(403);
    expect(await status(() => core.deleteCollectionNamespacedPod({ namespace: ns, dryRun: "All" }))).toBe(403);
    const pods = await core.listNamespacedPod({ namespace: ns });
    const pod = pods.items.find((p) => p.metadata?.labels?.app === "openclaw-gateway")!.metadata!.name!;
    // pods/exec is a create on a subresource; the observer role has no create at all.
    expect(await status(() => core.connectPostNamespacedPodExec({ name: pod, namespace: ns, command: "id" }))).toBe(403);
  });

  it("lets the worker bind the observer role only to the API identity", async () => {
    const workerConfig = new KubeConfig();
    workerConfig.loadFromFile(process.env.ENTRO_WORKER_KUBECONFIG!);
    const rbac = workerConfig.makeApiClient(RbacAuthorizationV1Api);
    const ns = instance!.namespace;
    const binding = (name: string, subject: string) => ({
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "RoleBinding",
      metadata: { name, namespace: ns },
      roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: INSTANCE_OBSERVER_ROLE },
      subjects: [{ kind: "ServiceAccount", name: subject, namespace: "entropanel-system" }],
    });
    const create = (body: ReturnType<typeof binding>) =>
      status(() => rbac.createNamespacedRoleBinding({ namespace: ns, body, dryRun: "All" }));
    // The worker holds `bind` on the role, so RBAC allows it; the admission policy refuses (422).
    expect(await create(binding("observer-for-worker", "entropanel-worker"))).toBe(422);
    expect(await create(binding(OBSERVER_ROLE_BINDING, "default"))).toBe(422);
    expect(await create(binding(OBSERVER_ROLE_BINDING, "entropanel-readonly"))).toBe(409);
  });

  it("restores a missing observer binding at the next operation (instances from before M06)", async () => {
    const admin = new KubeConfig();
    admin.loadFromFile(`${repoRoot}infra/dev-k3s/.kube/config`);
    const rbac = admin.makeApiClient(RbacAuthorizationV1Api);
    const ns = instance!.namespace;
    await rbac.deleteNamespacedRoleBinding({ name: OBSERVER_ROLE_BINDING, namespace: ns });
    const denied = await waitFor("the API to lose access", 30_000, async () => {
      const response = await get(`/instances/${instance!.instanceId}/status`);
      const body = (await response.json()) as { data: { cluster: string } };
      return body.data.cluster === "unavailable" ? true : undefined;
    });
    expect(denied).toBe(true);

    const restart = await requestLifecycle(pool, {
      instanceId: instance!.instanceId,
      organizationId: DEFAULT_ORGANIZATION_ID,
      actorId: `test:m06-${suffix}`,
      idempotencyKey: `m06-it-restart-${suffix}`,
      action: { kind: "restart" },
    });
    expect(await finish(restart.operationId)).toMatchObject({ status: "SUCCEEDED" });
    const restored = await rbac.readNamespacedRoleBinding({ name: OBSERVER_ROLE_BINDING, namespace: ns });
    expect(restored.subjects).toEqual([{ kind: "ServiceAccount", name: "entropanel-readonly", namespace: "entropanel-system" }]);
    const body = instanceStatus.parse(((await (await get(`/instances/${instance!.instanceId}/status`)).json()) as { data: unknown }).data);
    expect(body.cluster).toBe("reachable");
    expect(body.pods.some((p) => p.component === "gateway" && p.ready)).toBe(true);
    expect(workerLogs.join("")).not.toContain(token);
  }, STEP_TIMEOUT_MS);
});
