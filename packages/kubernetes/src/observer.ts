import http from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";
import {
  ApiException,
  CoreV1Api,
  createConfiguration,
  CustomObjectsApi,
  KubeConfig,
  type CoreV1Event,
  type V1ContainerStatus,
  type V1Pod,
} from "@kubernetes/client-node";
import { cpuMillicores, LineSplitter, memoryBytes, parseLogLine, redact, sanitize, type LogLine } from "./logs.js";
import { COMPONENT_LABEL, GATEWAY_APP_LABEL, GATEWAY_APP_VALUE, instanceNamespace, isManagedBy } from "./templates/labels.js";

/**
 * Read-only view of one instance for the API: pods, events, metrics and container logs. Uses the
 * API's own identity, which is bound to the observer role in instance namespaces only, so it can't
 * read Secrets or anything outside an instance.
 */

export type ContainerState = "running" | "waiting" | "terminated" | "unknown";

export interface ContainerSummary {
  readonly name: string;
  /** True for init containers (setup steps that run before the main container). */
  readonly init: boolean;
  readonly ready: boolean;
  readonly restarts: number;
  readonly state: ContainerState;
  readonly reason?: string;
  readonly message?: string;
  readonly exitCode?: number;
  readonly startedAt?: string;
  readonly lastTermination?: { readonly reason?: string; readonly exitCode?: number; readonly finishedAt?: string };
}

export interface PodSummary {
  readonly name: string;
  /** Gateway, init, config, health-check… from the component label. */
  readonly component?: string;
  readonly phase: string;
  readonly ready: boolean;
  readonly restarts: number;
  readonly createdAt?: string;
  readonly terminating: boolean;
  readonly containers: readonly ContainerSummary[];
  readonly usage?: { readonly cpuMillicores: number; readonly memoryBytes: number };
}

export interface WorkloadEvent {
  readonly type: string;
  readonly reason: string;
  readonly message: string;
  /** Kind/name of the object the event is about, e.g. Pod/openclaw-gateway-abc12. */
  readonly object: string;
  readonly count: number;
  readonly lastSeen?: string;
}

export type MetricsSnapshot =
  | { readonly status: "available"; readonly cpuMillicores: number; readonly memoryBytes: number; readonly sampledAt?: string; readonly windowSeconds?: number }
  | { readonly status: "unavailable"; readonly reason: string };

export interface InstanceStatusSnapshot {
  readonly pods: readonly PodSummary[];
  readonly events: readonly WorkloadEvent[];
  readonly metrics: MetricsSnapshot;
}

export interface LogTarget {
  /** Defaults to the newest Gateway pod. */
  readonly pod?: string;
  /** Defaults to the pod's first main container. */
  readonly container?: string;
  /** Logs of the previous (crashed) run of the container. */
  readonly previous?: boolean;
}

export interface ResolvedLogTarget {
  readonly pod: string;
  readonly container: string;
  readonly previous: boolean;
}

export interface LogSnapshot {
  readonly target: ResolvedLogTarget;
  readonly lines: readonly LogLine[];
  /** True when the size limit dropped the oldest lines of the snapshot. */
  readonly truncated: boolean;
}

export interface LogFollow {
  readonly target: ResolvedLogTarget;
  /** Parsed, sanitized and redacted lines until the container stops logging or `signal` aborts. */
  readonly lines: AsyncIterable<LogLine>;
}

export interface InstanceObserver {
  status(instanceId: string, signal: AbortSignal): Promise<InstanceStatusSnapshot>;
  readLogs(instanceId: string, target: LogTarget, options: { tailLines: number; limitBytes: number }, signal: AbortSignal): Promise<LogSnapshot>;
  followLogs(instanceId: string, target: LogTarget, options: { tailLines: number }, signal: AbortSignal): Promise<LogFollow>;
}

/** The pod or container asked for doesn't exist in this instance, or there is no Gateway pod yet. */
export class LogTargetNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LogTargetNotFoundError";
  }
}

/** The previous run's logs were requested but the container has not restarted. */
export class NoPreviousLogsError extends Error {
  constructor() {
    super("This container has not restarted, so there are no logs from a previous run.");
    this.name = "NoPreviousLogsError";
  }
}

const MAX_EVENTS = 50;
const MAX_MESSAGE_CHARS = 1000;
const POD_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
const CONTAINER_NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

/** Per-request options that only add an abort signal (a full Configuration would replace server and auth). */
function withSignal(signal: AbortSignal) {
  const { middleware } = createConfiguration({
    promiseMiddleware: [
      {
        async pre(request) {
          request.setSignal(signal);
          return request;
        },
        async post(response) {
          return response;
        },
      },
    ],
  });
  return { middleware };
}

function iso(value: Date | string | undefined): string | undefined {
  if (!value) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function cleanMessage(message: string | undefined): string | undefined {
  if (!message) return undefined;
  const text = redact(sanitize(message.replace(/\s+/g, " ").trim()));
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text;
}

function summarizeContainer(name: string, init: boolean, status: V1ContainerStatus | undefined): ContainerSummary {
  const state = status?.state;
  const last = status?.lastState?.terminated;
  const base = { name, init, ready: Boolean(status?.ready), restarts: status?.restartCount ?? 0 };
  const lastTermination = last ? { lastTermination: { reason: last.reason, exitCode: last.exitCode, finishedAt: iso(last.finishedAt) } } : {};
  if (state?.running) return { ...base, state: "running", startedAt: iso(state.running.startedAt), ...lastTermination };
  if (state?.waiting) {
    return { ...base, state: "waiting", reason: state.waiting.reason, message: cleanMessage(state.waiting.message), ...lastTermination };
  }
  if (state?.terminated) {
    return {
      ...base,
      state: "terminated",
      reason: state.terminated.reason,
      message: cleanMessage(state.terminated.message),
      exitCode: state.terminated.exitCode,
      startedAt: iso(state.terminated.startedAt),
      ...lastTermination,
    };
  }
  return { ...base, state: "unknown" };
}

export function summarizePod(pod: V1Pod): PodSummary {
  const statuses = new Map<string, V1ContainerStatus>();
  for (const status of [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])]) {
    statuses.set(status.name, status);
  }
  const containers = [
    ...(pod.spec?.initContainers ?? []).map((c) => summarizeContainer(c.name, true, statuses.get(c.name))),
    ...(pod.spec?.containers ?? []).map((c) => summarizeContainer(c.name, false, statuses.get(c.name))),
  ];
  return {
    name: pod.metadata?.name ?? "",
    component: pod.metadata?.labels?.[COMPONENT_LABEL],
    phase: pod.status?.phase ?? "Unknown",
    ready: pod.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True") ?? false,
    restarts: containers.reduce((sum, c) => sum + c.restarts, 0),
    createdAt: iso(pod.metadata?.creationTimestamp),
    terminating: Boolean(pod.metadata?.deletionTimestamp),
    containers,
  };
}

export function summarizeEvent(event: CoreV1Event): WorkloadEvent {
  const object = event.involvedObject;
  return {
    type: event.type ?? "Normal",
    reason: event.reason ?? "",
    message: cleanMessage(event.message) ?? "",
    object: `${object.kind ?? "Object"}/${object.name ?? ""}`,
    count: event.count ?? event.series?.count ?? 1,
    lastSeen: iso(event.lastTimestamp ?? event.series?.lastObservedTime ?? event.eventTime ?? event.metadata?.creationTimestamp),
  };
}

interface PodMetrics {
  metadata?: { name?: string };
  timestamp?: string;
  window?: string;
  containers?: { name?: string; usage?: { cpu?: string; memory?: string } }[];
}

function newestFirst<T extends { createdAt?: string; lastSeen?: string }>(a: T, b: T) {
  return (b.createdAt ?? b.lastSeen ?? "").localeCompare(a.createdAt ?? a.lastSeen ?? "");
}

export function loadInstanceObserver(configPath: string): InstanceObserver {
  const config = new KubeConfig();
  config.loadFromFile(configPath);
  return createInstanceObserver(config);
}

export function createInstanceObserver(config: KubeConfig): InstanceObserver {
  config.setExecCredentialPluginPolicy({ credentialPluginPolicy: "DenyAll" });
  const core = config.makeApiClient(CoreV1Api);
  const custom = config.makeApiClient(CustomObjectsApi);

  async function metrics(namespace: string, signal: AbortSignal): Promise<{ snapshot: MetricsSnapshot; byPod: Map<string, { cpuMillicores: number; memoryBytes: number }> }> {
    const byPod = new Map<string, { cpuMillicores: number; memoryBytes: number }>();
    try {
      const list = (await custom.listNamespacedCustomObject(
        { group: "metrics.k8s.io", version: "v1beta1", namespace, plural: "pods" },
        withSignal(signal),
      )) as { items?: PodMetrics[] };
      let cpu = 0;
      let memory = 0;
      let sampledAt: string | undefined;
      let windowSeconds: number | undefined;
      for (const item of list.items ?? []) {
        let podCpu = 0;
        let podMemory = 0;
        for (const container of item.containers ?? []) {
          podCpu += cpuMillicores(container.usage?.cpu) ?? 0;
          podMemory += memoryBytes(container.usage?.memory) ?? 0;
        }
        if (item.metadata?.name) byPod.set(item.metadata.name, { cpuMillicores: Math.round(podCpu), memoryBytes: podMemory });
        cpu += podCpu;
        memory += podMemory;
        sampledAt = item.timestamp ?? sampledAt;
        const seconds = /^(\d+(?:\.\d+)?)s$/.exec(item.window ?? "");
        if (seconds) windowSeconds = Number(seconds[1]);
      }
      if (!list.items?.length) return { snapshot: { status: "unavailable", reason: "No samples yet: no pod is running, or the metrics server hasn't collected one." }, byPod };
      return { snapshot: { status: "available", cpuMillicores: Math.round(cpu), memoryBytes: memory, sampledAt: iso(sampledAt), windowSeconds }, byPod };
    } catch (error) {
      if (signal.aborted) throw error;
      const reason =
        error instanceof ApiException && (error.code === 404 || error.code === 503)
          ? "The cluster has no metrics server (metrics.k8s.io is not available)."
          : "Metrics could not be read.";
      return { snapshot: { status: "unavailable", reason }, byPod };
    }
  }

  async function resolveTarget(instanceId: string, target: LogTarget, signal: AbortSignal): Promise<ResolvedLogTarget> {
    const namespace = instanceNamespace(instanceId);
    let pod: V1Pod | undefined;
    if (target.pod) {
      if (!POD_NAME.test(target.pod)) throw new LogTargetNotFoundError("That pod doesn't exist in this instance.");
      try {
        pod = await core.readNamespacedPod({ name: target.pod, namespace }, withSignal(signal));
      } catch (error) {
        if (error instanceof ApiException && error.code === 404) throw new LogTargetNotFoundError("That pod no longer exists.");
        throw error;
      }
    } else {
      const pods = await core.listNamespacedPod({ namespace, labelSelector: `${GATEWAY_APP_LABEL}=${GATEWAY_APP_VALUE}` }, withSignal(signal));
      pod = pods.items
        .filter((p) => !p.metadata?.deletionTimestamp)
        .sort((a, b) => iso(b.metadata?.creationTimestamp)!.localeCompare(iso(a.metadata?.creationTimestamp)!))[0];
      if (!pod) throw new LogTargetNotFoundError("No Gateway pod is running. Start the instance to see its logs.");
    }
    // Only pods EntroPanel created for this instance (the namespace is the instance's, but be strict).
    if (!isManagedBy(pod.metadata?.labels, instanceId)) throw new LogTargetNotFoundError("That pod doesn't exist in this instance.");

    const summary = summarizePod(pod);
    const containerName = target.container ?? summary.containers.find((c) => !c.init)?.name;
    const container = summary.containers.find((c) => c.name === containerName);
    if (!containerName || !CONTAINER_NAME.test(containerName) || !container) {
      throw new LogTargetNotFoundError("That container doesn't exist in this pod.");
    }
    if (target.previous && container.restarts === 0 && !container.lastTermination) throw new NoPreviousLogsError();
    return { pod: summary.name, container: container.name, previous: Boolean(target.previous) };
  }

  /** Opens the raw log stream; the request is aborted when `signal` fires. */
  /**
   * Opens the raw log stream; the request is aborted when `signal` fires. Made with node:https
   * rather than the client's Log helper, whose internal stream emits an unhandled error on abort.
   */
  async function open(instanceId: string, target: ResolvedLogTarget, options: { tailLines: number; follow: boolean }, signal: AbortSignal): Promise<Readable> {
    const cluster = config.getCurrentCluster();
    if (!cluster) throw new Error("The kubeconfig has no current cluster.");
    const url = new URL(
      `${cluster.server.replace(/\/$/, "")}/api/v1/namespaces/${instanceNamespace(instanceId)}/pods/${encodeURIComponent(target.pod)}/log`,
    );
    url.searchParams.set("container", target.container);
    url.searchParams.set("follow", String(options.follow));
    url.searchParams.set("tailLines", String(options.tailLines));
    url.searchParams.set("previous", String(target.previous));
    url.searchParams.set("timestamps", "true");
    const requestOptions: https.RequestOptions = { method: "GET", headers: {} };
    await config.applyToHTTPSOptions(requestOptions);
    signal.throwIfAborted();
    const transport = url.protocol === "https:" ? https : http;
    return new Promise<Readable>((resolve, reject) => {
      const request = transport.request(url, { ...requestOptions, signal }, (response) => {
        // Errors after an abort or a dropped connection end the line iterator; never leave them unhandled.
        response.on("error", () => undefined);
        if (response.statusCode !== 200) {
          response.resume();
          reject(new ApiException(response.statusCode ?? 500, "Log request failed", undefined, {}));
          return;
        }
        resolve(response);
      });
      request.on("error", reject);
      request.end();
    });
  }

  async function* lines(sink: Readable, onBytes?: (n: number) => void): AsyncGenerator<LogLine> {
    const splitter = new LineSplitter();
    try {
      for await (const chunk of sink) {
        onBytes?.((chunk as Buffer).length);
        for (const raw of splitter.push(chunk as Buffer)) yield parseLogLine(raw);
      }
    } catch {
      // The stream was aborted or the connection dropped: end quietly with what was read.
    }
    for (const raw of splitter.end()) yield parseLogLine(raw);
  }

  return {
    async status(instanceId, signal) {
      const namespace = instanceNamespace(instanceId);
      const [pods, events, usage] = await Promise.all([
        core.listNamespacedPod({ namespace }, withSignal(signal)),
        core.listNamespacedEvent({ namespace }, withSignal(signal)),
        metrics(namespace, signal),
      ]);
      return {
        pods: pods.items
          .filter((pod) => isManagedBy(pod.metadata?.labels, instanceId))
          .map((pod) => {
            const summary = summarizePod(pod);
            const podUsage = usage.byPod.get(summary.name);
            return podUsage ? { ...summary, usage: podUsage } : summary;
          })
          .sort(newestFirst),
        events: events.items.map(summarizeEvent).sort(newestFirst).slice(0, MAX_EVENTS),
        metrics: usage.snapshot,
      };
    },

    async readLogs(instanceId, target, options, signal) {
      const resolved = await resolveTarget(instanceId, target, signal);
      // Kubernetes' own limitBytes keeps the oldest bytes of the tail; keep the newest instead.
      const reader = new AbortController();
      const stop = AbortSignal.any([signal, reader.signal]);
      const sink = await open(instanceId, resolved, { tailLines: options.tailLines, follow: false }, stop);
      const kept: LogLine[] = [];
      let keptBytes = 0;
      let rawBytes = 0;
      let truncated = false;
      for await (const line of lines(sink, (n) => { rawBytes += n; })) {
        kept.push(line);
        keptBytes += line.text.length + 40;
        while (keptBytes > options.limitBytes && kept.length > 1) {
          keptBytes -= kept.shift()!.text.length + 40;
          truncated = true;
        }
        // Never read more than a fixed multiple of the budget, whatever the container wrote.
        if (rawBytes > Math.max(options.limitBytes * 8, 32 * 1024 * 1024)) {
          truncated = true;
          reader.abort();
          break;
        }
      }
      if (signal.aborted) throw signal.reason;
      return { target: resolved, lines: kept, truncated };
    },

    async followLogs(instanceId, target, options, signal) {
      const resolved = await resolveTarget(instanceId, target, signal);
      const sink = await open(instanceId, resolved, { tailLines: options.tailLines, follow: true }, signal);
      return { target: resolved, lines: lines(sink) };
    },
  };
}
