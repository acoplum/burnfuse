import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type BurnFuseConfig } from "../src/config.js";
import {
  OtelExporter,
  resolveOtelTracesEndpoint,
  type OtlpExportTraceServiceRequest,
  type OtlpKeyValue,
} from "../src/otel.js";
import { createBurnFuseProxy, type BurnFuseProxy } from "../src/proxy.js";

interface ReceivedOtlpCall {
  path: string;
  contentType: string | undefined;
  rawBody: string;
  payload: OtlpExportTraceServiceRequest;
}

interface MockOtlpCollector {
  url: string;
  calls: ReceivedOtlpCall[];
  close: () => Promise<void>;
}

interface MockLlmServer {
  url: string;
  close: () => Promise<void>;
}

async function startMockOtlpCollector(options?: {
  statusCode?: number;
  delayMs?: number;
}): Promise<MockOtlpCollector> {
  const calls: ReceivedOtlpCall[] = [];
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");

    if (options?.delayMs && options.delayMs > 0) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, options.delayMs));
    }

    try {
      const payload = JSON.parse(rawBody) as OtlpExportTraceServiceRequest;
      calls.push({
        path: req.url ?? "/",
        contentType: req.headers["content-type"],
        rawBody,
        payload,
      });
    } catch {
      // ignore non-json in test collector
    }

    const code = options?.statusCode ?? 200;
    res.writeHead(code, { "content-type": "application/json" });
    res.end(code < 400 ? JSON.stringify({ partialSuccess: {} }) : JSON.stringify({ error: "fail" }));
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${addr.port}`,
    calls,
    close: async () => {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeIdleConnections?.();
      });
    },
  };
}

async function startMockLlmServer(secretResponseSentinel: string): Promise<MockLlmServer> {
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    for await (const _chunk of req) {
      // drain
    }
    const url = req.url ?? "/";

    if (url.includes("/messages")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_otel_1",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4",
          content: [{ type: "text", text: `response sentinel ${secretResponseSentinel}` }],
          usage: {
            input_tokens: 1200,
            output_tokens: 300,
            cache_read_input_tokens: 500,
            cache_creation_input_tokens: 100,
          },
        }),
      );
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "chat_otel_1",
        model: "gpt-4o-mini",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: `openai sentinel ${secretResponseSentinel}` },
          },
        ],
        usage: {
          prompt_tokens: 800,
          completion_tokens: 150,
          prompt_tokens_details: { cached_tokens: 200 },
        },
      }),
    );
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeIdleConnections?.();
      });
    },
  };
}

function attrMap(attrs: OtlpKeyValue[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const kv of attrs) {
    if ("stringValue" in kv.value) out[kv.key] = kv.value.stringValue;
    else if ("intValue" in kv.value) out[kv.key] = kv.value.intValue;
    else if ("doubleValue" in kv.value) out[kv.key] = kv.value.doubleValue;
    else if ("boolValue" in kv.value) out[kv.key] = kv.value.boolValue;
    else if ("arrayValue" in kv.value) {
      out[kv.key] = kv.value.arrayValue.values.map((v) => v.stringValue);
    }
  }
  return out;
}

describe("Opt-In OpenTelemetry GenAI (v1.26+) OTLP/HTTP Export", () => {
  const tempDirs: string[] = [];
  const proxies: BurnFuseProxy[] = [];
  const closers: Array<() => Promise<void>> = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "burnfuse-otel-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const proxy of proxies.splice(0)) {
      await proxy.stop();
    }
    for (const close of closers.splice(0)) {
      await close();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("normalizes OTLP/HTTP trace endpoints and stays strictly disabled when empty", () => {
    expect(resolveOtelTracesEndpoint("http://127.0.0.1:4318")).toBe(
      "http://127.0.0.1:4318/v1/traces",
    );
    expect(resolveOtelTracesEndpoint("http://127.0.0.1:4318/")).toBe(
      "http://127.0.0.1:4318/v1/traces",
    );
    expect(resolveOtelTracesEndpoint("http://127.0.0.1:4318/v1/traces")).toBe(
      "http://127.0.0.1:4318/v1/traces",
    );
    expect(resolveOtelTracesEndpoint("https://otlp.example.com/custom/traces")).toBe(
      "https://otlp.example.com/custom/traces",
    );

    expect(OtelExporter.fromConfig({ path: null, hash_chain: true })).toBeNull();
    expect(OtelExporter.fromConfig({ path: null, hash_chain: true, otel_endpoint: "" })).toBeNull();
    expect(
      OtelExporter.fromConfig({ path: null, hash_chain: true, otel_endpoint: "   " }),
    ).toBeNull();
  });

  it("makes zero OTLP network requests when otel_endpoint is unset", async () => {
    const llm = await startMockLlmServer("ok");
    closers.push(llm.close);

    const config: BurnFuseConfig = {
      ...DEFAULT_CONFIG,
      port: 0,
      upstream: { ...DEFAULT_CONFIG.upstream, openai: llm.url },
      receipt: { path: null, hash_chain: true },
    };

    const proxy = createBurnFuseProxy({ config });
    proxies.push(proxy);
    const bound = await proxy.start();

    expect(proxy.otel).toBeNull();

    const res = await fetch(`${bound.url}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "otel disabled check" }],
      }),
    });
    expect(res.status).toBe(200);

    const status = (await (await fetch(`${bound.url}/_burnfuse/status`)).json()) as {
      otel: { enabled: boolean; exportedCount: number };
    };
    expect(status.otel).toEqual({
      enabled: false,
      endpoint: null,
      exportedCount: 0,
      failedCount: 0,
    });
  });

  it("emits standards-compliant OTLP/HTTP JSON GenAI spans with zero prompt, response, or secret leakage", async () => {
    const promptSentinel = "PROMPT_SENTINEL_NEVER_EXPORT_12345";
    const responseSentinel = "RESPONSE_SENTINEL_NEVER_EXPORT_67890";
    const envSecret = "bfotel_secret_token_never_leak_abcdef";

    const dir = makeTempDir();
    const envPath = join(dir, ".env");
    writeFileSync(envPath, `OTEL_TEST_API_KEY=${envSecret}\n`, "utf8");

    const llm = await startMockLlmServer(responseSentinel);
    closers.push(llm.close);

    const collector = await startMockOtlpCollector();
    closers.push(collector.close);

    const config: BurnFuseConfig = {
      ...DEFAULT_CONFIG,
      port: 0,
      upstream: {
        ...DEFAULT_CONFIG.upstream,
        anthropic: llm.url,
        openai: llm.url,
      },
      egress: {
        ...DEFAULT_CONFIG.egress,
        load_dotenv: [envPath],
        secrets: "redact",
        pii: "redact",
      },
      receipt: {
        path: null,
        hash_chain: true,
        otel_endpoint: collector.url,
      },
    };

    const proxy = createBurnFuseProxy({ config, cwd: dir });
    proxies.push(proxy);
    const bound = await proxy.start();

    // 1. Anthropic request containing secret + PII -> redacted
    const r1 = await fetch(`${bound.url}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4",
        max_tokens: 300,
        messages: [
          {
            role: "user",
            content: `${promptSentinel} key=${envSecret} email=alice.tester@example.com`,
          },
        ],
      }),
    });
    expect(r1.status).toBe(200);

    // 2. OpenAI request -> allowed
    const r2 = await fetch(`${bound.url}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: `${promptSentinel} clean call` }],
      }),
    });
    expect(r2.status).toBe(200);

    // 3. Blocked kill switch request -> blocked_kill span
    proxy.engageKillSwitch();
    const r3 = await fetch(`${bound.url}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4",
        max_tokens: 100,
        messages: [{ role: "user", content: `${promptSentinel} killed` }],
      }),
    });
    expect(r3.status).toBe(429);

    // Stop proxy flushes pending OTel spans cleanly
    await proxy.stop();
    proxies.pop();

    expect(collector.calls).toHaveLength(3);

    // Verify zero leakage across ALL raw OTLP JSON payloads
    for (const call of collector.calls) {
      expect(call.path).toBe("/v1/traces");
      expect(call.contentType).toContain("application/json");
      expect(call.rawBody).not.toContain(promptSentinel);
      expect(call.rawBody).not.toContain(responseSentinel);
      expect(call.rawBody).not.toContain(envSecret);
      expect(call.rawBody).not.toContain("alice.tester@example.com");
    }

    // Verify span #1 (Anthropic redacted with cache read tokens)
    const span1 = collector.calls[0]!.payload.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
    expect(span1.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(span1.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(span1.kind).toBe(3);
    const attrs1 = attrMap(span1.attributes);
    expect(attrs1["gen_ai.system"]).toBe("anthropic");
    expect(attrs1["gen_ai.request.model"]).toBe("claude-sonnet-4");
    expect(attrs1["gen_ai.usage.input_tokens"]).toBe("1200");
    expect(attrs1["gen_ai.usage.output_tokens"]).toBe("300");
    expect(attrs1["gen_ai.usage.cache_read_input_tokens"]).toBe("500");
    expect(attrs1["burnfuse.action"]).toBe("redacted");
    expect(Number(attrs1["burnfuse.cost_usd"])).toBeGreaterThan(0);
    expect(attrs1["burnfuse.redacted_kinds"]).toEqual(["dotenv:OTEL_TEST_API_KEY", "pii:email"]);

    // Verify span #2 (OpenAI allowed with cached tokens)
    const span2 = collector.calls[1]!.payload.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
    const attrs2 = attrMap(span2.attributes);
    expect(attrs2["gen_ai.system"]).toBe("openai");
    expect(attrs2["gen_ai.request.model"]).toBe("gpt-4o-mini");
    expect(attrs2["gen_ai.usage.input_tokens"]).toBe("600");
    expect(attrs2["gen_ai.usage.output_tokens"]).toBe("150");
    expect(attrs2["gen_ai.usage.cache_read_input_tokens"]).toBe("200");
    expect(attrs2["burnfuse.action"]).toBe("allowed");
    expect(attrs2["burnfuse.redacted_kinds"]).toEqual([]);

    // Verify span #3 (Blocked kill switch)
    const span3 = collector.calls[2]!.payload.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
    const attrs3 = attrMap(span3.attributes);
    expect(attrs3["burnfuse.action"]).toBe("blocked_kill");
    expect(span3.status.code).toBe(2);
  });

  it("handles unreachable or failing OTLP collectors gracefully without impacting proxy latency or responses", async () => {
    const llm = await startMockLlmServer("ok");
    closers.push(llm.close);

    // Reserve and immediately close a local port so connections refuse immediately.
    const deadServer = createServer();
    await new Promise<void>((resolveListen) => {
      deadServer.listen(0, "127.0.0.1", () => resolveListen());
    });
    const deadPort = (deadServer.address() as AddressInfo).port;
    await new Promise<void>((resolveClose) => deadServer.close(() => resolveClose()));

    const otelErrors: string[] = [];
    const config: BurnFuseConfig = {
      ...DEFAULT_CONFIG,
      port: 0,
      upstream: { ...DEFAULT_CONFIG.upstream, openai: llm.url },
      receipt: {
        path: null,
        hash_chain: true,
        otel_endpoint: `http://127.0.0.1:${deadPort}/v1/traces`,
      },
    };

    const proxy = createBurnFuseProxy({
      config,
      onOtelError: (err) => {
        otelErrors.push(err.message);
      },
    });
    proxies.push(proxy);
    const bound = await proxy.start();

    const startedAt = performance.now();
    const res = await fetch(`${bound.url}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "collector down test" }],
      }),
    });
    const elapsedMs = performance.now() - startedAt;

    expect(res.status).toBe(200);
    expect(elapsedMs).toBeLessThan(1000);

    await proxy.stop();
    proxies.pop();

    expect(otelErrors.length).toBeGreaterThanOrEqual(1);
    expect(proxy.otel?.getSnapshot().failedCount).toBe(1);
  });
});
