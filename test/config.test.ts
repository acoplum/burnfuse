import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseCliArgs } from "../src/cli.js";
import { DEFAULT_CONFIG, isLoopbackHost, loadConfig } from "../src/config.js";

describe("config & CLI loading", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "burnfuse-cfg-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns safe zero-config defaults when no .burnfuse.yaml exists", () => {
    const dir = makeTempDir();
    const cfg = loadConfig({ cwd: dir });

    expect(cfg.host).toBe("127.0.0.1");
    expect(cfg.port).toBe(4141);
    expect(cfg.allow_non_loopback).toBe(false);
    expect(cfg.upstream.mode).toBe("auto");
    expect(cfg.budgets).toEqual(DEFAULT_CONFIG.budgets);
    expect(cfg.loop_breaker).toEqual(DEFAULT_CONFIG.loop_breaker);
    expect(cfg.egress).toEqual({
      ...DEFAULT_CONFIG.egress,
      load_dotenv: [resolve(dir, ".env"), resolve(dir, ".env.local")],
    });
    expect(cfg.receipt).toEqual({
      path: resolve(dir, ".burnfuse/session.jsonl"),
      hash_chain: true,
    });
  });

  it("loads .burnfuse.yaml automatically including Week 2 loop_breaker, egress, and receipt sections", () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, ".burnfuse.yaml"),
      [
        "port: 4242",
        "upstream: http://127.0.0.1:20128/v1/",
        "budgets:",
        "  session_usd: 2.50",
        "  hourly_usd: 8.00",
        "  daily_usd: 20.00",
        "  max_tokens_per_request: 100000",
        "  on_exceed: warn",
        "loop_breaker:",
        "  enabled: true",
        "  window: 8",
        "  max_identical: 4",
        "  action: warn",
        "egress:",
        "  load_dotenv: ['.env', '.env.staging']",
        "  secrets: block",
        "  pii: warn",
        "  reversible_placeholders: true",
        "receipt:",
        "  path: logs/audit.jsonl",
        "  hash_chain: true",
      ].join("\n"),
      "utf8",
    );

    const cfg = loadConfig({ cwd: dir });
    expect(cfg.port).toBe(4242);
    expect(cfg.upstream.mode).toBe("custom");
    expect(cfg.upstream.url).toBe("http://127.0.0.1:20128/v1");
    expect(cfg.budgets).toEqual({
      session_usd: 2.5,
      hourly_usd: 8.0,
      daily_usd: 20.0,
      max_tokens_per_request: 100_000,
      on_exceed: "warn",
    });
    expect(cfg.loop_breaker).toEqual({
      enabled: true,
      window: 8,
      max_identical: 4,
      action: "warn",
    });
    expect(cfg.egress).toEqual({
      load_dotenv: [resolve(dir, ".env"), resolve(dir, ".env.staging")],
      secrets: "block",
      pii: "warn",
      reversible_placeholders: true,
    });
    expect(cfg.receipt).toEqual({
      path: resolve(dir, "logs/audit.jsonl"),
      hash_chain: true,
    });
  });

  it("applies CLI overrides over YAML and parses Week 1 + Week 2 CLI flags", () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, ".burnfuse.yaml"),
      ["port: 4242", "budgets:", "  session_usd: 3.00", "  on_exceed: warn"].join("\n"),
      "utf8",
    );

    const parsed = parseCliArgs([
      "--cap",
      "12.50",
      "--port",
      "4545",
      "--upstream",
      "http://127.0.0.1:20128/v1",
      "--on-exceed",
      "block",
      "--max-tokens",
      "80000",
      "--loop-breaker",
      "warn",
      "--loop-window",
      "10",
      "--loop-max",
      "4",
      "--dotenv",
      ".env.a,.env.b",
      "--secrets",
      "redact",
      "--pii",
      "off",
      "--reversible-placeholders",
      "--receipt",
      "custom/session.jsonl",
    ]);

    const cfg = loadConfig({ cwd: dir, overrides: parsed.overrides });
    expect(cfg.port).toBe(4545);
    expect(cfg.upstream.mode).toBe("custom");
    expect(cfg.upstream.url).toBe("http://127.0.0.1:20128/v1");
    expect(cfg.budgets.session_usd).toBe(12.5);
    // Unconfigured hourly default ($10) raises to match explicit --cap $12.50.
    expect(cfg.budgets.hourly_usd).toBe(12.5);
    expect(cfg.budgets.daily_usd).toBe(25.0);
    expect(cfg.budgets.max_tokens_per_request).toBe(80_000);
    expect(cfg.budgets.on_exceed).toBe("block");
    expect(cfg.loop_breaker).toEqual({
      enabled: true,
      window: 10,
      max_identical: 4,
      action: "warn",
    });
    expect(cfg.egress).toEqual({
      load_dotenv: [resolve(dir, ".env.a"), resolve(dir, ".env.b")],
      secrets: "redact",
      pii: "off",
      reversible_placeholders: true,
    });
    expect(cfg.receipt).toEqual({
      path: resolve(dir, "custom/session.jsonl"),
      hash_chain: true,
    });
  });

  it("supports --no-loop-breaker, --no-receipt, --no-hash-chain, and --redact-env flags", () => {
    const dir = makeTempDir();
    const parsed = parseCliArgs([
      "--no-loop-breaker",
      "--no-receipt",
      "--no-hash-chain",
      "--redact-env",
    ]);
    const cfg = loadConfig({ cwd: dir, overrides: parsed.overrides });

    expect(cfg.loop_breaker.enabled).toBe(false);
    expect(cfg.egress.secrets).toBe("redact");
    expect(cfg.receipt.path).toBeNull();
    expect(cfg.receipt.hash_chain).toBe(false);
  });

  it("enforces strict loopback-only bind by default and allows opt-in override", () => {
    const dir = makeTempDir();
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("127.0.0.42")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("192.168.1.5")).toBe(false);

    expect(() =>
      loadConfig({
        cwd: dir,
        overrides: { host: "0.0.0.0" },
      }),
    ).toThrow(/Refusing to bind to non-loopback address '0\.0\.0\.0'/);

    const optedIn = loadConfig({
      cwd: dir,
      overrides: { host: "0.0.0.0", allowNonLoopback: true },
    });
    expect(optedIn.host).toBe("0.0.0.0");
    expect(optedIn.allow_non_loopback).toBe(true);
  });

  it("rejects invalid ports, budgets, upstream URLs, and Week 2 config values", () => {
    const dir = makeTempDir();
    expect(() => loadConfig({ cwd: dir, overrides: { port: 70_000 } })).toThrow(/integer/i);
    expect(() => loadConfig({ cwd: dir, overrides: { sessionCapUsd: -1 } })).toThrow(
      /non-negative/i,
    );
    expect(() => loadConfig({ cwd: dir, overrides: { upstream: "ftp://example.com" } })).toThrow(
      /http or https/i,
    );
    expect(() => loadConfig({ cwd: dir, overrides: { loopBreakerMaxIdentical: 1 } })).toThrow(
      /integer/i,
    );
    expect(() => loadConfig({ cwd: dir, overrides: { loopBreakerWindow: 0 } })).toThrow(/integer/i);

    writeFileSync(
      join(dir, ".burnfuse.yaml"),
      "egress:\n  secrets: invalid_mode\n",
      "utf8",
    );
    expect(() => loadConfig({ cwd: dir })).toThrow(/egress\.secrets/i);
  });

  it("loads and validates opt-in receipt.otel_endpoint and --otel-endpoint / --no-tui CLI flags", () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, ".burnfuse.yaml"),
      ["receipt:", '  otel_endpoint: ""'].join("\n"),
      "utf8",
    );
    const emptyOtelCfg = loadConfig({ cwd: dir });
    expect(emptyOtelCfg.receipt.otel_endpoint).toBeUndefined();

    writeFileSync(
      join(dir, ".burnfuse.yaml"),
      ["receipt:", "  otel_endpoint: http://127.0.0.1:4318/v1/traces/"].join("\n"),
      "utf8",
    );
    const yamlOtelCfg = loadConfig({ cwd: dir });
    expect(yamlOtelCfg.receipt.otel_endpoint).toBe("http://127.0.0.1:4318/v1/traces");

    const parsed = parseCliArgs([
      "--otel-endpoint",
      "http://127.0.0.1:4318",
      "--no-tui",
    ]);
    expect(parsed.noTui).toBe(true);
    const cliOtelCfg = loadConfig({ cwd: dir, overrides: parsed.overrides });
    expect(cliOtelCfg.receipt.otel_endpoint).toBe("http://127.0.0.1:4318");

    expect(() =>
      loadConfig({ cwd: dir, overrides: { otelEndpoint: "ftp://invalid.local" } }),
    ).toThrow(/http or https/i);
  });
});
