import { describe, expect, it } from "vitest";
import { openclaw_2026_10_34 } from "../../openclaw-sdk/src/catalog.js";
import { resourceProfiles } from "../../kubernetes/src/templates/profiles.js";
import { requestHash, slugFromName, validateCreateRequest, type CreateInstanceRequest } from "./create.js";
import {
  CREATE_STAGES,
  MAX_ATTEMPTS,
  retryDelayMs,
  runOperation,
  type ClaimedOperation,
  type FinalState,
  type InstanceRuntime,
  type OperationParams,
  type OperationContext,
  type OperationStore,
} from "./engine.js";
import { classifyError, LeaseLostError, ProvisioningError } from "./errors.js";

const OP = "op-1";
const INSTANCE = "3f2b8c1e-9d4a-4c6b-8e2f-1a7d5c9b0e34";

interface OpRow {
  status: "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
  stage: string | null;
  attemptCount: number;
  leaseOwner: string | null;
  leaseValid: boolean;
  errorCode: string | null;
  type: string;
  params: OperationParams;
}

/** In-memory store with the same claim and fencing rules as the PostgreSQL store. */
function fakeStore(initial: Partial<OpRow> = {}, context: Partial<OperationContext> = {}) {
  const op: OpRow = { status: "QUEUED", stage: null, attemptCount: 0, leaseOwner: null, leaseValid: false, errorCode: null, type: "CREATE", params: {}, ...initial };
  const instance = { observed: "PENDING", initializedAt: null as Date | null, final: undefined as FinalState | undefined, ...context };
  const log: string[] = [];
  const fence = (owner: string) => {
    if (op.status !== "RUNNING" || op.leaseOwner !== owner || !op.leaseValid) throw new LeaseLostError(OP);
  };
  const store: OperationStore = {
    async claim(id, owner) {
      if (id !== OP) return undefined;
      const claimable = op.status === "QUEUED" || (op.status === "RUNNING" && !op.leaseValid);
      if (!claimable) return undefined;
      Object.assign(op, { status: "RUNNING", leaseOwner: owner, leaseValid: true, attemptCount: op.attemptCount + 1 });
      return { id, instanceId: INSTANCE, type: op.type, stage: op.stage, targetGeneration: 1, attemptCount: op.attemptCount, params: op.params } satisfies ClaimedOperation;
    },
    async loadContext() {
      return {
        instanceId: INSTANCE,
        desiredState: "RUNNING",
        generation: 1,
        runtime: openclaw_2026_10_34,
        profile: resourceProfiles.small,
        ...context,
        initializedAt: instance.initializedAt,
      };
    },
    async enterStage(_id, owner, stage) {
      fence(owner);
      op.stage = stage;
      log.push(`stage:${stage}`);
    },
    async heartbeat(_id, owner) {
      fence(owner);
    },
    async setObservedState(_id, owner, state) {
      fence(owner);
      instance.observed = state;
      log.push(`observed:${state}`);
    },
    async markInitialized(_id, owner) {
      fence(owner);
      instance.initializedAt ??= new Date();
      log.push("initialized");
    },
    async loadConfiguration(operation) {
      log.push("load-configuration");
      return {
        revision: operation.params.configRevision ?? 1,
        config: { primaryModel: "anthropic/claude-sonnet-4-6", providers: ["anthropic"] },
        set: { ANTHROPIC_API_KEY: "test-value-not-a-key" },
        remove: [],
      };
    },
    async succeed(_id, owner, final) {
      fence(owner);
      Object.assign(op, { status: "SUCCEEDED", stage: "done", leaseOwner: null, leaseValid: false });
      instance.observed = final.observedState;
      instance.final = final;
    },
    async releaseForRetry(_id, owner, error) {
      fence(owner);
      Object.assign(op, { leaseOwner: null, leaseValid: false, errorCode: error.code });
    },
    async fail(_id, owner, error) {
      fence(owner);
      Object.assign(op, { status: "FAILED", leaseOwner: null, leaseValid: false, errorCode: error.code });
      instance.observed = "FAILED";
    },
    async cancel(_id, owner) {
      fence(owner);
      Object.assign(op, { status: "CANCELLED", leaseOwner: null, leaseValid: false, errorCode: "CANCELLED" });
    },
  };
  return { store, op, instance, log, expireLease: () => (op.leaseValid = false) };
}

/** Runtime calls, named by what they do on the cluster. */
type Call =
  | "baseline" | "secret" | "init" | "gateway" | "gateway-stopped" | "health" | "scale-down" | "wait-stopped" | "retain" | "purge"
  | "credentials" | "config";
type Failure = Partial<Record<Call, unknown>>;

function fakeRuntime(fail: Failure = {}, onStage?: (stage: Call) => void) {
  const calls: Call[] = [];
  const step = async (stage: Call, heartbeat?: () => Promise<void>) => {
    calls.push(stage);
    onStage?.(stage);
    await heartbeat?.();
    if (fail[stage]) throw fail[stage];
  };
  const runtime: InstanceRuntime = {
    provisionBaseline: () => step("baseline"),
    ensureSecret: () => step("secret"),
    initialize: (_c, hb) => step("init", hb),
    deployGateway: (_c, hb) => step("gateway", hb),
    applyStoppedGateway: () => step("gateway-stopped"),
    verifyHealth: (_c, _attempt, hb) => step("health", hb),
    scaleDown: () => step("scale-down"),
    waitStopped: (_c, hb) => step("wait-stopped", hb),
    retainData: () => step("retain"),
    purge: (_c, hb) => step("purge", hb),
    writeCredentials: () => step("credentials"),
    applyConfig: (_c, _configuration, _attempt, hb) => step("config", hb),
  };
  return { runtime, calls };
}

const deps = (store: OperationStore, runtime: InstanceRuntime) => ({ store, runtime, workerId: "worker-a", leaseMs: 60_000 });

describe("runOperation", () => {
  it("runs every create stage in order and records success", async () => {
    const { store, op, instance, log } = fakeStore();
    const { runtime, calls } = fakeRuntime();
    expect(await runOperation(OP, deps(store, runtime))).toEqual({ kind: "succeeded" });
    expect(calls).toEqual(["baseline", "secret", "init", "gateway", "health"]);
    expect(CREATE_STAGES).toEqual(["namespace", "secret", "init", "gateway", "health"]);
    expect(op).toMatchObject({ status: "SUCCEEDED", stage: "done", leaseOwner: null });
    expect(instance.observed).toBe("RUNNING");
    expect(log).toEqual([
      "observed:PROVISIONING",
      "stage:namespace",
      "stage:secret",
      "stage:init",
      "initialized",
      "stage:gateway",
      "observed:STARTING",
      "stage:health",
    ]);
  });

  it("resumes at the recorded stage after a crash, repeating only that stage", async () => {
    const { store } = fakeStore({ status: "RUNNING", stage: "gateway", attemptCount: 1, leaseValid: false }, { initializedAt: new Date() });
    const { runtime, calls } = fakeRuntime();
    expect(await runOperation(OP, deps(store, runtime))).toEqual({ kind: "succeeded" });
    expect(calls).toEqual(["gateway", "health"]);
  });

  it("never re-runs initialization once the durable marker is set", async () => {
    const { store, log } = fakeStore({}, { initializedAt: new Date("2026-12-01T00:00:00Z") });
    const { runtime, calls } = fakeRuntime();
    await runOperation(OP, deps(store, runtime));
    expect(calls).toEqual(["baseline", "secret", "gateway", "health"]);
    expect(log).not.toContain("initialized");
  });

  it("does nothing when another worker holds a live lease or the operation is finished", async () => {
    for (const row of [
      { status: "RUNNING" as const, leaseOwner: "worker-b", leaseValid: true },
      { status: "SUCCEEDED" as const },
      { status: "CANCELLED" as const },
    ]) {
      const { store } = fakeStore(row);
      const { runtime, calls } = fakeRuntime();
      expect(await runOperation(OP, deps(store, runtime))).toEqual({ kind: "skipped", reason: "not-claimable" });
      expect(calls).toEqual([]);
    }
  });

  it("cancels when the instance's desired state or generation moved on", async () => {
    for (const context of [{ desiredState: "STOPPED" }, { generation: 2 }]) {
      const { store, op } = fakeStore({}, context);
      const { runtime, calls } = fakeRuntime();
      expect((await runOperation(OP, deps(store, runtime))).kind).toBe("cancelled");
      expect(op.status).toBe("CANCELLED");
      expect(calls).toEqual([]);
    }
  });

  it("releases a transient failure for retry with backoff, keeping progress", async () => {
    const { store, op } = fakeStore();
    const transient = new ProvisioningError("GATEWAY_TIMEOUT", "slow", true);
    const { runtime } = fakeRuntime({ gateway: transient });
    expect(await runOperation(OP, deps(store, runtime))).toEqual({ kind: "retry", code: "GATEWAY_TIMEOUT", delayMs: 5000, attempt: 1 });
    expect(op).toMatchObject({ status: "RUNNING", stage: "gateway", leaseOwner: null, leaseValid: false, errorCode: "GATEWAY_TIMEOUT" });

    // The follow-up attempt resumes at the failed stage.
    const { runtime: healthy, calls } = fakeRuntime();
    expect(await runOperation(OP, deps(store, healthy))).toEqual({ kind: "succeeded" });
    expect(calls).toEqual(["gateway", "health"]);
  });

  it(`fails terminally after ${MAX_ATTEMPTS} attempts of a transient failure`, async () => {
    const { store, op, instance } = fakeStore({ status: "RUNNING", attemptCount: MAX_ATTEMPTS - 1, leaseValid: false, stage: "health" });
    const { runtime } = fakeRuntime({ health: new ProvisioningError("HEALTH_CHECK_FAILED", "no", true) });
    expect(await runOperation(OP, deps(store, runtime))).toEqual({ kind: "failed", code: "HEALTH_CHECK_FAILED" });
    expect(op.status).toBe("FAILED");
    expect(instance.observed).toBe("FAILED");
  });

  it("fails immediately on a terminal error and leaves later stages untouched", async () => {
    const { store, op } = fakeStore();
    const { runtime, calls } = fakeRuntime({ init: new ProvisioningError("INIT_FAILED", "bad", false) });
    expect(await runOperation(OP, deps(store, runtime))).toEqual({ kind: "failed", code: "INIT_FAILED" });
    expect(calls).toEqual(["baseline", "secret", "init"]);
    expect(op).toMatchObject({ status: "FAILED", errorCode: "INIT_FAILED" });
  });

  it("stops without writing when the lease is lost mid-stage (a stalled worker cannot clobber progress)", async () => {
    const fake = fakeStore();
    const { runtime, calls } = fakeRuntime({}, (stage) => {
      if (stage === "init") {
        // Simulate expiry and a second worker taking over while this one is busy.
        fake.expireLease();
        fake.op.leaseOwner = "worker-b";
        fake.op.leaseValid = true;
      }
    });
    expect(await runOperation(OP, deps(fake.store, runtime))).toEqual({ kind: "skipped", reason: "lease-lost" });
    expect(calls).toEqual(["baseline", "secret", "init"]);
    expect(fake.op).toMatchObject({ status: "RUNNING", leaseOwner: "worker-b", stage: "init" });
    expect(fake.instance.initializedAt).toBeNull();
  });

  it("refuses unknown operation types", async () => {
    const { store, op } = fakeStore({ type: "MIGRATE" });
    const { runtime, calls } = fakeRuntime();
    expect(await runOperation(OP, deps(store, runtime))).toEqual({ kind: "failed", code: "UNSUPPORTED_OPERATION" });
    expect(op.status).toBe("FAILED");
    expect(calls).toEqual([]);
  });

});

describe("lifecycle operations", () => {
  const initialized = { initializedAt: new Date("2026-12-01T00:00:00Z") };

  async function run(type: string, context: Partial<OperationContext>, params: OperationParams = {}, initial: Partial<OpRow> = {}) {
    const fake = fakeStore({ type, params, ...initial }, { ...initialized, ...context });
    const { runtime, calls } = fakeRuntime();
    const outcome = await runOperation(OP, deps(fake.store, runtime));
    return { outcome, calls, ...fake };
  }

  it("stops by scaling to zero and waiting until no Gateway pod is left", async () => {
    const { outcome, calls, log, instance } = await run("STOP", { desiredState: "STOPPED" });
    expect(outcome).toEqual({ kind: "succeeded" });
    expect(calls).toEqual(["scale-down", "wait-stopped"]);
    expect(log[0]).toBe("observed:STOPPING");
    expect(instance.final).toEqual({ observedState: "STOPPED" });
  });

  it("starts by re-applying the baseline, then the Gateway, then the health check", async () => {
    const { calls, log, instance } = await run("START", { desiredState: "RUNNING" });
    expect(calls).toEqual(["baseline", "gateway", "health"]);
    expect(log[0]).toBe("observed:STARTING");
    expect(instance.final).toEqual({ observedState: "RUNNING" });
  });

  it("restarts with a full stop before starting, so two Gateways never overlap", async () => {
    const { calls, log } = await run("RESTART", { desiredState: "RUNNING" });
    expect(calls).toEqual(["scale-down", "wait-stopped", "gateway", "health"]);
    expect(log[0]).toBe("observed:RESTARTING");
  });

  it("resumes a restart after a crash at the recorded stage", async () => {
    const { calls } = await run("RESTART", { desiredState: "RUNNING" }, {}, { status: "RUNNING", stage: "wait-stopped", attemptCount: 1 });
    expect(calls).toEqual(["wait-stopped", "gateway", "health"]);
  });

  it("updates a running instance with a rollout and health check, and a stopped one without starting it", async () => {
    const running = await run("UPDATE", { desiredState: "RUNNING" });
    expect(running.calls).toEqual(["baseline", "gateway", "health"]);
    expect(running.instance.final).toEqual({ observedState: "RUNNING" });

    const stopped = await run("UPDATE", { desiredState: "STOPPED" });
    expect(stopped.calls).toEqual(["baseline", "gateway-stopped"]);
    expect(stopped.instance.final).toEqual({ observedState: "STOPPED" });
  });

  it("deletes with purge or keeps the data locked, stopping the Gateway first either way", async () => {
    const purge = await run("DELETE", { desiredState: "DELETED" }, { deleteMode: "PURGE" });
    expect(purge.calls).toEqual(["scale-down", "wait-stopped", "purge"]);
    expect(purge.instance.final).toEqual({ observedState: "DELETED", purged: true });

    const retain = await run("DELETE", { desiredState: "DELETED" }, { deleteMode: "RETAIN" });
    expect(retain.calls).toEqual(["scale-down", "wait-stopped", "retain"]);
    expect(retain.instance.final).toEqual({ observedState: "DELETED", dataRetained: true });
  });

  it("can delete an instance whose create never finished", async () => {
    const { outcome, calls } = await run("DELETE", { desiredState: "DELETED", initializedAt: null }, { deleteMode: "PURGE" });
    expect(outcome).toEqual({ kind: "succeeded" });
    expect(calls).toEqual(["scale-down", "wait-stopped", "purge"]);
  });

  it("refuses to start, stop or restart an instance that was never initialized", async () => {
    for (const [type, desiredState] of [["START", "RUNNING"], ["STOP", "STOPPED"], ["RESTART", "RUNNING"]] as const) {
      const { outcome, calls } = await run(type, { desiredState, initializedAt: null });
      expect(outcome, type).toEqual({ kind: "failed", code: "NOT_INITIALIZED" });
      expect(calls).toEqual([]);
    }
  });

  it("cancels a lifecycle operation that a newer request superseded", async () => {
    for (const [type, context] of [
      ["STOP", { desiredState: "RUNNING" }],
      ["START", { desiredState: "STOPPED" }],
      ["DELETE", { desiredState: "RUNNING" }],
      ["RESTART", { desiredState: "RUNNING", generation: 2 }],
    ] as const) {
      const { outcome, calls } = await run(type, context);
      expect(outcome.kind, type).toBe("cancelled");
      expect(calls).toEqual([]);
    }
  });

  it("configures a running instance with the Gateway stopped, then starts and checks it", async () => {
    const { outcome, calls, log, instance } = await run("CONFIGURE", { desiredState: "RUNNING" }, { configRevision: 3 });
    expect(outcome).toEqual({ kind: "succeeded" });
    expect(calls).toEqual(["scale-down", "wait-stopped", "credentials", "config", "gateway", "health"]);
    expect(log[0]).toBe("observed:UPDATING");
    expect(instance.final).toEqual({ observedState: "RUNNING" });
  });

  it("configures a stopped instance without starting it", async () => {
    const { calls, instance } = await run("CONFIGURE", { desiredState: "STOPPED" }, { configRevision: 2 });
    expect(calls).toEqual(["scale-down", "wait-stopped", "credentials", "config", "gateway-stopped"]);
    expect(instance.final).toEqual({ observedState: "STOPPED" });
  });

  it("fails a rejected config terminally and resumes a crashed configure at the config stage", async () => {
    const fake = fakeStore({ type: "CONFIGURE", params: { configRevision: 1 } }, { ...initialized, desiredState: "RUNNING" });
    const { runtime, calls } = fakeRuntime({ config: new ProvisioningError("CONFIG_REJECTED", "bad model", false) });
    expect(await runOperation(OP, deps(fake.store, runtime))).toEqual({ kind: "failed", code: "CONFIG_REJECTED" });
    expect(calls).not.toContain("gateway");

    const resumed = await run("CONFIGURE", { desiredState: "RUNNING" }, { configRevision: 1 }, { status: "RUNNING", stage: "config", attemptCount: 1 });
    expect(resumed.calls).toEqual(["config", "gateway", "health"]);
  });

  it("keeps a slow stop at its stage and releases it for retry", async () => {
    const fake = fakeStore({ type: "STOP" }, { ...initialized, desiredState: "STOPPED" });
    const { runtime } = fakeRuntime({ "wait-stopped": new ProvisioningError("GATEWAY_STOP_TIMEOUT", "slow", true) });
    expect((await runOperation(OP, deps(fake.store, runtime))).kind).toBe("retry");
    expect(fake.op.stage).toBe("wait-stopped");
  });
});

describe("retry delays", () => {
  it("backs off exponentially up to five minutes", () => {
    expect([1, 2, 3, 4, 10].map(retryDelayMs)).toEqual([5000, 10_000, 20_000, 40_000, 300_000]);
  });
});

describe("classifyError", () => {
  const api = (code: number) => Object.assign(new Error("api"), { code, body: "token=secret" });

  it("retries throttling, conflicts and server errors but not authorization or validation failures", () => {
    expect([403, 422, 409, 429, 503].map((c) => [c, classifyError(api(c)).retryable])).toEqual([
      [403, false],
      [422, false],
      [409, true],
      [429, true],
      [503, true],
    ]);
  });

  it("never copies API response bodies into the stored summary", () => {
    expect(classifyError(api(500)).summary).not.toContain("secret");
    expect(classifyError(new Error("token abc")).summary).not.toContain("abc");
  });

  it("treats unreachable clusters as transient and namespace collisions as terminal", () => {
    expect(classifyError(Object.assign(new Error("x"), { code: "ECONNREFUSED" }))).toMatchObject({ code: "KUBERNETES_UNREACHABLE", retryable: true });
    const collision = Object.assign(new Error("x"), { name: "NamespaceCollisionError" });
    expect(classifyError(collision)).toMatchObject({ code: "NAMESPACE_COLLISION", retryable: false });
  });
});

describe("create request validation", () => {
  const base: CreateInstanceRequest = {
    name: "Team Gateway",
    profile: "small",
    runtimeVersion: "2026.10.34",
    idempotencyKey: "key-12345678",
    actorId: "cli:dev",
  };

  it("derives a DNS-safe slug from the display name", () => {
    expect(slugFromName("Team Gateway")).toBe("team-gateway");
    expect(slugFromName("  --Ops__Bot 2!! ")).toBe("ops-bot-2");
    expect(slugFromName("x".repeat(80))).toHaveLength(63);
  });

  it.each([
    [{ name: "" }, /1 to 63/],
    [{ name: "!!!" }, /letter or digit/],
    [{ idempotencyKey: "short" }, /Idempotency key/],
    [{ idempotencyKey: "has spaces in it" }, /Idempotency key/],
    [{ runtimeVersion: "1.0.0" }, /not an approved runtime/],
    [{ profile: "huge" }, /Unknown resource profile/],
  ])("rejects %j", (override, message) => {
    expect(() => validateCreateRequest({ ...base, ...override })).toThrow(message);
  });

  it("fingerprints the request body, not the key or actor", () => {
    expect(requestHash(base)).toBe(requestHash({ ...base, idempotencyKey: "other-key-1", actorId: "cli:other" }));
    expect(requestHash(base)).not.toBe(requestHash({ ...base, profile: "standard" }));
    expect(requestHash(base)).toBe(requestHash({ ...base, name: "  Team Gateway " }));
  });
});
