import type { ManagedModelConfig, RuntimeContract } from "../../openclaw-sdk/src/contracts.js";
import type { ResourceProfile } from "../../kubernetes/src/templates/profiles.js";
import { classifyError, LeaseLostError, ProvisioningError } from "./errors.js";

/** Create stages, in order. Each is idempotent, so a resumed operation re-runs its current stage safely. */
export const CREATE_STAGES = ["namespace", "secret", "init", "gateway", "health"] as const;

/**
 * Stage plans per operation type. Every stage is idempotent and safe to re-run after a crash.
 * - Stop scales the Gateway to zero and waits until no Gateway pod is left; volumes and the Secret stay.
 * - Restart is a full stop then start, so two Gateways never write the same state volume.
 * - Update re-applies quota/limits and the Gateway with the new compute resources (storage is unchanged).
 * - Delete stops the Gateway, then either purges the namespace and volumes or keeps them locked.
 * - Configure stops the Gateway, writes provider keys to their Secret and the managed model config
 *   to the state volume (never two writers), then starts it again if it should be running.
 */
export const OPERATION_STAGES = {
  CREATE: CREATE_STAGES,
  START: ["baseline", "gateway", "health"],
  STOP: ["scale-down", "wait-stopped"],
  RESTART: ["scale-down", "wait-stopped", "gateway", "health"],
  UPDATE: ["baseline", "gateway", "health"],
  DELETE: ["scale-down", "wait-stopped", "cleanup"],
  CONFIGURE: ["scale-down", "wait-stopped", "credentials", "config", "gateway", "health"],
} as const;

export type OperationType = keyof typeof OPERATION_STAGES;
export type Stage = (typeof OPERATION_STAGES)[OperationType][number];

export const MAX_ATTEMPTS = 5;

export type DeleteMode = "PURGE" | "RETAIN";

export interface OperationParams {
  readonly deleteMode?: DeleteMode;
  /** CONFIGURE: the instance_configs revision to apply. */
  readonly configRevision?: number;
  /** CONFIGURE: staged (encrypted) credentials to write, by provider. Never the values. */
  readonly credentials?: readonly { readonly provider: string; readonly stagingId: string }[];
  /** CONFIGURE: providers whose keys are removed. */
  readonly remove?: readonly string[];
}

/** What a CONFIGURE operation applies. `set` holds decrypted keys: keep it in memory only. */
export interface Configuration {
  readonly revision: number;
  readonly config: ManagedModelConfig;
  /** Environment variable name to key value. */
  readonly set: Readonly<Record<string, string>>;
  /** Environment variable names to remove. */
  readonly remove: readonly string[];
}

export interface ClaimedOperation {
  readonly id: string;
  readonly instanceId: string;
  readonly type: string;
  readonly stage: string | null;
  readonly targetGeneration: number;
  /** Incremented by each successful claim, including this one. */
  readonly attemptCount: number;
  readonly params: OperationParams;
}

export interface OperationContext {
  readonly instanceId: string;
  readonly desiredState: string;
  readonly generation: number;
  readonly initializedAt: Date | null;
  readonly runtime: RuntimeContract;
  readonly profile: ResourceProfile;
}

export type TransitionalState = "PROVISIONING" | "STARTING" | "STOPPING" | "RESTARTING" | "UPDATING" | "DELETING";

export interface FinalState {
  readonly observedState: "RUNNING" | "STOPPED" | "DELETED";
  /** Delete with "keep data": the namespace, volumes and Secret remain, locked. */
  readonly dataRetained?: boolean;
  /** Delete with purge: everything is gone; the instance becomes a tombstone. */
  readonly purged?: boolean;
}

/**
 * Durable operation state. Every mutating call after `claim` is fenced on the lease owner and
 * throws LeaseLostError if another worker has taken over, so a stalled worker cannot overwrite progress.
 */
export interface OperationStore {
  claim(operationId: string, owner: string, leaseMs: number): Promise<ClaimedOperation | undefined>;
  loadContext(operation: ClaimedOperation): Promise<OperationContext>;
  /** Records the stage being worked on and renews the lease. */
  enterStage(operationId: string, owner: string, stage: Stage, leaseMs: number): Promise<void>;
  heartbeat(operationId: string, owner: string, leaseMs: number): Promise<void>;
  setObservedState(operationId: string, owner: string, state: TransitionalState): Promise<void>;
  markInitialized(operationId: string, owner: string): Promise<void>;
  /** CONFIGURE: the revision and decrypted staged keys. Throws a terminal error if a staged key expired. */
  loadConfiguration(operation: ClaimedOperation, context: OperationContext): Promise<Configuration>;
  succeed(operationId: string, owner: string, final: FinalState): Promise<void>;
  /** Keeps the operation RUNNING with an expired lease and the last error, so it can be claimed again. */
  releaseForRetry(operationId: string, owner: string, error: ProvisioningError): Promise<void>;
  fail(operationId: string, owner: string, error: ProvisioningError): Promise<void>;
  cancel(operationId: string, owner: string, reason: string): Promise<void>;
}

type Heartbeat = () => Promise<void>;

/** Cluster-side actions for one instance. Implementations must be idempotent. */
export interface InstanceRuntime {
  /** Namespace, worker binding, quota, limits, policies and volumes. Re-applying updates quota and limits. */
  provisionBaseline(context: OperationContext): Promise<void>;
  ensureSecret(context: OperationContext): Promise<void>;
  /** Runs the init Job to completion. Throws ProvisioningError on failure or timeout. */
  initialize(context: OperationContext, heartbeat: Heartbeat): Promise<void>;
  /** Applies the Gateway with one replica and waits for the current generation to be ready. */
  deployGateway(context: OperationContext, heartbeat: Heartbeat): Promise<void>;
  /** Applies the Gateway spec with zero replicas (keeps a stopped instance's spec current). */
  applyStoppedGateway(context: OperationContext): Promise<void>;
  /** Authenticated Gateway health check from inside the instance namespace. */
  verifyHealth(context: OperationContext, attempt: number, heartbeat: Heartbeat): Promise<void>;
  /** Scales an existing Gateway to zero. A missing Gateway or namespace is already stopped. */
  scaleDown(context: OperationContext): Promise<void>;
  /** Waits until no Gateway pod exists, including terminating ones. */
  waitStopped(context: OperationContext, heartbeat: Heartbeat): Promise<void>;
  /** Removes the Gateway workload and locks the namespace (no pods); keeps volumes and the Secret. */
  retainData(context: OperationContext): Promise<void>;
  /** Deletes the namespace and waits until it and its volumes are gone. */
  purge(context: OperationContext, heartbeat: Heartbeat): Promise<void>;
  /** Sets and removes provider keys in the instance's provider Secret. Never logs values. */
  writeCredentials(context: OperationContext, set: Readonly<Record<string, string>>, remove: readonly string[]): Promise<void>;
  /** Runs the adapter's config commands in a one-off Job against the stopped instance's volumes. */
  applyConfig(context: OperationContext, configuration: Configuration, attempt: number, heartbeat: Heartbeat): Promise<void>;
}

export interface EngineDeps {
  readonly store: OperationStore;
  readonly runtime: InstanceRuntime;
  /** Unique per worker process, e.g. `${hostname}:${pid}:${uuid}`. */
  readonly workerId: string;
  readonly leaseMs: number;
  /** Optional hook for tests: called after each stage completes. */
  readonly afterStage?: (stage: Stage) => Promise<void>;
}

export type RunOutcome =
  | { readonly kind: "succeeded" }
  | { readonly kind: "skipped"; readonly reason: "not-claimable" | "lease-lost" }
  | { readonly kind: "cancelled"; readonly reason: string }
  | { readonly kind: "failed"; readonly code: string }
  /** `attempt` is the claim count so far; the follow-up job performs claim `attempt + 1`. */
  | { readonly kind: "retry"; readonly code: string; readonly delayMs: number; readonly attempt: number };

export function retryDelayMs(attempt: number): number {
  return Math.min(5 * 60_000, 5_000 * 2 ** Math.max(0, attempt - 1));
}

/** The desired states under which each operation type still makes sense. */
const REQUIRED_DESIRED: Record<OperationType, readonly string[]> = {
  CREATE: ["RUNNING"],
  START: ["RUNNING"],
  STOP: ["STOPPED"],
  RESTART: ["RUNNING"],
  UPDATE: ["RUNNING", "STOPPED"],
  DELETE: ["DELETED"],
  CONFIGURE: ["RUNNING", "STOPPED"],
};

const IN_PROGRESS_STATE: Record<OperationType, TransitionalState> = {
  CREATE: "PROVISIONING",
  START: "STARTING",
  STOP: "STOPPING",
  RESTART: "RESTARTING",
  UPDATE: "UPDATING",
  DELETE: "DELETING",
  CONFIGURE: "UPDATING",
};

function isOperationType(type: string): type is OperationType {
  return Object.hasOwn(OPERATION_STAGES, type);
}

export async function runOperation(operationId: string, deps: EngineDeps): Promise<RunOutcome> {
  const { store, runtime, workerId: owner, leaseMs } = deps;
  const operation = await store.claim(operationId, owner, leaseMs);
  if (!operation) return { kind: "skipped", reason: "not-claimable" };

  try {
    const type = operation.type;
    if (!isOperationType(type)) {
      throw new ProvisioningError("UNSUPPORTED_OPERATION", `Operation type ${type} is not supported.`, false);
    }
    const context = await store.loadContext(operation);
    // A newer request supersedes this one: never act on stale intent.
    if (!REQUIRED_DESIRED[type].includes(context.desiredState) || context.generation !== operation.targetGeneration) {
      const reason = "The instance's desired state changed after this operation was queued.";
      await store.cancel(operation.id, owner, reason);
      return { kind: "cancelled", reason };
    }
    if (type !== "CREATE" && type !== "DELETE" && !context.initializedAt) {
      throw new ProvisioningError("NOT_INITIALIZED", "The instance was never initialized. Retry its create operation instead.", false);
    }
    const deleteMode: DeleteMode = operation.params.deleteMode ?? "PURGE";
    const running = context.desiredState === "RUNNING";

    const heartbeat = () => store.heartbeat(operation.id, owner, leaseMs);
    const stages: readonly Stage[] = OPERATION_STAGES[type];
    const resumeAt = Math.max(0, stages.indexOf(operation.stage as Stage));
    await store.setObservedState(operation.id, owner, IN_PROGRESS_STATE[type]);

    for (const stage of stages.slice(resumeAt)) {
      await store.enterStage(operation.id, owner, stage, leaseMs);
      switch (stage) {
        case "namespace":
        case "baseline":
          await runtime.provisionBaseline(context);
          break;
        case "secret":
          await runtime.ensureSecret(context);
          break;
        case "init":
          // Durable marker: never re-run initialization over existing state.
          if (!context.initializedAt) {
            await runtime.initialize(context, heartbeat);
            await store.markInitialized(operation.id, owner);
          }
          break;
        case "gateway":
          if (running) {
            if (type === "CREATE") await store.setObservedState(operation.id, owner, "STARTING");
            await runtime.deployGateway(context, heartbeat);
          } else {
            await runtime.applyStoppedGateway(context);
          }
          break;
        case "health":
          if (running) await runtime.verifyHealth(context, operation.attemptCount, heartbeat);
          break;
        case "scale-down":
          await runtime.scaleDown(context);
          break;
        case "wait-stopped":
          await runtime.waitStopped(context, heartbeat);
          break;
        case "credentials": {
          const configuration = await store.loadConfiguration(operation, context);
          await runtime.writeCredentials(context, configuration.set, configuration.remove);
          break;
        }
        case "config":
          await runtime.applyConfig(context, await store.loadConfiguration(operation, context), operation.attemptCount, heartbeat);
          break;
        case "cleanup":
          if (deleteMode === "PURGE") await runtime.purge(context, heartbeat);
          else await runtime.retainData(context);
          break;
      }
      await deps.afterStage?.(stage);
    }

    const final: FinalState =
      type === "DELETE"
        ? deleteMode === "PURGE"
          ? { observedState: "DELETED", purged: true }
          : { observedState: "DELETED", dataRetained: true }
        : { observedState: running ? "RUNNING" : "STOPPED" };
    await store.succeed(operation.id, owner, final);
    return { kind: "succeeded" };
  } catch (error) {
    if (error instanceof LeaseLostError) return { kind: "skipped", reason: "lease-lost" };
    const failure = classifyError(error);
    try {
      if (failure.retryable && operation.attemptCount < MAX_ATTEMPTS) {
        await store.releaseForRetry(operation.id, owner, failure);
        return {
          kind: "retry",
          code: failure.code,
          delayMs: retryDelayMs(operation.attemptCount),
          attempt: operation.attemptCount,
        };
      }
      await store.fail(operation.id, owner, failure);
      return { kind: "failed", code: failure.code };
    } catch (recordError) {
      if (recordError instanceof LeaseLostError) return { kind: "skipped", reason: "lease-lost" };
      throw recordError;
    }
  }
}
