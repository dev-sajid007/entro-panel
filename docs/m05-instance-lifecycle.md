# M05 Instance lifecycle

M05 lets the admin run instances after creating them: start, stop, restart, resize compute, delete and retry failed operations. Each action is a durable operation run by the M03 engine. Every change to the desired state or resources is recorded as a revision. Provider and model configuration with write-only credentials is the next part of M05 and is not built yet. Everything was verified locally on 2026-12-04. No VPS deployment was tested.

## Actions

| Action | Allowed when | What the worker does |
|---|---|---|
| Start | Desired state is stopped | Re-applies quota and limits, scales the Gateway to one replica, waits for it to be ready and passes the authenticated health check |
| Stop | Desired state is running | Scales the Gateway to zero and waits until no Gateway pod is left, including terminating ones. Volumes and the Secret stay |
| Restart | Desired state is running | A full stop, then a start, so two Gateways never write the same state volume |
| Resize | Not deleted | Applies the new compute profile to quota, limits and the Gateway. A running Gateway restarts with the new limits; a stopped one gets them at the next start |
| Delete, purge everything | Not deleted, or deleted with data kept | Stops the Gateway, then deletes the namespace and waits until it and its volumes are gone. The instance becomes a tombstone and its name is free again |
| Delete, keep data | Not deleted | Stops the Gateway, removes its Deployment and Service, and locks the namespace with a quota of zero pods. The namespace, volumes and Secret remain. The instance stays listed as deleted with its data kept until it is purged |
| Retry | The operation failed and is the instance's latest | Queues a new operation with the same type, parameters and target generation |

Further rules:

- **Initialization first.** Start, stop, restart and resize need an initialized instance. If create failed before initialization, retry the create or delete the instance.
- **Storage is fixed.** Resize changes CPU and memory only. Volumes keep their provisioned size: they can't shrink, and the local-path provisioner can't grow them.
- **Typed confirmation.** Delete requires the exact instance name. The dashboard asks for it and offers the two delete modes. Stop and restart ask for confirmation too.

## Consistency

- **One transaction per request.** Each request, in a single transaction:
  1. locks the instance row
  2. checks the transition
  3. bumps the instance generation and sets the desired state (and resources for a resize)
  4. inserts a revision, a `QUEUED` operation with its parameters, and an outbox event
- **One operation at a time.** A unique index allows only one queued or running operation per instance. A conflicting request gets `409 OPERATION_IN_PROGRESS`. A request that doesn't fit the current state gets `409 INVALID_STATE`, with a message saying why.
- **Superseded work is cancelled.** The engine checks the desired state and generation before acting. An operation that a newer request has replaced is cancelled rather than run.
- **Idempotency.** Every lifecycle request needs an `Idempotency-Key`. The same key with the same request returns the original operation. The same key with a different request is rejected. The dashboard sends one key per click.
- **Safe retries.** A retry is allowed only while nothing newer was requested, so it never re-applies stale intent. Stages are idempotent and initialization never re-runs, so a retry can't overwrite state.
- **Revisions.** Revisions record the generation, desired state, profile, compute, operation and actor. The instance page lists the last 20, and marks those not yet applied as pending.

## API

All routes are under `/api/v1`. They need a session, a CSRF token and an `Idempotency-Key`, and they answer `202` with `{ instanceId, operationId, replayed }`.

| Method | Path | Body |
|---|---|---|
| POST | `/instances/:id/actions/start`, `/stop`, `/restart` | none |
| PATCH | `/instances/:id` | `{ "profile": "standard" }`; any other field is rejected |
| DELETE | `/instances/:id` | `{ "confirmName": "<name>", "mode": "purge" \| "retain" }` |
| POST | `/operations/:id/retry` | none |

Errors: `400 INVALID_REQUEST`, `404 INSTANCE_NOT_FOUND` or `OPERATION_NOT_FOUND` (also for other organizations' resources), `409 INVALID_STATE`, `OPERATION_IN_PROGRESS` and `IDEMPOTENCY_CONFLICT`.

Instance responses now include `dataRetained`. Instance details also include `revisions`.

## Audit

Accepted requests are recorded as `instance.start`, `instance.stop`, `instance.restart`, `instance.update`, `instance.delete` (with the mode) and `operation.retry`. Requests refused for the instance's state, a running operation or a wrong confirmation are recorded as `DENIED`. A replayed request is not recorded twice.

## Database

Migration `0004_lifecycle_revisions.sql` adds:

- `instances.data_retained_at`
- `operations.params_json` (for example the delete mode, or the operation a retry repeats)
- the `instance_revisions` table, unique per instance and generation

It also backfills revision 1 for existing instances. New instances get revision 1 when they are created.

## Dashboard

The instance page has:

- an action bar whose buttons follow the desired state (all disabled while an operation runs)
- stop and restart confirmations
- a delete dialog with the two modes and the typed name; for an instance deleted with its data kept, it becomes "Purge data"
- a retry button on a failed operation
- a resize panel
- the revision history

The inventory marks instances deleted with their data kept.

## Tests

| Command | Covers |
|---|---|
| `pnpm test` | **Engine:** stage plans for every operation type, resume after a crash, stopped-instance updates, both delete modes, cancellation of superseded operations, refusal to act on an uninitialized instance. **API, 4 new tests:** stop, start, restart and resize with state checks, one operation at a time, idempotent replay, revisions, audit outcomes and storage kept; delete with typed confirmation, keep data then purge, and the name freed afterwards; retry of only the latest failed operation, idempotently, with its outbox event; organization scoping for every action. |
| `pnpm test:e2e` | **1 new browser test:** stop with confirmation, resize, a failed update retried from the page, revisions, and delete keeping data until "Purge data" appears. There is no worker in e2e runs, so the test finishes operations in the database itself. |
| `pnpm test:m05` | **The real lifecycle on K3s** with a real worker. Instance A is created, stopped, started, restarted, resized, deleted with its data kept and then purged; instance B is purged directly. After each step it checks replicas, Gateway pods, volumes, the Secret, the quota lock and the namespace. It also checks that the Gateway token survives stop and start and never reaches the worker logs. Passed 7 of 7 on 2026-12-04 in about 11 minutes, with nothing left in the cluster or database afterwards. |

## Known limitations

- **No storage resize.** Volumes keep their size. Growing them needs a storage class that supports expansion; that comes with production storage.
- **Downtime.** Restart and resize of a running instance cause a short outage, because only one Gateway may use the state volume at a time.
- **Kept data has no expiry.** Instances deleted with their data kept stay until an admin purges them. A retention policy is future work.
- **Retry limits.** Only the latest failed operation can be retried. An older failure is replaced by the next request.
- **Not yet built.** Provider and model configuration, with write-only credentials, is the next feature.
