import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type BurnFuseConfig } from "../src/config.js";
import { createBurnFuseProxy } from "../src/proxy.js";

async function startSlowAnthropicMock(delayMs: number): Promise<{
  url: string;
  getHitCount: () => number;
  close: () => Promise<void>;
}> {
  let hits = 0;

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    hits += 1;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        "event: message_start\n" +
          'data: {"type":"message_start","message":{"id":"msg_par","model":"claude-sonnet-4","usage":{"input_tokens":5000,"output_tokens":1}}}\n\n',
      );
      setTimeout(() => {
        // claude-sonnet-4 ($3 in, $15 out per 1M):
        // 5000 in ($0.015) + 2000 out ($0.030) = $0.045 actual cost per completed request.
        res.write(
          "event: message_delta\n" +
            'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2000}}\n\n',
        );
        res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        res.end();
      }, delayMs);
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    getHitCount: () => hits,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeIdleConnections?.();
      });
    },
  };
}

describe("concurrency & pessimistic budget reservation", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it("prevents budget overrun when 5 parallel requests fire simultaneously against a tight cap", async () => {
    // Hold each upstream SSE stream open for 120ms so all 5 requests overlap in flight.
    const mock = await startSlowAnthropicMock(120);
    cleanups.push(() => mock.close());

    // Cap = $0.40.
    // Each request uses claude-sonnet-4 with max_tokens = 10_000 -> reserves ~$0.1501 each.
    // Under pessimistic reservation:
    //   Req 1: $0.1501 <= $0.40 (ALLOWED)
    //   Req 2: $0.3002 <= $0.40 (ALLOWED)
    //   Req 3, 4, 5: $0.4503 > $0.40 (BLOCKED PRE-EGRESS with HTTP 429!)
    // Without pessimistic reservation, all 5 would hit upstream simultaneously!
    const config: BurnFuseConfig = {
      ...DEFAULT_CONFIG,
      port: 0,
      quiet: true,
      upstream: {
        ...DEFAULT_CONFIG.upstream,
        anthropic: mock.url,
      },
      budgets: {
        session_usd: 0.4,
        hourly_usd: 10.0,
        daily_usd: 25.0,
        max_tokens_per_request: 150_000,
        on_exceed: "block",
      },
      receipt: {
        path: null,
        hash_chain: true,
      },
    };

    const proxy = createBurnFuseProxy({ config });
    const bound = await proxy.start();
    cleanups.push(() => proxy.stop());

    const makePayload = (tag: string): string =>
      JSON.stringify({
        model: "claude-sonnet-4",
        max_tokens: 10_000,
        stream: true,
        messages: [{ role: "user", content: `parallel agent burst ${tag}` }],
      });

    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        fetch(`${bound.url}/anthropic/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: makePayload(`w1-${idx}`),
        }).then(async (r) => ({ status: r.status, body: await r.text() })),
      ),
    );

    await new Promise((r) => setTimeout(r, 25));

    const succeeded = responses.filter((r) => r.status === 200);
    const blocked = responses.filter((r) => r.status === 429);

    expect(succeeded).toHaveLength(2);
    expect(blocked).toHaveLength(3);
    // Upstream mock server MUST have seen strictly 2 requests, never 5.
    expect(mock.getHitCount()).toBe(2);

    for (const b of blocked) {
      const parsed = JSON.parse(b.body) as {
        type: string;
        error: { type: string; message: string };
      };
      expect(parsed.type).toBe("error");
      expect(parsed.error.type).toBe("rate_limit_error");
      expect(parsed.error.message).toContain("[BurnFuse]");
    }

    // Actual reconciled spend for 2 completed requests = 2 * $0.045 = $0.09 (well under $0.40 cap)
    // and all active reservations must have been released.
    const snapAfterWave1 = proxy.budget.getSnapshot();
    expect(snapAfterWave1.activeReservedUsd).toBe(0);
    expect(snapAfterWave1.activeReservationCount).toBe(0);
    expect(snapAfterWave1.sessionSpentUsd).toBeCloseTo(0.09, 6);
    expect(snapAfterWave1.sessionSpentUsd).toBeLessThanOrEqual(0.4);
    expect(snapAfterWave1.completedRequests).toBe(2);
    expect(snapAfterWave1.blockedRequests).toBe(3);

    // Wave 2: freed reserve is now reusable! Remaining budget = $0.40 - $0.09 = $0.31.
    // Firing 5 more parallel requests (~$0.1501 reserve each): strictly 2 fit ($0.09 + $0.3002 = $0.3902 <= $0.40), 3 blocked!
    const wave2 = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        fetch(`${bound.url}/anthropic/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: makePayload(`w2-${idx}`),
        }).then(async (r) => ({ status: r.status, body: await r.text() })),
      ),
    );

    await new Promise((r) => setTimeout(r, 25));

    expect(wave2.filter((r) => r.status === 200)).toHaveLength(2);
    expect(wave2.filter((r) => r.status === 429)).toHaveLength(3);
    expect(mock.getHitCount()).toBe(4);

    const snapAfterWave2 = proxy.budget.getSnapshot();
    expect(snapAfterWave2.activeReservedUsd).toBe(0);
    expect(snapAfterWave2.sessionSpentUsd).toBeCloseTo(0.18, 6);
    expect(snapAfterWave2.sessionSpentUsd).toBeLessThanOrEqual(0.4);
  });

  it("enforces a single shared session cap across concurrent requests to Anthropic, OpenAI, and Gemini", async () => {
    const slowMock = await startSlowAnthropicMock(100);
    cleanups.push(() => slowMock.close());

    // OpenAI + Gemini slow mock sharing one HTTP server
    let extraHits = 0;
    const multiServer: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      extraHits += 1;
      req.resume();
      req.on("end", () => {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          if (req.url?.includes("generateContent")) {
            res.end(
              JSON.stringify({
                modelVersion: "gemini-2.5-pro",
                usageMetadata: { promptTokenCount: 2000, candidatesTokenCount: 1000 },
              }),
            );
          } else {
            res.end(
              JSON.stringify({
                model: "gpt-4o",
                usage: { prompt_tokens: 2000, completion_tokens: 1000 },
              }),
            );
          }
        }, 100);
      });
    });
    await new Promise<void>((resolve) => multiServer.listen(0, "127.0.0.1", () => resolve()));
    const multiUrl = `http://127.0.0.1:${(multiServer.address() as AddressInfo).port}`;
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) => {
          multiServer.close((err) => (err ? reject(err) : resolve()));
          multiServer.closeIdleConnections?.();
        }),
    );

    // Tight $0.25 cap. Each request reserves >= $0.10:
    // - Anthropic claude-sonnet-4 max_tokens=10000 -> ~$0.15
    // - OpenAI gpt-4o max_tokens=10000 -> ~$0.10
    // - Gemini gemini-2.5-pro maxOutputTokens=10000 -> ~$0.10
    // Firing 6 simultaneous requests (2 per provider): total reserved cannot exceed $0.25,
    // so at most 2 requests can pass and at least 4 MUST be blocked pre-egress with 429!
    const proxy = createBurnFuseProxy({
      config: {
        ...DEFAULT_CONFIG,
        port: 0,
        quiet: true,
        upstream: {
          mode: "auto",
          anthropic: slowMock.url,
          openai: multiUrl,
          gemini: multiUrl,
        },
        budgets: {
          session_usd: 0.25,
          hourly_usd: 10,
          daily_usd: 25,
          max_tokens_per_request: 150_000,
          on_exceed: "block",
        },
        receipt: {
          path: null,
          hash_chain: true,
        },
      },
    });
    const bound = await proxy.start();
    cleanups.push(() => proxy.stop());

    const calls = [
      fetch(`${bound.url}/anthropic/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-4", max_tokens: 10_000, messages: [] }),
      }),
      fetch(`${bound.url}/openai/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-4o", max_tokens: 10_000, messages: [] }),
      }),
      fetch(`${bound.url}/gemini/v1beta/models/gemini-2.5-pro:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ generationConfig: { maxOutputTokens: 10_000 }, contents: [] }),
      }),
      fetch(`${bound.url}/anthropic/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-4", max_tokens: 10_000, messages: [] }),
      }),
      fetch(`${bound.url}/openai/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-4o", max_tokens: 10_000, messages: [] }),
      }),
      fetch(`${bound.url}/gemini/v1beta/models/gemini-2.5-pro:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ generationConfig: { maxOutputTokens: 10_000 }, contents: [] }),
      }),
    ];

    const statuses = await Promise.all(
      calls.map((p) =>
        p.then(async (r) => {
          await r.text();
          return r.status;
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 25));

    const okCount = statuses.filter((s) => s === 200).length;
    const blockedCount = statuses.filter((s) => s === 429).length;

    expect(okCount).toBeLessThanOrEqual(2);
    expect(okCount).toBeGreaterThanOrEqual(1);
    expect(blockedCount).toBe(6 - okCount);
    expect(slowMock.getHitCount() + extraHits).toBe(okCount);

    const snap = proxy.budget.getSnapshot();
    expect(snap.activeReservedUsd).toBe(0);
    expect(snap.sessionSpentUsd).toBeLessThanOrEqual(0.25);
  });
});
