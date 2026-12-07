import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Plus, Search } from "lucide-react";
import { useDeferredValue, useState, type FormEvent } from "react";
import { createInstanceResponse, OBSERVED_STATES, type ObservedState } from "../../../../../packages/shared/src/api.js";
import { EmptyState, Field, FormAlert, LoadError, PageHeader, Panel, StateBadge } from "../../components/ui.js";
import { api, ApiError, errorMessage } from "../../lib/api.js";
import { cpu, formatDateTime, formatRelative, mib, sentenceCase } from "../../lib/format.js";
import { href, navigate } from "../../lib/router.js";
import { OperationList } from "../overview/Overview.js";
import { ModelConfigPanel } from "./ModelConfig.js";
import { LogsPanel, StatusPanel } from "./Observe.js";
import { InstanceActions, ResizePanel, RetryButton, RevisionsPanel } from "./Lifecycle.js";
import { isBusy, useInstance, useInstances, useRuntimeVersions } from "./queries.js";

export function InstancesPage() {
  const [search, setSearch] = useState("");
  const [state, setState] = useState<ObservedState | "">("");
  const deferredSearch = useDeferredValue(search.trim());
  const instances = useInstances({ search: deferredSearch || undefined, state: state || undefined });
  const rows = instances.data?.pages.flatMap((page) => page.data) ?? [];
  const filtered = Boolean(deferredSearch || state);

  return (
    <>
      <PageHeader
        title="Instances"
        description="Each instance is one OpenClaw Gateway in its own namespace."
        action={
          <a className="button button-primary" href={href("/instances/new")}>
            <Plus size={17} aria-hidden="true" /> New instance
          </a>
        }
      />
      <div className="toolbar" role="search">
        <label className="search">
          <Search size={16} aria-hidden="true" />
          <span className="sr-only">Search instances</span>
          <input type="search" placeholder="Search by name" value={search} maxLength={63} onChange={(e) => setSearch(e.target.value)} />
        </label>
        <label className="select">
          <span className="sr-only">Filter by state</span>
          <select value={state} onChange={(e) => setState(e.target.value as ObservedState | "")}>
            <option value="">All states</option>
            {OBSERVED_STATES.map((s) => (
              <option key={s} value={s}>{sentenceCase(s)}</option>
            ))}
          </select>
        </label>
      </div>

      {instances.isError ? (
        <LoadError message={errorMessage(instances.error)} onRetry={() => void instances.refetch()} />
      ) : instances.isPending ? (
        <p className="muted" role="status">Loading instances…</p>
      ) : rows.length === 0 ? (
        <EmptyState>
          {filtered ? "No instances match these filters." : <>No instances yet. <a href={href("/instances/new")}>Create the first one</a>.</>}
        </EmptyState>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">State</th>
                <th scope="col">Runtime</th>
                <th scope="col">Profile</th>
                <th scope="col">Last operation</th>
                <th scope="col">Created</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((instance) => (
                <tr key={instance.id}>
                  <th scope="row"><a href={href(`/instances/${instance.id}`)}>{instance.name}</a></th>
                  <td><StateBadge state={instance.observedState} />{instance.dataRetained && <span className="muted"> · data kept</span>}</td>
                  <td>OpenClaw {instance.runtimeVersion}</td>
                  <td>{sentenceCase(instance.profile)}</td>
                  <td>
                    {instance.lastOperation
                      ? `${sentenceCase(instance.lastOperation.type)} ${sentenceCase(instance.lastOperation.status).toLowerCase()}`
                      : "None"}
                  </td>
                  <td><time dateTime={instance.createdAt} title={formatDateTime(instance.createdAt)}>{formatRelative(instance.createdAt)}</time></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {instances.hasNextPage && (
        <button className="button button-secondary load-more" type="button" disabled={instances.isFetchingNextPage} onClick={() => void instances.fetchNextPage()}>
          {instances.isFetchingNextPage ? "Loading…" : "Load more"}
        </button>
      )}
    </>
  );
}

export function CreateInstancePage() {
  const queryClient = useQueryClient();
  const runtimes = useRuntimeVersions();
  const [name, setName] = useState("");
  const [runtimeVersion, setRuntimeVersion] = useState<string>();
  const [profile, setProfile] = useState("small");
  // One key per filled-in form: a retried or double-clicked submit can't create two instances.
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const runtime = runtimes.data?.find((r) => r.version === runtimeVersion) ?? runtimes.data?.[0];

  const create = useMutation({
    mutationFn: () =>
      api("/instances", createInstanceResponse, {
        method: "POST",
        body: { name, profile, runtimeVersion: runtime?.version },
        idempotencyKey,
      }),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ["instances"] });
      void queryClient.invalidateQueries({ queryKey: ["operations"] });
      navigate(`/instances/${result.instanceId}`);
    },
    onError: (error) => {
      // The server rejected this request for good; a corrected form is a new request.
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) setIdempotencyKey(crypto.randomUUID());
    },
  });
  const nameError = create.error instanceof ApiError ? create.error.fields.name : undefined;

  function submit(event: FormEvent) {
    event.preventDefault();
    create.mutate();
  }

  return (
    <>
      <a className="back-link" href={href("/instances")}><ArrowLeft size={16} aria-hidden="true" /> Instances</a>
      <PageHeader title="New instance" description="Provision an OpenClaw Gateway with its own namespace, storage and credentials." />
      <Panel title="Instance details">
        {runtimes.isError ? (
          <LoadError message={errorMessage(runtimes.error)} onRetry={() => void runtimes.refetch()} />
        ) : (
          <form className="form form-wide" onSubmit={submit} noValidate>
            <FormAlert>{create.error && !nameError ? errorMessage(create.error) : undefined}</FormAlert>
            <Field
              label="Name"
              hint="1 to 63 characters. Used to identify the instance in the dashboard."
              required
              maxLength={63}
              value={name}
              error={nameError}
              onChange={(e) => setName(e.target.value)}
            />
            <div className="field">
              <label htmlFor="runtime">OpenClaw version</label>
              <select id="runtime" value={runtime?.version ?? ""} onChange={(e) => setRuntimeVersion(e.target.value)} disabled={!runtimes.data}>
                {runtimes.data?.map((r) => <option key={r.version} value={r.version}>OpenClaw {r.version}</option>)}
              </select>
            </div>
            <fieldset className="field">
              <legend>Resources</legend>
              <div className="profile-options">
                {runtime?.profiles.map((p) => (
                  <label key={p.name} className="profile-option">
                    <input type="radio" name="profile" value={p.name} checked={profile === p.name} onChange={() => setProfile(p.name)} />
                    <span className="profile-name">{sentenceCase(p.name)}</span>
                    <span className="profile-spec">
                      {cpu(p.cpuRequestM)}–{cpu(p.cpuLimitM)} · {mib(p.ramRequestMib)}–{mib(p.ramLimitMib)} memory · {p.storageGib} GiB storage
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
            <p className="muted">The Gateway token is generated inside the cluster. It is never shown here or stored by EntroPanel.</p>
            <button className="button button-primary" type="submit" disabled={create.isPending || !name.trim() || !runtime}>
              <Plus size={17} aria-hidden="true" /> {create.isPending ? "Creating…" : "Create instance"}
            </button>
          </form>
        )}
      </Panel>
    </>
  );
}

export function InstanceDetailPage({ id }: { id: string }) {
  const instance = useInstance(id);
  const data = instance.data;

  if (instance.isError) {
    const missing = instance.error instanceof ApiError && instance.error.status === 404;
    return (
      <>
        <a className="back-link" href={href("/instances")}><ArrowLeft size={16} aria-hidden="true" /> Instances</a>
        <PageHeader title={missing ? "Instance not found" : "Instance"} />
        {missing ? <EmptyState>This instance doesn't exist or was deleted.</EmptyState> : <LoadError message={errorMessage(instance.error)} onRetry={() => void instance.refetch()} />}
      </>
    );
  }
  if (!data) return <p className="muted" role="status">Loading instance…</p>;

  const op = data.lastOperation;
  return (
    <>
      <a className="back-link" href={href("/instances")}><ArrowLeft size={16} aria-hidden="true" /> Instances</a>
      <PageHeader title={data.name} description={<StateBadge state={data.observedState} />} action={<InstanceActions instance={data} />} />
      {data.dataRetained && (
        <p className="progress" role="status">Deleted with its data kept. The namespace and volumes are locked; purge them when they are no longer needed.</p>
      )}
      {isBusy(data) && op && (
        <p className="progress" role="status">
          {sentenceCase(op.type)} {op.status === "QUEUED" ? "is waiting for a worker" : `in progress${op.stage ? `: ${sentenceCase(op.stage)}` : ""}`}.
          {" "}This page updates automatically.
        </p>
      )}
      {op?.status === "FAILED" && op.errorSummary && (
        <div className="failure">
          <FormAlert>
            {sentenceCase(op.type)} failed{op.errorCode ? ` (${op.errorCode})` : ""}: {op.errorSummary}
          </FormAlert>
          <RetryButton instance={data} />
        </div>
      )}
      <Panel title="Details">
        <dl className="facts">
          <div><dt>Desired state</dt><dd>{sentenceCase(data.desiredState)}</dd></div>
          <div><dt>Observed state</dt><dd>{sentenceCase(data.observedState)}</dd></div>
          <div><dt>Runtime</dt><dd>OpenClaw {data.runtimeVersion}</dd></div>
          <div><dt>Profile</dt><dd>{sentenceCase(data.profile)}</dd></div>
          <div><dt>Namespace</dt><dd><code>{data.namespace}</code></dd></div>
          <div><dt>Generation</dt><dd>{data.observedGeneration} of {data.generation} applied</dd></div>
          <div><dt>Initialized</dt><dd>{data.initialized ? "Yes" : "Not yet"}</dd></div>
          <div><dt>Created</dt><dd><time dateTime={data.createdAt}>{formatDateTime(data.createdAt)}</time></dd></div>
        </dl>
      </Panel>
      <Panel title="Resources">
        <dl className="facts">
          <div><dt>CPU</dt><dd>{cpu(data.resources.cpuRequestM)} request · {cpu(data.resources.cpuLimitM)} limit</dd></div>
          <div><dt>Memory</dt><dd>{mib(data.resources.ramRequestMib)} request · {mib(data.resources.ramLimitMib)} limit</dd></div>
          <div><dt>State volume</dt><dd>{data.resources.storageGib} GiB</dd></div>
          <div><dt>Auth volume</dt><dd>{mib(data.resources.authStorageMib)}</dd></div>
          <div><dt>Update captures</dt><dd>{data.resources.captureStorageGib} GiB</dd></div>
        </dl>
      </Panel>
      <StatusPanel instance={data} />
      <LogsPanel instance={data} />
      <ModelConfigPanel instance={data} />
      <ResizePanel instance={data} />
      <Panel title="Operations">
        {data.operations.length ? <OperationList operations={data.operations} showInstance={false} /> : <EmptyState>No operations yet.</EmptyState>}
      </Panel>
      <RevisionsPanel instance={data} />
    </>
  );
}
