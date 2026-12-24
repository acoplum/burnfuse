import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { BudgetManager } from "./budget.js";
import { isLoopbackHost, type BurnFuseConfig } from "./config.js";
import {
  buildProviderBudgetError,
  buildProviderEgressError,
  buildProviderKillSwitchError,
  buildProviderLoopError,
  formatKillSwitchMessage,
  type BudgetViolation,
  type EgressViolation,
  type LoopViolation,
} from "./errors.js";
import { computeRequestSignature, LoopBreaker } from "./loop-breaker.js";
import { OtelExporter } from "./otel.js";
import { PricingCatalog } from "./pricing.js";
import {
  createUsageExtractor,
  estimateTokensFromBytes,
  parseProviderRequest,
  type ProviderId,
  type TokenUsage,
  type WireFormat,
} from "./providers/index.js";
import { ReceiptLedger, type ReceiptAction } from "./receipt.js";
import { resolveRoute } from "./routing.js";
import {
  EgressScrubber,
  restorePlaceholdersInJson,
  StreamingPlaceholderRestorer,
} from "./scrubber.js";

export const BURNFUSE_VERSION = "0.2.0";

const MAX_REQUEST_BODY_BYTES = 50 * 1024 * 1024; // 50 MiB

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "accept-encoding",
]);

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "content-encoding",
  "content-length",
]);

export type RequestAction =
  | "allowed"
  | "redacted"
  | "warned_budget"
  | "blocked_budget"
  | "blocked_loop"
  | "blocked_secret"
  | "blocked_kill"
  | "upstream_error"
  | "route_error";

export interface ModelSpendStats {
  costUsd: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
}

export interface KillSwitchSnapshot {
  engaged: boolean;
  blockedRequests: number;
}

export interface SessionStatsSnapshot {
  totalRequests: number;
  allowedRequests: number;
  redactedRequests: number;
  redactionCount: number;
  blockedTotal: number;
  blockedBudget: number;
  blockedLoop: number;
  blockedSecret: number;
  blockedKill: number;
  upstreamErrors: number;
  sessionSpentUsd: number;
  costByModel: Record<string, ModelSpendStats>;
  killSwitch: KillSwitchSnapshot;
  lastEvent: RequestTelemetryEvent | null;
}

export interface RequestTelemetryEvent {
  timestamp: string;
  method: string;
  path: string;
  provider?: ProviderId;
  wireFormat?: WireFormat;
  model: string | null;
  statusCode: number;
  action: RequestAction;
  stream: boolean;
  estimatedCostUsd: number;
  actualCostUsd: number;
  usage: TokenUsage | null;
  violation?: BudgetViolation;
  loopViolation?: LoopViolation;
  egressViolation?: EgressViolation;
  redactedKinds?: string[];
  loopSignature?: string;
  durationMs: number;
}

export interface BurnFuseProxyOptions {
  config: BurnFuseConfig;
  sessionId?: string;
  cwd?: string;
  pricing?: PricingCatalog;
  budget?: BudgetManager;
  loopBreaker?: LoopBreaker;
  scrubber?: EgressScrubber;
  receipt?: ReceiptLedger | null;
  otel?: OtelExporter | null;
  onOtelError?: (error: Error) => void;
  onRequest?: (event: RequestTelemetryEvent) => void;
}

export interface BoundAddress {
  host: string;
  port: number;
  url: string;
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_REQUEST_BODY_BYTES) {
      throw new Error(`Request body exceeds ${MAX_REQUEST_BODY_BYTES} byte limit.`);
    }
    chunks.push(buf);
  }

  return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, totalBytes);
}

function writeJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload, "utf8")),
    ...extraHeaders,
  });
  res.end(payload);
}

function buildForwardRequestHeaders(
  incoming: IncomingMessage["headers"],
): Record<string, string> {
  const headers: Record<string, string> = {};

  for (const [key, value] of Object.entries(incoming)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_REQUEST_HEADERS.has(lower) || value === undefined) {
      continue;
    }
    headers[lower] = Array.isArray(value) ? value.join(", ") : value;
  }

  // Request uncompressed upstream streams so SSE chunks pass through with minimal latency.
  headers["accept-encoding"] = "identity";
  return headers;
}

interface ExtraResponseHeadersContext {
  budgetWarning?: BudgetViolation;
  loopWarning?: LoopViolation;
  redactedKinds?: string[];
  egressWarnedKinds?: string[];
}

function buildForwardResponseHeaders(
  upstreamHeaders: Headers,
  isSse: boolean,
  extra: ExtraResponseHeadersContext = {},
): Record<string, string> {
  const headers: Record<string, string> = {};

  upstreamHeaders.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_RESPONSE_HEADERS.has(lower)) {
      return;
    }
    headers[lower] = value;
  });

  if (isSse) {
    headers["cache-control"] = headers["cache-control"] ?? "no-cache";
    headers["x-accel-buffering"] = "no";
  }

  if (extra.budgetWarning) {
    headers["x-burnfuse-warning"] = extra.budgetWarning.kind;
  }
  if (extra.loopWarning) {
    headers["x-burnfuse-loop-warning"] = "loop_detected";
  }
  if (extra.redactedKinds && extra.redactedKinds.length > 0) {
    headers["x-burnfuse-redacted-kinds"] = extra.redactedKinds.join(",");
  }
  if (extra.egressWarnedKinds && extra.egressWarnedKinds.length > 0) {
    headers["x-burnfuse-egress-warning"] = extra.egressWarnedKinds.join(",");
  }

  return headers;
}

function formatHostForUrl(host: string): string {
  if (host.includes(":") && !host.startsWith("[")) {
    return `[${host}]`;
  }
  return host;
}

function extractSessionHeader(req: IncomingMessage, fallbackSessionId: string): string {
  const raw = req.headers["x-burnfuse-session"];
  if (typeof raw === "string" && raw.trim() !== "") {
    return raw.trim();
  }
  return fallbackSessionId;
}

export class BurnFuseProxy {
  readonly config: BurnFuseConfig;
  readonly sessionId: string;
  readonly pricing: PricingCatalog;
  readonly budget: BudgetManager;
  readonly loopBreaker: LoopBreaker;
  readonly scrubber: EgressScrubber;
  readonly receipt: ReceiptLedger | null;
  readonly otel: OtelExporter | null;
  private readonly onRequest?: (event: RequestTelemetryEvent) => void;
  private readonly killStateListeners = new Set<(killed: boolean) => void>();
  private readonly costByModel = new Map<string, ModelSpendStats>();
  private server: Server | null = null;
  private boundAddress: BoundAddress | null = null;
  private killed = false;
  private totalRequests = 0;
  private allowedRequests = 0;
  private redactedRequests = 0;
  private redactionCount = 0;
  private blockedBudget = 0;
  private blockedLoop = 0;
  private blockedSecret = 0;
  private blockedKill = 0;
  private upstreamErrors = 0;
  private lastEvent: RequestTelemetryEvent | null = null;

  constructor(options: BurnFuseProxyOptions) {
    if (!isLoopbackHost(options.config.host) && !options.config.allow_non_loopback) {
      throw new Error(
        `Refusing to bind to non-loopback address '${options.config.host}'. ` +
          `Pass --allow-non-loopback or set allow_non_loopback: true to override.`,
      );
    }

    this.config = options.config;
    this.sessionId = options.sessionId ?? randomUUID();
    this.pricing =
      options.pricing ??
      (options.config.pricing_file
        ? PricingCatalog.loadFromFile(options.config.pricing_file)
        : PricingCatalog.loadDefault());
    this.budget = options.budget ?? new BudgetManager(options.config.budgets);
    this.loopBreaker = options.loopBreaker ?? new LoopBreaker(options.config.loop_breaker);
    this.scrubber =
      options.scrubber ?? new EgressScrubber(options.config.egress, { baseDir: options.cwd });
    this.receipt =
      options.receipt !== undefined
        ? options.receipt
        : ReceiptLedger.fromConfig(options.config.receipt);
    this.otel =
      options.otel !== undefined
        ? options.otel
        : OtelExporter.fromConfig(options.config.receipt, {
            serviceVersion: BURNFUSE_VERSION,
            onError: options.onOtelError,
          });
    this.onRequest = options.onRequest;
  }

  isKilled(): boolean {
    return this.killed;
  }

  engageKillSwitch(): void {
    if (this.killed) {
      return;
    }
    this.killed = true;
    for (const listener of this.killStateListeners) {
      listener(true);
    }
  }

  rearm(): void {
    if (!this.killed) {
      return;
    }
    this.killed = false;
    for (const listener of this.killStateListeners) {
      listener(false);
    }
  }

  onKillStateChange(listener: (killed: boolean) => void): () => void {
    this.killStateListeners.add(listener);
    return () => {
      this.killStateListeners.delete(listener);
    };
  }

  getSessionStats(): SessionStatsSnapshot {
    const costByModel: Record<string, ModelSpendStats> = {};
    for (const [model, stats] of this.costByModel.entries()) {
      costByModel[model] = { ...stats };
    }
    return {
      totalRequests: this.totalRequests,
      allowedRequests: this.allowedRequests,
      redactedRequests: this.redactedRequests,
      redactionCount: this.redactionCount,
      blockedTotal:
        this.blockedBudget + this.blockedLoop + this.blockedSecret + this.blockedKill,
      blockedBudget: this.blockedBudget,
      blockedLoop: this.blockedLoop,
      blockedSecret: this.blockedSecret,
      blockedKill: this.blockedKill,
      upstreamErrors: this.upstreamErrors,
      sessionSpentUsd: this.budget.getSnapshot().sessionSpentUsd,
      costByModel,
      killSwitch: {
        engaged: this.killed,
        blockedRequests: this.blockedKill,
      },
      lastEvent: this.lastEvent,
    };
  }

  getAddress(): BoundAddress | null {
    return this.boundAddress;
  }

  async start(): Promise<BoundAddress> {
    if (this.server && this.boundAddress) {
      return this.boundAddress;
    }

    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    this.server = server;

    await new Promise<void>((resolveStart, rejectStart) => {
      const onError = (err: Error): void => {
        server.off("listening", onListening);
        rejectStart(err);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolveStart();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.config.port, this.config.host);
    });

    const address = server.address() as AddressInfo;
    const host = this.config.host;
    const port = address.port;
    this.boundAddress = {
      host,
      port,
      url: `http://${formatHostForUrl(host)}:${port}`,
    };

    return this.boundAddress;
  }

  async stop(): Promise<void> {
    if (this.server) {
      const server = this.server;
      this.server = null;
      this.boundAddress = null;

      await new Promise<void>((resolveStop, rejectStop) => {
        server.close((err) => {
          if (err) {
            rejectStop(err);
          } else {
            resolveStop();
          }
        });
        server.closeIdleConnections?.();
      });
    }

    if (this.receipt) {
      await this.receipt.flush();
    }
    if (this.otel) {
      await this.otel.flush();
    }
    this.scrubber.close();
  }

  private emitTelemetry(
    event: RequestTelemetryEvent,
    otelContext?: { sessionId: string; startTimeMs: number; endTimeMs: number },
  ): void {
    this.recordStats(event);
    if (this.otel && otelContext && event.action !== "route_error") {
      this.otel.emitSpan({
        sessionId: otelContext.sessionId,
        provider: event.provider,
        wireFormat: event.wireFormat,
        model: event.model,
        statusCode: event.statusCode,
        action: event.action,
        costUsd: event.actualCostUsd,
        usage: event.usage,
        redactedKinds: event.redactedKinds ?? [],
        startTimeMs: otelContext.startTimeMs,
        endTimeMs: otelContext.endTimeMs,
      });
    }
    this.onRequest?.(event);
  }

  private recordStats(event: RequestTelemetryEvent): void {
    if (event.action === "route_error") {
      return;
    }

    this.totalRequests += 1;
    this.lastEvent = event;

    switch (event.action) {
      case "allowed":
      case "warned_budget":
        this.allowedRequests += 1;
        break;
      case "redacted":
        this.redactedRequests += 1;
        this.redactionCount +=
          event.redactedKinds && event.redactedKinds.length > 0 ? event.redactedKinds.length : 1;
        break;
      case "blocked_budget":
        this.blockedBudget += 1;
        break;
      case "blocked_loop":
        this.blockedLoop += 1;
        break;
      case "blocked_secret":
        this.blockedSecret += 1;
        break;
      case "blocked_kill":
        this.blockedKill += 1;
        break;
      case "upstream_error":
        this.upstreamErrors += 1;
        break;
    }

    if (
      event.actualCostUsd > 0 ||
      event.action === "allowed" ||
      event.action === "redacted" ||
      event.action === "warned_budget"
    ) {
      const modelKey = event.model && event.model.trim() !== "" ? event.model : "unknown";
      const existing = this.costByModel.get(modelKey) ?? {
        costUsd: 0,
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
      };
      existing.costUsd += Math.max(0, event.actualCostUsd);
      existing.requests += 1;
      existing.inputTokens += event.usage?.inputTokens ?? 0;
      existing.outputTokens += event.usage?.outputTokens ?? 0;
      this.costByModel.set(modelKey, existing);
    }
  }

  private async appendReceiptSafe(params: {
    sessionId: string;
    provider: ProviderId | "unknown";
    model: string | null;
    usage: TokenUsage | null;
    costUsd: number;
    action: ReceiptAction;
    redactedKinds: string[];
    loopSignature?: string;
    warnings?: string[];
  }): Promise<void> {
    if (!this.receipt) {
      return;
    }
    try {
      await this.receipt.append({
        session_id: params.sessionId,
        provider: params.provider,
        model: params.model,
        input_tokens: params.usage?.inputTokens ?? 0,
        output_tokens: params.usage?.outputTokens ?? 0,
        cache_read_tokens: params.usage?.cacheReadTokens ?? 0,
        cache_write_tokens: params.usage?.cacheWriteTokens ?? 0,
        cost_usd: params.costUsd,
        action: params.action,
        redacted_kinds: params.redactedKinds,
        loop_signature: params.loopSignature,
        warnings: params.warnings,
      });
    } catch {
      // Do not fail a proxied request if local receipt persistence encounters an I/O issue.
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const startedAt = Date.now();
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";

    // Built-in local diagnostics endpoints.
    if (method === "GET" && rawUrl === "/_burnfuse/health") {
      writeJson(res, 200, { status: "ok", version: BURNFUSE_VERSION });
      return;
    }

    if (method === "GET" && rawUrl === "/_burnfuse/status") {
      writeJson(res, 200, {
        status: "ok",
        version: BURNFUSE_VERSION,
        session_id: this.sessionId,
        budget: this.budget.getSnapshot(),
        loop_breaker: this.loopBreaker.getSnapshot(),
        egress: this.scrubber.getSnapshot(),
        receipt: this.receipt
          ? this.receipt.getSnapshot()
          : { enabled: false, path: null, hashChain: this.config.receipt.hash_chain, seq: 0 },
        kill_switch: {
          engaged: this.killed,
          blockedRequests: this.blockedKill,
        },
        otel: this.otel
          ? this.otel.getSnapshot()
          : { enabled: false, endpoint: null, exportedCount: 0, failedCount: 0 },
      });
      return;
    }

    const routeResult = resolveRoute(rawUrl, this.config.upstream);
    if (!routeResult.ok) {
      writeJson(res, routeResult.error.statusCode, {
        error: {
          message: routeResult.error.message,
          type: "burnfuse_route_error",
        },
      });
      this.emitTelemetry({
        timestamp: new Date().toISOString(),
        method,
        path: rawUrl,
        model: null,
        statusCode: routeResult.error.statusCode,
        action: "route_error",
        stream: false,
        estimatedCostUsd: 0,
        actualCostUsd: 0,
        usage: null,
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    const { route } = routeResult;
    const reqSessionId = extractSessionHeader(req, this.sessionId);

    let rawBody: Buffer;
    try {
      rawBody = method === "GET" || method === "HEAD" ? Buffer.alloc(0) : await readRequestBody(req);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to read request body.";
      writeJson(res, 413, { error: { message: `[BurnFuse] ${message}` } });
      return;
    }

    const parsedRequest = parseProviderRequest(
      route.wireFormat,
      method,
      route.upstreamPath,
      rawBody,
      this.config.default_output_tokens_reserve,
    );

    // 0. Manual Kill Switch (immediate pre-egress HTTP 429 without touching upstream or budget).
    if (this.killed) {
      const errorResponse = buildProviderKillSwitchError(
        route.wireFormat,
        formatKillSwitchMessage(),
      );
      await this.appendReceiptSafe({
        sessionId: reqSessionId,
        provider: route.provider,
        model: parsedRequest.model,
        usage: null,
        costUsd: 0,
        action: "blocked_kill",
        redactedKinds: [],
      });
      writeJson(res, errorResponse.statusCode, errorResponse.body, errorResponse.headers);
      const finishedAt = Date.now();
      this.emitTelemetry(
        {
          timestamp: new Date(finishedAt).toISOString(),
          method,
          path: rawUrl,
          provider: route.provider,
          wireFormat: route.wireFormat,
          model: parsedRequest.model,
          statusCode: errorResponse.statusCode,
          action: "blocked_kill",
          stream: parsedRequest.stream,
          estimatedCostUsd: 0,
          actualCostUsd: 0,
          usage: null,
          durationMs: finishedAt - startedAt,
        },
        { sessionId: reqSessionId, startTimeMs: startedAt, endTimeMs: finishedAt },
      );
      return;
    }

    // 1. Egress Scrubber (.env literals + secret patterns + validated PII) BEFORE egress.
    const scrubResult = this.scrubber.scrubPayload(parsedRequest.body);
    if (scrubResult.blocked && scrubResult.violation) {
      const errorResponse = buildProviderEgressError(route.wireFormat, scrubResult.violation);
      await this.appendReceiptSafe({
        sessionId: reqSessionId,
        provider: route.provider,
        model: parsedRequest.model,
        usage: null,
        costUsd: 0,
        action: "blocked_secret",
        redactedKinds: scrubResult.detectedKinds,
      });
      writeJson(res, errorResponse.statusCode, errorResponse.body, errorResponse.headers);
      const finishedAt = Date.now();
      this.emitTelemetry(
        {
          timestamp: new Date(finishedAt).toISOString(),
          method,
          path: rawUrl,
          provider: route.provider,
          wireFormat: route.wireFormat,
          model: parsedRequest.model,
          statusCode: errorResponse.statusCode,
          action: "blocked_secret",
          stream: parsedRequest.stream,
          estimatedCostUsd: 0,
          actualCostUsd: 0,
          usage: null,
          egressViolation: scrubResult.violation,
          redactedKinds: scrubResult.detectedKinds,
          durationMs: finishedAt - startedAt,
        },
        { sessionId: reqSessionId, startTimeMs: startedAt, endTimeMs: finishedAt },
      );
      return;
    }

    const outboundBody = scrubResult.body;
    const estimatedInputTokens = parsedRequest.isBillable
      ? estimateTokensFromBytes(outboundBody.byteLength)
      : 0;
    const estimatedTokens = parsedRequest.isBillable
      ? estimatedInputTokens + parsedRequest.estimatedOutputTokens
      : 0;
    const estimatedCostUsd = parsedRequest.isBillable
      ? this.pricing.estimateRequestCost(
          parsedRequest.model,
          estimatedInputTokens,
          parsedRequest.estimatedOutputTokens,
        ).costUsd
      : 0;

    // 2. Deterministic Loop Breaker (pre-egress, non-mutating check before budget reserve).
    let loopSignature: string | undefined;
    let loopWarning: LoopViolation | undefined;

    if (this.loopBreaker.isEnabled() && parsedRequest.isBillable) {
      loopSignature = computeRequestSignature({
        wireFormat: route.wireFormat,
        model: parsedRequest.model,
        body: outboundBody,
      });

      const loopCheck = this.loopBreaker.check(reqSessionId, loopSignature);
      if (!loopCheck.allowed && loopCheck.violation) {
        const errorResponse = buildProviderLoopError(route.wireFormat, loopCheck.violation);
        await this.appendReceiptSafe({
          sessionId: reqSessionId,
          provider: route.provider,
          model: parsedRequest.model,
          usage: null,
          costUsd: 0,
          action: "blocked_loop",
          redactedKinds: scrubResult.detectedKinds,
          loopSignature,
        });
        writeJson(res, errorResponse.statusCode, errorResponse.body, errorResponse.headers);
        const finishedAt = Date.now();
        this.emitTelemetry(
          {
            timestamp: new Date(finishedAt).toISOString(),
            method,
            path: rawUrl,
            provider: route.provider,
            wireFormat: route.wireFormat,
            model: parsedRequest.model,
            statusCode: errorResponse.statusCode,
            action: "blocked_loop",
            stream: parsedRequest.stream,
            estimatedCostUsd,
            actualCostUsd: 0,
            usage: null,
            loopViolation: loopCheck.violation,
            redactedKinds: scrubResult.detectedKinds,
            loopSignature,
            durationMs: finishedAt - startedAt,
          },
          { sessionId: reqSessionId, startTimeMs: startedAt, endTimeMs: finishedAt },
        );
        return;
      }

      loopWarning = loopCheck.warning;
    }

    // 3. Atomic synchronous pessimistic budget reservation BEFORE any network egress.
    const reserveResult = this.budget.reserve({
      estimatedCostUsd,
      estimatedTokens,
    });

    if (!reserveResult.allowed) {
      const errorResponse = buildProviderBudgetError(route.wireFormat, reserveResult.violation);
      await this.appendReceiptSafe({
        sessionId: reqSessionId,
        provider: route.provider,
        model: parsedRequest.model,
        usage: null,
        costUsd: 0,
        action: "blocked_budget",
        redactedKinds: scrubResult.detectedKinds,
        loopSignature,
      });
      writeJson(res, errorResponse.statusCode, errorResponse.body, errorResponse.headers);
      const finishedAt = Date.now();
      this.emitTelemetry(
        {
          timestamp: new Date(finishedAt).toISOString(),
          method,
          path: rawUrl,
          provider: route.provider,
          wireFormat: route.wireFormat,
          model: parsedRequest.model,
          statusCode: errorResponse.statusCode,
          action: "blocked_budget",
          stream: parsedRequest.stream,
          estimatedCostUsd,
          actualCostUsd: 0,
          usage: null,
          violation: reserveResult.violation,
          redactedKinds: scrubResult.detectedKinds,
          loopSignature,
          durationMs: finishedAt - startedAt,
        },
        { sessionId: reqSessionId, startTimeMs: startedAt, endTimeMs: finishedAt },
      );
      return;
    }

    // Both Loop Breaker and Budget passed — commit signature synchronously before async egress.
    if (loopSignature && parsedRequest.isBillable) {
      this.loopBreaker.record(reqSessionId, loopSignature);
    }

    const { reservationId, warning } = reserveResult;
    const warnings: string[] = [];
    if (warning) warnings.push(`budget_warn:${warning.kind}`);
    if (loopWarning) warnings.push("loop_warn");
    if (scrubResult.warnedKinds.length > 0) warnings.push("egress_warn");

    let settled = false;
    let upstreamStatus: number | null = null;
    let responseByteCount = 0;
    let finalUsage: TokenUsage | null = null;
    let effectiveModel: string | null = parsedRequest.model;
    let actualCostUsd = 0;

    const abortController = new AbortController();
    const onDownstreamClose = (): void => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.once("close", onDownstreamClose);

    try {
      const forwardHeaders = buildForwardRequestHeaders(req.headers);
      const fetchInit: RequestInit = {
        method,
        headers: forwardHeaders,
        signal: abortController.signal,
        redirect: "manual",
      };

      if (method !== "GET" && method !== "HEAD" && outboundBody.byteLength > 0) {
        fetchInit.body = new Uint8Array(outboundBody);
      }

      const upstreamRes = await fetch(route.upstreamUrl, fetchInit);
      upstreamStatus = upstreamRes.status;

      const contentType = (upstreamRes.headers.get("content-type") ?? "").toLowerCase();
      const isSse = contentType.includes("text/event-stream");
      const isBinaryEventStream = contentType.includes("application/vnd.amazon.eventstream");
      const isStreaming = isSse || isBinaryEventStream;
      const shouldRestore =
        !isBinaryEventStream &&
        this.scrubber.isReversibleEnabled() &&
        this.scrubber.vault.hasEntries();

      const responseHeaders = buildForwardResponseHeaders(upstreamRes.headers, isStreaming, {
        budgetWarning: warning,
        loopWarning,
        redactedKinds: scrubResult.redactedKinds,
        egressWarnedKinds: scrubResult.warnedKinds,
      });

      const extractor = createUsageExtractor(route.wireFormat, isSse);
      const decoder = new TextDecoder("utf-8", { fatal: false });

      if (!isSse && shouldRestore) {
        // Buffered non-SSE response with reversible placeholder restoration.
        const rawChunks: Buffer[] = [];
        if (upstreamRes.body) {
          const reader = upstreamRes.body.getReader();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) {
                break;
              }
              if (!value || value.byteLength === 0) {
                continue;
              }
              responseByteCount += value.byteLength;
              rawChunks.push(Buffer.from(value));
              const decodedText = decoder.decode(value, { stream: true });
              if (decodedText.length > 0) {
                extractor.onChunk(decodedText);
              }
            }
          } finally {
            reader.releaseLock();
          }
        }
        const trailingText = isBinaryEventStream ? "" : decoder.decode();
        if (!isBinaryEventStream && trailingText.length > 0) {
          extractor.onChunk(trailingText);
        }
        extractor.finish();

        const rawResponseText =
          rawChunks.length === 0 ? "" : Buffer.concat(rawChunks).toString("utf8");
        const restoredText = restorePlaceholdersInJson(rawResponseText, this.scrubber.vault);
        const restoredBuf = Buffer.from(restoredText, "utf8");
        responseHeaders["content-length"] = String(restoredBuf.byteLength);

        finalUsage = extractor.getUsage();
        effectiveModel = extractor.getModel() ?? parsedRequest.model;
        actualCostUsd = this.reconcileBudget({
          reservationId,
          upstreamStatus: upstreamRes.status,
          isBillable: parsedRequest.isBillable,
          effectiveModel,
          finalUsage,
          estimatedInputTokens,
          responseByteCount,
        });
        settled = true;

        const receiptAction: ReceiptAction = scrubResult.modified ? "redacted" : "allowed";
        await this.appendReceiptSafe({
          sessionId: reqSessionId,
          provider: route.provider,
          model: effectiveModel,
          usage: finalUsage,
          costUsd: actualCostUsd,
          action: receiptAction,
          redactedKinds: scrubResult.detectedKinds,
          loopSignature,
          warnings: warnings.length > 0 ? warnings : undefined,
        });

        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(upstreamRes.status, responseHeaders);
          res.end(restoredBuf);
        }
      } else {
        // Zero-buffering streaming path (SSE with or without chunk-safe placeholder restoration,
        // or regular non-SSE without restoration).
        res.writeHead(upstreamRes.status, responseHeaders);
        res.flushHeaders();

        const restorer = shouldRestore
          ? new StreamingPlaceholderRestorer(this.scrubber.vault, isSse)
          : null;

        if (upstreamRes.body) {
          const reader = upstreamRes.body.getReader();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) {
                break;
              }
              if (!value || value.byteLength === 0) {
                continue;
              }

              responseByteCount += value.byteLength;
              const decodedText = isBinaryEventStream ? "" : decoder.decode(value, { stream: true });
              if (!isBinaryEventStream && decodedText.length > 0) {
                extractor.onChunk(decodedText);
              }

              if (!res.writableEnded && !res.destroyed) {
                if (restorer) {
                  const restoredChunk = restorer.push(decodedText);
                  if (restoredChunk.length > 0) {
                    const ok = res.write(Buffer.from(restoredChunk, "utf8"));
                    if (!ok) {
                      await once(res, "drain");
                    }
                  }
                } else {
                  // Forward raw bytes immediately without waiting for stream completion.
                  const ok = res.write(value);
                  if (!ok) {
                    await once(res, "drain");
                  }
                }
              }
            }
          } finally {
            reader.releaseLock();
          }
        }

        const trailingText = isBinaryEventStream ? "" : decoder.decode();
        if (!isBinaryEventStream && trailingText.length > 0) {
          extractor.onChunk(trailingText);
        }
        extractor.finish();

        if (restorer && !res.writableEnded && !res.destroyed) {
          const pushedTrailing = trailingText.length > 0 ? restorer.push(trailingText) : "";
          const flushedTail = restorer.finish();
          const finalOut = pushedTrailing + flushedTail;
          if (finalOut.length > 0) {
            res.write(Buffer.from(finalOut, "utf8"));
          }
        }

        finalUsage = extractor.getUsage();
        effectiveModel = extractor.getModel() ?? parsedRequest.model;
        actualCostUsd = this.reconcileBudget({
          reservationId,
          upstreamStatus: upstreamRes.status,
          isBillable: parsedRequest.isBillable,
          effectiveModel,
          finalUsage,
          estimatedInputTokens,
          responseByteCount,
        });
        settled = true;

        const receiptAction: ReceiptAction = scrubResult.modified ? "redacted" : "allowed";
        await this.appendReceiptSafe({
          sessionId: reqSessionId,
          provider: route.provider,
          model: effectiveModel,
          usage: finalUsage,
          costUsd: actualCostUsd,
          action: receiptAction,
          redactedKinds: scrubResult.detectedKinds,
          loopSignature,
          warnings: warnings.length > 0 ? warnings : undefined,
        });

        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      }

      const telemetryAction: RequestAction = warning
        ? "warned_budget"
        : scrubResult.modified
          ? "redacted"
          : "allowed";

      const finishedAt = Date.now();
      this.emitTelemetry(
        {
          timestamp: new Date(finishedAt).toISOString(),
          method,
          path: rawUrl,
          provider: route.provider,
          wireFormat: route.wireFormat,
          model: effectiveModel,
          statusCode: upstreamRes.status,
          action: telemetryAction,
          stream: parsedRequest.stream || isStreaming,
          estimatedCostUsd,
          actualCostUsd,
          usage: finalUsage,
          violation: warning,
          loopViolation: loopWarning,
          redactedKinds: scrubResult.detectedKinds,
          loopSignature,
          durationMs: finishedAt - startedAt,
        },
        { sessionId: reqSessionId, startTimeMs: startedAt, endTimeMs: finishedAt },
      );
    } catch (err) {
      if (upstreamStatus !== null && upstreamStatus < 400 && parsedRequest.isBillable) {
        // Downstream disconnected mid-stream after upstream began streaming; reconcile partial usage.
        const fallbackOutputTokens = estimateTokensFromBytes(responseByteCount);
        actualCostUsd = this.pricing.estimateRequestCost(
          effectiveModel,
          estimatedInputTokens,
          fallbackOutputTokens,
        ).costUsd;
        this.budget.reconcile(reservationId, actualCostUsd);
        settled = true;
      } else {
        this.budget.release(reservationId);
        settled = true;
      }

      await this.appendReceiptSafe({
        sessionId: reqSessionId,
        provider: route.provider,
        model: effectiveModel,
        usage: finalUsage,
        costUsd: actualCostUsd,
        action: scrubResult.modified ? "redacted" : "allowed",
        redactedKinds: scrubResult.detectedKinds,
        loopSignature,
        warnings: [...warnings, "upstream_error"],
      });

      if (!res.headersSent) {
        const message = err instanceof Error ? err.message : "Upstream connection error";
        writeJson(res, 502, {
          error: {
            message: `[BurnFuse] Upstream request failed: ${message}`,
            type: "burnfuse_upstream_error",
          },
        });
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }

      const finishedAt = Date.now();
      this.emitTelemetry(
        {
          timestamp: new Date(finishedAt).toISOString(),
          method,
          path: rawUrl,
          provider: route.provider,
          wireFormat: route.wireFormat,
          model: effectiveModel,
          statusCode: upstreamStatus ?? 502,
          action: "upstream_error",
          stream: parsedRequest.stream,
          estimatedCostUsd,
          actualCostUsd,
          usage: finalUsage,
          redactedKinds: scrubResult.detectedKinds,
          loopSignature,
          durationMs: finishedAt - startedAt,
        },
        { sessionId: reqSessionId, startTimeMs: startedAt, endTimeMs: finishedAt },
      );
    } finally {
      res.off("close", onDownstreamClose);
      if (!settled) {
        this.budget.release(reservationId);
      }
    }
  }

  private reconcileBudget(params: {
    reservationId: string;
    upstreamStatus: number;
    isBillable: boolean;
    effectiveModel: string | null;
    finalUsage: TokenUsage | null;
    estimatedInputTokens: number;
    responseByteCount: number;
  }): number {
    if (params.upstreamStatus >= 400) {
      this.budget.release(params.reservationId);
      return 0;
    }
    if (params.finalUsage !== null) {
      const actualCostUsd = this.pricing.calculateCost(
        params.effectiveModel,
        params.finalUsage,
      ).costUsd;
      this.budget.reconcile(params.reservationId, actualCostUsd);
      return actualCostUsd;
    }
    if (params.isBillable) {
      const fallbackOutputTokens = estimateTokensFromBytes(params.responseByteCount);
      const actualCostUsd = this.pricing.estimateRequestCost(
        params.effectiveModel,
        params.estimatedInputTokens,
        fallbackOutputTokens,
      ).costUsd;
      this.budget.reconcile(params.reservationId, actualCostUsd);
      return actualCostUsd;
    }
    this.budget.reconcile(params.reservationId, 0);
    return 0;
  }
}

export function createBurnFuseProxy(options: BurnFuseProxyOptions): BurnFuseProxy {
  return new BurnFuseProxy(options);
}
