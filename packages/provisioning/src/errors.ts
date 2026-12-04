/**
 * A provisioning failure with a stable code for operators and the UI.
 * `retryable` failures release the operation for another attempt; others fail it terminally.
 * Summaries must be safe to show and store: never include tokens, Secret data or raw API bodies.
 */
export class ProvisioningError extends Error {
  constructor(
    readonly code: string,
    readonly summary: string,
    readonly retryable: boolean,
  ) {
    super(`${code}: ${summary}`);
    this.name = "ProvisioningError";
  }
}

/** Another worker holds (or has taken over) the operation's lease; stop without writing anything. */
export class LeaseLostError extends Error {
  constructor(readonly operationId: string) {
    super(`Lease on operation ${operationId} was lost.`);
    this.name = "LeaseLostError";
  }
}

/** Same idempotency key, different request: SPEC 6.2 requires a conflict, not a replay. */
export class IdempotencyConflictError extends Error {
  constructor() {
    super("This idempotency key was already used with a different request.");
    this.name = "IdempotencyConflictError";
  }
}

export class SlugTakenError extends Error {
  constructor(readonly slug: string) {
    super(`An active instance named "${slug}" already exists.`);
    this.name = "SlugTakenError";
  }
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

/** Maps any thrown value to a ProvisioningError without leaking response bodies into stored summaries. */
export function classifyError(error: unknown): ProvisioningError {
  if (error instanceof ProvisioningError) return error;
  const status = (error as { code?: unknown })?.code;
  if (typeof status === "number" && status >= 100 && status < 600) {
    const retryable = status === 409 || status === 429 || status >= 500;
    const summary =
      status === 403
        ? "The Kubernetes API refused the request (403); check the worker's RBAC and admission policies."
        : status === 422
          ? "The Kubernetes API rejected an object as invalid (422)."
          : `The Kubernetes API returned HTTP ${status}.`;
    return new ProvisioningError(`KUBERNETES_${status}`, summary, retryable);
  }
  const name = error instanceof Error ? error.name : "Error";
  if (name === "NamespaceCollisionError") {
    return new ProvisioningError("NAMESPACE_COLLISION", "An unmanaged namespace with this instance's name exists.", false);
  }
  const network = (error as { code?: unknown })?.code;
  if (typeof network === "string" && /^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|UND_ERR)/.test(network)) {
    return new ProvisioningError("KUBERNETES_UNREACHABLE", "The Kubernetes API could not be reached.", true);
  }
  return new ProvisioningError("INTERNAL", `Unexpected ${name} during provisioning.`, true);
}

export class InstanceNotFoundError extends Error {
  constructor() {
    super("Instance not found.");
    this.name = "InstanceNotFoundError";
  }
}

export class OperationNotFoundError extends Error {
  constructor() {
    super("Operation not found.");
    this.name = "OperationNotFoundError";
  }
}

/** The requested action doesn't fit the instance's current state (e.g. starting a running instance). */
export class InvalidStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidStateError";
  }
}

/** One operation at a time per instance (SPEC 6.3: reject conflicting operations). */
export class OperationInProgressError extends Error {
  constructor() {
    super("Another operation is still running for this instance. Wait for it to finish.");
    this.name = "OperationInProgressError";
  }
}
