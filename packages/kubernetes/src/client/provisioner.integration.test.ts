/**
 * M02 integration tests against the disposable K3s cluster (infra/dev-k3s).
 * Run with `pnpm test:k8s` after `infra/dev-k3s/cluster.sh up`. Skipped otherwise.
 *
 * The provisioner runs with the worker's own restricted kubeconfig; the admin kubeconfig is used
 * only by the test harness to inspect results and to play the roles of other actors.
 */
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  ApiException,
  CoreV1Api,
  KubeConfig,
  RbacAuthorizationV1Api,
  type V1Pod,
} from "@kubernetes/client-node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openclaw_2026_10_34 } from "../../../openclaw-sdk/src/catalog.js";
import {
  buildGatewaySecret,
  buildInstanceResources,
  generateGatewayToken,
  type InstanceResources,
} from "../templates/instance.js";
import { GATEWAY_APP_LABEL, GATEWAY_APP_VALUE, GATEWAY_CLIENT_LABEL } from "../templates/labels.js";
import { resourceProfiles } from "../templates/profiles.js";
import { createInstanceProvisioner, NamespaceCollisionError, type InstanceProvisioner } from "./provisioner.js";

const enabled = process.env.ENTRO_K8S_INTEGRATION === "1";
const kubeDir = fileURLToPath(new URL("../../../../infra/dev-k3s/.kube/", import.meta.url));
const runtime = openclaw_2026_10_34;
const worker = { serviceAccount: "entropanel-worker", namespace: "entropanel-system" };
const PORT = runtime.gatewayPort;

function kubeConfig(file: string): KubeConfig {
  const config = new KubeConfig();
  config.loadFromFile(`${kubeDir}${file}`);
  return config;
}

async function statusOf(action: () => Promise<unknown>): Promise<number> {
  try {
    await action();
    return 200;
  } catch (error) {
    if (error instanceof ApiException) return error.code;
    throw error;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!enabled)("instance provisioning on K3s (worker credential)", () => {
  let admin: CoreV1Api;
  let adminRbac: RbacAuthorizationV1Api;
  let asWorker: CoreV1Api;
  let workerRbac: RbacAuthorizationV1Api;
  let provisioner: InstanceProvisioner;
  const a = randomUUID();
  const b = randomUUID();
  const collision = randomUUID();
  const clientNs = `m02-client-${a.slice(0, 8)}`;
  const outsiderNs = `m02-outsider-${a.slice(0, 8)}`;
  let resourcesA: InstanceResources;
  let resourcesB: InstanceResources;

  const build = (instanceId: string) =>
    buildInstanceResources({ instanceId, runtime, profile: resourceProfiles.small, storageClassName: "local-path" });

  /** A minimal restricted pod running the pinned image (already cached on the node). */
  function testPod(name: string, labels: Record<string, string>, script: string, args: string[], claim?: string): V1Pod {
    return {
      metadata: { name, labels },
      spec: {
        restartPolicy: "Never",
        terminationGracePeriodSeconds: 1,
        automountServiceAccountToken: false,
        securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, seccompProfile: { type: "RuntimeDefault" } },
        containers: [
          {
            name: "main",
            image: runtime.image,
            imagePullPolicy: "IfNotPresent",
            command: ["node", "-e", script, ...args],
            securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
            resources: { requests: { cpu: "50m", memory: "64Mi" }, limits: { cpu: "200m", memory: "128Mi" } },
            ...(claim ? { volumeMounts: [{ name: "state", mountPath: "/data" }] } : {}),
          },
        ],
        ...(claim ? { volumes: [{ name: "state", persistentVolumeClaim: { claimName: claim } }] } : {}),
      },
    };
  }

  const SERVER = `require("http").createServer((q,s)=>s.end("ok")).listen(${PORT})`;
  // Exits 0 on any HTTP response, 1 when the connection is refused, blocked or times out.
  const PROBE =
    'fetch(process.argv[1],{signal:AbortSignal.timeout(4000)}).then(()=>process.exit(0),()=>process.exit(1))';

  async function waitForPod(namespace: string, name: string, until: (pod: V1Pod) => boolean): Promise<V1Pod> {
    for (let i = 0; i < 90; i += 1) {
      const pod = await admin.readNamespacedPod({ namespace, name });
      if (until(pod)) return pod;
      await sleep(1000);
    }
    throw new Error(`Timed out waiting for pod ${namespace}/${name}`);
  }

  async function runServer(namespace: string, claim: string): Promise<string> {
    await admin.createNamespacedPod({
      namespace,
      body: testPod("fake-gateway", { [GATEWAY_APP_LABEL]: GATEWAY_APP_VALUE }, SERVER, [], claim),
    });
    const pod = await waitForPod(namespace, "fake-gateway", (p) =>
      Boolean(p.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True")),
    );
    return pod.status!.podIP!;
  }

  /** Runs a one-shot probe pod and reports whether it reached the URL. */
  async function reaches(namespace: string, name: string, url: string, labels: Record<string, string> = {}) {
    await admin.createNamespacedPod({ namespace, body: testPod(name, labels, PROBE, [url]) });
    const pod = await waitForPod(namespace, name, (p) => p.status?.phase === "Succeeded" || p.status?.phase === "Failed");
    await admin.deleteNamespacedPod({ namespace, name, gracePeriodSeconds: 0 });
    return pod.status?.phase === "Succeeded";
  }

  beforeAll(async () => {
    const adminConfig = kubeConfig("config");
    const workerConfig = kubeConfig("entropanel-worker");
    admin = adminConfig.makeApiClient(CoreV1Api);
    adminRbac = adminConfig.makeApiClient(RbacAuthorizationV1Api);
    asWorker = workerConfig.makeApiClient(CoreV1Api);
    workerRbac = workerConfig.makeApiClient(RbacAuthorizationV1Api);
    provisioner = createInstanceProvisioner(workerConfig, { worker, cleanupTimeoutMs: 240_000, pollIntervalMs: 1000 });
    resourcesA = build(a);
    resourcesB = build(b);
  });

  afterAll(async () => {
    if (!admin) return;
    for (const name of [`oc-${a}`, `oc-${b}`, `oc-${collision}`, clientNs, outsiderNs]) {
      await statusOf(() => admin.deleteNamespace({ name }));
    }
  });

  it("provisions two instance baselines with the worker credential", async () => {
    await provisioner.provisionBaseline(a, resourcesA);
    await provisioner.provisionBaseline(b, resourcesB);

    for (const [id, ns] of [[a, `oc-${a}`], [b, `oc-${b}`]] as const) {
      const namespace = await admin.readNamespace({ name: ns });
      expect(namespace.metadata?.labels).toMatchObject({
        "app.kubernetes.io/managed-by": "entropanel",
        "entropanel.io/instance-id": id,
        "pod-security.kubernetes.io/enforce": "restricted",
      });
      expect((await admin.listNamespacedResourceQuota({ namespace: ns })).items.map((q) => q.metadata?.name)).toEqual(["instance-quota"]);
      expect((await admin.listNamespacedPersistentVolumeClaim({ namespace: ns })).items.map((c) => c.metadata?.name).sort()).toEqual(
        ["auth-state", "state", "update-captures"],
      );
      const sa = await admin.readNamespacedServiceAccount({ namespace: ns, name: "gateway" });
      expect(sa.automountServiceAccountToken).toBe(false);
      const binding = await adminRbac.readNamespacedRoleBinding({ namespace: ns, name: "entropanel-worker" });
      expect(binding.roleRef.name).toBe("entropanel-instance-manager");
    }
  }, 120_000);

  it("re-provisioning is idempotent", async () => {
    const before = await admin.readNamespacedResourceQuota({ namespace: `oc-${a}`, name: "instance-quota" });
    await provisioner.provisionBaseline(a, resourcesA);
    const after = await admin.readNamespacedResourceQuota({ namespace: `oc-${a}`, name: "instance-quota" });
    expect(after.metadata?.resourceVersion).toBe(before.metadata?.resourceVersion);
    expect((await admin.listNamespacedPersistentVolumeClaim({ namespace: `oc-${a}` })).items).toHaveLength(3);
  }, 60_000);

  it("creates the Gateway Secret once and never overwrites it", async () => {
    const first = buildGatewaySecret(a, runtime, generateGatewayToken());
    expect(await provisioner.ensureSecret(first)).toBe("created");
    const stored = await admin.readNamespacedSecret({ namespace: `oc-${a}`, name: "gateway-credentials" });
    const replacement = buildGatewaySecret(a, runtime, generateGatewayToken());
    expect(await provisioner.ensureSecret(replacement)).toBe("exists");
    const after = await admin.readNamespacedSecret({ namespace: `oc-${a}`, name: "gateway-credentials" });
    expect(after.data).toEqual(stored.data);
    expect(after.immutable).toBe(true);
  }, 60_000);

  it("admits the generated init Job, Deployment and Service under restricted Pod Security and quota (dry run)", async () => {
    await expect(provisioner.apply([resourcesA.initJob, ...resourcesA.gateway], { dryRun: true })).resolves.toBeUndefined();
  }, 60_000);

  it("rejects privileged, over-quota and over-limit pods in an instance namespace", async () => {
    const namespace = `oc-${a}`;
    const base = testPod("probe", {}, "0", []);
    const privileged: V1Pod = {
      ...base,
      spec: { ...base.spec!, containers: [{ ...base.spec!.containers[0]!, securityContext: { privileged: true } }] },
    };
    const hostPath: V1Pod = {
      ...base,
      spec: { ...base.spec!, volumes: [{ name: "host", hostPath: { path: "/" } }] },
    };
    const greedy: V1Pod = {
      ...base,
      spec: {
        ...base.spec!,
        containers: [{ ...base.spec!.containers[0]!, resources: { requests: { memory: "2Gi", cpu: "50m" }, limits: { memory: "2Gi", cpu: "200m" } } }],
      },
    };
    const oversized: V1Pod = {
      ...base,
      spec: {
        ...base.spec!,
        containers: [{ ...base.spec!.containers[0]!, resources: { requests: { memory: "64Mi", cpu: "50m" }, limits: { memory: "64Mi", cpu: "8" } } }],
      },
    };
    const create = (body: V1Pod) => () => admin.createNamespacedPod({ namespace, body, dryRun: "All" });
    expect(await statusOf(create(base))).toBe(200);
    expect(await statusOf(create(privileged))).toBe(403);
    expect(await statusOf(create(hostPath))).toBe(403);
    expect(await statusOf(create(greedy))).toBe(403);
    expect(await statusOf(create(oversized))).toBe(403);
  }, 60_000);

  it("limits the worker to managed instance namespaces", async () => {
    const denied = [400, 403, 422];
    expect(denied).toContain(await statusOf(() => asWorker.createNamespace({ body: { metadata: { name: `m02-sneaky-${a.slice(0, 8)}` } } })));
    expect(denied).toContain(
      await statusOf(() => asWorker.createNamespace({ body: { metadata: { name: `oc-${randomUUID()}` } } })),
    );
    expect(await statusOf(() => asWorker.listNamespacedSecret({ namespace: "kube-system" }))).toBe(403);
    expect(await statusOf(() => asWorker.listSecretForAllNamespaces())).toBe(403);
    expect(await statusOf(() => asWorker.createNamespacedPod({ namespace: `oc-${a}`, body: testPod("x", {}, "0", []) }))).toBe(403);
    const bind = (namespace: string, role: string) => () =>
      workerRbac.createNamespacedRoleBinding({
        namespace,
        body: {
          metadata: { name: "escalate" },
          roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: role },
          subjects: [{ kind: "ServiceAccount", name: worker.serviceAccount, namespace: worker.namespace }],
        },
      });
    expect(denied).toContain(await statusOf(bind(`oc-${a}`, "cluster-admin")));
    expect(denied).toContain(await statusOf(bind("kube-system", "entropanel-instance-manager")));
    expect(denied).toContain(await statusOf(bind("default", "entropanel-instance-manager")));
    expect(denied).toContain(await statusOf(() => asWorker.deleteNamespace({ name: "default" })));
  }, 60_000);

  it("refuses to adopt or delete a namespace it did not create", async () => {
    const name = `oc-${collision}`;
    await admin.createNamespace({ body: { metadata: { name } } });
    await expect(provisioner.provisionBaseline(collision, build(collision))).rejects.toBeInstanceOf(NamespaceCollisionError);
    await expect(provisioner.deleteInstance(collision)).rejects.toBeInstanceOf(NamespaceCollisionError);
    expect((await admin.readNamespace({ name })).metadata?.labels?.["app.kubernetes.io/managed-by"]).toBeUndefined();
  }, 60_000);

  it("isolates instance network traffic", async () => {
    const ipA = await runServer(`oc-${a}`, "state");
    const ipB = await runServer(`oc-${b}`, "state");
    for (const [name, label] of [[clientNs, `oc-${a}`], [outsiderNs, undefined]] as const) {
      await admin.createNamespace({ body: { metadata: { name, labels: label ? { [GATEWAY_CLIENT_LABEL]: label } : {} } } });
    }
    const gatewayLabels = { [GATEWAY_APP_LABEL]: GATEWAY_APP_VALUE };
    const results = {
      // Positive controls: the allowed client reaches A, and each Gateway answers on its own pod.
      allowedClientToA: await reaches(clientNs, "client-a", `http://${ipA}:${PORT}/`),
      // Denials.
      allowedClientToB: await reaches(clientNs, "client-b", `http://${ipB}:${PORT}/`),
      outsiderToA: await reaches(outsiderNs, "outsider-a", `http://${ipA}:${PORT}/`),
      gatewayBToA: await reaches(`oc-${b}`, "b-to-a", `http://${ipA}:${PORT}/`, gatewayLabels),
      gatewayAToKubernetesApi: await reaches(`oc-${a}`, "a-to-api", "https://kubernetes.default.svc.cluster.local/version", gatewayLabels),
      gatewayAToMetadata: await reaches(`oc-${a}`, "a-to-metadata", "http://169.254.169.254/", gatewayLabels),
    };
    expect(results).toEqual({
      allowedClientToA: true,
      allowedClientToB: false,
      outsiderToA: false,
      gatewayBToA: false,
      gatewayAToKubernetesApi: false,
      gatewayAToMetadata: false,
    });
  }, 300_000);

  it("deletes an instance and verifies its volumes are released", async () => {
    const boundBefore = (await admin.listPersistentVolume()).items.filter((pv) => pv.spec?.claimRef?.namespace === `oc-${a}`);
    expect(boundBefore).toHaveLength(1);

    const result = await provisioner.deleteInstance(a);
    expect(result).toMatchObject({ namespace: `oc-${a}`, existed: true, releasedVolumes: [boundBefore[0]!.metadata!.name] });
    expect(await statusOf(() => admin.readNamespace({ name: `oc-${a}` }))).toBe(404);
    expect(await statusOf(() => admin.readPersistentVolume({ name: boundBefore[0]!.metadata!.name! }))).toBe(404);
    // Instance B is untouched.
    expect((await admin.readNamespacedPod({ namespace: `oc-${b}`, name: "fake-gateway" })).status?.phase).toBe("Running");

    expect(await provisioner.deleteInstance(a)).toMatchObject({ existed: false, releasedVolumes: [] });
    expect((await provisioner.deleteInstance(b)).existed).toBe(true);
  }, 300_000);
});
