import { useMutation } from "@tanstack/react-query";
import { KeyRound, LogIn } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import { sessionInfo } from "../../../../../packages/shared/src/api.js";
import { Field, FormAlert } from "../../components/ui.js";
import { api, ApiError, errorMessage } from "../../lib/api.js";
import { useAcceptSession } from "../../lib/session.js";

function AuthLayout({ title, intro, children }: { title: string; intro: ReactNode; children: ReactNode }) {
  return (
    <div className="auth-shell">
      <main className="auth-card" aria-labelledby="auth-heading">
        <div className="brand brand-dark">
          <span className="brand-mark" aria-hidden="true"><img src="/entrogic.jpg" alt="" /></span>
          <span>Entro<span className="brand-light">Panel</span></span>
        </div>
        <h1 id="auth-heading">{title}</h1>
        <div className="auth-intro">{intro}</div>
        {children}
      </main>
    </div>
  );
}

function fieldErrors(error: unknown): Record<string, string> {
  return error instanceof ApiError ? error.fields : {};
}

/** Form-level message for errors not shown next to a field. */
function formError(error: unknown, fieldKeys: string[]): string | undefined {
  if (!error) return undefined;
  if (error instanceof ApiError && Object.keys(error.fields).some((key) => fieldKeys.includes(key))) return undefined;
  return errorMessage(error);
}

export function LoginPage({ expired }: { expired: boolean }) {
  const accept = useAcceptSession();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const login = useMutation({
    mutationFn: () => api("/auth/login", sessionInfo, { method: "POST", body: { email, password }, expectUnauthenticated: true }),
    onSuccess: accept,
    onError: () => setPassword(""),
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    login.mutate();
  }

  return (
    <AuthLayout title="Sign in" intro={<p>Use your EntroPanel admin account.</p>}>
      {expired && !login.error && <FormAlert>Your session ended. Sign in again to continue.</FormAlert>}
      <FormAlert>{login.error ? errorMessage(login.error) : undefined}</FormAlert>
      <form className="form" onSubmit={submit} noValidate>
        <Field label="Email" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
        <Field
          label="Password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <button className="button button-primary" type="submit" disabled={login.isPending || !email || !password}>
          <LogIn size={17} aria-hidden="true" />
          {login.isPending ? "Signing in…" : "Sign in"}
        </button>
      </form>
    </AuthLayout>
  );
}

export function SetupPage() {
  const accept = useAcceptSession();
  const [setupCode, setSetupCode] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [mismatch, setMismatch] = useState(false);
  const setup = useMutation({
    mutationFn: () => api("/setup", sessionInfo, { method: "POST", body: { setupCode, email, password }, expectUnauthenticated: true }),
    onSuccess: accept,
  });
  const fields = fieldErrors(setup.error);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (password !== confirm) {
      setMismatch(true);
      return;
    }
    setMismatch(false);
    setup.mutate();
  }

  return (
    <AuthLayout
      title="Create admin account"
      intro={
        <>
          <p>No admin account exists yet. On the server, run this command to get a one-time setup code:</p>
          <pre><code>pnpm admin:setup-code</code></pre>
        </>
      }
    >
      <FormAlert>{formError(setup.error, ["setupCode", "email", "password"])}</FormAlert>
      <form className="form" onSubmit={submit} noValidate>
        <Field
          label="Setup code"
          autoComplete="one-time-code"
          spellCheck={false}
          required
          value={setupCode}
          error={fields.setupCode}
          onChange={(e) => setSetupCode(e.target.value)}
        />
        <Field label="Email" type="email" autoComplete="username" required value={email} error={fields.email} onChange={(e) => setEmail(e.target.value)} />
        <Field
          label="Password"
          type="password"
          autoComplete="new-password"
          hint="At least 12 characters."
          required
          value={password}
          error={fields.password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <Field
          label="Confirm password"
          type="password"
          autoComplete="new-password"
          required
          value={confirm}
          error={mismatch ? "Passwords don't match." : undefined}
          onChange={(e) => setConfirm(e.target.value)}
        />
        <button className="button button-primary" type="submit" disabled={setup.isPending || !setupCode || !email || !password || !confirm}>
          <KeyRound size={17} aria-hidden="true" />
          {setup.isPending ? "Creating account…" : "Create admin account"}
        </button>
      </form>
    </AuthLayout>
  );
}
