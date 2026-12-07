import type { Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { RateLimiter } from "../../../../packages/auth/src/rate-limit.js";
import type { AuthStore } from "../../../../packages/auth/src/store.js";
import {
  LogTargetNotFoundError,
  NoPreviousLogsError,
  type InstanceObserver,
  type InstanceStatusSnapshot,
  type LogTarget,
} from "../../../../packages/kubernetes/src/observer.js";
import type { LogLine } from "../../../../packages/kubernetes/src/logs.js";
import type { InstanceDetail } from "../../../../packages/shared/src/api.js";
import type { AppEnv } from "../app.js";
import { apiError } from "../http.js";
import type { Inventory } from "../services/inventory.js";

/** Bounds for log reads and streams. Defaults suit production; tests shorten them. */
export interface ObserveLimits {
  /** Lines of history sent before following, and the most a snapshot may ask for. */
  readonly maxTailLines: number;
  /** Budget for one snapshot's line text, newest lines kept. */
  readonly snapshotBytes: number;
  /** A stream ends after this long; the dashboard offers to resume. */
  readonly streamMaxMs: number;
  /** A stream ends after sending this much line text. */
  readonly streamMaxBytes: number;
  /** Comment sent when no lines arrive, so proxies keep the connection open. */
  readonly heartbeatMs: number;
  /** How often a stream re-checks that the session is still valid. */
  readonly sessionCheckMs: number;
  /** Lines are batched for this long before sending. */
  readonly flushMs: number;
  /** Open streams per user, per API process. */
  readonly maxStreamsPerUser: number;
  /** Log requests (snapshots and stream starts) per user per minute. */
  readonly requestsPerMinute: number;
  /** Time allowed for each Kubernetes read. */
  readonly clusterTimeoutMs: number;
}

export const DEFAULT_OBSERVE_LIMITS: ObserveLimits = {
  maxTailLines: 1000,
  snapshotBytes: 512 * 1024,
  streamMaxMs: 15 * 60_000,
  streamMaxBytes: 8 * 1024 * 1024,
  heartbeatMs: 15_000,
  sessionCheckMs: 30_000,
  flushMs: 250,
  maxStreamsPerUser: 3,
  requestsPerMinute: 60,
  clusterTimeoutMs: 8000,
};

interface ObserveRouteDeps {
  readonly inventory: Inventory;
  readonly auth: AuthStore;
  readonly rateLimiter: RateLimiter;
  readonly observer?: InstanceObserver | undefined;
  readonly limits?: Partial<ObserveLimits>;
}

const UNCONFIGURED = "This EntroPanel server has no cluster connection configured (ENTRO_KUBECONFIG).";
const UNREACHABLE = "The cluster could not be read. Try again shortly.";

type EndReason = "ended" | "timeout" | "limit" | "session" | "error";

/** True when there may be workload objects to look at. Purged instances have no namespace. */
function hasNamespace(instance: InstanceDetail): boolean {
  return instance.desiredState !== "DELETED" || instance.dataRetained;
}

function parseTarget(c: Context): LogTarget | string {
  const pod = c.req.query("pod");
  const container = c.req.query("container");
  const previous = c.req.query("previous");
  if (pod !== undefined && (pod.length < 1 || pod.length > 253)) return "pod is invalid.";
  if (container !== undefined && (container.length < 1 || container.length > 63)) return "container is invalid.";
  if (previous !== undefined && previous !== "true" && previous !== "false") return "previous must be true or false.";
  return { ...(pod ? { pod } : {}), ...(container ? { container } : {}), previous: previous === "true" };
}

function parseTail(raw: string | undefined, fallback: number, max: number): number | undefined {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 && value <= max ? value : undefined;
}

export function registerObserveRoutes(app: Hono<AppEnv>, deps: ObserveRouteDeps) {
  const limits: ObserveLimits = { ...DEFAULT_OBSERVE_LIMITS, ...deps.limits };
  const { inventory, auth, observer } = deps;
  /** Open stream count per user (this process only; each API process enforces its own share). */
  const openStreams = new Map<string, number>();

  async function instanceFor(c: Context<AppEnv>) {
    return inventory.getInstance(c.get("session")!.organizationId, c.req.param("id")!);
  }

  async function readStatus(instance: InstanceDetail): Promise<{ cluster: "reachable" | "unavailable" | "unconfigured"; snapshot: InstanceStatusSnapshot }> {
    const empty: InstanceStatusSnapshot = { pods: [], events: [], metrics: { status: "unavailable", reason: UNCONFIGURED } };
    if (!observer) return { cluster: "unconfigured", snapshot: empty };
    if (!hasNamespace(instance)) {
      return { cluster: "reachable", snapshot: { ...empty, metrics: { status: "unavailable", reason: "The instance has been deleted." } } };
    }
    try {
      return { cluster: "reachable", snapshot: await observer.status(instance.id, AbortSignal.timeout(limits.clusterTimeoutMs)) };
    } catch {
      return { cluster: "unavailable", snapshot: { ...empty, metrics: { status: "unavailable", reason: UNREACHABLE } } };
    }
  }

  /** Shared checks for log reads: instance, cluster, query and the per-user rate limit. */
  async function prepareLogs(c: Context<AppEnv>) {
    const instance = await instanceFor(c);
    if (!instance) return { response: apiError(c, 404, "INSTANCE_NOT_FOUND", "Instance not found.") };
    const target = parseTarget(c);
    if (typeof target === "string") return { response: apiError(c, 400, "INVALID_REQUEST", target) };
    const tailLines = parseTail(c.req.query("tailLines"), 200, limits.maxTailLines);
    if (tailLines === undefined) return { response: apiError(c, 400, "INVALID_REQUEST", `tailLines must be between 0 and ${limits.maxTailLines}.`) };
    if (!observer) return { response: apiError(c, 503, "CLUSTER_UNCONFIGURED", UNCONFIGURED) };
    if (!hasNamespace(instance)) return { response: apiError(c, 409, "INVALID_STATE", "The instance has been deleted, so it has no logs.") };
    const session = c.get("session")!;
    const limit = await deps.rateLimiter.hit(`logs:user:${session.userId}`, limits.requestsPerMinute, 60_000);
    if (!limit.allowed) {
      return {
        response: apiError(c, 429, "RATE_LIMITED", "Too many log requests. Wait a moment and try again.", {
          retryAfterSeconds: Math.max(1, Math.ceil(limit.retryAfterMs / 1000)),
        }),
      };
    }
    return { instance, target, tailLines, observer, session };
  }

  function logError(c: Context, error: unknown) {
    if (error instanceof LogTargetNotFoundError) return apiError(c, 404, "LOG_TARGET_NOT_FOUND", error.message);
    if (error instanceof NoPreviousLogsError) return apiError(c, 409, "NO_PREVIOUS_LOGS", error.message);
    return apiError(c, 503, "CLUSTER_UNAVAILABLE", UNREACHABLE);
  }

  app.get("/api/v1/instances/:id/status", async (c) => {
    const instance = await instanceFor(c);
    if (!instance) return apiError(c, 404, "INSTANCE_NOT_FOUND", "Instance not found.");
    const { cluster, snapshot } = await readStatus(instance);
    return c.json({ data: { cluster, checkedAt: new Date().toISOString(), ...snapshot } });
  });

  app.get("/api/v1/instances/:id/metrics", async (c) => {
    const instance = await instanceFor(c);
    if (!instance) return apiError(c, 404, "INSTANCE_NOT_FOUND", "Instance not found.");
    const { cluster, snapshot } = await readStatus(instance);
    return c.json({ data: { cluster, checkedAt: new Date().toISOString(), ...snapshot.metrics } });
  });

  app.get("/api/v1/instances/:id/logs", async (c) => {
    const prepared = await prepareLogs(c);
    if ("response" in prepared) return prepared.response;
    const { instance, target, tailLines, session } = prepared;
    try {
      const snapshot = await prepared.observer.readLogs(
        instance.id,
        target,
        { tailLines, limitBytes: limits.snapshotBytes },
        AbortSignal.timeout(limits.clusterTimeoutMs * 2),
      );
      await auth.audit({
        organizationId: session.organizationId,
        actor: `user:${session.userId}`,
        action: "instance.logs.read",
        outcome: "SUCCESS",
        targetType: "instance",
        targetId: instance.id,
        ipAddress: c.get("clientIp"),
        metadata: { ...snapshot.target, tailLines },
      });
      return c.json({ data: snapshot });
    } catch (error) {
      return logError(c, error);
    }
  });

  app.get("/api/v1/instances/:id/logs/stream", async (c) => {
    const prepared = await prepareLogs(c);
    if ("response" in prepared) return prepared.response;
    const { instance, target, session } = prepared;
    const tailLines = c.req.query("tailLines") === undefined ? 100 : prepared.tailLines;
    const sessionToken = c.get("sessionToken")!;

    const open = openStreams.get(session.userId) ?? 0;
    if (open >= limits.maxStreamsPerUser) {
      return apiError(c, 429, "TOO_MANY_STREAMS", `You already have ${open} log streams open. Close one and try again.`);
    }
    // Count the stream before any await, so parallel requests can't exceed the limit.
    openStreams.set(session.userId, open + 1);
    const release = () => {
      const remaining = (openStreams.get(session.userId) ?? 1) - 1;
      if (remaining > 0) openStreams.set(session.userId, remaining);
      else openStreams.delete(session.userId);
    };

    const abort = new AbortController();
    let follow;
    try {
      follow = await prepared.observer.followLogs(instance.id, target, { tailLines }, abort.signal);
    } catch (error) {
      abort.abort();
      release();
      return logError(c, error);
    }

    try {
      await auth.audit({
        organizationId: session.organizationId,
        actor: `user:${session.userId}`,
        action: "instance.logs.stream",
        outcome: "SUCCESS",
        targetType: "instance",
        targetId: instance.id,
        ipAddress: c.get("clientIp"),
        metadata: { ...follow.target, tailLines },
      });
    } catch (error) {
      abort.abort();
      release();
      throw error;
    }

    // Responses through proxies (nginx) must not be buffered.
    c.header("X-Accel-Buffering", "no");
    const response = streamSSE(c, async (stream) => {
      let reason: EndReason = "ended";
      let sent = 0;
      let batch: LogLine[] = [];
      let lastWrite = Date.now();
      const finish = (why: EndReason) => {
        if (!abort.signal.aborted) {
          reason = why;
          abort.abort();
        }
      };
      stream.onAbort(() => finish("ended"));

      const flush = async () => {
        if (!batch.length || stream.aborted) return;
        const lines = batch;
        batch = [];
        await stream.writeSSE({ event: "lines", data: JSON.stringify(lines) });
        lastWrite = Date.now();
      };

      const timers = [
        setInterval(() => void flush().catch(() => finish("ended")), limits.flushMs),
        setInterval(() => {
          if (Date.now() - lastWrite >= limits.heartbeatMs) {
            lastWrite = Date.now();
            void stream.write(": keep-alive\n\n").catch(() => finish("ended"));
          }
        }, Math.min(limits.heartbeatMs, 5000)),
        setInterval(() => {
          // A signed-out or expired session stops its streams.
          void auth.resolveSession(sessionToken).then(
            (current) => { if (!current) finish("session"); },
            () => undefined,
          );
        }, limits.sessionCheckMs),
      ];
      const deadline = setTimeout(() => finish("timeout"), limits.streamMaxMs);

      try {
        await stream.writeSSE({ event: "ready", data: JSON.stringify({ target: follow.target, maxSeconds: Math.round(limits.streamMaxMs / 1000) }) });
        for await (const line of follow.lines) {
          if (abort.signal.aborted) break;
          batch.push(line);
          sent += line.text.length + 40;
          if (sent >= limits.streamMaxBytes) {
            finish("limit");
            break;
          }
          if (batch.length >= 500) await flush();
        }
      } catch {
        if (!abort.signal.aborted) reason = "error";
      } finally {
        for (const timer of timers) clearInterval(timer);
        clearTimeout(deadline);
        abort.abort();
        release();
      }

      if (!stream.aborted) {
        await flush().catch(() => undefined);
        const messages: Record<EndReason, string> = {
          ended: "The container stopped writing logs (it may have restarted or stopped).",
          timeout: `The stream reached its ${Math.round(limits.streamMaxMs / 60_000)}-minute limit.`,
          limit: "The stream reached its size limit.",
          session: "Your session ended.",
          error: "The log stream was interrupted.",
        };
        await stream.writeSSE({ event: "end", data: JSON.stringify({ reason, message: messages[reason] }) }).catch(() => undefined);
      }
    });
    // Log lines are sensitive: never cache them (streamSSE sets no-cache).
    response.headers.set("Cache-Control", "no-store");
    return response;
  });
}
