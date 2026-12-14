import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";
import { relative } from "node:path";
import { loadConfig, type CliConfigOverrides } from "./config.js";
import { createBurnFuseProxy, type SessionStatsSnapshot } from "./proxy.js";

export const WRAP_HELP_TEXT = `Usage:
  burnfuse wrap [burnfuse-options] -- <command> [args...]

Starts a local loopback BurnFuse proxy on an ephemeral port (127.0.0.1:0 unless
--port is specified), injects provider base URLs strictly into the child process
environment, forwards SIGINT/SIGTERM cleanly, flushes the JSONL receipt, and
exits with the child process's exact exit code.

Injected child environment variables:
  ANTHROPIC_BASE_URL   http://127.0.0.1:<port>/anthropic
  OPENAI_BASE_URL      http://127.0.0.1:<port>/openai/v1
  GEMINI_API_BASE_URL  http://127.0.0.1:<port>/gemini
  BURNFUSE_PROXY_URL   http://127.0.0.1:<port>

Examples:
  burnfuse wrap --cap 2.00 --redact-env -- claude
  burnfuse wrap --cap 5.00 --upstream http://127.0.0.1:20128/v1 -- codex
  burnfuse wrap --cap 1.00 -- node ./agent.js
`;

const WRAP_VALUE_FLAGS = new Set([
  "-c",
  "--config",
  "-p",
  "--port",
  "--host",
  "--cap",
  "--hourly-cap",
  "--daily-cap",
  "--max-tokens",
  "--on-exceed",
  "--loop-breaker",
  "--loop-window",
  "--loop-max",
  "--dotenv",
  "--secrets",
  "--pii",
  "--receipt",
  "--otel-endpoint",
  "--upstream",
  "--pricing",
]);

const WRAP_BOOLEAN_FLAGS = new Set([
  "--allow-non-loopback",
  "--no-loop-breaker",
  "--redact-env",
  "--reversible-placeholders",
  "--no-receipt",
  "--no-hash-chain",
  "--no-tui",
  "-q",
  "--quiet",
  "-v",
  "--version",
  "-h",
  "--help",
]);

export interface SplitWrapArgsResult {
  burnfuseArgs: string[];
  commandArgs: string[];
}

export interface WrapIo {
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface WrapRunOptions {
  overrides: CliConfigOverrides;
  explicitPort: boolean;
  command: string;
  commandArgs: string[];
  io?: WrapIo;
}

/**
 * Splits `burnfuse wrap [options] -- <cmd> [args...]` into BurnFuse flags and
 * child command arguments. Also supports omitting `--` when the child command
 * starts at the first positional token.
 */
export function splitWrapArgs(args: string[]): SplitWrapArgsResult {
  const separatorIndex = args.indexOf("--");
  if (separatorIndex !== -1) {
    return {
      burnfuseArgs: args.slice(0, separatorIndex),
      commandArgs: args.slice(separatorIndex + 1),
    };
  }

  const burnfuseArgs: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (!token.startsWith("-") || token === "-") {
      return {
        burnfuseArgs,
        commandArgs: args.slice(i),
      };
    }

    burnfuseArgs.push(token);
    if (!token.includes("=") && WRAP_VALUE_FLAGS.has(token) && i + 1 < args.length) {
      i += 1;
      burnfuseArgs.push(args[i]!);
    } else if (!token.includes("=") && !WRAP_BOOLEAN_FLAGS.has(token)) {
      // Leave unknown flag in burnfuseArgs so parseCliArgs surfaces a clear error.
      continue;
    }
  }

  return {
    burnfuseArgs,
    commandArgs: [],
  };
}

/**
 * Returns a fresh child environment containing BurnFuse proxy URLs without
 * mutating the parent process environment.
 */
export function buildWrappedEnv(
  baseEnv: NodeJS.ProcessEnv,
  proxyBaseUrl: string,
): NodeJS.ProcessEnv {
  const normalized = proxyBaseUrl.replace(/\/+$/, "");
  return {
    ...baseEnv,
    ANTHROPIC_BASE_URL: `${normalized}/anthropic`,
    OPENAI_BASE_URL: `${normalized}/openai/v1`,
    GEMINI_API_BASE_URL: `${normalized}/gemini`,
    BURNFUSE_PROXY_URL: normalized,
  };
}

function formatDisplayReceiptPath(receiptPath: string, cwd: string): string {
  const rel = relative(cwd, receiptPath);
  if (rel !== "" && !rel.startsWith("..") && !rel.startsWith("/")) {
    return rel;
  }
  return receiptPath;
}

export function formatWrapSummary(
  stats: SessionStatsSnapshot,
  receiptPath: string | null,
  cwd: string,
): string {
  const reqLabel = stats.totalRequests === 1 ? "request" : "requests";
  const redactionLabel = stats.redactionCount === 1 ? "redaction" : "redactions";
  const blockLabel = stats.blockedTotal === 1 ? "block" : "blocks";

  const breakdown: string[] = [];
  if (stats.blockedBudget > 0) breakdown.push(`budget=${stats.blockedBudget}`);
  if (stats.blockedLoop > 0) breakdown.push(`loop=${stats.blockedLoop}`);
  if (stats.blockedSecret > 0) breakdown.push(`secret=${stats.blockedSecret}`);
  if (stats.blockedKill > 0) breakdown.push(`kill=${stats.blockedKill}`);
  const breakdownSuffix = breakdown.length > 0 ? ` (${breakdown.join(", ")})` : "";

  const lines = [
    `[burnfuse] Session summary: $${stats.sessionSpentUsd.toFixed(4)} spent · ${stats.totalRequests} ${reqLabel} · ${stats.redactionCount} ${redactionLabel} · ${stats.blockedTotal} ${blockLabel}${breakdownSuffix}`,
  ];

  if (receiptPath) {
    const displayPath = formatDisplayReceiptPath(receiptPath, cwd);
    lines.push(
      `[burnfuse] Receipt: ${displayPath} — verify offline with: burnfuse verify ${displayPath}`,
    );
  } else {
    lines.push("[burnfuse] Receipt: disabled");
  }

  return `${lines.join("\n")}\n`;
}

function signalToExitCode(signal: NodeJS.Signals | null): number {
  if (!signal) {
    return 1;
  }
  const signalNumber = osConstants.signals[signal];
  if (typeof signalNumber === "number" && Number.isInteger(signalNumber)) {
    return 128 + signalNumber;
  }
  return 1;
}

export async function executeWrap(options: WrapRunOptions): Promise<number> {
  const io = options.io ?? {};
  const stderr = io.stderr ?? ((chunk: string) => process.stderr.write(chunk));
  const cwd = io.cwd ?? process.cwd();
  const baseEnv = io.env ?? process.env;

  const overrides: CliConfigOverrides = { ...options.overrides };
  if (!options.explicitPort) {
    overrides.port = 0;
  }

  let config;
  try {
    config = loadConfig({ cwd, overrides });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr(`Configuration error: ${message}\n`);
    return 2;
  }

  const proxy = createBurnFuseProxy({
    config,
    cwd,
    onOtelError: (err) => {
      if (!config.quiet) {
        stderr(`[burnfuse] OTel export warning: ${err.message}\n`);
      }
    },
  });

  const bound = await proxy.start();
  const childEnv = buildWrappedEnv(baseEnv, bound.url);

  if (!config.quiet) {
    const capText =
      config.budgets.session_usd === null
        ? "unlimited"
        : `$${config.budgets.session_usd.toFixed(2)}`;
    stderr(`[burnfuse] Wrapping '${options.command}' via ${bound.url} (cap=${capText})\n`);
  }

  let exitCode = 1;
  try {
    exitCode = await new Promise<number>((resolveChild) => {
      const child = spawn(options.command, options.commandArgs, {
        shell: false,
        stdio: "inherit",
        env: childEnv,
        cwd,
      });

      let settled = false;
      const finish = (code: number): void => {
        if (settled) {
          return;
        }
        settled = true;
        process.off("SIGINT", onSigint);
        process.off("SIGTERM", onSigterm);
        resolveChild(code);
      };

      const forwardSignal = (signal: NodeJS.Signals): void => {
        try {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill(signal);
          }
        } catch {
          // Ignore races if the child already exited.
        }
      };

      const onSigint = (): void => forwardSignal("SIGINT");
      const onSigterm = (): void => forwardSignal("SIGTERM");

      process.on("SIGINT", onSigint);
      process.on("SIGTERM", onSigterm);

      child.once("error", (err: NodeJS.ErrnoException) => {
        stderr(`[burnfuse] Failed to spawn '${options.command}': ${err.message}\n`);
        if (err.code === "ENOENT") {
          finish(127);
        } else if (err.code === "EACCES") {
          finish(126);
        } else {
          finish(1);
        }
      });

      child.once("close", (code, signal) => {
        if (code !== null) {
          finish(code);
        } else {
          finish(signalToExitCode(signal));
        }
      });
    });
  } finally {
    await proxy.stop();
  }

  stderr(formatWrapSummary(proxy.getSessionStats(), config.receipt.path, cwd));
  return exitCode;
}
