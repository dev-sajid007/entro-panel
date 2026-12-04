import { createConfiguration, KubeConfig, VersionApi } from "@kubernetes/client-node";
import type { ClusterHealth } from "../../shared/src/cluster.js";

export interface KubernetesProbe {
  version(signal: AbortSignal): Promise<string>;
}

export function createKubernetesProbe(configPath: string): KubernetesProbe {
  const config = new KubeConfig();
  config.loadFromFile(configPath);
  config.setExecCredentialPluginPolicy({ credentialPluginPolicy: "DenyAll" });
  const client = config.makeApiClient(VersionApi);

  return {
    async version(signal) {
      const { middleware } = createConfiguration({
        promiseMiddleware: [{
          async pre(request) {
            request.setSignal(signal);
            return request;
          },
          async post(response) {
            return response;
          },
        }],
      });
      const version = await client.getCode({}, { middleware });
      return version.gitVersion;
    },
  };
}

export function createClusterHealthReader(probe?: KubernetesProbe) {
  let pending: Promise<ClusterHealth> | undefined;

  async function read(): Promise<ClusterHealth> {
    if (!probe) return { id: "primary", status: "unconfigured" };

    try {
      const version = await probe.version(AbortSignal.timeout(4000));
      return { id: "primary", status: "reachable", version, checkedAt: new Date().toISOString() };
    } catch {
      return { id: "primary", status: "unavailable", checkedAt: new Date().toISOString() };
    }
  }

  return () => {
    pending ??= read().finally(() => { pending = undefined; });
    return pending;
  };
}
