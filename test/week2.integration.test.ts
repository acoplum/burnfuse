import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { DEFAULT_CONFIG, type BurnFuseConfig } from "../src/config.js";
import { createBurnFuseProxy } from "../src/proxy.js";
import { verifyReceiptFile, type ReceiptRecord } from "../src/receipt.js";

const MOCK_GH_TOKEN = ["ghp_", "IntegrationTestToken0123456789abcdef"].join("");
const MOCK_STRIPE_KEY = ["sk_live_", "51IntegrationMockKey0123456789abcd"].join("");
const MOCK_PEM_KEY = [
  "-----BEGIN EC",
  " PRIVATE KEY-----\nMHcCAQEEIExampleDummyKeyMaterial0123456789abcdef\n-----END EC",
  " PRIVATE KEY-----",
].join("");
const MOCK_DB_URL = ["postgres://", "svc:SuperSecretDbPass99@db.internal:5432/main"].join("");
const MOCK_VISA = ["4532", "0151", "1283", "0366"].join("-");
const MOCK_CPF = "529.982.247-25";

interface MockServerHandle {
  url: string;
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
  const server: Server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeIdleConnections?.();
      });
    },
  };
}

function makeConfig(overrides: Partial<BurnFuseConfig> = {}): BurnFuseConfig {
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
    loop_breaker: {
      ...DEFAULT_CONFIG.loop_breaker,
      ...(overrides.loop_breaker ?? {}),
    },
    egress: {
      ...DEFAULT_CONFIG.egress,
      load_dotenv: [],
      ...(overrides.egress ?? {}),
    },
    receipt: {
      path: null,
      hash_chain: true,
      ...(overrides.receipt ?? {}),
    },
    ...overrides,
  };
}

describe("BurnFuse Week 2 HTTP/SSE integration (Loop Breaker, Egress Scrubber, Reversible SSE, Receipts)", () => {
  const cleanups: Array<() => Promise<void>> = [];
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "burnfuse-w2-int-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("trips Loop Breaker pre-egress across Anthropic, OpenAI, and Gemini with provider-native 429 and zero leaked budget reservations", async () => {
    let anthHits = 0;
    let oaiHits = 0;
    let gemHits = 0;

    const mockUpstream = await startMockServer(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/v1/messages") {
        anthHits += 1;
        res.end(
          JSON.stringify({
            model: "claude-haiku-4-5",
            usage: { input_tokens: 100, output_tokens: 50 },
          }),
        );
      } else if (req.url === "/v1/chat/completions") {
        oaiHits += 1;
        res.end(
          JSON.stringify({
            model: "gpt-4o-mini",
            usage: { prompt_tokens: 100, completion_tokens: 50 },
          }),
        );
      } else {
        gemHits += 1;
        res.end(
          JSON.stringify({
            modelVersion: "gemini-2.5-flash",
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50 },
          }),
        );
      }
    });
    cleanups.push(() => mockUpstream.close());

    const dir = makeTempDir();
    const receiptPath = join(dir, ".burnfuse", "loop.jsonl");

    const proxy = createBurnFuseProxy({
      config: makeConfig({
        upstream: {
          mode: "auto",
          anthropic: mockUpstream.url,
          openai: mockUpstream.url,
          gemini: mockUpstream.url,
        },
        loop_breaker: { enabled: true, window: 6, max_identical: 3, action: "block" },
        receipt: { path: receiptPath, hash_chain: true },
      }),
    });
    const bound = await proxy.start();
    cleanups.push(() => proxy.stop());

    // 1. Anthropic: 3 identical tool retry calls (with different volatile IDs & timestamps)
    for (let i = 1; i <= 3; i += 1) {
      const res = await fetch(`${bound.url}/anthropic/v1/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-burnfuse-session": "sess-anth",
        },
        body: JSON.stringify({
          model: "claude-haiku-4-5",
          max_tokens: 1000,
          messages: [
            {
              role: "assistant",
              content: [{ type: "tool_use", id: `toolu_${i}`, name: "run_cmd", input: { cmd: "npm test" } }],
            },
            {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: `toolu_${i}`,
                  content: `Error at 2026-12-14T12:00:0${i}Z: exit 1`,
                },
              ],
            },
          ],
        }),
      });

      if (i < 3) {
        expect(res.status).toBe(200);
        await res.json();
      } else {
        expect(res.status).toBe(429);
        expect(res.headers.get("x-burnfuse-blocked")).toBe("loop");
        expect(res.headers.get("x-should-retry")).toBe("false");
        const body = (await res.json()) as { type: string; error: { type: string; message: string } };
        expect(body.type).toBe("error");
        expect(body.error.type).toBe("rate_limit_error");
        expect(body.error.message).toContain("Stop looping");
      }
    }
    expect(anthHits).toBe(2);

    // 2. OpenAI: 3 identical calls -> rate_limit_exceeded 429 on 3rd
    for (let i = 1; i <= 3; i += 1) {
      const res = await fetch(`${bound.url}/openai/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-burnfuse-session": "sess-oai",
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          messages: [{ role: "user", content: `Retry trace 550e8400-e29b-41d4-a716-44665544000${i}` }],
        }),
      });
      if (i < 3) {
        expect(res.status).toBe(200);
        await res.json();
      } else {
        expect(res.status).toBe(429);
        const body = (await res.json()) as { error: { code: string } };
        expect(body.error.code).toBe("rate_limit_exceeded");
      }
    }
    expect(oaiHits).toBe(2);

    // 3. Gemini: 3 identical calls -> RESOURCE_EXHAUSTED 429 on 3rd
    for (let i = 1; i <= 3; i += 1) {
      const res = await fetch(`${bound.url}/gemini/v1beta/models/gemini-2.5-flash:generateContent`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-burnfuse-session": "sess-gem",
        },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "stuck gemini loop" }] }],
        }),
      });
      if (i < 3) {
        expect(res.status).toBe(200);
        await res.json();
      } else {
        expect(res.status).toBe(429);
        const body = (await res.json()) as { error: { status: string; code: number } };
        expect(body.error.status).toBe("RESOURCE_EXHAUSTED");
        expect(body.error.code).toBe(429);
      }
    }
    expect(gemHits).toBe(2);

    // Pessimistic budget reservations MUST be 0 (nothing leaked on loop blocks).
    const snap = proxy.budget.getSnapshot();
    expect(snap.activeReservedUsd).toBe(0);
    expect(snap.activeReservationCount).toBe(0);

    // Receipt file must verify cleanly with 3 blocked_loop events.
    const verified = verifyReceiptFile(receiptPath);
    expect(verified.valid).toBe(true);
    expect(verified.eventCount).toBe(9);
    expect(verified.blockedLoopCount).toBe(3);
  });

  it("allows loop warnings in warn mode and records loop_warn in the JSONL receipt", async () => {
    let hits = 0;
    const mock = await startMockServer(async (req, res) => {
      hits += 1;
      await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "gpt-4o-mini", usage: { prompt_tokens: 50, completion_tokens: 10 } }));
    });
    cleanups.push(() => mock.close());

    const dir = makeTempDir();
    const receiptPath = join(dir, "warn-loop.jsonl");

    const proxy = createBurnFuseProxy({
      config: makeConfig({
        upstream: { ...DEFAULT_CONFIG.upstream, openai: mock.url },
        loop_breaker: { enabled: true, window: 6, max_identical: 3, action: "warn" },
        receipt: { path: receiptPath, hash_chain: true },
      }),
    });
    const bound = await proxy.start();
    cleanups.push(() => proxy.stop());

    const payload = JSON.stringify({
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: "same prompt" }],
    });

    let thirdRes!: Response;
    for (let i = 0; i < 3; i += 1) {
      thirdRes = await fetch(`${bound.url}/openai/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
      });
      expect(thirdRes.status).toBe(200);
      await thirdRes.json();
    }

    expect(hits).toBe(3);
    expect(thirdRes.headers.get("x-burnfuse-loop-warning")).toBe("loop_detected");

    const lines = readFileSync(receiptPath, "utf8").trimEnd().split("\n");
    const lastRecord = JSON.parse(lines[2]!) as ReceiptRecord;
    expect(lastRecord.action).toBe("allowed");
    expect(lastRecord.warnings).toContain("loop_warn");
    expect(lastRecord.loop_signature).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(verifyReceiptFile(receiptPath).valid).toBe(true);
  });

  it("redacts .env literals, secret patterns, and PII before egress with valid Content-Length and reloads modified .env live", async () => {
    const dir = makeTempDir();
    const envPath = join(dir, ".env");
    writeFileSync(
      envPath,
      [`DATABASE_URL=${MOCK_DB_URL}`, "CUSTOM_APP_SECRET=initial_env_secret_alpha_01"].join("\n"),
      "utf8",
    );
    const receiptPath = join(dir, ".burnfuse", "egress.jsonl");

    const observedRequests: Array<{ body: string; contentLength: string | undefined }> = [];
    const mock = await startMockServer(async (req, res) => {
      const body = await readBody(req);
      observedRequests.push({
        body,
        contentLength: req.headers["content-length"],
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: "claude-sonnet-4",
          usage: { input_tokens: 100, output_tokens: 20 },
        }),
      );
    });
    cleanups.push(() => mock.close());

    const proxy = createBurnFuseProxy({
      config: makeConfig({
        upstream: { ...DEFAULT_CONFIG.upstream, anthropic: mock.url },
        egress: {
          load_dotenv: [envPath],
          secrets: "redact",
          pii: "redact",
          reversible_placeholders: false,
        },
        receipt: { path: receiptPath, hash_chain: true },
      }),
    });
    const bound = await proxy.start();
    cleanups.push(() => proxy.stop());

    const res1 = await fetch(`${bound.url}/anthropic/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": "client-provider-auth-header",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4",
        max_tokens: 500,
        messages: [
          {
            role: "user",
            content: `DB=${MOCK_DB_URL} Custom=initial_env_secret_alpha_01 GH=${MOCK_GH_TOKEN} Card=${MOCK_VISA} CPF=${MOCK_CPF}`,
          },
        ],
      }),
    });
    expect(res1.status).toBe(200);
    await res1.json();

    // Verify upstream received valid JSON, exact Content-Length, and ZERO raw secrets/PII!
    expect(observedRequests).toHaveLength(1);
    const req1 = observedRequests[0]!;
    expect(Number(req1.contentLength)).toBe(Buffer.byteLength(req1.body, "utf8"));
    expect(() => JSON.parse(req1.body)).not.toThrow();
    expect(req1.body).not.toContain("SuperSecretDbPass99");
    expect(req1.body).not.toContain("initial_env_secret_alpha_01");
    expect(req1.body).not.toContain(MOCK_GH_TOKEN);
    expect(req1.body).not.toContain(MOCK_VISA);
    expect(req1.body).not.toContain(MOCK_CPF);
    expect(req1.body).toContain("[REDACTED:dotenv:DATABASE_URL]");
    expect(req1.body).toContain("[REDACTED:dotenv:CUSTOM_APP_SECRET]");
    expect(req1.body).toContain("[REDACTED:secret:github_token]");
    expect(req1.body).toContain("[REDACTED:pii:credit_card]");
    expect(req1.body).toContain("[REDACTED:pii:cpf]");

    // Rotate .env on disk and confirm live mtime reload scrubs the rotated value!
    writeFileSync(envPath, "CUSTOM_APP_SECRET=rotated_env_secret_beta_02\n", "utf8");
    const future = new Date(Date.now() + 5000);
    utimesSync(envPath, future, future);

    const res2 = await fetch(`${bound.url}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4",
        max_tokens: 500,
        messages: [{ role: "user", content: "Rotated=rotated_env_secret_beta_02" }],
      }),
    });
    expect(res2.status).toBe(200);
    await res2.json();

    expect(observedRequests[1]!.body).not.toContain("rotated_env_secret_beta_02");
    expect(observedRequests[1]!.body).toContain("[REDACTED:dotenv:CUSTOM_APP_SECRET]");

    // Receipt must contain ZERO raw secrets and pass verification!
    const rawReceipt = readFileSync(receiptPath, "utf8");
    expect(rawReceipt).not.toContain("SuperSecretDbPass99");
    expect(rawReceipt).not.toContain("initial_env_secret_alpha_01");
    expect(rawReceipt).not.toContain("rotated_env_secret_beta_02");
    expect(rawReceipt).not.toContain(MOCK_GH_TOKEN);
    expect(rawReceipt).not.toContain(MOCK_VISA);
    expect(rawReceipt).not.toContain(MOCK_CPF);
    expect(verifyReceiptFile(receiptPath).valid).toBe(true);
  });

  it("aborts pre-egress in egress block mode and forwards unmodified with receipt record in warn mode", async () => {
    let upstreamHits = 0;
    let lastUpstreamBody = "";
    const mock = await startMockServer(async (req, res) => {
      upstreamHits += 1;
      lastUpstreamBody = await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "gpt-4o", usage: { prompt_tokens: 20, completion_tokens: 10 } }));
    });
    cleanups.push(() => mock.close());

    const dir = makeTempDir();
    const blockReceipt = join(dir, "block.jsonl");
    const blockProxy = createBurnFuseProxy({
      config: makeConfig({
        upstream: { ...DEFAULT_CONFIG.upstream, openai: mock.url },
        egress: { load_dotenv: [], secrets: "block", pii: "redact", reversible_placeholders: false },
        receipt: { path: blockReceipt, hash_chain: true },
      }),
    });
    const blockBound = await blockProxy.start();
    cleanups.push(() => blockProxy.stop());

    const blockedRes = await fetch(`${blockBound.url}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [{ role: "user", content: `Secret ${MOCK_STRIPE_KEY}` }],
      }),
    });
    expect(blockedRes.status).toBe(429);
    expect(blockedRes.headers.get("x-burnfuse-blocked")).toBe("secret");
    expect(upstreamHits).toBe(0);

    const blockRaw = readFileSync(blockReceipt, "utf8");
    expect(blockRaw).not.toContain(MOCK_STRIPE_KEY);
    const blockRec = JSON.parse(blockRaw.trim()) as ReceiptRecord;
    expect(blockRec.action).toBe("blocked_secret");
    expect(blockRec.redacted_kinds).toEqual(["secret:stripe_live_key"]);
    expect(verifyReceiptFile(blockReceipt).valid).toBe(true);

    // Warn mode forwards unmodified and records detected kinds in receipt.
    const warnReceipt = join(dir, "warn.jsonl");
    const warnProxy = createBurnFuseProxy({
      config: makeConfig({
        upstream: { ...DEFAULT_CONFIG.upstream, openai: mock.url },
        egress: { load_dotenv: [], secrets: "warn", pii: "off", reversible_placeholders: false },
        receipt: { path: warnReceipt, hash_chain: true },
      }),
    });
    const warnBound = await warnProxy.start();
    cleanups.push(() => warnProxy.stop());

    const warnRes = await fetch(`${warnBound.url}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [{ role: "user", content: `Secret ${MOCK_STRIPE_KEY}` }],
      }),
    });
    expect(warnRes.status).toBe(200);
    expect(warnRes.headers.get("x-burnfuse-egress-warning")).toBe("secret:stripe_live_key");
    await warnRes.json();
    expect(upstreamHits).toBe(1);
    expect(lastUpstreamBody).toContain(MOCK_STRIPE_KEY);

    const warnRaw = readFileSync(warnReceipt, "utf8");
    expect(warnRaw).not.toContain(MOCK_STRIPE_KEY);
    const warnRec = JSON.parse(warnRaw.trim()) as ReceiptRecord;
    expect(warnRec.action).toBe("allowed");
    expect(warnRec.redacted_kinds).toEqual(["secret:stripe_live_key"]);
    expect(warnRec.warnings).toContain("egress_warn");
    expect(verifyReceiptFile(warnReceipt).valid).toBe(true);
  });

  it("restores reversible placeholders in buffered JSON responses (including multiline PEM keys) without persisting raw secrets", async () => {
    let observedUpstreamBody = "";
    const mock = await startMockServer(async (req, res) => {
      observedUpstreamBody = await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_rev_json",
          model: "claude-sonnet-4",
          content: [
            {
              type: "text",
              text: "Configured token=[[BF_SECRET_01]], pem=[[BF_SECRET_02]], email=[[BF_PII_01]]",
            },
          ],
          usage: { input_tokens: 200, output_tokens: 40 },
        }),
      );
    });
    cleanups.push(() => mock.close());

    const dir = makeTempDir();
    const receiptPath = join(dir, "rev-json.jsonl");
    const proxy = createBurnFuseProxy({
      config: makeConfig({
        upstream: { ...DEFAULT_CONFIG.upstream, anthropic: mock.url },
        egress: {
          load_dotenv: [],
          secrets: "redact",
          pii: "redact",
          reversible_placeholders: true,
        },
        receipt: { path: receiptPath, hash_chain: true },
      }),
    });
    const bound = await proxy.start();
    cleanups.push(() => proxy.stop());

    const res = await fetch(`${bound.url}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4",
        max_tokens: 500,
        messages: [
          {
            role: "user",
            content: `token=${MOCK_GH_TOKEN} pem=${MOCK_PEM_KEY} contact=ops@example.com`,
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    // Upstream must ONLY see placeholders!
    expect(observedUpstreamBody).toContain("[[BF_SECRET_01]]");
    expect(observedUpstreamBody).toContain("[[BF_SECRET_02]]");
    expect(observedUpstreamBody).toContain("[[BF_PII_01]]");
    expect(observedUpstreamBody).not.toContain(MOCK_GH_TOKEN);
    expect(observedUpstreamBody).not.toContain("BEGIN EC");
    expect(observedUpstreamBody).not.toContain("ops@example.com");

    // Client receives valid JSON with exact restored values!
    const responseBody = (await res.json()) as { content: Array<{ text: string }> };
    expect(responseBody.content[0]?.text).toBe(
      `Configured token=${MOCK_GH_TOKEN}, pem=${MOCK_PEM_KEY}, email=ops@example.com`,
    );

    // Receipt on disk MUST NOT contain any raw secret or PII!
    const rawReceipt = readFileSync(receiptPath, "utf8");
    expect(rawReceipt).not.toContain(MOCK_GH_TOKEN);
    expect(rawReceipt).not.toContain("BEGIN EC");
    expect(rawReceipt).not.toContain("ops@example.com");
    expect(verifyReceiptFile(receiptPath).valid).toBe(true);
  });

  it("restores reversible placeholders chunk-safely across split SSE boundaries without breaking zero-buffering streaming", async () => {
    let observedUpstreamBody = "";
    let releaseRestOfStream!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRestOfStream = resolve;
    });

    const mock = await startMockServer(async (req, res) => {
      observedUpstreamBody = await readBody(req);
      res.writeHead(200, { "content-type": "text/event-stream" });

      // Chunk 1: normal SSE event (must arrive immediately with zero buffering!)
      res.write(
        'data: {"id":"cmpl-1","model":"gpt-4o","choices":[{"delta":{"content":"STREAM_START "}}]}\n\n',
      );
      await gate;

      // Intentionally split BOTH [[BF_SECRET_01]] and [[BF_PII_01]] right across separate TCP writes!
      res.write('data: {"id":"cmpl-1","model":"gpt-4o","choices":[{"delta":{"content":"Key=[[BF_SE');
      await new Promise((r) => setTimeout(r, 10));
      res.write('CRET_01]] and Email=[[BF_P');
      await new Promise((r) => setTimeout(r, 10));
      res.write('II_01]]"}}]}\n\n');
      res.write(
        'data: {"id":"cmpl-1","model":"gpt-4o","choices":[],"usage":{"prompt_tokens":300,"completion_tokens":50}}\n\n',
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
    cleanups.push(() => mock.close());

    const dir = makeTempDir();
    const receiptPath = join(dir, "rev-sse.jsonl");
    const proxy = createBurnFuseProxy({
      config: makeConfig({
        upstream: { ...DEFAULT_CONFIG.upstream, openai: mock.url },
        egress: {
          load_dotenv: [],
          secrets: "redact",
          pii: "redact",
          reversible_placeholders: true,
        },
        receipt: { path: receiptPath, hash_chain: true },
      }),
    });
    const bound = await proxy.start();
    cleanups.push(() => proxy.stop());

    const res = await fetch(`${bound.url}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4o",
        stream: true,
        messages: [
          { role: "user", content: `Use ${MOCK_GH_TOKEN} and notify alice@example.com` },
        ],
      }),
    });
    expect(res.status).toBe(200);

    // Upstream never saw raw values.
    expect(observedUpstreamBody).toContain("[[BF_SECRET_01]]");
    expect(observedUpstreamBody).toContain("[[BF_PII_01]]");
    expect(observedUpstreamBody).not.toContain(MOCK_GH_TOKEN);
    expect(observedUpstreamBody).not.toContain("alice@example.com");

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let streamed = "";

    // Prove STREAM_START arrives BEFORE releasing gate (zero buffering preserved!).
    while (!streamed.includes("STREAM_START")) {
      const { done, value } = await reader.read();
      expect(done).toBe(false);
      streamed += decoder.decode(value, { stream: true });
    }
    expect(streamed).toContain("STREAM_START");
    expect(streamed).not.toContain(MOCK_GH_TOKEN);

    // Release the split placeholder chunks and read to completion.
    releaseRestOfStream();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      streamed += decoder.decode(value, { stream: true });
    }

    // Parse restored SSE JSON events to confirm both validity and exact restoration!
    const dataPayloads = streamed
      .split("\n\n")
      .map((s) => s.trim())
      .filter((s) => s.startsWith("data:") && s !== "data: [DONE]")
      .map((s) => JSON.parse(s.slice(5).trim()) as { choices?: Array<{ delta?: { content?: string } }> });

    const combinedText = dataPayloads
      .map((p) => p.choices?.[0]?.delta?.content ?? "")
      .join("");
    expect(combinedText).toBe(`STREAM_START Key=${MOCK_GH_TOKEN} and Email=alice@example.com`);

    // Verify receipt contains zero raw secrets and intact hash chain.
    const rawReceipt = readFileSync(receiptPath, "utf8");
    expect(rawReceipt).not.toContain(MOCK_GH_TOKEN);
    expect(rawReceipt).not.toContain("alice@example.com");
    expect(verifyReceiptFile(receiptPath).valid).toBe(true);
  });

  it("handles concurrent mixed requests into an unbroken SHA-256 JSONL chain verified end-to-end by `burnfuse verify`", async () => {
    const mock = await startMockServer(async (req, res) => {
      await readBody(req);
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: "gpt-4o-mini",
            usage: { prompt_tokens: 1000, completion_tokens: 500 },
          }),
        );
      }, 25);
    });
    cleanups.push(() => mock.close());

    const dir = makeTempDir();
    const receiptPath = join(dir, ".burnfuse", "session.jsonl");
    const proxy = createBurnFuseProxy({
      config: makeConfig({
        upstream: { ...DEFAULT_CONFIG.upstream, openai: mock.url },
        budgets: {
          session_usd: 5.0,
          hourly_usd: 10.0,
          daily_usd: 25.0,
          max_tokens_per_request: 10_000,
          on_exceed: "block",
        },
        loop_breaker: { enabled: true, window: 6, max_identical: 3, action: "block" },
        egress: { load_dotenv: [], secrets: "redact", pii: "redact", reversible_placeholders: false },
        receipt: { path: receiptPath, hash_chain: true },
      }),
    });
    const bound = await proxy.start();
    cleanups.push(() => proxy.stop());

    // Fire 8 concurrent requests: clean allowed, secret redacted, oversized budget block, plus 3 identical loop calls.
    const calls = [
      fetch(`${bound.url}/openai/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-4o-mini", max_tokens: 200, messages: [{ role: "user", content: "clean 1" }] }),
      }),
      fetch(`${bound.url}/openai/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-4o-mini", max_tokens: 200, messages: [{ role: "user", content: `leak ${MOCK_STRIPE_KEY}` }] }),
      }),
      fetch(`${bound.url}/openai/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-4o-mini", max_tokens: 50_000, messages: [{ role: "user", content: "oversized" }] }),
      }),
      fetch(`${bound.url}/openai/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-4o-mini", max_tokens: 200, messages: [{ role: "user", content: "clean 2" }] }),
      }),
      fetch(`${bound.url}/openai/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-burnfuse-session": "loop-s" },
        body: JSON.stringify({ model: "gpt-4o-mini", max_tokens: 200, messages: [{ role: "user", content: "loop msg" }] }),
      }),
      fetch(`${bound.url}/openai/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-burnfuse-session": "loop-s" },
        body: JSON.stringify({ model: "gpt-4o-mini", max_tokens: 200, messages: [{ role: "user", content: "loop msg" }] }),
      }),
      fetch(`${bound.url}/openai/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-burnfuse-session": "loop-s" },
        body: JSON.stringify({ model: "gpt-4o-mini", max_tokens: 200, messages: [{ role: "user", content: "loop msg" }] }),
      }),
      fetch(`${bound.url}/openai/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-4o-mini", max_tokens: 200, messages: [{ role: "user", content: `cpf ${MOCK_CPF}` }] }),
      }),
    ];

    await Promise.all(calls.map((p) => p.then((r) => r.text())));
    await proxy.receipt?.flush();

    const rawFile = readFileSync(receiptPath, "utf8");
    expect(rawFile).not.toContain(MOCK_STRIPE_KEY);
    expect(rawFile).not.toContain(MOCK_CPF);

    // Run CLI `burnfuse verify` -> must succeed with exit 0!
    let verifyOut = "";
    const code = await runCli(["verify", receiptPath], {
      stdout: (s) => {
        verifyOut += s;
      },
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(verifyOut).toContain("✓ 8 events verified (SHA-256 chain intact)");
    expect(verifyOut).toContain("2 redactions");
    expect(verifyOut).toContain("2 blocks");

    // Tamper with line 4 and verify CLI rejects with exit 1 reporting line 4!
    const lines = rawFile.trimEnd().split("\n");
    lines[3] = lines[3]!.replace('"gpt-4o-mini"', '"gpt-4o"');
    writeFileSync(receiptPath, `${lines.join("\n")}\n`, "utf8");

    let tamperErr = "";
    const tamperCode = await runCli(["verify", receiptPath], {
      stdout: () => {},
      stderr: (s) => {
        tamperErr += s;
      },
    });
    expect(tamperCode).toBe(1);
    expect(tamperErr).toContain("line 4");
  });

  it("allows a previously blocked loop signature again after sliding window expiry and exposes Week 2 status metrics", async () => {
    let hits = 0;
    const mock = await startMockServer(async (req, res) => {
      hits += 1;
      await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: "gpt-4o-mini",
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        }),
      );
    });
    cleanups.push(() => mock.close());

    const proxy = createBurnFuseProxy({
      config: makeConfig({
        upstream: {
          mode: "custom",
          url: `${mock.url}/v1`,
          anthropic: DEFAULT_CONFIG.upstream.anthropic,
          openai: DEFAULT_CONFIG.upstream.openai,
          gemini: DEFAULT_CONFIG.upstream.gemini,
        },
        loop_breaker: { enabled: true, window: 3, max_identical: 2, action: "block" },
      }),
    });
    const bound = await proxy.start();
    cleanups.push(() => proxy.stop());

    const callUpstream = (msg: string) =>
      fetch(`${bound.url}/upstream/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: msg }] }),
      });

    // Call 1 (A): allowed
    expect((await callUpstream("loop-A")).status).toBe(200);
    // Call 2 (A): blocked (max_identical=2 within window=3)
    expect((await callUpstream("loop-A")).status).toBe(429);
    // Advance window with 2 distinct calls (B, C) -> prior 2 entries become [B, C], A expired!
    expect((await callUpstream("distinct-B")).status).toBe(200);
    expect((await callUpstream("distinct-C")).status).toBe(200);
    // Call A again -> allowed!
    expect((await callUpstream("loop-A")).status).toBe(200);
    expect(hits).toBe(4);

    // Inspect /_burnfuse/status Week 2 diagnostics payload.
    const statusRes = await fetch(`${bound.url}/_burnfuse/status`);
    expect(statusRes.status).toBe(200);
    const status = (await statusRes.json()) as {
      loop_breaker: { enabled: boolean; blockedCount: number };
      egress: { secretsAction: string; piiAction: string };
      receipt: { enabled: boolean };
    };
    expect(status.loop_breaker.enabled).toBe(true);
    expect(status.loop_breaker.blockedCount).toBe(1);
    expect(status.egress.secretsAction).toBe("redact");
    expect(status.receipt.enabled).toBe(false);
  });
});
