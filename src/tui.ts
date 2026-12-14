import {
  BURNFUSE_VERSION,
  type BurnFuseProxy,
  type RequestTelemetryEvent,
  type SessionStatsSnapshot,
} from "./proxy.js";

export type TuiMode = "tui" | "log";

export interface TuiInputStream {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => void;
  resume?: () => void;
  pause?: () => void;
  on(event: "data", listener: (chunk: Buffer | string) => void): this;
  off(event: "data", listener: (chunk: Buffer | string) => void): this;
}

export interface TuiOutputStream {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  write(chunk: string): boolean | void;
}

export interface TuiState {
  version: string;
  boundUrl: string;
  sessionCapUsd: number | null;
  sessionSpentUsd: number;
  activeReservedUsd: number;
  stats: SessionStatsSnapshot;
  receiptPath: string | null;
  otelEnabled: boolean;
  lastNotice?: string;
}

export interface TuiControllerOptions {
  proxy: BurnFuseProxy;
  boundUrl: string;
  input?: TuiInputStream;
  output: TuiOutputStream;
  logOutput?: TuiOutputStream;
  noTui?: boolean;
  quiet?: boolean;
  env?: NodeJS.ProcessEnv;
  onQuit?: () => void;
}

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  bgRed: "\x1b[41m",
  bgGreen: "\x1b[42m",
  white: "\x1b[37m",
  clearHome: "\x1b[2J\x1b[H",
  hideCursor: "\x1b[?25l",
  showCursor: "\x1b[?25h",
} as const;

const ANSI_ESCAPE_REGEX = /\x1b\[[0-9;?]*[a-zA-Z]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_REGEX, "");
}

export function shouldEnableTui(options: {
  output: TuiOutputStream;
  noTui?: boolean;
  quiet?: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (options.noTui === true || options.quiet === true) {
    return false;
  }
  const env = options.env ?? process.env;
  if (env["TERM"]?.toLowerCase() === "dumb") {
    return false;
  }
  return options.output.isTTY === true;
}

export function formatPlainTelemetryLine(
  event: RequestTelemetryEvent,
  sessionSpentUsd: number,
): string {
  const model = event.model ?? "-";
  const provider = event.provider ?? "-";
  const cost = `$${event.actualCostUsd.toFixed(5)}`;
  const total = `$${sessionSpentUsd.toFixed(5)}`;
  const tokens = event.usage
    ? `in=${event.usage.inputTokens} out=${event.usage.outputTokens} cr=${event.usage.cacheReadTokens} cw=${event.usage.cacheWriteTokens}`
    : "usage=est";
  const redactedNote =
    event.redactedKinds && event.redactedKinds.length > 0
      ? ` redacted=[${event.redactedKinds.join(",")}]`
      : "";
  return `[burnfuse] ${event.action.toUpperCase()} ${event.statusCode} ${provider} ${model} ${tokens}${redactedNote} cost=${cost} session=${total} (${event.durationMs}ms)`;
}

function formatUsdShort(amount: number): string {
  return `$${Math.max(0, amount).toFixed(2)}`;
}

function formatUsdDetailed(amount: number): string {
  const safe = Math.max(0, amount);
  return safe >= 0.01 || safe === 0 ? `$${safe.toFixed(4)}` : `$${safe.toFixed(5)}`;
}

function renderBudgetBar(
  spentUsd: number,
  capUsd: number | null,
  killed: boolean,
  barWidth = 24,
): string {
  if (capUsd === null) {
    return `${ANSI.cyan}${"─".repeat(barWidth)}${ANSI.reset} ${ANSI.bold}${formatUsdShort(spentUsd)} / unlimited${ANSI.reset}`;
  }

  const ratio = capUsd <= 0 ? (spentUsd > 0 ? 1 : 0) : Math.min(1, Math.max(0, spentUsd / capUsd));
  const filled = Math.round(ratio * barWidth);
  const empty = Math.max(0, barWidth - filled);
  const pct = (ratio * 100).toFixed(1);

  const barColor =
    killed || ratio >= 0.9 ? ANSI.red : ratio >= 0.7 ? ANSI.yellow : ANSI.green;

  return (
    `[${barColor}${"█".repeat(filled)}${ANSI.dim}${"░".repeat(empty)}${ANSI.reset}] ` +
    `${ANSI.bold}${formatUsdShort(spentUsd)} / ${formatUsdShort(capUsd)}${ANSI.reset} ` +
    `${ANSI.dim}(${pct}%)${ANSI.reset}`
  );
}

function formatModelBreakdownLines(stats: SessionStatsSnapshot): string[] {
  const entries = Object.entries(stats.costByModel).sort((a, b) => {
    if (b[1].costUsd !== a[1].costUsd) {
      return b[1].costUsd - a[1].costUsd;
    }
    return a[0].localeCompare(b[0]);
  });

  if (entries.length === 0) {
    return [`  ${ANSI.dim}(no requests yet)${ANSI.reset}`];
  }

  const maxVisible = 5;
  const visible = entries.slice(0, maxVisible);
  const lines = visible.map(([model, mStats]) => {
    const label = model.length > 28 ? `${model.slice(0, 25)}...` : model.padEnd(28, " ");
    const reqLabel = mStats.requests === 1 ? "req" : "reqs";
    return `  ${ANSI.cyan}${label}${ANSI.reset} ${formatUsdDetailed(mStats.costUsd).padStart(9, " ")}  ${ANSI.dim}(${mStats.requests} ${reqLabel})${ANSI.reset}`;
  });

  if (entries.length > maxVisible) {
    lines.push(`  ${ANSI.dim}+ ${entries.length - maxVisible} more model(s)${ANSI.reset}`);
  }

  return lines;
}

/**
 * Pure renderer for the compact zero-dependency ANSI terminal dashboard.
 */
export function renderTuiFrame(state: TuiState, columns = 76): string {
  const width = Math.max(56, Math.min(columns, 96));
  const rule = `${ANSI.dim}${"─".repeat(width)}${ANSI.reset}`;
  const killed = state.stats.killSwitch.engaged;

  const statusBadge = killed
    ? `${ANSI.bold}${ANSI.bgRed}${ANSI.white} KILLED ${ANSI.reset}`
    : `${ANSI.bold}${ANSI.bgGreen}${ANSI.white} ARMED ${ANSI.reset}`;

  const reserveNote =
    state.activeReservedUsd > 0
      ? ` ${ANSI.dim}(+${formatUsdShort(state.activeReservedUsd)} reserved)${ANSI.reset}`
      : "";

  const otherBlocks: string[] = [];
  if (state.stats.blockedBudget > 0) otherBlocks.push(`budget=${state.stats.blockedBudget}`);
  if (state.stats.blockedSecret > 0) otherBlocks.push(`secret=${state.stats.blockedSecret}`);
  if (state.stats.blockedKill > 0) otherBlocks.push(`kill=${state.stats.blockedKill}`);
  const extraBlocksText =
    otherBlocks.length > 0 ? `  ${ANSI.dim}(${otherBlocks.join(", ")})${ANSI.reset}` : "";

  const lines: string[] = [
    `${ANSI.bold}BurnFuse v${state.version}${ANSI.reset}  ${ANSI.dim}${state.boundUrl}${ANSI.reset}  ${statusBadge}`,
    rule,
    `Budget:   ${renderBudgetBar(state.sessionSpentUsd, state.sessionCapUsd, killed)}${reserveNote}`,
    `Traffic:  ${ANSI.bold}${state.stats.totalRequests}${ANSI.reset} requests  ·  ` +
      `${state.stats.blockedLoop > 0 ? ANSI.red : ANSI.dim}Loop blocks: ${state.stats.blockedLoop}${ANSI.reset}  ·  ` +
      `${state.stats.redactionCount > 0 ? ANSI.yellow : ANSI.dim}Secrets/PII redacted: ${state.stats.redactionCount}${ANSI.reset}` +
      extraBlocksText,
    `Models:`,
    ...formatModelBreakdownLines(state.stats),
  ];

  if (killed) {
    lines.push(
      rule,
      `${ANSI.bold}${ANSI.red}KILL SWITCH ENGAGED${ANSI.reset} — all proxy requests returning HTTP 429 (press [r] to rearm)`,
    );
  } else if (state.lastNotice) {
    lines.push(rule, `${ANSI.yellow}${state.lastNotice}${ANSI.reset}`);
  } else if (state.stats.lastEvent) {
    const ev = state.stats.lastEvent;
    const evColor = ev.action.startsWith("blocked_")
      ? ANSI.red
      : ev.action === "redacted"
        ? ANSI.yellow
        : ANSI.green;
    lines.push(
      rule,
      `${ANSI.dim}Last:${ANSI.reset} ${evColor}${ev.action.toUpperCase()}${ANSI.reset} ${ev.statusCode} ${ev.provider ?? "-"} ${ev.model ?? "-"} ${formatUsdDetailed(ev.actualCostUsd)}`,
    );
  }

  const receiptInfo = state.receiptPath ? state.receiptPath : "disabled";
  const otelInfo = state.otelEnabled ? "otel=on" : "otel=off";

  lines.push(
    rule,
    `${ANSI.dim}Receipt: ${receiptInfo}  ·  ${otelInfo}${ANSI.reset}`,
    `${ANSI.bold}[k]${ANSI.reset} kill · ${ANSI.bold}[r]${ANSI.reset} rearm · ${ANSI.bold}[q]${ANSI.reset} quit`,
    "",
  );

  return lines.join("\n");
}

/**
 * Manages either the compact interactive ANSI TUI (when stdout is a TTY and
 * `--no-tui` is not set) or clean single-line structured logs (zero ANSI codes
 * in non-TTY / CI / piped environments).
 */
export class BurnFuseTuiController {
  readonly mode: TuiMode;
  private readonly proxy: BurnFuseProxy;
  private readonly boundUrl: string;
  private readonly input?: TuiInputStream;
  private readonly output: TuiOutputStream;
  private readonly logOutput: TuiOutputStream;
  private readonly quiet: boolean;
  private readonly onQuit?: () => void;
  private started = false;
  private stopped = false;
  private quitRequested = false;
  private rawModeEnabled = false;
  private unsubscribeKill?: () => void;
  private lastNotice?: string;
  private readonly boundOnData: (chunk: Buffer | string) => void;

  constructor(options: TuiControllerOptions) {
    this.proxy = options.proxy;
    this.boundUrl = options.boundUrl;
    this.input = options.input;
    this.output = options.output;
    this.logOutput = options.logOutput ?? options.output;
    this.quiet = options.quiet === true;
    this.onQuit = options.onQuit;
    this.mode = shouldEnableTui({
      output: options.output,
      noTui: options.noTui,
      quiet: options.quiet,
      env: options.env,
    })
      ? "tui"
      : "log";
    this.boundOnData = (chunk: Buffer | string) => {
      this.handleKey(chunk);
    };
  }

  start(): void {
    if (this.started || this.stopped) {
      return;
    }
    this.started = true;

    this.unsubscribeKill = this.proxy.onKillStateChange(() => {
      if (this.mode === "tui") {
        this.render();
      }
    });

    if (this.mode === "tui") {
      this.output.write(ANSI.hideCursor);
      this.render();

      if (this.input) {
        if (this.input.isTTY && typeof this.input.setRawMode === "function") {
          try {
            this.input.setRawMode(true);
            this.rawModeEnabled = true;
          } catch {
            this.rawModeEnabled = false;
          }
        }
        this.input.resume?.();
        this.input.on("data", this.boundOnData);
      }
    }
  }

  getState(): TuiState {
    const budgetSnap = this.proxy.budget.getSnapshot();
    const stats = this.proxy.getSessionStats();
    return {
      version: BURNFUSE_VERSION,
      boundUrl: this.boundUrl,
      sessionCapUsd: budgetSnap.limits.sessionUsd,
      sessionSpentUsd: budgetSnap.sessionSpentUsd,
      activeReservedUsd: budgetSnap.activeReservedUsd,
      stats,
      receiptPath: this.proxy.config.receipt.path,
      otelEnabled: this.proxy.otel !== null,
      lastNotice: this.lastNotice,
    };
  }

  render(): string {
    const frame = renderTuiFrame(this.getState(), this.output.columns ?? 76);
    if (this.mode === "tui" && !this.stopped) {
      this.output.write(`${ANSI.clearHome}${frame}`);
    }
    return frame;
  }

  setNotice(notice: string): void {
    this.lastNotice = notice;
    if (this.mode === "tui") {
      if (this.started && !this.stopped) {
        this.render();
      }
    } else if (!this.quiet) {
      this.logOutput.write(`[burnfuse] ${notice}\n`);
    }
  }

  engageKillSwitch(): void {
    const wasKilled = this.proxy.isKilled();
    this.proxy.engageKillSwitch();
    if (this.mode === "tui") {
      if (wasKilled && this.started && !this.stopped) {
        this.render();
      }
    } else if (!this.quiet) {
      this.logOutput.write(
        "[burnfuse] KILL SWITCH ENGAGED — returning HTTP 429 to all subsequent requests.\n",
      );
    }
  }

  rearm(): void {
    const wasKilled = this.proxy.isKilled();
    this.lastNotice = undefined;
    this.proxy.rearm();
    if (this.mode === "tui") {
      if (!wasKilled && this.started && !this.stopped) {
        this.render();
      }
    } else if (!this.quiet) {
      this.logOutput.write("[burnfuse] PROXY REARMED — resuming normal request forwarding.\n");
    }
  }

  onRequestEvent(event: RequestTelemetryEvent): void {
    if (this.mode === "tui") {
      if (event.action === "redacted" && event.redactedKinds && event.redactedKinds.length > 0) {
        this.lastNotice = `REDACTED ${event.redactedKinds.length} kind(s) (${event.redactedKinds.join(", ")}) before egress`;
      } else if (event.action === "blocked_loop") {
        this.lastNotice = `TRIPPED: Loop breaker blocked ${event.model ?? "request"}`;
      } else if (event.action === "blocked_budget") {
        this.lastNotice = `TRIPPED: Budget cap blocked ${event.model ?? "request"}`;
      } else if (event.action === "blocked_secret") {
        this.lastNotice = `TRIPPED: Egress policy blocked ${event.model ?? "request"}`;
      } else if (event.action === "allowed" && !this.proxy.isKilled()) {
        this.lastNotice = undefined;
      }
      if (this.started && !this.stopped) {
        this.render();
      }
      return;
    }

    if (this.quiet) {
      return;
    }
    const snapshot = this.proxy.budget.getSnapshot();
    this.logOutput.write(`${formatPlainTelemetryLine(event, snapshot.sessionSpentUsd)}\n`);
  }

  handleKey(chunk: Buffer | string): void {
    if (this.stopped) {
      return;
    }
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    // Ignore ANSI escape sequences (e.g. arrow keys).
    if (text.startsWith("\x1b")) {
      return;
    }

    for (const ch of text) {
      if (ch === "\x03" || ch === "q" || ch === "Q") {
        this.requestQuit();
        return;
      }
      if (ch === "k" || ch === "K") {
        this.engageKillSwitch();
      } else if (ch === "r" || ch === "R") {
        this.rearm();
      }
    }
  }

  stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;

    this.unsubscribeKill?.();
    this.unsubscribeKill = undefined;

    if (this.input && this.started && this.mode === "tui") {
      this.input.off("data", this.boundOnData);
      if (this.rawModeEnabled && typeof this.input.setRawMode === "function") {
        try {
          this.input.setRawMode(false);
        } catch {
          // Ignore terminal restore errors on closed streams.
        }
        this.rawModeEnabled = false;
      }
      this.input.pause?.();
    }

    if (this.mode === "tui" && this.started) {
      this.output.write(`${ANSI.showCursor}\n`);
    }
  }

  private requestQuit(): void {
    if (this.quitRequested) {
      return;
    }
    this.quitRequested = true;
    this.onQuit?.();
  }
}
