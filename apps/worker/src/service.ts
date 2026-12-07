import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { KubeConfig } from "@kubernetes/client-node";
import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import type pg from "pg";
import { createInstanceProvisioner } from "../../../packages/kubernetes/src/client/provisioner.js";
import type { WorkerIdentity } from "../../../packages/kubernetes/src/templates/instance.js";
import type { CredentialKey } from "../../../packages/provisioning/src/credentials.js";
import { runOperation, type RunOutcome } from "../../../packages/provisioning/src/engine.js";
import { createKubernetesRuntime } from "../../../packages/provisioning/src/kubernetes-runtime.js";
import {
  createPostgresStore,
  dispatchOutbox,
  findRecoverableOperations,
} from "../../../packages/provisioning/src/postgres-store.js";

export const OPERATIONS_QUEUE = "entropanel-operations";

export interface WorkerServiceConfig {
  readonly pool: pg.Pool;
  readonly redisUrl: string;
  readonly kubeConfig: KubeConfig;
  readonly storageClassName: string;
  readonly identity: WorkerIdentity;
  /** The API's read-only identity; the worker binds it to the observer role in each instance namespace. */
  readonly observer?: WorkerIdentity;
  readonly leaseMs?: number;
  readonly dispatchIntervalMs?: number;
  readonly recoveryIntervalMs?: number;
  /** How long a QUEUED operation with a published event may wait before its job is presumed lost. */
  readonly queuedGraceMs?: number;
  readonly pollMs?: number;
  /** Decrypts staged provider keys for configure operations; without it they fail with CREDENTIAL_KEY_MISSING. */
  readonly credentialKey?: CredentialKey | undefined;
  readonly log?: (event: Record<string, unknown>) => void;
}

export interface WorkerService {
  readonly workerId: string;
  stop(): Promise<void>;
}

interface OperationJob {
  readonly operationId: string;
}

/** Structured log line. Callers pass identifiers and codes only, never tokens or Secret data. */
function defaultLog(event: Record<string, unknown>) {
  console.log(JSON.stringify({ time: new Date().toISOString(), ...event }));
}

export async function startWorkerService(config: WorkerServiceConfig): Promise<WorkerService> {
  const log = config.log ?? defaultLog;
  const workerId = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  const leaseMs = config.leaseMs ?? 60_000;
  // BullMQ blocking connections need maxRetriesPerRequest: null.
  const queueConnection = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
  const workerConnection = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
  const queue = new Queue<OperationJob>(OPERATIONS_QUEUE, { connection: queueConnection });

  /**
   * Job IDs are `<operation>-a<claims so far>`: the job that performs claim N+1 is `-aN`.
   * BullMQ ignores an add while a job with that ID exists, and finished jobs are removed, so
   * re-enqueueing after a lost or stalled job is safe and never runs two jobs for one attempt.
   * The engine's lease claim is the real guard against concurrent execution.
   */
  async function enqueue(operationId: string, attempt: number, delayMs = 0) {
    await queue.add(
      "operation",
      { operationId },
      { jobId: `${operationId}-a${attempt}`, delay: delayMs, attempts: 1, removeOnComplete: true, removeOnFail: true },
    );
  }

  const provisioner = createInstanceProvisioner(config.kubeConfig, { worker: config.identity, observer: config.observer });
  const deps = {
    store: createPostgresStore(config.pool, { credentialKey: config.credentialKey }),
    runtime: createKubernetesRuntime({
      provisioner,
      storageClassName: config.storageClassName,
      ...(config.pollMs ? { pollMs: config.pollMs } : {}),
    }),
    workerId,
    leaseMs,
  };

  const worker = new Worker<OperationJob>(
    OPERATIONS_QUEUE,
    async (job) => {
      const { operationId } = job.data;
      log({ msg: "operation started", operationId, job: job.id, workerId });
      let outcome: RunOutcome;
      try {
        outcome = await runOperation(operationId, deps);
      } catch (error) {
        // Store unreachable: leave the lease to expire; the recovery sweep re-enqueues the operation.
        log({ msg: "operation interrupted", operationId, error: error instanceof Error ? error.name : "Error" });
        return;
      }
      log({ msg: "operation finished", operationId, outcome });
      if (outcome.kind === "retry") await enqueue(operationId, outcome.attempt, outcome.delayMs);
    },
    { connection: workerConnection, concurrency: 1, lockDuration: leaseMs, autorun: true },
  );
  worker.on("error", (error) => log({ msg: "queue error", error: error.name }));

  let stopping = false;
  const loops: Promise<void>[] = [];
  function every(ms: number, name: string, task: () => Promise<void>) {
    loops.push(
      (async () => {
        while (!stopping) {
          try {
            await task();
          } catch (error) {
            log({ msg: `${name} failed`, error: error instanceof Error ? error.name : "Error" });
          }
          await new Promise((resolve) => setTimeout(resolve, ms));
        }
      })(),
    );
  }

  every(config.dispatchIntervalMs ?? 1000, "outbox dispatch", async () => {
    const published = await dispatchOutbox(config.pool, (event) => enqueue(event.operationId, 0));
    if (published) log({ msg: "outbox dispatched", count: published });
  });
  every(config.recoveryIntervalMs ?? 15_000, "recovery sweep", async () => {
    const recoverable = await findRecoverableOperations(config.pool, config.queuedGraceMs ?? 30_000);
    for (const operation of recoverable) {
      await enqueue(operation.id, operation.attemptCount);
      log({ msg: "operation re-enqueued", operationId: operation.id, attempt: operation.attemptCount });
    }
  });

  log({ msg: "worker started", workerId, queue: OPERATIONS_QUEUE });

  return {
    workerId,
    async stop() {
      stopping = true;
      await worker.close();
      await queue.close();
      await Promise.all(loops);
      queueConnection.disconnect();
      workerConnection.disconnect();
    },
  };
}
