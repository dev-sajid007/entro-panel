import { serve } from "@hono/node-server";
import { isAbsolute } from "node:path";
import { Redis } from "ioredis";
import { createRedisRateLimiter } from "../../../packages/auth/src/rate-limit.js";
import { connectDatabase } from "../../../packages/database/src/client.js";
import {
  createClusterHealthReader,
  createKubernetesProbe,
} from "../../../packages/kubernetes/src/health.js";
import { loadInstanceObserver } from "../../../packages/kubernetes/src/observer.js";
import { loadCredentialKey } from "../../../packages/provisioning/src/credentials.js";
import { createApp } from "./app.js";
import { loadApiConfig } from "./config.js";

const configPath = process.env.ENTRO_KUBECONFIG;
const port = Number(process.env.ENTRO_API_PORT ?? 3001);
const { DATABASE_URL: databaseUrl, REDIS_URL: redisUrl } = process.env;

if (!databaseUrl || !redisUrl) throw new Error("DATABASE_URL and REDIS_URL are required.");
if (configPath && !isAbsolute(configPath)) {
  throw new Error("ENTRO_KUBECONFIG must be an absolute file path.");
}
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("ENTRO_API_PORT must be an integer between 1 and 65535.");
}

const config = loadApiConfig();
const { pool } = connectDatabase(databaseUrl);
// Fail fast on rate-limit checks while Redis is down, rather than queueing sign-in requests.
const redis = new Redis(redisUrl, { maxRetriesPerRequest: 1, enableOfflineQueue: false });
redis.on("error", () => undefined);
const probe = configPath ? createKubernetesProbe(configPath) : undefined;
const observer = configPath ? loadInstanceObserver(configPath) : undefined;
const app = createApp({
  pool,
  readCluster: createClusterHealthReader(probe),
  rateLimiter: createRedisRateLimiter(redis, process.env.ENTRO_RATE_LIMIT_PREFIX),
  config,
  credentialKey: loadCredentialKey(),
  observer,
});

const server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, (info) => {
  console.log(`EntroPanel API listening at http://127.0.0.1:${info.port}`);
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server.close();
    redis.disconnect();
    void pool.end();
  });
}
