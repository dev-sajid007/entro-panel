import { describe, expect, it } from "vitest";
import {
  checkPasswordPolicy,
  hashPassword,
  needsRehash,
  verifyPassword,
} from "./password.js";
import { createMemoryRateLimiter } from "./rate-limit.js";
import {
  csrfTokenFor,
  generateSetupCode,
  generateToken,
  hashToken,
  isValidEmail,
  normalizeEmail,
  normalizeSetupCode,
  safeEqual,
} from "./tokens.js";

const FAST = { memoryKiB: 1024, passes: 1, parallelism: 1 };

describe("password hashing", () => {
  it("produces salted Argon2id PHC strings that verify only the right password", async () => {
    const first = await hashPassword("correct horse battery", FAST);
    const second = await hashPassword("correct horse battery", FAST);
    expect(first).toMatch(/^\$argon2id\$v=19\$m=1024,t=1,p=1\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/);
    expect(first).not.toBe(second);
    expect(await verifyPassword("correct horse battery", first)).toBe(true);
    expect(await verifyPassword("correct horse batterY", first)).toBe(false);
  });

  it("uses the OWASP baseline by default and flags weaker hashes for rehash", async () => {
    const strong = await hashPassword("a long enough password");
    expect(strong).toContain("$m=19456,t=2,p=1$");
    expect(needsRehash(strong)).toBe(false);
    expect(needsRehash(await hashPassword("a long enough password", FAST))).toBe(true);
  });

  it("rejects malformed, other-algorithm or resource-exhausting hashes without throwing", async () => {
    const valid = await hashPassword("a long enough password", FAST);
    for (const encoded of [
      "",
      "plaintext",
      valid.replace("argon2id", "argon2i"),
      valid.replace("m=1024", "m=99999999"),
      valid.replace(/\$[^$]+$/, "$AAAA"),
    ]) {
      expect(await verifyPassword("a long enough password", encoded)).toBe(false);
    }
  });

  it("enforces length and refuses passwords containing the email name", () => {
    expect(checkPasswordPolicy("short")).toBe("too_short");
    expect(checkPasswordPolicy("x".repeat(129))).toBe("too_long");
    expect(checkPasswordPolicy("my-operator-password", "operator@example.com")).toBe("contains_email");
    expect(checkPasswordPolicy("twelve chars ok")).toBeUndefined();
    // Length is counted in characters, not UTF-16 units.
    expect(checkPasswordPolicy("🔑".repeat(12))).toBeUndefined();
  });
});

describe("tokens", () => {
  it("generates distinct 256-bit tokens and stores only hashes", () => {
    const token = generateToken();
    expect(Buffer.from(token, "base64url")).toHaveLength(32);
    expect(generateToken()).not.toBe(token);
    expect(hashToken(token)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken(token)).not.toContain(token);
  });

  it("derives a stable CSRF token per session that differs from the session token", () => {
    const token = generateToken();
    expect(csrfTokenFor(token)).toBe(csrfTokenFor(token));
    expect(csrfTokenFor(token)).not.toBe(csrfTokenFor(generateToken()));
    expect(csrfTokenFor(token)).not.toBe(token);
    expect(safeEqual(csrfTokenFor(token), csrfTokenFor(token))).toBe(true);
    expect(safeEqual(csrfTokenFor(token), "")).toBe(false);
  });

  it("formats setup codes for reading and accepts sloppy input", () => {
    const code = generateSetupCode();
    expect(code).toMatch(/^([A-HJ-NP-Z2-9]{4}-){4}[A-HJ-NP-Z2-9]{4}$/);
    expect(normalizeSetupCode(` ${code.toLowerCase().replaceAll("-", " ")} `)).toBe(code);
  });

  it("normalizes and validates email addresses", () => {
    expect(normalizeEmail("  Admin@Example.COM ")).toBe("admin@example.com");
    expect(isValidEmail("admin@example.com")).toBe(true);
    expect(isValidEmail("admin@localhost")).toBe(false);
    expect(isValidEmail("a b@example.com")).toBe(false);
  });
});

describe("memory rate limiter", () => {
  it("allows up to the limit per window, then reports the wait", async () => {
    let now = 0;
    const limiter = createMemoryRateLimiter(() => now);
    for (let i = 0; i < 3; i++) expect((await limiter.hit("k", 3, 1000)).allowed).toBe(true);
    const blocked = await limiter.hit("k", 3, 1000);
    expect(blocked).toMatchObject({ allowed: false, count: 4, retryAfterMs: 1000 });
    expect((await limiter.peek("k", 3)).allowed).toBe(false);
    now = 1001;
    expect((await limiter.hit("k", 3, 1000)).allowed).toBe(true);
    await limiter.reset("k");
    expect((await limiter.peek("k", 3)).count).toBe(0);
  });
});
