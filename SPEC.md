# EntroPanel — Product & Technical Specification

> Self-hosted OpenClaw instance management and AI agent hosting platform.

| Field | Value |
|---|---|
| Version | 0.1.0-draft |
| Status | Proposed architecture / implementation specification |
| Date | 2026-12-03 |
| Target | Single Linux VPS, single-node K3s |
| Audience | Developers, platform operators, coding agents |
| Primary language | TypeScript |

## 1. Product overview

EntroPanel is a web-based control plane for provisioning, operating, and monitoring independent OpenClaw installations on Kubernetes. An operator should be able to create an instance from the dashboard without SSH, configure its model provider, inspect logs, stop or restart it, and preserve its state across container replacement.

An **instance** is one OpenClaw Gateway installation, not one agent. Each instance can contain multiple agents, channels, skills, sessions and workspaces. Instances do not share credentials or writable storage. The first release is for trusted operators on one VPS; hostile public multi-tenancy is explicitly out of scope.

### 1.1 Goals

- Provision an independent OpenClaw instance with one dashboard workflow.
- Isolate instance files, credentials, network and compute budgets.
- Persist configuration, sessions, memory, workspace and authentication state.
- Provide lifecycle operations, logs, metrics and operational recovery.
- Support pinned OpenClaw releases through a version-aware adapter.
- Establish foundations for organizations, subscriptions and additional clusters.

### 1.2 Non-goals for MVP

- Hosting local GPU/LLM inference, billing, public self-service signup, HA or multi-region orchestration.
- Reimplementing OpenClaw's chat, agent runtime or channel protocol.
- Arbitrary tenant images, privileged containers, Docker socket mounting, or untrusted shell access.
- Claiming Kubernetes namespaces alone provide a hard tenant security boundary.

### 1.3 User roles

| Role | Capabilities |
|---|---|
| Platform admin | Cluster configuration, version catalog, global quotas, organization and instance management |
| Organization admin (later) | Manage own organization's instances and memberships within quotas |
| Operator (later) | Assigned instance lifecycle, logs, approved settings |
| Viewer (later) | Read-only metadata and metrics; no credentials or sensitive logs by default |

MVP ships one trusted platform-admin role. Implement authorization boundaries and organization ownership in the schema from the beginning.

## 2. Technology stack

| Layer | Choice |
|---|---|
| Web | React, Vite, TypeScript, Tailwind CSS, shadcn/ui, TanStack Query |
| API | Node.js, TypeScript, Hono, Zod, OpenAPI |
| Data | PostgreSQL, Drizzle ORM, SQL migrations |
| Jobs | Redis, BullMQ, PostgreSQL transactional outbox |
| Kubernetes | K3s, containerd, @kubernetes/client-node |
| Gateway ingress | Traefik, cert-manager; private access by default |
| Observability | Kubernetes Metrics API, structured Pino logs; Prometheus/Grafana later |
| Testing | Vitest, Playwright, real K3s integration tests |
| Tooling | pnpm workspaces, TypeScript strict mode, ESLint, Prettier |
| Packaging | OCI images, Helm chart or versioned manifests |

Pin runtime, dependency, K3s, chart and OpenClaw versions in lockfiles and deployment manifests. Select an actively supported Node.js LTS when implementation starts. Do not deploy mutable `latest` tags.

## 3. Architecture

```mermaid
flowchart TD
  U[Trusted operator] --> W[Web UI]
  W --> A[Hono API]
  A --> P[(PostgreSQL)]
  P --> O[Outbox dispatcher]
  O --> R[(Redis / BullMQ)]
  R --> C[Provisioning worker / reconciler]
  C --> K[Kubernetes API]
  K --> N1[Instance namespace A]
  K --> N2[Instance namespace B]
  N1 --> S1[(Dedicated PVCs)]
  N2 --> S2[(Dedicated PVCs)]
  U --> G[Authenticated gateway access proxy]
  G --> N1
  G --> N2
  C --> B[Encrypted off-server backups]
```

### 3.1 Component responsibilities

- **Web:** dashboard, instance wizard, operations, logs, configuration; never handles cluster credentials.
- **API:** authentication, authorization, validation, quotas, desired state and operation records; no shell interpolation or direct arbitrary manifests.
- **Worker:** Kubernetes mutations, retries, adapter operations, backup jobs and reconciliation. Separate service account from API.
- **Access proxy:** authorizes the requested instance and forwards HTTP/WebSocket traffic only to a server-resolved, approved service; no arbitrary destination URLs. MVP may instead use a private VPN and native Gateway auth with documented operator access.
- **Database:** authoritative desired state, operation history, ownership and inventory; not the OpenClaw runtime database.
- **Kubernetes:** authoritative observed workload health and scheduling; the worker updates status snapshots.
- **Redis:** delivery and coordination, not authoritative storage. Recover queued work from the durable outbox after Redis loss.

### 3.2 Single VPS deployment

```text
Linux VPS
└── K3s (single server, containerd)
    ├── kube-system: Traefik, DNS, local storage, metrics (verify installed)
    ├── entropanel-system
    │   ├── web / api / worker / access-proxy
    │   ├── postgres + PVC
    │   └── redis + PVC (if configured for persistence)
    ├── oc-<uuid-a>: workload, service, PVCs, secret, network policy, quota
    └── oc-<uuid-b>: workload, service, PVCs, secret, network policy, quota
```

The panel runs in the same cluster as workloads. K3s or VPS failure also makes the panel unavailable. Maintain an independent recovery runbook with SSH, kubectl, off-host backups and cluster bootstrap manifests.

## 4. Kubernetes resource model

Each instance receives a generated immutable namespace `oc-<uuid>` (no user-supplied Kubernetes names). All managed objects carry stable platform and instance labels. Reject collisions rather than adopting unknown resources.

| Resource | Purpose |
|---|---|
| Namespace | Lifecycle and policy boundary |
| ResourceQuota, LimitRange | Cap aggregate and default container resources |
| ServiceAccount | Instance identity, no API permissions; token automount off |
| NetworkPolicy | Default deny ingress/egress plus explicit allowed flows |
| Secret | Provider/Gateway credentials and version-specific secret inputs |
| PersistentVolumeClaim(s) | Durable state and separate credential recovery path where required |
| Job | One-time, idempotent initialization; offline backup/restore as needed |
| Deployment | One Gateway replica; Recreate strategy to prevent dual state writers |
| Service | ClusterIP; Gateway port 18789, no direct public NodePort |
| Ingress | Optional, only through secured access path; private by default |

Use a vetted storage class with appropriate reclaim semantics. K3s local-path storage is node-local and is not a backup. Verify volume retention/deletion behavior, including storage class and PV reclaim policy, before production use. Never delete the namespace as a normal stop operation.

### 4.1 Workload contract

The compatibility catalog pins an image digest, entrypoint, supported configuration schema, health probe paths, non-root identity, writable directories and feature flags. The adapter must validate these for every supported release.

Expected upstream container conventions (verify against the pinned release): Gateway port `18789`, state/config root `/home/node/.openclaw`, workspace beneath it, authentication profile secret/recovery path `/home/node/.config/openclaw` when applicable. Mount both required persistent paths, with ownership and permissions compatible with the image. Do not mount an empty volume over required application binaries. Do not assume config is immutable: OpenClaw may modify it at runtime.

Example generated Deployment fragment (illustrative; adapter resolves image, command, volume permissions and probes):

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: gateway
spec:
  replicas: 1
  strategy:
    type: Recreate
  selector:
    matchLabels:
      app: openclaw-gateway
  template:
    metadata:
      labels:
        app: openclaw-gateway
    spec:
      automountServiceAccountToken: false
      serviceAccountName: gateway
      securityContext:
        runAsNonRoot: true
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: gateway
          image: REPLACE_WITH_VERIFIED_IMAGE_DIGEST
          ports:
            - name: gateway
              containerPort: 18789
          env:
            - name: OPENCLAW_STATE_DIR
              value: /home/node/.openclaw
            - name: OPENCLAW_GATEWAY_BIND
              value: lan
          envFrom:
            - secretRef:
                name: gateway-credentials
          securityContext:
            allowPrivilegeEscalation: false
            capabilities:
              drop: [ALL]
          resources:
            requests: {cpu: 250m, memory: 512Mi}
            limits: {cpu: '1', memory: 1Gi}
          volumeMounts:
            - {name: state, mountPath: /home/node/.openclaw}
            - {name: auth-state, mountPath: /home/node/.config/openclaw}
            - {name: tmp, mountPath: /tmp}
      volumes:
        - name: state
          persistentVolumeClaim: {claimName: state}
        - name: auth-state
          persistentVolumeClaim: {claimName: auth-state}
        - name: tmp
          emptyDir: {}
```

Not a standalone deployable manifest: add validated startup command, UID/GID/fsGroup when needed, startup/readiness/liveness probes, security-compatible writable mounts and all referenced resources. Prefer read-only root filesystem after image compatibility testing; bound temporary storage. Gateway authentication must be configured before exposing any service. Do not enable privileged mode to solve compatibility problems.

### 4.2 Resource profiles (initial planning defaults)

> Superseded by measured profiles in `docs/m02-kubernetes-policies.md` (M01: an idle Gateway uses ~1.5 GiB; the Small profile below was OOMKilled at startup).

| Profile | CPU request / limit | RAM request / limit | State volume |
|---|---|---|---|
| Small | 250m / 1 | 512Mi / 1Gi | 5Gi |
| Standard | 500m / 2 | 1Gi / 2Gi | 10Gi |
| Heavy | 1 / 4 | 2Gi / 4Gi | 20Gi |

Allow a platform admin to override within policy. Account separately for auth PVC and temporary storage. These are estimates, not measured OpenClaw requirements; benchmark browser, plugin and concurrent agent workloads. Enforce admission against allocatable resources, quotas, disk free space and reserved infrastructure capacity. For local-path volumes, do not assume declared PVC size is an enforced filesystem quota; monitor actual disk consumption and use a quota-capable storage backend if hard per-tenant disk limits are required.

## 5. Functional requirements

### FR-01 — Authentication and authorization (MVP)

Bootstrap the first admin securely with a one-time credential; no public signup. Use secure HttpOnly SameSite cookies, CSRF protection for mutations, password hashing (Argon2id), login rate limits, session rotation and logout/revocation. Validate organization/instance ownership on every route including streams. Optional OIDC and MFA before external onboarding.

### FR-02 — Cluster management (MVP)

Show connectivity, Kubernetes version, node readiness, allocatable CPU/RAM, storage class and component health. Only the configured cluster is enabled initially; no arbitrary kubeconfig upload. Cluster unavailability produces an explicit stale/unknown state, not a false stopped status.

### FR-03 — Instance wizard (MVP)

Inputs: display name, provider/model, credential or existing approved secret reference, catalog version, resource profile, storage and optional domain. Validate input, quota, version, name length, unique slug and provider support. Do not accept raw manifests or arbitrary shell commands. Create asynchronous operation and expose progress.

### FR-04 — Lifecycle (MVP)

Create, start, stop, restart, update resource settings, delete (confirmed) and view operation history. Stop scales to zero and keeps PVCs/Secrets. Restart recreates the Pod without overlapping state writers. Failed operations are retryable after inspection. Upgrades, clones and rollback are a later milestone; do not advertise until verified.

### FR-05 — Gateway access (MVP)

Generate private instance access metadata. Use TLS, native Gateway auth and an approved origin. Native Control UI pairing/device authorization remains in force; do not disable security checks for convenience. For proxy-based access, validate authorization on HTTP and WebSocket upgrade, enforce destination allowlists and strip untrusted identity headers. Never put tokens in URLs, access logs or frontend persistent storage. Public ingress is opt-in after security review.

### FR-06 — Logs and monitoring (MVP)

Expose recent container logs and bounded follow streams via SSE, workload events, ready status, restart count, CPU and memory samples. Logs may contain sensitive user data; restrict access, apply redaction where feasible, bound buffers and timeouts, and do not promise perfect redaction. Missing metrics display `unavailable`, not zero. Historical dashboards and alerting follow later.

### FR-07 — Configuration / model management (MVP basic, advanced later)

Use a typed release adapter, not blind JSON overwrites. Track revisions; read current config and check conflicts before applying changes; serialize writes and preserve fields not owned by EntroPanel. Use validated supported OpenClaw interfaces where available; otherwise use an offline controlled operation or direct UI. Expose provider/model allowlists and secret rotation; never return raw credentials. Track restart requirements and rollback metadata.

### FR-08 — Agents, channels, skills, memory (post-MVP)

Manage agent identities, model and workspace settings, supported channel connection status and pairing flows; list/enable vetted skills/plugins and inspect approved memory files. Capability-gate each operation by release. No arbitrary plugin upload, tenant code execution, cross-instance file traversal or exposing channel secrets. MVP delegates unsupported functionality to native OpenClaw UI.

### FR-09 — Backup and restore (before production use)

Back up complete instance state, authentication recovery material, version/config metadata and panel database to encrypted off-server object storage. Prefer stopped/quiesced workload backup for consistent SQLite state. Include checksums and manifests; restore into a new isolated instance by default with outbound channels disabled until reviewed to prevent duplicate pollers and messages. Test actual restore, not only upload. Proposed retention: 7 daily + 4 weekly, configurable; RPO 24h / RTO 4h are targets pending drills.

### FR-10 — Domain and certificate automation (post-MVP)

Example: `panel.entrogic.net`, `<slug>.panel.entrogic.net`. Use wildcard DNS and DNS-01 TLS automation where supported. Keep wildcard certificate keys within trusted ingress/control-plane scope, not tenant Pods. Verify hostname ownership for custom domains and enforce explicit per-instance origins. Example domains are proposals, not configured assets.

### FR-11 — Web terminal (post-MVP, trusted admin only)

Use Kubernetes exec streaming and short-lived authorized sessions, explicit audit metadata, timeouts and concurrency limits. Keep shell capability disabled by default. Do not share terminal sessions or cluster credentials. Treat any shell-enabled operator as trusted with full access to that instance's state. No host shell, Docker socket or arbitrary Pod selection.

### FR-12 — Organizations, billing, multi-cluster (future)

Organization membership, scoped roles, usage and quota policies, subscriptions, multiple independent K3s clusters and scheduling placement. Public adversarial workloads require a separate security design (e.g. dedicated VM/node or vetted sandbox runtime) before launch.

## 6. Provisioning and reconciliation

### 6.1 State model

Keep desired state and observed status separate.

```text
Desired: RUNNING | STOPPED | DELETED
Observed: PENDING | PROVISIONING | STARTING | RUNNING | STOPPING | STOPPED
          | RESTARTING | UPDATING | DELETING | DELETED | FAILED | UNKNOWN
Operation: QUEUED | RUNNING | SUCCEEDED | FAILED | CANCELLED
```

`RUNNING` requires current-generation workload readiness and validated Gateway health; `STOPPED` requires desired replica zero and no live Gateway Pod. Unknown/stale status includes last observation time. `FAILED` does not imply data loss. `DELETED` is a metadata tombstone after verified cleanup according to selected retention policy.

### 6.2 Create flow

1. Authenticate and authorize, validate catalog/resource/profile/credential inputs.
2. In one DB transaction reserve quotas, write instance desired state, operation and outbox event. Use a unique idempotency key per actor/route and a request fingerprint; same key with different body returns conflict. Never serialize raw secrets into queue/outbox.
3. Store credentials using a dedicated write-only Secret workflow. For creation, use a short-lived encrypted staging record or external vault with a reference, then create the Kubernetes Secret and purge staging. Fail closed if secret staging fails.
4. Dispatch an operation ID to BullMQ. Use deduplication and bounded retries, assuming at-least-once delivery.
5. Acquire per-instance DB-backed operation lock/lease, check generation and desired state before each mutation; serialize lifecycle operations and keep leases renewable.
6. Create namespace, policies, quota, service account, PVCs and Secret. Wait for bindings; handle WaitForFirstConsumer storage classes without deadlocking (create the consumer when required).
7. Run version-aware initialization Job with no Gateway running. Validate config and never rerun onboarding over existing user state. Record durable initialization marker.
8. Deploy one Gateway, ClusterIP service, optional secured ingress. Verify startup, readiness and authenticated Gateway check with timeout.
9. Record observed state and operation result, notify UI through poll/SSE. On failure preserve existing state, surface redacted diagnostics and clean only provably safe transient resources.

### 6.3 Other operations

- **Start:** verify credentials, quotas, config, PVC, and policies; scale to one and wait for ready.
- **Stop:** scale to zero, wait for termination; release running-compute reservation but retain storage allocation and desired config.
- **Restart:** reject conflicting operations; recreate workload sequentially and wait for readiness.
- **Update:** validate patch, store revision, apply changes serially, verify health; resource changes may require Pod recreation. PVC shrinking unsupported; expansion only if class supports it.
- **Delete:** require typed confirmation and explicit backup/purge policy. Stop workload first; if purge requested, verify intended PVC/PV cleanup. If retaining data, preserve namespace in a restricted non-running state or export verified backup before namespace deletion. Never promise PVC retention while deleting its namespace. Tombstone and audit after confirmation.
- **Upgrade (later):** check version compatibility and migrations, take consistent backup, stop, deploy new image, run health checks; rollback using prior image and compatible snapshot if needed. A downgrade alone may not reverse schema migrations.

### 6.4 Worker design

Use Kubernetes API clients with fixed server-side templates and server-side apply where appropriate; never run shell commands constructed from user input. Watch owned resources and periodically perform full reconciliation (initial proposal: 30–60 seconds). Handle watch expiry/resourceVersion relist, API timeouts, 409 conflicts, transient 429/5xx with jittered exponential backoff, and terminal invalid specs without infinite retry. Report progress stages and last error codes; never log tokens. Recover orphaned operations/outbox rows after process restart. Reconciler should not restart a deliberately stopped instance. Avoid split-brain when locks expire: recheck ownership/generation and use conditional resource versions or fencing; keep one worker initially until concurrency tests pass.

## 7. Data model

Use UUID primary keys, UTC timestamptz, foreign keys, explicit enums/check constraints and transactional migrations. Unless otherwise noted, records have `created_at` and `updated_at`. All organization-scoped queries must include verified ownership.

| Table | Key fields |
|---|---|
| users | id, email unique, password_hash, status |
| sessions | id, user_id, token_hash, expires_at, revoked_at |
| organizations | id, name, slug unique, status |
| organization_members | organization_id, user_id, role; composite unique |
| clusters | id, name, connection_ref, status, last_seen_at |
| runtime_versions | id, version, image_digest, adapter_version, capabilities_json, status |
| instances | id, organization_id, cluster_id, namespace, name, slug, runtime_version_id, desired_state, observed_state, generation, observed_generation, last_observed_at, deleted_at |
| instance_resources | instance_id unique, cpu_request_m, cpu_limit_m, ram_request_mib, ram_limit_mib, storage_gib, auth_storage_gib |
| instance_configs | id, instance_id, revision, desired_config_json, status, applied_at; unique(instance_id, revision) |
| instance_secrets | id, instance_id, logical_key, secret_ref, rotation_version; metadata only, never plaintext |
| credential_staging | id, encrypted_payload, key_version, expires_at, consumed_at; short-lived only |
| instance_domains | id, instance_id, hostname unique, status, tls_status |
| operations | id, instance_id, actor_id, type, status, stage, target_generation, idempotency_key, request_hash, attempt_count, error_code, error_summary, started_at, finished_at |
| outbox_events | id, operation_id, event_type, payload_json, published_at, attempts |
| resource_reservations | id, instance_id, cluster_id, cpu_m, ram_mib, disk_gib, status |
| backups | id, instance_id, version_id, object_ref, checksum, size_bytes, status, expires_at |
| audit_logs | id, actor_id, organization_id, instance_id, action, outcome, request_id, redacted_metadata_json, created_at |

Unique constraints: cluster/namespace, globally reserved hostname, organization/slug for active instances, actor/operation-scope/idempotency key. Index operations by instance and status; outbox by unpublished state; audit by organization and timestamp. Prevent more than one conflicting active lifecycle operation per instance. Avoid storing raw OpenClaw config if it embeds credentials; persist a redacted managed subset and secret references instead.

```mermaid
erDiagram
  USERS ||--o{ SESSIONS : authenticates
  USERS ||--o{ ORGANIZATION_MEMBERS : joins
  ORGANIZATIONS ||--o{ ORGANIZATION_MEMBERS : contains
  ORGANIZATIONS ||--o{ INSTANCES : owns
  CLUSTERS ||--o{ INSTANCES : hosts
  RUNTIME_VERSIONS ||--o{ INSTANCES : runs
  INSTANCES ||--|| INSTANCE_RESOURCES : allocates
  INSTANCES ||--o{ INSTANCE_CONFIGS : versions
  INSTANCES ||--o{ INSTANCE_SECRETS : references
  INSTANCES ||--o{ INSTANCE_DOMAINS : exposes
  INSTANCES ||--o{ OPERATIONS : tracks
  OPERATIONS ||--o{ OUTBOX_EVENTS : dispatches
  INSTANCES ||--o{ BACKUPS : protects
  INSTANCES ||--o{ AUDIT_LOGS : records
```

## 8. HTTP API specification

Base path `/api/v1`. JSON requests/responses; OpenAPI generated from validated schemas. Use cursor pagination and stable sorting. State-changing asynchronous requests return HTTP 202 and an operation ID; never return a running status before verification. Use `Idempotency-Key` on lifecycle mutations. Authorization must not rely on IDs being difficult to guess.

| Method | Path | Purpose | Phase |
|---|---|---|---|
| POST | /auth/login | Establish admin session | MVP |
| POST | /auth/logout | Revoke session | MVP |
| GET | /auth/me | Current identity and permissions | MVP |
| GET | /clusters | Cluster summary | MVP |
| GET | /clusters/:id/health | Cluster health and capacity | MVP |
| GET | /runtime-versions | Approved image catalog | MVP |
| GET | /instances | Paginated instance inventory | MVP |
| POST | /instances | Provision instance | MVP |
| GET | /instances/:id | Details and observed state | MVP |
| PATCH | /instances/:id | Update display metadata/resources | MVP |
| POST | /instances/:id/actions/start | Start | MVP |
| POST | /instances/:id/actions/stop | Stop | MVP |
| POST | /instances/:id/actions/restart | Restart | MVP |
| DELETE | /instances/:id | Confirm deletion and retention policy | MVP |
| GET | /instances/:id/config | Redacted managed config | MVP |
| PATCH | /instances/:id/config | Validated config changes, expected revision | MVP |
| PUT | /instances/:id/secrets/:key | Write-only credential rotation | MVP |
| GET | /instances/:id/access | Authorized Gateway URL, no token in URL | MVP |
| GET | /instances/:id/logs | Bounded log snapshot | MVP |
| GET | /instances/:id/logs/stream | Authenticated SSE log stream | MVP |
| GET | /instances/:id/metrics | Current metrics snapshot | MVP |
| GET | /operations/:id | Operation status and stages | MVP |
| POST | /operations/:id/retry | Retry eligible failed operation | MVP |
| GET | /audit-logs | Authorized audit history | MVP |
| POST | /instances/:id/backups | Create consistent backup | Production gate |
| POST | /backups/:id/restore | Restore to new instance | Production gate |
| POST | /instances/:id/actions/upgrade | Upgrade approved runtime | Later |
| GET/POST | /instances/:id/agents | Agent management | Later |
| GET/PATCH | /instances/:id/channels | Channel management | Later |
| GET/POST | /instances/:id/skills | Vetted skills | Later |
| POST | /instances/:id/terminal-sessions | Authorized terminal session | Later |

### 8.1 Example create request

```http
POST /api/v1/instances
Idempotency-Key: 1c859f9d-06db-4263-86b9-26c947d5bf28
Content-Type: application/json
```

```json
{
  "name": "Customer Support AI",
  "organizationId": "<organization-uuid>",
  "clusterId": "<cluster-uuid>",
  "runtimeVersionId": "<approved-version-uuid>",
  "provider": { "id": "deepseek", "model": "<approved-model-id>", "credentialRef": "<approved-secret-reference>" },
  "resources": { "profile": "standard", "storageGiB": 10 },
  "access": { "mode": "private" }
}
```

Credential reference is scoped to the organization and validated by the server. For newly entered credentials use a separate authenticated write-only staging route or secure creation flow, never a plaintext queue message. Provider IDs and model IDs are adapter-catalog values, not promises of universal provider support.

```json
{
  "data": {
    "instanceId": "<instance-uuid>",
    "operationId": "<operation-uuid>",
    "desiredState": "RUNNING",
    "observedState": "PENDING"
  }
}
```

### 8.2 Error contract

```json
{
  "error": {
    "code": "INSUFFICIENT_CAPACITY",
    "message": "The cluster cannot reserve the requested resources.",
    "requestId": "<request-uuid>"
  }
}
```

Use 400 invalid input, 401 unauthenticated, 403 unauthorized (or 404 to conceal inaccessible resources), 409 state/revision/idempotency conflict, 422 unsupported runtime configuration or capacity, 429 rate limit, 503 unavailable cluster. Other error codes: `INSTANCE_NOT_FOUND`, `OPERATION_IN_PROGRESS`, `VERSION_UNSUPPORTED`, `PVC_BIND_TIMEOUT`, `INIT_FAILED`, `GATEWAY_NOT_READY`, `SECRET_ROTATION_FAILED`, `BACKUP_REQUIRED`. Return safe errors only; retain restricted diagnostics separately.

## 9. Repository layout

```text
entropanel/
├── apps/
│   ├── web/src/{routes,features,components,lib}/
│   ├── api/src/{routes,middleware,services}/
│   ├── worker/src/{jobs,reconcile,dispatch}/
│   └── access-proxy/                 # if proxy mode is implemented
├── packages/
│   ├── database/{src,migrations}/
│   ├── kubernetes/src/{client,templates,inventory,policies}/
│   ├── openclaw-sdk/src/{adapters,catalog,contracts}/
│   ├── provisioning/src/{planner,lifecycle,operations}/
│   ├── auth/
│   ├── monitoring/
│   ├── config/
│   └── shared/
├── infrastructure/
│   ├── k3s/
│   ├── helm/entropanel/
│   ├── manifests/
│   └── scripts/
├── tests/{integration,e2e,security}/
├── docs/{SPEC.md,ARCHITECTURE.md,ERD.md,API.md,runbooks}/
├── milestones/
├── pnpm-workspace.yaml
├── package.json
├── tsconfig.base.json
└── README.md
```

### 9.1 Package boundaries

- `shared`: runtime-validated DTOs, errors and domain types; no dependency on API or Kubernetes.
- `database`: schema, migrations, repositories and transactional helpers.
- `kubernetes`: typed client wrapper, managed-object builders and health observations; no HTTP layer.
- `openclaw-sdk`: version-specific runtime contract and approved operations; no generic arbitrary command execution exposed to clients.
- `provisioning`: operation planner and lifecycle state machine with injected dependencies.
- `api` and `worker` consume packages; neither imports the other application's internals.

Example adapter contract (design sketch, not an upstream OpenClaw SDK):

```ts
export interface OpenClawRuntimeAdapter {
  readonly version: string;
  readonly imageDigest: string;
  validateConfig(input: unknown): ManagedConfig;
  buildInitPlan(input: InitInput): InitPlan;
  buildGatewayPlan(input: GatewayInput): GatewayPlan;
  verifyHealth(input: HealthInput): Promise<HealthResult>;
  capabilities(): RuntimeCapabilities;
}
```

Define the referenced types in the package during implementation. Compile all adapters against their contracts and test using real pinned runtime images.

## 10. Web UI requirements

| Page | Contents |
|---|---|
| Login | Secure sign-in and session errors |
| Dashboard | Cluster health, instances by state, resource usage and recent operations |
| Instances | Search/filter/sort, status, version, resource usage, lifecycle actions |
| Create instance | Name, approved runtime, provider/model, credentials, resources, access and review |
| Instance overview | Health, desired/observed state, endpoint, last operation |
| Configuration | Managed config, revision conflicts, write-only secrets |
| Logs | Snapshot, follow, pause, timestamps, bounded buffer |
| Operations | Stage progress, failure explanations, eligible retry |
| Cluster | Node allocatable resources, inventory, warnings |
| Settings | Admin account, catalog, quotas, audit trail |
| Backup/restore | Backup health, retention and restore wizard (production gate) |

Later tabs: agents, channels, skills, memory, domains and terminal. All destructive actions have explicit confirmation; delete confirmation names the instance and selected data policy. Disable conflicting actions while an operation runs, but still enforce conflicts server-side. UI must support stale data, failed streams, offline cluster and empty/loading states.

### 10.1 Entrogic color palette

Use the Entrogic logo's near-black mark, off-white background, and red diamond as the basis for the light interface. Map these colors to shared Tailwind/shadcn theme tokens across all pages.

| Token | Color | Use |
|---|---|---|
| `background` | `#F4F4F4` | Page canvas |
| `card` | `#FFFFFF` | Cards, tables, and dialogs |
| `foreground` | `#121212` | Headings, body text, and icons |
| `muted-foreground` | `#595959` | Secondary labels and timestamps |
| `border` | `#D9D9D9` | Dividers and card outlines |
| `input` | `#828282` | Field outlines |
| `primary`, `ring` | `#D91F24` | Primary actions, active navigation marker, and keyboard focus outlines |
| `primary-foreground` | `#FFFFFF` | Text on red primary buttons |
| `destructive` | `#A51217` | Errors and destructive confirmations |
| `destructive-foreground` | `#FFFFFF` | Text on destructive buttons |

Pair operation and health colors with visible labels such as **Running**, **Failed**, and **Unknown**. Use an offset for focus outlines on filled buttons so the indicator remains visible. Check text contrast at 4.5:1 for normal text and 3:1 for large text. Check control outlines and focus indicators at 3:1 against adjacent surfaces.

## 11. Security requirements and threat model

- Trust boundary: trusted platform operators and approved runtime images. A Gateway operator or arbitrary plugin with execution privileges can access instance credentials and data; do not treat agents as a secure boundary from their own Gateway.
- Use separate service accounts for web/API, worker, proxy and workloads. Web/API should not need cluster-admin. Namespace creation and policy setup require carefully scoped cluster privileges; isolate the worker, document its blast radius, and use admission policies for allowed namespace/resource patterns. Never mount admin kubeconfig inside instance Pods.
- Enforce restricted Pod Security Admission on workload namespaces and validate non-root, dropped capabilities, RuntimeDefault seccomp, no privileged/host namespaces, no hostPath/Docker socket, and no service account tokens. Test policy enforcement rather than assuming labels suffice.
- Apply default-deny ingress and egress. Allow only approved ingress proxy/monitoring, DNS and authorized external provider/channel paths. Standard NetworkPolicy is not a hostname allowlist: use an enforcing egress proxy or compatible CNI for domain-based restrictions. Deny cluster/API, metadata endpoints, private/link-local destinations and cross-instance traffic except explicit operational flows. Test both IPv4/IPv6 as applicable; restrict DNS and prevent proxy bypass.
- Disable arbitrary shell/exec and unsafe tools at the OpenClaw layer for MVP; disable unapproved plugins. Container security is not equivalent to a full sandbox. Docker-based nested sandbox modes cannot be assumed to work on containerd-only K3s without a separate compatible execution backend; do not mount the host socket as a workaround.
- Use Kubernetes secret encryption at rest and restrict Secret read permissions. Protect encryption keys, staged credentials and backups separately; base64 is not encryption. Avoid raw secret exposure in configs, logs, errors, environment dumps or telemetry. Credential rotation and restart requirements must be tested.
- Restrict gateway exposure to private networking by default. Use HTTPS, origin allowlists, native Gateway authentication/pairing and rate limits. Trusted-proxy auth only after identity-header spoofing and scope tests; no wildcard origins or disabled device auth.
- Validate provider URLs and custom endpoints to prevent SSRF; initially allow only approved provider endpoints. Rate-limit and quota operations, logs, requests and resource allocations.
- Secure build pipeline: dependency lockfiles, image digest verification, vulnerability scanning, SBOM, signed images when available, reviewed adapters and release-specific smoke tests.
- Audit actions and authorization failures; append-only application permissions, restricted access and off-host retention. Avoid recording secret material, raw prompts or terminal contents by default.
- Before selling hosting to untrusted customers, independently review isolation and adopt stronger workload isolation (dedicated VMs/nodes or tested sandbox runtimes), abuse controls and incident response.

## 12. Deployment and operations

### 12.1 Proposed starting environment

Linux VPS (Ubuntu LTS or Debian supported release), 8 vCPU, 16 GiB RAM, 160 GB SSD, external LLM providers. This is a starting estimate, not a capacity guarantee. Reserve at least a measured infrastructure budget, initially 2 cores and 4 GiB RAM, plus disk for OS, images, database, logs and backups. Check allocatable resources and peak usage before admitting workloads.

### 12.2 Bootstrap sequence

1. Harden SSH, firewall, patch OS, configure NTP and off-host recovery access. Keep Kubernetes API and internal overlay ports off the public internet.
2. Review and pin K3s installer/release; enable secrets encryption at installation. Configure local storage path and network policy enforcement. Do not expose the kubeconfig.
3. Verify nodes, DNS, storage, ingress, metrics and policy enforcement.
4. Deploy panel namespace, policies, service accounts, PostgreSQL/Redis and migration job.
5. Deploy API, worker and web. Bootstrap admin through a secure one-time process.
6. Configure private access, TLS and version catalog; deploy a test instance, check Gateway health and persistence.
7. Verify backup and restore, disk monitoring, log rotation, upgrades and incident runbooks before real workloads.

Example operator checks (after a trusted, pinned K3s installation):

```bash
sudo k3s kubectl get nodes -o wide
sudo k3s kubectl get pods -A
sudo k3s kubectl get storageclass
sudo k3s kubectl top nodes
sudo k3s secrets-encrypt status
```

Deployment manifests and exact installation scripts are implementation deliverables, not included in this specification. DNS/TLS automation requires domain ownership and appropriate scoped DNS credentials.

### 12.3 Operational requirements

Monitor node disk pressure, memory pressure, Pod OOM/restarts, API latency, worker lag, outbox age, backup freshness, TLS expiry and database growth. Alert on repeated provisioning failure. Back up K3s datastore, cluster bootstrap material and required encryption keys securely as well as application data; follow release-specific recovery procedures. Maintain runbooks for failed provisioning, PVC exhaustion, stuck namespace, compromised credential, Redis loss, database recovery, Gateway upgrade and entire VPS loss. Avoid force-removing finalizers without identifying cleanup consequences.

## 13. Testing and acceptance criteria

| ID | Acceptance criterion |
|---|---|
| AC-01 | Admin provisions two independently authenticated instances from the web UI without SSH. |
| AC-02 | Each instance has its own namespace, Gateway, PVCs and secrets; no shared writable volumes. |
| AC-03 | Write a workspace marker, stop/start and recreate Pod; marker and authentication state remain. |
| AC-04 | Stop A; B remains healthy. Start A; no duplicate running Gateway. |
| AC-05 | Replaying a create request with the same key does not create duplicate namespaces; differing payload conflicts. |
| AC-06 | Restart worker during provisioning; reconciliation resumes safely, no duplicate initialization. |
| AC-07 | Failed image/init/health check produces a visible stage error without deleting existing state. |
| AC-08 | Over-quota provisioning is rejected; denied policies block unauthorized cross-instance, cluster and metadata access. |
| AC-09 | Unauthorized requests cannot read another instance, logs, secrets, or access streams; secret values absent from API/log/outbox samples. |
| AC-10 | UI shows current health, recent logs and CPU/RAM or explicit unavailable status. |
| AC-11 | Delete retention/purge choices behave as described and are verified against actual PV reclaim policy. |
| AC-12 | Restore a stopped-instance backup to a new namespace; verify files and credentials while outbound channels are initially disabled. Production gate. |
| AC-13 | Approved runtime passes non-root/restricted admission, init, auth, health and persistence smoke tests. |
| AC-14 | Cluster outage yields UNKNOWN/stale state, not STOPPED; recovery reconciles desired state. |
| AC-15 | Gateway access rejects invalid origin/auth and unauthorized WebSocket upgrades. |

Test layers: unit (resource math, authorization, config validation, state machine), integration (PostgreSQL, Redis and real K3s), E2E (Playwright create/stop/start/logs/delete), security (RBAC, policy enforcement, origin/proxy, traversal, SSRF, redaction), recovery (worker restart, Redis loss, backup restore), and load tests for resource capacity. Mock tests alone do not validate real OpenClaw compatibility.

## 14. Implementation milestones

| ID | Scope | Exit criteria |
|---|---|---|
| M01 | Monorepo, local development, K3s bootstrap | Strict TS build, CI, DB/Redis, real cluster connectivity; one manually smoke-tested pinned OpenClaw image with state and auth persistence |
| M02 | Kubernetes SDK and policies | Typed resource builder, namespace provisioning, quotas, denied cross-instance traffic, cleanup tests |
| M03 | Provisioning engine | Durable operation/outbox, init adapter, two separate healthy Gateways, idempotency and restart recovery |
| M04 | Authentication and dashboard | Secure admin login, inventory, cluster health, protected API and UI |
| M05 | Instance lifecycle and basic config | Create/start/stop/restart/delete, revisions, credentials, persistent state and operation history |
| M06 | Gateway access and live logs | Private authenticated UI, HTTP/WS checks, SSE logs; terminal remains disabled |
| M07 | Resource monitoring and limits | CPU/RAM, stale state, quota admission, disk alerts and load test |
| M08 | Backup and recovery | Encrypted off-host backup and tested isolated restore; operational production gate |
| M09 | Domain/SSL automation | Scoped DNS credentials, TLS and explicit origins, security review before public exposure |
| M10 | Runtime upgrades and advanced agent/model settings | Version migration tests, backup and recovery, capability-gated agent controls |
| M11 | Channels, skills, memory | Supported pairing, vetted plugins, controlled file operations and audit |
| M12 | Trusted-admin web terminal | Secure short-lived exec sessions and permission tests |
| M13 | Organizations and scoped access | Tenant-aware authorization, quotas and security review |
| M14 | Billing and multi-cluster | Usage accounting, subscription rules, cluster placement and stronger isolation design |

MVP functional delivery = M01–M07; real customer workload readiness additionally requires M08 and operational/security review. Do not expose the platform to untrusted customers just because the MVP works.

### 14.1 M01 task checklist

Completed on a local Docker-hosted K3s cluster; see `docs/m01-openclaw-compatibility.md` for pinned versions, findings and what remains unverified (VPS bootstrap, real provider workloads).

- [x] Initialize pnpm workspace and TypeScript strict base configuration.
- [x] Scaffold Hono API, React/Vite web, worker and shared packages.
- [x] Start local PostgreSQL and Redis; add Drizzle schema and migrations.
- [x] Add lint, typecheck, test and build scripts with CI.
- [x] Bootstrap disposable K3s environment; document pinned version and firewall.
- [x] Select one approved OpenClaw release and image digest; capture upstream config and startup contract.
- [x] Manually test restricted, non-root Gateway, persistent state/auth mounts and private access.
- [x] Test startup/health endpoint and authorized Gateway connection.
- [x] Create minimal typed Kubernetes client and cluster health route.
- [x] Record compatibility findings and any required safe image adjustments; do not weaken isolation to bypass blockers.

## 15. Definition of done

Each milestone includes runnable code, migration and configuration changes, tests, updated documentation, no committed credentials, reproducible commands, and an explicit list of known limitations. CI must run typecheck, lint, unit tests and build; integration/security gates run on an isolated test cluster. A feature is not complete merely because its UI is rendered.

## 16. Decisions, risks and open questions

| Decision / risk | Proposed approach |
|---|---|
| VPS vs multiple nodes | Single-node K3s first; not high availability; local disk loss can affect all workloads |
| Technology stack | TypeScript/Hono/React/Drizzle/pnpm as selected defaults from the architecture discussion |
| Tenant trust | Trusted operator deployment first; stronger security design before public SaaS |
| OpenClaw runtime | External LLM provider APIs; one Gateway replica per instance; pinned version adapter |
| Public access | Private first; public ingress deferred pending auth and exposure tests |
| Runtime compatibility | Exact image digest, config schema, CLI/RPC capabilities, UID/GID, probes and sandbox support must be verified in M01; no image was executed for this specification |
| Storage | Local-path for initial dev; actual disk quotas, reclaim behavior and disaster recovery need testing |
| Backups | External encrypted object storage; provider, retention and tested RPO/RTO remain to be finalized |
| Capacity | 8 vCPU/16 GiB/160 GB planning baseline; benchmark to determine actual concurrency and instance count |
| Agent management | Advanced actions depend on upstream version support; use native UI when unsupported |
| Deployment deliverables | This document is a design, not a deployed or tested implementation. No VPS credentials, domain configuration, or live cluster were provided or used |

## 17. Upstream reference documentation

Reviewed for current design guidance on 2026-12-03. Pin and recheck against the actual implementation release; upstream defaults can change.

- OpenClaw container installation: https://docs.openclaw.ai/docker
- OpenClaw container networking/storage: https://docs.openclaw.ai/install/docker/networking-and-storage
- OpenClaw Docker VM runtime / health and persistence: https://docs.openclaw.ai/install/docker-vm-runtime
- OpenClaw Gateway configuration: https://docs.openclaw.ai/gateway/config-gateway
- OpenClaw Gateway network exposure: https://docs.openclaw.ai/gateway/security/network-exposure
- OpenClaw trusted proxy authentication: https://docs.openclaw.ai/gateway/trusted-proxy-auth
- OpenClaw web Control UI: https://docs.openclaw.ai/web
- K3s requirements: https://docs.k3s.io/installation/requirements
- K3s storage: https://docs.k3s.io/add-ons/storage
- K3s secrets encryption: https://docs.k3s.io/security/secrets-encryption
- K3s hardening: https://docs.k3s.io/security/hardening-guide

---

**First implementation objective:** Create two independent, private, persistent OpenClaw Gateways on one K3s VPS, then automate their lifecycle through EntroPanel. Build and verify the runtime/provisioning foundation before expanding management features.
