import type { ManagedModelConfig, ModelProvider, RuntimeContract } from "./contracts.js";

const HOME = "/home/node";
const STATE = `${HOME}/.openclaw`;

/**
 * Approved providers for 2026.10.34, verified offline against the pinned image (2026-12-07):
 * the bundled anthropic, openai, google and openrouter plugins read the listed env vars, and the
 * image has no DeepSeek plugin, so DeepSeek is a fixed OpenAI-compatible custom provider whose key
 * is an env SecretRef (the key is never written to openclaw.json). See docs/m05-model-configuration.md.
 */
const PROVIDERS_2026_10_34: readonly ModelProvider[] = [
  { id: "anthropic", label: "Anthropic", envVar: "ANTHROPIC_API_KEY", suggestedModels: ["claude-sonnet-4-6", "claude-opus-4-6"] },
  { id: "openai", label: "OpenAI", envVar: "OPENAI_API_KEY", suggestedModels: ["gpt-6-astra", "gpt-5.6-luna"] },
  { id: "google", label: "Google Gemini", envVar: "GEMINI_API_KEY", suggestedModels: ["gemini-2.5-pro"] },
  { id: "openrouter", label: "OpenRouter", envVar: "OPENROUTER_API_KEY", suggestedModels: [] },
  {
    id: "deepseek",
    label: "DeepSeek",
    envVar: "DEEPSEEK_API_KEY",
    suggestedModels: ["deepseek-chat", "deepseek-reasoner"],
    fixedModels: ["deepseek-chat", "deepseek-reasoner"],
    customProvider: {
      baseUrl: "https://api.deepseek.com/v1",
      api: "openai-completions",
      apiKey: { source: "env", provider: "default", id: "DEEPSEEK_API_KEY" },
      models: [
        { id: "deepseek-chat", name: "DeepSeek Chat" },
        { id: "deepseek-reasoner", name: "DeepSeek Reasoner" },
      ],
    },
  },
];

const CLI = ["node", "openclaw.mjs"] as const;

/**
 * 2026.10.34 behaviour: `config set` refuses model ids missing from the (empty, offline) catalog,
 * while `models set` saves them with a warning, so the default model goes through `models set`.
 * `config unset` fails on absent paths, so nothing is ever unset: a removed custom provider stays
 * defined but leaves the allowlist. `--replace` of an identical provider is a no-op.
 */
function configCommands_2026_10_34(config: ManagedModelConfig): string[][] {
  const commands: string[][] = [];
  for (const id of config.providers) {
    const provider = PROVIDERS_2026_10_34.find((p) => p.id === id);
    if (provider?.customProvider) {
      commands.push([...CLI, "config", "set", "--strict-json", "--replace", `models.providers.${provider.id}`, JSON.stringify(provider.customProvider)]);
    }
  }
  const allow = [...config.providers].sort().map((id) => `${id}/*`);
  commands.push([...CLI, "config", "set", "--strict-json", "agents.defaults.modelPolicy.allow", JSON.stringify(allow)]);
  commands.push([...CLI, "models", "set", config.primaryModel]);
  commands.push([...CLI, "config", "validate", "--json"]);
  return commands;
}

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
  modelProviders: PROVIDERS_2026_10_34,
  configCommands: configCommands_2026_10_34,
  adapterVersion: "openclaw-2026.10.34/2",
  probes: { startup: "/startupz", readiness: "/readyz", liveness: "/healthz" },
  minMemoryRequestMiB: 1536,
  minMemoryLimitMiB: 2560,
};

export const runtimeCatalog: readonly RuntimeContract[] = [openclaw_2026_10_34];

export function findRuntime(version: string): RuntimeContract | undefined {
  return runtimeCatalog.find((runtime) => runtime.version === version);
}
