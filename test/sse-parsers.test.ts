import { describe, expect, it } from "vitest";
import {
  AnthropicUsageExtractor,
  BedrockUsageExtractor,
  GeminiUsageExtractor,
  OpenAiUsageExtractor,
  parseBedrockRequest,
  parseOpenAiRequest,
} from "../src/providers/index.js";
import { buildProviderBudgetError } from "../src/errors.js";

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

  it("extracts Azure deployment model from path and parses Bedrock Converse/InvokeModel usage and 429 errors", () => {
    const azureBody = Buffer.from(
      JSON.stringify({ messages: [{ role: "user", content: "hi" }], max_tokens: 256 }),
      "utf8",
    );
    const parsedAzure = parseOpenAiRequest(
      "POST",
      "/openai/deployments/gpt-4o-prod/chat/completions",
      azureBody,
      4096,
    );
    expect(parsedAzure.model).toBe("gpt-4o-prod");
    expect(parsedAzure.estimatedOutputTokens).toBe(256);

    const bedrockBody = Buffer.from(
      JSON.stringify({
        messages: [{ role: "user", content: [{ text: "hello" }] }],
        inferenceConfig: { maxTokens: 512 },
      }),
      "utf8",
    );
    const parsedBedrock = parseBedrockRequest(
      "POST",
      "/model/anthropic.claude-3-5-sonnet-20241022-v2%3A0/converse",
      bedrockBody,
      4096,
    );
    expect(parsedBedrock.model).toBe("anthropic.claude-3-5-sonnet-20241022-v2:0");
    expect(parsedBedrock.stream).toBe(false);
    expect(parsedBedrock.estimatedOutputTokens).toBe(512);

    const converseExtractor = new BedrockUsageExtractor(false);
    converseExtractor.onChunk(
      JSON.stringify({
        usage: {
          inputTokens: 200,
          outputTokens: 60,
          cacheReadInputTokens: 100,
          cacheWriteInputTokens: 50,
        },
      }),
    );
    converseExtractor.finish();
    expect(converseExtractor.getUsage()).toEqual({
      inputTokens: 200,
      outputTokens: 60,
      cacheReadTokens: 100,
      cacheWriteTokens: 50,
    });

    const invokeExtractor = new BedrockUsageExtractor(false);
    invokeExtractor.onChunk(
      JSON.stringify({
        usage: {
          input_tokens: 150,
          output_tokens: 45,
          cache_read_input_tokens: 30,
          cache_creation_input_tokens: 20,
        },
      }),
    );
    invokeExtractor.finish();
    expect(invokeExtractor.getUsage()).toEqual({
      inputTokens: 150,
      outputTokens: 45,
      cacheReadTokens: 30,
      cacheWriteTokens: 20,
    });

    const titanExtractor = new BedrockUsageExtractor(false);
    titanExtractor.onChunk(
      JSON.stringify({
        inputTextTokenCount: 12,
        results: [{ tokenCount: 34, outputText: "ok" }],
      }),
    );
    titanExtractor.finish();
    expect(titanExtractor.getUsage()).toEqual({
      inputTokens: 12,
      outputTokens: 34,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });

    const metricsExtractor = new BedrockUsageExtractor(false);
    metricsExtractor.onChunk(
      JSON.stringify({
        "amazon-bedrock-invocationMetrics": {
          inputTokenCount: 80,
          outputTokenCount: 25,
          cacheReadInputTokenCount: 10,
          cacheWriteInputTokenCount: 5,
        },
      }),
    );
    metricsExtractor.finish();
    expect(metricsExtractor.getUsage()).toEqual({
      inputTokens: 80,
      outputTokens: 25,
      cacheReadTokens: 10,
      cacheWriteTokens: 5,
    });

    const emptyUsageExtractor = new BedrockUsageExtractor(false);
    emptyUsageExtractor.onChunk(JSON.stringify({ usage: {} }));
    emptyUsageExtractor.finish();
    expect(emptyUsageExtractor.getUsage()).toBeNull();

    const fallbackAfterEmptyUsage = new BedrockUsageExtractor(false);
    fallbackAfterEmptyUsage.onChunk(
      JSON.stringify({
        usage: {},
        message: { model: "claude-sonnet-4" },
        "amazon-bedrock-invocationMetrics": {
          inputTokenCount: 40,
          outputTokenCount: 15,
        },
      }),
    );
    fallbackAfterEmptyUsage.finish();
    expect(fallbackAfterEmptyUsage.getModel()).toBe("claude-sonnet-4");
    expect(fallbackAfterEmptyUsage.getUsage()).toEqual({
      inputTokens: 40,
      outputTokens: 15,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });

    const errResp = buildProviderBudgetError("bedrock", {
      kind: "session_usd",
      limit: 1,
      spentUsd: 1,
      reservedUsd: 0,
      estimatedUsd: 0.1,
      message: "Budget exceeded",
    });
    expect(errResp.statusCode).toBe(429);
    expect(JSON.parse(errResp.body)).toEqual({ message: "Budget exceeded" });
  });
});
