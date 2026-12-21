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

function stripPrefix(pathname: string, prefix: string): string {
  const remainder = pathname.slice(prefix.length);
  if (remainder === "" || remainder === "/") {
    return "/";
  }
  return remainder.startsWith("/") ? remainder : `/${remainder}`;
}

export function resolveRoute(rawUrl: string, upstream: UpstreamConfig): RouteResolution {
  const parsed = new URL(rawUrl, "http://127.0.0.1");
  const { pathname, search } = parsed;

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

  if (pathname.startsWith("/openai/deployments/")) {
    if (upstream.mode === "custom" && upstream.url) {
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
      error: {
        statusCode: 400,
        message:
          "Azure OpenAI deployment routes (/openai/deployments/...) require --upstream https://<resource>.openai.azure.com",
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
        : upstreamPath.startsWith("/openai/deployments/")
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
        : pathname.startsWith("/openai/deployments/")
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
