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

export function extractGeminiModelFromPath(upstreamPath: string): string | null {
  const match = /\/models\/([^/:?]+)/.exec(upstreamPath);
  if (match && match[1]) {
    return decodeURIComponent(match[1]);
  }
  return null;
}

export function parseGeminiRequest(
  method: string,
  upstreamPath: string,
  body: Buffer,
  defaultOutputTokens: number,
): ParsedRequestInfo {
  const isBillable =
    method.toUpperCase() === "POST" && !upstreamPath.includes(":countTokens");
  const stream = upstreamPath.includes(":streamGenerateContent");
  const model = extractGeminiModelFromPath(upstreamPath);

  let estimatedOutputTokens = isBillable ? defaultOutputTokens : 0;

  if (body.length > 0 && isBillable) {
    try {
      const parsed: unknown = JSON.parse(body.toString("utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const genConfig = obj["generationConfig"];
        if (genConfig && typeof genConfig === "object" && !Array.isArray(genConfig)) {
          const maxOut = readNonNegativeNumber(
            (genConfig as Record<string, unknown>)["maxOutputTokens"],
          );
          if (maxOut !== undefined) {
            estimatedOutputTokens = maxOut;
          }
        }
      }
    } catch {
      // Non-JSON payload; fall back to raw byte estimate.
    }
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

function parseGeminiUsageMetadata(usageObj: unknown): TokenUsage | null {
  if (!usageObj || typeof usageObj !== "object" || Array.isArray(usageObj)) {
    return null;
  }
  const meta = usageObj as Record<string, unknown>;

  const promptTokens = readNonNegativeNumber(meta["promptTokenCount"]);
  const candidatesTokens = readNonNegativeNumber(meta["candidatesTokenCount"]);
  const thoughtsTokens = readNonNegativeNumber(meta["thoughtsTokenCount"]);
  const cachedTokens = readNonNegativeNumber(meta["cachedContentTokenCount"]);
  const totalTokens = readNonNegativeNumber(meta["totalTokenCount"]);

  if (
    promptTokens === undefined &&
    candidatesTokens === undefined &&
    thoughtsTokens === undefined &&
    totalTokens === undefined
  ) {
    return null;
  }

  const totalPrompt = promptTokens ?? 0;
  const cacheRead = Math.min(totalPrompt, cachedTokens ?? 0);
  const inputTokens = Math.max(0, totalPrompt - cacheRead);

  let outputTokens: number;
  if (candidatesTokens !== undefined || thoughtsTokens !== undefined) {
    outputTokens = (candidatesTokens ?? 0) + (thoughtsTokens ?? 0);
  } else if (totalTokens !== undefined) {
    outputTokens = Math.max(0, totalTokens - totalPrompt);
  } else {
    outputTokens = 0;
  }

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: 0,
  };
}

export class GeminiUsageExtractor implements UsageExtractor {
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
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          this.extractFromObject(item);
        }
      } else {
        this.extractFromObject(parsed);
      }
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
      // Ignore malformed SSE chunks.
    }
  }

  private extractFromObject(parsed: unknown): void {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return;
    }
    const obj = parsed as Record<string, unknown>;

    if (typeof obj["modelVersion"] === "string" && obj["modelVersion"].trim() !== "") {
      this.model = obj["modelVersion"].trim();
    }

    const extracted = parseGeminiUsageMetadata(obj["usageMetadata"]);
    if (extracted) {
      this.usage = extracted;
      this.hasUsage = true;
    }
  }
}
