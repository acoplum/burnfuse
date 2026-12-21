import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { TokenUsage } from "./providers/types.js";

export interface ModelPrice {
  provider?: string;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

export interface PricingTableData {
  version: string;
  unit: string;
  source_note?: string;
  fallback: ModelPrice;
  models: Record<string, ModelPrice>;
}

export interface PricingLookupResult {
  requestedModel: string;
  normalizedModel: string;
  matchedKey: string | null;
  price: ModelPrice;
  isFallback: boolean;
}

export interface CostCalculation {
  costUsd: number;
  lookup: PricingLookupResult;
}

const KNOWN_PROVIDER_PREFIXES = [
  "models/",
  "anthropic/",
  "openai/",
  "google/",
  "gemini/",
  "vertex/",
  "bedrock/",
  "openrouter/",
  "deepseek/",
  "qwen/",
  "mistralai/",
  "mistral/",
  "us.",
  "eu.",
  "ap.",
  "apac.",
  "global.",
  "anthropic.",
  "amazon.",
  "meta.",
  "mistral.",
  "deepseek.",
  "cohere.",
];

const TOKENS_PER_MILLION = 1_000_000;

export function findDefaultPricingPath(): string {
  const candidates = [
    new URL("../data/pricing.json", import.meta.url),
    new URL("../../data/pricing.json", import.meta.url),
  ];

  for (const url of candidates) {
    const filePath = fileURLToPath(url);
    if (existsSync(filePath)) {
      return filePath;
    }
  }

  throw new Error("Could not locate default data/pricing.json file.");
}

export function normalizeModelName(rawModel: string): string {
  let normalized = rawModel.trim().toLowerCase();

  let stripped = true;
  while (stripped) {
    stripped = false;
    for (const prefix of KNOWN_PROVIDER_PREFIXES) {
      if (normalized.startsWith(prefix)) {
        normalized = normalized.slice(prefix.length);
        stripped = true;
      }
    }
  }

  return normalized;
}

function isValidModelPrice(value: unknown): value is ModelPrice {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate["input"] === "number" &&
    Number.isFinite(candidate["input"]) &&
    candidate["input"] >= 0 &&
    typeof candidate["output"] === "number" &&
    Number.isFinite(candidate["output"]) &&
    candidate["output"] >= 0 &&
    typeof candidate["cache_read"] === "number" &&
    Number.isFinite(candidate["cache_read"]) &&
    candidate["cache_read"] >= 0 &&
    typeof candidate["cache_write"] === "number" &&
    Number.isFinite(candidate["cache_write"]) &&
    candidate["cache_write"] >= 0
  );
}

export class PricingCatalog {
  readonly version: string;
  readonly fallback: ModelPrice;
  private readonly models: Map<string, ModelPrice>;
  private readonly sortedKeys: string[];

  private constructor(data: PricingTableData) {
    this.version = data.version;
    this.fallback = { ...data.fallback };
    this.models = new Map<string, ModelPrice>();

    for (const [key, price] of Object.entries(data.models)) {
      this.models.set(key.trim().toLowerCase(), { ...price });
    }

    // Sort longest keys first so specific models (e.g. gpt-4o-mini) match before shorter prefixes (gpt-4o).
    this.sortedKeys = Array.from(this.models.keys()).sort((a, b) => b.length - a.length);
  }

  static fromData(data: unknown): PricingCatalog {
    if (!data || typeof data !== "object") {
      throw new Error("Pricing table must be a JSON object.");
    }
    const raw = data as Record<string, unknown>;
    if (typeof raw["version"] !== "string" || raw["version"].trim() === "") {
      throw new Error("Pricing table is missing a valid 'version' string.");
    }
    if (!isValidModelPrice(raw["fallback"])) {
      throw new Error("Pricing table is missing a valid 'fallback' price entry.");
    }
    if (!raw["models"] || typeof raw["models"] !== "object") {
      throw new Error("Pricing table is missing a valid 'models' map.");
    }

    const modelsRecord = raw["models"] as Record<string, unknown>;
    const validatedModels: Record<string, ModelPrice> = {};
    for (const [key, value] of Object.entries(modelsRecord)) {
      if (!isValidModelPrice(value)) {
        throw new Error(`Invalid pricing entry for model '${key}'.`);
      }
      validatedModels[key] = value;
    }

    return new PricingCatalog({
      version: raw["version"],
      unit: typeof raw["unit"] === "string" ? raw["unit"] : "usd_per_1m_tokens",
      source_note: typeof raw["source_note"] === "string" ? raw["source_note"] : undefined,
      fallback: raw["fallback"],
      models: validatedModels,
    });
  }

  static loadFromFile(filePath: string): PricingCatalog {
    const rawText = readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(rawText);
    return PricingCatalog.fromData(parsed);
  }

  static loadDefault(): PricingCatalog {
    return PricingCatalog.loadFromFile(findDefaultPricingPath());
  }

  listModels(): string[] {
    return [...this.sortedKeys];
  }

  lookup(model: string | null | undefined): PricingLookupResult {
    const requestedModel = model ?? "";
    const normalized = normalizeModelName(requestedModel);

    if (normalized === "") {
      return {
        requestedModel,
        normalizedModel: "",
        matchedKey: null,
        price: this.fallback,
        isFallback: true,
      };
    }

    // Try exact match, plus dot-to-hyphen normalization (e.g. claude-sonnet-4.5 -> claude-sonnet-4-5).
    const variants = [normalized];
    if (normalized.includes(".")) {
      variants.push(normalized.replace(/\./g, "-"));
    }

    for (const candidate of variants) {
      const exact = this.models.get(candidate);
      if (exact) {
        return {
          requestedModel,
          normalizedModel: normalized,
          matchedKey: candidate,
          price: exact,
          isFallback: false,
        };
      }
    }

    // Longest boundary-aware prefix match (e.g. claude-sonnet-4-20250514 -> claude-sonnet-4).
    for (const candidate of variants) {
      for (const key of this.sortedKeys) {
        if (
          candidate.startsWith(`${key}-`) ||
          candidate.startsWith(`${key}.`) ||
          candidate.startsWith(`${key}:`) ||
          candidate.startsWith(`${key}@`)
        ) {
          const price = this.models.get(key)!;
          return {
            requestedModel,
            normalizedModel: normalized,
            matchedKey: key,
            price,
            isFallback: false,
          };
        }
      }
    }

    return {
      requestedModel,
      normalizedModel: normalized,
      matchedKey: null,
      price: this.fallback,
      isFallback: true,
    };
  }

  calculateCost(model: string | null | undefined, usage: TokenUsage): CostCalculation {
    const lookup = this.lookup(model);
    const { price } = lookup;

    const inputTokens = Math.max(0, usage.inputTokens);
    const outputTokens = Math.max(0, usage.outputTokens);
    const cacheReadTokens = Math.max(0, usage.cacheReadTokens);
    const cacheWriteTokens = Math.max(0, usage.cacheWriteTokens);

    const costUsd =
      (inputTokens * price.input +
        outputTokens * price.output +
        cacheReadTokens * price.cache_read +
        cacheWriteTokens * price.cache_write) /
      TOKENS_PER_MILLION;

    return { costUsd, lookup };
  }

  estimateRequestCost(
    model: string | null | undefined,
    estimatedInputTokens: number,
    estimatedOutputTokens: number,
  ): CostCalculation {
    return this.calculateCost(model, {
      inputTokens: Math.max(0, estimatedInputTokens),
      outputTokens: Math.max(0, estimatedOutputTokens),
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  }
}
