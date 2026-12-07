/**
 * Version-specific facts about an OpenClaw runtime image that the platform relies on.
 * Every value must be verified against the pinned image (see docs/m01-openclaw-compatibility.md).
 */
/** An approved LLM provider. Endpoints are fixed by the adapter; admins can't supply base URLs. */
export interface ModelProvider {
  /** OpenClaw provider id, the prefix of model references ("anthropic/..."). */
  readonly id: string;
  readonly label: string;
  /** Environment variable the Gateway reads the key from (delivered via a Kubernetes Secret). */
  readonly envVar: string;
  /** Model ids known to work with this release; shown as suggestions. */
  readonly suggestedModels: readonly string[];
  /** When set, only these model ids are valid (providers defined by the adapter, not a plugin). */
  readonly fixedModels?: readonly string[];
  /** Custom provider definition written to `models.providers.<id>`; never contains a key. */
  readonly customProvider?: Readonly<Record<string, unknown>>;
}

/** The EntroPanel-owned part of the OpenClaw config. Everything else in openclaw.json is left alone. */
export interface ManagedModelConfig {
  /** "provider/model". */
  readonly primaryModel: string;
  /** Providers with a credential; they form the model allowlist. */
  readonly providers: readonly string[];
}

export interface RuntimeContract {
  /** Upstream release, e.g. "2026.10.34". */
  readonly version: string;
  /** Fully pinned image reference: repository, tag and multi-arch index digest. */
  readonly image: string;
  /** Numeric identity the image runs as. The image declares a named user, so this must be explicit. */
  readonly uid: number;
  readonly gid: number;
  readonly gatewayPort: number;
  /** Command that starts the Gateway in the foreground (passed as container args to the image entrypoint). */
  readonly gatewayCommand: readonly string[];
  /** Command for the one-time, idempotent init Job. */
  readonly initCommand: readonly string[];
  readonly paths: {
    readonly home: string;
    /** Config, state database, agents, logs and private temp. Persistent. */
    readonly state: string;
    /** Auth-profile secret directory. Persistent. */
    readonly authState: string;
    /** Doctor pre-repair captures; may contain credentials. Persistent and private. */
    readonly updateCaptures: string;
  };
  /** Non-secret environment for both the init Job and the Gateway. */
  readonly env: Readonly<Record<string, string>>;
  /** Name of the environment variable that carries the Gateway token. */
  readonly tokenEnv: string;
  readonly probes: {
    readonly startup: string;
    readonly readiness: string;
    readonly liveness: string;
  };
  /**
   * Authenticated Gateway health check, run as a short-lived Job inside the instance namespace.
   * `$(TOKEN_ENV)` is expanded by Kubernetes from a Secret-backed env var; it is never in the manifest.
   */
  readonly healthCheckArgs: (gatewayUrl: string) => readonly string[];
  readonly modelProviders: readonly ModelProvider[];
  /**
   * Commands that write the managed model config into the stopped instance's state volume, in
   * order. Each is a fixed argv (no shell); values are JSON-encoded. The last one validates.
   */
  readonly configCommands: (config: ManagedModelConfig) => readonly (readonly string[])[];
  /** Adapter revision for this contract; bump when the platform's use of the runtime changes. */
  readonly adapterVersion: string;
  /** Measured minimum memory for an idle Gateway; profiles below this are rejected. */
  readonly minMemoryRequestMiB: number;
  readonly minMemoryLimitMiB: number;
}
