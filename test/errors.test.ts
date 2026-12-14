import { describe, expect, it } from "vitest";
import {
  buildProviderBudgetError,
  buildProviderEgressError,
  buildProviderKillSwitchError,
  buildProviderLoopError,
  formatBudgetViolationMessage,
  formatEgressViolationMessage,
  formatKillSwitchMessage,
  formatLoopViolationMessage,
  type BudgetViolation,
  type EgressViolation,
  type LoopViolation,
} from "../src/errors.js";

function makeViolation(): BudgetViolation {
  const base = {
    kind: "session_usd" as const,
    limit: 5.0,
    spentUsd: 4.92,
    reservedUsd: 0.0,
    estimatedUsd: 0.15,
  };
  return {
    ...base,
    message: formatBudgetViolationMessage(base),
  };
}

function makeLoopViolation(): LoopViolation {
  const base = {
    signature: "sha256:abcdef0123456789",
    occurrences: 3,
    maxIdentical: 3,
    window: 6,
  };
  return {
    ...base,
    message: formatLoopViolationMessage(base),
  };
}

function makeEgressViolation(): EgressViolation {
  const kinds = ["dotenv:DATABASE_URL", "secret:github_token"];
  return {
    kinds,
    message: formatEgressViolationMessage(kinds),
  };
}

describe("provider-native HTTP 429 error formatting", () => {
  const violation = makeViolation();

  it("formats Anthropic rate_limit_error schema", () => {
    const resp = buildProviderBudgetError("anthropic", violation);
    expect(resp.statusCode).toBe(429);
    expect(resp.headers["x-should-retry"]).toBe("false");
    expect(resp.headers["x-burnfuse-blocked"]).toBe("budget");
    expect(resp.headers["x-burnfuse-reason"]).toBe("session_usd");

    const parsed = JSON.parse(resp.body) as {
      type: string;
      error: { type: string; message: string };
    };
    expect(parsed.type).toBe("error");
    expect(parsed.error.type).toBe("rate_limit_error");
    expect(parsed.error.message).toContain("[BurnFuse]");
    expect(parsed.error.message).toContain("Stop calling the API");
  });

  it("formats OpenAI rate_limit_exceeded schema", () => {
    const resp = buildProviderBudgetError("openai", violation);
    expect(resp.statusCode).toBe(429);

    const parsed = JSON.parse(resp.body) as {
      error: { code: string; type: string; param: null; message: string };
    };
    expect(parsed.error.code).toBe("rate_limit_exceeded");
    expect(parsed.error.type).toBe("rate_limit_error");
    expect(parsed.error.param).toBeNull();
    expect(parsed.error.message).toContain("[BurnFuse]");
  });

  it("formats Google Gemini RESOURCE_EXHAUSTED schema", () => {
    const resp = buildProviderBudgetError("gemini", violation);
    expect(resp.statusCode).toBe(429);

    const parsed = JSON.parse(resp.body) as {
      error: { code: number; status: string; message: string };
    };
    expect(parsed.error.code).toBe(429);
    expect(parsed.error.status).toBe("RESOURCE_EXHAUSTED");
    expect(parsed.error.message).toContain("[BurnFuse]");
  });

  it("formats provider-native HTTP 429 schemas for Loop Breaker across Anthropic, OpenAI, and Gemini", () => {
    const lv = makeLoopViolation();

    const anth = buildProviderLoopError("anthropic", lv);
    expect(anth.statusCode).toBe(429);
    expect(anth.headers["x-should-retry"]).toBe("false");
    expect(anth.headers["x-burnfuse-blocked"]).toBe("loop");
    expect(anth.headers["x-burnfuse-loop-count"]).toBe("3");
    const anthBody = JSON.parse(anth.body) as { error: { type: string; message: string } };
    expect(anthBody.error.type).toBe("rate_limit_error");
    expect(anthBody.error.message).toContain("Stop looping");

    const oai = buildProviderLoopError("openai", lv);
    expect(oai.statusCode).toBe(429);
    const oaiBody = JSON.parse(oai.body) as { error: { code: string; message: string } };
    expect(oaiBody.error.code).toBe("rate_limit_exceeded");
    expect(oaiBody.error.message).toContain("Stop looping");

    const gem = buildProviderLoopError("gemini", lv);
    expect(gem.statusCode).toBe(429);
    const gemBody = JSON.parse(gem.body) as { error: { status: string; code: number } };
    expect(gemBody.error.status).toBe("RESOURCE_EXHAUSTED");
    expect(gemBody.error.code).toBe(429);
  });

  it("formats provider-native HTTP 429 schemas for Egress policy blocks without leaking raw values", () => {
    const ev = makeEgressViolation();

    const anth = buildProviderEgressError("anthropic", ev);
    expect(anth.statusCode).toBe(429);
    expect(anth.headers["x-should-retry"]).toBe("false");
    expect(anth.headers["x-burnfuse-blocked"]).toBe("secret");
    expect(anth.headers["x-burnfuse-redacted-kinds"]).toBe(
      "dotenv:DATABASE_URL,secret:github_token",
    );

    const oai = buildProviderEgressError("openai", ev);
    const oaiBody = JSON.parse(oai.body) as { error: { code: string; message: string } };
    expect(oaiBody.error.code).toBe("rate_limit_exceeded");
    expect(oaiBody.error.message).toContain("dotenv:DATABASE_URL");

    const gem = buildProviderEgressError("gemini", ev);
    const gemBody = JSON.parse(gem.body) as { error: { status: string; message: string } };
    expect(gemBody.error.status).toBe("RESOURCE_EXHAUSTED");
    expect(gemBody.error.message).toContain("[BurnFuse]");
  });

  it("formats provider-native HTTP 429 schemas for Manual Kill Switch across all providers", () => {
    const expectedMsg = "[BurnFuse] Manual kill switch engaged by user. Stop calling the API.";
    expect(formatKillSwitchMessage()).toBe(expectedMsg);

    const anth = buildProviderKillSwitchError("anthropic");
    expect(anth.statusCode).toBe(429);
    expect(anth.headers["x-should-retry"]).toBe("false");
    expect(anth.headers["x-burnfuse-blocked"]).toBe("kill");
    expect(anth.headers["x-burnfuse-reason"]).toBe("manual_kill_switch");
    const anthBody = JSON.parse(anth.body) as { error: { type: string; message: string } };
    expect(anthBody.error.type).toBe("rate_limit_error");
    expect(anthBody.error.message).toBe(expectedMsg);

    const oai = buildProviderKillSwitchError("openai");
    const oaiBody = JSON.parse(oai.body) as { error: { code: string; message: string } };
    expect(oaiBody.error.code).toBe("rate_limit_exceeded");
    expect(oaiBody.error.message).toBe(expectedMsg);

    const gem = buildProviderKillSwitchError("gemini");
    const gemBody = JSON.parse(gem.body) as { error: { status: string; message: string } };
    expect(gemBody.error.status).toBe("RESOURCE_EXHAUSTED");
    expect(gemBody.error.message).toBe(expectedMsg);
  });
});
