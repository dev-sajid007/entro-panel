import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import {
  checkPasswordPolicy,
  dummyPasswordHash,
  hashPassword,
  needsRehash,
  PASSWORD_PROBLEM_MESSAGES,
  verifyPassword,
} from "../../../../packages/auth/src/password.js";
import type { RateLimiter, RateLimitResult } from "../../../../packages/auth/src/rate-limit.js";
import type { AuthStore, UserRecord } from "../../../../packages/auth/src/store.js";
import { csrfTokenFor, hashToken, isValidEmail, normalizeEmail } from "../../../../packages/auth/src/tokens.js";
import type { AppEnv } from "../app.js";
import type { ApiConfig } from "../config.js";
import { apiError, jsonObject, stringField } from "../http.js";

const WINDOW_MS = 15 * 60_000;
/** Attempts per client address, successful or not, across all accounts. */
const LOGIN_PER_IP = 30;
/** Failed attempts per account before sign-in is paused for the rest of the window. */
const LOGIN_FAILURES_PER_ACCOUNT = 5;
const SETUP_PER_IP = 10;
const PASSWORD_CHANGES_PER_USER = 5;
const MAX_PASSWORD_INPUT = 1024;

interface AuthRouteDeps {
  readonly auth: AuthStore;
  readonly rateLimiter: RateLimiter;
  readonly config: ApiConfig;
  readonly cookieName: string;
  readonly log: (event: Record<string, unknown>) => void;
}

type C = Context<AppEnv>;

export function registerAuthRoutes(app: Hono<AppEnv>, deps: AuthRouteDeps) {
  const { auth, rateLimiter, config, cookieName } = deps;

  function setSessionCookie(c: C, token: string) {
    setCookie(c, cookieName, token, {
      httpOnly: true,
      secure: config.secureCookies,
      sameSite: "Strict",
      path: "/",
      maxAge: Math.floor(config.session.absoluteMs / 1000),
    });
  }

  function clearSessionCookie(c: C) {
    deleteCookie(c, cookieName, { path: "/", secure: config.secureCookies });
  }

  function sessionPayload(user: Pick<UserRecord, "id" | "email" | "role">, token: string, expiresAt: Date) {
    return {
      data: {
        user: { id: user.id, email: user.email, role: user.role },
        csrfToken: csrfTokenFor(token),
        expiresAt: expiresAt.toISOString(),
      },
    };
  }

  function client(c: C) {
    return { ipAddress: c.get("clientIp"), userAgent: c.req.header("User-Agent") };
  }

  function tooMany(c: C, result: RateLimitResult) {
    return apiError(c, 429, "RATE_LIMITED", "Too many attempts. Wait a few minutes and try again.", {
      retryAfterSeconds: Math.max(1, Math.ceil(result.retryAfterMs / 1000)),
    });
  }

  /** Rate limiting fails closed: without Redis, sign-in is unavailable rather than unlimited. */
  function limiterUnavailable(c: C) {
    deps.log({ msg: "rate limiter unavailable", path: c.req.path });
    return apiError(c, 503, "UNAVAILABLE", "Sign-in is temporarily unavailable. Try again shortly.");
  }

  /** Starts a fresh session, revoking the one this browser presented (session rotation). */
  async function startSession(c: C, user: UserRecord) {
    const previous = getCookie(c, cookieName);
    if (previous) await auth.revokeSessionToken(previous);
    const session = await auth.createSession(user.id, client(c));
    setSessionCookie(c, session.token);
    return session;
  }

  app.get("/api/v1/setup/status", async (c) => c.json({ data: { setupRequired: (await auth.userCount()) === 0 } }));

  app.post("/api/v1/setup", async (c) => {
    const ip = c.get("clientIp");
    try {
      const limit = await rateLimiter.hit(`setup:ip:${ip}`, SETUP_PER_IP, WINDOW_MS);
      if (!limit.allowed) return tooMany(c, limit);
    } catch {
      return limiterUnavailable(c);
    }
    const body = await jsonObject(c);
    const code = body && stringField(body, "setupCode", 64);
    const rawEmail = body && stringField(body, "email", 254);
    const password = body && stringField(body, "password", MAX_PASSWORD_INPUT);
    if (code === undefined || rawEmail === undefined || password === undefined) {
      return apiError(c, 400, "INVALID_REQUEST", "Setup code, email and password are required.");
    }
    if ((await auth.userCount()) > 0) return apiError(c, 409, "SETUP_COMPLETE", "An admin account already exists. Sign in instead.");

    const email = normalizeEmail(rawEmail);
    const fields: Record<string, string> = {};
    if (!isValidEmail(email)) fields.email = "Enter a valid email address.";
    const problem = checkPasswordPolicy(password, email);
    if (problem) fields.password = PASSWORD_PROBLEM_MESSAGES[problem];
    if (!code.trim()) fields.setupCode = "Enter the setup code from the server.";
    if (Object.keys(fields).length) return apiError(c, 400, "INVALID_REQUEST", "Check the highlighted fields.", { fields });

    const result = await auth.completeSetup({ code, email, passwordHash: await hashPassword(password) });
    if (result.kind === "already_set_up") return apiError(c, 409, "SETUP_COMPLETE", "An admin account already exists. Sign in instead.");
    if (result.kind === "invalid_code") {
      await auth.audit({ actor: "anonymous", action: "admin.setup", outcome: "FAILURE", ipAddress: ip, metadata: { reason: "invalid_code" } });
      return apiError(c, 400, "INVALID_SETUP_CODE", "That setup code is wrong, used or expired. Generate a new one on the server.", {
        fields: { setupCode: "Setup code is wrong, used or expired." },
      });
    }
    const { user } = result;
    const session = await startSession(c, user);
    await auth.recordLogin(user.id);
    await auth.audit({
      organizationId: user.organizationId,
      actor: `user:${user.id}`,
      action: "admin.setup",
      outcome: "SUCCESS",
      targetType: "user",
      targetId: user.id,
      ipAddress: ip,
    });
    return c.json(sessionPayload(user, session.token, session.expiresAt), 201);
  });

  app.post("/api/v1/auth/login", async (c) => {
    const body = await jsonObject(c);
    const rawEmail = body && stringField(body, "email", 254);
    const password = body && stringField(body, "password", MAX_PASSWORD_INPUT);
    if (!rawEmail || !password) return apiError(c, 400, "INVALID_REQUEST", "Email and password are required.");

    const email = normalizeEmail(rawEmail);
    const ip = c.get("clientIp");
    // Hash the email in limiter keys and audit metadata, so failed attempts don't store typed addresses.
    const emailHash = hashToken(email).slice(0, 16);
    const accountKey = `login:account:${emailHash}`;
    try {
      const byIp = await rateLimiter.hit(`login:ip:${ip}`, LOGIN_PER_IP, WINDOW_MS);
      const byAccount = byIp.allowed ? await rateLimiter.peek(accountKey, LOGIN_FAILURES_PER_ACCOUNT) : byIp;
      if (!byIp.allowed || !byAccount.allowed) {
        await auth.audit({
          actor: "anonymous",
          action: "auth.login",
          outcome: "DENIED",
          ipAddress: ip,
          metadata: { reason: byIp.allowed ? "account_rate_limited" : "ip_rate_limited", emailHash },
        });
        return tooMany(c, byIp.allowed ? byAccount : byIp);
      }
    } catch {
      return limiterUnavailable(c);
    }

    const user = await auth.findUserByEmail(email);
    // Unknown users still cost one hash, so timing doesn't reveal which emails have accounts.
    const passwordOk = await verifyPassword(password, user?.passwordHash ?? (await dummyPasswordHash()));
    if (!user || !passwordOk || user.status !== "ACTIVE") {
      await rateLimiter.hit(accountKey, LOGIN_FAILURES_PER_ACCOUNT, WINDOW_MS).catch(() => undefined);
      await auth.audit({
        organizationId: user?.organizationId,
        actor: user ? `user:${user.id}` : "anonymous",
        action: "auth.login",
        outcome: "FAILURE",
        ipAddress: ip,
        metadata: { reason: !user ? "unknown_user" : !passwordOk ? "wrong_password" : "disabled", emailHash },
      });
      return apiError(c, 401, "INVALID_CREDENTIALS", "Email or password is incorrect.");
    }

    await rateLimiter.reset(accountKey).catch(() => undefined);
    const session = await startSession(c, user);
    if (needsRehash(user.passwordHash)) {
      await auth.updatePasswordHash(user.id, await hashPassword(password), { passwordChanged: false });
    }
    await auth.recordLogin(user.id);
    await auth.audit({ organizationId: user.organizationId, actor: `user:${user.id}`, action: "auth.login", outcome: "SUCCESS", ipAddress: ip });
    return c.json(sessionPayload(user, session.token, session.expiresAt));
  });

  app.post("/api/v1/auth/logout", async (c) => {
    const session = c.get("session");
    if (session) {
      await auth.revokeSession(session.sessionId);
      await auth.audit({
        organizationId: session.organizationId,
        actor: `user:${session.userId}`,
        action: "auth.logout",
        outcome: "SUCCESS",
        ipAddress: c.get("clientIp"),
      });
    }
    clearSessionCookie(c);
    return c.body(null, 204);
  });

  app.get("/api/v1/auth/me", (c) => {
    const session = c.get("session")!;
    return c.json(sessionPayload({ id: session.userId, email: session.email, role: session.role }, c.get("sessionToken")!, session.expiresAt));
  });

  app.post("/api/v1/auth/password", async (c) => {
    const session = c.get("session")!;
    const ip = c.get("clientIp");
    try {
      const limit = await rateLimiter.hit(`password:user:${session.userId}`, PASSWORD_CHANGES_PER_USER, WINDOW_MS);
      if (!limit.allowed) return tooMany(c, limit);
    } catch {
      return limiterUnavailable(c);
    }
    const body = await jsonObject(c);
    const current = body && stringField(body, "currentPassword", MAX_PASSWORD_INPUT);
    const next = body && stringField(body, "newPassword", MAX_PASSWORD_INPUT);
    if (current === undefined || next === undefined) {
      return apiError(c, 400, "INVALID_REQUEST", "Current and new passwords are required.");
    }
    const user = await auth.findUserById(session.userId);
    if (!user || !(await verifyPassword(current, user.passwordHash))) {
      await auth.audit({
        organizationId: session.organizationId,
        actor: `user:${session.userId}`,
        action: "auth.password_change",
        outcome: "FAILURE",
        ipAddress: ip,
        metadata: { reason: "wrong_password" },
      });
      return apiError(c, 400, "INVALID_REQUEST", "Check the highlighted fields.", {
        fields: { currentPassword: "Current password is incorrect." },
      });
    }
    const problem = checkPasswordPolicy(next, user.email) ?? (next === current ? "unchanged" : undefined);
    if (problem) {
      const message = problem === "unchanged" ? "Choose a password you haven't just used." : PASSWORD_PROBLEM_MESSAGES[problem];
      return apiError(c, 400, "INVALID_REQUEST", "Check the highlighted fields.", { fields: { newPassword: message } });
    }

    await auth.updatePasswordHash(user.id, await hashPassword(next), { passwordChanged: true });
    // Sign out everywhere, then give this browser a fresh session.
    const revoked = await auth.revokeUserSessions(user.id);
    const fresh = await auth.createSession(user.id, client(c));
    setSessionCookie(c, fresh.token);
    await auth.audit({
      organizationId: user.organizationId,
      actor: `user:${user.id}`,
      action: "auth.password_change",
      outcome: "SUCCESS",
      ipAddress: ip,
      metadata: { sessionsRevoked: revoked },
    });
    return c.json(sessionPayload(user, fresh.token, fresh.expiresAt));
  });
}
