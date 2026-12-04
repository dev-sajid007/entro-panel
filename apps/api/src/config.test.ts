import { describe, expect, it } from "vitest";
import { DEFAULT_SESSION_POLICY } from "../../../packages/auth/src/store.js";
import { DEV_ORIGINS, loadApiConfig, sessionCookieName } from "./config.js";

describe("API configuration", () => {
  it("defaults to loopback dev origins, plain cookies and the default session lengths", () => {
    const config = loadApiConfig({});
    expect(config).toEqual({ allowedOrigins: [...DEV_ORIGINS], secureCookies: false, session: DEFAULT_SESSION_POLICY });
    expect(config.session.idleMs).toBe(2 * 60 * 60_000);
    expect(sessionCookieName(config)).toBe("entro_session");
  });

  it("reads session lengths in minutes", () => {
    const config = loadApiConfig({ ENTRO_SESSION_IDLE_MINUTES: "30", ENTRO_SESSION_MAX_MINUTES: "480" });
    expect(config.session).toEqual({ idleMs: 30 * 60_000, absoluteMs: 480 * 60_000 });
    expect(() => loadApiConfig({ ENTRO_SESSION_IDLE_MINUTES: "600", ENTRO_SESSION_MAX_MINUTES: "60" })).toThrow();
    expect(() => loadApiConfig({ ENTRO_SESSION_IDLE_MINUTES: "0" })).toThrow();
    expect(() => loadApiConfig({ ENTRO_SESSION_IDLE_MINUTES: "1.5" })).toThrow();
  });

  it("requires explicit origins and secure cookies in production", () => {
    expect(() => loadApiConfig({ NODE_ENV: "production" })).toThrow(/ENTRO_ALLOWED_ORIGINS/);
    const config = loadApiConfig({ NODE_ENV: "production", ENTRO_ALLOWED_ORIGINS: "https://panel.example.com" });
    expect(config.secureCookies).toBe(true);
    expect(sessionCookieName(config)).toBe("__Host-entro_session");
    expect(() =>
      loadApiConfig({ NODE_ENV: "production", ENTRO_ALLOWED_ORIGINS: "https://panel.example.com", ENTRO_SECURE_COOKIES: "false" }),
    ).toThrow();
  });

  it("accepts only bare origins", () => {
    expect(() => loadApiConfig({ ENTRO_ALLOWED_ORIGINS: "https://panel.example.com/" })).toThrow();
    expect(() => loadApiConfig({ ENTRO_ALLOWED_ORIGINS: "*" })).toThrow();
    expect(loadApiConfig({ ENTRO_ALLOWED_ORIGINS: "https://a.example, https://b.example" }).allowedOrigins).toEqual([
      "https://a.example",
      "https://b.example",
    ]);
  });
});
