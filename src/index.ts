export {
  BurnFuseProxy,
  BURNFUSE_VERSION,
  createBurnFuseProxy,
  type BoundAddress,
  type BurnFuseProxyOptions,
  type KillSwitchSnapshot,
  type ModelSpendStats,
  type RequestAction,
  type RequestTelemetryEvent,
  type SessionStatsSnapshot,
} from "./proxy.js";

export {
  BudgetManager,
  type BudgetManagerOptions,
  type BudgetSnapshot,
  type ReserveAllowedResult,
  type ReserveBlockedResult,
  type ReserveRequest,
  type ReserveResult,
} from "./budget.js";

export { canonicalJson, sha256Hex } from "./canonical.js";

export {
  DEFAULT_CONFIG,
  DEFAULT_UPSTREAMS,
  isLoopbackHost,
  loadConfig,
  type BudgetConfig,
  type BurnFuseConfig,
  type CliConfigOverrides,
  type EgressAction,
  type EgressConfig,
  type LoadConfigOptions,
  type LoopBreakerAction,
  type LoopBreakerConfig,
  type OnExceedAction,
  type ReceiptConfig,
  type UpstreamConfig,
} from "./config.js";

export {
  DotenvSecretStore,
  isTrivialEnvValue,
  parseDotenvContent,
  type DotenvEntry,
} from "./dotenv-loader.js";

export {
  buildProviderBudgetError,
  buildProviderEgressError,
  buildProviderKillSwitchError,
  buildProviderLoopError,
  formatBudgetViolationMessage,
  formatEgressViolationMessage,
  formatKillSwitchMessage,
  formatLoopViolationMessage,
  type BudgetViolation,
  type BudgetViolationKind,
  type EgressViolation,
  type KillSwitchViolation,
  type LoopViolation,
  type ProviderErrorResponse,
} from "./errors.js";

export {
  computeRequestSignature,
  LoopBreaker,
  type LoopBreakerSnapshot,
  type LoopCheckResult,
  type LoopSignatureInput,
} from "./loop-breaker.js";

export {
  buildOtlpTracePayload,
  mapGenAiSystem,
  OtelExporter,
  resolveOtelTracesEndpoint,
  type OtelExporterOptions,
  type OtelExporterSnapshot,
  type OtelSpanInput,
  type OtlpAttributeValue,
  type OtlpExportTraceServiceRequest,
  type OtlpKeyValue,
  type OtlpSpan,
} from "./otel.js";

export {
  PricingCatalog,
  findDefaultPricingPath,
  normalizeModelName,
  type CostCalculation,
  type ModelPrice,
  type PricingLookupResult,
  type PricingTableData,
} from "./pricing.js";

export {
  computeReceiptEventHash,
  formatVerifySummary,
  ReceiptLedger,
  verifyReceiptFile,
  type ReceiptAction,
  type ReceiptEventInput,
  type ReceiptRecord,
  type ReceiptSnapshot,
  type VerifyReceiptResult,
} from "./receipt.js";

export {
  detectWireFormatFromPath,
  joinUpstreamUrl,
  resolveRoute,
  type ResolvedRoute,
  type RouteError,
  type RouteResolution,
} from "./routing.js";

export {
  EgressScrubber,
  isValidBasicAuthToken,
  isValidCpf,
  isValidCreditCard,
  isValidInternationalPhone,
  isValidJwt,
  isValidLuhn,
  isValidSsn,
  PII_PATTERNS,
  PlaceholderVault,
  restorePlaceholdersInJson,
  SECRET_PATTERNS,
  StreamingPlaceholderRestorer,
  type DetectionCategory,
  type EgressScrubberOptions,
  type ScrubMatch,
  type ScrubPayloadResult,
  type ScrubStringResult,
  type ScrubberSnapshot,
} from "./scrubber.js";

export {
  BurnFuseTuiController,
  formatPlainTelemetryLine,
  renderTuiFrame,
  shouldEnableTui,
  stripAnsi,
  type TuiControllerOptions,
  type TuiInputStream,
  type TuiMode,
  type TuiOutputStream,
  type TuiState,
} from "./tui.js";

export {
  buildWrappedEnv,
  executeWrap,
  formatWrapSummary,
  splitWrapArgs,
  WRAP_HELP_TEXT,
  type SplitWrapArgsResult,
  type WrapIo,
  type WrapRunOptions,
} from "./wrap.js";

export * from "./providers/index.js";
