import { SseParser } from "./sse.js";
import {
  emptyUsage,
  estimateTokensFromBytes,
  type ParsedRequestInfo,
  type TokenUsage,
  type UsageExtractor,
} from "./types.js";

function readNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return value;
  }
  return undefined;
}

export function parseAnthropicRequest(
  method: string,
  upstreamPath: string,
  body: Buffer,
  defaultOutputTokens: number,
): ParsedRequestInfo {
  const isBillable =
    method.toUpperCase() === "POST" && !upstreamPath.endsWith("/count_tokens");

  if (body.length === 0) {
    return {
      model: null,
      stream: false,
      estimatedInputTokens: 0,
      estimatedOutputTokens: isBillable ? defaultOutputTokens : 0,
      isBillable,
      body,
    };
  }

  let model: string | null = null;
  let stream = false;
  let estimatedOutputTokens = isBillable ? defaultOutputTokens : 0;

  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      if (typeof obj["model"] === "string" && obj["model"].trim() !== "") {
        model = obj["model"].trim();
      }
      if (obj["stream"] === true) {
        stream = true;
      }
      const maxTokens = readNonNegativeNumber(obj["max_tokens"]);
      if (isBillable && maxTokens !== undefined) {
        estimatedOutputTokens = maxTokens;
      }
    }
  } catch {
    // Non-JSON payload; fall back to raw byte estimation.
  }

  return {
    model,
    stream,
    estimatedInputTokens: isBillable ? estimateTokensFromBytes(body.length) : 0,
    estimatedOutputTokens,
    isBillable,
    body,
  };
}

function applyAnthropicUsageObject(target: TokenUsage, usageObj: unknown): boolean {
  if (!usageObj || typeof usageObj !== "object" || Array.isArray(usageObj)) {
    return false;
  }
  const usage = usageObj as Record<string, unknown>;
  let found = false;

  const inputTokens = readNonNegativeNumber(usage["input_tokens"]);
  if (inputTokens !== undefined) {
    target.inputTokens = inputTokens;
    found = true;
  }

  const outputTokens = readNonNegativeNumber(usage["output_tokens"]);
  if (outputTokens !== undefined) {
    target.outputTokens = outputTokens;
    found = true;
  }

  const cacheRead = readNonNegativeNumber(usage["cache_read_input_tokens"]);
  if (cacheRead !== undefined) {
    target.cacheReadTokens = cacheRead;
    found = true;
  }

  const cacheWrite = readNonNegativeNumber(usage["cache_creation_input_tokens"]);
  if (cacheWrite !== undefined) {
    target.cacheWriteTokens = cacheWrite;
    found = true;
  }

  return found;
}

export class AnthropicUsageExtractor implements UsageExtractor {
  private readonly isSse: boolean;
  private readonly sseParser?: SseParser;
  private jsonBuffer = "";
  private readonly usage: TokenUsage = emptyUsage();
  private hasUsage = false;
  private model: string | null = null;

  constructor(isSse: boolean) {
    this.isSse = isSse;
    if (isSse) {
      this.sseParser = new SseParser((event) => {
        this.handleSseData(event.data);
      });
    }
  }

  onChunk(chunk: string): void {
    if (this.isSse) {
      this.sseParser!.feed(chunk);
    } else if (this.jsonBuffer.length < 10_000_000) {
      this.jsonBuffer += chunk;
    }
  }

  finish(): void {
    if (this.isSse) {
      this.sseParser!.finish();
      return;
    }

    if (this.jsonBuffer.trim() === "") {
      return;
    }

    try {
      const parsed: unknown = JSON.parse(this.jsonBuffer);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (typeof obj["model"] === "string" && obj["model"].trim() !== "") {
          this.model = obj["model"].trim();
        }
        if (applyAnthropicUsageObject(this.usage, obj["usage"])) {
          this.hasUsage = true;
        }
      }
    } catch {
      // Malformed or non-JSON response body.
    }
  }

  getUsage(): TokenUsage | null {
    return this.hasUsage ? { ...this.usage } : null;
  }

  getModel(): string | null {
    return this.model;
  }

  private handleSseData(rawData: string): void {
    const trimmed = rawData.trim();
    if (trimmed === "" || trimmed === "[DONE]") {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return;
    }

    const eventObj = parsed as Record<string, unknown>;
    const eventType = eventObj["type"];

    if (eventType === "message_start") {
      const message = eventObj["message"];
      if (message && typeof message === "object" && !Array.isArray(message)) {
        const msgObj = message as Record<string, unknown>;
        if (typeof msgObj["model"] === "string" && msgObj["model"].trim() !== "") {
          this.model = msgObj["model"].trim();
        }
        if (applyAnthropicUsageObject(this.usage, msgObj["usage"])) {
          this.hasUsage = true;
        }
      }
      return;
    }

    if (eventType === "message_delta") {
      if (applyAnthropicUsageObject(this.usage, eventObj["usage"])) {
        this.hasUsage = true;
      }
    }
  }
}
