import { AnthropicUsageExtractor, parseAnthropicRequest } from "./anthropic.js";
import { GeminiUsageExtractor, parseGeminiRequest } from "./gemini.js";
import { OpenAiUsageExtractor, parseOpenAiRequest } from "./openai.js";
import type { ParsedRequestInfo, UsageExtractor, WireFormat } from "./types.js";

export * from "./types.js";
export { SseParser, type SseEvent } from "./sse.js";
export { AnthropicUsageExtractor, parseAnthropicRequest } from "./anthropic.js";
export { OpenAiUsageExtractor, parseOpenAiRequest } from "./openai.js";
export {
  GeminiUsageExtractor,
  parseGeminiRequest,
  extractGeminiModelFromPath,
} from "./gemini.js";

export function parseProviderRequest(
  wireFormat: WireFormat,
  method: string,
  upstreamPath: string,
  body: Buffer,
  defaultOutputTokens: number,
): ParsedRequestInfo {
  switch (wireFormat) {
    case "anthropic":
      return parseAnthropicRequest(method, upstreamPath, body, defaultOutputTokens);
    case "openai":
      return parseOpenAiRequest(method, upstreamPath, body, defaultOutputTokens);
    case "gemini":
      return parseGeminiRequest(method, upstreamPath, body, defaultOutputTokens);
  }
}

export function createUsageExtractor(wireFormat: WireFormat, isSse: boolean): UsageExtractor {
  switch (wireFormat) {
    case "anthropic":
      return new AnthropicUsageExtractor(isSse);
    case "openai":
      return new OpenAiUsageExtractor(isSse);
    case "gemini":
      return new GeminiUsageExtractor(isSse);
  }
}
