import { existsSync, readFileSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { canonicalJson, sha256Hex } from "./canonical.js";
import type { ReceiptConfig } from "./config.js";
import type { ProviderId } from "./providers/types.js";

export type ReceiptAction =
  | "allowed"
  | "redacted"
  | "blocked_budget"
  | "blocked_loop"
  | "blocked_secret"
  | "blocked_kill";

const VALID_RECEIPT_ACTIONS = new Set<string>([
  "allowed",
  "redacted",
  "blocked_budget",
  "blocked_loop",
  "blocked_secret",
  "blocked_kill",
]);

const SHA256_HASH_REGEX = /^sha256:[0-9a-f]{64}$/;

export interface ReceiptEventInput {
  timestamp?: string;
  session_id: string;
  provider: ProviderId | "unknown";
  model: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  action: ReceiptAction;
  redacted_kinds: string[];
  loop_signature?: string;
  warnings?: string[];
}

export interface ReceiptRecord {
  timestamp: string;
  session_id: string;
  seq: number;
  provider: string;
  model: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  action: ReceiptAction;
  redacted_kinds: string[];
  loop_signature?: string;
  warnings?: string[];
  prev_hash?: string;
  event_hash?: string;
}

export interface VerifyReceiptResult {
  valid: boolean;
  filePath: string;
  eventCount: number;
  totalCostUsd: number;
  redactionCount: number;
  redactedEventCount: number;
  blockCount: number;
  blockedBudgetCount: number;
  blockedLoopCount: number;
  blockedSecretCount: number;
  blockedKillCount: number;
  durationMs: number;
  errorLine?: number;
  errorReason?: string;
}

export interface ReceiptSnapshot {
  enabled: boolean;
  path: string | null;
  hashChain: boolean;
  seq: number;
}

function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Number(value.toFixed(8));
}

function sanitizeNonNegInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.trunc(value);
}

/**
 * Computes `"sha256:<hex>"` over the canonical sorted-keys compact JSON representation
 * of a receipt record excluding `event_hash`.
 */
export function computeReceiptEventHash(record: Record<string, unknown>): string {
  const withoutHash: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (k === "event_hash" || v === undefined) {
      continue;
    }
    withoutHash[k] = v;
  }
  return `sha256:${sha256Hex(canonicalJson(withoutHash))}`;
}

/**
 * Serialized, append-only JSONL receipt writer with optional SHA-256 hash chaining.
 * Concurrent append() calls are queued strictly in order so lines never interleave
 * and the hash chain stays intact under parallel agent load.
 */
export class ReceiptLedger {
  private readonly filePath: string;
  private readonly hashChain: boolean;
  private writeChain: Promise<void> = Promise.resolve();
  private initialized = false;
  private seq = 0;
  private lastHash = "genesis";

  constructor(filePath: string, hashChain = true) {
    this.filePath = filePath;
    this.hashChain = hashChain;
  }

  static fromConfig(config: ReceiptConfig): ReceiptLedger | null {
    if (!config.path || config.path.trim() === "") {
      return null;
    }
    return new ReceiptLedger(config.path, config.hash_chain);
  }

  getFilePath(): string {
    return this.filePath;
  }

  getSnapshot(): ReceiptSnapshot {
    return {
      enabled: true,
      path: this.filePath,
      hashChain: this.hashChain,
      seq: this.seq,
    };
  }

  append(input: ReceiptEventInput): Promise<ReceiptRecord> {
    const operation = this.writeChain.then(async () => {
      await this.ensureInitialized();

      const nextSeq = this.seq + 1;
      const baseRecord: ReceiptRecord = {
        timestamp: input.timestamp ?? new Date().toISOString(),
        session_id: input.session_id,
        seq: nextSeq,
        provider: input.provider,
        model: input.model,
        input_tokens: sanitizeNonNegInt(input.input_tokens),
        output_tokens: sanitizeNonNegInt(input.output_tokens),
        cache_read_tokens: sanitizeNonNegInt(input.cache_read_tokens),
        cache_write_tokens: sanitizeNonNegInt(input.cache_write_tokens),
        cost_usd: roundUsd(input.cost_usd),
        action: input.action,
        redacted_kinds: Array.from(new Set(input.redacted_kinds)).sort(),
      };

      if (input.loop_signature) {
        baseRecord.loop_signature = input.loop_signature;
      }
      if (input.warnings && input.warnings.length > 0) {
        baseRecord.warnings = Array.from(new Set(input.warnings)).sort();
      }

      if (this.hashChain) {
        baseRecord.prev_hash = this.lastHash;
        baseRecord.event_hash = computeReceiptEventHash(
          baseRecord as unknown as Record<string, unknown>,
        );
      }

      const line = `${canonicalJson(baseRecord)}\n`;
      await appendFile(this.filePath, line, { encoding: "utf8", mode: 0o600 });

      this.seq = nextSeq;
      if (baseRecord.event_hash) {
        this.lastHash = baseRecord.event_hash;
      }

      return baseRecord;
    });

    // Keep internal queue healthy even if one append encounters a filesystem error.
    this.writeChain = operation.then(
      () => undefined,
      () => undefined,
    );

    return operation;
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) {
      return;
    }

    await mkdir(dirname(this.filePath), { recursive: true });

    if (existsSync(this.filePath)) {
      const existing = await readFile(this.filePath, "utf8");
      const trimmed = existing.trimEnd();
      if (trimmed.length > 0) {
        const lines = trimmed.split(/\r?\n/);
        const lastLine = lines[lines.length - 1];
        if (lastLine) {
          try {
            const parsed: unknown = JSON.parse(lastLine);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              const obj = parsed as Record<string, unknown>;
              if (typeof obj["seq"] === "number" && Number.isInteger(obj["seq"]) && obj["seq"] >= 1) {
                this.seq = obj["seq"];
              }
              if (typeof obj["event_hash"] === "string" && SHA256_HASH_REGEX.test(obj["event_hash"])) {
                this.lastHash = obj["event_hash"];
              }
            }
          } catch {
            // Leave defaults; verifier will report any pre-existing corruption.
          }
        }
      }
    }

    this.initialized = true;
  }
}

/**
 * Verifies a JSONL BurnFuse receipt file offline: parses every line, checks
 * strictly monotonic `seq`, validates `prev_hash` linkage from `"genesis"`,
 * and recomputes every canonical SHA-256 `event_hash`.
 */
export function verifyReceiptFile(filePath: string): VerifyReceiptResult {
  const startedAt = performance.now();
  const rawContent = readFileSync(filePath, "utf8");

  // Strip only a single standard trailing newline (LF or CRLF).
  let body = rawContent;
  if (body.endsWith("\r\n")) {
    body = body.slice(0, -2);
  } else if (body.endsWith("\n")) {
    body = body.slice(0, -1);
  }

  const result: VerifyReceiptResult = {
    valid: true,
    filePath,
    eventCount: 0,
    totalCostUsd: 0,
    redactionCount: 0,
    redactedEventCount: 0,
    blockCount: 0,
    blockedBudgetCount: 0,
    blockedLoopCount: 0,
    blockedSecretCount: 0,
    blockedKillCount: 0,
    durationMs: 0,
  };

  if (body.length === 0) {
    result.durationMs = performance.now() - startedAt;
    return result;
  }

  const lines = body.split(/\r?\n/);
  let expectedSeq = 1;
  let expectedPrevHash = "genesis";

  for (let i = 0; i < lines.length; i += 1) {
    const lineNumber = i + 1;
    const line = lines[i]!;

    if (line.trim() === "") {
      result.valid = false;
      result.errorLine = lineNumber;
      result.errorReason = "unexpected blank or truncated line";
      result.durationMs = performance.now() - startedAt;
      return result;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "invalid JSON";
      result.valid = false;
      result.errorLine = lineNumber;
      result.errorReason = `malformed JSON (${msg})`;
      result.durationMs = performance.now() - startedAt;
      return result;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      result.valid = false;
      result.errorLine = lineNumber;
      result.errorReason = "line is not a JSON object";
      result.durationMs = performance.now() - startedAt;
      return result;
    }

    const obj = parsed as Record<string, unknown>;

    const seq = obj["seq"];
    if (typeof seq !== "number" || !Number.isInteger(seq) || seq !== expectedSeq) {
      result.valid = false;
      result.errorLine = lineNumber;
      result.errorReason = `non-monotonic seq (expected ${expectedSeq}, got ${String(seq)})`;
      result.durationMs = performance.now() - startedAt;
      return result;
    }

    const prevHash = obj["prev_hash"];
    if (typeof prevHash !== "string" || prevHash !== expectedPrevHash) {
      result.valid = false;
      result.errorLine = lineNumber;
      result.errorReason = `broken prev_hash link (expected '${expectedPrevHash}', got '${String(prevHash)}')`;
      result.durationMs = performance.now() - startedAt;
      return result;
    }

    const eventHash = obj["event_hash"];
    if (typeof eventHash !== "string" || !SHA256_HASH_REGEX.test(eventHash)) {
      result.valid = false;
      result.errorLine = lineNumber;
      result.errorReason = `missing or malformed event_hash ('${String(eventHash)}')`;
      result.durationMs = performance.now() - startedAt;
      return result;
    }

    const recomputed = computeReceiptEventHash(obj);
    if (recomputed !== eventHash) {
      result.valid = false;
      result.errorLine = lineNumber;
      result.errorReason = `event_hash mismatch (expected '${recomputed}', got '${eventHash}')`;
      result.durationMs = performance.now() - startedAt;
      return result;
    }

    const costUsd = obj["cost_usd"];
    if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd < 0) {
      result.valid = false;
      result.errorLine = lineNumber;
      result.errorReason = `invalid cost_usd ('${String(costUsd)}')`;
      result.durationMs = performance.now() - startedAt;
      return result;
    }

    const action = obj["action"];
    if (typeof action !== "string" || !VALID_RECEIPT_ACTIONS.has(action)) {
      result.valid = false;
      result.errorLine = lineNumber;
      result.errorReason = `invalid action ('${String(action)}')`;
      result.durationMs = performance.now() - startedAt;
      return result;
    }

    const redactedKinds = obj["redacted_kinds"];
    if (
      !Array.isArray(redactedKinds) ||
      !redactedKinds.every((item) => typeof item === "string")
    ) {
      result.valid = false;
      result.errorLine = lineNumber;
      result.errorReason = "redacted_kinds must be an array of strings";
      result.durationMs = performance.now() - startedAt;
      return result;
    }

    result.eventCount += 1;
    result.totalCostUsd += costUsd;

    if (action === "redacted") {
      result.redactedEventCount += 1;
      result.redactionCount += redactedKinds.length > 0 ? redactedKinds.length : 1;
    } else if (action === "blocked_budget") {
      result.blockCount += 1;
      result.blockedBudgetCount += 1;
    } else if (action === "blocked_loop") {
      result.blockCount += 1;
      result.blockedLoopCount += 1;
    } else if (action === "blocked_secret") {
      result.blockCount += 1;
      result.blockedSecretCount += 1;
    } else if (action === "blocked_kill") {
      result.blockCount += 1;
      result.blockedKillCount += 1;
    }

    expectedSeq += 1;
    expectedPrevHash = eventHash;
  }

  result.durationMs = performance.now() - startedAt;
  return result;
}

export function formatVerifySummary(result: VerifyReceiptResult): string {
  if (!result.valid) {
    return `✗ Verification failed at line ${result.errorLine ?? "?"}: ${result.errorReason ?? "unknown error"}`;
  }
  const eventLabel = result.eventCount === 1 ? "event" : "events";
  const redactionLabel = result.redactionCount === 1 ? "redaction" : "redactions";
  const blockLabel = result.blockCount === 1 ? "block" : "blocks";
  return `✓ ${result.eventCount} ${eventLabel} verified (SHA-256 chain intact) · $${result.totalCostUsd.toFixed(2)} spent · ${result.redactionCount} ${redactionLabel} · ${result.blockCount} ${blockLabel}`;
}
