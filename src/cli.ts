#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  loadConfig,
  type CliConfigOverrides,
  type EgressAction,
  type LoopBreakerAction,
  type OnExceedAction,
} from "./config.js";
import { BURNFUSE_VERSION, createBurnFuseProxy } from "./proxy.js";
import { formatVerifySummary, verifyReceiptFile } from "./receipt.js";
import {
  BurnFuseTuiController,
  type TuiInputStream,
  type TuiOutputStream,
} from "./tui.js";
import { executeWrap, extractWrapPreset, splitWrapArgs, WRAP_HELP_TEXT } from "./wrap.js";

const HELP_TEXT = `BurnFuse v${BURNFUSE_VERSION} — Local spend circuit-breaker & egress scrubber proxy for coding agents

Usage:
  burnfuse [options]
  burnfuse wrap [options] -- <command> [args...]
  burnfuse verify <receipt.jsonl>

Commands:
  wrap [opts] -- <cmd...>        Run a command with proxy URLs injected into its environment
  verify <file>                  Verify a SHA-256 hash-chained JSONL receipt file offline

Options:
  -c, --config <path>            Path to .burnfuse.yaml (auto-detected in cwd)
  -p, --port <number>            Listen port (default: 4141; 0 ephemeral in wrap mode)
      --host <address>           Bind address (default: 127.0.0.1; loopback-only)
      --allow-non-loopback       Explicitly allow binding outside loopback (e.g. 0.0.0.0)
      --cap <usd>                Session spend cap in USD (default: 5.00)
      --hourly-cap <usd>         Sliding 1-hour spend cap in USD (default: 10.00)
      --daily-cap <usd>          Sliding 24-hour spend cap in USD (default: 25.00)
      --max-tokens <count>       Maximum estimated tokens per request (default: 150000)
      --on-exceed <action>       Budget action: block | warn (default: block)
      --loop-breaker <mode>      Loop breaker mode: block | warn | off (default: block)
      --loop-window <count>      Loop breaker sliding window size (default: 6)
      --loop-max <count>         Identical requests before loop breaker trips (default: 3)
      --no-loop-breaker          Disable deterministic loop breaker
      --redact-env               Enable .env secret redaction on egress (default: on)
      --dotenv <paths>           .env file path(s), repeatable or comma-separated
      --secrets <action>         Secret action: redact | block | warn | off (default: redact)
      --pii <action>             PII action: redact | block | warn | off (default: redact)
      --reversible-placeholders  Restore redacted values in memory on responses (opt-in)
      --receipt <path>           JSONL receipt output path (default: .burnfuse/session.jsonl)
      --no-receipt               Disable JSONL receipt persistence
      --no-hash-chain            Disable SHA-256 hash chaining on receipts
      --otel-endpoint <url>      Opt-in OTLP/HTTP JSON trace endpoint (disabled by default)
      --no-tui                   Disable interactive ANSI TUI (use plain structured logs)
      --upstream <url|auto>      Upstream URL (e.g. http://127.0.0.1:20128/v1) or 'auto'
      --pricing <path>           Custom pricing.json file path
  -q, --quiet                    Suppress per-request log lines
  -v, --version                  Print version and exit
  -h, --help                     Show this help text and exit

Examples:
  burnfuse --cap 5.00 --redact-env
  burnfuse wrap --cap 2.00 --redact-env -- claude
  burnfuse wrap --cap 5.00 --upstream http://127.0.0.1:20128/v1 -- codex
  burnfuse verify .burnfuse/session.jsonl
`;

const VERIFY_HELP_TEXT = `Usage:
  burnfuse verify <receipt.jsonl>

Verifies every line of a BurnFuse JSONL receipt file offline:
  - valid JSON structure
  - strictly monotonic seq numbering
  - unbroken SHA-256 prev_hash -> event_hash chain from "genesis"

Exit codes:
  0  Receipt chain intact
  1  Tampering, truncation, reordering, or corruption detected
  2  Usage error or missing/unreadable file
`;

export interface CliIo {
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  stdinStream?: TuiInputStream;
  stdoutStream?: TuiOutputStream;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

const VALID_EGRESS_ACTIONS = new Set<string>(["redact", "block", "warn", "off"]);

function parseNumericFlag(raw: string, flagName: string): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid number for ${flagName}: '${raw}'`);
  }
  return num;
}

export function parseCliArgs(argv: string[]): {
  help: boolean;
  version: boolean;
  noTui: boolean;
  overrides: CliConfigOverrides;
} {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      config: { type: "string", short: "c" },
      port: { type: "string", short: "p" },
      host: { type: "string" },
      "allow-non-loopback": { type: "boolean" },
      cap: { type: "string" },
      "hourly-cap": { type: "string" },
      "daily-cap": { type: "string" },
      "max-tokens": { type: "string" },
      "on-exceed": { type: "string" },
      "loop-breaker": { type: "string" },
      "loop-window": { type: "string" },
      "loop-max": { type: "string" },
      "no-loop-breaker": { type: "boolean" },
      "redact-env": { type: "boolean" },
      dotenv: { type: "string", multiple: true },
      secrets: { type: "string" },
      pii: { type: "string" },
      "reversible-placeholders": { type: "boolean" },
      receipt: { type: "string" },
      "no-receipt": { type: "boolean" },
      "no-hash-chain": { type: "boolean" },
      "otel-endpoint": { type: "string" },
      "no-tui": { type: "boolean" },
      upstream: { type: "string" },
      pricing: { type: "string" },
      quiet: { type: "boolean", short: "q" },
      version: { type: "boolean", short: "v" },
      help: { type: "boolean", short: "h" },
    },
  });

  const { values } = parsed;
  const overrides: CliConfigOverrides = {};

  if (values.config !== undefined) overrides.configPath = values.config;
  if (values.host !== undefined) overrides.host = values.host;
  if (values.port !== undefined) overrides.port = parseNumericFlag(values.port, "--port");
  if (values["allow-non-loopback"] !== undefined) {
    overrides.allowNonLoopback = values["allow-non-loopback"];
  }
  if (values.cap !== undefined) overrides.sessionCapUsd = parseNumericFlag(values.cap, "--cap");
  if (values["hourly-cap"] !== undefined) {
    overrides.hourlyCapUsd = parseNumericFlag(values["hourly-cap"], "--hourly-cap");
  }
  if (values["daily-cap"] !== undefined) {
    overrides.dailyCapUsd = parseNumericFlag(values["daily-cap"], "--daily-cap");
  }
  if (values["max-tokens"] !== undefined) {
    overrides.maxTokensPerRequest = parseNumericFlag(values["max-tokens"], "--max-tokens");
  }
  if (values["on-exceed"] !== undefined) {
    if (values["on-exceed"] !== "block" && values["on-exceed"] !== "warn") {
      throw new Error(
        `Invalid value for --on-exceed: '${values["on-exceed"]}' (expected block or warn)`,
      );
    }
    overrides.onExceed = values["on-exceed"] as OnExceedAction;
  }

  if (values["loop-breaker"] !== undefined) {
    const mode = values["loop-breaker"];
    if (mode === "off") {
      overrides.loopBreakerEnabled = false;
    } else if (mode === "block" || mode === "warn") {
      overrides.loopBreakerEnabled = true;
      overrides.loopBreakerAction = mode as LoopBreakerAction;
    } else {
      throw new Error(
        `Invalid value for --loop-breaker: '${mode}' (expected block, warn, or off)`,
      );
    }
  }
  if (values["no-loop-breaker"] === true) {
    overrides.loopBreakerEnabled = false;
  }
  if (values["loop-window"] !== undefined) {
    overrides.loopBreakerWindow = parseNumericFlag(values["loop-window"], "--loop-window");
  }
  if (values["loop-max"] !== undefined) {
    overrides.loopBreakerMaxIdentical = parseNumericFlag(values["loop-max"], "--loop-max");
  }

  if (values["redact-env"] === true && values.secrets === undefined) {
    overrides.egressSecrets = "redact";
  }
  if (values.dotenv !== undefined && values.dotenv.length > 0) {
    const paths: string[] = [];
    for (const raw of values.dotenv) {
      for (const part of raw.split(",")) {
        const trimmed = part.trim();
        if (trimmed.length > 0) {
          paths.push(trimmed);
        }
      }
    }
    overrides.loadDotenv = paths;
  }
  if (values.secrets !== undefined) {
    if (!VALID_EGRESS_ACTIONS.has(values.secrets)) {
      throw new Error(
        `Invalid value for --secrets: '${values.secrets}' (expected redact, block, warn, or off)`,
      );
    }
    overrides.egressSecrets = values.secrets as EgressAction;
  }
  if (values.pii !== undefined) {
    if (!VALID_EGRESS_ACTIONS.has(values.pii)) {
      throw new Error(
        `Invalid value for --pii: '${values.pii}' (expected redact, block, warn, or off)`,
      );
    }
    overrides.egressPii = values.pii as EgressAction;
  }
  if (values["reversible-placeholders"] !== undefined) {
    overrides.reversiblePlaceholders = values["reversible-placeholders"];
  }

  if (values["no-receipt"] === true) {
    overrides.receiptPath = null;
  } else if (values.receipt !== undefined) {
    overrides.receiptPath = values.receipt;
  }
  if (values["no-hash-chain"] === true) {
    overrides.receiptHashChain = false;
  }
  if (values["otel-endpoint"] !== undefined) {
    overrides.otelEndpoint = values["otel-endpoint"];
  }

  if (values.upstream !== undefined) overrides.upstream = values.upstream;
  if (values.pricing !== undefined) overrides.pricingFile = values.pricing;
  if (values.quiet !== undefined) overrides.quiet = values.quiet;

  return {
    help: values.help === true,
    version: values.version === true,
    noTui: values["no-tui"] === true,
    overrides,
  };
}

function formatCap(value: number | null): string {
  return value === null ? "unlimited" : `$${value.toFixed(2)}`;
}

export function runVerifyCommand(args: string[], io: CliIo = {}): number {
  const stdout = io.stdout ?? ((s: string) => process.stdout.write(s));
  const stderr = io.stderr ?? ((s: string) => process.stderr.write(s));
  const cwd = io.cwd ?? process.cwd();

  if (args.includes("-h") || args.includes("--help")) {
    stdout(VERIFY_HELP_TEXT);
    return 0;
  }

  const positionals = args.filter((arg) => !arg.startsWith("-"));
  const unknownFlags = args.filter((arg) => arg.startsWith("-"));
  if (unknownFlags.length > 0) {
    stderr(`Error: Unknown option '${unknownFlags[0]}' for 'burnfuse verify'.\n`);
    stderr("Usage: burnfuse verify <receipt.jsonl>\n");
    return 2;
  }

  if (positionals.length !== 1) {
    stderr("Error: 'burnfuse verify' requires exactly one receipt file path.\n");
    stderr("Usage: burnfuse verify <receipt.jsonl>\n");
    return 2;
  }

  const targetPath = resolve(cwd, positionals[0]!);
  if (!existsSync(targetPath)) {
    stderr(`Error: Receipt file not found: ${targetPath}\n`);
    return 2;
  }

  try {
    const result = verifyReceiptFile(targetPath);
    const summary = formatVerifySummary(result);
    if (result.valid) {
      stdout(`${summary}\n`);
      return 0;
    }
    stderr(`${summary}\n`);
    return 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr(`Error: Failed to read receipt file '${targetPath}': ${message}\n`);
    return 2;
  }
}

export async function runWrapCommand(args: string[], io: CliIo = {}): Promise<number> {
  const stdout = io.stdout ?? ((s: string) => process.stdout.write(s));
  const stderr = io.stderr ?? ((s: string) => process.stderr.write(s));

  const { burnfuseArgs, commandArgs } = splitWrapArgs(args);

  let preset;
  let remainingArgs = burnfuseArgs;
  try {
    const extracted = extractWrapPreset(burnfuseArgs);
    preset = extracted.preset;
    remainingArgs = extracted.remainingArgs;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr(`Error: ${message}\nRun 'burnfuse wrap --help' for usage.\n`);
    return 2;
  }

  let cli;
  try {
    cli = parseCliArgs(remainingArgs);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr(`Error: ${message}\nRun 'burnfuse wrap --help' for usage.\n`);
    return 2;
  }

  if (cli.help) {
    stdout(WRAP_HELP_TEXT);
    return 0;
  }

  if (cli.version) {
    stdout(`${BURNFUSE_VERSION}\n`);
    return 0;
  }

  if (commandArgs.length === 0) {
    stderr("Error: 'burnfuse wrap' requires a command to execute.\n");
    stderr("Usage: burnfuse wrap [options] -- <command> [args...]\n");
    return 2;
  }

  return executeWrap({
    overrides: cli.overrides,
    explicitPort: cli.overrides.port !== undefined,
    preset,
    command: commandArgs[0]!,
    commandArgs: commandArgs.slice(1),
    io,
  });
}

export async function runCli(argv: string[], io: CliIo = {}): Promise<number> {
  const stdout = io.stdout ?? ((s: string) => process.stdout.write(s));
  const stderr = io.stderr ?? ((s: string) => process.stderr.write(s));
  const cwd = io.cwd ?? process.cwd();

  if (argv[0] === "verify") {
    return runVerifyCommand(argv.slice(1), io);
  }

  if (argv[0] === "wrap") {
    return runWrapCommand(argv.slice(1), io);
  }

  let cli;
  try {
    cli = parseCliArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr(`Error: ${message}\nRun 'burnfuse --help' for usage.\n`);
    return 2;
  }

  if (cli.help) {
    stdout(HELP_TEXT);
    return 0;
  }

  if (cli.version) {
    stdout(`${BURNFUSE_VERSION}\n`);
    return 0;
  }

  let config;
  try {
    config = loadConfig({ cwd, overrides: cli.overrides });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr(`Configuration error: ${message}\n`);
    return 2;
  }

  let tuiController: BurnFuseTuiController | null = null;

  const proxy = createBurnFuseProxy({
    config,
    cwd,
    onOtelError: (err) => {
      if (tuiController) {
        tuiController.setNotice(`OTel export warning: ${err.message}`);
      } else if (!config.quiet) {
        stderr(`[burnfuse] OTel export warning: ${err.message}\n`);
      }
    },
    onRequest: (event) => {
      tuiController?.onRequestEvent(event);
    },
  });

  const bound = await proxy.start();
  const egressSnap = proxy.scrubber.getSnapshot();

  const stdoutStream: TuiOutputStream =
    io.stdoutStream ??
    (io.stdout
      ? {
          isTTY: false,
          write: (chunk: string) => {
            io.stdout!(chunk);
            return true;
          },
        }
      : process.stdout);

  const logOutput: TuiOutputStream = {
    isTTY: false,
    write: (chunk: string) => {
      stderr(chunk);
      return true;
    },
  };

  let triggerShutdown: ((reason: string) => void) | null = null;

  tuiController = new BurnFuseTuiController({
    proxy,
    boundUrl: bound.url,
    input: io.stdinStream ?? process.stdin,
    output: stdoutStream,
    logOutput,
    noTui: cli.noTui,
    quiet: config.quiet,
    env: io.env,
    onQuit: () => {
      triggerShutdown?.("user quit");
    },
  });

  if (tuiController.mode === "tui") {
    tuiController.start();
  } else {
    tuiController.start();
    stderr(
      [
        `BurnFuse v${BURNFUSE_VERSION} listening on ${bound.url}`,
        `  Upstream: ${config.upstream.mode === "custom" ? config.upstream.url : "auto (Anthropic / OpenAI / Gemini)"}`,
        `  Budgets:  session=${formatCap(config.budgets.session_usd)} hourly=${formatCap(config.budgets.hourly_usd)} daily=${formatCap(config.budgets.daily_usd)} max_tokens=${config.budgets.max_tokens_per_request ?? "unlimited"} (${config.budgets.on_exceed})`,
        `  Loop:     ${config.loop_breaker.enabled ? `enabled (max=${config.loop_breaker.max_identical}/${config.loop_breaker.window}, action=${config.loop_breaker.action})` : "disabled"}`,
        `  Egress:   secrets=${config.egress.secrets} pii=${config.egress.pii} dotenv_keys=${egressSnap.dotenvEntriesLoaded} reversible=${config.egress.reversible_placeholders}`,
        `  Receipt:  ${config.receipt.path ? `${config.receipt.path} (sha256_chain=${config.receipt.hash_chain})` : "disabled"}`,
        `  OTel:     ${proxy.otel ? proxy.otel.endpointUrl : "disabled"}`,
        `  Routes:   ${bound.url}/anthropic  |  ${bound.url}/openai/v1  |  ${bound.url}/gemini${config.upstream.url ? `  |  ${bound.url}/upstream` : ""}`,
        "",
      ].join("\n"),
    );
  }

  await new Promise<void>((resolveExit) => {
    let shuttingDown = false;
    const shutdown = (reason: string): void => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
      tuiController?.stop();
      const stats = proxy.getSessionStats();
      stderr(
        `\n[burnfuse] Closing proxy (${reason}; spent=$${stats.sessionSpentUsd.toFixed(4)}, requests=${stats.totalRequests}, redactions=${stats.redactionCount}, blocks=${stats.blockedTotal}).\n`,
      );
      void proxy.stop().finally(() => {
        resolveExit();
      });
    };

    const onSigint = (): void => shutdown("SIGINT");
    const onSigterm = (): void => shutdown("SIGTERM");
    triggerShutdown = shutdown;

    process.once("SIGINT", onSigint);
    process.once("SIGTERM", onSigterm);
  });

  return 0;
}

function isExecutedDirectly(): boolean {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  void runCli(process.argv.slice(2)).then((code) => {
    if (code !== 0) {
      process.exitCode = code;
    }
  });
}
