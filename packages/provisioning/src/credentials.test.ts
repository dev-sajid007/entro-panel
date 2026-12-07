import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { openclaw_2026_10_34 as runtime } from "../../openclaw-sdk/src/catalog.js";
import { credentialFingerprint, decryptCredential, encryptCredential, isPlausibleApiKey, loadCredentialKey } from "./credentials.js";

const key = loadCredentialKey({ ENTRO_CREDENTIAL_KEY: randomBytes(32).toString("base64"), ENTRO_CREDENTIAL_KEY_VERSION: "2026-12" })!;
const binding = { stagingId: "7d8f1c1e-0000-4000-8000-000000000001", instanceId: "3f2b8c1e-9d4a-4c6b-8e2f-1a7d5c9b0e34", logicalKey: "anthropic" };

describe("credential encryption", () => {
  it("round-trips with fresh nonces and never contains the plaintext", () => {
    const value = "sk-ant-test-value-123";
    const a = encryptCredential(key, value, binding);
    const b = encryptCredential(key, value, binding);
    expect(a.equals(b)).toBe(false);
    expect(a.includes(Buffer.from(value))).toBe(false);
    expect(decryptCredential(key, a, binding)).toBe(value);
    expect(key.version).toBe("2026-12");
  });

  it("refuses a ciphertext moved to another row, instance or provider, tampered with, or under another key", () => {
    const payload = encryptCredential(key, "sk-test-value-456", binding);
    for (const other of [
      { ...binding, stagingId: "7d8f1c1e-0000-4000-8000-000000000002" },
      { ...binding, instanceId: "00000000-0000-4000-8000-000000000000" },
      { ...binding, logicalKey: "openai" },
    ]) {
      expect(() => decryptCredential(key, payload, other)).toThrow();
    }
    const tampered = Buffer.from(payload);
    tampered[tampered.length - 1]! ^= 1;
    expect(() => decryptCredential(key, tampered, binding)).toThrow();
    const otherKey = loadCredentialKey({ ENTRO_CREDENTIAL_KEY: randomBytes(32).toString("base64") })!;
    expect(() => decryptCredential(otherKey, payload, binding)).toThrow();
  });

  it("requires a 32-byte base64 key, and treats a missing key as not configured", () => {
    expect(loadCredentialKey({})).toBeUndefined();
    expect(() => loadCredentialKey({ ENTRO_CREDENTIAL_KEY: randomBytes(16).toString("base64") })).toThrow();
    expect(() => loadCredentialKey({ ENTRO_CREDENTIAL_KEY: "not base64 at all!" })).toThrow();
  });

  it("fingerprints with the key, so equal values match only under the same key", () => {
    const other = loadCredentialKey({ ENTRO_CREDENTIAL_KEY: randomBytes(32).toString("base64") })!;
    expect(credentialFingerprint(key, "sk-a")).toBe(credentialFingerprint(key, "sk-a"));
    expect(credentialFingerprint(key, "sk-a")).not.toBe(credentialFingerprint(other, "sk-a"));
  });

  it("accepts plausible API keys only", () => {
    expect(isPlausibleApiKey("sk-ant-api03-abcdef")).toBe(true);
    for (const bad of ["short", "has space inside", "line\nbreak-here", "x".repeat(513), "ключ-ключ-ключ"]) expect(isPlausibleApiKey(bad)).toBe(false);
  });
});

describe("OpenClaw 2026.10.34 config commands", () => {
  it("defines DeepSeek with an env reference, sets the model with `models set` and validates last", () => {
    const commands = runtime.configCommands({ primaryModel: "deepseek/deepseek-chat", providers: ["openai", "deepseek"] });
    expect(commands.map((c) => c.slice(2, 4).join(" "))).toEqual(["config set", "config set", "models set", "config validate"]);
    expect(commands[0]).toContain("models.providers.deepseek");
    const provider = JSON.parse(commands[0]!.at(-1)!);
    expect(provider).toMatchObject({ baseUrl: "https://api.deepseek.com/v1", apiKey: { source: "env", id: "DEEPSEEK_API_KEY" } });
    expect(commands[1]!.slice(-2)).toEqual(["agents.defaults.modelPolicy.allow", JSON.stringify(["deepseek/*", "openai/*"])]);
    expect(commands[2]!.at(-1)).toBe("deepseek/deepseek-chat");
  });

  it("writes no custom provider for plugin providers and never puts a key in a command", () => {
    const commands = runtime.configCommands({ primaryModel: "anthropic/claude-sonnet-4-6", providers: ["anthropic"] });
    expect(commands).toHaveLength(3);
    expect(JSON.stringify(commands)).not.toMatch(/sk-|apiKey"\s*:\s*"/);
    expect(new Set(runtime.modelProviders.map((p) => p.envVar)).size).toBe(runtime.modelProviders.length);
  });
});
