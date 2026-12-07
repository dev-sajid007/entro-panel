import type {
  KubernetesObject,
  V1Container,
  V1Deployment,
  V1EnvVar,
  V1Job,
  V1LimitRange,
  V1Namespace,
  V1PersistentVolumeClaim,
  V1PodSecurityContext,
  V1PodSpec,
  V1ResourceQuota,
  V1RoleBinding,
  V1Secret,
  V1SecurityContext,
  V1Service,
  V1ServiceAccount,
  V1Volume,
  V1VolumeMount,
} from "@kubernetes/client-node";
import { randomBytes } from "node:crypto";
import type { RuntimeContract } from "../../../openclaw-sdk/src/contracts.js";
import { defaultDenyPolicy, gatewayPolicy, healthCheckPolicy } from "../policies/network.js";
import {
  COMPONENT_LABEL,
  GATEWAY_APP_LABEL,
  GATEWAY_APP_VALUE,
  instanceLabels,
  instanceNamespace,
  ROLE_HEALTH_CHECK,
  ROLE_LABEL,
} from "./labels.js";
import { initJobResources, type ResourceProfile, validateProfile } from "./profiles.js";

export const SERVICE_ACCOUNT = "gateway";
export const GATEWAY_SECRET = "gateway-credentials";
/** Provider API keys as env vars (e.g. ANTHROPIC_API_KEY). Written by merge patch; never logged or read back by the API. */
export const PROVIDER_SECRET = "provider-credentials";
export const GATEWAY_NAME = "gateway";
export const INIT_JOB = "init-config";
export const WORKER_ROLE_BINDING = "entropanel-worker";
/** ClusterRole granting the worker its in-namespace permissions; bound per instance namespace. */
export const INSTANCE_MANAGER_ROLE = "entropanel-instance-manager";
export const OBSERVER_ROLE_BINDING = "entropanel-observer";
/** Read-only ClusterRole (pods, pod logs, events, pod metrics) bound per instance namespace for the API. */
export const INSTANCE_OBSERVER_ROLE = "entropanel-instance-observer";
export const PVC = { state: "state", authState: "auth-state", updateCaptures: "update-captures" } as const;

export interface InstanceInput {
  readonly instanceId: string;
  readonly runtime: RuntimeContract;
  readonly profile: ResourceProfile;
  readonly storageClassName: string;
  /** Gateway replicas: 1 while running, 0 when stopped. Defaults to 1. */
  readonly replicas?: 0 | 1;
  /**
   * Locked namespaces keep their volumes and Secret but cannot run pods (quota `pods: 0`). Used for
   * instances deleted with "keep data", until they are purged.
   */
  readonly locked?: boolean;
}

export interface WorkerIdentity {
  readonly serviceAccount: string;
  readonly namespace: string;
}

/** Every object for one instance, grouped in the order the provisioner applies them. */
export interface InstanceResources {
  readonly namespaceName: string;
  readonly namespace: V1Namespace;
  /** Namespace-scoped policy, identity and storage. Safe to apply before any credential exists. */
  readonly baseline: readonly KubernetesObject[];
  readonly initJob: V1Job;
  /**
   * One-off Job that runs the adapter's config commands in order against the stopped instance's
   * volumes: every command but the last as an init container, the last as the main container.
   */
  readonly configJob: (name: string, commands: readonly (readonly string[])[]) => V1Job;
  readonly gateway: readonly [V1Deployment, V1Service];
}

const DIGEST_PINNED = /^[^@\s]+@sha256:[0-9a-f]{64}$/;
const millis = (value: number) => `${value}m`;
const mebibytes = (value: number) => `${value}Mi`;

/** A 256-bit Gateway token. Callers must never log it; it is only ever placed in a Secret. */
export function generateGatewayToken(): string {
  return randomBytes(32).toString("hex");
}

export function buildInstanceResources(input: InstanceInput): InstanceResources {
  const { instanceId, runtime, profile, storageClassName } = input;
  validateProfile(profile, runtime);
  if (!DIGEST_PINNED.test(runtime.image)) {
    throw new Error(`Runtime image for OpenClaw ${runtime.version} must be pinned by sha256 digest.`);
  }
  if (!/^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/.test(storageClassName)) {
    throw new Error("Storage class name is not a valid Kubernetes name.");
  }

  const ns = instanceNamespace(instanceId);
  const base = instanceLabels(instanceId);
  const labels = (component: string) => ({ ...base, [COMPONENT_LABEL]: component });
  const meta = (name: string, component: string) => ({ name, namespace: ns, labels: labels(component) });

  const namespace: V1Namespace = {
    apiVersion: "v1",
    kind: "Namespace",
    metadata: {
      name: ns,
      labels: {
        ...base,
        "pod-security.kubernetes.io/enforce": "restricted",
        "pod-security.kubernetes.io/enforce-version": "latest",
        "pod-security.kubernetes.io/warn": "restricted",
        "pod-security.kubernetes.io/audit": "restricted",
      },
    },
  };

  const gw = {
    cpuRequest: profile.cpuRequestMillis,
    cpuLimit: profile.cpuLimitMillis,
    memRequest: profile.memoryRequestMiB,
    memLimit: profile.memoryLimitMiB,
  };
  const init = initJobResources;
  // Room for the Gateway plus one init Job; nothing else is scheduled in an instance namespace.
  const quota: V1ResourceQuota = {
    apiVersion: "v1",
    kind: "ResourceQuota",
    metadata: meta("instance-quota", "quota"),
    spec: {
      hard: {
        "requests.cpu": millis(gw.cpuRequest + init.cpuRequestMillis),
        "limits.cpu": millis(gw.cpuLimit + init.cpuLimitMillis),
        "requests.memory": mebibytes(gw.memRequest + init.memoryRequestMiB),
        "limits.memory": mebibytes(gw.memLimit + init.memoryLimitMiB),
        "requests.storage": mebibytes(
          (profile.stateStorageGiB + profile.updateCaptureStorageGiB) * 1024 + profile.authStorageMiB,
        ),
        persistentvolumeclaims: "3",
        pods: input.locked ? "0" : "2",
        "services.nodeports": "0",
        "services.loadbalancers": "0",
        "count/ingresses.networking.k8s.io": "0",
      },
    },
  };

  const limitRange: V1LimitRange = {
    apiVersion: "v1",
    kind: "LimitRange",
    metadata: meta("instance-limits", "quota"),
    spec: {
      limits: [
        {
          type: "Container",
          _default: { cpu: millis(init.cpuLimitMillis), memory: mebibytes(init.memoryLimitMiB) },
          defaultRequest: { cpu: millis(init.cpuRequestMillis), memory: mebibytes(init.memoryRequestMiB) },
          max: { cpu: millis(gw.cpuLimit), memory: mebibytes(gw.memLimit) },
        },
      ],
    },
  };

  const serviceAccount: V1ServiceAccount = {
    apiVersion: "v1",
    kind: "ServiceAccount",
    metadata: meta(SERVICE_ACCOUNT, "gateway"),
    automountServiceAccountToken: false,
  };

  const pvc = (name: string, size: string): V1PersistentVolumeClaim => ({
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata: meta(name, "storage"),
    spec: { accessModes: ["ReadWriteOnce"], storageClassName, resources: { requests: { storage: size } } },
  });

  const baseline: KubernetesObject[] = [
    quota,
    limitRange,
    serviceAccount,
    defaultDenyPolicy(ns, labels),
    gatewayPolicy(ns, runtime.gatewayPort, labels),
    healthCheckPolicy(ns, runtime.gatewayPort, labels),
    pvc(PVC.state, `${profile.stateStorageGiB}Gi`),
    pvc(PVC.authState, `${profile.authStorageMiB}Mi`),
    pvc(PVC.updateCaptures, `${profile.updateCaptureStorageGiB}Gi`),
  ];

  // No fsGroup: kubelet would make volumes group-writable, which OpenClaw refuses (M01 finding 2).
  const podSecurity: V1PodSecurityContext = {
    runAsNonRoot: true,
    runAsUser: runtime.uid,
    runAsGroup: runtime.gid,
    seccompProfile: { type: "RuntimeDefault" },
  };
  const containerSecurity: V1SecurityContext = {
    allowPrivilegeEscalation: false,
    readOnlyRootFilesystem: true,
    privileged: false,
    capabilities: { drop: ["ALL"] },
  };
  const env: V1EnvVar[] = Object.entries(runtime.env).map(([name, value]) => ({ name, value }));
  // No /tmp volume: an emptyDir is 0777 without the sticky bit (M01 finding 4).
  const volumeMounts: V1VolumeMount[] = [
    { name: PVC.state, mountPath: runtime.paths.state },
    { name: PVC.authState, mountPath: runtime.paths.authState },
    { name: PVC.updateCaptures, mountPath: runtime.paths.updateCaptures },
  ];
  const volumes: V1Volume[] = Object.values(PVC).map((claimName) => ({
    name: claimName,
    persistentVolumeClaim: { claimName },
  }));
  const podSpec = (container: V1Container, extra: Partial<V1PodSpec>): V1PodSpec => ({
    serviceAccountName: SERVICE_ACCOUNT,
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    securityContext: podSecurity,
    containers: [container],
    volumes,
    ...extra,
  });

  const initJob: V1Job = {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: meta(INIT_JOB, "init"),
    spec: {
      backoffLimit: 2,
      ttlSecondsAfterFinished: 3600,
      template: {
        metadata: { labels: labels("init") },
        spec: podSpec(
          {
            name: "init",
            image: runtime.image,
            imagePullPolicy: "IfNotPresent",
            command: [...runtime.initCommand],
            env,
            securityContext: containerSecurity,
            resources: {
              requests: { cpu: millis(init.cpuRequestMillis), memory: mebibytes(init.memoryRequestMiB) },
              limits: { cpu: millis(init.cpuLimitMillis), memory: mebibytes(init.memoryLimitMiB) },
            },
            volumeMounts,
          },
          { restartPolicy: "Never" },
        ),
      },
    },
  };

  const initContainer = initJob.spec!.template.spec!.containers[0]!;
  const configJob = (name: string, commands: readonly (readonly string[])[]): V1Job => {
    if (!/^config-[a-z0-9-]{1,40}$/.test(name)) throw new Error("Config Job name is invalid.");
    if (commands.length === 0) throw new Error("A config Job needs at least one command.");
    const step = (command: readonly string[], index: number): V1Container => ({
      ...initContainer,
      name: index === commands.length - 1 ? "config" : `step-${index + 1}`,
      command: [...command],
    });
    return {
      apiVersion: "batch/v1",
      kind: "Job",
      metadata: meta(name, "config"),
      spec: {
        // Config errors are deterministic; a retry of the operation runs a fresh Job.
        backoffLimit: 0,
        activeDeadlineSeconds: 600,
        ttlSecondsAfterFinished: 3600,
        template: {
          metadata: { labels: labels("config") },
          spec: podSpec(step(commands.at(-1)!, commands.length - 1), {
            restartPolicy: "Never",
            initContainers: commands.slice(0, -1).map(step),
          }),
        },
      },
    };
  };

  const probe = (path: string, periodSeconds: number, failureThreshold: number) => ({
    httpGet: { path, port: "gateway" },
    periodSeconds,
    failureThreshold,
  });
  const gatewayLabels = { ...labels("gateway"), [GATEWAY_APP_LABEL]: GATEWAY_APP_VALUE };
  const deployment: V1Deployment = {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: { ...meta(GATEWAY_NAME, "gateway"), labels: gatewayLabels },
    spec: {
      replicas: input.replicas ?? 1,
      // Recreate: never two Gateways writing the same state volume.
      strategy: { type: "Recreate" },
      selector: { matchLabels: { [GATEWAY_APP_LABEL]: GATEWAY_APP_VALUE } },
      template: {
        metadata: { labels: gatewayLabels },
        spec: podSpec(
          {
            name: "gateway",
            image: runtime.image,
            imagePullPolicy: "IfNotPresent",
            args: [...runtime.gatewayCommand],
            ports: [{ name: "gateway", containerPort: runtime.gatewayPort }],
            env,
            // Provider keys are optional: an instance without any still starts.
            envFrom: [{ secretRef: { name: GATEWAY_SECRET } }, { secretRef: { name: PROVIDER_SECRET, optional: true } }],
            securityContext: containerSecurity,
            resources: {
              requests: { cpu: millis(gw.cpuRequest), memory: mebibytes(gw.memRequest) },
              limits: { cpu: millis(gw.cpuLimit), memory: mebibytes(gw.memLimit) },
            },
            startupProbe: probe(runtime.probes.startup, 5, 60),
            readinessProbe: probe(runtime.probes.readiness, 10, 3),
            livenessProbe: probe(runtime.probes.liveness, 20, 3),
            volumeMounts,
          },
          { terminationGracePeriodSeconds: 60 },
        ),
      },
    },
  };

  const service: V1Service = {
    apiVersion: "v1",
    kind: "Service",
    metadata: meta(GATEWAY_NAME, "gateway"),
    spec: {
      type: "ClusterIP",
      selector: { [GATEWAY_APP_LABEL]: GATEWAY_APP_VALUE },
      ports: [{ name: "gateway", port: runtime.gatewayPort, targetPort: "gateway", protocol: "TCP" }],
    },
  };

  return { namespaceName: ns, namespace, baseline, initJob, configJob, gateway: [deployment, service] };
}

/** The instance Secret. Built separately so the token never travels with the other objects. */
export function buildGatewaySecret(instanceId: string, runtime: RuntimeContract, token: string): V1Secret {
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Error("Gateway token must be 64 lowercase hex characters.");
  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata: {
      name: GATEWAY_SECRET,
      namespace: instanceNamespace(instanceId),
      labels: { ...instanceLabels(instanceId), [COMPONENT_LABEL]: "gateway" },
    },
    type: "Opaque",
    immutable: true,
    stringData: { [runtime.tokenEnv]: token },
  };
}

/** Grants the worker its in-namespace permissions; the only binding the worker may create. */
export function buildWorkerRoleBinding(instanceId: string, worker: WorkerIdentity): V1RoleBinding {
  return {
    apiVersion: "rbac.authorization.k8s.io/v1",
    kind: "RoleBinding",
    metadata: {
      name: WORKER_ROLE_BINDING,
      namespace: instanceNamespace(instanceId),
      labels: { ...instanceLabels(instanceId), [COMPONENT_LABEL]: "rbac" },
    },
    roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: INSTANCE_MANAGER_ROLE },
    subjects: [{ kind: "ServiceAccount", name: worker.serviceAccount, namespace: worker.namespace }],
  };
}

/** Lets the API's read-only identity see this instance's pods, logs, events and metrics, and nothing else. */
export function buildObserverRoleBinding(instanceId: string, observer: WorkerIdentity): V1RoleBinding {
  return {
    apiVersion: "rbac.authorization.k8s.io/v1",
    kind: "RoleBinding",
    metadata: {
      name: OBSERVER_ROLE_BINDING,
      namespace: instanceNamespace(instanceId),
      labels: { ...instanceLabels(instanceId), [COMPONENT_LABEL]: "rbac" },
    },
    roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: INSTANCE_OBSERVER_ROLE },
    subjects: [{ kind: "ServiceAccount", name: observer.serviceAccount, namespace: observer.namespace }],
  };
}

/** In-cluster address of an instance's Gateway; only reachable by pods network policy allows. */
export function gatewayUrl(instanceId: string, runtime: RuntimeContract): string {
  return `ws://${GATEWAY_NAME}.${instanceNamespace(instanceId)}.svc.cluster.local:${runtime.gatewayPort}`;
}

export function healthCheckJobName(attempt: number): string {
  if (!Number.isInteger(attempt) || attempt < 1) throw new Error("Health-check attempt must be a positive integer.");
  return `health-check-${attempt}`;
}

/**
 * One authenticated Gateway health RPC from inside the instance namespace, using the instance token.
 * The token reaches the container only through a Secret-backed env var expanded by Kubernetes.
 * The OpenClaw CLI writes client state under $HOME, so this pod's root filesystem is writable;
 * it is still non-root, capability-free and mounts no instance volumes.
 */
export function buildHealthCheckJob(instanceId: string, runtime: RuntimeContract, attempt: number): V1Job {
  const ns = instanceNamespace(instanceId);
  const labels = { ...instanceLabels(instanceId), [COMPONENT_LABEL]: "health-check", [ROLE_LABEL]: ROLE_HEALTH_CHECK };
  const init = initJobResources;
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: { name: healthCheckJobName(attempt), namespace: ns, labels },
    spec: {
      backoffLimit: 3,
      activeDeadlineSeconds: 300,
      ttlSecondsAfterFinished: 600,
      template: {
        metadata: { labels },
        spec: {
          restartPolicy: "Never",
          serviceAccountName: SERVICE_ACCOUNT,
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          securityContext: {
            runAsNonRoot: true,
            runAsUser: runtime.uid,
            runAsGroup: runtime.gid,
            seccompProfile: { type: "RuntimeDefault" },
          },
          containers: [
            {
              name: "health-check",
              image: runtime.image,
              imagePullPolicy: "IfNotPresent",
              command: [...runtime.healthCheckArgs(gatewayUrl(instanceId, runtime))],
              env: [
                { name: "OPENCLAW_DISABLE_BONJOUR", value: "1" },
                { name: runtime.tokenEnv, valueFrom: { secretKeyRef: { name: GATEWAY_SECRET, key: runtime.tokenEnv } } },
              ],
              securityContext: {
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: false,
                privileged: false,
                capabilities: { drop: ["ALL"] },
              },
              resources: {
                requests: { cpu: millis(init.cpuRequestMillis), memory: mebibytes(init.memoryRequestMiB) },
                limits: { cpu: millis(init.cpuLimitMillis), memory: mebibytes(init.memoryLimitMiB) },
              },
            },
          ],
        },
      },
    },
  };
}
