/**
 * M05 lifecycle test against real PostgreSQL, Redis and the disposable K3s cluster.
 * Run with `pnpm test:m05` after `docker compose up -d`, `pnpm db:migrate` and
 * `infra/dev-k3s/cluster.sh up`. Stop any running `pnpm dev:worker` first: it would take the jobs.
 *
 * Scenario: instance A is created, stopped, started, restarted, resized, deleted with its data
 * kept and then purged. Instance B is created and purged directly. After each step the test
 * checks the cluster: replicas, pods, volumes, the Secret, quota lock and namespaces. The
 * Gateway token must survive stop/start (init never re-runs) and never appear in worker logs.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AppsV1Api, CoreV1Api, KubeConfig } from "@kubernetes/client-node";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createInstanceProvisioner } from "../../kubernetes/src/client/provisioner.js";
import { GATEWAY_NAME, GATEWAY_SECRET, PVC } from "../../kubernetes/src/templates/instance.js";
import { GATEWAY_APP_LABEL, GATEWAY_APP_VALUE } from "../../kubernetes/src/templates/labels.js";
import { openclaw_2026_10_34 } from "../../openclaw-sdk/src/catalog.js";
import { DEFAULT_ORGANIZATION_ID, requestCreateInstance, type CreateInstanceResult } from "./create.js";
import { requestLifecycle, type LifecycleAction } from "./lifecycle.js";

const enabled = process.env.ENTRO_M05_INTEGRATION === "1";
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
if (enabled && existsSync(`${repoRoot}.env`)) process.loadEnvFile(`${repoRoot}.env`);

const runtime = openclaw_2026_10_34;
const workerIdentity = { serviceAccount: "entropanel-worker", namespace: "entropanel-system" };
const suffix = randomUUID().slice(0, 8);
const actorId = `test:m05-${suffix}`;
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

function isNotFound(error: unknown): boolean {
  const e = error as { code?: number; statusCode?: number; response?: { statusCode?: number } };
  return e?.code === 404 || e?.statusCode === 404 || e?.response?.statusCode === 404;
}

describe.skipIf(!enabled)("M05 instance lifecycle on K3s", () => {
  let pool: pg.Pool;
  let core: CoreV1Api;
  let apps: AppsV1Api;
  let worker: ChildProcess | undefined;
  const logs: string[] = [];
  const created: CreateInstanceResult[] = [];
  let token = "";
  let firstPodUid = "";
  let initializedAt: Date | undefined;

  async function finish(operationId: string) {
    return waitFor(`operation ${operationId} to finish`, STEP_TIMEOUT_MS, async () => {
      const { rows } = await pool.query<{ status: string; error_code: string | null; error_summary: string | null }>(
        "select status, error_code, error_summary from operations where id = $1",
        [operationId],
      );
      return ["SUCCEEDED", "FAILED", "CANCELLED"].includes(rows[0]!.status) ? rows[0] : undefined;
    });
  }

  async function lifecycle(instance: CreateInstanceResult, action: LifecycleAction) {
    const result = await requestLifecycle(pool, {
      instanceId: instance.instanceId,
      organizationId: DEFAULT_ORGANIZATION_ID,
      actorId,
      idempotencyKey: `m05-it-${randomUUID()}`,
      action,
    });
    expect(await finish(result.operationId)).toMatchObject({ status: "SUCCEEDED", error_code: null });
  }

  async function instanceRow(id: string) {
    const { rows } = await pool.query(
      `select observed_state, desired_state, generation, observed_generation, initialized_at, data_retained_at, deleted_at
         from instances where id = $1`,
      [id],
    );
    return rows[0];
  }

  async function gatewayPods(namespace: string) {
    const pods = await core.listNamespacedPod({ namespace, labelSelector: `${GATEWAY_APP_LABEL}=${GATEWAY_APP_VALUE}` });
    return pods.items;
  }

  async function readToken(namespace: string) {
    const secret = await core.readNamespacedSecret({ name: GATEWAY_SECRET, namespace });
    return Buffer.from(secret.data?.[runtime.tokenEnv] ?? "", "base64").toString();
  }

  async function namespaceGone(namespace: string) {
    try {
      await core.readNamespace({ name: namespace });
      return false;
    } catch (error) {
      if (isNotFound(error)) return true;
      throw error;
    }
  }

  beforeAll(() => {
    const { DATABASE_URL, REDIS_URL, ENTRO_WORKER_KUBECONFIG } = process.env;
    if (!DATABASE_URL || !REDIS_URL || !ENTRO_WORKER_KUBECONFIG) {
      throw new Error("DATABASE_URL, REDIS_URL and ENTRO_WORKER_KUBECONFIG must be set (see .env.example).");
    }
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    const admin = new KubeConfig();
    admin.loadFromFile(`${repoRoot}infra/dev-k3s/.kube/config`);
    core = admin.makeApiClient(CoreV1Api);
    apps = admin.makeApiClient(AppsV1Api);
    worker = spawn(process.execPath, ["--import", "tsx", "apps/worker/src/index.ts"], {
      cwd: repoRoot,
      env: { ...process.env, ENTRO_WORKER_RECOVERY_INTERVAL_MS: "2000", ENTRO_WORKER_QUEUED_GRACE_MS: "5000" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    worker.stdout?.on("data", (chunk: Buffer) => logs.push(chunk.toString()));
    worker.stderr?.on("data", (chunk: Buffer) => logs.push(chunk.toString()));
  });

  afterAll(async () => {
    if (worker && worker.exitCode === null && worker.signalCode === null) {
      const exited = new Promise((resolve) => worker!.once("exit", resolve));
      worker.kill("SIGTERM");
      await exited;
    }
    const workerConfig = new KubeConfig();
    workerConfig.loadFromFile(process.env.ENTRO_WORKER_KUBECONFIG!);
    const provisioner = createInstanceProvisioner(workerConfig, { worker: workerIdentity });
    for (const result of created) await provisioner.deleteInstance(result.instanceId);
    const ids = created.map((result) => result.instanceId);
    if (ids.length) {
      await pool.query("begin");
      await pool.query(
        "delete from outbox_events where operation_id in (select id from operations where instance_id = any($1::uuid[]))",
        [ids],
      );
      await pool.query("delete from instance_revisions where instance_id = any($1::uuid[])", [ids]);
      await pool.query("delete from operations where instance_id = any($1::uuid[])", [ids]);
      await pool.query("delete from instance_resources where instance_id = any($1::uuid[])", [ids]);
      await pool.query("delete from instances where id = any($1::uuid[])", [ids]);
      await pool.query("commit");
    }
    await pool?.end();
  }, 600_000);

  it("creates two instances", async () => {
    for (const n of ["a", "b"]) {
      created.push(
        await requestCreateInstance(pool, {
          name: `m05-it-${suffix}-${n}`,
          profile: "small",
          runtimeVersion: runtime.version,
          idempotencyKey: `m05-it-${suffix}-${n}`,
          actorId,
        }),
      );
    }
    for (const result of created) expect(await finish(result.operationId)).toMatchObject({ status: "SUCCEEDED" });
    const a = created[0]!;
    token = await readToken(a.namespace);
    expect(token.length).toBeGreaterThanOrEqual(32);
    initializedAt = (await instanceRow(a.instanceId)).initialized_at;
    firstPodUid = (await gatewayPods(a.namespace))[0]!.metadata!.uid!;
  }, 2 * STEP_TIMEOUT_MS);

  it("stops the Gateway and keeps volumes and credentials", async () => {
    const a = created[0]!;
    await lifecycle(a, { kind: "stop" });
    expect(await instanceRow(a.instanceId)).toMatchObject({ observed_state: "STOPPED", desired_state: "STOPPED" });
    const deployment = await apps.readNamespacedDeployment({ name: GATEWAY_NAME, namespace: a.namespace });
    expect(deployment.spec?.replicas).toBe(0);
    expect(await gatewayPods(a.namespace)).toHaveLength(0);
    const claims = await core.listNamespacedPersistentVolumeClaim({ namespace: a.namespace });
    expect(claims.items.map((c) => c.metadata?.name).sort()).toEqual(Object.values(PVC).sort());
    expect(await readToken(a.namespace)).toBe(token);
  }, STEP_TIMEOUT_MS);

  it("starts it again with the same state and without re-running init", async () => {
    const a = created[0]!;
    await lifecycle(a, { kind: "start" });
    const row = await instanceRow(a.instanceId);
    expect(row).toMatchObject({ observed_state: "RUNNING" });
    expect(row.initialized_at).toEqual(initializedAt);
    expect(await readToken(a.namespace)).toBe(token);
    const pods = await gatewayPods(a.namespace);
    expect(pods).toHaveLength(1);
    expect(pods[0]!.metadata!.uid).not.toBe(firstPodUid);
    firstPodUid = pods[0]!.metadata!.uid!;
  }, STEP_TIMEOUT_MS);

  it("restarts with a fresh pod", async () => {
    const a = created[0]!;
    await lifecycle(a, { kind: "restart" });
    expect(await instanceRow(a.instanceId)).toMatchObject({ observed_state: "RUNNING" });
    const pods = await gatewayPods(a.namespace);
    expect(pods).toHaveLength(1);
    expect(pods[0]!.metadata!.uid).not.toBe(firstPodUid);
  }, STEP_TIMEOUT_MS);

  it("resizes compute and keeps storage", async () => {
    const a = created[0]!;
    await lifecycle(a, { kind: "update", profile: "standard" });
    const row = await instanceRow(a.instanceId);
    expect(row).toMatchObject({ observed_state: "RUNNING" });
    expect(row.observed_generation).toBe(row.generation);
    const deployment = await apps.readNamespacedDeployment({ name: GATEWAY_NAME, namespace: a.namespace });
    const container = deployment.spec!.template.spec!.containers[0]!;
    // Kubernetes stores quantities canonically: 4096Mi reads back as 4Gi.
    expect(container.resources?.limits?.memory).toBe("4Gi");
    expect(deployment.status?.readyReplicas).toBe(1);
    const state = await core.readNamespacedPersistentVolumeClaim({ name: PVC.state, namespace: a.namespace });
    expect(state.spec?.resources?.requests?.storage).toBe("5Gi");
  }, STEP_TIMEOUT_MS);

  it("deletes keeping data: no Gateway, namespace locked, volumes kept", async () => {
    const a = created[0]!;
    await lifecycle(a, { kind: "delete", mode: "RETAIN", confirmName: `m05-it-${suffix}-a` });
    const row = await instanceRow(a.instanceId);
    expect(row).toMatchObject({ observed_state: "DELETED", deleted_at: null });
    expect(row.data_retained_at).not.toBeNull();
    await expect(apps.readNamespacedDeployment({ name: GATEWAY_NAME, namespace: a.namespace })).rejects.toSatisfy(isNotFound);
    const quota = await core.readNamespacedResourceQuota({ name: "instance-quota", namespace: a.namespace });
    expect(quota.spec?.hard?.pods).toBe("0");
    const claims = await core.listNamespacedPersistentVolumeClaim({ namespace: a.namespace });
    expect(claims.items).toHaveLength(Object.values(PVC).length);
    expect(await readToken(a.namespace)).toBe(token);
  }, STEP_TIMEOUT_MS);

  it("purges kept data, and purges another instance directly", async () => {
    const [a, b] = created as [CreateInstanceResult, CreateInstanceResult];
    await lifecycle(a, { kind: "delete", mode: "PURGE", confirmName: `m05-it-${suffix}-a` });
    await lifecycle(b, { kind: "delete", mode: "PURGE", confirmName: `m05-it-${suffix}-b` });
    for (const instance of [a, b]) {
      expect(await namespaceGone(instance.namespace)).toBe(true);
      const row = await instanceRow(instance.instanceId);
      expect(row).toMatchObject({ observed_state: "DELETED" });
      expect(row.deleted_at).not.toBeNull();
    }
    expect(logs.join("").includes(token), "a Gateway token appeared in worker logs").toBe(false);
  }, 2 * STEP_TIMEOUT_MS);
});
