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

function isChatCompletionsPath(upstreamPath: string): boolean {
  return upstreamPath.endsWith("/chat/completions");
}

function extractAzureDeploymentFromPath(upstreamPath: string): string | null {
  const match = upstreamPath.match(/\/openai\/deployments\/([^/]+)\//);
  if (!match?.[1]) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function parseOpenAiRequest(
  method: string,
  upstreamPath: string,
  body: Buffer,
  defaultOutputTokens: number,
): ParsedRequestInfo {
  const isBillable = method.toUpperCase() === "POST";

  const pathDeployment = extractAzureDeploymentFromPath(upstreamPath);

  if (body.length === 0) {
    return {
      model: pathDeployment,
      stream: false,
      estimatedInputTokens: 0,
      estimatedOutputTokens: isBillable ? defaultOutputTokens : 0,
      isBillable,
      body,
    };
  }

  let model: string | null = pathDeployment;
  let stream = false;
  let estimatedOutputTokens = isBillable ? defaultOutputTokens : 0;
  let outboundBody = body;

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

      const maxTokens =
        readNonNegativeNumber(obj["max_completion_tokens"]) ??
        readNonNegativeNumber(obj["max_output_tokens"]) ??
        readNonNegativeNumber(obj["max_tokens"]);

      if (isBillable && maxTokens !== undefined) {
        estimatedOutputTokens = maxTokens;
      }

      // Inject stream_options.include_usage = true on streaming /chat/completions when absent.
      if (stream && isChatCompletionsPath(upstreamPath)) {
        const existingStreamOpts = obj["stream_options"];
        if (existingStreamOpts === undefined || existingStreamOpts === null) {
          obj["stream_options"] = { include_usage: true };
          outboundBody = Buffer.from(JSON.stringify(obj), "utf8");
        } else if (
          typeof existingStreamOpts === "object" &&
          !Array.isArray(existingStreamOpts)
        ) {
          const streamOptsObj = existingStreamOpts as Record<string, unknown>;
          if (streamOptsObj["include_usage"] === undefined) {
            streamOptsObj["include_usage"] = true;
            outboundBody = Buffer.from(JSON.stringify(obj), "utf8");
          }
        }
      }
    }
  } catch {
    // Non-JSON payload; pass through untouched.
  }

  return {
    model,
    stream,
    estimatedInputTokens: isBillable ? estimateTokensFromBytes(body.length) : 0,
    estimatedOutputTokens,
    isBillable,
    body: outboundBody,
  };
}

function parseOpenAiUsageObject(usageObj: unknown): TokenUsage | null {
  if (!usageObj || typeof usageObj !== "object" || Array.isArray(usageObj)) {
    return null;
  }
  const usage = usageObj as Record<string, unknown>;

  // Chat Completions shape: prompt_tokens / completion_tokens / prompt_tokens_details.cached_tokens
  const promptTokens = readNonNegativeNumber(usage["prompt_tokens"]);
  const completionTokens = readNonNegativeNumber(usage["completion_tokens"]);
  if (promptTokens !== undefined || completionTokens !== undefined) {
    let cachedTokens = 0;
    const details = usage["prompt_tokens_details"];
    if (details && typeof details === "object" && !Array.isArray(details)) {
      cachedTokens =
        readNonNegativeNumber((details as Record<string, unknown>)["cached_tokens"]) ?? 0;
    }
    const totalPrompt = promptTokens ?? 0;
    const clampedCache = Math.min(totalPrompt, cachedTokens);
    return {
      inputTokens: Math.max(0, totalPrompt - clampedCache),
      outputTokens: completionTokens ?? 0,
      cacheReadTokens: clampedCache,
      cacheWriteTokens: 0,
    };
  }

  // Responses API shape: input_tokens / output_tokens / input_tokens_details.cached_tokens
  const inputTokens = readNonNegativeNumber(usage["input_tokens"]);
  const outputTokens = readNonNegativeNumber(usage["output_tokens"]);
  if (inputTokens !== undefined || outputTokens !== undefined) {
    let cachedTokens = 0;
    const details = usage["input_tokens_details"];
    if (details && typeof details === "object" && !Array.isArray(details)) {
      cachedTokens =
        readNonNegativeNumber((details as Record<string, unknown>)["cached_tokens"]) ?? 0;
    }
    const totalInput = inputTokens ?? 0;
    const clampedCache = Math.min(totalInput, cachedTokens);
    return {
      inputTokens: Math.max(0, totalInput - clampedCache),
      outputTokens: outputTokens ?? 0,
      cacheReadTokens: clampedCache,
      cacheWriteTokens: 0,
    };
  }

  return null;
}

export class OpenAiUsageExtractor implements UsageExtractor {
  private readonly isSse: boolean;
  private readonly sseParser?: SseParser;
  private jsonBuffer = "";
  private usage: TokenUsage = emptyUsage();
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
      this.extractFromObject(parsed);
    } catch {
      // Non-JSON response body.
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

    try {
      const parsed: unknown = JSON.parse(trimmed);
      this.extractFromObject(parsed);
    } catch {
      // Ignore malformed chunks.
    }
  }

  private extractFromObject(parsed: unknown): void {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return;
    }
    const obj = parsed as Record<string, unknown>;

    if (typeof obj["model"] === "string" && obj["model"].trim() !== "") {
      this.model = obj["model"].trim();
    }

    const directUsage = parseOpenAiUsageObject(obj["usage"]);
    if (directUsage) {
      this.usage = directUsage;
      this.hasUsage = true;
    }

    // OpenAI Responses API SSE events wrap response metadata under `response`.
    const nestedResponse = obj["response"];
    if (nestedResponse && typeof nestedResponse === "object" && !Array.isArray(nestedResponse)) {
      const respObj = nestedResponse as Record<string, unknown>;
      if (typeof respObj["model"] === "string" && respObj["model"].trim() !== "") {
        this.model = respObj["model"].trim();
      }
      const nestedUsage = parseOpenAiUsageObject(respObj["usage"]);
      if (nestedUsage) {
        this.usage = nestedUsage;
        this.hasUsage = true;
      }
    }
  }
}
