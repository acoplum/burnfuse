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

export function extractBedrockModelFromPath(upstreamPath: string): string | null {
  const match = upstreamPath.match(
    /\/model\/([^/]+)\/(?:invoke-with-response-stream|invoke|converse-stream|converse)(?:\/|$)/,
  );
  if (!match?.[1]) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function parseBedrockRequest(
  method: string,
  upstreamPath: string,
  body: Buffer,
  defaultOutputTokens: number,
): ParsedRequestInfo {
  const isBillable = method.toUpperCase() === "POST";
  const pathModel = extractBedrockModelFromPath(upstreamPath);
  const stream =
    upstreamPath.includes("invoke-with-response-stream") ||
    upstreamPath.includes("converse-stream");

  if (body.length === 0) {
    return {
      model: pathModel,
      stream,
      estimatedInputTokens: 0,
      estimatedOutputTokens: isBillable ? defaultOutputTokens : 0,
      isBillable,
      body,
    };
  }

  let model = pathModel;
  let estimatedOutputTokens = isBillable ? defaultOutputTokens : 0;

  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      if (!model && typeof obj["modelId"] === "string" && obj["modelId"].trim() !== "") {
        model = obj["modelId"].trim();
      }

      const inferenceConfig =
        obj["inferenceConfig"] &&
        typeof obj["inferenceConfig"] === "object" &&
        !Array.isArray(obj["inferenceConfig"])
          ? (obj["inferenceConfig"] as Record<string, unknown>)
          : undefined;

      const maxTokens =
        readNonNegativeNumber(inferenceConfig?.["maxTokens"]) ??
        readNonNegativeNumber(obj["max_tokens"]) ??
        readNonNegativeNumber(obj["maxTokens"]) ??
        readNonNegativeNumber(obj["max_gen_len"]);

      if (isBillable && maxTokens !== undefined) {
        estimatedOutputTokens = maxTokens;
      }
    }
  } catch {
    // Preserve raw payload if JSON parsing fails.
  }

  return {
    model,
    stream,
    estimatedInputTokens: estimateTokensFromBytes(body.length),
    estimatedOutputTokens,
    isBillable,
    body,
  };
}

export class BedrockUsageExtractor implements UsageExtractor {
  private readonly isSse: boolean;
  private readonly sseParser: SseParser;
  private readonly jsonChunks: string[] = [];
  private model: string | null = null;
  private usage: TokenUsage | null = null;

  constructor(isSse: boolean) {
    this.isSse = isSse;
    this.sseParser = new SseParser((evt) => {
      this.processPayload(evt.data);
    });
  }

  onChunk(chunk: string): void {
    if (this.isSse) {
      this.sseParser.feed(chunk);
    } else {
      this.jsonChunks.push(chunk);
    }
  }

  finish(): void {
    if (this.isSse) {
      this.sseParser.finish();
    } else if (this.jsonChunks.length > 0) {
      this.processPayload(this.jsonChunks.join(""));
      this.jsonChunks.length = 0;
    }
  }

  getUsage(): TokenUsage | null {
    return this.usage ? { ...this.usage } : null;
  }

  getModel(): string | null {
    return this.model;
  }

  private processPayload(raw: string): void {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "[DONE]") {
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

    const obj = parsed as Record<string, unknown>;
    if (typeof obj["model"] === "string" && obj["model"].trim() !== "") {
      this.model = obj["model"].trim();
    }

    const usageObj =
      obj["usage"] && typeof obj["usage"] === "object" && !Array.isArray(obj["usage"])
        ? (obj["usage"] as Record<string, unknown>)
        : undefined;

    if (usageObj) {
      // Converse API uses camelCase; Anthropic InvokeModel uses snake_case.
      const inputTokens =
        readNonNegativeNumber(usageObj["inputTokens"]) ??
        readNonNegativeNumber(usageObj["input_tokens"]) ??
        0;
      const outputTokens =
        readNonNegativeNumber(usageObj["outputTokens"]) ??
        readNonNegativeNumber(usageObj["output_tokens"]) ??
        0;
      const cacheReadTokens =
        readNonNegativeNumber(usageObj["cacheReadInputTokens"]) ??
        readNonNegativeNumber(usageObj["cache_read_input_tokens"]) ??
        0;
      const cacheWriteTokens =
        readNonNegativeNumber(usageObj["cacheWriteInputTokens"]) ??
        readNonNegativeNumber(usageObj["cache_creation_input_tokens"]) ??
        0;

      const current = this.usage ?? emptyUsage();
      this.usage = {
        inputTokens: Math.max(current.inputTokens, inputTokens),
        outputTokens: Math.max(current.outputTokens, outputTokens),
        cacheReadTokens: Math.max(current.cacheReadTokens, cacheReadTokens),
        cacheWriteTokens: Math.max(current.cacheWriteTokens, cacheWriteTokens),
      };
      return;
    }

    // Meta Llama / Titan InvokeModel top-level token fields.
    const promptCount =
      readNonNegativeNumber(obj["prompt_token_count"]) ??
      readNonNegativeNumber(obj["inputTextTokenCount"]);
    const genCount = readNonNegativeNumber(obj["generation_token_count"]);
    if (promptCount !== undefined || genCount !== undefined) {
      const current = this.usage ?? emptyUsage();
      this.usage = {
        inputTokens: Math.max(current.inputTokens, promptCount ?? 0),
        outputTokens: Math.max(current.outputTokens, genCount ?? 0),
        cacheReadTokens: current.cacheReadTokens,
        cacheWriteTokens: current.cacheWriteTokens,
      };
    }
  }
}
