# EntroPanel

EntroPanel is a control panel for self-hosted OpenClaw gateways on Kubernetes. It provisions isolated Gateway instances through a durable worker and has a sign-in-protected admin dashboard.

## Local development

Use Node.js 24.7 or later (for built-in Argon2id) and pnpm 12.23.0. Docker Compose runs the local database and Redis. The web and API processes bind to loopback.

```sh
pnpm install --frozen-lockfile
cp -n .env.example .env
docker compose -p entropanel-dev up -d --wait
pnpm db:migrate
pnpm dev
```

Open [the dashboard](http://127.0.0.1:5173). On first run it asks you to create the admin account. Get a one-time setup code on the server:

```sh
pnpm admin:setup-code
```

The code works once and expires after 30 minutes. Nobody can sign up. Once the admin exists, no more codes are issued. Run `pnpm dev:worker` in a second terminal to provision instances you create in the dashboard.

### Connect Kubernetes

Set `ENTRO_KUBECONFIG` in `.env` to the absolute path of an operator-managed kubeconfig for the API. It needs permission to read the Kubernetes `/version` endpoint, plus read access to pods, pod logs, events and pod metrics in instance namespaces, which the worker grants per namespace (see M06). Quote the value if the path contains spaces. Restart the API after changing its configuration. Use a scoped credential with TLS verification enabled. Kubeconfig executable credential helpers are disabled.

The health endpoint reports the API server's reachability and version. Workload readiness, resource capacity, and node health require separate checks. Keep the development dashboard on loopback: it uses plain-HTTP cookies until `NODE_ENV=production`.

### Disposable K3s cluster

[`infra/dev-k3s`](infra/dev-k3s) runs a pinned single-node K3s (`v1.37.3+k3s1`) as one Docker container. The Kubernetes API is on `127.0.0.1:56443`, and secrets encryption is enabled. The node container is privileged, and the cluster is for local testing only.

```sh
infra/dev-k3s/cluster.sh up              # start or reuse the cluster; writes kubeconfigs under infra/dev-k3s/.kube/
infra/dev-k3s/cluster.sh kubectl get pods -A
infra/dev-k3s/cluster.sh down            # delete the cluster and all its data
```

`up` writes two kubeconfigs. The admin one is for the operator. `entropanel-readonly` is the API's ServiceAccount. Cluster-wide it can only `GET /version`; inside each instance namespace the worker binds it to a read-only role for pods, pod logs, events and pod metrics. Its token expires after 7 days. Point `ENTRO_KUBECONFIG` at `entropanel-readonly`, and re-run `up` to renew the token.

`up` also changes the cluster's `local-path` storage so new volumes are owned by UID 1000 with mode 0700, because OpenClaw rejects group- or world-writable state directories.

The OpenClaw Gateway smoke test creates two restricted Gateway instances and checks health, token auth, network isolation and persistence:

```sh
A=$(infra/dev-k3s/openclaw/instance.sh create | tail -1)
B=$(infra/dev-k3s/openclaw/instance.sh create | tail -1)
infra/dev-k3s/openclaw/smoke-test.sh "$A" "$B"
infra/dev-k3s/openclaw/instance.sh delete "$A"
```

`up` also creates the provisioning worker's identity, `entropanel-worker`, and its admission policies, and writes its kubeconfig. Run the Kubernetes integration tests against the cluster with the command below. They use the worker's credential, and are skipped by plain `pnpm test`.

```sh
pnpm test:k8s
```

Each Gateway needs about 1.5 GiB of memory at idle. Findings and pinned digests are in [the M01 compatibility record](docs/m01-openclaw-compatibility.md).

## Verification

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm exec playwright install chromium
pnpm test:e2e
```

`pnpm test` needs the local PostgreSQL: the API tests create, migrate and drop their own throwaway database. The API tests skip when `DATABASE_URL` is unset.

The Playwright suite starts its own API on port 3101 and web server on port 5174. Its database, `entropanel_e2e`, is recreated on every run, so it never touches development data and can run alongside `pnpm dev`. It covers first-admin setup, sign-in, session expiry, sign-out, instance creation and lifecycle actions, model configuration, live status and logs, and cluster status. Migrations are in `packages/database/migrations`.

## Milestone status

M01 is complete for local development. It covers:

- the workspace, dashboard, health API, database migration and worker bootstrap
- a disposable K3s cluster
- a pinned OpenClaw image (`2026.10.34`), smoke-tested by hand for restricted startup, token authentication, private access and state persistence

[The M01 compatibility record](docs/m01-openclaw-compatibility.md) lists the known limitations.

M02 adds Kubernetes resources and policies:

- the typed instance resource builder and corrected resource profiles
- a least-privilege worker identity with admission policies
- provisioning, quotas, network isolation and verified cleanup

[The M02 record](docs/m02-kubernetes-policies.md) covers the worker's blast radius and test results. Production storage is still open. Neither milestone was run on a VPS.

M03 adds the durable provisioning engine:

- create requests recorded with an operation and an outbox event, dispatched through BullMQ on Redis
- staged, lease-fenced execution: namespace, Secret, one-time init, Gateway, and an authenticated health check
- idempotent requests, retry with backoff, and recovery after a worker crash

Instances can be created from the dashboard (since M04) or the developer CLI. Start `pnpm dev:worker`, then run:

```sh
pnpm instance:create --name demo
pnpm instance:status
```

`pnpm test:m03` runs the end-to-end crash-recovery test against the cluster (stop `pnpm dev:worker` first). [The M03 record](docs/m03-provisioning-engine.md) covers stages, failure handling and configuration.

M04 adds authentication and the dashboard:

- first-admin setup with a one-time code from the server, with no public sign-up
- Argon2id passwords, server-side sessions in HttpOnly `SameSite=Strict` cookies, rotation, idle and absolute timeouts, sign-out and password change
- CSRF protection, with an Origin check and a per-session token; sign-in rate limits stored in Redis; an append-only audit log
- a protected API, deny-by-default, scoped to the organization, plus a dashboard for overview, instances, create instance, cluster and settings

[The M04 record](docs/m04-authentication-dashboard.md) covers the security design, configuration and test results.

M05 adds the instance lifecycle:

- start, stop, restart, compute resize and delete, from the dashboard and the API, one operation at a time per instance
- delete chosen per instance: purge everything, or keep the data in a locked namespace and purge later
- retry of a failed operation, and a revision for every change of desired state or resources

`pnpm test:m05` runs the whole lifecycle against the cluster (stop `pnpm dev:worker` first). [The M05 record](docs/m05-instance-lifecycle.md) covers the state rules and test results.

M05 also adds model configuration:

- API keys for approved providers (Anthropic, OpenAI, Google Gemini, OpenRouter, DeepSeek), write-only and never stored in plaintext or written to OpenClaw's config file
- the default model and a provider allowlist, applied with a short Gateway restart, with config revisions and conflict checks

Set `ENTRO_CREDENTIAL_KEY` (see `.env.example`) for the API and worker before adding keys. `pnpm test:m05:config` runs the flow against the cluster. [The model configuration record](docs/m05-model-configuration.md) covers the key path and the OpenClaw findings.

M06 adds live logs and status:

- the instance page shows Gateway readiness, restarts, pods, recent Kubernetes events, and CPU and memory (or "Unavailable" when the cluster has no metrics server)
- container logs as a bounded snapshot or a live follow stream (server-sent events), with pause, timestamps and a capped buffer; known credential formats are masked
- the API reads through its own identity, bound read-only in instance namespaces only: no Secrets, no exec

Re-run `infra/dev-k3s/cluster.sh up` once to install the observer role. `pnpm test:m06` runs the flow against the cluster (stop `pnpm dev:worker` first). [The M06 logs record](docs/m06-logs-and-status.md) covers access, limits and redaction.

Next is the rest of M06, private Gateway (Control UI) access through EntroPanel, as described in [the specification](SPEC.md).
