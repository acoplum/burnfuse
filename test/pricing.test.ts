import { describe, expect, it } from "vitest";
import { PricingCatalog, normalizeModelName } from "../src/pricing.js";

describe("PricingCatalog", () => {
  const catalog = PricingCatalog.loadDefault();

  it("loads default data/pricing.json with Anthropic, OpenAI, and Gemini models", () => {
    const models = catalog.listModels();
    expect(models).toContain("claude-sonnet-4");
    expect(models).toContain("claude-opus-4-6");
    expect(models).toContain("gpt-5");
    expect(models).toContain("gpt-4o-mini");
    expect(models).toContain("gemini-2.5-flash");
    expect(models).toContain("gemini-2.5-pro");
  });

  it("normalizes provider prefixes, casing, and whitespace", () => {
    expect(normalizeModelName("  Anthropic/Claude-Sonnet-4  ")).toBe("claude-sonnet-4");
    expect(normalizeModelName("models/gemini-2.5-flash")).toBe("gemini-2.5-flash");
    expect(normalizeModelName("openrouter/openai/gpt-4o-mini")).toBe("gpt-4o-mini");
  });

  it("resolves exact matches, dot variants, and dated model suffixes to the longest match", () => {
    const exact = catalog.lookup("claude-sonnet-4");
    expect(exact.isFallback).toBe(false);
    expect(exact.matchedKey).toBe("claude-sonnet-4");
    expect(exact.price.input).toBe(3.0);
    expect(exact.price.output).toBe(15.0);

    const dated = catalog.lookup("claude-sonnet-4-20250514");
    expect(dated.isFallback).toBe(false);
    expect(dated.matchedKey).toBe("claude-sonnet-4");

    const dotVariant = catalog.lookup("anthropic/claude-sonnet-4.5");
    expect(dotVariant.isFallback).toBe(false);
    expect(dotVariant.matchedKey).toBe("claude-sonnet-4-5");

    // Must match gpt-4o-mini rather than shorter prefix gpt-4o.
    const miniDated = catalog.lookup("gpt-4o-mini-2024-07-18");
    expect(miniDated.isFallback).toBe(false);
    expect(miniDated.matchedKey).toBe("gpt-4o-mini");
    expect(miniDated.price.input).toBe(0.15);
  });

  it("falls back cleanly for unknown or missing models", () => {
    const unknown = catalog.lookup("custom-local-model-v9");
    expect(unknown.isFallback).toBe(true);
    expect(unknown.matchedKey).toBeNull();
    expect(unknown.price).toEqual(catalog.fallback);

    const empty = catalog.lookup(null);
    expect(empty.isFallback).toBe(true);
    expect(empty.matchedKey).toBeNull();
  });

  it("calculates exact cost across input, output, cache_read, and cache_write tokens", () => {
    // claude-sonnet-4: input=$3, output=$15, cache_read=$0.30, cache_write=$3.75 per 1M
    const result = catalog.calculateCost("claude-sonnet-4-20250514", {
      inputTokens: 100_000,
      outputTokens: 10_000,
      cacheReadTokens: 500_000,
      cacheWriteTokens: 200_000,
    });

    // 0.30 + 0.15 + 0.15 + 0.75 = 1.35
    expect(result.costUsd).toBeCloseTo(1.35, 9);
  });

  it("rejects malformed pricing data", () => {
    expect(() => PricingCatalog.fromData(null)).toThrow(/JSON object/i);
    expect(() =>
      PricingCatalog.fromData({
        version: "1",
        fallback: { input: -1, output: 1, cache_read: 0, cache_write: 0 },
        models: {},
      }),
    ).toThrow(/fallback/i);
  });
});
