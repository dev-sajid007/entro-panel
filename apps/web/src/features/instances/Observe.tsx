import { useQuery } from "@tanstack/react-query";
import { Pause, Play, RefreshCw, Square, Trash2 } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  instanceStatus,
  logLine,
  logSnapshot,
  logTarget,
  type InstanceDetail,
  type InstanceStatus,
  type LogLine,
} from "../../../../../packages/shared/src/api.js";
import { EmptyState, FormAlert, LoadError, Panel } from "../../components/ui.js";
import { api, errorMessage, streamEvents } from "../../lib/api.js";
import { cpu, formatDateTime, formatRelative, formatTime, sentenceCase } from "../../lib/format.js";

/** Lines kept in the browser; older ones are dropped as new ones arrive. */
export const LOG_BUFFER_LINES = 2000;

function hasWorkload(instance: InstanceDetail) {
  return instance.desiredState !== "DELETED" || instance.dataRetained;
}

export function useInstanceStatus(instance: InstanceDetail) {
  return useQuery({
    queryKey: ["instance-status", instance.id],
    queryFn: ({ signal }) => api(`/instances/${instance.id}/status`, instanceStatus, { signal }),
    enabled: hasWorkload(instance),
    refetchInterval: 10_000,
  });
}

function bytes(value: number) {
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GiB`;
  return `${Math.round(value / 1024 ** 2)} MiB`;
}

type Pod = InstanceStatus["pods"][number];

function podState(pod: Pod): string {
  if (pod.terminating) return "Terminating";
  const problem = pod.containers.find((c) => c.state === "waiting" && c.reason && c.reason !== "PodInitializing");
  if (problem) return problem.reason!;
  const failed = pod.containers.find((c) => c.state === "terminated" && c.exitCode !== 0 && !c.init);
  if (failed) return failed.reason ?? `Exited ${failed.exitCode}`;
  return pod.phase;
}

function podTone(pod: Pod): "ok" | "busy" | "bad" | "idle" {
  const state = podState(pod);
  if (pod.ready || state === "Succeeded") return "ok";
  if (/BackOff|Err|Error|Failed|OOMKilled|Invalid/.test(state)) return "bad";
  if (state === "Terminating" || state === "Pending" || state === "Running") return "busy";
  return "idle";
}

/** Ready state, restarts, CPU and memory, pods and recent events. Metrics show "Unavailable" rather than zero. */
export function StatusPanel({ instance }: { instance: InstanceDetail }) {
  const status = useInstanceStatus(instance);
  const [allEvents, setAllEvents] = useState(false);
  if (!hasWorkload(instance)) return null;
  if (status.isError) {
    return (
      <Panel title="Live status">
        <LoadError message={errorMessage(status.error)} onRetry={() => void status.refetch()} />
      </Panel>
    );
  }
  const data = status.data;
  if (!data) {
    return (
      <Panel title="Live status">
        <p className="muted" role="status">Reading the cluster…</p>
      </Panel>
    );
  }

  const gateways = data.pods.filter((p) => p.component === "gateway" && !p.terminating);
  const ready = gateways.filter((p) => p.ready).length;
  const restarts = gateways.reduce((sum, p) => sum + p.restarts, 0);
  const metrics = data.metrics;
  const events = allEvents ? data.events : data.events.slice(0, 8);
  const unavailable = data.cluster !== "reachable";

  return (
    <Panel
      title="Live status"
      action={<span className="muted">Checked <time dateTime={data.checkedAt}>{formatTime(data.checkedAt)}</time></span>}
    >
      <div className="observe">
        {unavailable && (
          <p className="progress" role="status">
            {data.cluster === "unconfigured"
              ? "Live status is unavailable: this server has no cluster connection configured."
              : "Live status is unavailable: the cluster could not be read. This panel retries automatically."}
          </p>
        )}
        <dl className="tiles" aria-label="Gateway health">
          <div className={`tile tile-${unavailable ? "idle" : gateways.length === 0 ? "idle" : ready === gateways.length ? "ok" : "busy"}`}>
            <dt>Gateway ready</dt>
            <dd>{unavailable ? "Unavailable" : gateways.length === 0 ? "No pod" : `${ready} of ${gateways.length}`}</dd>
          </div>
          <div className={`tile tile-${unavailable ? "idle" : restarts > 0 ? "busy" : "ok"}`}>
            <dt>Restarts</dt>
            <dd>{unavailable ? "Unavailable" : restarts}</dd>
          </div>
          <div className="tile tile-idle" title={metrics.status === "unavailable" ? metrics.reason : undefined}>
            <dt>CPU</dt>
            <dd>{metrics.status === "available" ? `${metrics.cpuMillicores}m` : "Unavailable"}</dd>
          </div>
          <div className="tile tile-idle" title={metrics.status === "unavailable" ? metrics.reason : undefined}>
            <dt>Memory</dt>
            <dd>{metrics.status === "available" ? bytes(metrics.memoryBytes) : "Unavailable"}</dd>
          </div>
        </dl>
        <p className="muted">
          {metrics.status === "available"
            ? `Usage of ${cpu(instance.resources.cpuLimitM)} and ${bytes(instance.resources.ramLimitMib * 1024 ** 2)} limits${metrics.sampledAt ? `, sampled ${formatRelative(metrics.sampledAt)}` : ""}.`
            : `CPU and memory: ${metrics.reason}`}
        </p>

        {!unavailable && (
          <>
            <h3 className="subheading">Pods</h3>
            {data.pods.length ? (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">Pod</th>
                      <th scope="col">Role</th>
                      <th scope="col">State</th>
                      <th scope="col">Ready</th>
                      <th scope="col">Restarts</th>
                      <th scope="col">Age</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.pods.map((pod) => (
                      <tr key={pod.name}>
                        <th scope="row"><code>{pod.name}</code></th>
                        <td>{pod.component ? sentenceCase(pod.component) : "–"}</td>
                        <td><span className={`badge badge-${podTone(pod)}`}>{podState(pod)}</span></td>
                        <td>{pod.ready ? "Yes" : "No"}</td>
                        <td>{pod.restarts}</td>
                        <td>{pod.createdAt ? <time dateTime={pod.createdAt} title={formatDateTime(pod.createdAt)}>{formatRelative(pod.createdAt)}</time> : "–"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <EmptyState>No pods. {instance.desiredState === "STOPPED" ? "The instance is stopped." : ""}</EmptyState>
            )}

            <h3 className="subheading">Recent events</h3>
            {data.events.length ? (
              <>
                <ul className="event-list">
                  {events.map((event, index) => (
                    <li key={`${event.object}-${event.reason}-${event.lastSeen ?? index}`} className={event.type === "Warning" ? "event-warning" : undefined}>
                      <div className="operation-meta">
                        <span className={`badge badge-${event.type === "Warning" ? "bad" : "idle"}`}>{event.type}</span>{" "}
                        {event.reason} · <code>{event.object}</code>
                        {event.count > 1 ? ` · ${event.count} times` : ""}
                        {event.lastSeen ? <> · <time dateTime={event.lastSeen}>{formatRelative(event.lastSeen)}</time></> : null}
                      </div>
                      <p>{event.message}</p>
                    </li>
                  ))}
                </ul>
                {data.events.length > 8 && (
                  <button type="button" className="button button-ghost" onClick={() => setAllEvents(!allEvents)}>
                    {allEvents ? "Show fewer events" : `Show all ${data.events.length} events`}
                  </button>
                )}
              </>
            ) : (
              <EmptyState>No recent events. Kubernetes keeps events for about an hour.</EmptyState>
            )}
          </>
        )}
      </div>
    </Panel>
  );
}

const endEvent = z.object({ reason: z.string(), message: z.string() });
const readyEvent = z.object({ target: logTarget, maxSeconds: z.number() });

type Mode = "idle" | "loading" | "following";

/**
 * Container logs: a snapshot of recent lines, or a live follow stream. The browser keeps at most
 * LOG_BUFFER_LINES lines in memory and nothing in storage.
 */
export function LogsPanel({ instance }: { instance: InstanceDetail }) {
  const status = useInstanceStatus(instance);
  const id = useId();
  const pods = (status.data?.pods ?? []).filter((p) => !p.terminating);
  const defaultPod = pods.find((p) => p.component === "gateway")?.name ?? pods[0]?.name ?? "";
  const [podChoice, setPodChoice] = useState("");
  const pod = pods.some((p) => p.name === podChoice) ? podChoice : defaultPod;
  const containers = pods.find((p) => p.name === pod)?.containers ?? [];
  const [containerChoice, setContainerChoice] = useState("");
  const container = containers.some((c) => c.name === containerChoice) ? containerChoice : (containers.find((c) => !c.init)?.name ?? "");
  const [previous, setPrevious] = useState(false);
  const [tail, setTail] = useState(200);
  const [timestamps, setTimestamps] = useState(true);
  const [lines, setLines] = useState<LogLine[]>([]);
  const [dropped, setDropped] = useState(false);
  const [mode, setMode] = useState<Mode>("idle");
  const [paused, setPaused] = useState(false);
  const [held, setHeld] = useState(0);
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();
  const abortRef = useRef<AbortController | undefined>(undefined);
  const heldRef = useRef<LogLine[]>([]);
  const pausedRef = useRef(false);
  const viewRef = useRef<HTMLPreElement>(null);
  const stickRef = useRef(true);
  const loadedFor = useRef("");

  const append = useCallback((incoming: LogLine[]) => {
    setLines((current) => {
      const next = current.concat(incoming);
      if (next.length <= LOG_BUFFER_LINES) return next;
      setDropped(true);
      return next.slice(next.length - LOG_BUFFER_LINES);
    });
  }, []);

  const stop = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = undefined;
  }, []);

  useEffect(() => stop, [stop]);

  const query = useCallback(
    (extra: Record<string, string> = {}) => {
      const params = new URLSearchParams({ tailLines: String(tail), ...extra });
      if (pod) params.set("pod", pod);
      if (container) params.set("container", container);
      if (previous) params.set("previous", "true");
      return params.toString();
    },
    [tail, pod, container, previous],
  );

  const load = useCallback(async () => {
    stop();
    const controller = new AbortController();
    abortRef.current = controller;
    setMode("loading");
    setError(undefined);
    setNotice(undefined);
    try {
      const snapshot = await api(`/instances/${instance.id}/logs?${query()}`, logSnapshot, { signal: controller.signal });
      setLines(snapshot.lines.slice(-LOG_BUFFER_LINES));
      setDropped(snapshot.truncated || snapshot.lines.length > LOG_BUFFER_LINES);
      stickRef.current = true;
      if (!snapshot.lines.length) setNotice("No log lines yet.");
    } catch (err) {
      if (!controller.signal.aborted) setError(errorMessage(err));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = undefined;
        setMode("idle");
      }
    }
  }, [instance.id, query, stop]);

  const follow = useCallback(async () => {
    stop();
    const controller = new AbortController();
    abortRef.current = controller;
    setMode("following");
    setError(undefined);
    setNotice(undefined);
    setLines([]);
    setDropped(false);
    heldRef.current = [];
    pausedRef.current = false;
    setPaused(false);
    stickRef.current = true;
    try {
      await streamEvents(`/instances/${instance.id}/logs/stream?${query()}`, controller.signal, (event) => {
        if (event.event === "lines") {
          const batch = z.array(logLine).parse(JSON.parse(event.data));
          if (pausedRef.current) {
            heldRef.current = heldRef.current.concat(batch).slice(-LOG_BUFFER_LINES);
            setHeld(heldRef.current.length);
          } else {
            append(batch);
          }
        } else if (event.event === "ready") {
          const ready = readyEvent.parse(JSON.parse(event.data));
          setNotice(`Following ${ready.target.container} in ${ready.target.pod}. Streams stop after ${Math.round(ready.maxSeconds / 60)} minutes.`);
        } else if (event.event === "end") {
          setNotice(`${endEvent.parse(JSON.parse(event.data)).message} Select Follow to continue.`);
        }
      });
    } catch (err) {
      if (!controller.signal.aborted) setError(errorMessage(err));
    } finally {
      if (heldRef.current.length) append(heldRef.current);
      heldRef.current = [];
      setHeld(0);
      if (abortRef.current === controller) abortRef.current = undefined;
      setMode((current) => (current === "following" ? "idle" : current));
      pausedRef.current = false;
      setPaused(false);
    }
  }, [append, instance.id, query, stop]);

  // Load a snapshot once, as soon as there is a pod to read.
  useEffect(() => {
    const key = `${pod}/${container}`;
    if (pod && container && loadedFor.current === "") {
      loadedFor.current = key;
      void load();
    }
  }, [pod, container, load]);

  // Keep the view scrolled to the newest line unless the reader scrolled up.
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (view && stickRef.current) view.scrollTop = view.scrollHeight;
  }, [lines]);

  function togglePause() {
    if (pausedRef.current) {
      pausedRef.current = false;
      setPaused(false);
      append(heldRef.current);
      heldRef.current = [];
      setHeld(0);
    } else {
      pausedRef.current = true;
      setPaused(true);
    }
  }

  if (!hasWorkload(instance)) return null;
  const busy = mode !== "idle";
  const following = mode === "following";
  const canRead = Boolean(pod && container) && status.data?.cluster === "reachable";

  return (
    <Panel title="Logs" id="logs">
      <div className="observe">
        <div className="log-controls">
          <div className="field">
            <label htmlFor={`${id}-pod`}>Pod</label>
            <select id={`${id}-pod`} value={pod} onChange={(e) => setPodChoice(e.target.value)} disabled={busy || !pods.length}>
              {pods.length ? pods.map((p) => <option key={p.name} value={p.name}>{p.component ? `${sentenceCase(p.component)} · ` : ""}{p.name}</option>) : <option value="">No pods</option>}
            </select>
          </div>
          <div className="field">
            <label htmlFor={`${id}-container`}>Container</label>
            <select id={`${id}-container`} value={container} onChange={(e) => setContainerChoice(e.target.value)} disabled={busy || !containers.length}>
              {containers.map((c) => <option key={c.name} value={c.name}>{c.name}{c.init ? " (setup)" : ""}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor={`${id}-tail`}>History</label>
            <select id={`${id}-tail`} value={tail} onChange={(e) => setTail(Number(e.target.value))} disabled={busy}>
              {[100, 200, 500, 1000].map((n) => <option key={n} value={n}>Last {n} lines</option>)}
            </select>
          </div>
          <label className="check">
            <input type="checkbox" checked={previous} onChange={(e) => setPrevious(e.target.checked)} disabled={busy} /> Previous run
          </label>
          <label className="check">
            <input type="checkbox" checked={timestamps} onChange={(e) => setTimestamps(e.target.checked)} /> Timestamps
          </label>
        </div>

        <div className="action-bar log-actions">
          <button type="button" className="button button-secondary" onClick={() => void load()} disabled={!canRead || busy}>
            <RefreshCw size={16} aria-hidden="true" /> {mode === "loading" ? "Loading…" : "Load recent"}
          </button>
          {following ? (
            <>
              <button type="button" className="button button-secondary" onClick={togglePause} aria-pressed={paused}>
                {paused ? <Play size={16} aria-hidden="true" /> : <Pause size={16} aria-hidden="true" />} {paused ? `Resume (${held} new)` : "Pause"}
              </button>
              <button type="button" className="button button-secondary" onClick={() => { stop(); setNotice("Stopped following."); }}>
                <Square size={16} aria-hidden="true" /> Stop
              </button>
            </>
          ) : (
            <button type="button" className="button button-primary" onClick={() => void follow()} disabled={!canRead || busy || previous}>
              <Play size={16} aria-hidden="true" /> Follow
            </button>
          )}
          <button type="button" className="button button-ghost" onClick={() => { setLines([]); setDropped(false); }} disabled={!lines.length}>
            <Trash2 size={16} aria-hidden="true" /> Clear
          </button>
        </div>

        <FormAlert>{error}</FormAlert>
        {status.data && status.data.cluster !== "reachable" && <p className="muted">Logs are unavailable while the cluster can't be read.</p>}
        {status.data?.cluster === "reachable" && !pods.length && (
          <p className="muted">No pods are running{instance.desiredState === "STOPPED" ? " because the instance is stopped" : ""}, so there are no logs to show.</p>
        )}
        {notice && <p className="muted" role="status">{notice}</p>}
        {dropped && <p className="muted">Showing the most recent {lines.length.toLocaleString()} lines; older lines were dropped.</p>}
        <p className="field-hint">Logs can contain sensitive data. Known credential formats are masked, but masking is not guaranteed to catch everything.</p>

        <pre
          ref={viewRef}
          className="log-view"
          role="log"
          aria-label="Container log"
          aria-live="off"
          tabIndex={0}
          onScroll={(e) => {
            const view = e.currentTarget;
            stickRef.current = view.scrollHeight - view.scrollTop - view.clientHeight < 24;
          }}
        >
          {lines.length
            ? lines.map((line, index) => (
                <span className="log-line" key={index}>
                  {timestamps && line.time ? <span className="log-time">{line.time.replace("T", " ").replace(/\.\d+Z$/, "Z")} </span> : null}
                  {line.text}
                  {"\n"}
                </span>
              ))
            : <span className="muted">{busy ? "Waiting for log lines…" : "No lines loaded."}</span>}
        </pre>
      </div>
    </Panel>
  );
}
