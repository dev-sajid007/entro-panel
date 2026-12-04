import { useCallback, useEffect, useState } from "react";
import { Shell } from "./components/Shell.js";
import { EmptyState, LoadError, PageHeader } from "./components/ui.js";
import { LoginPage, SetupPage } from "./features/auth/AuthPages.js";
import { ClusterPage } from "./features/cluster/Cluster.js";
import { CreateInstancePage, InstanceDetailPage, InstancesPage } from "./features/instances/Instances.js";
import { OverviewPage } from "./features/overview/Overview.js";
import { SettingsPage } from "./features/settings/Settings.js";
import { errorMessage } from "./lib/api.js";
import { href, useRoute, type Route } from "./lib/router.js";
import { useSession, useSetupStatus } from "./lib/session.js";

const TITLES: Record<Route["page"], string> = {
  overview: "Overview",
  instances: "Instances",
  "new-instance": "New instance",
  instance: "Instance",
  cluster: "Cluster",
  settings: "Settings",
  "not-found": "Not found",
};

export function App() {
  const route = useRoute();
  const [expired, setExpired] = useState(false);
  const onExpired = useCallback(() => setExpired(true), []);
  const session = useSession(onExpired);
  const signedOut = session.data === null;
  const setup = useSetupStatus(signedOut);

  useEffect(() => {
    if (session.data) setExpired(false);
  }, [session.data]);

  const title = signedOut ? (setup.data?.setupRequired ? "Create admin account" : "Sign in") : TITLES[route.page];
  useEffect(() => {
    document.title = `EntroPanel | ${title}`;
  }, [title]);

  if (session.isError) {
    return (
      <div className="auth-shell">
        <main className="auth-card">
          <h1>EntroPanel</h1>
          <LoadError message={errorMessage(session.error)} onRetry={() => void session.refetch()} />
        </main>
      </div>
    );
  }
  if (session.isPending || (signedOut && setup.isPending)) {
    return <p className="splash" role="status">Loading EntroPanel…</p>;
  }
  if (!session.data) {
    if (setup.isError) {
      return (
        <div className="auth-shell">
          <main className="auth-card">
            <h1>EntroPanel</h1>
            <LoadError message={errorMessage(setup.error)} onRetry={() => void setup.refetch()} />
          </main>
        </div>
      );
    }
    return setup.data?.setupRequired ? <SetupPage /> : <LoginPage expired={expired} />;
  }

  return (
    <Shell route={route} session={session.data}>
      {route.page === "overview" && <OverviewPage />}
      {route.page === "instances" && <InstancesPage />}
      {route.page === "new-instance" && <CreateInstancePage />}
      {route.page === "instance" && <InstanceDetailPage key={route.id} id={route.id} />}
      {route.page === "cluster" && <ClusterPage />}
      {route.page === "settings" && <SettingsPage session={session.data} />}
      {route.page === "not-found" && (
        <>
          <PageHeader title="Page not found" />
          <EmptyState>
            There's nothing here. <a href={href("/")}>Go to the overview</a>.
          </EmptyState>
        </>
      )}
    </Shell>
  );
}
