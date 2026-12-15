export type ProviderId = "anthropic" | "openai" | "gemini" | "bedrock" | "azure" | "upstream";

export type WireFormat = "anthropic" | "openai" | "gemini" | "bedrock";

export interface TokenUsage {
  /** Non-cached input tokens billed at standard input rate. */
  inputTokens: number;
  /** Output tokens (including reasoning/thinking tokens billed at output rate). */
  outputTokens: number;
  /** Prompt-cache read tokens billed at cache_read rate. */
  cacheReadTokens: number;
  /** Prompt-cache creation tokens billed at cache_write rate. */
  cacheWriteTokens: number;
}

export interface ParsedRequestInfo {
  model: string | null;
  stream: boolean;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  /** Non-generation metadata endpoints (e.g. GET /v1/models) do not reserve output tokens. */
  isBillable: boolean;
  /** Request body to forward upstream (may include injected stream_options). */
  body: Buffer;
}

export interface UsageExtractor {
  /** Feed a decoded UTF-8 chunk from a streaming or non-streaming response. */
  onChunk(chunk: string): void;
  /** Flush any trailing buffered line or JSON payload once the stream completes. */
  finish(): void;
  /** Normalized token usage observed so far, or null if none reported. */
  getUsage(): TokenUsage | null;
  /** Model identifier reported by the upstream response, if any. */
  getModel(): string | null;
}

export function emptyUsage(): TokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
}

export function estimateTokensFromBytes(byteLength: number): number {
  if (byteLength <= 0) {
    return 0;
  }
  return Math.ceil(byteLength / 4);
}
