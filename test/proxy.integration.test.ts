import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type BurnFuseConfig } from "../src/config.js";
import {
  createBurnFuseProxy,
  type BurnFuseProxy,
  type RequestTelemetryEvent,
} from "../src/proxy.js";

interface MockServerHandle {
  url: string;
  server: Server;
  close: () => Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function startMockServer(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<MockServerHandle> {
  const server = createServer((req, res) => {
    void handler(req, res);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    server,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeIdleConnections?.();
      });
    },
  };
}

function makeProxyConfig(overrides: Partial<BurnFuseConfig> = {}): BurnFuseConfig {
  return {
    ...DEFAULT_CONFIG,
    port: 0,
    quiet: true,
    upstream: {
      ...DEFAULT_CONFIG.upstream,
      ...(overrides.upstream ?? {}),
    },
    budgets: {
      ...DEFAULT_CONFIG.budgets,
      ...(overrides.budgets ?? {}),
    },
    receipt: {
      path: null,
      hash_chain: true,
      ...(overrides.receipt ?? {}),
    },
    ...overrides,
  };
}

describe("BurnFuseProxy real HTTP/SSE integration", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  async function launchProxy(
    config: BurnFuseConfig,
    events?: RequestTelemetryEvent[],
  ): Promise<{ proxy: BurnFuseProxy; url: string }> {
    const proxy = createBurnFuseProxy({
      config,
      onRequest: events ? (ev) => events.push(ev) : undefined,
    });
    const bound = await proxy.start();
    cleanups.push(() => proxy.stop());
    return { proxy, url: bound.url };
  }

  it("streams Anthropic SSE chunk-by-chunk without buffering, reconciles exact cache tokens, and blocks pre-egress", async () => {
    let upstreamHits = 0;
    let releaseSecondChunk!: () => void;
    const secondChunkGate = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });

    const mockAnthropic = await startMockServer(async (req, res) => {
      upstreamHits += 1;
      expect(req.url).toBe("/v1/messages");
      expect(req.headers["x-api-key"]).toBe("test-anthropic-key");
      await readBody(req);

      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        "event: message_start\n" +
          'data: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4-20250514","usage":{"input_tokens":10000,"cache_read_input_tokens":100000,"cache_creation_input_tokens":20000,"output_tokens":1}}}\n\n',
      );
      res.write(
        "event: content_block_delta\n" +
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"CHUNK_ONE"}}\n\n',
      );

      // Hold stream open until client verifies CHUNK_ONE arrived (proves zero buffering).
      await secondChunkGate;

      res.write(
        "event: content_block_delta\n" +
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"CHUNK_TWO"}}\n\n',
      );
      res.write(
        "event: message_delta\n" +
          'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2000}}\n\n',
      );
      res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      res.end();
    });
    cleanups.push(() => mockAnthropic.close());

    // Expected exact cost for claude-sonnet-4 ($3 in, $15 out, $0.30 cr, $3.75 cw per 1M):
    // input: 10,000 * 3 / 1M = $0.03
    // cache_read: 100,000 * 0.30 / 1M = $0.03
    // cache_write: 20,000 * 3.75 / 1M = $0.075
    // output: 2,000 * 15 / 1M = $0.03
    // total = $0.165
    const events: RequestTelemetryEvent[] = [];
    const { proxy, url } = await launchProxy(
      makeProxyConfig({
        upstream: {
          mode: "auto",
          anthropic: mockAnthropic.url,
          openai: DEFAULT_CONFIG.upstream.openai,
          gemini: DEFAULT_CONFIG.upstream.gemini,
        },
        budgets: {
          session_usd: 0.2,
          hourly_usd: 10,
          daily_usd: 25,
          max_tokens_per_request: 150_000,
          on_exceed: "block",
        },
      }),
      events,
    );

    const res1 = await fetch(`${url}/anthropic/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": "test-anthropic-key",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-20250514",
        max_tokens: 4000, // reserves ~$0.06 (< $0.20 cap)
        stream: true,
        messages: [{ role: "user", content: "Stream test" }],
      }),
    });

    expect(res1.status).toBe(200);
    expect(res1.headers.get("content-type")).toContain("text/event-stream");

    const reader = res1.body!.getReader();
    const decoder = new TextDecoder();
    let streamedSoFar = "";

    // Wait until CHUNK_ONE arrives BEFORE releasing secondChunkGate.
    while (!streamedSoFar.includes("CHUNK_ONE")) {
      const { done, value } = await reader.read();
      expect(done).toBe(false);
      streamedSoFar += decoder.decode(value, { stream: true });
    }
    expect(streamedSoFar).toContain("CHUNK_ONE");
    expect(streamedSoFar).not.toContain("CHUNK_TWO");

    // Now let the mock server finish streaming CHUNK_TWO + usage.
    releaseSecondChunk();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      streamedSoFar += decoder.decode(value, { stream: true });
    }
    expect(streamedSoFar).toContain("CHUNK_TWO");

    // Wait a microtask for proxy post-stream reconciliation.
    await new Promise((r) => setTimeout(r, 20));

    expect(upstreamHits).toBe(1);
    expect(proxy.budget.getSnapshot().sessionSpentUsd).toBeCloseTo(0.165, 6);
    expect(proxy.budget.getSnapshot().activeReservedUsd).toBe(0);
    expect(events[0]?.usage).toEqual({
      inputTokens: 10_000,
      outputTokens: 2_000,
      cacheReadTokens: 100_000,
      cacheWriteTokens: 20_000,
    });

    // Second request estimates ~$0.06 -> 0.165 + 0.06 = $0.225 > $0.20 cap -> BLOCKED BEFORE EGRESS!
    const res2 = await fetch(`${url}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4-20250514",
        max_tokens: 4000,
        stream: true,
        messages: [{ role: "user", content: "This must be blocked" }],
      }),
    });

    expect(res2.status).toBe(429);
    expect(res2.headers.get("x-should-retry")).toBe("false");
    expect(res2.headers.get("x-burnfuse-blocked")).toBe("budget");
    const errBody = (await res2.json()) as {
      type: string;
      error: { type: string; message: string };
    };
    expect(errBody.type).toBe("error");
    expect(errBody.error.type).toBe("rate_limit_error");
    expect(errBody.error.message).toContain("[BurnFuse]");

    // Upstream MUST NOT have been called a second time.
    expect(upstreamHits).toBe(1);
  });

  it("injects stream_options on OpenAI chat SSE, supports /v1/responses, and blocks pre-egress with rate_limit_exceeded", async () => {
    let chatHits = 0;
    let responsesHits = 0;
    let observedChatBody: Record<string, unknown> | null = null;
    let observedResponsesBody: Record<string, unknown> | null = null;

    let releaseChatChunk2!: () => void;
    const chatGate = new Promise<void>((resolve) => {
      releaseChatChunk2 = resolve;
    });

    const mockOpenAi = await startMockServer(async (req, res) => {
      const bodyStr = await readBody(req);
      const bodyObj = JSON.parse(bodyStr) as Record<string, unknown>;

      if (req.url === "/v1/chat/completions") {
        chatHits += 1;
        observedChatBody = bodyObj;

        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          'data: {"id":"chatcmpl-1","model":"gpt-4o","choices":[{"delta":{"content":"OAI_ONE"}}]}\n\n',
        );
        await chatGate;
        res.write(
          'data: {"id":"chatcmpl-1","model":"gpt-4o","choices":[{"delta":{"content":"OAI_TWO"}}]}\n\n',
        );
        // gpt-4o: $2.50 in, $10.00 out, $1.25 cache_read per 1M
        // prompt_tokens=20000 (cached=10000 -> 10000 non-cached + 10000 cached), completion=5000
        // cost = (10000*2.5 + 10000*1.25 + 5000*10) / 1M = 0.025 + 0.0125 + 0.05 = $0.0875
        res.write(
          'data: {"id":"chatcmpl-1","model":"gpt-4o","choices":[],"usage":{"prompt_tokens":20000,"completion_tokens":5000,"prompt_tokens_details":{"cached_tokens":10000}}}\n\n',
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (req.url === "/v1/responses") {
        responsesHits += 1;
        observedResponsesBody = bodyObj;

        res.writeHead(200, { "content-type": "text/event-stream" });
        // gpt-5: $1.25 in, $10.00 out, $0.125 cache_read per 1M
        // input=10000 (cached=0), output=1000 -> 0.0125 + 0.01 = $0.0225
        res.write(
          'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","model":"gpt-5","usage":{"input_tokens":10000,"output_tokens":1000}}}\n\n',
        );
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    });
    cleanups.push(() => mockOpenAi.close());

    const { proxy, url } = await launchProxy(
      makeProxyConfig({
        upstream: {
          mode: "auto",
          anthropic: DEFAULT_CONFIG.upstream.anthropic,
          openai: mockOpenAi.url,
          gemini: DEFAULT_CONFIG.upstream.gemini,
        },
        budgets: {
          session_usd: 0.13,
          hourly_usd: 10,
          daily_usd: 25,
          max_tokens_per_request: 150_000,
          on_exceed: "block",
        },
      }),
    );

    // 1. Streaming /openai/v1/chat/completions WITHOUT stream_options
    const res1 = await fetch(`${url}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4o",
        stream: true,
        max_tokens: 4000, // reserves ~$0.04
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    expect(res1.status).toBe(200);

    const reader = res1.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("OAI_ONE")) {
      const { done, value } = await reader.read();
      expect(done).toBe(false);
      text += decoder.decode(value, { stream: true });
    }
    expect(text).not.toContain("OAI_TWO");
    releaseChatChunk2();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    expect(text).toContain("OAI_TWO");
    await new Promise((r) => setTimeout(r, 20));

    expect(observedChatBody?.["stream_options"]).toEqual({ include_usage: true });
    expect(proxy.budget.getSnapshot().sessionSpentUsd).toBeCloseTo(0.0875, 6);

    // 2. Streaming /openai/v1/responses (must NOT inject stream_options)
    const res2 = await fetch(`${url}/openai/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5",
        stream: true,
        max_output_tokens: 2000, // reserves ~$0.02 -> 0.0875 + 0.02 = 0.1075 <= 0.13
        input: "hello",
      }),
    });
    expect(res2.status).toBe(200);
    await res2.text();
    await new Promise((r) => setTimeout(r, 20));

    expect(responsesHits).toBe(1);
    expect(observedResponsesBody?.["stream_options"]).toBeUndefined();
    expect(proxy.budget.getSnapshot().sessionSpentUsd).toBeCloseTo(0.11, 6);

    // 3. Third request pushes over $0.13 cap -> OpenAI native 429 pre-egress!
    const res3 = await fetch(`${url}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4o",
        stream: true,
        max_tokens: 4000, // reserves ~$0.04 -> 0.11 + 0.04 = 0.15 > 0.13
        messages: [{ role: "user", content: "blocked" }],
      }),
    });
    expect(res3.status).toBe(429);
    const errBody = (await res3.json()) as {
      error: { code: string; type: string; message: string };
    };
    expect(errBody.error.code).toBe("rate_limit_exceeded");
    expect(errBody.error.type).toBe("rate_limit_error");
    expect(errBody.error.message).toContain("[BurnFuse]");
    expect(chatHits).toBe(1);
  });

  it("streams Google Gemini SSE with usageMetadata and blocks pre-egress with RESOURCE_EXHAUSTED", async () => {
    let geminiHits = 0;
    let observedUrl = "";
    let releaseSecondChunk!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });

    const mockGemini = await startMockServer(async (req, res) => {
      geminiHits += 1;
      observedUrl = req.url ?? "";
      await readBody(req);

      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        'data: {"candidates":[{"content":{"parts":[{"text":"GEM_ONE"}]}}],"usageMetadata":{"promptTokenCount":40000,"candidatesTokenCount":1000}}\n\n',
      );
      await gate;
      // gemini-2.5-flash: $0.30 in, $2.50 out, $0.075 cache_read per 1M
      // prompt=40000 (cached=20000 -> 20000 non-cached + 20000 cached), candidates=4000, thoughts=6000 -> out=10000
      // cost = (20000*0.30 + 20000*0.075 + 10000*2.50) / 1M = 0.006 + 0.0015 + 0.025 = $0.0325
      res.write(
        'data: {"candidates":[{"content":{"parts":[{"text":"GEM_TWO"}]}}],"modelVersion":"gemini-2.5-flash","usageMetadata":{"promptTokenCount":40000,"cachedContentTokenCount":20000,"candidatesTokenCount":4000,"thoughtsTokenCount":6000,"totalTokenCount":50000}}\n\n',
      );
      res.end();
    });
    cleanups.push(() => mockGemini.close());

    const { proxy, url } = await launchProxy(
      makeProxyConfig({
        upstream: {
          mode: "auto",
          anthropic: DEFAULT_CONFIG.upstream.anthropic,
          openai: DEFAULT_CONFIG.upstream.openai,
          gemini: mockGemini.url,
        },
        budgets: {
          session_usd: 0.04,
          hourly_usd: 10,
          daily_usd: 25,
          max_tokens_per_request: 150_000,
          on_exceed: "block",
        },
      }),
    );

    const res1 = await fetch(
      `${url}/gemini/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: "hello gemini" }] }],
          generationConfig: { maxOutputTokens: 4000 }, // reserves ~$0.01
        }),
      },
    );
    expect(res1.status).toBe(200);

    const reader = res1.body!.getReader();
    const decoder = new TextDecoder();
    let output = "";
    while (!output.includes("GEM_ONE")) {
      const { done, value } = await reader.read();
      expect(done).toBe(false);
      output += decoder.decode(value, { stream: true });
    }
    expect(output).not.toContain("GEM_TWO");
    releaseSecondChunk();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      output += decoder.decode(value, { stream: true });
    }
    expect(output).toContain("GEM_TWO");
    await new Promise((r) => setTimeout(r, 20));

    expect(observedUrl).toBe("/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse");
    expect(proxy.budget.getSnapshot().sessionSpentUsd).toBeCloseTo(0.0325, 6);

    // Second request exceeds $0.04 -> Gemini RESOURCE_EXHAUSTED 429 before egress!
    const res2 = await fetch(
      `${url}/gemini/v1beta/models/gemini-2.5-flash:generateContent`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: "blocked" }] }],
          generationConfig: { maxOutputTokens: 5000 }, // reserves ~$0.0125 -> 0.0325+0.0125 > 0.04
        }),
      },
    );
    expect(res2.status).toBe(429);
    const errBody = (await res2.json()) as {
      error: { code: number; status: string; message: string };
    };
    expect(errBody.error.code).toBe(429);
    expect(errBody.error.status).toBe("RESOURCE_EXHAUSTED");
    expect(errBody.error.message).toContain("[BurnFuse]");
    expect(geminiHits).toBe(1);
  });

  it("chains cleanly into an OmniRoute-style generic /upstream/* target without duplicating /v1", async () => {
    let observedPath = "";
    let observedStreamOptions: unknown;

    const mockOmniRoute = await startMockServer(async (req, res) => {
      observedPath = req.url ?? "";
      const parsed = JSON.parse(await readBody(req)) as Record<string, unknown>;
      observedStreamOptions = parsed["stream_options"];

      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        'data: {"id":"omni-1","model":"anthropic/claude-haiku-4-5","choices":[{"delta":{"content":"routed"}}]}\n\n',
      );
      // claude-haiku-4-5: $1 in, $5 out per 1M
      // 10000 in ($0.01) + 2000 out ($0.01) = $0.02
      res.write(
        'data: {"id":"omni-1","model":"anthropic/claude-haiku-4-5","choices":[],"usage":{"prompt_tokens":10000,"completion_tokens":2000}}\n\n',
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
    cleanups.push(() => mockOmniRoute.close());

    const { proxy, url } = await launchProxy(
      makeProxyConfig({
        upstream: {
          mode: "custom",
          url: `${mockOmniRoute.url}/v1`,
          anthropic: DEFAULT_CONFIG.upstream.anthropic,
          openai: DEFAULT_CONFIG.upstream.openai,
          gemini: DEFAULT_CONFIG.upstream.gemini,
        },
        budgets: {
          session_usd: 1.0,
          hourly_usd: 10,
          daily_usd: 25,
          max_tokens_per_request: 150_000,
          on_exceed: "block",
        },
      }),
    );

    const res = await fetch(`${url}/upstream/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "anthropic/claude-haiku-4-5",
        stream: true,
        max_tokens: 1000,
        messages: [{ role: "user", content: "via omniroute" }],
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("routed");
    await new Promise((r) => setTimeout(r, 20));

    expect(observedPath).toBe("/v1/chat/completions");
    expect(observedStreamOptions).toEqual({ include_usage: true });
    expect(proxy.budget.getSnapshot().sessionSpentUsd).toBeCloseTo(0.02, 6);
  });

  it("exposes health/status, releases reservation on upstream 500, enforces max_tokens, and supports warn mode", async () => {
    let upstreamHits = 0;
    const mockUpstream = await startMockServer(async (req, res) => {
      upstreamHits += 1;
      await readBody(req);
      if (upstreamHits === 1) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "upstream boom" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: "gpt-4o-mini",
          usage: { prompt_tokens: 1000, completion_tokens: 1000 },
        }),
      );
    });
    cleanups.push(() => mockUpstream.close());

    const { proxy, url } = await launchProxy(
      makeProxyConfig({
        upstream: {
          mode: "auto",
          anthropic: DEFAULT_CONFIG.upstream.anthropic,
          openai: mockUpstream.url,
          gemini: DEFAULT_CONFIG.upstream.gemini,
        },
        budgets: {
          session_usd: 0.0001,
          hourly_usd: 10,
          daily_usd: 25,
          max_tokens_per_request: 1000,
          on_exceed: "warn",
        },
      }),
    );

    const health = await fetch(`${url}/_burnfuse/health`);
    expect(health.status).toBe(200);
    expect(((await health.json()) as { status: string }).status).toBe("ok");

    // 1. Upstream 500 -> reservation released cleanly, $0 spent, warning header present.
    const err500 = await fetch(`${url}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o-mini", max_tokens: 500, messages: [] }),
    });
    expect(err500.status).toBe(500);
    expect(err500.headers.get("x-burnfuse-warning")).toBe("session_usd");
    await err500.text();
    await new Promise((r) => setTimeout(r, 20));
    expect(proxy.budget.getSnapshot().sessionSpentUsd).toBe(0);
    expect(proxy.budget.getSnapshot().activeReservedUsd).toBe(0);

    // 2. Warn mode allows over-cap request and records actual cost.
    const warned = await fetch(`${url}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o-mini", max_tokens: 500, messages: [] }),
    });
    expect(warned.status).toBe(200);
    expect(warned.headers.get("x-burnfuse-warning")).toBe("session_usd");
    await warned.text();
    await new Promise((r) => setTimeout(r, 20));

    const statusRes = await fetch(`${url}/_burnfuse/status`);
    const statusJson = (await statusRes.json()) as {
      budget: { sessionSpentUsd: number; warnedRequests: number };
    };
    expect(statusJson.budget.warnedRequests).toBe(2);
    // gpt-4o-mini: (1000*0.15 + 1000*0.60) / 1M = 0.00075
    expect(statusJson.budget.sessionSpentUsd).toBeCloseTo(0.00075, 7);
  });

  it("blocks oversized requests exceeding max_tokens_per_request before egress and reconciles non-streaming JSON", async () => {
    let hits = 0;
    const mockAnthropic = await startMockServer(async (req, res) => {
      hits += 1;
      await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_sync",
          model: "claude-haiku-4-5",
          usage: {
            input_tokens: 1000,
            output_tokens: 500,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        }),
      );
    });
    cleanups.push(() => mockAnthropic.close());

    const { proxy, url } = await launchProxy(
      makeProxyConfig({
        upstream: {
          mode: "auto",
          anthropic: mockAnthropic.url,
          openai: DEFAULT_CONFIG.upstream.openai,
          gemini: DEFAULT_CONFIG.upstream.gemini,
        },
        budgets: {
          session_usd: 5.0,
          hourly_usd: 10,
          daily_usd: 25,
          max_tokens_per_request: 2000,
          on_exceed: "block",
        },
      }),
    );

    // Oversized max_tokens exceeds max_tokens_per_request (2000) -> blocked pre-egress.
    const blocked = await fetch(`${url}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-haiku-4-5",
        max_tokens: 4000,
        messages: [{ role: "user", content: "too big" }],
      }),
    });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("x-burnfuse-reason")).toBe("max_tokens_per_request");
    expect(hits).toBe(0);

    // Within limit non-streaming JSON succeeds and reconciles exact cost.
    const ok = await fetch(`${url}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-haiku-4-5",
        max_tokens: 500,
        messages: [{ role: "user", content: "fits cleanly" }],
      }),
    });
    expect(ok.status).toBe(200);
    await ok.json();
    await new Promise((r) => setTimeout(r, 20));

    expect(hits).toBe(1);
    // claude-haiku-4-5: (1000*1 + 500*5) / 1M = $0.0035
    expect(proxy.budget.getSnapshot().sessionSpentUsd).toBeCloseTo(0.0035, 7);
  });

  it("rejects Azure /openai/deployments/* without custom --upstream with HTTP 400 and zero upstream calls", async () => {
    let hits = 0;
    const upstream = await startMockServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    cleanups.push(() => upstream.close());

    const { url } = await launchProxy(
      makeProxyConfig({
        upstream: {
          mode: "auto",
          anthropic: upstream.url,
          openai: upstream.url,
          gemini: upstream.url,
        },
      }),
    );

    const resp = await fetch(
      `${url}/openai/deployments/gpt-4o-mini/chat/completions?api-version=2024-10-21`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "api-key": "test-azure-key" },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          messages: [{ role: "user", content: "hello" }],
        }),
      },
    );
    expect(resp.status).toBe(400);
    expect(hits).toBe(0);
  });

  it("blocks non-canonical Azure deployment path variants without --upstream with HTTP 400 and zero egress", async () => {
    let hits = 0;
    const seenUrls: string[] = [];
    const upstream = await startMockServer(async (req, res) => {
      hits += 1;
      seenUrls.push(req.url ?? "");
      await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: "gpt-4o-mini",
          usage: { prompt_tokens: 10, completion_tokens: 5 },
          choices: [{ message: { role: "assistant", content: "ok" } }],
        }),
      );
    });
    cleanups.push(() => upstream.close());

    const { proxy } = await launchProxy(
      makeProxyConfig({
        upstream: {
          mode: "auto",
          anthropic: upstream.url,
          openai: upstream.url,
          gemini: upstream.url,
        },
      }),
    );

    const bound = proxy.getAddress()!;
    const sendRawRequest = (
      rawPath: string,
    ): Promise<{ statusCode: number; body: string }> =>
      new Promise((resolve, reject) => {
        const payload = JSON.stringify({
          model: "gpt-4o-mini",
          messages: [{ role: "user", content: `hello ${rawPath}` }],
        });
        const req = httpRequest(
          {
            host: bound.host,
            port: bound.port,
            method: "POST",
            path: rawPath,
            headers: {
              "content-type": "application/json",
              "content-length": String(Buffer.byteLength(payload)),
              "api-key": "azure-secret-must-not-leak",
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              resolve({
                statusCode: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
              });
            });
          },
        );
        req.on("error", reject);
        req.end(payload);
      });

    // Use raw http.request so client-side URL normalization never strips dot-segments or duplicate slashes.
    const nonCanonicalPaths = [
      "/openai/deployments",
      "/openai/deployments?api-version=2024-02-01",
      "//openai/deployments/gpt-4o-mini/chat/completions",
      "/openai//deployments/gpt-4o-mini/chat/completions",
      "/OpenAI/Deployments/gpt-4o-mini/chat/completions",
      "/OPENAI/deployments/gpt-4o-mini/chat/completions",
      "/%6fpenai/deployments/gpt-4o-mini/chat/completions",
      "/openai/%64eployments/gpt-4o-mini/chat/completions",
      "/openai%2fdeployments/gpt-4o-mini/chat/completions",
      "/openai/%2564eployments/gpt-4o-mini/chat/completions",
      "/openai/%64eployments/%ZZ",
      "/foo/../openai/deployments/gpt-4o-mini/chat/completions",
      "/openai/./deployments/gpt-4o-mini/chat/completions",
      "/openai//../deployments/gpt-4o-mini/chat/completions",
      // Absolute-form with extra slashes
      "http:///h/openai/deployments/m",
      "http:////h/openai/deployments/m",
      "ws:///h/openai/deployments/m",
      // %2e%2e / .%2e combined with %3f / %23 / %2f
      "/openai/x%3f/%2e%2e/%64eployments/m",
      "/openai/x%23/%2e%2e/%64eployments/m",
      "/openai/x%2Fy/%2e%2e/%64eployments/m",
      "/openai/x%3f/.%2e/%44EPLOYMENTS/m",
      // Hardened segment variants and excessive nested percent-encoding
      "/openai/deployments;a=b/m",
      "/openai/deployments./m",
      "/openai/deployments%20./chat/completions?api-version=2024-02-01",
      "/openai/deployments.%20./m",
      "/openai/deployments%20%2e/m",
      "/openai/deployments%20.%20./m",
      "/openai%20./deployments/m",
      "/openai%20%2e/deployments/m",
      "/openai/%20deployments/m",
      "/openai/deployments%20/m",
      "/openai/deployments%00/m",
      "/openai/deployments%ZZ/m",
      "/openai/openai/deployments/m",
      // Intermediate segments normalizing to empty or dot-segments
      "/openai/;x/deployments/m",
      "/openai/%20/deployments/m",
      "/openai/%00/deployments/m",
      "/openai/.;/deployments/m",
      "/openai/%20./deployments/m",
      "/openai/.%20/deployments/m",
      "/openai/x/..;/deployments/m",
      "/openai/x/..%3b/deployments/m",
      "/openai/x/..%20/deployments/m",
      `/openai/%${"25".repeat(33)}64eployments/m`,
    ];

    for (const rawPath of nonCanonicalPaths) {
      const resp = await sendRawRequest(rawPath);
      expect(resp.statusCode, `expected HTTP 400 for ${rawPath}`).toBe(400);
      const parsed = JSON.parse(resp.body) as { error: { type: string; message: string } };
      expect(parsed.error.type).toBe("burnfuse_route_error");
      expect(parsed.error.message).toContain("--upstream");
    }

    // Zero egress for every blocked variant.
    expect(hits).toBe(0);

    // Legitimate /openai/* and leading-// routes continue reaching upstream with prefixes stripped.
    const legOpenAi = await sendRawRequest("/openai/v1/chat/completions");
    expect(legOpenAi.statusCode).toBe(200);
    const legDoubleOpenAi = await sendRawRequest("//openai/v1/chat/completions");
    expect(legDoubleOpenAi.statusCode).toBe(200);
    const legDoubleAnthropic = await sendRawRequest("//anthropic/v1/messages");
    expect(legDoubleAnthropic.statusCode).toBe(200);
    const legDoubleGemini = await sendRawRequest("//gemini/v1beta/models/x:generateContent");
    expect(legDoubleGemini.statusCode).toBe(200);

    expect(hits).toBe(4);
    expect(seenUrls).toEqual([
      "/v1/chat/completions",
      "/v1/chat/completions",
      "/v1/messages",
      "/v1beta/models/x:generateContent",
    ]);
  });

  it("forwards Azure /openai/deployments/* with api-key and api-version and reconciles usage", async () => {
    let seenUrl = "";
    let seenApiKey = "";
    const upstream = await startMockServer(async (req, res) => {
      seenUrl = req.url ?? "";
      seenApiKey = String(req.headers["api-key"] ?? "");
      await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: "gpt-4o-mini",
          usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 },
          choices: [{ message: { role: "assistant", content: "hi" } }],
        }),
      );
    });
    cleanups.push(() => upstream.close());

    const { proxy, url } = await launchProxy(
      makeProxyConfig({
        upstream: {
          mode: "custom",
          url: upstream.url,
          anthropic: upstream.url,
          openai: upstream.url,
          gemini: upstream.url,
        },
      }),
    );

    const resp = await fetch(
      `${url}/openai/deployments/gpt-4o-mini/chat/completions?api-version=2024-10-21`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "api-key": "azure-secret-key" },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          messages: [{ role: "user", content: "hello" }],
        }),
      },
    );
    expect(resp.status).toBe(200);
    await resp.json();
    await new Promise((r) => setTimeout(r, 20));

    expect(seenUrl).toBe("/openai/deployments/gpt-4o-mini/chat/completions?api-version=2024-10-21");
    expect(seenApiKey).toBe("azure-secret-key");
    // gpt-4o-mini: (1M*0.15 + 1M*0.60) / 1M = $0.75
    expect(proxy.budget.getSnapshot().sessionSpentUsd).toBeCloseTo(0.75, 7);
  });

  it("streams Bedrock application/vnd.amazon.eventstream byte-for-byte uncorrupted with reversible_placeholders enabled", async () => {
    // Raw binary frame with invalid UTF-8 bytes (0xff, 0xfe, 0x80, 0x00) to prove zero UTF-8 re-encoding.
    const binaryFrame = Buffer.from([0x00, 0x00, 0x00, 0x10, 0xff, 0xfe, 0x80, 0x01, 0xde, 0xad, 0xbe, 0xef]);
    const upstream = await startMockServer(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
      res.write(binaryFrame);
      res.end();
    });
    cleanups.push(() => upstream.close());

    const { url } = await launchProxy(
      makeProxyConfig({
        upstream: {
          mode: "custom",
          url: upstream.url,
          anthropic: upstream.url,
          openai: upstream.url,
          gemini: upstream.url,
        },
        egress: {
          ...DEFAULT_CONFIG.egress,
          secrets: "redact",
          reversible_placeholders: true,
        },
      }),
    );

    // Include a fake GitHub token so the scrubber vault has an entry and reversible restoration would otherwise activate.
    const resp = await fetch(`${url}/model/us.anthropic.claude-sonnet-4-20250514-v1:0/converse-stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messages: [
          {
            role: "user",
            content: [{ text: "token ghp_1234567890abcdefghijklmnopqrstuvwxyz" }],
          },
        ],
      }),
    });
    expect(resp.status).toBe(200);
    const received = Buffer.from(await resp.arrayBuffer());
    expect(received.equals(binaryFrame)).toBe(true);
  });
});
