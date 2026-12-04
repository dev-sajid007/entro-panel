import { useQuery } from "@tanstack/react-query";
import { CircleHelp, RefreshCw, Server } from "lucide-react";
import { clusterHealth, type ClusterHealth } from "../../../../../packages/shared/src/cluster.js";
import { PageHeader } from "../../components/ui.js";
import { api } from "../../lib/api.js";
import { formatTime } from "../../lib/format.js";

const states = {
  unconfigured: { label: "Setup required", detail: "Add a Kubernetes connection to check the primary cluster." },
  unavailable: { label: "Unavailable", detail: "The Kubernetes API did not respond to the health check." },
  reachable: { label: "Reachable", detail: "The Kubernetes API responded to the version check." },
};

export function useClusterHealth() {
  return useQuery({
    queryKey: ["cluster", "primary", "health"],
    queryFn: ({ signal }) => api("/clusters/primary/health", clusterHealth, { signal }),
    refetchInterval: 30_000,
    retry: false,
  });
}

export function RefreshButton({ cluster }: { cluster: ReturnType<typeof useClusterHealth> }) {
  return (
    <button className="button button-primary" type="button" disabled={cluster.isFetching} onClick={() => void cluster.refetch()}>
      <RefreshCw size={17} aria-hidden="true" />
      {cluster.isFetching ? "Checking…" : "Refresh status"}
    </button>
  );
}

export function ClusterDetails({ cluster, failed }: { cluster?: ClusterHealth | undefined; failed: boolean }) {
  const status = cluster ? states[cluster.status] : undefined;
  const label = failed ? (cluster ? "Stale" : "Panel API unavailable") : (status?.label ?? "Checking…");
  const detail = failed
    ? cluster
      ? "The refresh failed. Showing the last response."
      : "Start the EntroPanel API, then refresh."
    : (status?.detail ?? "Contacting the EntroPanel API.");
  return (
    <section className="cluster-panel" aria-labelledby="cluster-heading">
      <div className="cluster-intro">
        <div className="cluster-symbol"><Server size={24} aria-hidden="true" /></div>
        <div>
          <p className="section-label">Kubernetes cluster</p>
          <h2 id="cluster-heading">Primary cluster</h2>
          <p className="cluster-detail" role="status">{detail}</p>
        </div>
      </div>
      <dl className="cluster-facts">
        <div><dt>Connection</dt><dd><span className="status">{label}</span></dd></div>
        <div><dt>Kubernetes version</dt><dd>{cluster?.status === "reachable" ? cluster.version : "Unavailable"}</dd></div>
        <div>
          <dt>Last check</dt>
          <dd>{cluster && "checkedAt" in cluster ? <time dateTime={cluster.checkedAt}>{formatTime(cluster.checkedAt)}</time> : "Pending"}</dd>
        </div>
      </dl>
    </section>
  );
}

export function ConnectClusterHint() {
  return (
    <section className="setup" aria-labelledby="setup-heading">
      <CircleHelp size={22} aria-hidden="true" />
      <div>
        <h2 id="setup-heading">Connect your cluster</h2>
        <p>
          Set <code>ENTRO_KUBECONFIG</code> to an absolute kubeconfig path in the API environment, restart the API, and refresh status.
        </p>
      </div>
    </section>
  );
}

export function ClusterPage() {
  const cluster = useClusterHealth();
  return (
    <>
      <PageHeader title="Cluster" description="Connection to the Kubernetes cluster that runs your instances." action={<RefreshButton cluster={cluster} />} />
      <ClusterDetails cluster={cluster.data} failed={cluster.isError} />
      {cluster.data?.status === "unconfigured" && !cluster.isError && <ConnectClusterHint />}
    </>
  );
}
