import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export function apiError(
  c: Context,
  status: ContentfulStatusCode,
  code: string,
  message: string,
  extra: { fields?: Record<string, string>; retryAfterSeconds?: number } = {},
) {
  if (extra.retryAfterSeconds !== undefined) c.header("Retry-After", String(extra.retryAfterSeconds));
  return c.json({ error: { code, message, ...extra } }, status);
}

/** Parses a JSON object body; returns undefined for anything else. */
export async function jsonObject(c: Context): Promise<Record<string, unknown> | undefined> {
  if (!c.req.header("Content-Type")?.toLowerCase().startsWith("application/json")) return undefined;
  try {
    const body: unknown = await c.req.json();
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function stringField(body: Record<string, unknown>, key: string, maxLength: number): string | undefined {
  const value = body[key];
  return typeof value === "string" && value.length <= maxLength ? value : undefined;
}
