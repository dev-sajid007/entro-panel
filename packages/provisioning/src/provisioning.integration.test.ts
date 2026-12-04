/**
 * M03 end-to-end provisioning test against real PostgreSQL, Redis and the disposable K3s cluster.
 * Run with `pnpm test:m03` after `docker compose up -d`, `pnpm db:migrate` and
 * `infra/dev-k3s/cluster.sh up`. Stop any running `pnpm dev:worker` first: it would take the jobs.
 *
 * Scenario: two instances are requested, a worker is SIGKILLed while it is in the middle of
 * provisioning the first one, and a second worker process finishes both. The test then checks
 * idempotent replay, conflict rejection, one namespace per instance, healthy Gateways, and that
 * no Gateway token reached the worker logs. Everything it creates is removed afterwards.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AppsV1Api, CoreV1Api, KubeConfig } from "@kubernetes/client-node";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openclaw_2026_10_34 } from "../../openclaw-sdk/src/catalog.js";
import { createInstanceProvisioner } from "../../kubernetes/src/client/provisioner.js";
import { GATEWAY_NAME, GATEWAY_SECRET } from "../../kubernetes/src/templates/instance.js";
import { INSTANCE_ID_LABEL } from "../../kubernetes/src/templates/labels.js";
import { requestCreateInstance, type CreateInstanceResult } from "./create.js";
import { IdempotencyConflictError } from "./errors.js";

const enabled = process.env.ENTRO_M03_INTEGRATION === "1";
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
if (enabled && existsSync(`${repoRoot}.env`)) process.loadEnvFile(`${repoRoot}.env`);

const runtime = openclaw_2026_10_34;
const workerIdentity = { serviceAccount: "entropanel-worker", namespace: "entropanel-system" };
const LEASE_MS = 15_000;
const suffix = randomUUID().slice(0, 8);
const actorId = `test:m03-${suffix}`;

interface WorkerProcess {
  readonly child: ChildProcess;
  readonly logs: string[];
}

function startWorker(): WorkerProcess {
  const child = spawn(process.execPath, ["--import", "tsx", "apps/worker/src/index.ts"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ENTRO_WORKER_LEASE_MS: String(LEASE_MS),
      ENTRO_WORKER_RECOVERY_INTERVAL_MS: "2000",
      ENTRO_WORKER_QUEUED_GRACE_MS: "5000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs: string[] = [];
  child.stdout?.on("data", (chunk: Buffer) => logs.push(chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => logs.push(chunk.toString()));
  return { child, logs };
}

async function stopWorker(worker: WorkerProcess | undefined, signal: NodeJS.Signals = "SIGTERM") {
  if (!worker || worker.child.exitCode !== null || worker.child.signalCode !== null) return;
  const exited = new Promise((resolve) => worker.child.once("exit", resolve));
  worker.child.kill(signal);
  await exited;
}

async function waitFor<T>(what: string, timeoutMs: number, probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

describe.skipIf(!enabled)("M03 provisioning across a worker crash", () => {
  let pool: pg.Pool;
  let admin: KubeConfig;
  const created: CreateInstanceResult[] = [];
  const workers: WorkerProcess[] = [];
  const requests = [1, 2].map((n) => ({
    name: `m03-it-${suffix}-${n}`,
    profile: "small",
    runtimeVersion: runtime.version,
    idempotencyKey: `m03-it-${suffix}-${n}`,
    actorId,
  }));

  async function operation(id: string) {
    const { rows } = await pool.query(
      "select status, stage, attempt_count, lease_owner, error_code from operations where id = $1",
      [id],
    );
    return rows[0] as { status: string; stage: string | null; attempt_count: number; lease_owner: string | null; error_code: string | null };
  }

  beforeAll(() => {
    const { DATABASE_URL, REDIS_URL, ENTRO_WORKER_KUBECONFIG } = process.env;
    if (!DATABASE_URL || !REDIS_URL || !ENTRO_WORKER_KUBECONFIG) {
      throw new Error("DATABASE_URL, REDIS_URL and ENTRO_WORKER_KUBECONFIG must be set (see .env.example).");
    }
    pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
    admin = new KubeConfig();
    admin.loadFromFile(`${repoRoot}infra/dev-k3s/.kube/config`);
  });

  afterAll(async () => {
    for (const worker of workers) await stopWorker(worker, "SIGKILL");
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
      await pool.query("delete from operations where instance_id = any($1::uuid[])", [ids]);
      await pool.query("delete from instance_resources where instance_id = any($1::uuid[])", [ids]);
      await pool.query("delete from instances where id = any($1::uuid[])", [ids]);
      await pool.query("commit");
    }
    await pool?.end();
  }, 600_000);

  it("records requests idempotently and rejects a conflicting replay", async () => {
    for (const request of requests) {
      const result = await requestCreateInstance(pool, request);
      expect(result.replayed).toBe(false);
      created.push(result);
    }
    const replay = await requestCreateInstance(pool, requests[0]!);
    expect(replay).toEqual({ ...created[0], replayed: true });
    await expect(requestCreateInstance(pool, { ...requests[0]!, profile: "standard" })).rejects.toBeInstanceOf(
      IdempotencyConflictError,
    );
    const { rows } = await pool.query("select count(*)::int as n from operations where actor_id = $1", [actorId]);
    expect(rows[0].n).toBe(2);
  });

  it("finishes both instances after the first worker is killed mid-provisioning", async () => {
    const [first, second] = created as [CreateInstanceResult, CreateInstanceResult];

    const crashing = startWorker();
    workers.push(crashing);
    const interrupted = await waitFor("the first worker to reach the init or gateway stage", 300_000, async () => {
      const state = await operation(first.operationId);
      return state.status === "RUNNING" && (state.stage === "init" || state.stage === "gateway") ? state : undefined;
    });
    await stopWorker(crashing, "SIGKILL");
    expect(interrupted.attempt_count).toBe(1);

    const survivor = startWorker();
    workers.push(survivor);
    for (const result of [first, second]) {
      const final = await waitFor(`operation ${result.operationId} to finish`, 900_000, async () => {
        const state = await operation(result.operationId);
        return ["SUCCEEDED", "FAILED", "CANCELLED"].includes(state.status) ? state : undefined;
      });
      expect(final).toMatchObject({ status: "SUCCEEDED", error_code: null });
    }

    // The interrupted operation was claimed again by the second worker after the lease expired.
    expect((await operation(first.operationId)).attempt_count).toBeGreaterThanOrEqual(2);
    expect(survivor.logs.join("")).toContain(first.operationId);

    const { rows } = await pool.query(
      "select id, observed_state, observed_generation, generation, initialized_at from instances where id = any($1::uuid[])",
      [[first.instanceId, second.instanceId]],
    );
    for (const row of rows) {
      expect(row.observed_state).toBe("RUNNING");
      expect(row.observed_generation).toBe(row.generation);
      expect(row.initialized_at).not.toBeNull();
    }
  }, 1_500_000);

  it("left exactly one namespace and one healthy Gateway per instance, and no token in the logs", async () => {
    const core = admin.makeApiClient(CoreV1Api);
    const apps = admin.makeApiClient(AppsV1Api);
    for (const result of created) {
      const namespaces = await core.listNamespace({ labelSelector: `${INSTANCE_ID_LABEL}=${result.instanceId}` });
      expect(namespaces.items.map((ns) => ns.metadata?.name)).toEqual([result.namespace]);

      const deployment = await apps.readNamespacedDeployment({ name: GATEWAY_NAME, namespace: result.namespace });
      expect(deployment.status?.readyReplicas).toBe(1);

      // Compare without ever printing the token.
      const secret = await core.readNamespacedSecret({ name: GATEWAY_SECRET, namespace: result.namespace });
      const token = Buffer.from(secret.data?.[runtime.tokenEnv] ?? "", "base64").toString();
      expect(token.length).toBeGreaterThanOrEqual(32);
      const leaked = workers.some((worker) => worker.logs.join("").includes(token));
      expect(leaked, "a Gateway token appeared in worker logs").toBe(false);
    }
  });
});
