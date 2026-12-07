import {
  ApiException,
  AppsV1Api,
  BatchV1Api,
  CoreV1Api,
  KubeConfig,
  KubernetesObjectApi,
  PatchStrategy,
  type KubernetesObject,
  type V1Namespace,
  type V1Secret,
} from "@kubernetes/client-node";
import { buildObserverRoleBinding, buildWorkerRoleBinding, PROVIDER_SECRET, type InstanceResources, type WorkerIdentity } from "../templates/instance.js";
import { COMPONENT_LABEL, FIELD_MANAGER, instanceLabels, instanceNamespace, isManagedBy } from "../templates/labels.js";

/** An object with the instance's name exists but EntroPanel did not create it for this instance. */
export class NamespaceCollisionError extends Error {
  constructor(readonly namespace: string) {
    super(`Namespace ${namespace} exists and is not managed by EntroPanel for this instance; refusing to adopt it.`);
    this.name = "NamespaceCollisionError";
  }
}

export class CleanupTimeoutError extends Error {
  constructor(readonly namespace: string, readonly remaining: string[]) {
    super(`Cleanup of ${namespace} did not finish in time; still present: ${remaining.join(", ")}.`);
    this.name = "CleanupTimeoutError";
  }
}

export interface ProvisionerOptions {
  readonly worker: WorkerIdentity;
  /** The API's read-only identity, bound to the observer role in each instance namespace. Omit to skip. */
  readonly observer?: WorkerIdentity;
  /** Overall wait for namespace and volume deletion. */
  readonly cleanupTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export type SecretOutcome = "created" | "exists";

export interface CleanupResult {
  readonly namespace: string;
  readonly existed: boolean;
  /** PersistentVolumes that were bound to the namespace and are now gone. */
  readonly releasedVolumes: string[];
}

export interface InstanceProvisioner {
  /** Namespace, worker RoleBinding, quota, limits, service account, network policies and PVCs. Idempotent. */
  provisionBaseline(instanceId: string, resources: InstanceResources): Promise<void>;
  /**
   * Binds the API's read-only identity in the instance namespace (no-op without an observer).
   * Idempotent; also run on later operations so instances created before M06 get the binding.
   */
  ensureObserverAccess(instanceId: string): Promise<void>;
  /** Creates the Gateway Secret once. An existing Secret is never overwritten (rotation is a separate flow). */
  ensureSecret(secret: V1Secret): Promise<SecretOutcome>;
  /** Server-side apply of managed objects; `dryRun` runs admission (Pod Security, quota) without persisting. */
  apply(objects: readonly KubernetesObject[], options?: { dryRun?: boolean }): Promise<void>;
  /** Deletes the instance namespace and waits until it and its volumes are gone. Refuses unmanaged namespaces. */
  deleteInstance(instanceId: string): Promise<CleanupResult>;
  jobState(instanceId: string, name: string): Promise<JobState>;
  /** Deletes a finished Job and its pods (background propagation). Missing Jobs are ignored. */
  deleteJob(instanceId: string, name: string): Promise<void>;
  deploymentState(instanceId: string, name: string): Promise<DeploymentState>;
  /** Pods matching `labelSelector` in the instance namespace, including ones still terminating. */
  podCount(instanceId: string, labelSelector: string): Promise<number>;
  /** Deletes the named Deployment and Service (missing ones are ignored). Volumes and Secrets are untouched. */
  deleteWorkload(instanceId: string, name: string): Promise<void>;
  /** True when the instance namespace exists and is managed for this instance. */
  namespaceExists(instanceId: string): Promise<boolean>;
  /**
   * Sets and removes keys of the provider-credentials Secret with a JSON merge patch, creating it
   * if missing. Other keys are untouched. Idempotent. Values are never logged or returned.
   */
  updateProviderSecret(instanceId: string, set: Readonly<Record<string, string>>, remove: readonly string[]): Promise<void>;
}

export type JobState = "missing" | "running" | "complete" | "failed";

export interface DeploymentState {
  readonly exists: boolean;
  /** Current spec generation observed by the controller and fully rolled out and ready. */
  readonly ready: boolean;
  /** Pod-level reason that will not resolve by waiting, e.g. CrashLoopBackOff or ImagePullBackOff. */
  readonly stuckReason?: string;
  readonly restarts: number;
}

/** Container waiting reasons that indicate a broken spec or image rather than slow startup. */
const STUCK_REASONS = new Set([
  "CrashLoopBackOff",
  "ImagePullBackOff",
  "ErrImagePull",
  "InvalidImageName",
  "CreateContainerConfigError",
  "CreateContainerError",
  "RunContainerError",
]);

const TRANSIENT = new Set([429, 500, 502, 503, 504]);

export function isApiStatus(error: unknown, code: number): boolean {
  return error instanceof ApiException && error.code === code;
}

export function createInstanceProvisioner(config: KubeConfig, options: ProvisionerOptions): InstanceProvisioner {
  config.setExecCredentialPluginPolicy({ credentialPluginPolicy: "DenyAll" });
  const objects = KubernetesObjectApi.makeApiClient(config);
  const core = config.makeApiClient(CoreV1Api);
  const batch = config.makeApiClient(BatchV1Api);
  const apps = config.makeApiClient(AppsV1Api);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pollInterval = options.pollIntervalMs ?? 2000;
  const cleanupTimeout = options.cleanupTimeoutMs ?? 180_000;

  /** Retries transient API failures (and, when asked, 403s while a fresh RoleBinding propagates). */
  async function withRetry<T>(action: () => Promise<T>, retryForbidden = false): Promise<T> {
    const attempts = 6;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await action();
      } catch (error) {
        const retryable =
          error instanceof ApiException && (TRANSIENT.has(error.code) || (retryForbidden && error.code === 403));
        if (!retryable || attempt === attempts) throw error;
        const backoff = Math.min(4000, 200 * 2 ** attempt);
        await sleep(backoff / 2 + Math.random() * (backoff / 2));
      }
    }
  }

  async function readNamespace(name: string): Promise<V1Namespace | undefined> {
    try {
      return await withRetry(() => core.readNamespace({ name }));
    } catch (error) {
      if (isApiStatus(error, 404)) return undefined;
      throw error;
    }
  }

  async function apply(list: readonly KubernetesObject[], applyOptions: { dryRun?: boolean; retryForbidden?: boolean } = {}) {
    for (const object of list) {
      await withRetry(
        () =>
          objects.patch(
            object,
            undefined,
            applyOptions.dryRun ? "All" : undefined,
            FIELD_MANAGER,
            true,
            PatchStrategy.ServerSideApply,
          ),
        applyOptions.retryForbidden,
      );
    }
  }

  return {
    async provisionBaseline(instanceId, resources) {
      const name = instanceNamespace(instanceId);
      if (resources.namespaceName !== name) throw new Error("Resources were built for a different instance.");
      const existing = await readNamespace(name);
      if (existing && !isManagedBy(existing.metadata?.labels, instanceId)) throw new NamespaceCollisionError(name);
      if (existing?.metadata?.deletionTimestamp) {
        throw new Error(`Namespace ${name} is being deleted; wait for cleanup to finish before provisioning.`);
      }

      await apply([resources.namespace]);
      await apply([buildWorkerRoleBinding(instanceId, options.worker)]);
      // The worker's in-namespace permissions come from the binding just created.
      await apply(resources.baseline, { retryForbidden: true });
      if (options.observer) await apply([buildObserverRoleBinding(instanceId, options.observer)]);
    },

    async ensureObserverAccess(instanceId) {
      if (options.observer) await apply([buildObserverRoleBinding(instanceId, options.observer)]);
    },

    async updateProviderSecret(instanceId, set, remove) {
      const namespace = instanceNamespace(instanceId);
      for (const name of [...Object.keys(set), ...remove]) {
        if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(name)) throw new Error("Provider secret keys must be environment variable names.");
      }
      const data: Record<string, string | null> = {};
      for (const name of remove) data[name] = null;
      for (const [name, value] of Object.entries(set)) data[name] = Buffer.from(value, "utf8").toString("base64");
      const metadata = { name: PROVIDER_SECRET, namespace, labels: { ...instanceLabels(instanceId), [COMPONENT_LABEL]: "gateway" } };
      try {
        await withRetry(() =>
          objects.patch(
            { apiVersion: "v1", kind: "Secret", metadata, data } as KubernetesObject,
            undefined,
            undefined,
            FIELD_MANAGER,
            undefined,
            PatchStrategy.MergePatch,
          ),
        );
      } catch (error) {
        if (!isApiStatus(error, 404)) throw error;
        const initial = Object.fromEntries(Object.entries(data).filter((entry): entry is [string, string] => entry[1] !== null));
        try {
          await withRetry(() =>
            objects.create({ apiVersion: "v1", kind: "Secret", type: "Opaque", metadata, data: initial } as KubernetesObject, undefined, undefined, FIELD_MANAGER),
          );
        } catch (createError) {
          // Created concurrently by an earlier attempt: patch again.
          if (!isApiStatus(createError, 409)) throw createError;
          await withRetry(() =>
            objects.patch({ apiVersion: "v1", kind: "Secret", metadata, data } as KubernetesObject, undefined, undefined, FIELD_MANAGER, undefined, PatchStrategy.MergePatch),
          );
        }
      }
    },

    async ensureSecret(secret) {
      try {
        await withRetry(() => objects.create(secret, undefined, undefined, FIELD_MANAGER));
        return "created";
      } catch (error) {
        if (isApiStatus(error, 409)) return "exists";
        throw error;
      }
    },

    async apply(list, applyOptions = {}) {
      await apply(list, { dryRun: applyOptions.dryRun });
    },

    async deleteInstance(instanceId) {
      const name = instanceNamespace(instanceId);
      const existing = await readNamespace(name);
      if (!existing) return { namespace: name, existed: false, releasedVolumes: [] };
      if (!isManagedBy(existing.metadata?.labels, instanceId)) throw new NamespaceCollisionError(name);

      const volumesOf = async () =>
        (await withRetry(() => core.listPersistentVolume())).items
          .filter((pv) => pv.spec?.claimRef?.namespace === name)
          .map((pv) => pv.metadata?.name ?? "");
      const bound = await volumesOf();

      if (!existing.metadata?.deletionTimestamp) {
        try {
          await withRetry(() => core.deleteNamespace({ name, propagationPolicy: "Foreground" }));
        } catch (error) {
          if (!isApiStatus(error, 404)) throw error;
        }
      }

      const deadline = Date.now() + cleanupTimeout;
      for (;;) {
        const namespaceGone = !(await readNamespace(name));
        const remainingVolumes = namespaceGone ? await volumesOf() : bound;
        if (namespaceGone && remainingVolumes.length === 0) {
          return { namespace: name, existed: true, releasedVolumes: bound };
        }
        if (Date.now() > deadline) {
          throw new CleanupTimeoutError(name, namespaceGone ? remainingVolumes.map((pv) => `pv/${pv}`) : [`namespace/${name}`]);
        }
        await sleep(pollInterval);
      }
    },

    async jobState(instanceId, name) {
      const namespace = instanceNamespace(instanceId);
      try {
        const job = await withRetry(() => batch.readNamespacedJob({ namespace, name }));
        const conditions = job.status?.conditions ?? [];
        if (conditions.some((c) => c.type === "Complete" && c.status === "True")) return "complete";
        if (conditions.some((c) => c.type === "Failed" && c.status === "True")) return "failed";
        return "running";
      } catch (error) {
        if (isApiStatus(error, 404)) return "missing";
        throw error;
      }
    },

    async deleteJob(instanceId, name) {
      const namespace = instanceNamespace(instanceId);
      try {
        await withRetry(() => batch.deleteNamespacedJob({ namespace, name, propagationPolicy: "Background" }));
      } catch (error) {
        if (!isApiStatus(error, 404)) throw error;
      }
    },

    async deploymentState(instanceId, name) {
      const namespace = instanceNamespace(instanceId);
      let deployment;
      try {
        deployment = await withRetry(() => apps.readNamespacedDeployment({ namespace, name }));
      } catch (error) {
        if (isApiStatus(error, 404)) return { exists: false, ready: false, restarts: 0 };
        throw error;
      }
      const want = deployment.spec?.replicas ?? 1;
      const status = deployment.status ?? {};
      const ready =
        (status.observedGeneration ?? 0) >= (deployment.metadata?.generation ?? 1) &&
        (status.updatedReplicas ?? 0) === want &&
        (status.readyReplicas ?? 0) === want &&
        (status.replicas ?? 0) === want;
      const selector = Object.entries(deployment.spec?.selector?.matchLabels ?? {})
        .map(([key, value]) => `${key}=${value}`)
        .join(",");
      const pods = await withRetry(() => core.listNamespacedPod({ namespace, labelSelector: selector }));
      let stuckReason: string | undefined;
      let restarts = 0;
      for (const pod of pods.items) {
        for (const container of pod.status?.containerStatuses ?? []) {
          restarts += container.restartCount;
          const reason = container.state?.waiting?.reason;
          if (reason && STUCK_REASONS.has(reason)) stuckReason = reason;
          if (container.lastState?.terminated?.reason === "OOMKilled") stuckReason ??= "OOMKilled";
        }
      }
      return { exists: true, ready, restarts, ...(stuckReason && !ready ? { stuckReason } : {}) };
    },

    async podCount(instanceId, labelSelector) {
      const namespace = instanceNamespace(instanceId);
      try {
        const pods = await withRetry(() => core.listNamespacedPod({ namespace, labelSelector }));
        return pods.items.length;
      } catch (error) {
        if (isApiStatus(error, 404)) return 0;
        throw error;
      }
    },

    async deleteWorkload(instanceId, name) {
      const namespace = instanceNamespace(instanceId);
      const ignoreMissing = (error: unknown) => {
        if (!isApiStatus(error, 404)) throw error;
      };
      await withRetry(() => apps.deleteNamespacedDeployment({ namespace, name, propagationPolicy: "Foreground" })).catch(ignoreMissing);
      await withRetry(() => core.deleteNamespacedService({ namespace, name })).catch(ignoreMissing);
    },

    async namespaceExists(instanceId) {
      const name = instanceNamespace(instanceId);
      const existing = await readNamespace(name);
      if (!existing) return false;
      if (!isManagedBy(existing.metadata?.labels, instanceId)) throw new NamespaceCollisionError(name);
      return true;
    },
  };
}
