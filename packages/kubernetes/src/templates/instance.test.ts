import type {
  KubernetesObject,
  V1Deployment,
  V1NetworkPolicy,
  V1PodSpec,
  V1ResourceQuota,
} from "@kubernetes/client-node";
import { describe, expect, it } from "vitest";
import { openclaw_2026_10_34 } from "../../../openclaw-sdk/src/catalog.js";
import type { RuntimeContract } from "../../../openclaw-sdk/src/contracts.js";
import { DENIED_EGRESS_CIDRS } from "../policies/network.js";
import {
  buildGatewaySecret,
  buildInstanceResources,
  buildHealthCheckJob,
  buildObserverRoleBinding,
  buildWorkerRoleBinding,
  generateGatewayToken,
  INSTANCE_MANAGER_ROLE,
  INSTANCE_OBSERVER_ROLE,
  OBSERVER_ROLE_BINDING,
} from "./instance.js";
import { instanceIdFromNamespace, instanceNamespace, isManagedBy } from "./labels.js";
import { resourceProfiles, type ResourceProfile } from "./profiles.js";

const ID = "3f2b8c1e-9d4a-4c6b-8e2f-1a7d5c9b0e34";
const runtime = openclaw_2026_10_34;
const build = (overrides: { profile?: ResourceProfile; runtime?: RuntimeContract } = {}) =>
  buildInstanceResources({
    instanceId: ID,
    runtime: overrides.runtime ?? runtime,
    profile: overrides.profile ?? resourceProfiles.small,
    storageClassName: "local-path",
  });

const all = (r: ReturnType<typeof build>): KubernetesObject[] => [r.namespace, ...r.baseline, r.initJob, ...r.gateway];
const ofKind = <T extends KubernetesObject>(r: ReturnType<typeof build>, kind: string) =>
  all(r).filter((o) => o.kind === kind) as T[];
const podSpecs = (r: ReturnType<typeof build>): V1PodSpec[] => [
  r.initJob.spec!.template.spec!,
  r.gateway[0].spec!.template.spec!,
];
const mebibytes = (q: string) => (q.endsWith("Gi") ? Number(q.slice(0, -2)) * 1024 : Number(q.slice(0, -2)));
const millis = (q: string) => (q.endsWith("m") ? Number(q.slice(0, -1)) : Number(q) * 1000);

describe("instance namespace", () => {
  it("derives an oc-<uuid> name from the instance ID only", () => {
    expect(instanceNamespace(ID)).toBe(`oc-${ID}`);
    expect(instanceIdFromNamespace(`oc-${ID}`)).toBe(ID);
    expect(instanceIdFromNamespace("kube-system")).toBeUndefined();
  });

  it.each(["", "kube-system", ID.toUpperCase(), `${ID}-x`, "../etc"])("rejects %j as an instance ID", (bad) => {
    expect(() => instanceNamespace(bad)).toThrow(/UUID/);
  });

  it("recognizes only objects managed for the same instance", () => {
    const labels = build().namespace.metadata!.labels;
    expect(isManagedBy(labels, ID)).toBe(true);
    expect(isManagedBy(labels, "00000000-0000-4000-8000-000000000000")).toBe(false);
    expect(isManagedBy({ "entropanel.io/instance-id": ID }, ID)).toBe(false);
    expect(isManagedBy(undefined, ID)).toBe(false);
  });
});

describe("buildInstanceResources", () => {
  it("places every namespaced object in the instance namespace with ownership labels", () => {
    const r = build();
    for (const object of all(r)) {
      expect(isManagedBy(object.metadata?.labels, ID), `${object.kind} ${object.metadata?.name}`).toBe(true);
      if (object.kind !== "Namespace") expect(object.metadata?.namespace).toBe(`oc-${ID}`);
    }
  });

  it("enforces the restricted Pod Security Standard on the namespace", () => {
    expect(build().namespace.metadata!.labels).toMatchObject({
      "pod-security.kubernetes.io/enforce": "restricted",
      "pod-security.kubernetes.io/audit": "restricted",
      "pod-security.kubernetes.io/warn": "restricted",
    });
  });

  it("runs every pod non-root, read-only, without capabilities, tokens or host access", () => {
    for (const spec of podSpecs(build())) {
      expect(spec.securityContext).toMatchObject({
        runAsNonRoot: true,
        runAsUser: runtime.uid,
        runAsGroup: runtime.gid,
        seccompProfile: { type: "RuntimeDefault" },
      });
      expect(spec.automountServiceAccountToken).toBe(false);
      expect(spec.hostNetwork ?? false).toBe(false);
      expect(spec.hostPID ?? false).toBe(false);
      expect(spec.hostIPC ?? false).toBe(false);
      for (const container of spec.containers) {
        expect(container.securityContext).toMatchObject({
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          privileged: false,
          capabilities: { drop: ["ALL"] },
        });
        expect(container.image).toBe(runtime.image);
      }
    }
  });

  it("avoids the M01 incompatibilities: no fsGroup, no emptyDir or hostPath volumes", () => {
    for (const spec of podSpecs(build())) {
      expect(spec.securityContext?.fsGroup).toBeUndefined();
      for (const volume of spec.volumes ?? []) {
        expect(volume.emptyDir, volume.name).toBeUndefined();
        expect(volume.hostPath, volume.name).toBeUndefined();
        expect(volume.persistentVolumeClaim).toBeDefined();
      }
      const mounts = spec.containers[0]!.volumeMounts!.map((m) => m.mountPath);
      expect(mounts).toEqual([runtime.paths.state, runtime.paths.authState, runtime.paths.updateCaptures]);
      expect(mounts).not.toContain("/tmp");
    }
  });

  it("runs exactly one Gateway with Recreate so two never share a state volume", () => {
    const [deployment] = build().gateway;
    expect(deployment.spec?.replicas).toBe(1);
    expect(deployment.spec?.strategy?.type).toBe("Recreate");
  });

  it("probes the Gateway health endpoints and reads the token only from the Secret", () => {
    const container = build().gateway[0].spec!.template.spec!.containers[0]!;
    expect(container.startupProbe?.httpGet?.path).toBe("/startupz");
    expect(container.readinessProbe?.httpGet?.path).toBe("/readyz");
    expect(container.livenessProbe?.httpGet?.path).toBe("/healthz");
    expect(container.envFrom).toEqual([
      { secretRef: { name: "gateway-credentials" } },
      { secretRef: { name: "provider-credentials", optional: true } },
    ]);
    expect(container.env?.map((e) => e.name)).not.toContain(runtime.tokenEnv);
    // The only 64-hex value anywhere in the non-secret objects is the image digest.
    expect(JSON.stringify(build()).replaceAll(runtime.image, "")).not.toMatch(/[0-9a-f]{64}/);
  });

  it("builds a config Job that runs each adapter command in order, as hardened as the init Job", () => {
    const commands = runtime.configCommands({ primaryModel: "deepseek/deepseek-chat", providers: ["deepseek", "anthropic"] });
    const job = build().configJob("config-r3-a1", commands);
    const spec = job.spec!.template.spec!;
    expect(job.metadata?.namespace).toBe(`oc-${ID}`);
    expect(job.spec?.backoffLimit).toBe(0);
    expect(spec.restartPolicy).toBe("Never");
    const steps = [...(spec.initContainers ?? []), ...spec.containers];
    expect(steps.map((c) => c.command)).toEqual(commands);
    expect(steps.at(-1)!.name).toBe("config");
    for (const step of steps) {
      expect(step.securityContext).toMatchObject({ readOnlyRootFilesystem: true, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } });
      // Config Jobs never see credentials: no Secret-backed env at all.
      expect(step.envFrom).toBeUndefined();
      expect(JSON.stringify(step.env ?? [])).not.toContain("secretKeyRef");
    }
    expect(() => build().configJob("Config R1", commands)).toThrow();
  });

  it("exposes the Gateway only as a ClusterIP service", () => {
    const service = build().gateway[1];
    expect(service.spec?.type).toBe("ClusterIP");
    expect(service.spec?.ports?.[0]).toMatchObject({ port: 18789, targetPort: "gateway" });
  });

  it("creates separate state, auth and update-capture claims on the given storage class", () => {
    const claims = ofKind<KubernetesObject & { spec: { storageClassName: string; resources: { requests: { storage: string } } } }>(
      build(),
      "PersistentVolumeClaim",
    );
    expect(claims.map((c) => [c.metadata?.name, c.spec.resources.requests.storage, c.spec.storageClassName])).toEqual([
      ["state", "5Gi", "local-path"],
      ["auth-state", "64Mi", "local-path"],
      ["update-captures", "1Gi", "local-path"],
    ]);
  });

  it("sizes the quota to fit the Gateway plus the init Job, and nothing exposed", () => {
    const r = build({ profile: resourceProfiles.standard });
    const hard = ofKind<V1ResourceQuota>(r, "ResourceQuota")[0]!.spec!.hard!;
    const pods = podSpecs(r).map((s) => s.containers[0]!.resources!);
    const sum = (pick: (res: (typeof pods)[number]) => string, unit: (q: string) => number) =>
      pods.reduce((total, res) => total + unit(pick(res)), 0);
    expect(millis(hard["requests.cpu"]!)).toBe(sum((p) => p.requests!.cpu!, millis));
    expect(millis(hard["limits.cpu"]!)).toBe(sum((p) => p.limits!.cpu!, millis));
    expect(mebibytes(hard["requests.memory"]!)).toBe(sum((p) => p.requests!.memory!, mebibytes));
    expect(mebibytes(hard["limits.memory"]!)).toBe(sum((p) => p.limits!.memory!, mebibytes));
    expect(mebibytes(hard["requests.storage"]!)).toBe((10 + 2) * 1024 + 64);
    expect(hard).toMatchObject({
      persistentvolumeclaims: "3",
      pods: "2",
      "services.nodeports": "0",
      "services.loadbalancers": "0",
      "count/ingresses.networking.k8s.io": "0",
    });
  });

  it("rejects profiles below the measured OpenClaw memory floor", () => {
    const tooSmall = { ...resourceProfiles.small, name: "legacy-small", memoryRequestMiB: 512, memoryLimitMiB: 1024 };
    expect(() => build({ profile: tooSmall })).toThrow(/memory request must be at least 1536Mi/);
    expect(() => build({ profile: { ...resourceProfiles.small, cpuLimitMillis: 100 } })).toThrow(/CPU limit/);
    expect(() => build({ profile: { ...resourceProfiles.small, stateStorageGiB: 0 } })).toThrow(/stateStorageGiB/);
  });

  it("rejects runtime images that are not pinned by digest", () => {
    expect(() => build({ runtime: { ...runtime, image: "ghcr.io/openclaw/openclaw:latest" } })).toThrow(/digest/);
  });
});

describe("network policies", () => {
  const policies = ofKind<V1NetworkPolicy>(build(), "NetworkPolicy");
  const gateway = policies.find((p) => p.metadata?.name === "gateway")!;

  it("denies all ingress and egress by default", () => {
    const deny = policies.find((p) => p.metadata?.name === "default-deny")!;
    expect(deny.spec).toEqual({ podSelector: {}, policyTypes: ["Ingress", "Egress"] });
  });

  it("admits Gateway traffic only from this instance's clients and its health check, on the Gateway port", () => {
    expect(gateway.spec?.ingress).toEqual([
      {
        _from: [
          { namespaceSelector: { matchLabels: { "entropanel.io/gateway-client": `oc-${ID}` } } },
          { podSelector: { matchLabels: { "entropanel.io/role": "health-check" } } },
        ],
        ports: [{ protocol: "TCP", port: 18789 }],
      },
    ]);
  });

  it("lets health-check pods reach only DNS and this namespace's Gateway", () => {
    const health = policies.find((p) => p.metadata?.name === "health-check")!;
    expect(health.spec?.podSelector).toEqual({ matchLabels: { "entropanel.io/role": "health-check" } });
    expect(health.spec?.ingress).toEqual([]);
    expect(health.spec?.egress?.[1]).toEqual({
      to: [{ podSelector: { matchLabels: { app: "openclaw-gateway" } } }],
      ports: [{ protocol: "TCP", port: 18789 }],
    });
    expect(health.spec?.egress).toHaveLength(2);
  });

  it("allows egress only to cluster DNS and public HTTPS, never private or metadata ranges", () => {
    const [dns, internet] = gateway.spec!.egress!;
    expect(dns!.to).toEqual([
      {
        namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } },
        podSelector: { matchLabels: { "k8s-app": "kube-dns" } },
      },
    ]);
    expect(internet!.to).toEqual([{ ipBlock: { cidr: "0.0.0.0/0", except: [...DENIED_EGRESS_CIDRS] } }]);
    expect(internet!.ports).toEqual([{ protocol: "TCP", port: 443 }]);
    expect(DENIED_EGRESS_CIDRS).toEqual(expect.arrayContaining(["10.0.0.0/8", "169.254.0.0/16", "127.0.0.0/8"]));
  });
});

describe("credentials and worker binding", () => {
  it("generates distinct 256-bit hex tokens", () => {
    const a = generateGatewayToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(generateGatewayToken()).not.toBe(a);
  });

  it("builds an immutable Secret keyed by the runtime's token variable", () => {
    const token = generateGatewayToken();
    const secret = buildGatewaySecret(ID, runtime, token);
    expect(secret.metadata).toMatchObject({ name: "gateway-credentials", namespace: `oc-${ID}` });
    expect(secret.immutable).toBe(true);
    expect(secret.stringData).toEqual({ OPENCLAW_GATEWAY_TOKEN: token });
    expect(() => buildGatewaySecret(ID, runtime, "short")).toThrow(/64 lowercase hex/);
  });

  it("binds only the worker to the instance-manager role inside the instance namespace", () => {
    const binding = buildWorkerRoleBinding(ID, { serviceAccount: "entropanel-worker", namespace: "entropanel-system" });
    expect(binding.metadata?.namespace).toBe(`oc-${ID}`);
    expect(binding.roleRef).toEqual({ apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: INSTANCE_MANAGER_ROLE });
    expect(binding.subjects).toEqual([{ kind: "ServiceAccount", name: "entropanel-worker", namespace: "entropanel-system" }]);
  });

  it("binds the API's read-only identity to the observer role in the instance namespace only", () => {
    const binding = buildObserverRoleBinding(ID, { serviceAccount: "entropanel-readonly", namespace: "entropanel-system" });
    expect(binding.kind).toBe("RoleBinding");
    expect(binding.metadata).toMatchObject({ name: OBSERVER_ROLE_BINDING, namespace: `oc-${ID}` });
    expect(isManagedBy(binding.metadata?.labels, ID)).toBe(true);
    expect(binding.roleRef).toEqual({ apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: INSTANCE_OBSERVER_ROLE });
    expect(binding.subjects).toEqual([{ kind: "ServiceAccount", name: "entropanel-readonly", namespace: "entropanel-system" }]);
  });

  it("keeps the init command free of credentials", () => {
    const r = build();
    const job = r.initJob.spec!.template.spec!.containers[0]!;
    expect(job.envFrom).toBeUndefined();
    expect(JSON.parse(job.command!.at(-1)!)).toContainEqual({ path: "gateway.auth.mode", value: "token" });
    expect(job.command!.join(" ")).not.toMatch(/token["']?\s*:\s*["'][0-9a-f]/);
    expect((r.gateway[0] as V1Deployment).spec!.template.spec!.containers[0]!.args).toEqual(["node", "openclaw.mjs", "gateway"]);
  });
});

describe("health-check Job", () => {
  const job = buildHealthCheckJob(ID, runtime, 2);
  const spec = job.spec!.template.spec!;
  const container = spec.containers[0]!;

  it("is named per attempt and carries the health-check role the policies key off", () => {
    expect(job.metadata).toMatchObject({ name: "health-check-2", namespace: `oc-${ID}` });
    expect(job.spec!.template.metadata!.labels).toMatchObject({ "entropanel.io/role": "health-check" });
    expect(() => buildHealthCheckJob(ID, runtime, 0)).toThrow(/positive integer/);
  });

  it("calls the Gateway health RPC with the token from the Secret, never inline", () => {
    expect(container.command).toEqual([
      "node", "openclaw.mjs", "gateway", "health", "--json", "--timeout", "15000",
      "--url", `ws://gateway.oc-${ID}.svc.cluster.local:18789`, "--token", "$(OPENCLAW_GATEWAY_TOKEN)",
    ]);
    expect(container.env).toContainEqual({
      name: "OPENCLAW_GATEWAY_TOKEN",
      valueFrom: { secretKeyRef: { name: "gateway-credentials", key: "OPENCLAW_GATEWAY_TOKEN" } },
    });
  });

  it("stays restricted: non-root, no capabilities, no service account token, no volumes, bounded", () => {
    expect(spec.securityContext).toMatchObject({ runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: "RuntimeDefault" } });
    expect(spec.automountServiceAccountToken).toBe(false);
    expect(spec.volumes).toBeUndefined();
    expect(container.securityContext).toMatchObject({ allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } });
    expect(job.spec!.activeDeadlineSeconds).toBeGreaterThan(0);
    expect(container.resources?.limits).toEqual({ cpu: "500m", memory: "512Mi" });
  });
});
