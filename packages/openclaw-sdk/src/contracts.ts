/**
 * Version-specific facts about an OpenClaw runtime image that the platform relies on.
 * Every value must be verified against the pinned image (see docs/m01-openclaw-compatibility.md).
 */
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
  /** Adapter revision for this contract; bump when the platform's use of the runtime changes. */
  readonly adapterVersion: string;
  /** Measured minimum memory for an idle Gateway; profiles below this are rejected. */
  readonly minMemoryRequestMiB: number;
  readonly minMemoryLimitMiB: number;
}
