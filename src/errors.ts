import type { WireFormat } from "./providers/types.js";

export type BudgetViolationKind =
  | "session_usd"
  | "hourly_usd"
  | "daily_usd"
  | "max_tokens_per_request";

export interface BudgetViolation {
  kind: BudgetViolationKind;
  limit: number;
  spentUsd: number;
  reservedUsd: number;
  estimatedUsd: number;
  estimatedTokens?: number;
  message: string;
}

export interface LoopViolation {
  signature: string;
  occurrences: number;
  maxIdentical: number;
  window: number;
  message: string;
}

export interface EgressViolation {
  kinds: string[];
  message: string;
}

export interface KillSwitchViolation {
  message: string;
}

export interface ProviderErrorResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

function formatUsd(amount: number): string {
  if (amount >= 0.01 || amount === 0) {
    return `$${amount.toFixed(2)}`;
  }
  return `$${amount.toFixed(4)}`;
}

function buildProviderRateLimitPayload(wireFormat: WireFormat, message: string): unknown {
  switch (wireFormat) {
    case "anthropic":
      return {
        type: "error",
        error: {
          type: "rate_limit_error",
          message,
        },
      };
    case "openai":
      return {
        error: {
          message,
          type: "rate_limit_error",
          param: null,
          code: "rate_limit_exceeded",
        },
      };
    case "gemini":
      return {
        error: {
          code: 429,
          message,
          status: "RESOURCE_EXHAUSTED",
        },
      };
    case "bedrock":
      return {
        message,
      };
  }
}

export function formatBudgetViolationMessage(
  violation: Omit<BudgetViolation, "message">,
): string {
  if (violation.kind === "max_tokens_per_request") {
    const est = violation.estimatedTokens ?? 0;
    return `[BurnFuse] Per-request token limit (${violation.limit}) exceeded (estimated: ${est} tokens). Stop calling the API, reduce the request size, and ask the user.`;
  }

  const label =
    violation.kind === "session_usd"
      ? "Session"
      : violation.kind === "hourly_usd"
        ? "Hourly"
        : "Daily";

  return (
    `[BurnFuse] ${label} budget cap (${formatUsd(violation.limit)}) reached ` +
    `(spent: ${formatUsd(violation.spentUsd)}, reserved: ${formatUsd(violation.reservedUsd)}, ` +
    `estimated: ${formatUsd(violation.estimatedUsd)}). Stop calling the API and ask the user.`
  );
}

export function formatLoopViolationMessage(violation: Omit<LoopViolation, "message">): string {
  return (
    `[BurnFuse] Loop breaker tripped (${violation.occurrences} identical calls within the last ` +
    `${violation.window} requests; limit: ${violation.maxIdentical}). ` +
    `Stop looping, reconsider your approach, and ask the user for guidance.`
  );
}

export function formatEgressViolationMessage(kinds: string[]): string {
  const summary = kinds.length > 0 ? kinds.join(", ") : "sensitive_data";
  return (
    `[BurnFuse] Egress policy blocked request containing sensitive data (${summary}). ` +
    `Remove secrets or PII from the prompt and ask the user before retrying.`
  );
}

export function formatKillSwitchMessage(): string {
  return "[BurnFuse] Manual kill switch engaged by user. Stop calling the API.";
}

export function buildProviderBudgetError(
  wireFormat: WireFormat,
  violation: BudgetViolation,
): ProviderErrorResponse {
  const payload = buildProviderRateLimitPayload(wireFormat, violation.message);

  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "x-should-retry": "false",
    "x-burnfuse-blocked": "budget",
    "x-burnfuse-reason": violation.kind,
    "x-burnfuse-spent-usd": violation.spentUsd.toFixed(6),
    "x-burnfuse-reserved-usd": violation.reservedUsd.toFixed(6),
    "x-burnfuse-limit": String(violation.limit),
  };

  return {
    statusCode: 429,
    headers,
    body: JSON.stringify(payload),
  };
}

export function buildProviderLoopError(
  wireFormat: WireFormat,
  violation: LoopViolation,
): ProviderErrorResponse {
  const payload = buildProviderRateLimitPayload(wireFormat, violation.message);

  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "x-should-retry": "false",
    "x-burnfuse-blocked": "loop",
    "x-burnfuse-reason": "loop_detected",
    "x-burnfuse-loop-signature": violation.signature,
    "x-burnfuse-loop-count": String(violation.occurrences),
    "x-burnfuse-loop-window": String(violation.window),
  };

  return {
    statusCode: 429,
    headers,
    body: JSON.stringify(payload),
  };
}

export function buildProviderEgressError(
  wireFormat: WireFormat,
  violation: EgressViolation,
): ProviderErrorResponse {
  const payload = buildProviderRateLimitPayload(wireFormat, violation.message);

  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "x-should-retry": "false",
    "x-burnfuse-blocked": "secret",
    "x-burnfuse-reason": "egress_policy",
    "x-burnfuse-redacted-kinds": violation.kinds.join(","),
  };

  return {
    statusCode: 429,
    headers,
    body: JSON.stringify(payload),
  };
}

export function buildProviderKillSwitchError(
  wireFormat: WireFormat,
  message: string = formatKillSwitchMessage(),
): ProviderErrorResponse {
  const payload = buildProviderRateLimitPayload(wireFormat, message);

  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "x-should-retry": "false",
    "x-burnfuse-blocked": "kill",
    "x-burnfuse-reason": "manual_kill_switch",
  };

  return {
    statusCode: 429,
    headers,
    body: JSON.stringify(payload),
  };
}
