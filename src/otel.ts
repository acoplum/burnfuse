import { randomBytes } from "node:crypto";
import type { ReceiptConfig } from "./config.js";
import type { ProviderId, TokenUsage, WireFormat } from "./providers/types.js";

export type OtlpAttributeValue =
  | { stringValue: string }
  | { intValue: string }
  | { doubleValue: number }
  | { boolValue: boolean }
  | { arrayValue: { values: Array<{ stringValue: string }> } };

export interface OtlpKeyValue {
  key: string;
  value: OtlpAttributeValue;
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpKeyValue[];
  status: {
    code: number;
    message?: string;
  };
}

export interface OtlpExportTraceServiceRequest {
  resourceSpans: Array<{
    resource: {
      attributes: OtlpKeyValue[];
    };
    scopeSpans: Array<{
      scope: {
        name: string;
        version: string;
      };
      spans: OtlpSpan[];
    }>;
  }>;
}

export interface OtelSpanInput {
  sessionId: string;
  provider?: ProviderId;
  wireFormat?: WireFormat;
  model: string | null;
  statusCode: number;
  action: string;
  costUsd: number;
  usage: TokenUsage | null;
  redactedKinds: string[];
  startTimeMs: number;
  endTimeMs: number;
}

export interface OtelExporterOptions {
  serviceVersion?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  onError?: (error: Error) => void;
}

export interface OtelExporterSnapshot {
  enabled: boolean;
  endpoint: string | null;
  exportedCount: number;
  failedCount: number;
}

const DEFAULT_TIMEOUT_MS = 2000;
const SPAN_KIND_CLIENT = 3;
const STATUS_CODE_OK = 1;
const STATUS_CODE_ERROR = 2;

function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Number(value.toFixed(8));
}

function sanitizeNonNegInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.trunc(value);
}

function msToUnixNanoString(ms: number): string {
  const safeMs = Number.isFinite(ms) && ms > 0 ? Math.trunc(ms) : 0;
  return (BigInt(safeMs) * 1_000_000n).toString();
}

export function resolveOtelTracesEndpoint(endpoint: string): string {
  const parsed = new URL(endpoint.trim());
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`OTel endpoint must use http or https: ${endpoint}`);
  }
  if (parsed.pathname === "" || parsed.pathname === "/") {
    parsed.pathname = "/v1/traces";
  }
  return parsed.toString();
}

export function mapGenAiSystem(provider?: ProviderId, wireFormat?: WireFormat): string {
  if (provider && provider !== "upstream") {
    return provider;
  }
  if (wireFormat) {
    return wireFormat;
  }
  return "unknown";
}

/**
 * Builds a standards-compliant OTLP/HTTP JSON (`ExportTraceServiceRequest`) payload
 * carrying OpenTelemetry GenAI (`v1.26+`) attributes and BurnFuse safety metadata.
 *
 * Security invariant: prompts, responses, and raw secret/PII values are NEVER accepted
 * or serialized into span payloads.
 */
export function buildOtlpTracePayload(
  input: OtelSpanInput,
  serviceVersion = "0.1.0",
): OtlpExportTraceServiceRequest {
  const traceId = randomBytes(16).toString("hex");
  const spanId = randomBytes(8).toString("hex");
  const genAiSystem = mapGenAiSystem(input.provider, input.wireFormat);
  const modelName = input.model && input.model.trim() !== "" ? input.model.trim() : "unknown";
  const safeRedactedKinds = Array.from(new Set(input.redactedKinds)).sort();

  const inputTokens = sanitizeNonNegInt(input.usage?.inputTokens ?? 0);
  const outputTokens = sanitizeNonNegInt(input.usage?.outputTokens ?? 0);
  const cacheReadTokens = sanitizeNonNegInt(input.usage?.cacheReadTokens ?? 0);
  const cacheWriteTokens = sanitizeNonNegInt(input.usage?.cacheWriteTokens ?? 0);

  const attributes: OtlpKeyValue[] = [
    { key: "gen_ai.system", value: { stringValue: genAiSystem } },
    { key: "gen_ai.operation.name", value: { stringValue: "chat" } },
    { key: "gen_ai.request.model", value: { stringValue: modelName } },
    { key: "gen_ai.usage.input_tokens", value: { intValue: String(inputTokens) } },
    { key: "gen_ai.usage.output_tokens", value: { intValue: String(outputTokens) } },
    {
      key: "gen_ai.usage.cache_read_input_tokens",
      value: { intValue: String(cacheReadTokens) },
    },
    {
      key: "gen_ai.usage.cache_creation_input_tokens",
      value: { intValue: String(cacheWriteTokens) },
    },
    { key: "http.response.status_code", value: { intValue: String(input.statusCode) } },
    { key: "burnfuse.cost_usd", value: { doubleValue: roundUsd(input.costUsd) } },
    { key: "burnfuse.action", value: { stringValue: input.action } },
    {
      key: "burnfuse.redacted_kinds",
      value: {
        arrayValue: {
          values: safeRedactedKinds.map((kind) => ({ stringValue: kind })),
        },
      },
    },
    { key: "burnfuse.session_id", value: { stringValue: input.sessionId } },
  ];

  const isError =
    input.statusCode >= 400 ||
    input.action.startsWith("blocked_") ||
    input.action === "upstream_error";

  const endTimeMs = Math.max(input.startTimeMs, input.endTimeMs);

  const span: OtlpSpan = {
    traceId,
    spanId,
    name: modelName === "unknown" ? "chat" : `chat ${modelName}`,
    kind: SPAN_KIND_CLIENT,
    startTimeUnixNano: msToUnixNanoString(input.startTimeMs),
    endTimeUnixNano: msToUnixNanoString(endTimeMs),
    attributes,
    status: isError
      ? { code: STATUS_CODE_ERROR, message: input.action }
      : { code: STATUS_CODE_OK },
  };

  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "burnfuse" } },
            { key: "service.version", value: { stringValue: serviceVersion } },
          ],
        },
        scopeSpans: [
          {
            scope: {
              name: "burnfuse.proxy",
              version: serviceVersion,
            },
            spans: [span],
          },
        ],
      },
    ],
  };
}

/**
 * Lightweight zero-dependency opt-in OTLP/HTTP JSON trace exporter.
 * Dispatches spans asynchronously with a short timeout and swallows errors so
 * collector outages never impact proxy latency or reliability.
 */
export class OtelExporter {
  readonly endpointUrl: string;
  private readonly serviceVersion: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly onError?: (error: Error) => void;
  private readonly inflight = new Set<Promise<void>>();
  private exportedCount = 0;
  private failedCount = 0;

  constructor(endpoint: string, options: OtelExporterOptions = {}) {
    this.endpointUrl = resolveOtelTracesEndpoint(endpoint);
    this.serviceVersion = options.serviceVersion ?? "0.1.0";
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onError = options.onError;
  }

  static fromConfig(
    config: ReceiptConfig,
    options: OtelExporterOptions = {},
  ): OtelExporter | null {
    const raw = config.otel_endpoint?.trim();
    if (!raw) {
      return null;
    }
    return new OtelExporter(raw, options);
  }

  getSnapshot(): OtelExporterSnapshot {
    return {
      enabled: true,
      endpoint: this.endpointUrl,
      exportedCount: this.exportedCount,
      failedCount: this.failedCount,
    };
  }

  emitSpan(input: OtelSpanInput): void {
    const payload = buildOtlpTracePayload(input, this.serviceVersion);

    const task = this.dispatchPayload(payload).finally(() => {
      this.inflight.delete(task);
    });
    this.inflight.add(task);
  }

  async flush(): Promise<void> {
    if (this.inflight.size === 0) {
      return;
    }
    await Promise.allSettled(Array.from(this.inflight));
  }

  private async dispatchPayload(payload: OtlpExportTraceServiceRequest): Promise<void> {
    try {
      const response = await this.fetchImpl(this.endpointUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok) {
        this.failedCount += 1;
        this.reportError(
          new Error(`OTLP collector returned HTTP ${response.status} (${this.endpointUrl})`),
        );
        return;
      }

      // Drain body cleanly to allow keep-alive socket reuse.
      try {
        await response.arrayBuffer();
      } catch {
        // Ignore body drain issues on already-successful collector responses.
      }
      this.exportedCount += 1;
    } catch (err) {
      this.failedCount += 1;
      const error = err instanceof Error ? err : new Error(String(err));
      this.reportError(error);
    }
  }

  private reportError(error: Error): void {
    if (this.onError) {
      try {
        this.onError(error);
      } catch {
        // Never allow error callbacks to crash the proxy.
      }
      return;
    }
    process.stderr.write(`[burnfuse] OTel export warning: ${error.message}\n`);
  }
}
