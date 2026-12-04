import type { RuntimeContract } from "./contracts.js";

const HOME = "/home/node";
const STATE = `${HOME}/.openclaw`;

/**
 * OpenClaw 2026.10.34 (extended-stable on 2026-12-03), verified by the M01 smoke test.
 * See docs/m01-openclaw-compatibility.md for the evidence behind each value.
 */
export const openclaw_2026_10_34: RuntimeContract = {
  version: "2026.10.34",
  image:
    "ghcr.io/openclaw/openclaw:2026.10.34@sha256:6217432664538c5abf22144681659b5e328d5bdc2749814bc6767701304a8ecc",
  uid: 1000,
  gid: 1000,
  gatewayPort: 18789,
  gatewayCommand: ["node", "openclaw.mjs", "gateway"],
  initCommand: [
    "node",
    "openclaw.mjs",
    "config",
    "set",
    "--strict-json",
    "--batch-json",
    JSON.stringify([
      { path: "gateway.mode", value: "local" },
      { path: "gateway.bind", value: "lan" },
      { path: "gateway.port", value: 18789 },
      { path: "gateway.auth.mode", value: "token" },
    ]),
  ],
  paths: {
    home: HOME,
    state: STATE,
    authState: `${HOME}/.config/openclaw`,
    updateCaptures: `${STATE}.update-captures`,
  },
  env: {
    HOME,
    OPENCLAW_STATE_DIR: STATE,
    // Caches and temp live on the private state volume: OpenClaw rejects temp roots under a
    // group/world-writable, non-sticky ancestor, which an emptyDir at /tmp always is.
    XDG_CACHE_HOME: `${STATE}/.cache`,
    NODE_COMPILE_CACHE: `${STATE}/.cache/node-compile`,
    TMPDIR: `${STATE}/tmp`,
    OPENCLAW_DISABLE_BONJOUR: "1",
  },
  tokenEnv: "OPENCLAW_GATEWAY_TOKEN",
  healthCheckArgs: (gatewayUrl) => [
    "node",
    "openclaw.mjs",
    "gateway",
    "health",
    "--json",
    "--timeout",
    "15000",
    "--url",
    gatewayUrl,
    "--token",
    "$(OPENCLAW_GATEWAY_TOKEN)",
  ],
  adapterVersion: "openclaw-2026.10.34/1",
  probes: { startup: "/startupz", readiness: "/readyz", liveness: "/healthz" },
  minMemoryRequestMiB: 1536,
  minMemoryLimitMiB: 2560,
};

export const runtimeCatalog: readonly RuntimeContract[] = [openclaw_2026_10_34];

export function findRuntime(version: string): RuntimeContract | undefined {
  return runtimeCatalog.find((runtime) => runtime.version === version);
}
