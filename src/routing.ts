import type { UpstreamConfig } from "./config.js";
import type { ProviderId, WireFormat } from "./providers/types.js";

export interface ResolvedRoute {
  provider: ProviderId;
  wireFormat: WireFormat;
  upstreamUrl: string;
  upstreamPath: string;
}

export interface RouteError {
  statusCode: number;
  message: string;
}

export type RouteResolution =
  | { ok: true; route: ResolvedRoute }
  | { ok: false; error: RouteError };

/**
 * Joins an upstream base URL with a relative request path and query string,
 * deduplicating overlapping leading segments such as `/v1` when chaining
 * into gateways like OmniRoute (`http://127.0.0.1:20128/v1`).
 */
export function joinUpstreamUrl(baseUrl: string, requestPath: string, search: string): string {
  const base = new URL(baseUrl);
  const basePath = base.pathname.replace(/\/+$/, "");
  let normalizedPath = requestPath.startsWith("/") ? requestPath : `/${requestPath}`;

  if (basePath.length > 0 && basePath !== "/") {
    if (normalizedPath === basePath) {
      normalizedPath = "";
    } else if (normalizedPath.startsWith(`${basePath}/`)) {
      normalizedPath = normalizedPath.slice(basePath.length);
    }
  }

  const combinedPath = `${basePath}${normalizedPath}` || "/";
  const target = new URL(base.origin);
  target.pathname = combinedPath;
  target.search = search;
  return target.toString();
}

export function detectWireFormatFromPath(pathname: string): WireFormat {
  if (/^\/model\/[^/]+\/(?:invoke|invoke-with-response-stream|converse|converse-stream)(?:\/|$)/.test(pathname)) {
    return "bedrock";
  }

  if (
    pathname.includes(":generateContent") ||
    pathname.includes(":streamGenerateContent") ||
    pathname.startsWith("/v1beta/models/") ||
    pathname.startsWith("/v1/models/")
  ) {
    return "gemini";
  }

  if (pathname.endsWith("/messages") || pathname.includes("/messages/")) {
    return "anthropic";
  }

  return "openai";
}

const MAX_PERCENT_DECODE_PASSES = 32;

const AZURE_UPSTREAM_REQUIRED_ERROR: RouteError = {
  statusCode: 400,
  message:
    "Azure OpenAI deployment routes (/openai/deployments/...) require --upstream https://<resource>.openai.azure.com",
};

function isSpaceOrControl(code: number): boolean {
  return code <= 0x20 || code === 0x7f || code === 0xa0;
}

function trimSpaceAndControl(input: string): string {
  let start = 0;
  let end = input.length;
  while (start < end && isSpaceOrControl(input.charCodeAt(start))) {
    start += 1;
  }
  while (end > start && isSpaceOrControl(input.charCodeAt(end - 1))) {
    end -= 1;
  }
  return start === 0 && end === input.length ? input : input.slice(start, end);
}

function truncateAtSegmentDelimiter(input: string): string {
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (
      code === 0x00 ||
      code === 0x3f /* '?' */ ||
      code === 0x23 /* '#' */ ||
      code === 0x3b /* ';' */
    ) {
      return input.slice(0, i);
    }
  }
  return input;
}

function splitRawPathAndSearch(pathAndQuery: string): { rawPathname: string; rawSearch: string } {
  const queryIdx = pathAndQuery.indexOf("?");
  const rawPathPart = queryIdx >= 0 ? pathAndQuery.slice(0, queryIdx) : pathAndQuery;
  const rawSearch = queryIdx >= 0 ? pathAndQuery.slice(queryIdx) : "";
  const rawPathname = rawPathPart.startsWith("/") ? rawPathPart : `/${rawPathPart}`;
  return { rawPathname, rawSearch };
}

function collapseLeadingSlashes(pathname: string): string {
  const withLeadingSlash = pathname.startsWith("/") ? pathname : `/${pathname}`;
  return withLeadingSlash.replace(/^\/+/, "/");
}

function parseRawRequestTarget(rawUrl: string): {
  rawPathname: string;
  pathname: string;
  search: string;
} {
  const trimmed = trimSpaceAndControl(rawUrl);
  const hashIdx = trimmed.indexOf("#");
  const withoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(withoutHash)) {
    const afterScheme = withoutHash.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:[\\/]*/, "");
    const slashIdx = afterScheme.search(/[\\/]/);
    const queryIdx = afterScheme.indexOf("?");
    const { rawPathname, rawSearch } =
      slashIdx === -1 || (queryIdx >= 0 && queryIdx < slashIdx)
        ? { rawPathname: "/", rawSearch: queryIdx >= 0 ? afterScheme.slice(queryIdx) : "" }
        : splitRawPathAndSearch(afterScheme.slice(slashIdx));

    try {
      const parsed = new URL(withoutHash);
      return {
        rawPathname,
        pathname: collapseLeadingSlashes(parsed.pathname),
        search: parsed.search,
      };
    } catch {
      const normalized = new URL("http://127.0.0.1");
      normalized.pathname = rawPathname;
      normalized.search = rawSearch;
      return {
        rawPathname,
        pathname: collapseLeadingSlashes(normalized.pathname),
        search: normalized.search,
      };
    }
  }

  // Parse origin-form paths via URL#pathname instead of `new URL(rawUrl, base)`
  // so leading `//` or `/\` is never misinterpreted as a scheme-relative host.
  const { rawPathname, rawSearch } = splitRawPathAndSearch(withoutHash);
  const normalized = new URL("http://127.0.0.1");
  normalized.pathname = rawPathname;
  normalized.search = rawSearch;

  return {
    rawPathname,
    pathname: collapseLeadingSlashes(normalized.pathname),
    search: normalized.search,
  };
}

function safePercentDecodeOnce(input: string): string {
  if (!input.includes("%")) {
    return input;
  }
  return input.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%([0-7][0-9a-fA-F])/g, (_match, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      );
    }
  });
}

function isSingleDotSegment(segment: string): boolean {
  return segment === "." || segment.toLowerCase() === "%2e";
}

function isDoubleDotSegment(segment: string): boolean {
  return segment === ".." || /^(?:\.|%2e){2}$/i.test(segment);
}

function prepareSegmentForDotCheck(segment: string): string {
  let current = segment;
  for (let i = 0; i < MAX_PERCENT_DECODE_PASSES; i += 1) {
    const next = safePercentDecodeOnce(current);
    if (next === current) {
      break;
    }
    current = next;
  }
  const truncated = truncateAtSegmentDelimiter(current);
  const cleaned = truncated
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/%.{0,2}/g, "");
  return trimSpaceAndControl(cleaned);
}

function finalizeCleanedSegment(cleaned: string): string {
  let end = cleaned.length;
  while (end > 0) {
    const code = cleaned.charCodeAt(end - 1);
    if (isSpaceOrControl(code) || code === 0x2e /* '.' */) {
      end -= 1;
    } else {
      break;
    }
  }
  const trimmed = end === cleaned.length ? cleaned : cleaned.slice(0, end);
  return trimmed.toLowerCase();
}

function normalizeGuardSegment(segment: string): string {
  return finalizeCleanedSegment(prepareSegmentForDotCheck(segment));
}

function hasAzureDeploymentPrefix(
  segments: readonly string[],
  includeRepeatedOpenAiPrefix: boolean,
): boolean {
  if (!includeRepeatedOpenAiPrefix) {
    return (
      segments.length >= 2 &&
      normalizeGuardSegment(segments[0]!) === "openai" &&
      normalizeGuardSegment(segments[1]!) === "deployments"
    );
  }
  let idx = 0;
  while (idx < segments.length && normalizeGuardSegment(segments[idx]!) === "openai") {
    idx += 1;
  }
  return (
    idx >= 1 &&
    idx < segments.length &&
    normalizeGuardSegment(segments[idx]!) === "deployments"
  );
}

function hasOpenAiPrefixSegments(segments: readonly string[]): boolean {
  return segments.length >= 1 && normalizeGuardSegment(segments[0]!) === "openai";
}

function resolveSegmentsWhatwgOrder(path: string): string[] {
  const withoutLeadingSlash = path.startsWith("/") ? path.slice(1) : path;
  const stack: string[] = [];
  for (const segment of withoutLeadingSlash.split("/")) {
    if (isSingleDotSegment(segment)) {
      continue;
    }
    if (isDoubleDotSegment(segment)) {
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return stack.filter((segment) => segment !== "");
}

function resolveSegmentsCollapsedOrder(path: string): string[] {
  const stack: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || isSingleDotSegment(segment)) {
      continue;
    }
    if (isDoubleDotSegment(segment)) {
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return stack;
}

function resolveSegmentsNormalizedOrder(path: string): string[] {
  const stack: string[] = [];
  for (const rawSegment of path.split("/")) {
    const cleaned = prepareSegmentForDotCheck(rawSegment);
    if (cleaned === "" || cleaned === ".") {
      continue;
    }
    if (cleaned === "..") {
      stack.pop();
      continue;
    }
    stack.push(cleaned);
  }
  return stack;
}

function sanitizePathForGuard(path: string): string {
  return path.replace(/[\t\r\n]/g, "").replace(/\\/g, "/");
}

function matchesAzureDeploymentSegments(
  path: string,
  includeRepeatedOpenAiPrefix: boolean,
): boolean {
  const sanitized = sanitizePathForGuard(path);
  return (
    hasAzureDeploymentPrefix(
      resolveSegmentsWhatwgOrder(sanitized),
      includeRepeatedOpenAiPrefix,
    ) ||
    hasAzureDeploymentPrefix(
      resolveSegmentsCollapsedOrder(sanitized),
      includeRepeatedOpenAiPrefix,
    ) ||
    hasAzureDeploymentPrefix(
      resolveSegmentsNormalizedOrder(sanitized),
      includeRepeatedOpenAiPrefix,
    )
  );
}

function startsWithOpenAiPrefix(path: string): boolean {
  const sanitized = sanitizePathForGuard(path);
  return (
    hasOpenAiPrefixSegments(resolveSegmentsWhatwgOrder(sanitized)) ||
    hasOpenAiPrefixSegments(resolveSegmentsCollapsedOrder(sanitized)) ||
    hasOpenAiPrefixSegments(resolveSegmentsNormalizedOrder(sanitized))
  );
}

function isAzureDeploymentPath(path: string, includeRepeatedOpenAiPrefix = false): boolean {
  let current = path;
  if (matchesAzureDeploymentSegments(current, includeRepeatedOpenAiPrefix)) {
    return true;
  }
  for (let i = 0; i < MAX_PERCENT_DECODE_PASSES; i += 1) {
    const next = safePercentDecodeOnce(current);
    if (next === current) {
      return false;
    }
    current = next;
    if (matchesAzureDeploymentSegments(current, includeRepeatedOpenAiPrefix)) {
      return true;
    }
  }
  // Fail closed when excessive nested percent-encoding exhausts the decode budget
  // on any /openai* path so deeply encoded Azure deployment variants cannot bypass.
  if (
    safePercentDecodeOnce(current) !== current &&
    (startsWithOpenAiPrefix(current) || startsWithOpenAiPrefix(path))
  ) {
    return true;
  }
  return false;
}

function stripPrefix(pathname: string, prefix: string): string {
  const remainder = pathname.slice(prefix.length);
  if (remainder === "" || remainder === "/") {
    return "/";
  }
  return remainder.startsWith("/") ? remainder : `/${remainder}`;
}

export function resolveRoute(rawUrl: string, upstream: UpstreamConfig): RouteResolution {
  const { rawPathname, pathname, search } = parseRawRequestTarget(rawUrl);
  const hasCustomUpstream = upstream.mode === "custom" && Boolean(upstream.url);
  const includeRepeatedOpenAiPrefix = !hasCustomUpstream;

  if (
    isAzureDeploymentPath(rawPathname, includeRepeatedOpenAiPrefix) ||
    isAzureDeploymentPath(pathname, includeRepeatedOpenAiPrefix)
  ) {
    if (hasCustomUpstream && upstream.url) {
      return {
        ok: true,
        route: {
          provider: "azure",
          wireFormat: "openai",
          upstreamPath: pathname,
          upstreamUrl: joinUpstreamUrl(upstream.url, pathname, search),
        },
      };
    }
    return {
      ok: false,
      error: AZURE_UPSTREAM_REQUIRED_ERROR,
    };
  }

  if (pathname === "/anthropic" || pathname.startsWith("/anthropic/")) {
    const upstreamPath = stripPrefix(pathname, "/anthropic");
    const base = upstream.mode === "custom" && upstream.url ? upstream.url : upstream.anthropic;
    return {
      ok: true,
      route: {
        provider: "anthropic",
        wireFormat: "anthropic",
        upstreamPath,
        upstreamUrl: joinUpstreamUrl(base, upstreamPath, search),
      },
    };
  }

  if (pathname === "/openai" || pathname.startsWith("/openai/")) {
    let upstreamPath = stripPrefix(pathname, "/openai");
    const base = upstream.mode === "custom" && upstream.url ? upstream.url : upstream.openai;
    if (
      upstream.mode === "auto" &&
      (upstreamPath === "/chat/completions" ||
        upstreamPath === "/responses" ||
        upstreamPath === "/models")
    ) {
      upstreamPath = `/v1${upstreamPath}`;
    }
    return {
      ok: true,
      route: {
        provider: "openai",
        wireFormat: "openai",
        upstreamPath,
        upstreamUrl: joinUpstreamUrl(base, upstreamPath, search),
      },
    };
  }

  if (pathname === "/gemini" || pathname.startsWith("/gemini/")) {
    const upstreamPath = stripPrefix(pathname, "/gemini");
    const base = upstream.mode === "custom" && upstream.url ? upstream.url : upstream.gemini;
    return {
      ok: true,
      route: {
        provider: "gemini",
        wireFormat: "gemini",
        upstreamPath,
        upstreamUrl: joinUpstreamUrl(base, upstreamPath, search),
      },
    };
  }

  if (pathname === "/upstream" || pathname.startsWith("/upstream/")) {
    if (!upstream.url) {
      return {
        ok: false,
        error: {
          statusCode: 502,
          message:
            "[BurnFuse] No upstream URL configured for /upstream/*. Pass --upstream <url> or set upstream in .burnfuse.yaml.",
        },
      };
    }
    const upstreamPath = stripPrefix(pathname, "/upstream");
    const wireFormat = detectWireFormatFromPath(upstreamPath);
    const provider: ProviderId =
      wireFormat === "bedrock"
        ? "bedrock"
        : isAzureDeploymentPath(upstreamPath)
          ? "azure"
          : "upstream";
    return {
      ok: true,
      route: {
        provider,
        wireFormat,
        upstreamPath,
        upstreamUrl: joinUpstreamUrl(upstream.url, upstreamPath, search),
      },
    };
  }

  // Auto-routing by canonical provider endpoint path when no prefix is given.
  if (pathname === "/v1/messages" || pathname.startsWith("/v1/messages/")) {
    const base = upstream.mode === "custom" && upstream.url ? upstream.url : upstream.anthropic;
    return {
      ok: true,
      route: {
        provider: "anthropic",
        wireFormat: "anthropic",
        upstreamPath: pathname,
        upstreamUrl: joinUpstreamUrl(base, pathname, search),
      },
    };
  }

  if (
    pathname === "/v1/chat/completions" ||
    pathname === "/v1/responses" ||
    pathname === "/v1/models"
  ) {
    const base = upstream.mode === "custom" && upstream.url ? upstream.url : upstream.openai;
    return {
      ok: true,
      route: {
        provider: upstream.mode === "custom" ? "upstream" : "openai",
        wireFormat: "openai",
        upstreamPath: pathname,
        upstreamUrl: joinUpstreamUrl(base, pathname, search),
      },
    };
  }

  if (
    pathname.startsWith("/v1beta/models/") ||
    pathname.includes(":generateContent") ||
    pathname.includes(":streamGenerateContent")
  ) {
    const base = upstream.mode === "custom" && upstream.url ? upstream.url : upstream.gemini;
    return {
      ok: true,
      route: {
        provider: "gemini",
        wireFormat: "gemini",
        upstreamPath: pathname,
        upstreamUrl: joinUpstreamUrl(base, pathname, search),
      },
    };
  }

  if (upstream.mode === "custom" && upstream.url) {
    const wireFormat = detectWireFormatFromPath(pathname);
    const provider: ProviderId =
      wireFormat === "bedrock"
        ? "bedrock"
        : isAzureDeploymentPath(pathname)
          ? "azure"
          : "upstream";
    return {
      ok: true,
      route: {
        provider,
        wireFormat,
        upstreamPath: pathname,
        upstreamUrl: joinUpstreamUrl(upstream.url, pathname, search),
      },
    };
  }

  return {
    ok: false,
    error: {
      statusCode: 404,
      message:
        `[BurnFuse] Unrecognized route '${pathname}'. ` +
        `Use /anthropic/*, /openai/*, /gemini/*, or /upstream/* (with --upstream configured).`,
    },
  };
}
