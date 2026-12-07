import type { InstanceProvisioner } from "../../kubernetes/src/client/provisioner.js";
import {
  buildGatewaySecret,
  buildHealthCheckJob,
  buildInstanceResources,
  GATEWAY_NAME,
  generateGatewayToken,
  healthCheckJobName,
  INIT_JOB,
} from "../../kubernetes/src/templates/instance.js";
import { GATEWAY_APP_LABEL, GATEWAY_APP_VALUE } from "../../kubernetes/src/templates/labels.js";
import type { InstanceRuntime, OperationContext } from "./engine.js";
import { ProvisioningError } from "./errors.js";

export interface KubernetesRuntimeOptions {
  readonly provisioner: InstanceProvisioner;
  readonly storageClassName: string;
  readonly pollMs?: number;
  readonly timeouts?: {
    readonly initMs?: number;
    readonly gatewayMs?: number;
    readonly healthMs?: number;
    readonly stopMs?: number;
  };
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

/** Restarts tolerated before a crash-looping Gateway is treated as broken rather than slow. */
const MAX_GATEWAY_RESTARTS = 3;
const ALWAYS_FATAL = new Set(["ImagePullBackOff", "ErrImagePull", "InvalidImageName", "CreateContainerConfigError"]);

export function createKubernetesRuntime(options: KubernetesRuntimeOptions): InstanceRuntime {
  const { provisioner, storageClassName } = options;
  const pollMs = options.pollMs ?? 2000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const timeouts = { initMs: 300_000, gatewayMs: 600_000, healthMs: 300_000, stopMs: 180_000, ...options.timeouts };
  const gatewayPods = `${GATEWAY_APP_LABEL}=${GATEWAY_APP_VALUE}`;

  const resources = (context: OperationContext, extra: { replicas?: 0 | 1; locked?: boolean } = {}) =>
    buildInstanceResources({
      instanceId: context.instanceId,
      runtime: context.runtime,
      profile: context.profile,
      storageClassName,
      ...extra,
    });

  /** Polls `check` until it returns true, renewing the lease each round; throws `onTimeout` after `ms`. */
  async function waitFor(ms: number, heartbeat: () => Promise<void>, check: () => Promise<boolean>, onTimeout: ProvisioningError) {
    const deadline = now() + ms;
    for (;;) {
      if (await check()) return;
      if (now() > deadline) throw onTimeout;
      await heartbeat();
      await sleep(pollMs);
    }
  }

  return {
    async provisionBaseline(context) {
      await provisioner.provisionBaseline(context.instanceId, resources(context));
    },

    async ensureSecret(context) {
      // Generated here, written once, never logged or stored outside the cluster Secret.
      await provisioner.ensureSecret(buildGatewaySecret(context.instanceId, context.runtime, generateGatewayToken()));
    },

    async initialize(context, heartbeat) {
      await provisioner.apply([resources(context).initJob]);
      await waitFor(
        timeouts.initMs,
        heartbeat,
        async () => {
          const state = await provisioner.jobState(context.instanceId, INIT_JOB);
          if (state === "failed") {
            throw new ProvisioningError("INIT_FAILED", "The OpenClaw init Job failed; existing state was left unchanged.", false);
          }
          return state === "complete";
        },
        new ProvisioningError("INIT_TIMEOUT", "The OpenClaw init Job did not finish in time.", true),
      );
    },

    async deployGateway(context, heartbeat) {
      await provisioner.ensureObserverAccess(context.instanceId);
      await provisioner.apply(resources(context).gateway);
      await waitFor(
        timeouts.gatewayMs,
        heartbeat,
        async () => {
          const state = await provisioner.deploymentState(context.instanceId, GATEWAY_NAME);
          if (state.ready) return true;
          if (state.stuckReason && (ALWAYS_FATAL.has(state.stuckReason) || state.restarts >= MAX_GATEWAY_RESTARTS)) {
            const code = `GATEWAY_${state.stuckReason.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase()}`;
            throw new ProvisioningError(code, `The Gateway is not starting (${state.stuckReason}, ${state.restarts} restarts).`, false);
          }
          return false;
        },
        new ProvisioningError("GATEWAY_TIMEOUT", "The Gateway did not become ready in time.", true),
      );
    },

    async applyStoppedGateway(context) {
      await provisioner.ensureObserverAccess(context.instanceId);
      await provisioner.apply(resources(context, { replicas: 0 }).gateway);
    },

    async scaleDown(context) {
      // Nothing to stop if the namespace or Gateway was never created (e.g. a create that failed early).
      if (!(await provisioner.namespaceExists(context.instanceId))) return;
      const state = await provisioner.deploymentState(context.instanceId, GATEWAY_NAME);
      if (!state.exists) return;
      await provisioner.apply(resources(context, { replicas: 0 }).gateway);
    },

    async waitStopped(context, heartbeat) {
      if (!(await provisioner.namespaceExists(context.instanceId))) return;
      await waitFor(
        timeouts.stopMs,
        heartbeat,
        async () => (await provisioner.podCount(context.instanceId, gatewayPods)) === 0,
        new ProvisioningError("GATEWAY_STOP_TIMEOUT", "The Gateway pod did not terminate in time.", true),
      );
    },

    async retainData(context) {
      if (!(await provisioner.namespaceExists(context.instanceId))) return;
      await provisioner.deleteWorkload(context.instanceId, GATEWAY_NAME);
      // Lock: the quota allows no pods, so nothing can run against the kept volumes until purge.
      const quota = resources(context, { locked: true }).baseline.find((object) => object.kind === "ResourceQuota");
      if (!quota) throw new Error("Instance resources have no ResourceQuota.");
      await provisioner.apply([quota]);
    },

    async purge(context, heartbeat) {
      await heartbeat();
      await provisioner.deleteInstance(context.instanceId);
    },

    async writeCredentials(context, set, remove) {
      if (Object.keys(set).length === 0 && remove.length === 0) return;
      await provisioner.updateProviderSecret(context.instanceId, set, remove);
    },

    async applyConfig(context, configuration, attempt, heartbeat) {
      // One Job per revision and attempt, so a retried operation never sees an earlier failed Job.
      const name = `config-r${configuration.revision}-a${attempt}`;
      const commands = context.runtime.configCommands(configuration.config);
      await provisioner.apply([resources(context).configJob(name, commands)]);
      try {
        await waitFor(
          timeouts.initMs,
          heartbeat,
          async () => {
            const state = await provisioner.jobState(context.instanceId, name);
            if (state === "failed") {
              throw new ProvisioningError(
                "CONFIG_REJECTED",
                "OpenClaw rejected the model configuration. Check the model name; the previous model setting was kept.",
                false,
              );
            }
            return state === "complete";
          },
          new ProvisioningError("CONFIG_TIMEOUT", "The configuration Job did not finish in time.", true),
        );
      } finally {
        await provisioner.deleteJob(context.instanceId, name);
      }
    },

    async verifyHealth(context, attempt, heartbeat) {
      const name = healthCheckJobName(attempt);
      await provisioner.apply([buildHealthCheckJob(context.instanceId, context.runtime, attempt)]);
      try {
        await waitFor(
          timeouts.healthMs,
          heartbeat,
          async () => {
            const state = await provisioner.jobState(context.instanceId, name);
            if (state === "failed") {
              throw new ProvisioningError(
                "HEALTH_CHECK_FAILED",
                "The authenticated Gateway health check failed.",
                true,
              );
            }
            return state === "complete";
          },
          new ProvisioningError("HEALTH_CHECK_TIMEOUT", "The authenticated Gateway health check did not finish in time.", true),
        );
      } finally {
        await provisioner.deleteJob(context.instanceId, name);
      }
    },
  };
}
