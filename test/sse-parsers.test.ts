import { describe, expect, it } from "vitest";
import {
  AnthropicUsageExtractor,
  GeminiUsageExtractor,
  OpenAiUsageExtractor,
  parseOpenAiRequest,
} from "../src/providers/index.js";

describe("provider request parsers & incremental SSE usage extractors", () => {
  it("parses Anthropic SSE message_start and message_delta across arbitrary chunk splits", () => {
    const extractor = new AnthropicUsageExtractor(true);

    const payload = [
      "event: message_start\r\n",
      'data: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4-20250514","usage":{"input_tokens":120,"cache_creation_input_tokens":400,"cache_read_input_tokens":1500,"output_tokens":1}}}\r\n\r\n',
      "event: content_block_delta\r\n",
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}\r\n\r\n',
      "event: message_delta\r\n",
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":85}}\r\n\r\n',
      "event: message_stop\r\n",
      'data: {"type":"message_stop"}\r\n\r\n',
    ].join("");

    // Feed 17-character fragments to stress chunk boundaries.
    for (let i = 0; i < payload.length; i += 17) {
      extractor.onChunk(payload.slice(i, i + 17));
    }
    extractor.finish();

    expect(extractor.getModel()).toBe("claude-sonnet-4-20250514");
    expect(extractor.getUsage()).toEqual({
      inputTokens: 120,
      outputTokens: 85,
      cacheReadTokens: 1500,
      cacheWriteTokens: 400,
    });
  });

  it("injects stream_options.include_usage on streaming OpenAI chat completions only when absent", () => {
    const rawChat = Buffer.from(
      JSON.stringify({
        model: "gpt-4o",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
      "utf8",
    );
    const parsedChat = parseOpenAiRequest("POST", "/v1/chat/completions", rawChat, 4096);
    const outboundChat = JSON.parse(parsedChat.body.toString("utf8")) as Record<string, unknown>;
    expect(outboundChat["stream_options"]).toEqual({ include_usage: true });

    // Must not inject stream_options on /v1/responses.
    const rawResponses = Buffer.from(
      JSON.stringify({
        model: "gpt-5",
        stream: true,
        input: "hi",
        max_output_tokens: 512,
      }),
      "utf8",
    );
    const parsedResponses = parseOpenAiRequest("POST", "/v1/responses", rawResponses, 4096);
    const outboundResponses = JSON.parse(parsedResponses.body.toString("utf8")) as Record<
      string,
      unknown
    >;
    expect(outboundResponses["stream_options"]).toBeUndefined();
    expect(parsedResponses.estimatedOutputTokens).toBe(512);
  });

  it("extracts OpenAI chat SSE usage and subtracts cached_tokens from prompt_tokens", () => {
    const extractor = new OpenAiUsageExtractor(true);

    extractor.onChunk(
      'data: {"id":"chatcmpl-1","model":"gpt-4o-2024-11-20","choices":[{"delta":{"content":"ok"}}]}\n\n',
    );
    extractor.onChunk(
      'data: {"id":"chatcmpl-1","model":"gpt-4o-2024-11-20","choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":200,"prompt_tokens_details":{"cached_tokens":400}}}\n\n',
    );
    extractor.onChunk("data: [DONE]\n\n");
    extractor.finish();

    expect(extractor.getModel()).toBe("gpt-4o-2024-11-20");
    expect(extractor.getUsage()).toEqual({
      inputTokens: 600,
      outputTokens: 200,
      cacheReadTokens: 400,
      cacheWriteTokens: 0,
    });
  });

  it("extracts OpenAI /v1/responses SSE response.completed usage", () => {
    const extractor = new OpenAiUsageExtractor(true);
    extractor.onChunk(
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","model":"gpt-5","usage":{"input_tokens":500,"input_tokens_details":{"cached_tokens":100},"output_tokens":90}}}\n\n',
    );
    extractor.finish();

    expect(extractor.getModel()).toBe("gpt-5");
    expect(extractor.getUsage()).toEqual({
      inputTokens: 400,
      outputTokens: 90,
      cacheReadTokens: 100,
      cacheWriteTokens: 0,
    });
  });

  it("extracts Gemini SSE and JSON usageMetadata including thoughts and cached tokens", () => {
    const sseExtractor = new GeminiUsageExtractor(true);
    sseExtractor.onChunk(
      'data: {"candidates":[{"content":{"parts":[{"text":"part1"}]}}],"usageMetadata":{"promptTokenCount":500,"candidatesTokenCount":10}}\n\n',
    );
    sseExtractor.onChunk(
      'data: {"candidates":[{"content":{"parts":[{"text":"part2"}]}}],"modelVersion":"gemini-2.5-flash","usageMetadata":{"promptTokenCount":500,"cachedContentTokenCount":200,"candidatesTokenCount":40,"thoughtsTokenCount":60,"totalTokenCount":600}}\n\n',
    );
    sseExtractor.finish();

    expect(sseExtractor.getModel()).toBe("gemini-2.5-flash");
    expect(sseExtractor.getUsage()).toEqual({
      inputTokens: 300,
      outputTokens: 100,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
    });

    const jsonArrayExtractor = new GeminiUsageExtractor(false);
    jsonArrayExtractor.onChunk(
      JSON.stringify([
        { candidates: [], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5 } },
        {
          candidates: [],
          modelVersion: "gemini-2.5-pro",
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 25 },
        },
      ]),
    );
    jsonArrayExtractor.finish();
    expect(jsonArrayExtractor.getModel()).toBe("gemini-2.5-pro");
    expect(jsonArrayExtractor.getUsage()).toEqual({
      inputTokens: 100,
      outputTokens: 25,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });
});
