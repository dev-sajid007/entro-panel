import { useMutation, useQuery } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { z } from "zod";
import { auditEntry, sessionInfo, type SessionInfo } from "../../../../../packages/shared/src/api.js";
import { EmptyState, Field, FormAlert, LoadError, PageHeader, Panel } from "../../components/ui.js";
import { api, ApiError, errorMessage } from "../../lib/api.js";
import { formatDateTime, formatRelative } from "../../lib/format.js";
import { useAcceptSession } from "../../lib/session.js";

const ACTION_LABELS: Record<string, string> = {
  "admin.setup": "Admin account setup",
  "admin.setup_code_issued": "Setup code issued",
  "auth.login": "Sign-in",
  "auth.logout": "Sign-out",
  "auth.password_change": "Password change",
  "instance.create": "Instance created",
};

function ChangePassword() {
  const accept = useAcceptSession();
  const [currentPassword, setCurrent] = useState("");
  const [newPassword, setNew] = useState("");
  const [confirm, setConfirm] = useState("");
  const [mismatch, setMismatch] = useState(false);
  const change = useMutation({
    mutationFn: () => api("/auth/password", sessionInfo, { method: "POST", body: { currentPassword, newPassword } }),
    onSuccess: (session) => {
      accept(session);
      setCurrent("");
      setNew("");
      setConfirm("");
    },
  });
  const fields = change.error instanceof ApiError ? change.error.fields : {};

  function submit(event: FormEvent) {
    event.preventDefault();
    if (newPassword !== confirm) {
      setMismatch(true);
      return;
    }
    setMismatch(false);
    change.mutate();
  }

  return (
    <form className="form" onSubmit={submit} noValidate>
      {change.isSuccess && <p className="form-success" role="status">Password changed. Other sessions were signed out.</p>}
      <FormAlert>{change.error && !Object.keys(fields).length ? errorMessage(change.error) : undefined}</FormAlert>
      <Field label="Current password" type="password" autoComplete="current-password" value={currentPassword} error={fields.currentPassword} onChange={(e) => setCurrent(e.target.value)} />
      <Field label="New password" type="password" autoComplete="new-password" hint="At least 12 characters." value={newPassword} error={fields.newPassword} onChange={(e) => setNew(e.target.value)} />
      <Field label="Confirm new password" type="password" autoComplete="new-password" value={confirm} error={mismatch ? "Passwords don't match." : undefined} onChange={(e) => setConfirm(e.target.value)} />
      <button className="button button-primary" type="submit" disabled={change.isPending || !currentPassword || !newPassword || !confirm}>
        {change.isPending ? "Changing…" : "Change password"}
      </button>
    </form>
  );
}

function AuditLog() {
  const audit = useQuery({
    queryKey: ["audit-logs"],
    queryFn: ({ signal }) => api("/audit-logs?limit=50", z.array(auditEntry), { signal }),
  });
  if (audit.isError) return <LoadError message={errorMessage(audit.error)} onRetry={() => void audit.refetch()} />;
  if (!audit.data) return <p className="muted" role="status">Loading activity…</p>;
  if (!audit.data.length) return <EmptyState>No activity recorded yet.</EmptyState>;
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Event</th>
            <th scope="col">Result</th>
            <th scope="col">Who</th>
            <th scope="col">Address</th>
            <th scope="col">When</th>
          </tr>
        </thead>
        <tbody>
          {audit.data.map((entry) => (
            <tr key={entry.id}>
              <th scope="row">{ACTION_LABELS[entry.action] ?? entry.action}</th>
              <td><span className={`badge badge-${entry.outcome === "SUCCESS" ? "ok" : "bad"}`}>{entry.outcome === "SUCCESS" ? "Succeeded" : entry.outcome === "DENIED" ? "Blocked" : "Failed"}</span></td>
              <td>{entry.actorEmail ?? (entry.actor === "anonymous" ? "Unknown" : entry.actor)}</td>
              <td>{entry.ipAddress ?? "—"}</td>
              <td><time dateTime={entry.createdAt} title={formatDateTime(entry.createdAt)}>{formatRelative(entry.createdAt)}</time></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function SettingsPage({ session }: { session: SessionInfo }) {
  return (
    <>
      <PageHeader title="Settings" description="Your admin account and recent security activity." />
      <Panel title="Account">
        <dl className="facts">
          <div><dt>Email</dt><dd>{session.user.email}</dd></div>
          <div><dt>Role</dt><dd>Platform admin</dd></div>
          <div><dt>Session ends</dt><dd><time dateTime={session.expiresAt}>{formatDateTime(session.expiresAt)}</time> at the latest</dd></div>
        </dl>
      </Panel>
      <Panel title="Change password">
        <ChangePassword />
      </Panel>
      <Panel title="Security activity">
        <AuditLog />
      </Panel>
    </>
  );
}
