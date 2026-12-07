import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Trash2, Undo2 } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { instanceConfig, lifecycleResponse, type InstanceConfig, type InstanceDetail } from "../../../../../packages/shared/src/api.js";
import { FormAlert, LoadError, Panel } from "../../components/ui.js";
import { api, errorMessage } from "../../lib/api.js";
import { formatDateTime, formatRelative } from "../../lib/format.js";
import { isBusy } from "./queries.js";

export function useInstanceConfig(instanceId: string, busy: boolean) {
  const queryClient = useQueryClient();
  const wasBusy = useRef(busy);
  // Poll while an operation runs, and fetch once more when it ends so the final status shows.
  useEffect(() => {
    if (wasBusy.current && !busy) void queryClient.invalidateQueries({ queryKey: ["instance-config", instanceId] });
    wasBusy.current = busy;
  }, [busy, instanceId, queryClient]);
  return useQuery({
    queryKey: ["instance-config", instanceId],
    queryFn: ({ signal }) => api(`/instances/${instanceId}/config`, instanceConfig, { signal }),
    refetchInterval: busy ? 3000 : false,
  });
}

const STATUS_TEXT: Record<InstanceConfig["status"], string> = {
  NONE: "Not configured",
  PENDING: "Applying",
  APPLIED: "Applied",
  FAILED: "Last change failed",
  SUPERSEDED: "Replaced",
};

type Provider = InstanceConfig["providers"][number];

function credentialText(provider: Provider) {
  const credential = provider.credential;
  if (!credential) return "No key";
  if (credential.removing) return "Removal pending";
  return `Key set · version ${credential.version}${credential.applied ? "" : " · not applied yet"}`;
}

/**
 * Provider keys and the default model. Keys are typed into password fields, sent once and never
 * shown again: the API only ever returns whether a key is set, its version and when it changed.
 */
export function ModelConfigPanel({ instance }: { instance: InstanceDetail }) {
  const busy = isBusy(instance);
  const config = useInstanceConfig(instance.id, busy);
  const queryClient = useQueryClient();
  const formId = useId();
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<Set<string>>(new Set());
  const [removing, setRemoving] = useState<Set<string>>(new Set());
  const [model, setModel] = useState("");
  const data = config.data;
  const savedModel = data?.primaryModel ?? "";
  const savedRevision = data?.revision;

  // Show the saved model whenever a new revision arrives.
  useEffect(() => setModel(savedModel), [savedModel, savedRevision]);

  const apply = useMutation({
    mutationFn: () =>
      api(`/instances/${instance.id}/config`, lifecycleResponse, {
        method: "PATCH",
        idempotencyKey: crypto.randomUUID(),
        body: {
          expectedRevision: data!.revision,
          ...(model && model !== data!.primaryModel ? { primaryModel: model.trim() } : {}),
          credentials: Object.fromEntries(Object.entries(keys).filter(([, value]) => value)),
          removeCredentials: [...removing],
        },
      }),
    onSuccess: () => {
      // Forget the typed keys as soon as the server has them.
      setKeys({});
      setEditing(new Set());
      setRemoving(new Set());
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["instance-config", instance.id] });
      void queryClient.invalidateQueries({ queryKey: ["instance", instance.id] });
      void queryClient.invalidateQueries({ queryKey: ["operations"] });
    },
  });

  if (!instance.initialized || instance.desiredState === "DELETED") return null;
  if (config.isError) {
    return (
      <Panel title="Model configuration">
        <LoadError message={errorMessage(config.error)} onRetry={() => void config.refetch()} />
      </Panel>
    );
  }
  if (!data) {
    return (
      <Panel title="Model configuration">
        <p className="muted" role="status">Loading configuration…</p>
      </Panel>
    );
  }

  const enabled = new Set(
    data.providers.filter((p) => (p.credential && !p.credential.removing && !removing.has(p.id)) || keys[p.id]).map((p) => p.id),
  );
  const suggestions = data.providers
    .filter((p) => enabled.has(p.id))
    .flatMap((p) => (p.fixedModels ?? p.suggestedModels).map((m) => `${p.id}/${m}`));
  const changed = Boolean(Object.values(keys).some(Boolean) || removing.size || (model.trim() && model.trim() !== data.primaryModel));
  const running = instance.desiredState === "RUNNING";

  function toggle(set: Set<string>, id: string) {
    const next = new Set(set);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (changed) apply.mutate();
  }

  return (
    <Panel
      title="Model configuration"
      action={
        <span className="muted" title={data.appliedAt ? `Applied ${formatDateTime(data.appliedAt)}` : undefined}>
          {data.revision ? `Revision ${data.revision} · ` : ""}{STATUS_TEXT[data.status]}
        </span>
      }
    >
      <form className="form form-wide" onSubmit={submit} noValidate autoComplete="off">
        <fieldset className="field">
          <legend>Provider API keys</legend>
          <p className="field-hint">Keys are stored only in the instance's Kubernetes Secret. They are never shown again, here or in the API.</p>
          <ul className="provider-list">
            {data.providers.map((provider) => {
              const inputId = `${formId}-${provider.id}`;
              const isEditing = editing.has(provider.id);
              const isRemoving = removing.has(provider.id);
              return (
                <li key={provider.id} className="provider-row">
                  <div className="provider-main">
                    <span className="provider-name">{provider.label}</span>
                    <span className="provider-status">
                      {isRemoving ? "Will be removed" : credentialText(provider)}
                      {provider.credential && !isRemoving && <> · <time dateTime={provider.credential.updatedAt}>{formatRelative(provider.credential.updatedAt)}</time></>}
                    </span>
                  </div>
                  {isEditing ? (
                    <div className="provider-input">
                      <label htmlFor={inputId} className="sr-only">{provider.label} API key</label>
                      <input
                        id={inputId}
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder={`${provider.label} API key`}
                        value={keys[provider.id] ?? ""}
                        maxLength={512}
                        onChange={(e) => setKeys({ ...keys, [provider.id]: e.target.value })}
                      />
                      <button
                        type="button"
                        className="button button-ghost"
                        onClick={() => {
                          const rest = { ...keys };
                          delete rest[provider.id];
                          setKeys(rest);
                          setEditing(toggle(editing, provider.id));
                        }}
                      >
                        <Undo2 size={16} aria-hidden="true" /> Cancel
                      </button>
                    </div>
                  ) : (
                    <div className="provider-actions">
                      {isRemoving ? (
                        <button type="button" className="button button-ghost" onClick={() => setRemoving(toggle(removing, provider.id))}>
                          <Undo2 size={16} aria-hidden="true" /> Keep key
                        </button>
                      ) : (
                        <>
                          <button type="button" className="button button-secondary" disabled={busy || provider.credential?.removing} onClick={() => setEditing(toggle(editing, provider.id))}>
                            <KeyRound size={16} aria-hidden="true" /> {provider.credential ? "Replace key" : "Add key"}
                          </button>
                          {provider.credential && !provider.credential.removing && (
                            <button
                              type="button"
                              className="button button-ghost"
                              aria-label={`Remove ${provider.label} key`}
                              disabled={busy}
                              onClick={() => setRemoving(toggle(removing, provider.id))}
                            >
                              <Trash2 size={16} aria-hidden="true" /> Remove
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </fieldset>

        <div className="field">
          <label htmlFor={`${formId}-model`}>Default model</label>
          <p className="field-hint" id={`${formId}-model-hint`}>
            Written as provider/model, for example anthropic/claude-sonnet-4-6. Only providers with a key are allowed.
          </p>
          <input
            id={`${formId}-model`}
            list={`${formId}-models`}
            aria-describedby={`${formId}-model-hint`}
            spellCheck={false}
            maxLength={200}
            value={model}
            placeholder={suggestions[0] ?? "Add a provider key first"}
            onChange={(e) => setModel(e.target.value)}
          />
          <datalist id={`${formId}-models`}>
            {suggestions.map((s) => <option key={s} value={s} />)}
          </datalist>
        </div>

        <p className="muted">
          {running
            ? "Applying stops the Gateway, writes the keys and model, then starts it again and checks its health."
            : "Applying writes the keys and model; they take effect at the next start."}
        </p>
        <FormAlert>{apply.error ? errorMessage(apply.error) : undefined}</FormAlert>
        <button type="submit" className="button button-primary" disabled={!changed || busy || apply.isPending}>
          {apply.isPending ? "Applying…" : running ? "Apply and restart" : "Apply"}
        </button>
      </form>
    </Panel>
  );
}
