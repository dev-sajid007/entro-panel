/**
 * M05 model configuration test against real PostgreSQL, Redis and the disposable K3s cluster.
 * Run with `pnpm test:m05:config` after `docker compose -p entropanel-dev up -d`, `pnpm db:migrate`
 * and `infra/dev-k3s/cluster.sh up`. Stop any running `pnpm dev:worker` first: it would take the jobs.
 *
 * Uses fake provider keys generated per run (no provider is ever called) and a throwaway credential
 * key shared by this test and the worker it starts. Scenario: create; configure Anthropic + DeepSeek
 * with a default model; read the resulting OpenClaw config back from the volume; rotate a key;
 * remove a key; configure while stopped; purge. No key may appear in openclaw.json, Job logs or
 * worker logs, and the key Secret must hold exactly the current keys.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AppsV1Api, BatchV1Api, CoreV1Api, KubeConfig } from "@kubernetes/client-node";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createInstanceProvisioner } from "../../kubernetes/src/client/provisioner.js";
import { buildInstanceResources, GATEWAY_NAME, PROVIDER_SECRET } from "../../kubernetes/src/templates/instance.js";
import { GATEWAY_APP_LABEL, GATEWAY_APP_VALUE } from "../../kubernetes/src/templates/labels.js";
import { resourceProfiles } from "../../kubernetes/src/templates/profiles.js";
import { openclaw_2026_10_34 as runtime } from "../../openclaw-sdk/src/catalog.js";
import { requestConfigure } from "./config.js";
import { DEFAULT_ORGANIZATION_ID, requestCreateInstance, type CreateInstanceResult } from "./create.js";
import { loadCredentialKey } from "./credentials.js";
import { requestLifecycle } from "./lifecycle.js";

const enabled = process.env.ENTRO_M05_CONFIG_INTEGRATION === "1";
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
if (enabled && existsSync(`${repoRoot}.env`)) process.loadEnvFile(`${repoRoot}.env`);

const workerIdentity = { serviceAccount: "entropanel-worker", namespace: "entropanel-system" };
const suffix = randomUUID().slice(0, 8);
const actorId = `test:m05-config-${suffix}`;
const STEP_TIMEOUT_MS = 900_000;
const credentialKeyB64 = randomBytes(32).toString("base64");
const credentialKey = loadCredentialKey({ ENTRO_CREDENTIAL_KEY: credentialKeyB64 })!;
const fake = (prefix: string) => `${prefix}-test-${randomBytes(16).toString("hex")}`;
const keys = { anthropic: fake("sk-ant"), deepseek: fake("sk-ds"), anthropicRotated: fake("sk-ant") };

async function waitFor<T>(what: string, timeoutMs: number, probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

describe.skipIf(!enabled)("M05 model configuration on K3s", () => {
  let pool: pg.Pool;
  let core: CoreV1Api;
  let apps: AppsV1Api;
  let batch: BatchV1Api;
  let worker: ChildProcess | undefined;
  const logs: string[] = [];
  const jobLogs: string[] = [];
  let instance: CreateInstanceResult;
  let revision = 0;
  let inspections = 0;

  async function finish(operationId: string) {
    return waitFor(`operation ${operationId} to finish`, STEP_TIMEOUT_MS, async () => {
      const { rows } = await pool.query<{ status: string; error_code: string | null; error_summary: string | null }>(
        "select status, error_code, error_summary from operations where id = $1",
        [operationId],
      );
      return ["SUCCEEDED", "FAILED", "CANCELLED"].includes(rows[0]!.status) ? rows[0] : undefined;
    });
  }

  async function configure(change: { primaryModel?: string; setCredentials?: Record<string, string>; removeCredentials?: string[] }) {
    const result = await requestConfigure(pool, credentialKey, {
      instanceId: instance.instanceId,
      organizationId: DEFAULT_ORGANIZATION_ID,
      actorId,
      idempotencyKey: `m05-config-${randomUUID()}`,
      expectedRevision: revision,
      ...change,
    });
    expect(await finish(result.operationId)).toMatchObject({ status: "SUCCEEDED", error_code: null });
    revision += 1;
  }

  async function providerSecret(): Promise<Record<string, string>> {
    const secret = await core.readNamespacedSecret({ name: PROVIDER_SECRET, namespace: instance.namespace });
    return Object.fromEntries(Object.entries(secret.data ?? {}).map(([k, v]) => [k, Buffer.from(v, "base64").toString()]));
  }

  async function gatewayPodUid() {
    const pods = await core.listNamespacedPod({ namespace: instance.namespace, labelSelector: `${GATEWAY_APP_LABEL}=${GATEWAY_APP_VALUE}` });
    return pods.items.map((p) => p.metadata!.uid!);
  }

  /** Runs one read-only OpenClaw CLI command against the instance volumes (Gateway stopped) and returns its output. */
  async function inspect(command: string[]) {
    const name = `config-inspect-${++inspections}`;
    const job = buildInstanceResources({ instanceId: instance.instanceId, runtime, profile: resourceProfiles.small, storageClassName: "local-path" }).configJob(
      name,
      [["node", "openclaw.mjs", ...command]],
    );
    await batch.createNamespacedJob({ namespace: instance.namespace, body: job });
    await waitFor(`${name} to finish`, 300_000, async () => {
      const status = (await batch.readNamespacedJob({ name, namespace: instance.namespace })).status;
      return status?.succeeded || status?.failed ? true : undefined;
    });
    const pods = await core.listNamespacedPod({ namespace: instance.namespace, labelSelector: `job-name=${name}` });
    const output = await core.readNamespacedPodLog({ name: pods.items[0]!.metadata!.name!, namespace: instance.namespace, container: "config" });
    await batch.deleteNamespacedJob({ name, namespace: instance.namespace, propagationPolicy: "Background" });
    jobLogs.push(output);
    return output;
  }

  const jsonFrom = (output: string) => JSON.parse(output.slice(output.indexOf("{"), output.lastIndexOf("}") + 1)) as Record<string, unknown>;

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
    batch = admin.makeApiClient(BatchV1Api);
    worker = spawn(process.execPath, ["--import", "tsx", "apps/worker/src/index.ts"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        ENTRO_CREDENTIAL_KEY: credentialKeyB64,
        ENTRO_WORKER_RECOVERY_INTERVAL_MS: "2000",
        ENTRO_WORKER_QUEUED_GRACE_MS: "5000",
      },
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
    if (instance) {
      await createInstanceProvisioner(workerConfig, { worker: workerIdentity }).deleteInstance(instance.instanceId);
      const ids = [instance.instanceId];
      await pool.query("begin");
      await pool.query("delete from credential_staging where instance_id = any($1::uuid[])", [ids]);
      await pool.query("delete from instance_secrets where instance_id = any($1::uuid[])", [ids]);
      await pool.query("delete from instance_configs where instance_id = any($1::uuid[])", [ids]);
      await pool.query("delete from outbox_events where operation_id in (select id from operations where instance_id = any($1::uuid[]))", [ids]);
      await pool.query("delete from instance_revisions where instance_id = any($1::uuid[])", [ids]);
      await pool.query("delete from operations where instance_id = any($1::uuid[])", [ids]);
      await pool.query("delete from instance_resources where instance_id = any($1::uuid[])", [ids]);
      await pool.query("delete from instances where id = any($1::uuid[])", [ids]);
      await pool.query("commit");
    }
    await pool?.end();
  }, 600_000);

  it("creates an instance", async () => {
    instance = await requestCreateInstance(pool, {
      name: `m05-config-${suffix}`,
      profile: "small",
      runtimeVersion: runtime.version,
      idempotencyKey: `m05-config-${suffix}`,
      actorId,
    });
    expect(await finish(instance.operationId)).toMatchObject({ status: "SUCCEEDED" });
  }, STEP_TIMEOUT_MS);

  it("configures two providers and a default model on a running instance", async () => {
    const before = await gatewayPodUid();
    await configure({ primaryModel: "deepseek/deepseek-chat", setCredentials: { anthropic: keys.anthropic, deepseek: keys.deepseek } });
    expect(await providerSecret()).toEqual({ ANTHROPIC_API_KEY: keys.anthropic, DEEPSEEK_API_KEY: keys.deepseek });
    const deployment = await apps.readNamespacedDeployment({ name: GATEWAY_NAME, namespace: instance.namespace });
    expect(deployment.status?.readyReplicas).toBe(1);
    expect(deployment.spec!.template.spec!.containers[0]!.envFrom).toContainEqual({ secretRef: { name: PROVIDER_SECRET, optional: true } });
    const after = await gatewayPodUid();
    expect(after).toHaveLength(1);
    expect(after[0]).not.toBe(before[0]);
    const { rows } = await pool.query("select status from instance_configs where instance_id = $1 and revision = 1", [instance.instanceId]);
    expect(rows[0].status).toBe("APPLIED");
    const staged = await pool.query("select count(*)::int as n from credential_staging where instance_id = $1 and encrypted_payload is not null", [
      instance.instanceId,
    ]);
    expect(staged.rows[0].n).toBe(0);
  }, STEP_TIMEOUT_MS);

  it("wrote the model, allowlist and DeepSeek provider to openclaw.json, with no key in it", async () => {
    const stop = await requestLifecycle(pool, {
      instanceId: instance.instanceId,
      organizationId: DEFAULT_ORGANIZATION_ID,
      actorId,
      idempotencyKey: `m05-config-stop-${suffix}`,
      action: { kind: "stop" },
    });
    expect(await finish(stop.operationId)).toMatchObject({ status: "SUCCEEDED" });

    const defaults = jsonFrom(await inspect(["config", "get", "agents.defaults", "--json"]));
    expect(defaults).toMatchObject({ model: { primary: "deepseek/deepseek-chat" }, modelPolicy: { allow: ["anthropic/*", "deepseek/*"] } });
    const deepseek = jsonFrom(await inspect(["config", "get", "models.providers.deepseek", "--json"]));
    // `config get` masks every apiKey field (even a SecretRef's id); an env-sourced object proves no plaintext key.
    expect(deepseek).toMatchObject({ baseUrl: "https://api.deepseek.com/v1", apiKey: { source: "env" } });
    expect(await inspect(["secrets", "audit", "--check"])).toContain("plaintext=0");
    // The Gateway settings written by init are untouched.
    expect(jsonFrom(await inspect(["config", "get", "gateway", "--json"]))).toMatchObject({ mode: "local", bind: "lan", auth: { mode: "token" } });
  }, STEP_TIMEOUT_MS);

  it("configures a stopped instance without starting it", async () => {
    await configure({ primaryModel: "anthropic/claude-sonnet-4-6" });
    const deployment = await apps.readNamespacedDeployment({ name: GATEWAY_NAME, namespace: instance.namespace });
    expect(deployment.spec?.replicas).toBe(0);
    expect(await gatewayPodUid()).toHaveLength(0);
    const defaults = jsonFrom(await inspect(["config", "get", "agents.defaults.model", "--json"]));
    expect(defaults).toMatchObject({ primary: "anthropic/claude-sonnet-4-6" });
    const { rows } = await pool.query("select observed_state from instances where id = $1", [instance.instanceId]);
    expect(rows[0].observed_state).toBe("STOPPED");
  }, STEP_TIMEOUT_MS);

  it("rotates one key and removes another; the Secret holds exactly the current keys", async () => {
    const start = await requestLifecycle(pool, {
      instanceId: instance.instanceId,
      organizationId: DEFAULT_ORGANIZATION_ID,
      actorId,
      idempotencyKey: `m05-config-start-${suffix}`,
      action: { kind: "start" },
    });
    expect(await finish(start.operationId)).toMatchObject({ status: "SUCCEEDED" });

    await configure({ setCredentials: { anthropic: keys.anthropicRotated }, removeCredentials: ["deepseek"] });
    expect(await providerSecret()).toEqual({ ANTHROPIC_API_KEY: keys.anthropicRotated });
    const deployment = await apps.readNamespacedDeployment({ name: GATEWAY_NAME, namespace: instance.namespace });
    expect(deployment.status?.readyReplicas).toBe(1);
    const { rows } = await pool.query("select logical_key, rotation_version, applied_version from instance_secrets where instance_id = $1", [
      instance.instanceId,
    ]);
    expect(rows).toEqual([{ logical_key: "anthropic", rotation_version: 2, applied_version: 2 }]);
  }, STEP_TIMEOUT_MS);

  it("never wrote a key to worker or Job logs", () => {
    const all = logs.join("") + jobLogs.join("");
    for (const value of Object.values(keys)) expect(all.includes(value), "a provider key appeared in logs").toBe(false);
  });
});
