import { describe, expect, it } from "vitest";
import { BudgetManager } from "../src/budget.js";
import type { BudgetConfig } from "../src/config.js";

function makeConfig(overrides: Partial<BudgetConfig> = {}): BudgetConfig {
  return {
    session_usd: 1.0,
    hourly_usd: 10.0,
    daily_usd: 25.0,
    max_tokens_per_request: 150_000,
    on_exceed: "block",
    ...overrides,
  };
}

describe("BudgetManager", () => {
  it("reserves pessimistically, blocks concurrent over-allocation, and reconciles exact spend", () => {
    const manager = new BudgetManager(makeConfig({ session_usd: 1.0 }));

    const r1 = manager.reserve({ estimatedCostUsd: 0.4, estimatedTokens: 1000 });
    const r2 = manager.reserve({ estimatedCostUsd: 0.4, estimatedTokens: 1000 });
    const r3 = manager.reserve({ estimatedCostUsd: 0.4, estimatedTokens: 1000 });

    expect(r1.allowed).toBe(true);
    expect(r2.allowed).toBe(true);
    expect(r3.allowed).toBe(false);
    if (!r3.allowed) {
      expect(r3.violation.kind).toBe("session_usd");
      expect(r3.violation.reservedUsd).toBeCloseTo(0.8, 9);
    }

    // Reconcile r1 and r2 down to actual spend of $0.10 each ($0.20 total).
    if (r1.allowed && r2.allowed) {
      expect(manager.reconcile(r1.reservationId, 0.1)).toBe(true);
      expect(manager.reconcile(r2.reservationId, 0.1)).toBe(true);
    }

    const snap = manager.getSnapshot();
    expect(snap.sessionSpentUsd).toBeCloseTo(0.2, 9);
    expect(snap.activeReservedUsd).toBe(0);
    expect(snap.activeReservationCount).toBe(0);
    expect(snap.completedRequests).toBe(2);
    expect(snap.blockedRequests).toBe(1);

    // Now a $0.40 estimate fits easily inside the remaining $0.80 budget.
    const r4 = manager.reserve({ estimatedCostUsd: 0.4, estimatedTokens: 1000 });
    expect(r4.allowed).toBe(true);
  });

  it("releases reservations cleanly without charging spend", () => {
    const manager = new BudgetManager(makeConfig({ session_usd: 0.5 }));
    const r1 = manager.reserve({ estimatedCostUsd: 0.4, estimatedTokens: 1000 });
    expect(r1.allowed).toBe(true);
    if (r1.allowed) {
      expect(manager.release(r1.reservationId)).toBe(true);
      expect(manager.release(r1.reservationId)).toBe(false);
    }

    const snap = manager.getSnapshot();
    expect(snap.sessionSpentUsd).toBe(0);
    expect(snap.activeReservedUsd).toBe(0);
  });

  it("handles floating-point boundary precision without false positives", () => {
    const manager = new BudgetManager(makeConfig({ session_usd: 0.3 }));
    const r1 = manager.reserve({ estimatedCostUsd: 0.1, estimatedTokens: 100 });
    const r2 = manager.reserve({ estimatedCostUsd: 0.2, estimatedTokens: 100 });
    expect(r1.allowed).toBe(true);
    expect(r2.allowed).toBe(true);
  });

  it("enforces sliding hourly and daily spend windows with deterministic clock", () => {
    let nowMs = 1_700_000_000_000;
    const manager = new BudgetManager(
      makeConfig({
        session_usd: null,
        hourly_usd: 1.0,
        daily_usd: 1.5,
      }),
      { now: () => nowMs },
    );

    const r1 = manager.reserve({ estimatedCostUsd: 0.8, estimatedTokens: 1000 });
    expect(r1.allowed).toBe(true);
    if (r1.allowed) manager.reconcile(r1.reservationId, 0.8);

    // Still within the same hour: +0.30 exceeds hourly_usd ($1.00).
    const r2 = manager.reserve({ estimatedCostUsd: 0.3, estimatedTokens: 1000 });
    expect(r2.allowed).toBe(false);
    if (!r2.allowed) expect(r2.violation.kind).toBe("hourly_usd");

    // Advance 61 minutes: hourly window clears, but daily spend is still $0.80.
    nowMs += 61 * 60 * 1000;
    const r3 = manager.reserve({ estimatedCostUsd: 0.6, estimatedTokens: 1000 });
    expect(r3.allowed).toBe(true);
    if (r3.allowed) manager.reconcile(r3.reservationId, 0.6);

    // Daily spend is now $1.40; +0.20 exceeds daily_usd ($1.50).
    const r4 = manager.reserve({ estimatedCostUsd: 0.2, estimatedTokens: 1000 });
    expect(r4.allowed).toBe(false);
    if (!r4.allowed) expect(r4.violation.kind).toBe("daily_usd");

    // Advance 24 hours + 1 minute: daily window clears completely.
    nowMs += 24 * 60 * 60 * 1000 + 60_000;
    const r5 = manager.reserve({ estimatedCostUsd: 0.9, estimatedTokens: 1000 });
    expect(r5.allowed).toBe(true);
  });

  it("blocks requests exceeding max_tokens_per_request", () => {
    const manager = new BudgetManager(makeConfig({ max_tokens_per_request: 10_000 }));
    const blocked = manager.reserve({ estimatedCostUsd: 0.01, estimatedTokens: 12_000 });
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) {
      expect(blocked.violation.kind).toBe("max_tokens_per_request");
      expect(blocked.violation.message).toContain("[BurnFuse]");
    }
  });

  it("allows over-cap requests with a warning when on_exceed is 'warn'", () => {
    const manager = new BudgetManager(makeConfig({ session_usd: 0.1, on_exceed: "warn" }));
    const res = manager.reserve({ estimatedCostUsd: 0.5, estimatedTokens: 1000 });
    expect(res.allowed).toBe(true);
    if (res.allowed) {
      expect(res.warning?.kind).toBe("session_usd");
      manager.reconcile(res.reservationId, 0.25);
    }

    const snap = manager.getSnapshot();
    expect(snap.warnedRequests).toBe(1);
    expect(snap.blockedRequests).toBe(0);
    expect(snap.sessionSpentUsd).toBeCloseTo(0.25, 9);
  });
});
