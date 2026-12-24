import { canonicalJson, sha256Hex } from "./canonical.js";
import type { LoopBreakerConfig } from "./config.js";
import { formatLoopViolationMessage, type LoopViolation } from "./errors.js";
import type { WireFormat } from "./providers/types.js";

const VOLATILE_KEYS = new Set([
  "id",
  "call_id",
  "tool_call_id",
  "tool_use_id",
  "tooluseid",
  "item_id",
  "message_id",
  "msg_id",
  "request_id",
  "req_id",
  "trace_id",
  "span_id",
  "correlation_id",
  "invocation_id",
  "run_id",
  "timestamp",
  "created",
  "created_at",
  "updated_at",
  "date",
  "nonce",
  "x-request-id",
]);

const UUID_REGEX = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const ISO_TIMESTAMP_REGEX =
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?\b/g;

export interface LoopSignatureInput {
  wireFormat: WireFormat;
  model: string | null;
  body: Buffer | string;
}

export interface LoopCheckResult {
  allowed: boolean;
  signature: string;
  occurrences: number;
  violation?: LoopViolation;
  warning?: LoopViolation;
}

export interface LoopBreakerSnapshot {
  enabled: boolean;
  window: number;
  maxIdentical: number;
  action: "block" | "warn";
  blockedCount: number;
  warnedCount: number;
  activeSessions: number;
}

interface ExtractedToolEvent {
  kind: "tool_use" | "tool_result";
  name: string | null;
  payload: unknown;
}

function normalizeString(value: string): string {
  return value
    .replace(UUID_REGEX, "<UUID>")
    .replace(ISO_TIMESTAMP_REGEX, "<TIMESTAMP>");
}

function tryParseJsonString(raw: string): unknown | undefined {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function normalizeValue(value: unknown, parseNestedJsonStrings = false): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string") {
    if (parseNestedJsonStrings) {
      const parsed = tryParseJsonString(value);
      if (parsed !== undefined) {
        return normalizeValue(parsed, false);
      }
    }
    return normalizeString(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeValue(item, parseNestedJsonStrings));
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      if (VOLATILE_KEYS.has(key.toLowerCase())) {
        continue;
      }
      const val = obj[key];
      if (val === undefined) {
        continue;
      }
      // Parse JSON-encoded tool argument / output strings so key order & volatile keys normalize.
      const shouldParseJson =
        key === "arguments" ||
        key === "args" ||
        key === "input" ||
        key === "output" ||
        (key === "content" && (obj["type"] === "tool_result" || obj["role"] === "tool" || obj["role"] === "function"));
      out[key] = normalizeValue(val, shouldParseJson);
    }
    return out;
  }
  return null;
}

function extractToolEventsFromMessage(msg: unknown, out: ExtractedToolEvent[]): void {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return;
  }
  const obj = msg as Record<string, unknown>;

  // OpenAI Chat Completions: assistant.tool_calls
  if (Array.isArray(obj["tool_calls"])) {
    for (const tc of obj["tool_calls"]) {
      if (!tc || typeof tc !== "object" || Array.isArray(tc)) {
        continue;
      }
      const tcObj = tc as Record<string, unknown>;
      const fn =
        tcObj["function"] && typeof tcObj["function"] === "object" && !Array.isArray(tcObj["function"])
          ? (tcObj["function"] as Record<string, unknown>)
          : null;
      const name =
        typeof fn?.["name"] === "string"
          ? fn["name"]
          : typeof tcObj["name"] === "string"
            ? tcObj["name"]
            : null;
      const rawArgs = fn?.["arguments"] ?? tcObj["arguments"] ?? tcObj["input"] ?? null;
      out.push({
        kind: "tool_use",
        name,
        payload: normalizeValue(rawArgs, true),
      });
    }
  }

  // OpenAI legacy function_call
  if (obj["function_call"] && typeof obj["function_call"] === "object" && !Array.isArray(obj["function_call"])) {
    const fn = obj["function_call"] as Record<string, unknown>;
    out.push({
      kind: "tool_use",
      name: typeof fn["name"] === "string" ? fn["name"] : null,
      payload: normalizeValue(fn["arguments"] ?? null, true),
    });
  }

  // OpenAI Chat Completions: role === "tool" or "function"
  if (obj["role"] === "tool" || obj["role"] === "function") {
    out.push({
      kind: "tool_result",
      name: typeof obj["name"] === "string" ? obj["name"] : null,
      payload: normalizeValue(obj["content"] ?? null, true),
    });
  }

  // OpenAI Responses API items: function_call / function_call_output
  if (obj["type"] === "function_call") {
    out.push({
      kind: "tool_use",
      name: typeof obj["name"] === "string" ? obj["name"] : null,
      payload: normalizeValue(obj["arguments"] ?? null, true),
    });
  } else if (obj["type"] === "function_call_output") {
    out.push({
      kind: "tool_result",
      name: typeof obj["name"] === "string" ? obj["name"] : null,
      payload: normalizeValue(obj["output"] ?? null, true),
    });
  }

  // Anthropic content blocks: tool_use / tool_result
  if (Array.isArray(obj["content"])) {
    for (const block of obj["content"]) {
      if (!block || typeof block !== "object" || Array.isArray(block)) {
        continue;
      }
      const b = block as Record<string, unknown>;
      if (b["type"] === "tool_use") {
        out.push({
          kind: "tool_use",
          name: typeof b["name"] === "string" ? b["name"] : null,
          payload: normalizeValue(b["input"] ?? null, true),
        });
      } else if (b["type"] === "tool_result") {
        out.push({
          kind: "tool_result",
          name: typeof b["name"] === "string" ? b["name"] : null,
          payload: {
            is_error: b["is_error"] === true,
            content: normalizeValue(b["content"] ?? null, true),
          },
        });
      }
    }
  }

  // Gemini parts: functionCall / functionResponse
  if (Array.isArray(obj["parts"])) {
    for (const part of obj["parts"]) {
      if (!part || typeof part !== "object" || Array.isArray(part)) {
        continue;
      }
      const p = part as Record<string, unknown>;
      if (p["functionCall"] && typeof p["functionCall"] === "object" && !Array.isArray(p["functionCall"])) {
        const fc = p["functionCall"] as Record<string, unknown>;
        out.push({
          kind: "tool_use",
          name: typeof fc["name"] === "string" ? fc["name"] : null,
          payload: normalizeValue(fc["args"] ?? null, true),
        });
      }
      if (
        p["functionResponse"] &&
        typeof p["functionResponse"] === "object" &&
        !Array.isArray(p["functionResponse"])
      ) {
        const fr = p["functionResponse"] as Record<string, unknown>;
        out.push({
          kind: "tool_result",
          name: typeof fr["name"] === "string" ? fr["name"] : null,
          payload: normalizeValue(fr["response"] ?? null, true),
        });
      }
    }
  }
}

function normalizeMessageForSignature(msg: unknown): unknown {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return normalizeValue(msg, true);
  }
  const obj = msg as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const key of Object.keys(obj).sort()) {
    if (VOLATILE_KEYS.has(key.toLowerCase())) {
      continue;
    }
    const val = obj[key];
    if (val === undefined) {
      continue;
    }

    if (key === "content") {
      // Tool result message content can be JSON with volatile fields.
      const parseNested = obj["role"] === "tool" || obj["role"] === "function";
      out[key] = normalizeValue(val, parseNested);
    } else if (key === "tool_calls" && Array.isArray(val)) {
      out[key] = val.map((tc) => normalizeValue(tc, true));
    } else if (key === "arguments" || key === "output" || key === "args" || key === "input") {
      out[key] = normalizeValue(val, true);
    } else {
      out[key] = normalizeValue(val, false);
    }
  }

  return out;
}

/**
 * Computes a deterministic SHA-256 request signature over the model, last 2 messages/items,
 * and tool_use/tool_result (or tool_calls / functionCall) invocations with volatile fields stripped.
 */
export function computeRequestSignature(input: LoopSignatureInput): string {
  const rawText = typeof input.body === "string" ? input.body : input.body.toString("utf8");
  let effectiveModel = input.model ? input.model.trim() : null;

  let parsed: unknown;
  try {
    parsed = rawText.trim().length > 0 ? JSON.parse(rawText) : null;
  } catch {
    const fallbackPayload = {
      format: input.wireFormat,
      model: effectiveModel,
      raw: normalizeString(rawText),
    };
    return `sha256:${sha256Hex(canonicalJson(fallbackPayload))}`;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const fallbackPayload = {
      format: input.wireFormat,
      model: effectiveModel,
      body: normalizeValue(parsed, false),
    };
    return `sha256:${sha256Hex(canonicalJson(fallbackPayload))}`;
  }

  const obj = parsed as Record<string, unknown>;
  if (!effectiveModel && typeof obj["model"] === "string" && obj["model"].trim() !== "") {
    effectiveModel = obj["model"].trim();
  }

  let tailMessages: unknown[] = [];
  const toolEvents: ExtractedToolEvent[] = [];

  if (Array.isArray(obj["messages"])) {
    // Anthropic / OpenAI Chat Completions / generic chat upstream
    const slice = obj["messages"].slice(-2);
    tailMessages = slice.map(normalizeMessageForSignature);
    for (const msg of slice) {
      extractToolEventsFromMessage(msg, toolEvents);
    }
  } else if (Array.isArray(obj["contents"])) {
    // Google Gemini generateContent / streamGenerateContent
    const slice = obj["contents"].slice(-2);
    tailMessages = slice.map(normalizeMessageForSignature);
    for (const msg of slice) {
      extractToolEventsFromMessage(msg, toolEvents);
    }
  } else if (obj["input"] !== undefined) {
    // OpenAI /v1/responses
    if (Array.isArray(obj["input"])) {
      const slice = obj["input"].slice(-2);
      tailMessages = slice.map(normalizeMessageForSignature);
      for (const item of slice) {
        extractToolEventsFromMessage(item, toolEvents);
      }
    } else {
      tailMessages = [normalizeValue(obj["input"], false)];
    }
  } else if (obj["prompt"] !== undefined) {
    // Legacy completions / generic prompt upstream
    tailMessages = [normalizeValue(obj["prompt"], false)];
  } else {
    // Generic JSON upstream
    tailMessages = [normalizeValue(obj, false)];
  }

  const signaturePayload = {
    model: effectiveModel,
    messages: tailMessages,
    tools: toolEvents,
  };

  return `sha256:${sha256Hex(canonicalJson(signaturePayload))}`;
}

/**
 * Deterministic sliding-window loop breaker keyed per session.
 * Separates non-mutating check() from record() so requests blocked later by
 * budget caps do not pollute the loop history.
 */
export class LoopBreaker {
  private readonly config: LoopBreakerConfig;
  private readonly windows = new Map<string, string[]>();
  private blockedCount = 0;
  private warnedCount = 0;

  constructor(config: LoopBreakerConfig) {
    this.config = { ...config };
  }

  isEnabled(): boolean {
    return this.config.enabled;
  }

  /**
   * Checks whether `signature` would trip the loop breaker within the session's
   * sliding window without mutating the window history.
   */
  check(sessionKey: string, signature: string): LoopCheckResult {
    if (!this.config.enabled) {
      return {
        allowed: true,
        signature,
        occurrences: 1,
      };
    }

    const history = this.windows.get(sessionKey) ?? [];
    const priorLookback = Math.max(0, this.config.window - 1);
    const recentPrior = priorLookback === 0 ? [] : history.slice(-priorLookback);

    let occurrences = 1; // Include the incoming request itself.
    for (const prevSig of recentPrior) {
      if (prevSig === signature) {
        occurrences += 1;
      }
    }

    if (occurrences >= this.config.max_identical) {
      const baseViolation = {
        signature,
        occurrences,
        maxIdentical: this.config.max_identical,
        window: this.config.window,
      };
      const violation: LoopViolation = {
        ...baseViolation,
        message: formatLoopViolationMessage(baseViolation),
      };

      if (this.config.action === "block") {
        this.blockedCount += 1;
        return {
          allowed: false,
          signature,
          occurrences,
          violation,
        };
      }

      this.warnedCount += 1;
      return {
        allowed: true,
        signature,
        occurrences,
        warning: violation,
      };
    }

    return {
      allowed: true,
      signature,
      occurrences,
    };
  }

  /**
   * Records a forwarded request signature into the session's sliding window.
   */
  record(sessionKey: string, signature: string): void {
    if (!this.config.enabled) {
      return;
    }
    let history = this.windows.get(sessionKey);
    if (!history) {
      history = [];
      this.windows.set(sessionKey, history);
    }
    history.push(signature);
    if (history.length > this.config.window) {
      history.splice(0, history.length - this.config.window);
    }
  }

  /**
   * Convenience method combining check() and record() (when allowed).
   */
  evaluate(sessionKey: string, signature: string): LoopCheckResult {
    const result = this.check(sessionKey, signature);
    if (result.allowed) {
      this.record(sessionKey, signature);
    }
    return result;
  }

  getWindow(sessionKey: string): string[] {
    return [...(this.windows.get(sessionKey) ?? [])];
  }

  reset(sessionKey?: string): void {
    if (sessionKey !== undefined) {
      this.windows.delete(sessionKey);
    } else {
      this.windows.clear();
    }
  }

  getSnapshot(): LoopBreakerSnapshot {
    return {
      enabled: this.config.enabled,
      window: this.config.window,
      maxIdentical: this.config.max_identical,
      action: this.config.action,
      blockedCount: this.blockedCount,
      warnedCount: this.warnedCount,
      activeSessions: this.windows.size,
    };
  }
}
