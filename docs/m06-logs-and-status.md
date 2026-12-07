# M06 Live logs and status

This is the first half of M06. The instance page now shows the Gateway's health and its container logs. Private Gateway (Control UI) access is the second half and is not built yet. Everything was verified locally on 2026-12-07 against the pinned OpenClaw 2026.10.34 image. No VPS deployment was tested.

## What the admin sees

**Live status** refreshes every 10 seconds:
- **Gateway ready:** ready pods out of Gateway pods, or "No pod" when stopped.
- **Restarts:** total container restarts of the Gateway.
- **CPU and memory:** current usage from the Kubernetes Metrics API. When the cluster has no metrics server, both read "Unavailable" with the reason, never zero. The local K3s cluster runs without one, so it always shows "Unavailable" there.
- **Pods:** every pod of the instance: Gateway, init, config and health-check Jobs. Each shows its role, state (including waiting reasons such as `CrashLoopBackOff`), readiness, restarts and age.
- **Recent events:** up to 50 Kubernetes events, newest first. Warnings are highlighted. Kubernetes keeps events for about an hour.

If the cluster can't be read, the panel says so and keeps retrying. It never shows stale numbers as current.

**Logs:**
- **Load recent** reads the last 100 to 1000 lines. It runs once on its own when the page opens.
- **Follow** streams new lines as they are written.
  - **Pause** holds new lines without dropping them. **Stop** ends the stream.
  - A stream ends on its own after 15 minutes or 8 MiB of text. The page says why it ended, and **Follow** starts a new stream.
- **Choosing what to read:** any pod and container of the instance, including setup containers. **Previous run** shows the logs of a container's previous run, for example after a crash; it can be loaded but not followed.
- **Timestamps** shows or hides the time the container runtime recorded for each line.
- **Buffer:** the browser keeps at most 2000 lines and says when older ones were dropped. Logs are held only in page memory, never in browser storage.

## Access

The API reads the cluster through its own identity, `entropanel-readonly`, which is separate from the worker's.

- **Cluster-wide:** it can only `GET /version`.
- **In each instance namespace:** the worker binds it to the `entropanel-instance-observer` ClusterRole with a RoleBinding named `entropanel-observer`. The role allows `get` and `list` on pods, `pods/log`, events and `metrics.k8s.io` pods. It allows nothing else: no Secrets, no `pods/exec` or `attach`, no writes.
- **Worker limits:** the worker may bind the observer role, enforced by a ValidatingAdmissionPolicy:
  - only in `oc-<uuid>` namespaces
  - only under the binding name `entropanel-observer`
  - only to `entropanel-system/entropanel-readonly`

  It still may bind the manager role only to itself.
- **Older instances:** instances created before M06 have no observer binding. Their status reads "unavailable" until their next start, restart, resize or configure, each of which restores the binding.

The K3s test checks this from the API identity's side: Secrets in the instance namespace, pods in `kube-system` and `entropanel-system`, pod deletion and exec are all refused with 403.

**Who can read logs:**
- **Authorization:** only signed-in users of the instance's organization; other organizations get 404. There are no viewer roles yet (SPEC §1 lists them for later, without sensitive logs by default).
- **Audit:** every snapshot (`instance.logs.read`) and stream start (`instance.logs.stream`) is recorded with the pod, container and line count, never with log text.

## Limits

| Limit | Value |
|---|---|
| History per request | 0 to 1000 lines (default 200 for snapshots, 100 before a stream) |
| Snapshot size | 512 KiB of line text, newest lines kept; at most 32 MiB is read from the cluster |
| Line length | 4000 characters, then cut and marked |
| Stream duration | 15 minutes |
| Stream size | 8 MiB of line text |
| Open streams | 3 per user per API process |
| Log requests | 60 per user per minute (shared through Redis) |
| Cluster reads | 8 seconds each |

Streams send a keep-alive comment every 15 seconds when idle. They re-check the session every 30 seconds and end when the session is signed out or expires. A stream ends as soon as the browser disconnects, which also closes the connection to Kubernetes.

Kubernetes' own `limitBytes` keeps the oldest bytes of a tail, which would drop the newest lines. So the API reads the tail itself and keeps the newest lines within the budget.

The API requests logs over `node:https` itself instead of using the Kubernetes client's `Log` helper. That helper leaves its response stream without an error handler, so aborting a followed log (a user pressing Stop) raised an unhandled error that would crash the API process. The K3s test found this.

## Redaction

Logs may contain sensitive user data. Lines and event messages are cleaned before they leave the API:

- **Terminal escapes and control characters** are removed.
- **Masked as `[REDACTED]`:**
  - hex strings of 32 or more characters, which covers the 64-character Gateway token
  - `sk-…` and `AIza…` provider keys
  - `Bearer`, `Basic` and `Token` credentials
  - JSON Web Tokens
  - passwords in URLs
  - values of fields named like `apiKey`, `token`, `secret`, `password`, `authorization` or `cookie`

Redaction is best effort and is not guaranteed. A secret in an unusual format can get through, and harmless values that look like secrets (a long commit hash, for example) are masked. The dashboard says this under the log view. OpenClaw's own `logging.redactPatterns` setting is not changed by EntroPanel.

## API

All routes are `GET` under `/api/v1`, need a session, return `404` for other organizations' instances, and send `Cache-Control: no-store`.

| Path | Returns |
|---|---|
| `/instances/:id/status` | `cluster` (`reachable`, `unavailable` or `unconfigured`), `pods`, `events`, `metrics` |
| `/instances/:id/metrics` | `cluster` and the metrics part of the status |
| `/instances/:id/logs` | `{ target: { pod, container, previous }, lines: [{ time?, text }], truncated }` |
| `/instances/:id/logs/stream` | Server-sent events, described below |

Query parameters for both log routes:
- `pod`: the default is the newest Gateway pod
- `container`: the default is the pod's main container
- `previous=true`
- `tailLines`

**Stream events:**
- `ready`: `{ target, maxSeconds }`
- `lines`: an array of lines, batched every 250 ms
- `end`: `{ reason, message }`, where `reason` is `ended`, `timeout`, `limit`, `session` or `error`

The dashboard reads the stream with `fetch` rather than `EventSource`. That way error responses keep their message and nothing reconnects without the user asking.

**Errors:**
- `400 INVALID_REQUEST`
- `404 INSTANCE_NOT_FOUND`
- `404 LOG_TARGET_NOT_FOUND`: no Gateway pod, or an unknown pod or container
- `409 NO_PREVIOUS_LOGS`
- `409 INVALID_STATE`: a deleted instance
- `429 RATE_LIMITED` or `TOO_MANY_STREAMS`
- `503 CLUSTER_UNCONFIGURED` or `CLUSTER_UNAVAILABLE`

Cluster errors are never passed through to the client.

## Configuration

| Variable | Purpose |
|---|---|
| `ENTRO_KUBECONFIG` | The API's kubeconfig. Already used for cluster health; now also for status and logs. |
| `ENTRO_OBSERVER_SERVICE_ACCOUNT` | Worker side: the ServiceAccount (in `ENTRO_WORKER_NAMESPACE`) bound as observer. Default `entropanel-readonly`. It must match the admission policy. |

After pulling this change, re-run `infra/dev-k3s/cluster.sh up` once to install the observer role and the updated policy.

## Tests

| Command | Covers |
|---|---|
| `pnpm test` | **Redaction:** each credential format, ordinary lines left alone. **Logs:** control-character stripping, long lines, timestamp parsing, line splitting across chunks and UTF-8 boundaries with a bounded buffer, CPU and memory quantities. **Summaries:** pods with waiting reasons and last termination, and redacted events. **Binding:** the observer RoleBinding template. **API, 3 tests:** status, metrics and the unconfigured, unreachable (no upstream detail) and deleted cases; log snapshots with validation, missing targets, rate limit and audit without log text; the SSE stream with `ready`, `lines` and `end` events, size and time limits, the per-user stream limit, sign-out ending a stream, and organization scoping on all four routes. |
| `pnpm test:e2e` | **1 new browser test:** with no cluster, every tile reads "Unavailable" and logs can't be loaded or followed. With cluster responses supplied by the browser: tiles, pods, events, a log snapshot with timestamps on and off, following until the stream ends, clearing, and no log text in browser storage. |
| `pnpm test:m06` | **The real flow on K3s**, with a worker, a throwaway database and the real API app using the `entropanel-readonly` kubeconfig. It creates an instance and checks status: Gateway ready, no restarts, events, metrics "unavailable". It reads a log snapshot (timestamps, no Gateway token, unknown container refused, no previous run) and follows the log over SSE. The API identity is refused Secrets, other namespaces, deletion and exec. The worker can't bind the observer role to itself or another account. A deleted observer binding makes status unavailable until a restart restores it. Passed 7 of 7 on 2026-12-07 in about 2.5 minutes, with nothing left in the cluster or databases afterwards. |

## Known limitations

- **No metrics server in development.** The local cluster disables `metrics-server`, so CPU and memory always read "Unavailable" there. The available path is covered by unit tests only. Enabling metrics on the production cluster is part of its setup (SPEC §12).
- **No history.** Logs come from the container runtime: only the current and previous run of each container, and only until the pod is deleted. Logs of stopped instances, removed Job pods or earlier runs are gone. Central log storage and historical dashboards are later work (SPEC FR-06).
- **Stream limits are per process.** With more than one API process, the open-stream limit applies to each one separately; the request rate limit is shared.
- **No roles.** Every user of the organization can read logs. Viewer and operator roles come later.
- **Redaction is pattern-based** and can miss secrets, as described above.
