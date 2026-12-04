import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Play, RotateCcw, RotateCw, Square, Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { lifecycleResponse, type InstanceDetail } from "../../../../../packages/shared/src/api.js";
import { EmptyState, Field, FormAlert, Panel } from "../../components/ui.js";
import { api, errorMessage } from "../../lib/api.js";
import { cpu, formatDateTime, formatRelative, mib, sentenceCase } from "../../lib/format.js";
import { isBusy, useRuntimeVersions } from "./queries.js";

interface LifecycleRequest {
  readonly path: string;
  readonly method: "POST" | "PATCH" | "DELETE";
  readonly body?: unknown;
}

/**
 * Sends one lifecycle request. Each click is one request with its own idempotency key; the
 * server also refuses a second operation while one is running, so a double click can't queue two.
 */
export function useLifecycle(instanceId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (request: LifecycleRequest) =>
      api(request.path, lifecycleResponse, { method: request.method, body: request.body, idempotencyKey: crypto.randomUUID() }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["instance", instanceId] });
      void queryClient.invalidateQueries({ queryKey: ["instances"] });
      void queryClient.invalidateQueries({ queryKey: ["operations"] });
    },
  });
}

function Dialog({ open, title, onClose, children }: { open: boolean; title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog ref={ref} className="dialog" aria-labelledby={titleId} onClose={onClose}>
      <h2 id={titleId}>{title}</h2>
      {children}
    </dialog>
  );
}

type Pending = "stop" | "restart" | "delete" | null;

/** Action bar for an instance: the buttons shown depend on its desired state. */
export function InstanceActions({ instance }: { instance: InstanceDetail }) {
  const lifecycle = useLifecycle(instance.id);
  const [pending, setPending] = useState<Pending>(null);
  const busy = isBusy(instance) || lifecycle.isPending;
  const deleted = instance.desiredState === "DELETED";
  const usable = instance.initialized && !deleted;

  function close() {
    setPending(null);
    lifecycle.reset();
  }

  function run(request: LifecycleRequest) {
    lifecycle.mutate(request, { onSuccess: () => setPending(null) });
  }

  const action = (kind: "start" | "stop" | "restart") => ({ path: `/instances/${instance.id}/actions/${kind}`, method: "POST" as const });

  return (
    <div className="action-bar">
      {usable && instance.desiredState === "STOPPED" && (
        <button type="button" className="button button-primary" disabled={busy} onClick={() => run(action("start"))}>
          <Play size={16} aria-hidden="true" /> Start
        </button>
      )}
      {usable && instance.desiredState === "RUNNING" && (
        <>
          <button type="button" className="button button-secondary" disabled={busy} onClick={() => setPending("stop")}>
            <Square size={16} aria-hidden="true" /> Stop
          </button>
          <button type="button" className="button button-secondary" disabled={busy} onClick={() => setPending("restart")}>
            <RotateCw size={16} aria-hidden="true" /> Restart
          </button>
        </>
      )}
      {(!deleted || instance.dataRetained) && (
        <button type="button" className="button button-danger" disabled={busy} onClick={() => setPending("delete")}>
          <Trash2 size={16} aria-hidden="true" /> {deleted ? "Purge data" : "Delete"}
        </button>
      )}
      {pending === null && lifecycle.error && <FormAlert>{errorMessage(lifecycle.error)}</FormAlert>}

      <Dialog open={pending === "stop" || pending === "restart"} title={pending === "restart" ? `Restart ${instance.name}?` : `Stop ${instance.name}?`} onClose={close}>
        <p>
          {pending === "restart"
            ? "The Gateway stops completely, then starts again. It is unavailable until it passes its health check."
            : "The Gateway shuts down. Its volumes and credentials are kept, and you can start it again later."}
        </p>
        <FormAlert>{lifecycle.error ? errorMessage(lifecycle.error) : undefined}</FormAlert>
        <div className="dialog-actions">
          <button type="button" className="button button-secondary" onClick={close}>Cancel</button>
          <button type="button" className="button button-primary" disabled={lifecycle.isPending} onClick={() => pending && pending !== "delete" && run(action(pending))}>
            {pending === "restart" ? "Restart" : "Stop"}
          </button>
        </div>
      </Dialog>

      {pending === "delete" && <DeleteDialog instance={instance} lifecycle={lifecycle} onClose={close} onRun={run} />}
    </div>
  );
}

function DeleteDialog({
  instance,
  lifecycle,
  onClose,
  onRun,
}: {
  instance: InstanceDetail;
  lifecycle: ReturnType<typeof useLifecycle>;
  onClose: () => void;
  onRun: (request: LifecycleRequest) => void;
}) {
  const purgeOnly = instance.dataRetained;
  const [mode, setMode] = useState<"purge" | "retain">(purgeOnly ? "purge" : "retain");
  const [confirmName, setConfirmName] = useState("");
  const matches = confirmName.trim() === instance.name;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (matches) onRun({ path: `/instances/${instance.id}`, method: "DELETE", body: { confirmName: confirmName.trim(), mode } });
  }

  return (
    <Dialog open title={purgeOnly ? `Purge ${instance.name}'s data?` : `Delete ${instance.name}?`} onClose={onClose}>
      <form className="form" onSubmit={submit} noValidate>
        {purgeOnly ? (
          <p>The kept namespace, volumes and Gateway credentials are deleted for good. This can't be undone.</p>
        ) : (
          <fieldset className="field">
            <legend>What happens to the data</legend>
            <div className="profile-options">
              <label className="profile-option">
                <input type="radio" name="delete-mode" checked={mode === "retain"} onChange={() => setMode("retain")} />
                <span className="profile-name">Keep data</span>
                <span className="profile-spec">Removes the Gateway. The namespace and volumes stay, locked so nothing can run. You can purge them later.</span>
              </label>
              <label className="profile-option">
                <input type="radio" name="delete-mode" checked={mode === "purge"} onChange={() => setMode("purge")} />
                <span className="profile-name">Purge everything</span>
                <span className="profile-spec">Deletes the namespace, volumes and Gateway credentials. This can't be undone.</span>
              </label>
            </div>
          </fieldset>
        )}
        <Field
          label={`Type ${instance.name} to confirm`}
          autoComplete="off"
          spellCheck={false}
          value={confirmName}
          onChange={(e) => setConfirmName(e.target.value)}
        />
        <FormAlert>{lifecycle.error ? errorMessage(lifecycle.error) : undefined}</FormAlert>
        <div className="dialog-actions">
          <button type="button" className="button button-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" className="button button-danger" disabled={!matches || lifecycle.isPending}>
            {mode === "purge" ? "Purge" : "Delete and keep data"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** Retry for the latest failed operation. The server refuses it if a newer request exists. */
export function RetryButton({ instance }: { instance: InstanceDetail }) {
  const lifecycle = useLifecycle(instance.id);
  const op = instance.lastOperation;
  if (!op || op.status !== "FAILED") return null;
  return (
    <span className="retry">
      <button
        type="button"
        className="button button-secondary"
        disabled={lifecycle.isPending}
        onClick={() => lifecycle.mutate({ path: `/operations/${op.id}/retry`, method: "POST" })}
      >
        <RotateCcw size={16} aria-hidden="true" /> {lifecycle.isPending ? "Retrying…" : `Retry ${sentenceCase(op.type).toLowerCase()}`}
      </button>
      {lifecycle.error && <span className="field-error">{errorMessage(lifecycle.error)}</span>}
    </span>
  );
}

/** Compute-only resize. Storage stays as provisioned. */
export function ResizePanel({ instance }: { instance: InstanceDetail }) {
  const runtimes = useRuntimeVersions();
  const lifecycle = useLifecycle(instance.id);
  const [profile, setProfile] = useState(instance.profile);
  const profiles = runtimes.data?.find((r) => r.version === instance.runtimeVersion)?.profiles ?? [];
  const disabled = !instance.initialized || instance.desiredState === "DELETED";

  useEffect(() => setProfile(instance.profile), [instance.profile]);

  function submit(event: FormEvent) {
    event.preventDefault();
    lifecycle.mutate({ path: `/instances/${instance.id}`, method: "PATCH", body: { profile } });
  }

  if (disabled) return null;
  return (
    <Panel title="Resize">
      <form className="form form-wide" onSubmit={submit} noValidate>
        <fieldset className="field">
          <legend>Compute profile</legend>
          <div className="profile-options">
            {profiles.map((p) => (
              <label key={p.name} className="profile-option">
                <input type="radio" name="resize-profile" value={p.name} checked={profile === p.name} onChange={() => setProfile(p.name)} />
                <span className="profile-name">{sentenceCase(p.name)}{p.name === instance.profile ? " (current)" : ""}</span>
                <span className="profile-spec">{cpu(p.cpuRequestM)}–{cpu(p.cpuLimitM)} · {mib(p.ramRequestMib)}–{mib(p.ramLimitMib)} memory</span>
              </label>
            ))}
          </div>
        </fieldset>
        <p className="muted">
          Storage stays at {instance.resources.storageGib} GiB.
          {instance.desiredState === "RUNNING" ? " The Gateway restarts to apply new limits." : " The new limits apply at the next start."}
        </p>
        <FormAlert>{lifecycle.error ? errorMessage(lifecycle.error) : undefined}</FormAlert>
        <button type="submit" className="button button-primary" disabled={profile === instance.profile || isBusy(instance) || lifecycle.isPending}>
          {lifecycle.isPending ? "Applying…" : "Apply profile"}
        </button>
      </form>
    </Panel>
  );
}

export function RevisionsPanel({ instance }: { instance: InstanceDetail }) {
  return (
    <Panel title="Revisions">
      {instance.revisions.length === 0 ? (
        <EmptyState>No revisions recorded.</EmptyState>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Generation</th>
                <th scope="col">Desired state</th>
                <th scope="col">Profile</th>
                <th scope="col">Compute</th>
                <th scope="col">Requested</th>
              </tr>
            </thead>
            <tbody>
              {instance.revisions.map((rev) => (
                <tr key={rev.generation}>
                  <th scope="row">{rev.generation}{rev.generation <= instance.observedGeneration ? "" : " (pending)"}</th>
                  <td>{sentenceCase(rev.desiredState)}</td>
                  <td>{sentenceCase(rev.profile)}</td>
                  <td>{cpu(rev.cpuLimitM)} · {mib(rev.ramLimitMib)}</td>
                  <td><time dateTime={rev.createdAt} title={formatDateTime(rev.createdAt)}>{formatRelative(rev.createdAt)}</time></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
