import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Activity, Box, Boxes, LayoutGrid, LogOut, Server, Settings } from "lucide-react";
import type { ReactNode } from "react";
import { z } from "zod";
import type { SessionInfo } from "../../../../packages/shared/src/api.js";
import { api, setCsrfToken } from "../lib/api.js";
import { href, type Route } from "../lib/router.js";
import { SESSION_KEY } from "../lib/session.js";

const NAV = [
  { path: "/", label: "Overview", icon: LayoutGrid, pages: ["overview"] },
  { path: "/instances", label: "Instances", icon: Boxes, pages: ["instances", "new-instance", "instance"] },
  { path: "/cluster", label: "Cluster", icon: Server, pages: ["cluster"] },
  { path: "/settings", label: "Settings", icon: Settings, pages: ["settings"] },
] as const;

export function Shell({ route, session, children }: { route: Route; session: SessionInfo; children: ReactNode }) {
  const queryClient = useQueryClient();
  const logout = useMutation({
    mutationFn: () => api("/auth/logout", z.undefined(), { method: "POST", expectUnauthenticated: true }),
    onSettled: () => {
      setCsrfToken(undefined);
      // Keep the session query (the app observes it) and drop everything cached for this admin.
      queryClient.setQueryData(SESSION_KEY, null);
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== SESSION_KEY[0] });
    },
  });

  return (
    <div className="app-shell">
      <a href="#main" className="skip-link" onClick={(e) => { e.preventDefault(); document.getElementById("main")?.focus(); }}>
        Skip to content
      </a>
      <aside className="sidebar">
        <a className="brand" href={href("/")}>
          <span className="brand-mark" aria-hidden="true"><img src="/entrogic.jpg" alt="" /></span>
          <span>Entro<span className="brand-light">Panel</span></span>
        </a>
        <nav aria-label="Main navigation">
          {NAV.map(({ path, label, icon: Icon, pages }) => (
            <a key={path} href={href(path)} aria-current={(pages as readonly string[]).includes(route.page) ? "page" : undefined}>
              <Icon size={19} aria-hidden="true" /> {label}
            </a>
          ))}
        </nav>
        <div className="sidebar-footer"><Box size={17} aria-hidden="true" /> OpenClaw control plane</div>
      </aside>
      <div className="main-column">
        <header className="topbar">
          <span><Activity size={17} aria-hidden="true" /> Control plane</span>
          <div className="topbar-user">
            <span className="topbar-email" title={session.user.email}>{session.user.email}</span>
            <button type="button" className="button button-ghost" onClick={() => logout.mutate()} disabled={logout.isPending}>
              <LogOut size={16} aria-hidden="true" /> {logout.isPending ? "Signing out…" : "Sign out"}
            </button>
          </div>
        </header>
        <main id="main" tabIndex={-1} className="workspace">
          {children}
        </main>
      </div>
    </div>
  );
}
