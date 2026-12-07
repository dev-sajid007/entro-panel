import { getConnInfo } from "@hono/node-server/conninfo";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie } from "hono/cookie";
import { secureHeaders } from "hono/secure-headers";
import type pg from "pg";
import type { RateLimiter } from "../../../packages/auth/src/rate-limit.js";
import { createAuthStore, type SessionRecord } from "../../../packages/auth/src/store.js";
import { csrfTokenFor, safeEqual } from "../../../packages/auth/src/tokens.js";
import type { ClusterHealth } from "../../../packages/shared/src/cluster.js";
import { sessionCookieName, type ApiConfig } from "./config.js";
import { apiError } from "./http.js";
import { registerAuthRoutes } from "./routes/auth.js";
import type { CredentialKey } from "../../../packages/provisioning/src/credentials.js";
import type { InstanceObserver } from "../../../packages/kubernetes/src/observer.js";
import { registerObserveRoutes, type ObserveLimits } from "./routes/observe.js";
import { registerResourceRoutes } from "./routes/resources.js";
import { createInventory } from "./services/inventory.js";

export interface AppDeps {
  readonly pool: pg.Pool;
  readonly readCluster: () => Promise<ClusterHealth>;
  readonly rateLimiter: RateLimiter;
  readonly config: ApiConfig;
  /** Encrypts provider keys for the worker hand-off; without it, credential writes answer 503. */
  readonly credentialKey?: CredentialKey | undefined;
  /** Reads instance pods, events, metrics and logs; without it those routes report the cluster as unconfigured. */
  readonly observer?: InstanceObserver | undefined;
  readonly observeLimits?: Partial<ObserveLimits>;
  /** Remote address of the request. Defaults to the TCP peer; proxy headers are never trusted. */
  readonly clientIp?: (context: Context) => string | undefined;
  readonly log?: (event: Record<string, unknown>) => void;
}

export interface AppEnv {
  Variables: {
    clientIp: string;
    session: SessionRecord | undefined;
    sessionToken: string | undefined;
  };
}

/** Routes that work without a session. Everything else under /api requires one (deny by default). */
const PUBLIC_ROUTES = new Set([
  "GET /api/v1/health",
  "GET /api/v1/setup/status",
  "POST /api/v1/setup",
  "POST /api/v1/auth/login",
  "POST /api/v1/auth/logout",
]);
/** Unsafe routes protected by the Origin check alone, because the caller may have no session yet. */
const NO_CSRF_TOKEN_ROUTES = new Set(["POST /api/v1/setup", "POST /api/v1/auth/login", "POST /api/v1/auth/logout"]);
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function defaultClientIp(context: Context): string | undefined {
  try {
    return getConnInfo(context).remote.address;
  } catch {
    return undefined;
  }
}

function defaultLog(event: Record<string, unknown>) {
  console.log(JSON.stringify({ time: new Date().toISOString(), ...event }));
}

export function createApp(deps: AppDeps) {
  const log = deps.log ?? defaultLog;
  const auth = createAuthStore(deps.pool, deps.config.session);
  const inventory = createInventory(deps.pool);
  const cookieName = sessionCookieName(deps.config);
  const allowedOrigins = new Set(deps.config.allowedOrigins);

  const app = new Hono<AppEnv>();
  app.use("*", secureHeaders({ referrerPolicy: "no-referrer" }));
  app.use(
    "/api/*",
    bodyLimit({ maxSize: 32 * 1024, onError: (c) => apiError(c, 413, "PAYLOAD_TOO_LARGE", "The request body is too large.") }),
  );

  app.use("/api/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.set("clientIp", (deps.clientIp ?? defaultClientIp)(c) ?? "unknown");
    const method = c.req.method;
    const route = `${method} ${c.req.path}`;

    // CSRF layer 1: browsers always send Origin on unsafe requests. Requests without one, or
    // from another site, are refused before any work is done.
    if (!SAFE_METHODS.has(method)) {
      const origin = c.req.header("Origin");
      if (!origin || !allowedOrigins.has(origin)) {
        return apiError(c, 403, "ORIGIN_REJECTED", "This request did not come from the EntroPanel dashboard.");
      }
    }

    const token = getCookie(c, cookieName);
    const session = token ? await auth.resolveSession(token) : undefined;
    c.set("session", session);
    c.set("sessionToken", session ? token : undefined);

    if (!PUBLIC_ROUTES.has(route)) {
      if (!session || !token) return apiError(c, 401, "UNAUTHENTICATED", "Sign in to continue.");
      // CSRF layer 2: a per-session token that only same-origin script can read (from /auth/me or login).
      if (!SAFE_METHODS.has(method) && !NO_CSRF_TOKEN_ROUTES.has(route)) {
        if (!safeEqual(c.req.header("X-CSRF-Token") ?? "", csrfTokenFor(token))) {
          return apiError(c, 403, "CSRF_REJECTED", "Your session token is missing or out of date. Reload the page and try again.");
        }
      }
    }
    await next();
  });

  app.get("/api/v1/health", (c) => c.json({ data: { status: "ok" } }));
  registerAuthRoutes(app, { auth, rateLimiter: deps.rateLimiter, config: deps.config, cookieName, log });
  registerResourceRoutes(app, { pool: deps.pool, inventory, auth, readCluster: deps.readCluster, credentialKey: deps.credentialKey });
  registerObserveRoutes(app, { inventory, auth, rateLimiter: deps.rateLimiter, observer: deps.observer, limits: deps.observeLimits });

  app.notFound((c) => apiError(c, 404, "NOT_FOUND", "Not found."));
  app.onError((error, c) => {
    // Never echo internal errors: they may contain connection strings or upstream details.
    log({ msg: "request failed", method: c.req.method, path: c.req.path, error: error.name });
    return apiError(c, 500, "INTERNAL_ERROR", "Something went wrong. Try again.");
  });
  return app;
}
