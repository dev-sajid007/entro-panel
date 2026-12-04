# M04 Authentication and dashboard

M04 puts EntroPanel behind a secure admin login. Every API route except a few public ones now requires a session. The dashboard shows cluster health, the instance inventory, instance details and operations, and lets the admin create instances. Everything was verified locally on 2026-12-04. No VPS deployment was tested.

## Accounts and first admin

- **No sign-up.** The first admin is created with a one-time setup code issued on the server with `pnpm admin:setup-code`.
  - Codes are 100-bit and shown once; only their SHA-256 is stored.
  - Each code expires after 30 minutes. Issuing a new one replaces any unused code.
  - Once a user exists, the CLI refuses to issue codes, and `POST /api/v1/setup` returns 409.
  - Consuming the code and creating the user happen in one transaction, under an advisory lock, so two browsers can't both create an admin.
- **One role.** The MVP has one role, `PLATFORM_ADMIN`, as SPEC §2 specifies. Users belong to an organization. Every inventory query is scoped to the session's organization, and another organization's instances return 404.
- **Passwords** are Argon2id using Node's built-in implementation (Node 24.7+), so there is no native dependency.
  - Parameters follow the OWASP baseline: 19 MiB memory, 2 passes, 1 lane, 16-byte salt and 32-byte tag, stored as a PHC string.
  - Weaker hashes are upgraded at the next sign-in.
  - Verification refuses malformed or resource-exhausting parameters.
  - Policy: 12 to 128 characters, and the password may not contain the email's name.

## Sessions

- **Cookie.** The cookie holds a 256-bit random token. Only its SHA-256 is stored, in `sessions`.
  - Attributes: `HttpOnly`, `SameSite=Strict`, `Path=/`.
  - With secure cookies (the default when `NODE_ENV=production`, and required there), it is `Secure` and named `__Host-entro_session`.
- **Timeouts.** A session ends after 2 hours idle or 12 hours in total; both are configurable. The idle timer is extended at most once a minute.
- **Rotation.** Signing in revokes the session the browser presented. Changing the password revokes every session of the user and issues a fresh one to the current browser.
- **Revocation.** Sign-out revokes the session server-side and clears the cookie. Disabled users' sessions stop working immediately.

## Request protection

- **Deny by default.** Every `/api` route except `GET /health`, `GET /setup/status`, `POST /setup`, `POST /auth/login` and `POST /auth/logout` requires a session. Unknown routes answer 401 to anonymous callers.
- **CSRF**, in two layers:
  1. Every state-changing request must carry an `Origin` that exactly matches `ENTRO_ALLOWED_ORIGINS`.
  2. Authenticated mutations also need an `X-CSRF-Token` header. The token is derived from the session token and returned only by sign-in and `/auth/me`, so it changes whenever the session rotates.
- **Rate limits** are fixed windows in Redis, shared by every API process:

  | Limit | Value |
  |---|---|
  | Sign-in attempts per client address | 30 per 15 minutes |
  | Failed attempts per account | 5 per 15 minutes, then sign-in is paused even with the right password |
  | Setup attempts per address | 10 per 15 minutes |
  | Password changes per user | 5 per 15 minutes |

  If Redis is unavailable, sign-in fails closed with 503 rather than running unlimited.
- **Timing.** Unknown emails still cost one Argon2 verification. They get the same response as a wrong password.
- **Other limits.** Request bodies are capped at 32 KiB. Errors never echo internal details. Responses use `Cache-Control: no-store`, `Referrer-Policy: no-referrer` and Hono's secure headers.

## Audit log

`audit_logs` records the following events, each with its outcome (`SUCCESS`, `FAILURE` or `DENIED`) and the client address:

- setup codes issued
- admin setup
- sign-in and sign-out
- password changes
- instance creation

Failed sign-ins store a truncated hash of the typed email, never the address itself. Passwords, tokens, setup codes and CSRF tokens are never recorded, and the tests check this. A database trigger rejects `UPDATE` and `DELETE` on the table. Settings shows the latest 50 entries.

## API

All routes are under `/api/v1`. All except the public ones need a session.

| Method | Path | Purpose |
|---|---|---|
| GET | `/setup/status` | Whether the first admin still needs to be created (public) |
| POST | `/setup` | Create the first admin with a setup code (public, Origin-checked) |
| POST | `/auth/login`, `/auth/logout` | Sign in or out (public, Origin-checked) |
| GET | `/auth/me` | Current admin, CSRF token and session expiry |
| POST | `/auth/password` | Change password |
| GET | `/clusters`, `/clusters/primary/health` | Cluster health |
| GET | `/runtime-versions` | Approved OpenClaw versions and the profiles that fit them |
| GET | `/instances` | Inventory: `limit` (1–100), `cursor`, `state`, `q`; returns counts per state |
| POST | `/instances` | Request a new instance. Requires `Idempotency-Key`; returns 202 with operation ID |
| GET | `/instances/:id` | Details, resources and the last 20 operations |
| GET | `/operations`, `/operations/:id` | Recent operations and their status |
| GET | `/audit-logs` | Recent security events |

Inventory paging uses a keyset cursor on `(created_at, id)` at full timestamp precision. The dashboard's create form sends one idempotency key per filled-in form, so a double submit or retried request can't create two instances.

## Dashboard

| Page | Contents |
|---|---|
| Sign-in and setup | Sign-in; first-admin setup when no admin exists; a message when the session ends |
| Overview | Cluster health with refresh, instance counts by state, recent operations |
| Instances | Search, state filter, paging, link to create |
| New instance | Name, OpenClaw version, resource profile |
| Instance | Desired and observed state, namespace, resources, operations; refreshes every 3 seconds while an operation runs |
| Cluster | Connection status and setup hint |
| Settings | Account, password change, security activity |

The CSRF token lives only in memory and is re-read from `/auth/me` after a reload. A 401 on any request returns the dashboard to sign-in. The layout works at 375 px wide.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `ENTRO_ALLOWED_ORIGINS` | `http://127.0.0.1:5173,http://localhost:5173` in development; required in production | Exact dashboard origins allowed to send mutations |
| `ENTRO_SECURE_COOKIES` | `true` when `NODE_ENV=production`, otherwise `false` | `Secure` and `__Host-` cookie; cannot be disabled in production |
| `ENTRO_SESSION_IDLE_MINUTES` | 120 | Idle timeout |
| `ENTRO_SESSION_MAX_MINUTES` | 720 | Absolute session lifetime |
| `ENTRO_RATE_LIMIT_PREFIX` | `entropanel:rl:` | Redis key prefix for rate-limit counters |

The API now needs `DATABASE_URL` and `REDIS_URL`.

## Tests

| Command | Covers |
|---|---|
| `pnpm test` | **9 auth unit tests:** hashing, rehash, malformed hashes, policy, tokens, setup codes, rate limiter. **4 configuration tests.** **25 API tests** on a throwaway database: deny-by-default; setup, including wrong code, weak password, Origin, single use and the CLI refusing once an admin exists; hashed storage; identical errors for unknown email and wrong password; per-account and per-address limits; failing closed without Redis; rotation and revocation; idle and absolute expiry; disabled users; `__Host-` cookies; CSRF token and Origin enforcement, including another session's token; body limit; idempotent create, conflicts and name clashes; paging, search and filters; organization scoping; runtime catalog; cluster health without leaked details; password change revoking other sessions; audit coverage, no secrets in the audit log, and the log being append-only. |
| `pnpm test:e2e` | **8 browser tests** against an isolated API and database: first-admin setup with a wrong and then a real code from the CLI; the cookie being HttpOnly and SameSite=Strict and invisible to page script; wrong-password feedback; cluster refresh and 375 px layout; stale state after a failed refresh; creating an instance and finding it in the inventory; returning to sign-in when the session ends; sign-out; security activity; the API refusing unauthenticated and cross-site requests. |

CI now starts PostgreSQL and Redis service containers, pinned to the same digests as `compose.yaml`, for both suites.

## Known limitations

- **No account recovery.** There is no "forgot password" and no second admin yet. If the only admin's password is lost, recovery needs direct database access. MFA and OIDC are planned before external onboarding (SPEC FR-01).
- **Client address.** Rate limiting uses the TCP peer address, and proxy headers are not trusted. Behind a reverse proxy, every client shares one address, so the per-address limit applies to all of them together; the per-account limit still works. Configuring trusted proxies is future work.
- **Login CSRF.** It is covered by the Origin check and `SameSite=Strict`. There is no separate pre-session token.
- **Instance actions.** Instances could only be created in M04. Start, stop, restart, resize, delete and retry were added in M05 ([record](m05-instance-lifecycle.md)).
- **Not yet built.** Audit log paging and the logs, metrics and access pages are later milestones.
- **Test database.** `pnpm test:e2e` leaves the `entropanel_e2e` database in place; it is recreated on the next run.
