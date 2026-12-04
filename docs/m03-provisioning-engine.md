# M03 Provisioning engine

M03 turns a create request into a running, health-checked OpenClaw Gateway. Each request is recorded durably and executed by the worker in stages. The work survives worker crashes and is safe to retry. It was verified against local PostgreSQL, Redis and the disposable K3s cluster on 2026-12-04.

## Flow

1. **Request.** `pnpm instance:create --name NAME` calls `requestCreateInstance`. One transaction inserts the instance, a `CREATE` operation and an outbox event. No credentials are generated at this point. Until M04 adds admin login, the CLI is the only entry point; there is no unauthenticated HTTP mutation endpoint.
2. **Dispatch.** Every second, the worker publishes unpublished outbox events to the BullMQ queue `entropanel-operations`. It locks them with `FOR UPDATE SKIP LOCKED`, so several workers never publish the same event twice.
3. **Claim.** A job claims its operation by taking a lease (`lease_owner`, `lease_expires_at`) and incrementing `attempt_count`. Every later write is fenced on the lease. A worker whose lease expired cannot change the operation any more (`LeaseLostError`).
4. **Stages.** The worker resumes at the recorded stage:

   | Stage | Work |
   |---|---|
   | `namespace` | Namespace, quota, LimitRange, ServiceAccount, network policies, PVCs and the worker's RoleBinding (M02). |
   | `secret` | Generates the Gateway token and creates the immutable Secret. If the Secret already exists, it is kept. |
   | `init` | Runs the OpenClaw init Job, then records `initialized_at`. Retries never run init twice. |
   | `gateway` | Applies the Deployment and Service, and waits until the Gateway is ready. |
   | `health` | Runs a short-lived Job inside the instance namespace. It connects to the Gateway with the token from the Secret and requires an authenticated health response. |

5. **Finish.** On success, the instance becomes `RUNNING` with `observed_generation = generation`.

Long waits renew the lease. The health Job is always deleted afterwards. Its network policy only lets it reach DNS and the Gateway port of its own instance.

## Failures and recovery

- **Retryable errors** (network errors, 409, 429, 5xx) re-enqueue the operation with backoff: `min(5 min, 5 s × 2^(attempt−1))`, up to 5 attempts.
- **Terminal errors** fail the operation and mark the instance `FAILED`. These are 403 and 422, invalid requests, image pull errors, and a Gateway stuck in `CrashLoopBackOff` or `OOMKilled` after 3 restarts. Error summaries contain codes and short descriptions, never Kubernetes response bodies.
- **Crashed or stalled workers.** Every 15 seconds, a recovery sweep re-enqueues two kinds of operation: `RUNNING` operations whose lease expired, and `QUEUED` operations whose job seems lost. Job IDs are `<operation>-a<attempt>`, so a re-enqueue never creates a second job for the same attempt. The lease is the real guard against two workers running one operation.
- **Changed intent.** Before each run, the engine checks the instance's desired state and generation. Stale operations are cancelled or skipped instead of overwriting newer intent.

## Idempotency

Idempotency keys are scoped to the actor. Repeating a request with the same key and the same body returns the original IDs with `replayed: true`. Repeating it with a different body is rejected with `IdempotencyConflictError`. Concurrent duplicates are resolved by the database's unique constraints. Each instance has at most one active operation.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `ENTRO_WORKER_KUBECONFIG` | unset (provisioning disabled) | Absolute path to the worker's restricted kubeconfig, written by `cluster.sh up`. |
| `ENTRO_STORAGE_CLASS` | `local-path` | StorageClass for instance PVCs. |
| `ENTRO_WORKER_LEASE_MS` | 60000 | Operation lease, and the BullMQ lock duration. |
| `ENTRO_WORKER_RECOVERY_INTERVAL_MS` | 15000 | How often the recovery sweep runs. |
| `ENTRO_WORKER_QUEUED_GRACE_MS` | 30000 | How long a published `QUEUED` operation may wait before it is re-enqueued. |

Worker logs are JSON lines containing identifiers, stages and error codes only.

## Tests

| Command | Covers |
|---|---|
| `pnpm test` | 22 engine unit tests using an in-memory fenced store and a fake runtime: stage order and resume, init skipped once initialized, lease loss, retry and backoff, terminal failures, cancellation on changed intent, and recovery. Also includes the health-check Job builder tests. |
| `pnpm test:m03` | End-to-end on PostgreSQL, Redis and K3s. Requests two instances, checks idempotent replay and conflict rejection, then SIGKILLs a worker process during `init` or `gateway`. A second worker process must finish both operations. Afterwards there must be exactly one namespace and one ready Gateway per instance, and neither Gateway token may appear in the worker logs. Everything is cleaned up. Stop `pnpm dev:worker` before running it. |

Results on 2026-12-04 (`pnpm test:m03`: 3 passed, 219 s). Worker A was killed while the first operation was in `init`. Worker B finished the second instance first, then reclaimed the first operation after its 15 s lease expired. That operation resumed at its recorded stage and succeeded on attempt 2. Both Gateways passed the authenticated health check, and nothing was left behind afterwards. Earlier, a manual run with `pnpm instance:create` also confirmed that the health Job rejects a wrong token (`unauthorized: gateway token mismatch`).

## Known limitations

- Only `CREATE` is implemented. Start, stop, restart, update and delete operations are M05.
- The CLI is a development tool. It has no authentication beyond local database access.
- One worker processes one operation at a time (concurrency 1).
- A Redis outage pauses dispatch. PostgreSQL stays the source of truth, and the recovery sweep catches up when Redis returns.
