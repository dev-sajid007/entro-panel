import { describe, expect, it } from "vitest";
import { cpuMillicores, LineSplitter, MAX_LINE_CHARS, memoryBytes, parseLogLine, redact, REDACTED, sanitize } from "./logs.js";
import { summarizeEvent, summarizePod } from "./observer.js";

describe("log redaction", () => {
  // Fake values shaped like real credentials; none is a real key.
  const gatewayToken = "ab".repeat(32);
  const cases: [string, string][] = [
    [`gateway token ${gatewayToken} accepted`, `gateway token ${REDACTED} accepted`],
    ["using key sk-ant-api03-FAKEfakeFAKEfake1234", `using key ${REDACTED}`],
    ["OPENAI sk-proj-FAKE0123456789abcdef", `OPENAI ${REDACTED}`],
    ["gemini AIzaSyFAKE-fake_FAKE0123456789ab", `gemini ${REDACTED}`],
    ["Authorization: Bearer abc.def-ghi_jkl", `Authorization: Bearer ${REDACTED}`],
    ["header Bearer abcdefgh12345678", `header Bearer ${REDACTED}`],
    ['{"apiKey":"plain-secret-value","model":"x"}', `{"apiKey":"${REDACTED}","model":"x"}`],
    ["password=hunter2hunter2 next", `password=${REDACTED} next`],
    ["fetch https://user:pa55word@example.com/path", `fetch https://${REDACTED}@example.com/path`],
    ["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl", `jwt ${REDACTED}`],
  ];

  it.each(cases)("masks %s", (input, expected) => {
    expect(redact(input)).toBe(expected);
  });

  it("leaves ordinary log lines alone", () => {
    for (const line of [
      "gateway listening on 0.0.0.0:18789",
      "agent main ready (model anthropic/claude-sonnet-4-6)",
      "used 1234 tokens in 2.5s",
      "commit 3f2a1b9",
    ]) {
      expect(redact(line)).toBe(line);
    }
  });
});

describe("log lines", () => {
  it("strips terminal escapes and control characters, and cuts long lines", () => {
    expect(sanitize("\u001b[32minfo\u001b[0m ready\u0007")).toBe("info ready");
    expect(sanitize("tab\tkept")).toBe("tab\tkept");
    const long = sanitize("x".repeat(MAX_LINE_CHARS + 50));
    expect(long.startsWith("x".repeat(MAX_LINE_CHARS))).toBe(true);
    expect(long).toMatch(/line truncated\]$/);
  });

  it("separates the runtime timestamp and redacts the text", () => {
    expect(parseLogLine(`2026-12-07T10:00:01.123456789Z token=${"f".repeat(64)}\r`)).toEqual({
      time: "2026-12-07T10:00:01.123456789Z",
      text: `token=${REDACTED}`,
    });
    expect(parseLogLine("no timestamp here")).toEqual({ text: "no timestamp here" });
  });

  it("splits a byte stream into lines across chunk and UTF-8 boundaries", () => {
    const splitter = new LineSplitter();
    const bytes = new TextEncoder().encode("first\nsecönd\nthi");
    const cut = 9; // inside the two-byte "ö"
    expect(splitter.push(bytes.slice(0, cut))).toEqual(["first"]);
    expect(splitter.push(bytes.slice(cut))).toEqual(["secönd"]);
    expect(splitter.push(new TextEncoder().encode("rd\n"))).toEqual(["third"]);
    expect(splitter.push(new TextEncoder().encode("tail"))).toEqual([]);
    expect(splitter.end()).toEqual(["tail"]);
  });

  it("never buffers more than the line limit without a newline", () => {
    const splitter = new LineSplitter(10);
    expect(splitter.push(new TextEncoder().encode("a".repeat(25)))).toEqual(["a".repeat(10), "a".repeat(10)]);
    expect(splitter.end()).toEqual(["a".repeat(5)]);
  });
});

describe("resource quantities", () => {
  it("parses CPU in millicores and memory in bytes", () => {
    expect(cpuMillicores("12345678n")).toBeCloseTo(12.345678);
    expect(cpuMillicores("250m")).toBe(250);
    expect(cpuMillicores("2")).toBe(2000);
    expect(cpuMillicores("bogus")).toBeUndefined();
    expect(memoryBytes("1024Ki")).toBe(1024 * 1024);
    expect(memoryBytes("512Mi")).toBe(512 * 1024 ** 2);
    expect(memoryBytes("1G")).toBe(1e9);
    expect(memoryBytes(undefined)).toBeUndefined();
  });
});

describe("workload summaries", () => {
  it("summarizes containers, restarts, readiness and waiting reasons", () => {
    const pod = summarizePod({
      metadata: { name: "gw-1", labels: { "app.kubernetes.io/component": "gateway" }, creationTimestamp: new Date("2026-12-07T10:00:00Z") },
      spec: { initContainers: [{ name: "prepare" }], containers: [{ name: "gateway" }] },
      status: {
        phase: "Running",
        conditions: [{ type: "Ready", status: "False" }],
        initContainerStatuses: [{ name: "prepare", ready: true, restartCount: 0, image: "", imageID: "", state: { terminated: { exitCode: 0, reason: "Completed" } } }],
        containerStatuses: [
          {
            name: "gateway",
            ready: false,
            restartCount: 4,
            image: "",
            imageID: "",
            state: { waiting: { reason: "CrashLoopBackOff", message: `back-off token=${"a".repeat(64)}` } },
            lastState: { terminated: { exitCode: 1, reason: "Error", finishedAt: new Date("2026-12-07T10:05:00Z") } },
          },
        ],
      },
    });
    expect(pod).toMatchObject({ name: "gw-1", component: "gateway", phase: "Running", ready: false, restarts: 4, createdAt: "2026-12-07T10:00:00.000Z" });
    expect(pod.containers).toEqual([
      { name: "prepare", init: true, ready: true, restarts: 0, state: "terminated", reason: "Completed", exitCode: 0, message: undefined, startedAt: undefined },
      {
        name: "gateway",
        init: false,
        ready: false,
        restarts: 4,
        state: "waiting",
        reason: "CrashLoopBackOff",
        message: `back-off token=${REDACTED}`,
        lastTermination: { reason: "Error", exitCode: 1, finishedAt: "2026-12-07T10:05:00.000Z" },
      },
    ]);
  });

  it("summarizes events with their object and redacted message", () => {
    expect(
      summarizeEvent({
        metadata: {},
        involvedObject: { kind: "Pod", name: "gw-1" },
        type: "Warning",
        reason: "Failed",
        message: "pull failed\nfor https://u:p4ss@registry.example/x",
        count: 3,
        lastTimestamp: new Date("2026-12-07T10:06:00Z"),
      }),
    ).toEqual({
      type: "Warning",
      reason: "Failed",
      message: `pull failed for https://${REDACTED}@registry.example/x`,
      object: "Pod/gw-1",
      count: 3,
      lastSeen: "2026-12-07T10:06:00.000Z",
    });
  });
});
