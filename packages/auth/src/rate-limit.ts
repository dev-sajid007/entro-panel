import type { Redis } from "ioredis";

export interface RateLimitResult {
  readonly allowed: boolean;
  readonly count: number;
  readonly retryAfterMs: number;
}

export interface RateLimiter {
  /** Counts one hit against `key` in a fixed window and reports whether it is within `limit`. */
  hit(key: string, limit: number, windowMs: number): Promise<RateLimitResult>;
  /** Reads the current count without adding to it. */
  peek(key: string, limit: number): Promise<RateLimitResult>;
  reset(key: string): Promise<void>;
}

// INCR, start the window on the first hit, and return the count with the time left.
const HIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); ttl = tonumber(ARGV[1]) end
return {count, ttl}`;

/** Fixed-window counters in Redis, shared by every API process. Errors propagate so callers can fail closed. */
export function createRedisRateLimiter(redis: Redis, prefix = "entropanel:rl:"): RateLimiter {
  return {
    async hit(key, limit, windowMs) {
      const [count, ttl] = (await redis.eval(HIT_SCRIPT, 1, prefix + key, String(windowMs))) as [number, number];
      return { allowed: count <= limit, count, retryAfterMs: count <= limit ? 0 : ttl };
    },
    async peek(key, limit) {
      const [value, ttl] = await Promise.all([redis.get(prefix + key), redis.pttl(prefix + key)]);
      const count = Number(value ?? 0);
      return { allowed: count < limit, count, retryAfterMs: count < limit ? 0 : Math.max(ttl, 0) };
    },
    async reset(key) {
      await redis.del(prefix + key);
    },
  };
}

/** In-process limiter for tests. */
export function createMemoryRateLimiter(now: () => number = Date.now): RateLimiter {
  const windows = new Map<string, { count: number; resetAt: number }>();
  function current(key: string) {
    const entry = windows.get(key);
    if (entry && entry.resetAt > now()) return entry;
    windows.delete(key);
    return undefined;
  }
  return {
    async hit(key, limit, windowMs) {
      const entry = current(key) ?? { count: 0, resetAt: now() + windowMs };
      entry.count += 1;
      windows.set(key, entry);
      return { allowed: entry.count <= limit, count: entry.count, retryAfterMs: entry.count <= limit ? 0 : entry.resetAt - now() };
    },
    async peek(key, limit) {
      const entry = current(key);
      const count = entry?.count ?? 0;
      return { allowed: count < limit, count, retryAfterMs: entry && count >= limit ? entry.resetAt - now() : 0 };
    },
    async reset(key) {
      windows.delete(key);
    },
  };
}
