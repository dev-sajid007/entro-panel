import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { z } from "zod";
import {
  instanceDetail,
  instanceList,
  operationSummary,
  runtimeVersionInfo,
  type InstanceDetail,
  type ObservedState,
} from "../../../../../packages/shared/src/api.js";
import { api } from "../../lib/api.js";

const ACTIVE_OPERATION = new Set(["QUEUED", "RUNNING"]);

export function useInstances(filters: { state?: ObservedState | undefined; search?: string | undefined; pageSize?: number }) {
  return useInfiniteQuery({
    queryKey: ["instances", filters],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ limit: String(filters.pageSize ?? 25) });
      if (pageParam) params.set("cursor", pageParam);
      if (filters.state) params.set("state", filters.state);
      if (filters.search) params.set("q", filters.search);
      return api(`/instances?${params}`, instanceList, { signal, envelope: true });
    },
    getNextPageParam: (page) => page.meta.nextCursor ?? undefined,
    // Keep provisioning progress current while anything is in flight.
    refetchInterval: (query) =>
      query.state.data?.pages.some((page) => page.data.some((i) => i.lastOperation && ACTIVE_OPERATION.has(i.lastOperation.status)))
        ? 5000
        : 30_000,
  });
}

export function useInstance(id: string) {
  return useQuery({
    queryKey: ["instance", id],
    queryFn: ({ signal }) => api(`/instances/${id}`, instanceDetail, { signal }),
    refetchInterval: (query) => (isBusy(query.state.data) ? 3000 : 30_000),
    retry: false,
  });
}

export function isBusy(instance: InstanceDetail | undefined) {
  return Boolean(instance?.lastOperation && ACTIVE_OPERATION.has(instance.lastOperation.status));
}

export function useRecentOperations() {
  return useQuery({
    queryKey: ["operations", "recent"],
    queryFn: ({ signal }) => api("/operations?limit=8", z.array(operationSummary), { signal }),
    refetchInterval: (query) => (query.state.data?.some((op) => ACTIVE_OPERATION.has(op.status)) ? 5000 : 30_000),
  });
}

export function useRuntimeVersions() {
  return useQuery({
    queryKey: ["runtime-versions"],
    queryFn: ({ signal }) => api("/runtime-versions", z.array(runtimeVersionInfo), { signal }),
    staleTime: 5 * 60_000,
  });
}
