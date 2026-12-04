import { z } from "zod";

const clusterId = z.literal("primary");

export const clusterHealth = z.discriminatedUnion("status", [
  z.object({ id: clusterId, status: z.literal("unconfigured") }),
  z.object({
    id: clusterId,
    status: z.literal("unavailable"),
    checkedAt: z.iso.datetime(),
  }),
  z.object({
    id: clusterId,
    status: z.literal("reachable"),
    checkedAt: z.iso.datetime(),
    version: z.string(),
  }),
]);

export type ClusterHealth = z.infer<typeof clusterHealth>;
