import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { sessionInfo, setupStatus, type SessionInfo } from "../../../../packages/shared/src/api.js";
import { api, ApiError, setCsrfToken, setUnauthenticatedHandler } from "./api.js";

export const SESSION_KEY = ["session"] as const;

async function fetchSession(signal: AbortSignal): Promise<SessionInfo | null> {
  try {
    return await api("/auth/me", sessionInfo, { signal, expectUnauthenticated: true });
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return null;
    throw error;
  }
}

/**
 * The signed-in admin, or null. Any API call that comes back 401 clears it, which sends the
 * dashboard back to the sign-in page.
 */
export function useSession(onExpired: () => void) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: SESSION_KEY,
    queryFn: ({ signal }) => fetchSession(signal),
    retry: false,
    staleTime: Infinity,
  });

  useEffect(() => {
    setCsrfToken(query.data?.csrfToken);
  }, [query.data]);

  useEffect(() => {
    setUnauthenticatedHandler(() => {
      if (queryClient.getQueryData(SESSION_KEY)) onExpired();
      queryClient.setQueryData(SESSION_KEY, null);
      queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== SESSION_KEY[0] });
    });
  }, [queryClient, onExpired]);

  return query;
}

/** Call after sign-in, setup or a password change with the session the API returned. */
export function useAcceptSession() {
  const queryClient = useQueryClient();
  return (session: SessionInfo) => {
    setCsrfToken(session.csrfToken);
    queryClient.setQueryData(SESSION_KEY, session);
  };
}

export function useSetupStatus(enabled: boolean) {
  return useQuery({
    queryKey: ["setup-status"],
    queryFn: ({ signal }) => api("/setup/status", setupStatus, { signal }),
    enabled,
    retry: false,
  });
}
