import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** 256-bit random token, base64url. Used for session cookies. */
export function generateToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Only hashes of tokens and setup codes are stored. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * The CSRF token is derived from the session token, so it needs no storage and changes whenever
 * the session rotates. Only someone who can read the HttpOnly cookie, or an authenticated
 * same-origin response, can know it.
 */
export function csrfTokenFor(sessionToken: string): string {
  return createHash("sha256").update("entropanel-csrf\0").update(sessionToken).digest("base64url");
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

const SETUP_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** 20 characters from a 32-symbol alphabet (100 bits), grouped for reading: `ABCD-EFGH-JKLM-NPQR-STUV`. */
export function generateSetupCode(): string {
  const bytes = randomBytes(20);
  const chars = [...bytes].map((byte) => SETUP_ALPHABET[byte % 32]).join("");
  return chars.match(/.{4}/g)!.join("-");
}

/** Accepts lowercase and missing or extra separators. */
export function normalizeSetupCode(input: string): string {
  const chars = input.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return chars.match(/.{1,4}/g)?.join("-") ?? "";
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export function isValidEmail(email: string): boolean {
  return email.length >= 3 && email.length <= 254 && EMAIL.test(email);
}
