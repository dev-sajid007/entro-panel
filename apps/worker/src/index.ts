import { isAbsolute } from "node:path";
import { loadCredentialKey } from "../../../packages/provisioning/src/credentials.js";
import { KubeConfig } from "@kubernetes/client-node";
import { Redis } from "ioredis";
import { connectDatabase } from "../../../packages/database/src/client.js";
import { startWorkerService, type WorkerService } from "./service.js";

const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const kubeconfigPath = process.env.ENTRO_WORKER_KUBECONFIG;
if (!databaseUrl || !redisUrl) {
  console.error("DATABASE_URL and REDIS_URL are required.");
  process.exit(1);
}
if (kubeconfigPath && !isAbsolute(kubeconfigPath)) {
  console.error("ENTRO_WORKER_KUBECONFIG must be an absolute file path.");
  process.exit(1);
}

function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    console.error(`${name} must be a positive integer.`);
    process.exit(1);
  }
  return value;
}

const { pool } = connectDatabase(databaseUrl);
let service: WorkerService | undefined;

async function shutdown() {
  await service?.stop();
  await pool.end();
}

try {
  const probe = new Redis(redisUrl, { lazyConnect: true, connectTimeout: 5000, maxRetriesPerRequest: 1, retryStrategy: () => null });
  await probe.connect();
  await Promise.all([pool.query("select 1"), probe.ping()]);
  probe.disconnect();
} catch {
  console.error("Worker could not connect to PostgreSQL or Redis.");
  await pool.end();
  process.exit(1);
}

if (!kubeconfigPath) {
  console.log("Worker connected to PostgreSQL and Redis. ENTRO_WORKER_KUBECONFIG is not set, so provisioning is disabled.");
} else {
  const kubeConfig = new KubeConfig();
  kubeConfig.loadFromFile(kubeconfigPath);
  service = await startWorkerService({
    pool,
    redisUrl,
    kubeConfig,
    storageClassName: process.env.ENTRO_STORAGE_CLASS ?? "local-path",
    identity: {
      serviceAccount: process.env.ENTRO_WORKER_SERVICE_ACCOUNT ?? "entropanel-worker",
      namespace: process.env.ENTRO_WORKER_NAMESPACE ?? "entropanel-system",
    },
    observer: {
      serviceAccount: process.env.ENTRO_OBSERVER_SERVICE_ACCOUNT ?? "entropanel-readonly",
      namespace: process.env.ENTRO_WORKER_NAMESPACE ?? "entropanel-system",
    },
    leaseMs: positiveInt("ENTRO_WORKER_LEASE_MS", 60_000),
    recoveryIntervalMs: positiveInt("ENTRO_WORKER_RECOVERY_INTERVAL_MS", 15_000),
    queuedGraceMs: positiveInt("ENTRO_WORKER_QUEUED_GRACE_MS", 30_000),
    credentialKey: loadCredentialKey(),
  });
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void shutdown().finally(() => process.exit(0));
  });
}
