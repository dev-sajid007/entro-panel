# M02 Kubernetes resources and policies

M02 adds the typed resource builder, namespace provisioning, quotas, network isolation and cleanup. The provisioning worker uses them through a least-privilege identity. Everything was verified on the disposable K3s cluster in [`infra/dev-k3s`](../infra/dev-k3s) on 2026-12-04.

## Code

| Module | Purpose |
|---|---|
| [`packages/openclaw-sdk/src/catalog.ts`](../packages/openclaw-sdk/src/catalog.ts) | The pinned OpenClaw 2026.10.34 contract: image digest, UID/GID, port, paths, environment, probes, init command and the measured memory floor. |
| [`packages/kubernetes/src/templates/instance.ts`](../packages/kubernetes/src/templates/instance.ts) | `buildInstanceResources` builds the namespace, quota, LimitRange, ServiceAccount, network policies, three PVCs, init Job, Deployment and Service. `buildGatewaySecret` and `buildWorkerRoleBinding` are kept separate so the token never travels with the other objects. |
| [`packages/kubernetes/src/templates/profiles.ts`](../packages/kubernetes/src/templates/profiles.ts) | Resource profiles, re-baselined from M01. Profiles below the runtime's memory floor are rejected. |
| [`packages/kubernetes/src/policies/network.ts`](../packages/kubernetes/src/policies/network.ts) | Default-deny for ingress and egress. Gateway ingress is allowed only from namespaces labelled `entropanel.io/gateway-client=<instance namespace>`. Gateway egress is allowed only to cluster DNS and public TCP 443. |
| [`packages/kubernetes/src/client/provisioner.ts`](../packages/kubernetes/src/client/provisioner.ts) | Server-side apply under the `entropanel-worker` field manager, retrying only transient errors. It refuses to adopt an unmanaged namespace, creates the Secret once and never overwrites it, and can dry-run admission. Delete waits until the namespace and its PersistentVolumes are gone. |

The builder applies the M01 compatibility findings: no `fsGroup`, no emptyDir or hostPath volumes, `TMPDIR` on the state volume, an explicit numeric UID/GID, one replica with a `Recreate` strategy, and probes on `/startupz`, `/readyz` and `/healthz`.

## Resource profiles

| Profile | CPU request / limit | Memory request / limit | State / auth / update-capture volumes |
|---|---|---|---|
| small | 250m / 1 | 1536Mi / 3Gi | 5Gi / 64Mi / 1Gi |
| standard | 500m / 2 | 2Gi / 4Gi | 10Gi / 64Mi / 2Gi |
| heavy | 1 / 4 | 3Gi / 6Gi | 20Gi / 64Mi / 4Gi |

These replace the planning defaults in SPEC §4.2. They are still estimates for agent workloads. The instance quota fits exactly one Gateway plus one init Job. It allows 3 PVCs, 2 pods, and no NodePorts, LoadBalancers or Ingresses.

## Worker identity and blast radius

[`infra/dev-k3s/rbac/worker.yaml`](../infra/dev-k3s/rbac/worker.yaml) defines the `entropanel-worker` ServiceAccount.

**Cluster scope:**
- Namespaces: get, list, watch, create, patch, delete.
- PersistentVolumes: read only.
- RoleBindings: get, create, patch.
- `bind` on the `entropanel-instance-manager` ClusterRole only.

**Instance scope:** each instance namespace has a RoleBinding to `entropanel-instance-manager`. It covers quotas, LimitRanges, ServiceAccounts, PVCs, Services, Secrets, NetworkPolicies, Deployments and Jobs. Pods, pod logs and events are read-only. There is no `pods/exec` and no bare Pod creation.

**Admission policies** (ValidatingAdmissionPolicy) apply only to the worker's own username:
- Namespaces it creates, updates or deletes must be named `oc-<uuid>`, carry `managed-by=entropanel` and the matching `instance-id` label, and enforce `restricted` Pod Security. It cannot relabel a namespace it did not create in order to adopt it.
- RoleBindings it creates must be in an `oc-<uuid>` namespace, reference `entropanel-instance-manager`, and have the worker as their only subject.

**Blast radius.** A stolen worker token can create, change or delete any EntroPanel-managed instance namespace and everything in it, including Gateway Secrets and state volumes. It can also list cluster namespace and PersistentVolume metadata. It cannot:
- read Secrets outside instance namespaces
- touch `kube-system`, `entropanel-system` or any unmanaged namespace
- bind any other role
- exec into pods or create pods directly
- relax Pod Security on instance namespaces

Rotate the worker token on suspected compromise. The dev cluster issues 7-day tokens.

Admission policies take a few seconds to start enforcing after they are applied. `cluster.sh up` waits until a forbidden request is actually denied.

## Integration test results

Run with `pnpm test:k8s` after `infra/dev-k3s/cluster.sh up`. In the default `pnpm test` run and in CI these tests are skipped. All 9 passed, in about 80 s:

1. **Provisioning:** two instance baselines are provisioned with the worker's own credential.
2. **Idempotency:** re-provisioning leaves `resourceVersion` unchanged.
3. **Secret:** created once; a second call with a new token leaves the stored value unchanged.
4. **Dry-run admission:** the generated init Job, Deployment and Service pass `restricted` Pod Security and the quota.
5. **Rejected pods:** privileged pods, hostPath volumes, pods over the quota and pods over the LimitRange maximum are all refused. A compliant pod is accepted as a positive control.
6. **Worker limits:** the worker is denied:
   - an arbitrary namespace, or an `oc-<uuid>` namespace without labels
   - Secrets in `kube-system` or across all namespaces
   - creating pods
   - binding `cluster-admin`
   - creating bindings in `kube-system` or `default`
   - deleting `default`
7. **Collisions:** an unlabelled `oc-<uuid>` namespace is neither adopted nor deleted.
8. **Network:**
   - Allowed: the allowed client reaches instance A (positive control).
   - Blocked:
     - that client to instance B
     - an unlabelled namespace to A
     - Gateway B to Gateway A
     - Gateway A to the Kubernetes API
     - Gateway A to 169.254.169.254
9. **Cleanup:** deleting instance A removes its namespace and bound PersistentVolume while instance B keeps running. Deleting again reports `existed: false`.

## Known limitations

- **Production storage is still undecided.** The dev cluster relies on the patched `local-path` provisioner (M01 finding 3). A production storage class must also create volumes owned by UID 1000 with mode 0700.
- **Network policies are IPv4 only.** The supported K3s configuration is single-stack. NetworkPolicy cannot allowlist hostnames, so provider-domain restrictions need an egress proxy. Public egress on 443 was not exercised in tests, because that depends on internet access.
- **The metadata-endpoint check is weak here.** No metadata service exists in this environment, so the check only shows the address is unreachable.
- **Nothing calls the provisioner yet.** There is no durable operation record or retry around it. That arrives with the outbox and worker jobs in M03, along with init-Job execution and Gateway health verification.
- **The M01 shell manifests are a historical reference.** `infra/dev-k3s/openclaw/` is not generated from the builder, and the two M01 smoke-test instances it created are not worker-managed.
