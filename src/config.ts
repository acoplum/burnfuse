import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";

export type OnExceedAction = "block" | "warn";
export type LoopBreakerAction = "block" | "warn";
export type EgressAction = "redact" | "block" | "warn" | "off";

export interface BudgetConfig {
  session_usd: number | null;
  hourly_usd: number | null;
  daily_usd: number | null;
  max_tokens_per_request: number | null;
  on_exceed: OnExceedAction;
}

export interface LoopBreakerConfig {
  enabled: boolean;
  window: number;
  max_identical: number;
  action: LoopBreakerAction;
}

export interface EgressConfig {
  load_dotenv: string[];
  secrets: EgressAction;
  pii: EgressAction;
  reversible_placeholders: boolean;
}

export interface ReceiptConfig {
  path: string | null;
  hash_chain: boolean;
  otel_endpoint?: string;
}

export interface UpstreamConfig {
  mode: "auto" | "custom";
  url?: string;
  anthropic: string;
  openai: string;
  gemini: string;
}

export interface BurnFuseConfig {
  host: string;
  port: number;
  allow_non_loopback: boolean;
  upstream: UpstreamConfig;
  budgets: BudgetConfig;
  loop_breaker: LoopBreakerConfig;
  egress: EgressConfig;
  receipt: ReceiptConfig;
  pricing_file?: string;
  default_output_tokens_reserve: number;
  quiet: boolean;
}

export interface CliConfigOverrides {
  configPath?: string;
  host?: string;
  port?: number;
  allowNonLoopback?: boolean;
  upstream?: string;
  sessionCapUsd?: number;
  hourlyCapUsd?: number;
  dailyCapUsd?: number;
  maxTokensPerRequest?: number;
  onExceed?: OnExceedAction;
  loopBreakerEnabled?: boolean;
  loopBreakerWindow?: number;
  loopBreakerMaxIdentical?: number;
  loopBreakerAction?: LoopBreakerAction;
  loadDotenv?: string[];
  egressSecrets?: EgressAction;
  egressPii?: EgressAction;
  reversiblePlaceholders?: boolean;
  receiptPath?: string | null;
  receiptHashChain?: boolean;
  otelEndpoint?: string;
  pricingFile?: string;
  defaultOutputTokensReserve?: number;
  quiet?: boolean;
}

export interface LoadConfigOptions {
  cwd?: string;
  overrides?: CliConfigOverrides;
}

export const DEFAULT_UPSTREAMS = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com",
  gemini: "https://generativelanguage.googleapis.com",
} as const;

export const DEFAULT_CONFIG: BurnFuseConfig = {
  host: "127.0.0.1",
  port: 4141,
  allow_non_loopback: false,
  upstream: {
    mode: "auto",
    anthropic: DEFAULT_UPSTREAMS.anthropic,
    openai: DEFAULT_UPSTREAMS.openai,
    gemini: DEFAULT_UPSTREAMS.gemini,
  },
  budgets: {
    session_usd: 5.0,
    hourly_usd: 10.0,
    daily_usd: 25.0,
    max_tokens_per_request: 150_000,
    on_exceed: "block",
  },
  loop_breaker: {
    enabled: true,
    window: 6,
    max_identical: 3,
    action: "block",
  },
  egress: {
    load_dotenv: [".env", ".env.local"],
    secrets: "redact",
    pii: "redact",
    reversible_placeholders: false,
  },
  receipt: {
    path: ".burnfuse/session.jsonl",
    hash_chain: true,
  },
  default_output_tokens_reserve: 4096,
  quiet: false,
};

const IPV4_LOOPBACK_REGEX =
  /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

const VALID_EGRESS_ACTIONS = new Set<EgressAction>(["redact", "block", "warn", "off"]);

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === "localhost" || normalized === "::1" || normalized === "[::1]") {
    return true;
  }
  return IPV4_LOOPBACK_REGEX.test(normalized);
}

function assertValidHttpUrl(value: string, fieldName: string): string {
  const trimmed = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL for '${fieldName}': ${value}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`URL for '${fieldName}' must use http or https: ${value}`);
  }
  return trimmed.replace(/\/+$/, "");
}

function parseOptionalCap(value: unknown, fieldName: string): number | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`Config '${fieldName}' must be a non-negative number or null.`);
  }
  return value;
}

function parseOptionalInt(value: unknown, fieldName: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Config '${fieldName}' must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function parseEgressAction(value: unknown, fieldName: string): EgressAction {
  if (typeof value !== "string" || !VALID_EGRESS_ACTIONS.has(value as EgressAction)) {
    throw new Error(`Config '${fieldName}' must be one of: redact, block, warn, off.`);
  }
  return value as EgressAction;
}

function resolveDefaultConfigFile(cwd: string): string | undefined {
  for (const candidate of [".burnfuse.yaml", ".burnfuse.yml"]) {
    const fullPath = resolve(cwd, candidate);
    if (existsSync(fullPath)) {
      return fullPath;
    }
  }
  return undefined;
}

export function loadConfig(options: LoadConfigOptions = {}): BurnFuseConfig {
  const cwd = options.cwd ?? process.cwd();
  const overrides = options.overrides ?? {};

  const configFile = overrides.configPath
    ? resolve(cwd, overrides.configPath)
    : resolveDefaultConfigFile(cwd);

  let rawYaml: Record<string, unknown> = {};
  if (configFile) {
    if (!existsSync(configFile)) {
      throw new Error(`Configuration file not found: ${configFile}`);
    }
    const content = readFileSync(configFile, "utf8");
    const parsed: unknown = parseYaml(content);
    if (parsed !== null && parsed !== undefined) {
      if (typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`Configuration file must contain a YAML mapping: ${configFile}`);
      }
      rawYaml = parsed as Record<string, unknown>;
    }
  }

  let host = DEFAULT_CONFIG.host;
  if (rawYaml["host"] !== undefined) {
    if (typeof rawYaml["host"] !== "string" || rawYaml["host"].trim() === "") {
      throw new Error("Config 'host' must be a non-empty string.");
    }
    host = rawYaml["host"].trim();
  }
  if (overrides.host !== undefined) {
    if (overrides.host.trim() === "") {
      throw new Error("CLI '--host' must be a non-empty string.");
    }
    host = overrides.host.trim();
  }

  let port = DEFAULT_CONFIG.port;
  if (rawYaml["port"] !== undefined) {
    port = parseOptionalInt(rawYaml["port"], "port", 0, 65_535);
  }
  if (overrides.port !== undefined) {
    port = parseOptionalInt(overrides.port, "--port", 0, 65_535);
  }

  let allowNonLoopback = DEFAULT_CONFIG.allow_non_loopback;
  if (rawYaml["allow_non_loopback"] !== undefined) {
    if (typeof rawYaml["allow_non_loopback"] !== "boolean") {
      throw new Error("Config 'allow_non_loopback' must be a boolean.");
    }
    allowNonLoopback = rawYaml["allow_non_loopback"];
  }
  if (overrides.allowNonLoopback !== undefined) {
    allowNonLoopback = overrides.allowNonLoopback;
  }

  if (!isLoopbackHost(host) && !allowNonLoopback) {
    throw new Error(
      `Refusing to bind to non-loopback address '${host}'. ` +
        `BurnFuse defaults to loopback-only (127.0.0.1). ` +
        `Pass --allow-non-loopback or set allow_non_loopback: true to override.`,
    );
  }

  const upstream: UpstreamConfig = {
    mode: "auto",
    anthropic: DEFAULT_UPSTREAMS.anthropic,
    openai: DEFAULT_UPSTREAMS.openai,
    gemini: DEFAULT_UPSTREAMS.gemini,
  };

  const applyUpstreamString = (value: string, fieldName: string): void => {
    const trimmed = value.trim();
    if (trimmed === "" || trimmed.toLowerCase() === "auto") {
      upstream.mode = "auto";
      delete upstream.url;
    } else {
      upstream.mode = "custom";
      upstream.url = assertValidHttpUrl(trimmed, fieldName);
    }
  };

  if (rawYaml["upstream"] !== undefined && rawYaml["upstream"] !== null) {
    const rawUpstream = rawYaml["upstream"];
    if (typeof rawUpstream === "string") {
      applyUpstreamString(rawUpstream, "upstream");
    } else if (typeof rawUpstream === "object" && !Array.isArray(rawUpstream)) {
      const obj = rawUpstream as Record<string, unknown>;
      if (obj["url"] !== undefined && obj["url"] !== null) {
        if (typeof obj["url"] !== "string") {
          throw new Error("Config 'upstream.url' must be a string.");
        }
        applyUpstreamString(obj["url"], "upstream.url");
      }
      if (obj["anthropic"] !== undefined) {
        if (typeof obj["anthropic"] !== "string") {
          throw new Error("Config 'upstream.anthropic' must be a string.");
        }
        upstream.anthropic = assertValidHttpUrl(obj["anthropic"], "upstream.anthropic");
      }
      if (obj["openai"] !== undefined) {
        if (typeof obj["openai"] !== "string") {
          throw new Error("Config 'upstream.openai' must be a string.");
        }
        upstream.openai = assertValidHttpUrl(obj["openai"], "upstream.openai");
      }
      if (obj["gemini"] !== undefined) {
        if (typeof obj["gemini"] !== "string") {
          throw new Error("Config 'upstream.gemini' must be a string.");
        }
        upstream.gemini = assertValidHttpUrl(obj["gemini"], "upstream.gemini");
      }
    } else {
      throw new Error("Config 'upstream' must be 'auto', a URL string, or an object.");
    }
  }

  if (overrides.upstream !== undefined) {
    applyUpstreamString(overrides.upstream, "--upstream");
  }

  const budgets: BudgetConfig = { ...DEFAULT_CONFIG.budgets };
  let hourlyExplicit = false;
  let dailyExplicit = false;

  if (rawYaml["budgets"] !== undefined && rawYaml["budgets"] !== null) {
    if (typeof rawYaml["budgets"] !== "object" || Array.isArray(rawYaml["budgets"])) {
      throw new Error("Config 'budgets' must be a YAML mapping.");
    }
    const rawBudgets = rawYaml["budgets"] as Record<string, unknown>;
    if (rawBudgets["session_usd"] !== undefined) {
      budgets.session_usd = parseOptionalCap(rawBudgets["session_usd"], "budgets.session_usd");
    }
    if (rawBudgets["hourly_usd"] !== undefined) {
      budgets.hourly_usd = parseOptionalCap(rawBudgets["hourly_usd"], "budgets.hourly_usd");
      hourlyExplicit = true;
    }
    if (rawBudgets["daily_usd"] !== undefined) {
      budgets.daily_usd = parseOptionalCap(rawBudgets["daily_usd"], "budgets.daily_usd");
      dailyExplicit = true;
    }
    if (rawBudgets["max_tokens_per_request"] !== undefined) {
      const maxTok = rawBudgets["max_tokens_per_request"];
      if (maxTok === null) {
        budgets.max_tokens_per_request = null;
      } else {
        budgets.max_tokens_per_request = parseOptionalInt(
          maxTok,
          "budgets.max_tokens_per_request",
          1,
          Number.MAX_SAFE_INTEGER,
        );
      }
    }
    if (rawBudgets["on_exceed"] !== undefined) {
      if (rawBudgets["on_exceed"] !== "block" && rawBudgets["on_exceed"] !== "warn") {
        throw new Error("Config 'budgets.on_exceed' must be 'block' or 'warn'.");
      }
      budgets.on_exceed = rawBudgets["on_exceed"];
    }
  }

  if (overrides.sessionCapUsd !== undefined) {
    budgets.session_usd = parseOptionalCap(overrides.sessionCapUsd, "--cap");
    // Avoid surprising blocks when the user raises --cap above unconfigured hourly/daily defaults.
    if (budgets.session_usd !== null) {
      if (!hourlyExplicit && budgets.hourly_usd !== null && budgets.session_usd > budgets.hourly_usd) {
        budgets.hourly_usd = budgets.session_usd;
      }
      if (!dailyExplicit && budgets.daily_usd !== null && budgets.session_usd > budgets.daily_usd) {
        budgets.daily_usd = budgets.session_usd;
      }
    }
  }
  if (overrides.hourlyCapUsd !== undefined) {
    budgets.hourly_usd = parseOptionalCap(overrides.hourlyCapUsd, "--hourly-cap");
  }
  if (overrides.dailyCapUsd !== undefined) {
    budgets.daily_usd = parseOptionalCap(overrides.dailyCapUsd, "--daily-cap");
  }
  if (overrides.maxTokensPerRequest !== undefined) {
    budgets.max_tokens_per_request = parseOptionalInt(
      overrides.maxTokensPerRequest,
      "--max-tokens",
      1,
      Number.MAX_SAFE_INTEGER,
    );
  }
  if (overrides.onExceed !== undefined) {
    if (overrides.onExceed !== "block" && overrides.onExceed !== "warn") {
      throw new Error("CLI '--on-exceed' must be 'block' or 'warn'.");
    }
    budgets.on_exceed = overrides.onExceed;
  }

  // Loop breaker config
  const loopBreaker: LoopBreakerConfig = { ...DEFAULT_CONFIG.loop_breaker };
  if (rawYaml["loop_breaker"] !== undefined && rawYaml["loop_breaker"] !== null) {
    if (typeof rawYaml["loop_breaker"] !== "object" || Array.isArray(rawYaml["loop_breaker"])) {
      throw new Error("Config 'loop_breaker' must be a YAML mapping.");
    }
    const rawLoop = rawYaml["loop_breaker"] as Record<string, unknown>;
    if (rawLoop["enabled"] !== undefined) {
      if (typeof rawLoop["enabled"] !== "boolean") {
        throw new Error("Config 'loop_breaker.enabled' must be a boolean.");
      }
      loopBreaker.enabled = rawLoop["enabled"];
    }
    if (rawLoop["window"] !== undefined) {
      loopBreaker.window = parseOptionalInt(rawLoop["window"], "loop_breaker.window", 1, 1000);
    }
    if (rawLoop["max_identical"] !== undefined) {
      loopBreaker.max_identical = parseOptionalInt(
        rawLoop["max_identical"],
        "loop_breaker.max_identical",
        2,
        1000,
      );
    }
    if (rawLoop["action"] !== undefined) {
      if (rawLoop["action"] !== "block" && rawLoop["action"] !== "warn") {
        throw new Error("Config 'loop_breaker.action' must be 'block' or 'warn'.");
      }
      loopBreaker.action = rawLoop["action"];
    }
  }
  if (overrides.loopBreakerEnabled !== undefined) {
    loopBreaker.enabled = overrides.loopBreakerEnabled;
  }
  if (overrides.loopBreakerWindow !== undefined) {
    loopBreaker.window = parseOptionalInt(overrides.loopBreakerWindow, "--loop-window", 1, 1000);
  }
  if (overrides.loopBreakerMaxIdentical !== undefined) {
    loopBreaker.max_identical = parseOptionalInt(
      overrides.loopBreakerMaxIdentical,
      "--loop-max",
      2,
      1000,
    );
  }
  if (overrides.loopBreakerAction !== undefined) {
    if (overrides.loopBreakerAction !== "block" && overrides.loopBreakerAction !== "warn") {
      throw new Error("CLI '--loop-breaker' action must be 'block' or 'warn'.");
    }
    loopBreaker.action = overrides.loopBreakerAction;
  }

  // Egress scrubber config
  const egress: EgressConfig = {
    ...DEFAULT_CONFIG.egress,
    load_dotenv: [...DEFAULT_CONFIG.egress.load_dotenv],
  };
  if (rawYaml["egress"] !== undefined && rawYaml["egress"] !== null) {
    if (typeof rawYaml["egress"] !== "object" || Array.isArray(rawYaml["egress"])) {
      throw new Error("Config 'egress' must be a YAML mapping.");
    }
    const rawEgress = rawYaml["egress"] as Record<string, unknown>;
    if (rawEgress["load_dotenv"] !== undefined) {
      if (rawEgress["load_dotenv"] === null || rawEgress["load_dotenv"] === false) {
        egress.load_dotenv = [];
      } else if (Array.isArray(rawEgress["load_dotenv"])) {
        const files: string[] = [];
        for (const item of rawEgress["load_dotenv"]) {
          if (typeof item !== "string" || item.trim() === "") {
            throw new Error("Config 'egress.load_dotenv' entries must be non-empty strings.");
          }
          files.push(item.trim());
        }
        egress.load_dotenv = files;
      } else if (typeof rawEgress["load_dotenv"] === "string") {
        egress.load_dotenv =
          rawEgress["load_dotenv"].trim() === "" ? [] : [rawEgress["load_dotenv"].trim()];
      } else {
        throw new Error("Config 'egress.load_dotenv' must be an array of file paths.");
      }
    }
    if (rawEgress["secrets"] !== undefined) {
      egress.secrets = parseEgressAction(rawEgress["secrets"], "egress.secrets");
    }
    if (rawEgress["pii"] !== undefined) {
      egress.pii = parseEgressAction(rawEgress["pii"], "egress.pii");
    }
    if (rawEgress["reversible_placeholders"] !== undefined) {
      if (typeof rawEgress["reversible_placeholders"] !== "boolean") {
        throw new Error("Config 'egress.reversible_placeholders' must be a boolean.");
      }
      egress.reversible_placeholders = rawEgress["reversible_placeholders"];
    }
  }
  if (overrides.loadDotenv !== undefined) {
    egress.load_dotenv = overrides.loadDotenv.map((p) => p.trim()).filter((p) => p.length > 0);
  }
  if (overrides.egressSecrets !== undefined) {
    egress.secrets = parseEgressAction(overrides.egressSecrets, "--secrets");
  }
  if (overrides.egressPii !== undefined) {
    egress.pii = parseEgressAction(overrides.egressPii, "--pii");
  }
  if (overrides.reversiblePlaceholders !== undefined) {
    egress.reversible_placeholders = overrides.reversiblePlaceholders;
  }
  // Resolve dotenv paths against cwd so relative paths target the project root cleanly.
  egress.load_dotenv = egress.load_dotenv.map((p) => resolve(cwd, p));

  // Receipt config
  const receipt: ReceiptConfig = { ...DEFAULT_CONFIG.receipt };
  if (rawYaml["receipt"] !== undefined && rawYaml["receipt"] !== null) {
    if (typeof rawYaml["receipt"] !== "object" || Array.isArray(rawYaml["receipt"])) {
      throw new Error("Config 'receipt' must be a YAML mapping.");
    }
    const rawReceipt = rawYaml["receipt"] as Record<string, unknown>;
    if (rawReceipt["path"] !== undefined) {
      if (rawReceipt["path"] === null || rawReceipt["path"] === "") {
        receipt.path = null;
      } else if (typeof rawReceipt["path"] === "string") {
        receipt.path = rawReceipt["path"].trim() === "" ? null : rawReceipt["path"].trim();
      } else {
        throw new Error("Config 'receipt.path' must be a string or null.");
      }
    }
    if (rawReceipt["hash_chain"] !== undefined) {
      if (typeof rawReceipt["hash_chain"] !== "boolean") {
        throw new Error("Config 'receipt.hash_chain' must be a boolean.");
      }
      receipt.hash_chain = rawReceipt["hash_chain"];
    }
    if (rawReceipt["otel_endpoint"] !== undefined && rawReceipt["otel_endpoint"] !== null) {
      if (typeof rawReceipt["otel_endpoint"] !== "string") {
        throw new Error("Config 'receipt.otel_endpoint' must be a string.");
      }
      const trimmed = rawReceipt["otel_endpoint"].trim();
      if (trimmed === "") {
        delete receipt.otel_endpoint;
      } else {
        receipt.otel_endpoint = assertValidHttpUrl(trimmed, "receipt.otel_endpoint");
      }
    }
  }
  if (overrides.receiptPath !== undefined) {
    receipt.path =
      overrides.receiptPath === null || overrides.receiptPath.trim() === ""
        ? null
        : overrides.receiptPath.trim();
  }
  if (overrides.receiptHashChain !== undefined) {
    receipt.hash_chain = overrides.receiptHashChain;
  }
  if (overrides.otelEndpoint !== undefined) {
    const trimmed = overrides.otelEndpoint.trim();
    if (trimmed === "") {
      delete receipt.otel_endpoint;
    } else {
      receipt.otel_endpoint = assertValidHttpUrl(trimmed, "--otel-endpoint");
    }
  }
  if (receipt.path !== null) {
    receipt.path = resolve(cwd, receipt.path);
  }

  let pricingFile: string | undefined;
  if (rawYaml["pricing_file"] !== undefined && rawYaml["pricing_file"] !== null) {
    if (typeof rawYaml["pricing_file"] !== "string" || rawYaml["pricing_file"].trim() === "") {
      throw new Error("Config 'pricing_file' must be a non-empty path string.");
    }
    pricingFile = resolve(cwd, rawYaml["pricing_file"].trim());
  }
  if (overrides.pricingFile !== undefined) {
    pricingFile = resolve(cwd, overrides.pricingFile);
  }

  let defaultOutputTokensReserve = DEFAULT_CONFIG.default_output_tokens_reserve;
  if (rawYaml["default_output_tokens_reserve"] !== undefined) {
    defaultOutputTokensReserve = parseOptionalInt(
      rawYaml["default_output_tokens_reserve"],
      "default_output_tokens_reserve",
      1,
      1_000_000,
    );
  }
  if (overrides.defaultOutputTokensReserve !== undefined) {
    defaultOutputTokensReserve = parseOptionalInt(
      overrides.defaultOutputTokensReserve,
      "defaultOutputTokensReserve",
      1,
      1_000_000,
    );
  }

  const quiet = overrides.quiet ?? DEFAULT_CONFIG.quiet;

  return {
    host,
    port,
    allow_non_loopback: allowNonLoopback,
    upstream,
    budgets,
    loop_breaker: loopBreaker,
    egress,
    receipt,
    pricing_file: pricingFile,
    default_output_tokens_reserve: defaultOutputTokensReserve,
    quiet,
  };
}
