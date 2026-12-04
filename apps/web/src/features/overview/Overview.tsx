import { Plus } from "lucide-react";
import type { ObservedState, OperationSummary } from "../../../../../packages/shared/src/api.js";
import { EmptyState, LoadError, OperationBadge, PageHeader, Panel } from "../../components/ui.js";
import { errorMessage } from "../../lib/api.js";
import { formatRelative, sentenceCase } from "../../lib/format.js";
import { href } from "../../lib/router.js";
import { ClusterDetails, ConnectClusterHint, RefreshButton, useClusterHealth } from "../cluster/Cluster.js";
import { useInstances, useRecentOperations } from "../instances/queries.js";

const GROUPS: { label: string; states: ObservedState[]; tone: string }[] = [
  { label: "Running", states: ["RUNNING"], tone: "ok" },
  { label: "In progress", states: ["PENDING", "PROVISIONING", "STARTING", "STOPPING", "RESTARTING", "UPDATING", "DELETING"], tone: "busy" },
  { label: "Needs attention", states: ["FAILED", "UNKNOWN"], tone: "bad" },
  { label: "Stopped", states: ["STOPPED"], tone: "idle" },
];

export function OperationList({ operations, showInstance = true }: { operations: OperationSummary[]; showInstance?: boolean }) {
  return (
    <ul className="operation-list">
      {operations.map((op) => (
        <li key={op.id}>
          <div className="operation-main">
            <span className="operation-title">
              {sentenceCase(op.type)}
              {showInstance && (
                <>
                  {" "}
                  <a href={href(`/instances/${op.instanceId}`)}>{op.instanceName}</a>
                </>
              )}
            </span>
            <span className="operation-meta">
              {op.stage && op.status !== "SUCCEEDED" ? `Stage: ${sentenceCase(op.stage)} · ` : ""}
              <time dateTime={op.createdAt}>{formatRelative(op.createdAt)}</time>
              {op.attemptCount > 1 ? ` · attempt ${op.attemptCount}` : ""}
            </span>
            {op.errorSummary && <span className="operation-error">{op.errorSummary}</span>}
          </div>
          <OperationBadge status={op.status} />
        </li>
      ))}
    </ul>
  );
}

export function OverviewPage() {
  const cluster = useClusterHealth();
  const instances = useInstances({ pageSize: 1 });
  const operations = useRecentOperations();
  const meta = instances.data?.pages[0]?.meta;

  return (
    <>
      <PageHeader title="Overview" description="Cluster health, instances and recent activity." action={<RefreshButton cluster={cluster} />} />
      <ClusterDetails cluster={cluster.data} failed={cluster.isError} />
      {cluster.data?.status === "unconfigured" && !cluster.isError && <ConnectClusterHint />}

      <Panel
        title="Instances"
        action={
          <a className="button button-secondary" href={href("/instances/new")}>
            <Plus size={16} aria-hidden="true" /> New instance
          </a>
        }
      >
        {instances.isError ? (
          <LoadError message={errorMessage(instances.error)} onRetry={() => void instances.refetch()} />
        ) : (
          <dl className="tiles">
            <div className="tile">
              <dt>Total</dt>
              <dd>{meta ? meta.total : "–"}</dd>
            </div>
            {GROUPS.map((group) => (
              <div className={`tile tile-${group.tone}`} key={group.label}>
                <dt>{group.label}</dt>
                <dd>{meta ? group.states.reduce((sum, state) => sum + (meta.counts[state] ?? 0), 0) : "–"}</dd>
              </div>
            ))}
          </dl>
        )}
      </Panel>

      <Panel title="Recent operations">
        {operations.isError ? (
          <LoadError message={errorMessage(operations.error)} onRetry={() => void operations.refetch()} />
        ) : operations.data && operations.data.length === 0 ? (
          <EmptyState>No operations yet. Create an instance to get started.</EmptyState>
        ) : (
          <OperationList operations={operations.data ?? []} />
        )}
      </Panel>
    </>
  );
}
