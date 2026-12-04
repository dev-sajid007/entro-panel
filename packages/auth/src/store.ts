import type pg from "pg";
import { generateSetupCode, generateToken, hashToken, normalizeSetupCode } from "./tokens.js";

/** Single-organization MVP; matches the seed in migration 0002. */
export const DEFAULT_ORGANIZATION_ID = "00000000-0000-4000-8000-000000000001";

export interface UserRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly email: string;
  readonly passwordHash: string;
  readonly role: "PLATFORM_ADMIN";
  readonly status: "ACTIVE" | "DISABLED";
}

export interface SessionRecord {
  readonly sessionId: string;
  readonly userId: string;
  readonly organizationId: string;
  readonly email: string;
  readonly role: "PLATFORM_ADMIN";
  readonly expiresAt: Date;
}

export interface SessionPolicy {
  /** Inactivity timeout. */
  readonly idleMs: number;
  /** Hard limit from sign-in, regardless of activity. */
  readonly absoluteMs: number;
}

export const DEFAULT_SESSION_POLICY: SessionPolicy = { idleMs: 2 * 60 * 60_000, absoluteMs: 12 * 60 * 60_000 };

export interface ClientInfo {
  readonly ipAddress?: string | undefined;
  readonly userAgent?: string | undefined;
}

export interface AuditEntry {
  readonly organizationId?: string | undefined;
  readonly actor: string;
  readonly action: string;
  readonly outcome: "SUCCESS" | "FAILURE" | "DENIED";
  readonly targetType?: string;
  readonly targetId?: string;
  readonly ipAddress?: string | undefined;
  /** Identifiers and reason codes only. Never passwords, tokens or codes. */
  readonly metadata?: Record<string, string | number | boolean>;
}

export type SetupResult =
  | { readonly kind: "created"; readonly user: UserRecord }
  | { readonly kind: "invalid_code" }
  | { readonly kind: "already_set_up" };

export class SetupAlreadyCompleteError extends Error {
  override name = "SetupAlreadyCompleteError";
  constructor() {
    super("An admin account already exists. Setup codes can only be issued before the first admin is created.");
  }
}

// Serializes first-admin creation and setup-code issuance.
const SETUP_LOCK = 7_314_022;
// Refreshing last_seen_at on every request would write on every read; once a minute is enough.
const TOUCH_INTERVAL_MS = 60_000;

const USER_COLUMNS = `id, organization_id as "organizationId", email, password_hash as "passwordHash", role, status`;

function truncate(value: string | undefined, max: number) {
  return value === undefined ? null : value.slice(0, max);
}

export function createAuthStore(pool: pg.Pool, policy: SessionPolicy = DEFAULT_SESSION_POLICY) {
  return {
    policy,

    async userCount(): Promise<number> {
      const { rows } = await pool.query<{ n: number }>("select count(*)::int as n from users");
      return rows[0]!.n;
    },

    async findUserByEmail(email: string): Promise<UserRecord | undefined> {
      const { rows } = await pool.query<UserRecord>(`select ${USER_COLUMNS} from users where email = $1`, [email]);
      return rows[0];
    },

    async findUserById(id: string): Promise<UserRecord | undefined> {
      const { rows } = await pool.query<UserRecord>(`select ${USER_COLUMNS} from users where id = $1`, [id]);
      return rows[0];
    },

    /** Creates a session and returns the cookie token. The token is never stored, only its hash. */
    async createSession(userId: string, client: ClientInfo): Promise<{ token: string; sessionId: string; expiresAt: Date }> {
      const token = generateToken();
      const { rows } = await pool.query<{ id: string; expires_at: Date }>(
        `insert into sessions (user_id, token_hash, idle_expires_at, expires_at, ip_address, user_agent)
         values ($1, $2, now() + $3 * interval '1 millisecond', now() + $4 * interval '1 millisecond', $5, $6)
         returning id, expires_at`,
        [userId, hashToken(token), policy.idleMs, policy.absoluteMs, truncate(client.ipAddress, 64), truncate(client.userAgent, 256)],
      );
      return { token, sessionId: rows[0]!.id, expiresAt: rows[0]!.expires_at };
    },

    /** Resolves a cookie token to an active session of an active user, extending the idle timeout. */
    async resolveSession(token: string): Promise<SessionRecord | undefined> {
      const { rows } = await pool.query<SessionRecord & { lastSeenAt: Date; dbNow: Date }>(
        `select s.id as "sessionId", s.user_id as "userId", u.organization_id as "organizationId", u.email, u.role,
                s.expires_at as "expiresAt", s.last_seen_at as "lastSeenAt", now() as "dbNow"
           from sessions s join users u on u.id = s.user_id
          where s.token_hash = $1 and s.revoked_at is null and s.expires_at > now() and s.idle_expires_at > now()
            and u.status = 'ACTIVE'`,
        [hashToken(token)],
      );
      const row = rows[0];
      if (!row) return undefined;
      if (row.dbNow.getTime() - row.lastSeenAt.getTime() > TOUCH_INTERVAL_MS) {
        await pool.query(
          `update sessions set last_seen_at = now(), idle_expires_at = least(expires_at, now() + $2 * interval '1 millisecond')
            where id = $1`,
          [row.sessionId, policy.idleMs],
        );
      }
      return { sessionId: row.sessionId, userId: row.userId, organizationId: row.organizationId, email: row.email, role: row.role, expiresAt: row.expiresAt };
    },

    async revokeSession(sessionId: string): Promise<void> {
      await pool.query("update sessions set revoked_at = now() where id = $1 and revoked_at is null", [sessionId]);
    },

    /** Revokes by cookie token, used when a signed-in browser signs in again (session rotation). */
    async revokeSessionToken(token: string): Promise<void> {
      await pool.query("update sessions set revoked_at = now() where token_hash = $1 and revoked_at is null", [hashToken(token)]);
    },

    async revokeUserSessions(userId: string, exceptSessionId?: string): Promise<number> {
      const { rowCount } = await pool.query(
        "update sessions set revoked_at = now() where user_id = $1 and revoked_at is null and ($2::uuid is null or id <> $2::uuid)",
        [userId, exceptSessionId ?? null],
      );
      return rowCount ?? 0;
    },

    async recordLogin(userId: string): Promise<void> {
      await pool.query("update users set last_login_at = now() where id = $1", [userId]);
    },

    async updatePasswordHash(userId: string, passwordHash: string, options: { passwordChanged: boolean }): Promise<void> {
      await pool.query(
        `update users set password_hash = $2, updated_at = now(),
                password_changed_at = case when $3 then now() else password_changed_at end
          where id = $1`,
        [userId, passwordHash, options.passwordChanged],
      );
    },

    /** Issues a one-time setup code, replacing any unused ones. Refused once an admin exists. */
    async issueSetupCode(ttlMs: number): Promise<{ code: string; expiresAt: Date }> {
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query("select pg_advisory_xact_lock($1)", [SETUP_LOCK]);
        const { rows: users } = await client.query<{ n: number }>("select count(*)::int as n from users");
        if (users[0]!.n > 0) throw new SetupAlreadyCompleteError();
        await client.query("delete from setup_codes where used_at is null");
        const code = generateSetupCode();
        const { rows } = await client.query<{ expires_at: Date }>(
          "insert into setup_codes (code_hash, expires_at) values ($1, now() + $2 * interval '1 millisecond') returning expires_at",
          [hashToken(code), ttlMs],
        );
        await client.query("commit");
        return { code, expiresAt: rows[0]!.expires_at };
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    },

    /** Consumes a setup code and creates the first admin, atomically. */
    async completeSetup(input: { code: string; email: string; passwordHash: string }): Promise<SetupResult> {
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query("select pg_advisory_xact_lock($1)", [SETUP_LOCK]);
        const { rows: users } = await client.query<{ n: number }>("select count(*)::int as n from users");
        if (users[0]!.n > 0) {
          await client.query("rollback");
          return { kind: "already_set_up" };
        }
        const { rowCount } = await client.query(
          "update setup_codes set used_at = now() where code_hash = $1 and used_at is null and expires_at > now()",
          [hashToken(normalizeSetupCode(input.code))],
        );
        if (!rowCount) {
          await client.query("rollback");
          return { kind: "invalid_code" };
        }
        const { rows } = await client.query<UserRecord>(
          `insert into users (organization_id, email, password_hash) values ($1, $2, $3) returning ${USER_COLUMNS}`,
          [DEFAULT_ORGANIZATION_ID, input.email, input.passwordHash],
        );
        await client.query("commit");
        return { kind: "created", user: rows[0]! };
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    },

    async audit(entry: AuditEntry): Promise<void> {
      await pool.query(
        `insert into audit_logs (organization_id, actor, action, outcome, target_type, target_id, ip_address, metadata_json)
         values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          entry.organizationId ?? null,
          entry.actor,
          entry.action,
          entry.outcome,
          entry.targetType ?? null,
          entry.targetId ?? null,
          truncate(entry.ipAddress, 64),
          JSON.stringify(entry.metadata ?? {}),
        ],
      );
    },
  };
}

export type AuthStore = ReturnType<typeof createAuthStore>;
