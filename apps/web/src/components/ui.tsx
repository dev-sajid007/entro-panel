import { AlertCircle } from "lucide-react";
import { useId, type InputHTMLAttributes, type ReactNode } from "react";
import type { ObservedState } from "../../../../packages/shared/src/api.js";
import { sentenceCase } from "../lib/format.js";

const STATE_TONE: Record<ObservedState, "ok" | "busy" | "bad" | "idle"> = {
  RUNNING: "ok",
  PENDING: "busy",
  PROVISIONING: "busy",
  STARTING: "busy",
  STOPPING: "busy",
  RESTARTING: "busy",
  UPDATING: "busy",
  DELETING: "busy",
  FAILED: "bad",
  UNKNOWN: "bad",
  STOPPED: "idle",
  DELETED: "idle",
};

export function StateBadge({ state }: { state: ObservedState }) {
  return <span className={`badge badge-${STATE_TONE[state]}`}>{sentenceCase(state)}</span>;
}

const OPERATION_TONE: Record<string, "ok" | "busy" | "bad" | "idle"> = {
  QUEUED: "busy",
  RUNNING: "busy",
  SUCCEEDED: "ok",
  FAILED: "bad",
  CANCELLED: "idle",
};

export function OperationBadge({ status }: { status: string }) {
  return <span className={`badge badge-${OPERATION_TONE[status] ?? "idle"}`}>{sentenceCase(status)}</span>;
}

interface FieldProps extends InputHTMLAttributes<HTMLInputElement> {
  readonly label: string;
  readonly error?: string | undefined;
  readonly hint?: ReactNode;
}

export function Field({ label, error, hint, ...input }: FieldProps) {
  const id = useId();
  const describedBy = [hint ? `${id}-hint` : "", error ? `${id}-error` : ""].filter(Boolean).join(" ") || undefined;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {hint && <p className="field-hint" id={`${id}-hint`}>{hint}</p>}
      <input id={id} aria-invalid={error ? true : undefined} aria-describedby={describedBy} {...input} />
      {error && <p className="field-error" id={`${id}-error`}>{error}</p>}
    </div>
  );
}

export function FormAlert({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <div className="form-alert" role="alert">
      <AlertCircle size={18} aria-hidden="true" />
      <span>{children}</span>
    </div>
  );
}

export function Panel({ title, action, children, id }: { title: string; action?: ReactNode; children: ReactNode; id?: string }) {
  const headingId = useId();
  return (
    <section className="panel" aria-labelledby={headingId} id={id}>
      <header className="panel-header">
        <h2 id={headingId}>{title}</h2>
        {action}
      </header>
      {children}
    </section>
  );
}

export function PageHeader({ title, description, action }: { title: string; description?: ReactNode; action?: ReactNode }) {
  return (
    <header className="page-header">
      <div>
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {action}
    </header>
  );
}

export function EmptyState({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

export function LoadError({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="load-error" role="alert">
      <AlertCircle size={18} aria-hidden="true" />
      <span>{message}</span>
      {onRetry && (
        <button type="button" className="button button-secondary" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  );
}
