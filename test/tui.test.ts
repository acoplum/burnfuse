import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type BurnFuseConfig } from "../src/config.js";
import { createBurnFuseProxy, type BurnFuseProxy } from "../src/proxy.js";
import { verifyReceiptFile } from "../src/receipt.js";
import {
  BurnFuseTuiController,
  renderTuiFrame,
  shouldEnableTui,
  stripAnsi,
  type TuiOutputStream,
} from "../src/tui.js";

const ANSI_ESCAPE_PATTERN = /\x1b\[/;

interface MockUpstream {
  url: string;
  hitCount: number;
  close: () => Promise<void>;
}

async function startMockUpstream(): Promise<MockUpstream> {
  let hitCount = 0;
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    for await (const _chunk of req) {
      // drain
    }
    hitCount += 1;
    const url = req.url ?? "/";

    if (url.includes("/messages")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: `msg_${hitCount}`,
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4",
          content: [{ type: "text", text: "ok" }],
          usage: {
            input_tokens: 1000,
            output_tokens: 200,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        }),
      );
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: `chat_${hitCount}`,
        model: "gpt-4o-mini",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" } }],
        usage: { prompt_tokens: 500, completion_tokens: 100 },
      }),
    );
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${addr.port}`,
    get hitCount() {
      return hitCount;
    },
    close: async () => {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      });
    },
  };
}

function makeFakeOutput(isTTY: boolean, columns = 80): TuiOutputStream & { buffer: string } {
  const out = {
    isTTY,
    columns,
    buffer: "",
    write(chunk: string): boolean {
      out.buffer += chunk;
      return true;
    },
  };
  return out;
}

describe("Compact Terminal TUI & Interactive Kill Switch ([k] / [r] / [q])", () => {
  const tempDirs: string[] = [];
  const proxies: BurnFuseProxy[] = [];
  const servers: MockUpstream[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "burnfuse-tui-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const proxy of proxies.splice(0)) {
      await proxy.stop();
    }
    for (const srv of servers.splice(0)) {
      await srv.close();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enables TUI only when stdout is a TTY and neither --no-tui, --quiet, nor TERM=dumb is set", () => {
    const xtermEnv = { TERM: "xterm-256color" };
    expect(shouldEnableTui({ output: { isTTY: true, write: () => true }, env: xtermEnv })).toBe(
      true,
    );
    expect(shouldEnableTui({ output: { isTTY: false, write: () => true }, env: xtermEnv })).toBe(
      false,
    );
    expect(shouldEnableTui({ output: { write: () => true }, env: xtermEnv })).toBe(false);
    expect(
      shouldEnableTui({ output: { isTTY: true, write: () => true }, noTui: true, env: xtermEnv }),
    ).toBe(false);
    expect(
      shouldEnableTui({ output: { isTTY: true, write: () => true }, quiet: true, env: xtermEnv }),
    ).toBe(false);
    expect(
      shouldEnableTui({
        output: { isTTY: true, write: () => true },
        env: { TERM: "dumb" },
      }),
    ).toBe(false);
  });

  it("renders budget bar, counters, per-model breakdown, ARMED/KILLED badge, and key hints", () => {
    const armedFrame = stripAnsi(
      renderTuiFrame({
        version: "0.2.0",
        boundUrl: "http://127.0.0.1:4141",
        sessionCapUsd: 5.0,
        sessionSpentUsd: 1.84,
        activeReservedUsd: 0.05,
        receiptPath: ".burnfuse/session.jsonl",
        otelEnabled: false,
        stats: {
          totalRequests: 14,
          allowedRequests: 10,
          redactedRequests: 2,
          redactionCount: 3,
          blockedTotal: 1,
          blockedBudget: 0,
          blockedLoop: 1,
          blockedSecret: 0,
          blockedKill: 0,
          upstreamErrors: 0,
          sessionSpentUsd: 1.84,
          costByModel: {
            "claude-sonnet-4": {
              costUsd: 1.42,
              requests: 8,
              inputTokens: 120000,
              outputTokens: 25000,
            },
            "gpt-4o-mini": {
              costUsd: 0.42,
              requests: 6,
              inputTokens: 90000,
              outputTokens: 18000,
            },
          },
          killSwitch: { engaged: false, blockedRequests: 0 },
          lastEvent: null,
        },
      }),
    );

    expect(armedFrame).toContain("BurnFuse v0.2.0");
    expect(armedFrame).toContain("ARMED");
    expect(armedFrame).toContain("$1.84 / $5.00");
    expect(armedFrame).toContain("14 requests");
    expect(armedFrame).toContain("Loop blocks: 1");
    expect(armedFrame).toContain("Secrets/PII redacted: 3");
    expect(armedFrame).toContain("claude-sonnet-4");
    expect(armedFrame).toContain("gpt-4o-mini");
    expect(armedFrame).toContain("[k] kill · [r] rearm · [q] quit");

    const killedFrame = stripAnsi(
      renderTuiFrame({
        version: "0.2.0",
        boundUrl: "http://127.0.0.1:4141",
        sessionCapUsd: 5.0,
        sessionSpentUsd: 1.84,
        activeReservedUsd: 0,
        receiptPath: ".burnfuse/session.jsonl",
        otelEnabled: true,
        stats: {
          totalRequests: 15,
          allowedRequests: 10,
          redactedRequests: 2,
          redactionCount: 3,
          blockedTotal: 2,
          blockedBudget: 0,
          blockedLoop: 1,
          blockedSecret: 0,
          blockedKill: 1,
          upstreamErrors: 0,
          sessionSpentUsd: 1.84,
          costByModel: {},
          killSwitch: { engaged: true, blockedRequests: 1 },
          lastEvent: null,
        },
      }),
    );

    expect(killedFrame).toContain("KILLED");
    expect(killedFrame).toContain("KILL SWITCH ENGAGED");
    expect(killedFrame).toContain("otel=on");
  });

  it("falls back to single-line structured logs with zero ANSI escape sequences in non-TTY mode", async () => {
    const mock = await startMockUpstream();
    servers.push(mock);

    const output = makeFakeOutput(false);
    const logOutput = makeFakeOutput(false);

    const config: BurnFuseConfig = {
      ...DEFAULT_CONFIG,
      port: 0,
      upstream: { ...DEFAULT_CONFIG.upstream, anthropic: mock.url },
      receipt: { path: null, hash_chain: false },
    };

    let controller!: BurnFuseTuiController;
    const proxy = createBurnFuseProxy({
      config,
      onRequest: (ev) => controller.onRequestEvent(ev),
    });
    proxies.push(proxy);
    const bound = await proxy.start();

    controller = new BurnFuseTuiController({
      proxy,
      boundUrl: bound.url,
      output,
      logOutput,
    });
    expect(controller.mode).toBe("log");
    controller.start();

    const res = await fetch(`${bound.url}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4",
        max_tokens: 100,
        messages: [{ role: "user", content: "non-tty check" }],
      }),
    });
    expect(res.status).toBe(200);

    controller.engageKillSwitch();
    controller.rearm();
    controller.stop();

    // Zero ANSI garbage anywhere in non-TTY output or logs
    expect(output.buffer).toBe("");
    expect(logOutput.buffer).toContain("[burnfuse] ALLOWED 200 anthropic claude-sonnet-4");
    expect(logOutput.buffer).toContain("KILL SWITCH ENGAGED");
    expect(logOutput.buffer).toContain("PROXY REARMED");
    expect(ANSI_ESCAPE_PATTERN.test(logOutput.buffer)).toBe(false);
    expect(ANSI_ESCAPE_PATTERN.test(output.buffer)).toBe(false);
  });

  it("blocks live HTTP requests with provider-native 429 on [k], logs blocked_kill in receipt, rearms on [r], and quits on [q]", async () => {
    const mock = await startMockUpstream();
    servers.push(mock);

    const dir = makeTempDir();
    const receiptPath = join(dir, ".burnfuse", "kill-switch.jsonl");

    const config: BurnFuseConfig = {
      ...DEFAULT_CONFIG,
      port: 0,
      upstream: {
        ...DEFAULT_CONFIG.upstream,
        anthropic: mock.url,
        openai: mock.url,
        gemini: mock.url,
      },
      receipt: { path: receiptPath, hash_chain: true },
    };

    const input = new PassThrough();
    const output = makeFakeOutput(true, 80);
    let quitCalled = 0;
    let controller!: BurnFuseTuiController;

    const proxy = createBurnFuseProxy({
      config,
      onRequest: (ev) => controller.onRequestEvent(ev),
    });
    proxies.push(proxy);
    const bound = await proxy.start();

    controller = new BurnFuseTuiController({
      proxy,
      boundUrl: bound.url,
      input,
      output,
      env: { TERM: "xterm-256color" },
      onQuit: () => {
        quitCalled += 1;
      },
    });
    expect(controller.mode).toBe("tui");
    controller.start();

    // Initial render shows ARMED
    expect(stripAnsi(output.buffer)).toContain("ARMED");
    expect(stripAnsi(output.buffer)).toContain("[k] kill · [r] rearm · [q] quit");

    // 1. Normal request succeeds before kill switch
    const beforeKill = await fetch(`${bound.url}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4",
        max_tokens: 100,
        messages: [{ role: "user", content: "before kill" }],
      }),
    });
    expect(beforeKill.status).toBe(200);
    expect(mock.hitCount).toBe(1);

    // 2. Press [k] -> immediately engages kill switch
    output.buffer = "";
    input.write("k");
    expect(proxy.isKilled()).toBe(true);
    expect(stripAnsi(output.buffer)).toContain("KILLED");
    expect(stripAnsi(output.buffer)).toContain("KILL SWITCH ENGAGED");

    // 3. Subsequent Anthropic, OpenAI, and Gemini requests all return provider-native 429 without hitting upstream
    const anthKilled = await fetch(`${bound.url}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4",
        max_tokens: 100,
        messages: [{ role: "user", content: "while killed anth" }],
      }),
    });
    expect(anthKilled.status).toBe(429);
    expect(anthKilled.headers.get("x-burnfuse-blocked")).toBe("kill");
    expect(anthKilled.headers.get("x-should-retry")).toBe("false");
    const anthBody = (await anthKilled.json()) as {
      type: string;
      error: { type: string; message: string };
    };
    expect(anthBody.error.type).toBe("rate_limit_error");
    expect(anthBody.error.message).toBe(
      "[BurnFuse] Manual kill switch engaged by user. Stop calling the API.",
    );

    const oaiKilled = await fetch(`${bound.url}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "while killed oai" }],
      }),
    });
    expect(oaiKilled.status).toBe(429);
    const oaiBody = (await oaiKilled.json()) as { error: { code: string; message: string } };
    expect(oaiBody.error.code).toBe("rate_limit_exceeded");
    expect(oaiBody.error.message).toContain("Manual kill switch engaged by user");

    const gemKilled = await fetch(
      `${bound.url}/gemini/v1beta/models/gemini-2.5-flash:generateContent`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "while killed gemini" }] }],
        }),
      },
    );
    expect(gemKilled.status).toBe(429);
    const gemBody = (await gemKilled.json()) as { error: { status: string; message: string } };
    expect(gemBody.error.status).toBe("RESOURCE_EXHAUSTED");
    expect(gemBody.error.message).toContain("Manual kill switch engaged by user");

    // Upstream was NEVER hit during killed state
    expect(mock.hitCount).toBe(1);

    // Status endpoint reflects kill switch state
    const statusRes = await fetch(`${bound.url}/_burnfuse/status`);
    const statusJson = (await statusRes.json()) as {
      kill_switch: { engaged: boolean; blockedRequests: number };
    };
    expect(statusJson.kill_switch).toEqual({ engaged: true, blockedRequests: 3 });

    // 4. Press [r] -> rearms cleanly
    output.buffer = "";
    input.write("r");
    expect(proxy.isKilled()).toBe(false);
    expect(stripAnsi(output.buffer)).toContain("ARMED");

    const afterRearm = await fetch(`${bound.url}/openai/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "after rearm" }],
      }),
    });
    expect(afterRearm.status).toBe(200);
    expect(mock.hitCount).toBe(2);

    // 5. Press [q] -> triggers graceful quit callback and restores terminal cursor on stop()
    input.write("q");
    expect(quitCalled).toBe(1);

    output.buffer = "";
    controller.stop();
    expect(output.buffer).toContain("\x1b[?25h");

    // 6. Receipt flushed and verified offline with blocked_kill entries intact
    await proxy.stop();
    proxies.pop();

    const verified = verifyReceiptFile(receiptPath);
    expect(verified.valid).toBe(true);
    expect(verified.eventCount).toBe(5);
    expect(verified.blockedKillCount).toBe(3);
    expect(verified.blockCount).toBe(3);

    const lines = readFileSync(receiptPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { action: string; provider: string });
    expect(lines.map((l) => l.action)).toEqual([
      "allowed",
      "blocked_kill",
      "blocked_kill",
      "blocked_kill",
      "allowed",
    ]);
  });
});
