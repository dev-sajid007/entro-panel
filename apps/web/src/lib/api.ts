import type { z } from "zod";
import { apiErrorBody } from "../../../../packages/shared/src/api.js";

/** An error response from the EntroPanel API, with field messages when the server sent them. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fields: Record<string, string> = {},
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

let csrfToken: string | undefined;
let onUnauthenticated: (() => void) | undefined;

/** The CSRF token lives only in memory; it is re-read from /auth/me after a reload. */
export function setCsrfToken(token: string | undefined) {
  csrfToken = token;
}

export function setUnauthenticatedHandler(handler: () => void) {
  onUnauthenticated = handler;
}

interface RequestOptions {
  readonly method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  readonly body?: unknown;
  readonly signal?: AbortSignal | undefined;
  readonly idempotencyKey?: string;
  /** Don't treat a 401 as an expired session (used by the sign-in and session checks). */
  readonly expectUnauthenticated?: boolean;
  /** Validate the whole body (for responses with `meta`) instead of unwrapping `data`. */
  readonly envelope?: boolean;
}

export async function api<T extends z.ZodType>(path: string, schema: T, options: RequestOptions = {}): Promise<z.infer<T>> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (method !== "GET" && csrfToken) headers["X-CSRF-Token"] = csrfToken;
  if (options.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;

  let response: Response;
  try {
    response = await fetch(`/api/v1${path}`, {
      method,
      headers,
      credentials: "same-origin",
      signal: options.signal ?? null,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ApiError(0, "NETWORK", "Can't reach the EntroPanel API. Check that it is running.");
  }

  if (response.status === 204) return schema.parse(undefined);
  const payload: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const parsed = apiErrorBody.safeParse(payload);
    const error = parsed.success
      ? new ApiError(response.status, parsed.data.error.code, parsed.data.error.message, parsed.data.error.fields, parsed.data.error.retryAfterSeconds)
      : new ApiError(response.status, "UNKNOWN", "The API returned an unexpected error.");
    if (response.status === 401 && !options.expectUnauthenticated) onUnauthenticated?.();
    throw error;
  }
  return schema.parse(options.envelope ? payload : (payload as { data?: unknown } | undefined)?.data);
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  return "Something went wrong. Try again.";
}

export interface ServerEvent {
  readonly event: string;
  readonly data: string;
}

/**
 * Opens a server-sent event stream with fetch rather than EventSource, so error responses keep
 * their message, nothing reconnects on its own, and the caller can stop it with `signal`.
 * Resolves when the stream ends.
 */
export async function streamEvents(path: string, signal: AbortSignal, onEvent: (event: ServerEvent) => void): Promise<void> {
  let response: Response;
  try {
    response = await fetch(`/api/v1${path}`, { headers: { Accept: "text/event-stream" }, credentials: "same-origin", signal });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ApiError(0, "NETWORK", "Can't reach the EntroPanel API. Check that it is running.");
  }
  if (!response.ok || !response.body) {
    const payload: unknown = await response.json().catch(() => undefined);
    const parsed = apiErrorBody.safeParse(payload);
    if (response.status === 401) onUnauthenticated?.();
    throw parsed.success
      ? new ApiError(response.status, parsed.data.error.code, parsed.data.error.message, parsed.data.error.fields, parsed.data.error.retryAfterSeconds)
      : new ApiError(response.status, "UNKNOWN", "The API returned an unexpected error.");
  }

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value.replaceAll("\r\n", "\n");
    let boundary: number;
    while ((boundary = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      let event = "message";
      const data: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const content = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "event") event = content;
        else if (field === "data") data.push(content);
      }
      if (data.length) onEvent({ event, data: data.join("\n") });
    }
  }
}
