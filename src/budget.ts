import { randomUUID } from "node:crypto";
import type { BudgetConfig } from "./config.js";
import {
  formatBudgetViolationMessage,
  type BudgetViolation,
  type BudgetViolationKind,
} from "./errors.js";

const ONE_HOUR_MS = 60 * 60 * 1000;
const ONE_DAY_MS = 24 * ONE_HOUR_MS;
const FLOAT_EPSILON = 1e-9;

interface ActiveReservation {
  id: string;
  amountUsd: number;
  createdAtMs: number;
}

interface SpendRecord {
  timestampMs: number;
  costUsd: number;
}

export interface ReserveRequest {
  estimatedCostUsd: number;
  estimatedTokens: number;
}

export interface ReserveAllowedResult {
  allowed: true;
  reservationId: string;
  reservedUsd: number;
  warning?: BudgetViolation;
}

export interface ReserveBlockedResult {
  allowed: false;
  violation: BudgetViolation;
}

export type ReserveResult = ReserveAllowedResult | ReserveBlockedResult;

export interface BudgetSnapshot {
  sessionSpentUsd: number;
  hourlySpentUsd: number;
  dailySpentUsd: number;
  activeReservedUsd: number;
  activeReservationCount: number;
  completedRequests: number;
  blockedRequests: number;
  warnedRequests: number;
  limits: {
    sessionUsd: number | null;
    hourlyUsd: number | null;
    dailyUsd: number | null;
    maxTokensPerRequest: number | null;
    onExceed: "block" | "warn";
  };
}

export interface BudgetManagerOptions {
  now?: () => number;
}

/**
 * Tracks session, sliding hourly, and sliding daily spend with synchronous
 * atomic pessimistic reservations to prevent concurrent request races.
 */
export class BudgetManager {
  private readonly config: BudgetConfig;
  private readonly now: () => number;
  private readonly reservations = new Map<string, ActiveReservation>();
  private readonly spendHistory: SpendRecord[] = [];
  private sessionSpentUsd = 0;
  private completedRequests = 0;
  private blockedRequests = 0;
  private warnedRequests = 0;

  constructor(config: BudgetConfig, options: BudgetManagerOptions = {}) {
    this.config = { ...config };
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Atomically evaluates budget limits and registers a pessimistic reservation.
   * Must be called synchronously before issuing the upstream network request.
   */
  reserve(request: ReserveRequest): ReserveResult {
    const nowMs = this.now();
    this.pruneExpiredHistory(nowMs);

    const estimatedCostUsd = Math.max(0, request.estimatedCostUsd);
    const estimatedTokens = Math.max(0, request.estimatedTokens);
    const activeReservedUsd = this.getActiveReservedUsd();
    const violation = this.checkLimits(nowMs, estimatedCostUsd, estimatedTokens, activeReservedUsd);

    if (violation && this.config.on_exceed === "block") {
      this.blockedRequests += 1;
      return {
        allowed: false,
        violation,
      };
    }

    const reservationId = randomUUID();
    this.reservations.set(reservationId, {
      id: reservationId,
      amountUsd: estimatedCostUsd,
      createdAtMs: nowMs,
    });

    if (violation) {
      this.warnedRequests += 1;
      return {
        allowed: true,
        reservationId,
        reservedUsd: estimatedCostUsd,
        warning: violation,
      };
    }

    return {
      allowed: true,
      reservationId,
      reservedUsd: estimatedCostUsd,
    };
  }

  /**
   * Replaces an active reservation with the exact reconciled cost once the
   * upstream response or SSE stream completes, freeing any unused reserve.
   */
  reconcile(reservationId: string, actualCostUsd: number): boolean {
    const existing = this.reservations.get(reservationId);
    if (!existing) {
      return false;
    }

    this.reservations.delete(reservationId);
    const clampedCost = Number.isFinite(actualCostUsd) && actualCostUsd > 0 ? actualCostUsd : 0;
    const nowMs = this.now();

    this.sessionSpentUsd += clampedCost;
    if (clampedCost > 0) {
      this.spendHistory.push({ timestampMs: nowMs, costUsd: clampedCost });
    }
    this.completedRequests += 1;
    this.pruneExpiredHistory(nowMs);
    return true;
  }

  /**
   * Releases an active reservation with zero spend (e.g., upstream connection
   * failure or non-billable error status before completion).
   */
  release(reservationId: string): boolean {
    return this.reservations.delete(reservationId);
  }

  getActiveReservedUsd(): number {
    let total = 0;
    for (const entry of this.reservations.values()) {
      total += entry.amountUsd;
    }
    return total;
  }

  getSnapshot(): BudgetSnapshot {
    const nowMs = this.now();
    this.pruneExpiredHistory(nowMs);

    return {
      sessionSpentUsd: this.sessionSpentUsd,
      hourlySpentUsd: this.getWindowSpentUsd(nowMs, ONE_HOUR_MS),
      dailySpentUsd: this.getWindowSpentUsd(nowMs, ONE_DAY_MS),
      activeReservedUsd: this.getActiveReservedUsd(),
      activeReservationCount: this.reservations.size,
      completedRequests: this.completedRequests,
      blockedRequests: this.blockedRequests,
      warnedRequests: this.warnedRequests,
      limits: {
        sessionUsd: this.config.session_usd,
        hourlyUsd: this.config.hourly_usd,
        dailyUsd: this.config.daily_usd,
        maxTokensPerRequest: this.config.max_tokens_per_request,
        onExceed: this.config.on_exceed,
      },
    };
  }

  private checkLimits(
    nowMs: number,
    estimatedCostUsd: number,
    estimatedTokens: number,
    activeReservedUsd: number,
  ): BudgetViolation | null {
    if (
      this.config.max_tokens_per_request !== null &&
      estimatedTokens > this.config.max_tokens_per_request
    ) {
      return this.buildViolation(
        "max_tokens_per_request",
        this.config.max_tokens_per_request,
        this.sessionSpentUsd,
        activeReservedUsd,
        estimatedCostUsd,
        estimatedTokens,
      );
    }

    if (this.config.session_usd !== null) {
      const projected = this.sessionSpentUsd + activeReservedUsd + estimatedCostUsd;
      if (projected > this.config.session_usd + FLOAT_EPSILON) {
        return this.buildViolation(
          "session_usd",
          this.config.session_usd,
          this.sessionSpentUsd,
          activeReservedUsd,
          estimatedCostUsd,
        );
      }
    }

    if (this.config.hourly_usd !== null) {
      const hourlySpent = this.getWindowSpentUsd(nowMs, ONE_HOUR_MS);
      const projected = hourlySpent + activeReservedUsd + estimatedCostUsd;
      if (projected > this.config.hourly_usd + FLOAT_EPSILON) {
        return this.buildViolation(
          "hourly_usd",
          this.config.hourly_usd,
          hourlySpent,
          activeReservedUsd,
          estimatedCostUsd,
        );
      }
    }

    if (this.config.daily_usd !== null) {
      const dailySpent = this.getWindowSpentUsd(nowMs, ONE_DAY_MS);
      const projected = dailySpent + activeReservedUsd + estimatedCostUsd;
      if (projected > this.config.daily_usd + FLOAT_EPSILON) {
        return this.buildViolation(
          "daily_usd",
          this.config.daily_usd,
          dailySpent,
          activeReservedUsd,
          estimatedCostUsd,
        );
      }
    }

    return null;
  }

  private buildViolation(
    kind: BudgetViolationKind,
    limit: number,
    spentUsd: number,
    reservedUsd: number,
    estimatedUsd: number,
    estimatedTokens?: number,
  ): BudgetViolation {
    const base = {
      kind,
      limit,
      spentUsd,
      reservedUsd,
      estimatedUsd,
      estimatedTokens,
    };
    return {
      ...base,
      message: formatBudgetViolationMessage(base),
    };
  }

  private getWindowSpentUsd(nowMs: number, windowMs: number): number {
    const cutoff = nowMs - windowMs;
    let total = 0;
    for (const record of this.spendHistory) {
      if (record.timestampMs > cutoff) {
        total += record.costUsd;
      }
    }
    return total;
  }

  private pruneExpiredHistory(nowMs: number): void {
    const cutoff = nowMs - ONE_DAY_MS;
    let keepFrom = 0;
    while (keepFrom < this.spendHistory.length && this.spendHistory[keepFrom]!.timestampMs <= cutoff) {
      keepFrom += 1;
    }
    if (keepFrom > 0) {
      this.spendHistory.splice(0, keepFrom);
    }
  }
}
