import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

/**
 * Encryption for the short-lived API-to-worker credential hand-off (SPEC §7 `credential_staging`).
 * AES-256-GCM with a random 96-bit nonce; the staging row id, instance id and provider are bound
 * as associated data, so a ciphertext can't be replayed into another row, instance or provider.
 * Payload layout: nonce (12) | tag (16) | ciphertext.
 */
export interface CredentialKey {
  readonly version: string;
  readonly key: Buffer;
}

export class CredentialKeyMissingError extends Error {
  constructor() {
    super("ENTRO_CREDENTIAL_KEY is not set, so provider credentials can't be accepted.");
    this.name = "CredentialKeyMissingError";
  }
}

/**
 * Reads ENTRO_CREDENTIAL_KEY: base64 of exactly 32 random bytes (`openssl rand -base64 32`).
 * ENTRO_CREDENTIAL_KEY_VERSION labels it (default "1") so a rotated key can be told apart.
 */
export function loadCredentialKey(env: NodeJS.ProcessEnv = process.env): CredentialKey | undefined {
  const raw = env.ENTRO_CREDENTIAL_KEY?.trim();
  if (!raw) return undefined;
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32 || key.toString("base64") !== raw) {
    throw new Error("ENTRO_CREDENTIAL_KEY must be base64 of exactly 32 bytes.");
  }
  const version = env.ENTRO_CREDENTIAL_KEY_VERSION?.trim() || "1";
  if (!/^[A-Za-z0-9._-]{1,32}$/.test(version)) throw new Error("ENTRO_CREDENTIAL_KEY_VERSION is invalid.");
  return { version, key };
}

function aad(stagingId: string, instanceId: string, logicalKey: string): Buffer {
  return Buffer.from(`entropanel-credential\0${stagingId}\0${instanceId}\0${logicalKey}`);
}

export function encryptCredential(key: CredentialKey, value: string, binding: { stagingId: string; instanceId: string; logicalKey: string }): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key.key, nonce);
  cipher.setAAD(aad(binding.stagingId, binding.instanceId, binding.logicalKey));
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
}

export function decryptCredential(key: CredentialKey, payload: Buffer, binding: { stagingId: string; instanceId: string; logicalKey: string }): string {
  if (payload.length < 29) throw new Error("Credential payload is truncated.");
  const decipher = createDecipheriv("aes-256-gcm", key.key, payload.subarray(0, 12));
  decipher.setAAD(aad(binding.stagingId, binding.instanceId, binding.logicalKey));
  decipher.setAuthTag(payload.subarray(12, 28));
  return Buffer.concat([decipher.update(payload.subarray(28)), decipher.final()]).toString("utf8");
}

/** Keyed fingerprint for idempotency hashes, so the database never holds an unkeyed hash of a credential. */
export function credentialFingerprint(key: CredentialKey, value: string): string {
  return createHmac("sha256", key.key).update("entropanel-credential-fingerprint\0").update(value).digest("hex");
}

/** API keys: 8–512 printable ASCII characters without spaces. Nothing about the value is echoed back. */
export function isPlausibleApiKey(value: string): boolean {
  return /^[\x21-\x7e]{8,512}$/.test(value);
}
