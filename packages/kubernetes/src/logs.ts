/**
 * Log text handling for the dashboard: line splitting with bounded buffers, control-character
 * stripping and best-effort secret redaction. Redaction is pattern-based, so it can miss secrets
 * in unusual formats; logs are still sensitive and only shown to authorized users.
 */

export const REDACTED = "[REDACTED]";
/** Longest line kept; longer lines are cut and marked. */
export const MAX_LINE_CHARS = 4000;

export interface LogLine {
  /** RFC3339 time the container runtime recorded, when known. */
  readonly time?: string;
  readonly text: string;
}

const PATTERNS: readonly [RegExp, string | ((...groups: string[]) => string)][] = [
  // Credentials in URLs: scheme://user:password@host
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, `$1${REDACTED}@`],
  // HTTP authorization schemes
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  // JSON Web Tokens
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
  // Provider API keys: OpenAI, Anthropic, OpenRouter, DeepSeek (sk-…), Google (AIza…)
  [/\bsk-[A-Za-z0-9_-]{12,}/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, REDACTED],
  // key=value / "key": "value" pairs with a sensitive name
  [
    /((?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd|authorization|cookie|set-cookie)["']?\s*[:=]\s*["']?)(?!(?:Bearer|Basic|Token)\s|\[REDACTED\])([^\s"',;}&]{4,})/gi,
    (_match, key: string) => `${key}${REDACTED}`,
  ],
  // Long hex strings, such as the 64-character Gateway token
  [/\b[0-9a-fA-F]{32,}\b/g, REDACTED],
];

/** Replaces strings that look like credentials. Best effort, never a guarantee. */
export function redact(text: string): string {
  let result = text;
  for (const [pattern, replacement] of PATTERNS) {
    result = result.replace(pattern, replacement as string);
  }
  return result;
}

// ANSI escape sequences (colors, cursor movement) and other control characters except tab.
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-_]/g;
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/** Strips terminal escapes and control characters and cuts overly long lines. */
export function sanitize(text: string): string {
  const clean = text.replace(ANSI, "").replace(CONTROL, "");
  return clean.length > MAX_LINE_CHARS ? `${clean.slice(0, MAX_LINE_CHARS)} …[line truncated]` : clean;
}

const TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})) /;

/** Parses one raw line from the Kubernetes log API (requested with timestamps) into a safe line. */
export function parseLogLine(raw: string): LogLine {
  const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
  const match = TIMESTAMP.exec(line);
  const text = redact(sanitize(match ? line.slice(match[0].length) : line));
  return match ? { time: match[1]!, text } : { text };
}

/**
 * Splits a byte stream into lines. A line longer than `maxLineBytes` without a newline is emitted
 * in pieces, so a runaway line can't grow the buffer without bound.
 */
export class LineSplitter {
  private pending = "";
  private readonly decoder = new TextDecoder("utf-8");

  constructor(private readonly maxLineBytes = 16 * 1024) {}

  push(chunk: Uint8Array): string[] {
    this.pending += this.decoder.decode(chunk, { stream: true });
    const parts = this.pending.split("\n");
    this.pending = parts.pop() ?? "";
    while (this.pending.length > this.maxLineBytes) {
      parts.push(this.pending.slice(0, this.maxLineBytes));
      this.pending = this.pending.slice(this.maxLineBytes);
    }
    return parts;
  }

  /** The final partial line, if any. */
  end(): string[] {
    const rest = this.pending + this.decoder.decode();
    this.pending = "";
    return rest ? [rest] : [];
  }
}

const CPU_UNITS: Record<string, number> = { n: 1e-6, u: 1e-3, m: 1, "": 1000 };
const MEMORY_UNITS: Record<string, number> = {
  "": 1, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12, Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4,
};

/** Kubernetes CPU quantity ("12345678n", "250m", "1") in millicores, or undefined if unparseable. */
export function cpuMillicores(quantity: string | undefined): number | undefined {
  const match = /^(\d+(?:\.\d+)?)(n|u|m|)$/.exec(quantity ?? "");
  return match ? Number(match[1]) * CPU_UNITS[match[2]!]! : undefined;
}

/** Kubernetes memory quantity ("123456Ki", "512Mi", "1000000") in bytes, or undefined if unparseable. */
export function memoryBytes(quantity: string | undefined): number | undefined {
  const match = /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti|k|K|M|G|T|)$/.exec(quantity ?? "");
  return match ? Math.round(Number(match[1]) * MEMORY_UNITS[match[2]!]!) : undefined;
}
