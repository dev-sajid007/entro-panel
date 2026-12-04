import type { SessionPolicy } from "../../../packages/auth/src/store.js";
import { DEFAULT_SESSION_POLICY } from "../../../packages/auth/src/store.js";

export interface ApiConfig {
  /** Browser origins allowed to make state-changing requests (exact match, no wildcards). */
  readonly allowedOrigins: readonly string[];
  /** Mark the session cookie Secure and use the `__Host-` prefix. Required for any non-loopback deployment. */
  readonly secureCookies: boolean;
  readonly session: SessionPolicy;
}

export const DEV_ORIGINS = ["http://127.0.0.1:5173", "http://localhost:5173"] as const;

export function sessionCookieName(config: Pick<ApiConfig, "secureCookies">): string {
  return config.secureCookies ? "__Host-entro_session" : "entro_session";
}

/** Reads a whole number of minutes and returns milliseconds. */
function minutes(name: string, fallbackMs: number, env: NodeJS.ProcessEnv): number {
  const raw = env[name];
  if (raw === undefined) return fallbackMs;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 7 * 24 * 60) {
    throw new Error(`${name} must be a whole number of minutes between 1 and 10080.`);
  }
  return value * 60_000;
}

export function loadApiConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const production = env.NODE_ENV === "production";
  const origins = (env.ENTRO_ALLOWED_ORIGINS ?? (production ? "" : DEV_ORIGINS.join(",")))
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  if (origins.length === 0) throw new Error("ENTRO_ALLOWED_ORIGINS must list the dashboard origin in production.");
  for (const origin of origins) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error(`ENTRO_ALLOWED_ORIGINS contains an invalid origin: ${origin}`);
    }
    if (parsed.origin !== origin) throw new Error(`ENTRO_ALLOWED_ORIGINS entries must be bare origins like https://panel.example.com, not ${origin}`);
  }

  const secureCookies = env.ENTRO_SECURE_COOKIES === undefined ? production : env.ENTRO_SECURE_COOKIES === "true";
  if (production && !secureCookies) throw new Error("Secure cookies cannot be disabled in production.");

  const idleMs = minutes("ENTRO_SESSION_IDLE_MINUTES", DEFAULT_SESSION_POLICY.idleMs, env);
  const absoluteMs = minutes("ENTRO_SESSION_MAX_MINUTES", DEFAULT_SESSION_POLICY.absoluteMs, env);
  if (idleMs > absoluteMs) throw new Error("ENTRO_SESSION_IDLE_MINUTES cannot exceed ENTRO_SESSION_MAX_MINUTES.");

  return { allowedOrigins: origins, secureCookies, session: { idleMs, absoluteMs } };
}
