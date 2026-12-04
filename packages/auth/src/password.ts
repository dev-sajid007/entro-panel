import { argon2, randomBytes, timingSafeEqual, type Argon2Parameters } from "node:crypto";

/**
 * Argon2id via Node's built-in implementation (Node 24.7+), stored as a PHC string so the
 * parameters can be raised later without invalidating existing hashes.
 * Defaults follow the OWASP Password Storage Cheat Sheet: 19 MiB memory, 2 passes, 1 lane.
 */
export interface Argon2Settings {
  readonly memoryKiB: number;
  readonly passes: number;
  readonly parallelism: number;
}

export const DEFAULT_ARGON2: Argon2Settings = { memoryKiB: 19_456, passes: 2, parallelism: 1 };
const SALT_BYTES = 16;
const TAG_BYTES = 32;

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

function derive(password: string, salt: Buffer, settings: Argon2Settings, tagLength: number): Promise<Buffer> {
  const parameters: Argon2Parameters = {
    message: password,
    nonce: salt,
    parallelism: settings.parallelism,
    tagLength,
    memory: settings.memoryKiB,
    passes: settings.passes,
  };
  return new Promise((resolve, reject) => {
    argon2("argon2id", parameters, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

const b64 = (buffer: Buffer) => buffer.toString("base64").replace(/=+$/, "");

export async function hashPassword(password: string, settings: Argon2Settings = DEFAULT_ARGON2): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const tag = await derive(password, salt, settings, TAG_BYTES);
  return `$argon2id$v=19$m=${settings.memoryKiB},t=${settings.passes},p=${settings.parallelism}$${b64(salt)}$${b64(tag)}`;
}

const PHC = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

/** Constant-time comparison. Malformed or unsupported hashes never verify. */
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const match = PHC.exec(encoded);
  if (!match) return false;
  const [, m, t, p, saltText, tagText] = match;
  const settings = { memoryKiB: Number(m), passes: Number(t), parallelism: Number(p) };
  // Refuse absurd parameters from a tampered row instead of exhausting memory.
  if (settings.memoryKiB > 1_048_576 || settings.passes > 20 || settings.parallelism > 16) return false;
  const salt = Buffer.from(saltText!, "base64");
  const expected = Buffer.from(tagText!, "base64");
  if (salt.length < 8 || expected.length < 16) return false;
  const actual = await derive(password, salt, settings, expected.length);
  return timingSafeEqual(actual, expected);
}

/** True when a stored hash uses weaker settings than the current defaults and should be replaced after login. */
export function needsRehash(encoded: string, settings: Argon2Settings = DEFAULT_ARGON2): boolean {
  const match = PHC.exec(encoded);
  if (!match) return true;
  return Number(match[1]) < settings.memoryKiB || Number(match[2]) < settings.passes;
}

/**
 * A real hash of a random secret. Verifying against it when a user does not exist keeps the
 * response time for unknown emails close to that of wrong passwords.
 */
let dummyHash: Promise<string> | undefined;
export function dummyPasswordHash(): Promise<string> {
  dummyHash ??= hashPassword(randomBytes(32).toString("base64"));
  return dummyHash;
}

export type PasswordProblem = "too_short" | "too_long" | "contains_email";

export function checkPasswordPolicy(password: string, email?: string): PasswordProblem | undefined {
  const length = [...password].length;
  if (length < PASSWORD_MIN_LENGTH) return "too_short";
  if (length > PASSWORD_MAX_LENGTH) return "too_long";
  const local = email?.split("@")[0]?.toLowerCase();
  if (local && local.length >= 4 && password.toLowerCase().includes(local)) return "contains_email";
  return undefined;
}

export const PASSWORD_PROBLEM_MESSAGES: Record<PasswordProblem, string> = {
  too_short: `Use at least ${PASSWORD_MIN_LENGTH} characters.`,
  too_long: `Use at most ${PASSWORD_MAX_LENGTH} characters.`,
  contains_email: "Don't include your email name in the password.",
};
