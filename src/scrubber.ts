import type { EgressAction, EgressConfig } from "./config.js";
import { DotenvSecretStore } from "./dotenv-loader.js";
import { formatEgressViolationMessage, type EgressViolation } from "./errors.js";

export type DetectionCategory = "secret" | "pii";

export interface ScrubMatch {
  start: number;
  end: number;
  value: string;
  kind: string;
  category: DetectionCategory;
  priority: number;
}

export interface ScrubStringResult {
  text: string;
  modified: boolean;
  blocked: boolean;
  detectedKinds: string[];
  redactedKinds: string[];
  warnedKinds: string[];
}

export interface ScrubPayloadResult {
  body: Buffer;
  modified: boolean;
  blocked: boolean;
  /** Deduplicated sorted list of all detected kinds (never raw secret values). */
  detectedKinds: string[];
  /** Deduplicated sorted list of redacted kinds (non-empty when action === "redacted"). */
  redactedKinds: string[];
  /** Deduplicated sorted list of warned kinds (non-empty when warn mode triggered). */
  warnedKinds: string[];
  violation?: EgressViolation;
}

export interface ScrubberSnapshot {
  secretsAction: EgressAction;
  piiAction: EgressAction;
  reversiblePlaceholders: boolean;
  dotenvEntriesLoaded: number;
  redactedRequests: number;
  blockedRequests: number;
  warnedRequests: number;
}

interface PatternSpec {
  kind: string;
  category: DetectionCategory;
  regex: RegExp;
  /** Capture group index holding the secret value to replace (0 = entire match). */
  groupIndex?: number;
  validate?: (value: string, fullMatch: string, input: string, matchEnd: number) => boolean;
}

const CODE_FILE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "pyc",
  "go",
  "rs",
  "rb",
  "java",
  "kt",
  "swift",
  "cpp",
  "hpp",
  "cs",
  "php",
  "md",
  "txt",
  "json",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "lock",
  "css",
  "scss",
  "less",
  "html",
  "htm",
  "xml",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "ico",
  "pdf",
  "zip",
  "tar",
  "gz",
  "wasm",
  "map",
  "sql",
  "env",
  "log",
  "bak",
  "tmp",
  "csv",
  "tsv",
  "proto",
  "graphql",
]);

function decodeBase64UrlToUtf8(segment: string): string | null {
  try {
    const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (normalized.length % 4)) % 4;
    const padded = normalized + "=".repeat(padLen);
    return Buffer.from(padded, "base64").toString("utf8");
  } catch {
    return null;
  }
}

export function isValidJwt(token: string): boolean {
  const parts = token.split(".");
  if (parts.length !== 3) {
    return false;
  }
  const [headerSeg, payloadSeg, sigSeg] = parts;
  if (!headerSeg || !payloadSeg || !sigSeg || sigSeg.length < 16) {
    return false;
  }

  const headerText = decodeBase64UrlToUtf8(headerSeg);
  const payloadText = decodeBase64UrlToUtf8(payloadSeg);
  if (!headerText || !payloadText) {
    return false;
  }

  try {
    const header: unknown = JSON.parse(headerText);
    const payload: unknown = JSON.parse(payloadText);
    if (!header || typeof header !== "object" || Array.isArray(header)) {
      return false;
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return false;
    }
    const headerObj = header as Record<string, unknown>;
    return typeof headerObj["alg"] === "string" || typeof headerObj["typ"] === "string";
  } catch {
    return false;
  }
}

export function isValidBasicAuthToken(token: string): boolean {
  if (token.length < 12) {
    return false;
  }
  try {
    const buf = Buffer.from(token, "base64");
    // Ensure round-trip base64 validity (reject plain English words).
    if (buf.toString("base64").replace(/=+$/, "") !== token.replace(/=+$/, "")) {
      return false;
    }
    const decoded = buf.toString("utf8");
    // Must be printable ASCII containing `user:pass` with non-empty user and password.
    if (!/^[\x20-\x7E]+$/.test(decoded)) {
      return false;
    }
    const colon = decoded.indexOf(":");
    return colon > 0 && colon < decoded.length - 1;
  } catch {
    return false;
  }
}

function isLikelyBearerToken(token: string): boolean {
  if (token.length < 20) {
    return false;
  }
  if (token.startsWith("${") || token.startsWith("<")) {
    return false;
  }
  const hasDigit = /\d/.test(token);
  const hasUpper = /[A-Z]/.test(token);
  const hasLower = /[a-z]/.test(token);
  const hasTokenPunct = /[+/_=.-]/.test(token);
  // Require digits or mixed case + token punctuation to avoid matching prose identifiers.
  if (hasDigit) {
    return true;
  }
  return hasUpper && hasLower && hasTokenPunct;
}

function isValidAwsSecretValue(value: string): boolean {
  if (value.length !== 40) {
    return false;
  }
  if (/^(.)\1+$/.test(value)) {
    return false;
  }
  if (/^https?/i.test(value)) {
    return false;
  }
  const hasLetter = /[A-Za-z]/.test(value);
  const hasDigitOrSymbol = /[0-9/+=]/.test(value);
  return hasLetter && hasDigitOrSymbol;
}

function isValidConnectionString(value: string): boolean {
  // Extract credentials portion between `://` and `@` to skip template variables like `${DB_PASS}`.
  const schemeEnd = value.indexOf("://");
  if (schemeEnd === -1) {
    return false;
  }
  const rest = value.slice(schemeEnd + 3);
  const atIndex = rest.indexOf("@");
  if (atIndex === -1) {
    return false;
  }
  const userInfo = rest.slice(0, atIndex);
  if (userInfo.includes("${") || userInfo.includes("{{") || userInfo.includes("<") || userInfo.includes(">")) {
    return false;
  }
  const colonIndex = userInfo.indexOf(":");
  if (colonIndex <= 0) {
    return false;
  }
  const password = userInfo.slice(colonIndex + 1);
  return password.length >= 3;
}

/**
 * Validates a credit card number using the Luhn mod-10 checksum algorithm.
 */
export function isValidLuhn(rawDigits: string): boolean {
  const digits = rawDigits.replace(/\D/g, "");
  if (digits.length < 13 || digits.length > 19) {
    return false;
  }
  if (/^(\d)\1+$/.test(digits)) {
    return false;
  }

  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = digits.charCodeAt(i) - 48;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) {
        digit -= 9;
      }
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function isValidCardNetwork(digits: string): boolean {
  const len = digits.length;
  // Visa
  if (digits.startsWith("4") && (len === 13 || len === 16 || len === 19)) {
    return true;
  }
  // Mastercard: 51-55 or 2221-2720
  const p2 = Number(digits.slice(0, 2));
  const p4 = Number(digits.slice(0, 4));
  const p6 = Number(digits.slice(0, 6));
  if (len === 16 && ((p2 >= 51 && p2 <= 55) || (p4 >= 2221 && p4 <= 2720))) {
    return true;
  }
  // American Express: 34, 37
  if (len === 15 && (p2 === 34 || p2 === 37)) {
    return true;
  }
  // Discover: 6011, 65, 644-649, 622126-622925
  const p3 = Number(digits.slice(0, 3));
  if (
    (len === 16 || len === 19) &&
    (p4 === 6011 || p2 === 65 || (p3 >= 644 && p3 <= 649) || (p6 >= 622126 && p6 <= 622925))
  ) {
    return true;
  }
  // Diners Club: 300-305, 36, 38, 39
  if ((len === 14 || len === 16) && ((p3 >= 300 && p3 <= 305) || p2 === 36 || p2 === 38 || p2 === 39)) {
    return true;
  }
  // JCB: 3528-3589
  if (len >= 16 && len <= 19 && p4 >= 3528 && p4 <= 3589) {
    return true;
  }
  // UnionPay: 62
  if (len >= 16 && len <= 19 && p2 === 62) {
    return true;
  }
  // Maestro specific prefixes
  if (
    len >= 13 &&
    len <= 19 &&
    (p4 === 5018 ||
      p4 === 5020 ||
      p4 === 5038 ||
      p4 === 5893 ||
      p4 === 6304 ||
      p4 === 6759 ||
      p4 === 6761 ||
      p4 === 6762 ||
      p4 === 6763)
  ) {
    return true;
  }
  return false;
}

export function isValidCreditCard(raw: string): boolean {
  const digits = raw.replace(/\D/g, "");
  return isValidCardNetwork(digits) && isValidLuhn(digits);
}

/**
 * Validates US Social Security Number format according to SSA area/group/serial rules.
 */
export function isValidSsn(raw: string): boolean {
  const match = /^(\d{3})-(\d{2})-(\d{4})$/.exec(raw);
  if (!match) {
    return false;
  }
  const area = Number(match[1]);
  const group = Number(match[2]);
  const serial = Number(match[3]);

  if (area === 0 || area === 666 || area >= 900) {
    return false;
  }
  if (group === 0 || serial === 0) {
    return false;
  }
  return true;
}

/**
 * Validates a Brazilian CPF using the official Receita Federal Mod-11 check digits (DV),
 * rejecting repeated-digit sequences such as 111.111.111-11.
 */
export function isValidCpf(raw: string): boolean {
  const digits = raw.replace(/\D/g, "");
  if (digits.length !== 11) {
    return false;
  }
  if (/^(\d)\1{10}$/.test(digits)) {
    return false;
  }

  let sum1 = 0;
  for (let i = 0; i < 9; i += 1) {
    sum1 += (digits.charCodeAt(i) - 48) * (10 - i);
  }
  let dv1 = (sum1 * 10) % 11;
  if (dv1 === 10) {
    dv1 = 0;
  }
  if (dv1 !== digits.charCodeAt(9) - 48) {
    return false;
  }

  let sum2 = 0;
  for (let i = 0; i < 10; i += 1) {
    sum2 += (digits.charCodeAt(i) - 48) * (11 - i);
  }
  let dv2 = (sum2 * 10) % 11;
  if (dv2 === 10) {
    dv2 = 0;
  }
  return dv2 === digits.charCodeAt(10) - 48;
}

export function isValidInternationalPhone(raw: string): boolean {
  if (!/^\+[1-9]/.test(raw)) {
    return false;
  }
  // Reject ISO-like dates with leading `+`.
  if (/^\+\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return false;
  }
  // Validate balanced parentheses if present.
  const openCount = (raw.match(/\(/g) ?? []).length;
  const closeCount = (raw.match(/\)/g) ?? []).length;
  if (openCount !== closeCount || openCount > 1) {
    return false;
  }
  if (openCount === 1 && raw.indexOf("(") > raw.indexOf(")")) {
    return false;
  }

  const digits = raw.replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15) {
    return false;
  }
  if (/^(\d)\1+$/.test(digits)) {
    return false;
  }
  return true;
}

function isValidEmailCandidate(value: string, input: string, matchEnd: number): boolean {
  // Skip git SSH remotes like `git@github.com:org/repo.git`.
  if (input[matchEnd] === ":" && /[A-Za-z0-9_./-]/.test(input[matchEnd + 1] ?? "")) {
    return false;
  }
  if (value.includes("..")) {
    return false;
  }
  const atIdx = value.lastIndexOf("@");
  if (atIdx <= 0) {
    return false;
  }
  const domain = value.slice(atIdx + 1).toLowerCase();
  const lastDot = domain.lastIndexOf(".");
  if (lastDot === -1) {
    return false;
  }
  const tld = domain.slice(lastDot + 1);
  if (CODE_FILE_EXTENSIONS.has(tld)) {
    return false;
  }
  return true;
}

/**
 * 23 high-precision secret patterns designed for zero false positives on normal code.
 */
export const SECRET_PATTERNS: readonly PatternSpec[] = [
  {
    kind: "secret:pem_private_key",
    category: "secret",
    regex:
      /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----(?:[\s\S]*?-----END (?:[A-Z0-9]+ )?PRIVATE KEY-----|[\r\n]+[A-Za-z0-9+/=\r\n]{40,})/g,
  },
  {
    kind: "secret:slack_webhook",
    category: "secret",
    regex: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{8,}\/B[A-Z0-9]{8,}\/[A-Za-z0-9]{20,}/g,
  },
  {
    kind: "secret:connection_string",
    category: "secret",
    regex:
      /\b(?:postgres|postgresql|mongodb(?:\+srv)?|redis|rediss|mysql|mariadb|amqp|amqps):\/\/[^/\s:@"'`<>]+:[^/\s@"'`<>]{3,}@[^\s"'`<>]+/gi,
    validate: (val) => isValidConnectionString(val),
  },
  {
    kind: "secret:aws_access_key_id",
    category: "secret",
    regex: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
  },
  {
    kind: "secret:aws_secret_access_key",
    category: "secret",
    regex:
      /(?:aws_secret_access_key|aws_secret_key|awsSecretAccessKey)\b["']?\s*[:=]\s*["']?([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=])/gi,
    groupIndex: 1,
    validate: (val) => isValidAwsSecretValue(val),
  },
  {
    kind: "secret:github_pat",
    category: "secret",
    regex: /\bgithub_pat_[A-Za-z0-9_]{20,255}\b/g,
  },
  {
    kind: "secret:github_token",
    category: "secret",
    regex: /\bgh[pousr]_[A-Za-z0-9_]{36,251}\b/g,
  },
  {
    kind: "secret:anthropic_api_key",
    category: "secret",
    regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    kind: "secret:openai_api_key",
    category: "secret",
    regex:
      /\bsk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|(?!ant-)[A-Za-z0-9]{20,}T3BlbkFJ[A-Za-z0-9]{20,}|(?!ant-)[A-Za-z0-9]{32,})\b/g,
  },
  {
    kind: "secret:stripe_live_key",
    category: "secret",
    regex: /\b[sr]k_live_[A-Za-z0-9]{16,}\b/g,
  },
  {
    kind: "secret:stripe_webhook_secret",
    category: "secret",
    regex: /\bwhsec_[A-Za-z0-9]{24,}\b/g,
  },
  {
    kind: "secret:google_api_key",
    category: "secret",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    kind: "secret:slack_token",
    category: "secret",
    regex: /\bxox[bpars]-[0-9]{8,}-[A-Za-z0-9-]{10,}\b/g,
  },
  {
    kind: "secret:sendgrid_api_key",
    category: "secret",
    regex: /\bSG\.[A-Za-z0-9_-]{16,32}\.[A-Za-z0-9_-]{32,64}\b/g,
  },
  {
    kind: "secret:twilio_api_key",
    category: "secret",
    regex: /\bSK[0-9a-f]{32}\b/g,
  },
  {
    kind: "secret:twilio_auth_token",
    category: "secret",
    regex: /(?:twilio_auth_token|twilioAuthToken)\b["']?\s*[:=]\s*["']?([0-9a-f]{32})(?![0-9a-f])/gi,
    groupIndex: 1,
  },
  {
    kind: "secret:npm_token",
    category: "secret",
    regex: /\bnpm_[A-Za-z0-9_-]{24,}\b/g,
  },
  {
    kind: "secret:digitalocean_token",
    category: "secret",
    regex: /\bdo[opr]_v1_[0-9a-f]{64}\b/g,
  },
  {
    kind: "secret:linear_api_key",
    category: "secret",
    regex: /\blin_api_[A-Za-z0-9]{32,64}\b/g,
  },
  {
    kind: "secret:cloudflare_api_token",
    category: "secret",
    regex:
      /(?:cloudflare_api_token|cloudflareApiToken|cf_api_token|cfApiToken)\b["']?\s*[:=]\s*["']?([A-Za-z0-9_-]{40})(?![A-Za-z0-9_-])/gi,
    groupIndex: 1,
  },
  {
    kind: "secret:vercel_token",
    category: "secret",
    regex:
      /(?:vercel_token|vercelToken|vercel_api_token|vercelApiToken)\b["']?\s*[:=]\s*["']?([A-Za-z0-9_-]{24,64})(?![A-Za-z0-9_-])/gi,
    groupIndex: 1,
  },
  {
    kind: "secret:pypi_token",
    category: "secret",
    regex: /\bpypi-[A-Za-z0-9_-]{32,}\b/g,
  },
  {
    kind: "secret:gitlab_pat",
    category: "secret",
    regex: /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    kind: "secret:huggingface_token",
    category: "secret",
    regex: /\bhf_[A-Za-z0-9]{30,}\b/g,
  },
  {
    kind: "secret:supabase_token",
    category: "secret",
    regex: /\bsbp_[0-9a-f]{40}\b/g,
  },
  {
    kind: "secret:jwt",
    category: "secret",
    regex: /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{16,}\b/g,
    validate: (val) => isValidJwt(val),
  },
  {
    kind: "secret:bearer_token",
    category: "secret",
    regex: /\bBearer\s+([A-Za-z0-9._~+/=-]{20,})(?![A-Za-z0-9._~+/=-])/g,
    groupIndex: 1,
    validate: (val) => isLikelyBearerToken(val),
  },
  {
    kind: "secret:basic_auth",
    category: "secret",
    regex: /\bBasic\s+([A-Za-z0-9+/]{12,}={0,2})(?![A-Za-z0-9+/=])/g,
    groupIndex: 1,
    validate: (val) => isValidBasicAuthToken(val),
  },
];

export const PII_PATTERNS: readonly PatternSpec[] = [
  {
    kind: "pii:email",
    category: "pii",
    regex:
      /(?<![A-Za-z0-9._%+-])[A-Za-z0-9][A-Za-z0-9._%+-]{0,63}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,24}(?![A-Za-z0-9.-])/g,
    validate: (val, _full, input, end) => isValidEmailCandidate(val, input, end),
  },
  {
    kind: "pii:credit_card",
    category: "pii",
    regex:
      /(?<![A-Za-z0-9._/-])(?:\d{4}([ -])\d{4}\1\d{4}\1\d{4}(?:\1\d{3})?|\d{4}([ -])\d{6}\2\d{4,5}|\d{13,19})(?![A-Za-z0-9._/-])/g,
    validate: (val) => isValidCreditCard(val),
  },
  {
    kind: "pii:cpf",
    category: "pii",
    regex: /(?<![A-Za-z0-9._/-])(\d{3}\.\d{3}\.\d{3}-\d{2})(?![A-Za-z0-9._/-])/g,
    groupIndex: 1,
    validate: (val) => isValidCpf(val),
  },
  {
    kind: "pii:cpf",
    category: "pii",
    regex: /(?:\bcpf\b["']?\s*[:=]\s*["']?)(\d{11})(?!\d)/gi,
    groupIndex: 1,
    validate: (val) => isValidCpf(val),
  },
  {
    kind: "pii:ssn",
    category: "pii",
    regex: /(?<![A-Za-z0-9._/-])(\d{3}-\d{2}-\d{4})(?![A-Za-z0-9._/-])/g,
    groupIndex: 1,
    validate: (val) => isValidSsn(val),
  },
  {
    kind: "pii:phone",
    category: "pii",
    regex:
      /(?<![A-Za-z0-9+._/-])\+[1-9]\d{0,2}(?:[\s-]?\(?\d{2,4}\)?)(?:[\s-]?\d{2,4}){1,4}(?![A-Za-z0-9._/-])/g,
    validate: (val) => isValidInternationalPhone(val),
  },
];

const PLACEHOLDER_REGEX = /\[\[BF_(?:SECRET|PII)_\d{2,}\]\]/g;
const MAX_PLACEHOLDER_PREFIX_SCAN = 26;
const PARTIAL_PLACEHOLDER_REGEX =
  /^\[\[BF_(?:S(?:E(?:C(?:R(?:E(?:T(?:_(?:\d+\]?)?)?)?)?)?)?)?|P(?:I(?:I(?:_(?:\d+\]?)?)?)?)?)$/;

function isPartialPlaceholderPrefix(tail: string): boolean {
  if (
    tail === "[" ||
    tail === "[[" ||
    tail === "[[B" ||
    tail === "[[BF" ||
    tail === "[[BF_"
  ) {
    return true;
  }
  return PARTIAL_PLACEHOLDER_REGEX.test(tail);
}

function jsonEscapeStringContent(raw: string): string {
  // Slice surrounding quotes produced by JSON.stringify.
  return JSON.stringify(raw).slice(1, -1);
}

/**
 * Volatile in-memory mapping between raw sensitive values and deterministic per-session
 * placeholders (`[[BF_SECRET_01]]` / `[[BF_PII_01]]`). Never persisted to disk or receipts.
 */
export class PlaceholderVault {
  private readonly rawToPlaceholder = new Map<string, string>();
  private readonly placeholderToRaw = new Map<string, string>();
  private secretSeq = 0;
  private piiSeq = 0;

  getOrCreate(rawValue: string, category: DetectionCategory): string {
    const existing = this.rawToPlaceholder.get(rawValue);
    if (existing !== undefined) {
      return existing;
    }

    let placeholder: string;
    if (category === "pii") {
      this.piiSeq += 1;
      placeholder = `[[BF_PII_${String(this.piiSeq).padStart(2, "0")}]]`;
    } else {
      this.secretSeq += 1;
      placeholder = `[[BF_SECRET_${String(this.secretSeq).padStart(2, "0")}]]`;
    }

    this.rawToPlaceholder.set(rawValue, placeholder);
    this.placeholderToRaw.set(placeholder, rawValue);
    return placeholder;
  }

  lookup(placeholder: string): string | undefined {
    return this.placeholderToRaw.get(placeholder);
  }

  hasEntries(): boolean {
    return this.placeholderToRaw.size > 0;
  }

  size(): number {
    return this.placeholderToRaw.size;
  }

  clear(): void {
    this.rawToPlaceholder.clear();
    this.placeholderToRaw.clear();
    this.secretSeq = 0;
    this.piiSeq = 0;
  }
}

function restoreInJsonValue(value: unknown, vault: PlaceholderVault): unknown {
  if (typeof value === "string") {
    if (!value.includes("[[BF_")) {
      return value;
    }
    return value.replace(PLACEHOLDER_REGEX, (match) => vault.lookup(match) ?? match);
  }
  if (Array.isArray(value)) {
    return value.map((item) => restoreInJsonValue(item, vault));
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = restoreInJsonValue(v, vault);
    }
    return out;
  }
  return value;
}

/**
 * Restores placeholders inside a buffered JSON response while guaranteeing valid JSON
 * escaping even when restored secrets contain quotes, backslashes, or multiline PEM keys.
 */
export function restorePlaceholdersInJson(bodyText: string, vault: PlaceholderVault): string {
  if (!vault.hasEntries() || !bodyText.includes("[[BF_")) {
    return bodyText;
  }
  try {
    const parsed: unknown = JSON.parse(bodyText);
    const restored = restoreInJsonValue(parsed, vault);
    return JSON.stringify(restored);
  } catch {
    return bodyText.replace(PLACEHOLDER_REGEX, (match) => vault.lookup(match) ?? match);
  }
}

/**
 * Chunk-safe streaming placeholder restorer for SSE and chunked HTTP streams.
 * Emits normal text immediately with zero buffering; holds only a tiny trailing prefix
 * (<= 26 chars) if a chunk ends mid-placeholder (e.g. `[[BF_SE` | `CRET_01]]`).
 */
export class StreamingPlaceholderRestorer {
  private readonly vault: PlaceholderVault;
  private readonly isSse: boolean;
  private pending = "";
  private linePrefix = "";

  constructor(vault: PlaceholderVault, isSse = true) {
    this.vault = vault;
    this.isSse = isSse;
  }

  push(chunk: string): string {
    if (chunk.length === 0) {
      return "";
    }

    const data = this.pending + chunk;
    this.pending = "";

    const scanStart = Math.max(0, data.length - MAX_PLACEHOLDER_PREFIX_SCAN);
    let splitAt = data.length;

    for (let i = scanStart; i < data.length; i += 1) {
      if (data.charCodeAt(i) === 91 /* '[' */) {
        const tail = data.slice(i);
        if (isPartialPlaceholderPrefix(tail)) {
          splitAt = i;
          break;
        }
      }
    }

    const safePart = data.slice(0, splitAt);
    this.pending = data.slice(splitAt);

    return this.transformSegment(safePart);
  }

  finish(): string {
    if (this.pending.length === 0) {
      return "";
    }
    const tail = this.pending;
    this.pending = "";
    return this.transformSegment(tail);
  }

  private isCurrentLineJson(): boolean {
    const trimmed = this.linePrefix.trimStart();
    if (this.isSse) {
      if (trimmed.startsWith("data:")) {
        const afterData = trimmed.slice(5).trimStart();
        return afterData.startsWith("{") || afterData.startsWith("[");
      }
      return false;
    }
    return trimmed.startsWith("{") || trimmed.startsWith("[");
  }

  private updateLinePrefix(text: string): void {
    const lastNewline = text.lastIndexOf("\n");
    if (lastNewline !== -1) {
      this.linePrefix = text.slice(lastNewline + 1, lastNewline + 65);
    } else if (this.linePrefix.length < 64) {
      this.linePrefix += text.slice(0, 64 - this.linePrefix.length);
    }
  }

  private transformSegment(segment: string): string {
    if (segment.length === 0) {
      return "";
    }
    if (!segment.includes("[[BF_")) {
      this.updateLinePrefix(segment);
      return segment;
    }

    // Process line-by-line within the segment so JSON-escaping context stays exact across SSE lines.
    const lines = segment.split("\n");
    const outParts: string[] = [];

    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx]!;
      if (idx > 0) {
        this.linePrefix = "";
      }
      this.updateLinePrefix(line);

      if (line.includes("[[BF_")) {
        const shouldJsonEscape = this.isCurrentLineJson();
        outParts.push(
          line.replace(PLACEHOLDER_REGEX, (match) => {
            const raw = this.vault.lookup(match);
            if (raw === undefined) {
              return match;
            }
            return shouldJsonEscape ? jsonEscapeStringContent(raw) : raw;
          }),
        );
      } else {
        outParts.push(line);
      }
    }

    return outParts.join("\n");
  }
}

function runPatternSpec(spec: PatternSpec, input: string, priority: number, out: ScrubMatch[]): void {
  const flags = spec.regex.flags.includes("g") ? spec.regex.flags : `${spec.regex.flags}g`;
  const re = new RegExp(spec.regex.source, flags);

  let match: RegExpExecArray | null;
  while ((match = re.exec(input)) !== null) {
    const fullMatch = match[0];
    if (fullMatch.length === 0) {
      re.lastIndex += 1;
      continue;
    }

    const groupIdx = spec.groupIndex ?? 0;
    const captured = groupIdx === 0 ? fullMatch : match[groupIdx];
    if (!captured || captured.length === 0) {
      continue;
    }

    let start = match.index;
    if (groupIdx > 0) {
      const offsetInFull = fullMatch.indexOf(captured);
      if (offsetInFull === -1) {
        continue;
      }
      start = match.index + offsetInFull;
    }
    const end = start + captured.length;

    if (spec.validate && !spec.validate(captured, fullMatch, input, end)) {
      continue;
    }

    out.push({
      start,
      end,
      value: captured,
      kind: spec.kind,
      category: spec.category,
      priority,
    });
  }
}

function resolveNonOverlappingMatches(candidates: ScrubMatch[]): ScrubMatch[] {
  if (candidates.length <= 1) {
    return candidates;
  }

  // Sort by priority ascending (1 = dotenv, 2 = secret regex, 3 = PII),
  // then longest span first, then earliest start.
  const ordered = [...candidates].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    const lenDiff = b.end - b.start - (a.end - a.start);
    if (lenDiff !== 0) return lenDiff;
    return a.start - b.start;
  });

  const accepted: ScrubMatch[] = [];
  for (const cand of ordered) {
    let overlaps = false;
    for (const existing of accepted) {
      if (cand.start < existing.end && cand.end > existing.start) {
        overlaps = true;
        break;
      }
    }
    if (!overlaps) {
      accepted.push(cand);
    }
  }

  return accepted.sort((a, b) => a.start - b.start);
}

export interface EgressScrubberOptions {
  baseDir?: string;
  vault?: PlaceholderVault;
}

/**
 * Deterministic pre-egress DLP scrubber supporting `.env` literal matching,
 * high-precision secret patterns, validated PII detection, and optional
 * volatile reversible placeholders.
 */
export class EgressScrubber {
  private readonly config: EgressConfig;
  private readonly dotenvStore: DotenvSecretStore;
  readonly vault: PlaceholderVault;
  private redactedRequests = 0;
  private blockedRequests = 0;
  private warnedRequests = 0;

  constructor(config: EgressConfig, options: EgressScrubberOptions = {}) {
    this.config = {
      ...config,
      load_dotenv: [...config.load_dotenv],
    };
    this.dotenvStore = new DotenvSecretStore(this.config.load_dotenv, options.baseDir);
    this.vault = options.vault ?? new PlaceholderVault();
  }

  isReversibleEnabled(): boolean {
    return this.config.reversible_placeholders;
  }

  reloadDotenv(): void {
    this.dotenvStore.reload();
  }

  refreshDotenvIfChanged(): boolean {
    return this.dotenvStore.refreshIfChanged();
  }

  /**
   * Scans a single string and returns all non-overlapping secret and PII matches
   * according to configured actions (without modifying any request counters).
   */
  scanString(input: string): ScrubMatch[] {
    if (input.length === 0) {
      return [];
    }
    if (this.config.secrets === "off" && this.config.pii === "off") {
      return [];
    }

    const candidates: ScrubMatch[] = [];

    if (this.config.secrets !== "off") {
      // Priority 1: Exact `.env` literal matches (entries pre-sorted longest-first).
      for (const entry of this.dotenvStore.getEntries()) {
        if (entry.value.length > input.length) {
          continue;
        }
        let searchFrom = 0;
        while (searchFrom < input.length) {
          const foundIdx = input.indexOf(entry.value, searchFrom);
          if (foundIdx === -1) {
            break;
          }
          candidates.push({
            start: foundIdx,
            end: foundIdx + entry.value.length,
            value: entry.value,
            kind: `dotenv:${entry.key}`,
            category: "secret",
            priority: 1,
          });
          searchFrom = foundIdx + entry.value.length;
        }
      }

      // Priority 2: High-precision secret patterns.
      for (const spec of SECRET_PATTERNS) {
        runPatternSpec(spec, input, 2, candidates);
      }
    }

    if (this.config.pii !== "off") {
      // Priority 3: Deterministic validated PII patterns.
      for (const spec of PII_PATTERNS) {
        runPatternSpec(spec, input, 3, candidates);
      }
    }

    return resolveNonOverlappingMatches(candidates);
  }

  /**
   * Scrubs a single text string according to configured `secrets` and `pii` actions.
   */
  scrubString(input: string): ScrubStringResult {
    const matches = this.scanString(input);
    if (matches.length === 0) {
      return {
        text: input,
        modified: false,
        blocked: false,
        detectedKinds: [],
        redactedKinds: [],
        warnedKinds: [],
      };
    }

    const detectedKinds = new Set<string>();
    const redactedKinds = new Set<string>();
    const warnedKinds = new Set<string>();
    let blocked = false;

    for (const m of matches) {
      detectedKinds.add(m.kind);
      const action = m.category === "secret" ? this.config.secrets : this.config.pii;
      if (action === "block") {
        blocked = true;
      } else if (action === "warn") {
        warnedKinds.add(m.kind);
      }
    }

    if (blocked) {
      return {
        text: input,
        modified: false,
        blocked: true,
        detectedKinds: Array.from(detectedKinds).sort(),
        redactedKinds: [],
        warnedKinds: Array.from(warnedKinds).sort(),
      };
    }

    let modified = false;
    const pieces: string[] = [];
    let cursor = 0;

    for (const m of matches) {
      const action = m.category === "secret" ? this.config.secrets : this.config.pii;
      if (action === "redact") {
        redactedKinds.add(m.kind);
        pieces.push(input.slice(cursor, m.start));
        const replacement = this.config.reversible_placeholders
          ? this.vault.getOrCreate(m.value, m.category)
          : `[REDACTED:${m.kind}]`;
        pieces.push(replacement);
        cursor = m.end;
        modified = true;
      }
    }

    const text = modified ? pieces.join("") + input.slice(cursor) : input;

    return {
      text,
      modified,
      blocked,
      detectedKinds: Array.from(detectedKinds).sort(),
      redactedKinds: Array.from(redactedKinds).sort(),
      warnedKinds: Array.from(warnedKinds).sort(),
    };
  }

  /**
   * Scrubs an outgoing HTTP request payload (JSON-aware so all JSON escaping stays valid;
   * falls back to plain UTF-8 scrubbing if non-JSON).
   */
  scrubPayload(rawBody: Buffer): ScrubPayloadResult {
    if (rawBody.byteLength === 0 || (this.config.secrets === "off" && this.config.pii === "off")) {
      return {
        body: rawBody,
        modified: false,
        blocked: false,
        detectedKinds: [],
        redactedKinds: [],
        warnedKinds: [],
      };
    }

    // Automatically reload `.env*` files if modified on disk.
    this.dotenvStore.refreshIfChanged();

    const detectedKinds = new Set<string>();
    const redactedKinds = new Set<string>();
    const warnedKinds = new Set<string>();
    let blocked = false;
    let modified = false;

    const visitValue = (value: unknown): unknown => {
      if (typeof value === "string") {
        const res = this.scrubString(value);
        for (const k of res.detectedKinds) detectedKinds.add(k);
        for (const k of res.redactedKinds) redactedKinds.add(k);
        for (const k of res.warnedKinds) warnedKinds.add(k);
        if (res.blocked) blocked = true;
        if (res.modified) modified = true;
        return res.text;
      }
      if (Array.isArray(value)) {
        return value.map(visitValue);
      }
      if (value && typeof value === "object") {
        const obj = value as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(obj)) {
          out[k] = visitValue(v);
        }
        return out;
      }
      return value;
    };

    const bodyText = rawBody.toString("utf8");
    let outboundBody = rawBody;

    try {
      const parsed: unknown = JSON.parse(bodyText);
      const scrubbed = visitValue(parsed);
      if (modified && !blocked) {
        outboundBody = Buffer.from(JSON.stringify(scrubbed), "utf8");
      }
    } catch {
      const res = this.scrubString(bodyText);
      for (const k of res.detectedKinds) detectedKinds.add(k);
      for (const k of res.redactedKinds) redactedKinds.add(k);
      for (const k of res.warnedKinds) warnedKinds.add(k);
      blocked = res.blocked;
      modified = res.modified;
      if (modified && !blocked) {
        outboundBody = Buffer.from(res.text, "utf8");
      }
    }

    const sortedDetected = Array.from(detectedKinds).sort();
    const sortedRedacted = Array.from(redactedKinds).sort();
    const sortedWarned = Array.from(warnedKinds).sort();

    if (blocked) {
      this.blockedRequests += 1;
      const violation: EgressViolation = {
        kinds: sortedDetected,
        message: formatEgressViolationMessage(sortedDetected),
      };
      return {
        body: rawBody,
        modified: false,
        blocked: true,
        detectedKinds: sortedDetected,
        redactedKinds: sortedDetected,
        warnedKinds: sortedWarned,
        violation,
      };
    }

    if (modified) {
      this.redactedRequests += 1;
    } else if (sortedWarned.length > 0) {
      this.warnedRequests += 1;
    }

    return {
      body: outboundBody,
      modified,
      blocked: false,
      detectedKinds: sortedDetected,
      redactedKinds: sortedRedacted,
      warnedKinds: sortedWarned,
    };
  }

  getSnapshot(): ScrubberSnapshot {
    return {
      secretsAction: this.config.secrets,
      piiAction: this.config.pii,
      reversiblePlaceholders: this.config.reversible_placeholders,
      dotenvEntriesLoaded: this.dotenvStore.size(),
      redactedRequests: this.redactedRequests,
      blockedRequests: this.blockedRequests,
      warnedRequests: this.warnedRequests,
    };
  }

  close(): void {
    this.dotenvStore.close();
    this.vault.clear();
  }
}
