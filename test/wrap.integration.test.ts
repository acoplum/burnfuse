import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { verifyReceiptFile } from "../src/receipt.js";
import {
  buildWrappedEnv,
  extractWrapPreset,
  formatWrapSummary,
  resolveWrapPreset,
  splitWrapArgs,
} from "../src/wrap.js";

interface RecordedUpstreamReq {
  method: string;
  url: string;
  body: string;
}

interface MockUpstream {
  url: string;
  requests: RecordedUpstreamReq[];
  close: () => Promise<void>;
}

async function startMockUpstream(): Promise<MockUpstream> {
  const requests: RecordedUpstreamReq[] = [];
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
    }
    const body = Buffer.concat(chunks).toString("utf8");
    const url = req.url ?? "/";
    requests.push({ method: req.method ?? "GET", url, body });

    if (url === "/v1/messages") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_wrap_1",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4",
          content: [{ type: "text", text: "anthropic ok" }],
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

    if (url === "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl_wrap_1",
          object: "chat.completion",
          model: "gpt-4o-mini",
          choices: [{ index: 0, message: { role: "assistant", content: "openai chat ok" } }],
          usage: { prompt_tokens: 500, completion_tokens: 100 },
        }),
      );
      return;
    }

    if (url === "/v1/responses") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "resp_wrap_1",
          object: "response",
          model: "gpt-5-mini",
          output: [{ type: "message", content: [{ type: "output_text", text: "responses ok" }] }],
          usage: { input_tokens: 400, output_tokens: 80 },
        }),
      );
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `unexpected mock path: ${url}` } }));
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    close: async () => {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeIdleConnections?.();
      });
    },
  };
}

describe("burnfuse wrap — unit & end-to-end integration", () => {
  const tempDirs: string[] = [];
  const servers: MockUpstream[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "burnfuse-wrap-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const srv of servers.splice(0)) {
      await srv.close();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("splits BurnFuse options and wrapped child arguments cleanly with and without '--'", () => {
    expect(splitWrapArgs(["--cap", "2.00", "--redact-env", "--", "node", "-e", "1+1"])).toEqual({
      burnfuseArgs: ["--cap", "2.00", "--redact-env"],
      commandArgs: ["node", "-e", "1+1"],
    });

    expect(splitWrapArgs(["--", "claude", "--help"])).toEqual({
      burnfuseArgs: [],
      commandArgs: ["claude", "--help"],
    });

    expect(splitWrapArgs(["--cap", "3.00", "node", "--version"])).toEqual({
      burnfuseArgs: ["--cap", "3.00"],
      commandArgs: ["node", "--version"],
    });
  });

  it("injects only provider proxy URLs into a cloned child env without mutating base env", () => {
    const baseEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin", EXISTING_VAR: "keep" };
    const wrapped = buildWrappedEnv(baseEnv, "http://127.0.0.1:51234/");

    expect(wrapped["ANTHROPIC_BASE_URL"]).toBe("http://127.0.0.1:51234/anthropic");
    expect(wrapped["OPENAI_BASE_URL"]).toBe("http://127.0.0.1:51234/openai/v1");
    expect(wrapped["GEMINI_API_BASE_URL"]).toBe("http://127.0.0.1:51234/gemini");
    expect(wrapped["BURNFUSE_PROXY_URL"]).toBe("http://127.0.0.1:51234");
    expect(wrapped["EXISTING_VAR"]).toBe("keep");
    expect(baseEnv["ANTHROPIC_BASE_URL"]).toBeUndefined();
    expect(baseEnv["BURNFUSE_PROXY_URL"]).toBeUndefined();
  });

  it("injects preset-specific environment variables for cursor, opencode, aider, and cline without mutating base env", () => {
    const baseEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    const url = "http://127.0.0.1:51234";

    const aiderEnv = buildWrappedEnv(baseEnv, url, "aider");
    expect(aiderEnv["OPENAI_API_BASE"]).toBe(`${url}/openai/v1`);
    expect(aiderEnv["ANTHROPIC_API_BASE"]).toBe(`${url}/anthropic`);
    expect(aiderEnv["GEMINI_API_BASE"]).toBe(`${url}/gemini`);

    const cursorEnv = buildWrappedEnv(baseEnv, url, "cursor");
    expect(cursorEnv["CURSOR_OPENAI_BASE_URL"]).toBe(`${url}/openai/v1`);
    expect(cursorEnv["CURSOR_ANTHROPIC_BASE_URL"]).toBe(`${url}/anthropic`);

    const opencodeEnv = buildWrappedEnv(baseEnv, url, "opencode");
    expect(opencodeEnv["OPENAI_API_BASE"]).toBe(`${url}/openai/v1`);
    expect(opencodeEnv["OPENCODE_OPENAI_BASE_URL"]).toBe(`${url}/openai/v1`);
    expect(opencodeEnv["OPENCODE_ANTHROPIC_BASE_URL"]).toBe(`${url}/anthropic`);

    const clineEnv = buildWrappedEnv(baseEnv, url, "cline");
    expect(clineEnv["OPENAI_API_BASE"]).toBe(`${url}/openai/v1`);
    expect(clineEnv["CLINE_OPENAI_BASE_URL"]).toBe(`${url}/openai/v1`);
    expect(clineEnv["CLINE_ANTHROPIC_BASE_URL"]).toBe(`${url}/anthropic`);

    expect(baseEnv["OPENAI_API_BASE"]).toBeUndefined();

    expect(resolveWrapPreset("cursor-cli")).toBe("cursor");
    expect(() => resolveWrapPreset("unknown-agent")).toThrow(/Unknown wrap preset/i);

    expect(extractWrapPreset(["--cap", "2", "--preset", "aider"])).toEqual({
      preset: "aider",
      remainingArgs: ["--cap", "2"],
    });
    expect(extractWrapPreset(["--preset=opencode", "--redact-env"])).toEqual({
      preset: "opencode",
      remainingArgs: ["--redact-env"],
    });
  });

  it("wraps a real child process with ephemeral port, env injection, scrubber/budget enforcement, receipt flush, and exact exit code", async () => {
    const mock = await startMockUpstream();
    servers.push(mock);

    const dir = makeTempDir();
    const dotenvSecret = "bfwrap_super_secret_token_987654321";
    writeFileSync(join(dir, ".env"), `WRAP_TEST_SECRET=${dotenvSecret}\n`, "utf8");
    writeFileSync(
      join(dir, ".burnfuse.yaml"),
      [
        "port: 4141",
        "upstream:",
        `  anthropic: ${mock.url}`,
        `  openai: ${mock.url}`,
        `  gemini: ${mock.url}`,
        "budgets:",
        "  session_usd: 0.02",
        "  max_tokens_per_request: 100000",
        "  on_exceed: block",
        "egress:",
        "  load_dotenv: ['.env']",
        "  secrets: redact",
        "  pii: redact",
        "receipt:",
        "  path: .burnfuse/wrap-session.jsonl",
        "  hash_chain: true",
      ].join("\n"),
      "utf8",
    );

    const childScript = `
      const assert = require("node:assert/strict");
      async function main() {
        const proxyUrl = process.env.BURNFUSE_PROXY_URL;
        assert.ok(proxyUrl && proxyUrl.startsWith("http://127.0.0.1:"), "missing BURNFUSE_PROXY_URL");
        assert.notEqual(proxyUrl, "http://127.0.0.1:4141", "wrap should use ephemeral port when --port not passed");
        assert.equal(process.env.ANTHROPIC_BASE_URL, proxyUrl + "/anthropic");
        assert.equal(process.env.OPENAI_BASE_URL, proxyUrl + "/openai/v1");
        assert.equal(process.env.GEMINI_API_BASE_URL, proxyUrl + "/gemini");

        // 1. Anthropic call with .env secret -> must redact before egress
        const r1 = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": "test-key" },
          body: JSON.stringify({
            model: "claude-sonnet-4",
            max_tokens: 100,
            messages: [{ role: "user", content: "My secret is ${dotenvSecret}" }]
          }),
        });
        assert.equal(r1.status, 200);
        assert.ok((r1.headers.get("x-burnfuse-redacted-kinds") || "").includes("dotenv:WRAP_TEST_SECRET"));

        // 2. OpenAI SDK style /chat/completions via OPENAI_BASE_URL
        const r2 = await fetch(process.env.OPENAI_BASE_URL + "/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: JSON.stringify({
            model: "gpt-4o-mini",
            max_tokens: 100,
            messages: [{ role: "user", content: "Hello chat" }]
          }),
        });
        assert.equal(r2.status, 200);

        // 3. OpenAI SDK style /responses via OPENAI_BASE_URL
        const r3 = await fetch(process.env.OPENAI_BASE_URL + "/responses", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test" },
          body: JSON.stringify({
            model: "gpt-5-mini",
            max_output_tokens: 100,
            input: "Hello responses"
          }),
        });
        assert.equal(r3.status, 200);

        // 4. Over-cap Anthropic request -> blocked pre-egress with 429
        const r4 = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": "test-key" },
          body: JSON.stringify({
            model: "claude-opus-4",
            max_tokens: 5000,
            messages: [{ role: "user", content: "Too expensive" }]
          }),
        });
        assert.equal(r4.status, 429);
        assert.equal(r4.headers.get("x-should-retry"), "false");
        assert.equal(r4.headers.get("x-burnfuse-blocked"), "budget");

        process.exit(42);
      }
      main().catch((err) => {
        console.error(err);
        process.exit(99);
      });
    `;

    let stderrOut = "";
    const prevAnthEnv = process.env["ANTHROPIC_BASE_URL"];
    const exitCode = await runCli(["wrap", "--", process.execPath, "-e", childScript], {
      cwd: dir,
      stderr: (chunk) => {
        stderrOut += chunk;
      },
    });

    // Exact exit code propagation & parent env untouched
    expect(exitCode).toBe(42);
    expect(process.env["ANTHROPIC_BASE_URL"]).toBe(prevAnthEnv);

    // Upstream received exactly 3 calls (4th was blocked pre-egress) and zero raw secret
    expect(mock.requests).toHaveLength(3);
    expect(mock.requests[0]!.url).toBe("/v1/messages");
    expect(mock.requests[0]!.body).not.toContain(dotenvSecret);
    expect(mock.requests[0]!.body).toContain("[REDACTED:dotenv:WRAP_TEST_SECRET]");
    expect(mock.requests[1]!.url).toBe("/v1/chat/completions");
    expect(mock.requests[2]!.url).toBe("/v1/responses");

    // Summary printed to stderr with spent, counts, receipt path, and verify hint
    expect(stderrOut).toContain("Session summary:");
    expect(stderrOut).toContain("4 requests");
    expect(stderrOut).toContain("1 redaction");
    expect(stderrOut).toContain("1 block (budget=1)");
    expect(stderrOut).toContain("burnfuse verify .burnfuse/wrap-session.jsonl");

    // Receipt flushed and SHA-256 chain intact with zero secret leakage
    const receiptPath = join(dir, ".burnfuse", "wrap-session.jsonl");
    expect(existsSync(receiptPath)).toBe(true);
    const receiptRaw = readFileSync(receiptPath, "utf8");
    expect(receiptRaw).not.toContain(dotenvSecret);

    const verified = verifyReceiptFile(receiptPath);
    expect(verified.valid).toBe(true);
    expect(verified.eventCount).toBe(4);
    expect(verified.redactionCount).toBe(1);
    expect(verified.blockedBudgetCount).toBe(1);
  });

  it("handles wrap CLI errors, help output, and missing executable cleanly", async () => {
    const dir = makeTempDir();

    let helpOut = "";
    const helpCode = await runCli(["wrap", "--help"], {
      cwd: dir,
      stdout: (s) => {
        helpOut += s;
      },
    });
    expect(helpCode).toBe(0);
    expect(helpOut).toContain("burnfuse wrap");
    expect(helpOut).toContain("ANTHROPIC_BASE_URL");

    let errMissingCmd = "";
    const missingCmdCode = await runCli(["wrap", "--"], {
      cwd: dir,
      stderr: (s) => {
        errMissingCmd += s;
      },
    });
    expect(missingCmdCode).toBe(2);
    expect(errMissingCmd).toContain("requires a command");

    let errEnoent = "";
    const enoentCode = await runCli(
      ["wrap", "--no-receipt", "--", "burnfuse-definitely-nonexistent-binary-xyz"],
      {
        cwd: dir,
        stderr: (s) => {
          errEnoent += s;
        },
      },
    );
    expect(enoentCode).toBe(127);
    expect(errEnoent).toContain("Failed to spawn");
  });

  it("forwards SIGTERM cleanly to the wrapped child process and propagates its exit code", async () => {
    const dir = makeTempDir();
    const cliEntry = resolve(process.cwd(), "dist/cli.js");
    // Only runs when dist/cli.js exists (always built before/during CI and locally).
    if (!existsSync(cliEntry)) {
      return;
    }

    const childReadyMarker = "CHILD_READY_FOR_SIGTERM";
    const childCode = `
      process.on("SIGTERM", () => {
        process.stdout.write("CHILD_GOT_SIGTERM\\n");
        process.exit(77);
      });
      process.stdout.write("${childReadyMarker}\\n");
      setInterval(() => {}, 1000);
    `;

    const proc = spawn(
      process.execPath,
      [cliEntry, "wrap", "--no-receipt", "--", process.execPath, "-e", childCode],
      {
        cwd: dir,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let stdout = "";
    let stderr = "";
    let sentTerm = false;

    const exitCode = await new Promise<number | null>((resolveExit) => {
      proc.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        if (!sentTerm && stdout.includes(childReadyMarker)) {
          sentTerm = true;
          proc.kill("SIGTERM");
        }
      });
      proc.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      proc.once("close", (code) => resolveExit(code));
    });

    expect(sentTerm).toBe(true);
    expect(stdout).toContain("CHILD_GOT_SIGTERM");
    expect(exitCode).toBe(77);
    expect(stderr).toContain("Session summary:");
  });

  it("formats wrap session summary clearly when receipts are disabled", () => {
    const text = formatWrapSummary(
      {
        totalRequests: 1,
        allowedRequests: 1,
        redactedRequests: 0,
        redactionCount: 0,
        blockedTotal: 0,
        blockedBudget: 0,
        blockedLoop: 0,
        blockedSecret: 0,
        blockedKill: 0,
        upstreamErrors: 0,
        sessionSpentUsd: 0.0025,
        costByModel: {},
        killSwitch: { engaged: false, blockedRequests: 0 },
        lastEvent: null,
      },
      null,
      "/tmp",
    );
    expect(text).toContain("$0.0025 spent");
    expect(text).toContain("1 request");
    expect(text).toContain("Receipt: disabled");
  });
});
