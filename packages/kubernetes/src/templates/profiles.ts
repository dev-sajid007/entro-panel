import type { RuntimeContract } from "../../../openclaw-sdk/src/contracts.js";

export interface ResourceProfile {
  readonly name: string;
  readonly cpuRequestMillis: number;
  readonly cpuLimitMillis: number;
  readonly memoryRequestMiB: number;
  readonly memoryLimitMiB: number;
  readonly stateStorageGiB: number;
  readonly authStorageMiB: number;
  readonly updateCaptureStorageGiB: number;
}

/**
 * Planning profiles, re-baselined from the M01 measurement: an idle OpenClaw 2026.10.34 Gateway
 * uses ~1.5 GiB anonymous memory (peak 1.86 GiB) and was OOMKilled at a 1 GiB limit.
 * Still estimates for agent workloads; benchmark before admitting real tenants.
 */
export const resourceProfiles = {
  small: {
    name: "small",
    cpuRequestMillis: 250,
    cpuLimitMillis: 1000,
    memoryRequestMiB: 1536,
    memoryLimitMiB: 3072,
    stateStorageGiB: 5,
    authStorageMiB: 64,
    updateCaptureStorageGiB: 1,
  },
  standard: {
    name: "standard",
    cpuRequestMillis: 500,
    cpuLimitMillis: 2000,
    memoryRequestMiB: 2048,
    memoryLimitMiB: 4096,
    stateStorageGiB: 10,
    authStorageMiB: 64,
    updateCaptureStorageGiB: 2,
  },
  heavy: {
    name: "heavy",
    cpuRequestMillis: 1000,
    cpuLimitMillis: 4000,
    memoryRequestMiB: 3072,
    memoryLimitMiB: 6144,
    stateStorageGiB: 20,
    authStorageMiB: 64,
    updateCaptureStorageGiB: 4,
  },
} as const satisfies Record<string, ResourceProfile>;

/** Resources for the one-time init Job (a single CLI config write). */
export const initJobResources = {
  cpuRequestMillis: 100,
  cpuLimitMillis: 500,
  memoryRequestMiB: 256,
  memoryLimitMiB: 512,
} as const;

export function validateProfile(profile: ResourceProfile, runtime: RuntimeContract): void {
  const problems: string[] = [];
  if (profile.cpuRequestMillis <= 0 || profile.cpuLimitMillis < profile.cpuRequestMillis) {
    problems.push("CPU limit must be at least the CPU request, and both positive");
  }
  if (profile.memoryLimitMiB < profile.memoryRequestMiB) {
    problems.push("memory limit must be at least the memory request");
  }
  if (profile.memoryRequestMiB < runtime.minMemoryRequestMiB) {
    problems.push(`memory request must be at least ${runtime.minMemoryRequestMiB}Mi for OpenClaw ${runtime.version}`);
  }
  if (profile.memoryLimitMiB < runtime.minMemoryLimitMiB) {
    problems.push(`memory limit must be at least ${runtime.minMemoryLimitMiB}Mi for OpenClaw ${runtime.version}`);
  }
  for (const [field, value] of [
    ["stateStorageGiB", profile.stateStorageGiB],
    ["authStorageMiB", profile.authStorageMiB],
    ["updateCaptureStorageGiB", profile.updateCaptureStorageGiB],
  ] as const) {
    if (!Number.isInteger(value) || value <= 0) problems.push(`${field} must be a positive integer`);
  }
  if (problems.length) throw new Error(`Invalid resource profile "${profile.name}": ${problems.join("; ")}.`);
}
