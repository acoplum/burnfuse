import { describe, expect, it } from "vitest";
import { DEFAULT_UPSTREAMS, type UpstreamConfig } from "../src/config.js";
import { joinUpstreamUrl, resolveRoute } from "../src/routing.js";

const AUTO_UPSTREAM: UpstreamConfig = {
  mode: "auto",
  anthropic: DEFAULT_UPSTREAMS.anthropic,
  openai: DEFAULT_UPSTREAMS.openai,
  gemini: DEFAULT_UPSTREAMS.gemini,
};

const OMNIROUTE_UPSTREAM: UpstreamConfig = {
  mode: "custom",
  url: "http://127.0.0.1:20128/v1",
  anthropic: DEFAULT_UPSTREAMS.anthropic,
  openai: DEFAULT_UPSTREAMS.openai,
  gemini: DEFAULT_UPSTREAMS.gemini,
};

describe("routing & upstream URL joining", () => {
  it("deduplicates overlapping /v1 path prefix when chaining to OmniRoute", () => {
    expect(
      joinUpstreamUrl("http://127.0.0.1:20128/v1", "/v1/chat/completions", ""),
    ).toBe("http://127.0.0.1:20128/v1/chat/completions");

    expect(
      joinUpstreamUrl("http://127.0.0.1:20128/v1", "/chat/completions", ""),
    ).toBe("http://127.0.0.1:20128/v1/chat/completions");

    expect(
      joinUpstreamUrl(
        "https://generativelanguage.googleapis.com",
        "/v1beta/models/gemini-2.5-flash:streamGenerateContent",
        "?alt=sse&key=test",
      ),
    ).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse&key=test",
    );
  });

  it("routes /anthropic/*, /openai/*, and /gemini/* prefixes in auto mode", () => {
    const anth = resolveRoute("/anthropic/v1/messages", AUTO_UPSTREAM);
    expect(anth.ok).toBe(true);
    if (anth.ok) {
      expect(anth.route.provider).toBe("anthropic");
      expect(anth.route.wireFormat).toBe("anthropic");
      expect(anth.route.upstreamUrl).toBe("https://api.anthropic.com/v1/messages");
    }

    const oai = resolveRoute("/openai/v1/responses", AUTO_UPSTREAM);
    expect(oai.ok).toBe(true);
    if (oai.ok) {
      expect(oai.route.provider).toBe("openai");
      expect(oai.route.upstreamUrl).toBe("https://api.openai.com/v1/responses");
    }

    const oaiShort = resolveRoute("/openai/chat/completions", AUTO_UPSTREAM);
    expect(oaiShort.ok).toBe(true);
    if (oaiShort.ok) {
      expect(oaiShort.route.upstreamUrl).toBe("https://api.openai.com/v1/chat/completions");
    }

    const gem = resolveRoute(
      "/gemini/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
      AUTO_UPSTREAM,
    );
    expect(gem.ok).toBe(true);
    if (gem.ok) {
      expect(gem.route.provider).toBe("gemini");
      expect(gem.route.upstreamUrl).toBe(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
      );
    }
  });

  it("routes /upstream/* when custom upstream is set and errors cleanly when unset", () => {
    const missing = resolveRoute("/upstream/v1/chat/completions", AUTO_UPSTREAM);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.statusCode).toBe(502);
    }

    const chained = resolveRoute("/upstream/v1/chat/completions", OMNIROUTE_UPSTREAM);
    expect(chained.ok).toBe(true);
    if (chained.ok) {
      expect(chained.route.provider).toBe("upstream");
      expect(chained.route.wireFormat).toBe("openai");
      expect(chained.route.upstreamUrl).toBe("http://127.0.0.1:20128/v1/chat/completions");
    }
  });

  it("supports unprefixed canonical provider routes and rejects unknown paths in auto mode", () => {
    const directAnth = resolveRoute("/v1/messages", AUTO_UPSTREAM);
    expect(directAnth.ok).toBe(true);
    if (directAnth.ok) {
      expect(directAnth.route.provider).toBe("anthropic");
    }

    const unknown = resolveRoute("/unknown/path", AUTO_UPSTREAM);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.error.statusCode).toBe(404);
    }
  });

  it("routes OpenAI SDK calls against OPENAI_BASE_URL=/openai/v1 cleanly in auto and custom upstream modes", () => {
    const autoChat = resolveRoute("/openai/v1/chat/completions", AUTO_UPSTREAM);
    expect(autoChat.ok).toBe(true);
    if (autoChat.ok) {
      expect(autoChat.route.upstreamUrl).toBe("https://api.openai.com/v1/chat/completions");
      expect(autoChat.route.upstreamPath).toBe("/v1/chat/completions");
    }

    const autoResponses = resolveRoute("/openai/v1/responses", AUTO_UPSTREAM);
    expect(autoResponses.ok).toBe(true);
    if (autoResponses.ok) {
      expect(autoResponses.route.upstreamUrl).toBe("https://api.openai.com/v1/responses");
      expect(autoResponses.route.upstreamPath).toBe("/v1/responses");
    }

    const omniChat = resolveRoute("/openai/v1/chat/completions", OMNIROUTE_UPSTREAM);
    expect(omniChat.ok).toBe(true);
    if (omniChat.ok) {
      expect(omniChat.route.upstreamUrl).toBe("http://127.0.0.1:20128/v1/chat/completions");
    }

    const omniResponses = resolveRoute("/openai/v1/responses", OMNIROUTE_UPSTREAM);
    expect(omniResponses.ok).toBe(true);
    if (omniResponses.ok) {
      expect(omniResponses.route.upstreamUrl).toBe("http://127.0.0.1:20128/v1/responses");
    }
  });

  it("routes Azure OpenAI deployment paths and AWS Bedrock InvokeModel/Converse paths", () => {
    const azureUpstream: UpstreamConfig = {
      ...AUTO_UPSTREAM,
      mode: "custom",
      url: "https://my-resource.openai.azure.com",
    };
    const azureRoute = resolveRoute(
      "/openai/deployments/gpt-4o-mini/chat/completions?api-version=2024-10-21",
      azureUpstream,
    );
    expect(azureRoute.ok).toBe(true);
    if (azureRoute.ok) {
      expect(azureRoute.route.provider).toBe("azure");
      expect(azureRoute.route.wireFormat).toBe("openai");
      expect(azureRoute.route.upstreamUrl).toBe(
        "https://my-resource.openai.azure.com/openai/deployments/gpt-4o-mini/chat/completions?api-version=2024-10-21",
      );
    }

    const bedrockUpstream: UpstreamConfig = {
      ...AUTO_UPSTREAM,
      mode: "custom",
      url: "https://bedrock-runtime.us-east-1.amazonaws.com",
    };
    const converseRoute = resolveRoute(
      "/model/anthropic.claude-3-5-sonnet-20241022-v2:0/converse",
      bedrockUpstream,
    );
    expect(converseRoute.ok).toBe(true);
    if (converseRoute.ok) {
      expect(converseRoute.route.provider).toBe("bedrock");
      expect(converseRoute.route.wireFormat).toBe("bedrock");
      expect(converseRoute.route.upstreamUrl).toBe(
        "https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-3-5-sonnet-20241022-v2:0/converse",
      );
    }

    const invokeViaPrefix = resolveRoute(
      "/upstream/model/us.anthropic.claude-sonnet-4-20250514-v1:0/invoke",
      bedrockUpstream,
    );
    expect(invokeViaPrefix.ok).toBe(true);
    if (invokeViaPrefix.ok) {
      expect(invokeViaPrefix.route.provider).toBe("bedrock");
      expect(invokeViaPrefix.route.wireFormat).toBe("bedrock");
    }

    const azureWithoutUpstream = resolveRoute(
      "/openai/deployments/gpt-4o-mini/chat/completions?api-version=2024-10-21",
      AUTO_UPSTREAM,
    );
    expect(azureWithoutUpstream.ok).toBe(false);
    if (!azureWithoutUpstream.ok) {
      expect(azureWithoutUpstream.error.statusCode).toBe(400);
      expect(azureWithoutUpstream.error.message).toContain("--upstream");
    }
  });

  it("blocks all non-canonical Azure deployment path variants without --upstream (issue #15)", () => {
    const blockedVariants = [
      // Missing trailing slash (with and without query string)
      "/openai/deployments",
      "/openai/deployments?api-version=2024-02-01",
      "/openai/deployments/",
      // Duplicate slashes and backslashes
      "//openai/deployments/gpt-4o-mini/chat/completions",
      "///openai///deployments//gpt-4o-mini/chat/completions",
      "/openai//deployments/gpt-4o-mini/chat/completions",
      "/openai///deployments?api-version=2024-02-01",
      "/\\openai/deployments/gpt-4o-mini/chat/completions",
      "/openai\\deployments/gpt-4o-mini/chat/completions",
      // Case variations
      "/OpenAI/Deployments/gpt-4o-mini/chat/completions",
      "/OPENAI/deployments/gpt-4o-mini/chat/completions",
      "/openai/Deployments/gpt-4o-mini/chat/completions",
      "/openai/DEPLOYMENTS?api-version=2024-02-01",
      // Single, repeated, slash, backslash, and mixed valid+malformed percent-encoding
      "/%6fpenai/deployments/gpt-4o-mini/chat/completions",
      "/openai/%64eployments/gpt-4o-mini/chat/completions",
      "/openai/%64eployments?api-version=2024-02-01",
      "/openai%2fdeployments/gpt-4o-mini/chat/completions",
      "/openai%2Fdeployments",
      "/openai/deployments%2fgpt-4o-mini",
      "/openai/%2564eployments/gpt-4o-mini/chat/completions",
      "/%256fpenai%252f%2564eployments",
      "/openai/%25%36%34eployments/gpt-4o-mini",
      "/openai/%64eployments/%ZZ",
      "/openai/%64eployments/%c0%af",
      "/openai/%5cdeployments/gpt-4o-mini",
      "/openai/deployments%3fapi-version=2024-02-01",
      // Dot-segments (plain, encoded, slash-order variants, and cross-prefix traversal)
      "/foo/../openai/deployments/gpt-4o-mini/chat/completions",
      "/openai/./deployments/gpt-4o-mini/chat/completions",
      "/openai/v1/../deployments/gpt-4o-mini/chat/completions",
      "/foo/%2e%2e/openai/%2e/deployments/gpt-4o-mini",
      "/openai//../deployments/gpt-4o-mini/chat/completions",
      "/openai//../openai/deployments/gpt-4o-mini/chat/completions",
      "/anthropic/../openai/deployments/gpt-4o-mini/chat/completions",
      "/anthropic/%252e%252e/openai/deployments/gpt-4o-mini/chat/completions",
      "/openai/deployments/%252e%252e/chat/completions",
      "/openai/deployments/.",
      // Encoded dot-segments combined with %3f / %23 / %2f
      "/openai/x%3f/%2e%2e/%64eployments/m",
      "/openai/x%23/%2e%2e/%64eployments/m",
      "/openai/x%2Fy/%2e%2e/%64eployments/m",
      "/openai/x%3f/.%2e/%44EPLOYMENTS/m",
      "/openai/x%253f/%252e%252e/%2564eployments/m",
      "/openai/x%252Fy/%252e%252e/%2564eployments/m",
      // Hardened segment variants (matrix params, trailing dots/spaces, NUL, malformed suffix, double /openai)
      "/openai/deployments;a=b/m",
      "/openai/deployments./m",
      "/openai/deployments%20./chat/completions?api-version=2024-02-01",
      "/openai/deployments.%20./m",
      "/openai/deployments%20%2e/m",
      "/openai/deployments%20.%20./m",
      "/openai%20./deployments/m",
      "/openai%20%2e/deployments/m",
      "/openai/%20deployments/m",
      "/openai/deployments%20/m",
      "/openai/deployments%00/m",
      "/openai/deployments%ZZ/m",
      "/openai/openai/deployments/m",
      // Intermediate segments normalizing to empty or dot-segments
      "/openai/;x/deployments/m",
      "/openai/%20/deployments/m",
      "/openai/%00/deployments/m",
      "/openai/.;/deployments/m",
      "/openai/%20./deployments/m",
      "/openai/.%20/deployments/m",
      "/openai/x/..;/deployments/m",
      "/openai/x/..%3b/deployments/m",
      "/openai/x/..%20/deployments/m",
      // Excessive nested percent-encoding (> 32 passes) fails closed on /openai*
      `/openai/%${"25".repeat(33)}64eployments/m`,
      // Absolute-form request targets (including extra slashes and non-http schemes)
      "http://127.0.0.1:8787/openai/deployments/gpt-4o-mini/chat/completions",
      "http://127.0.0.1:8787//openai/%64eployments?api-version=2024-02-01",
      "http:///h/openai/deployments/m",
      "http:////h/openai/deployments/m",
      "ws:///h/openai/deployments/m",
      "http:/h/openai/deployments/m",
      "http:\\\\h/openai/deployments/m",
    ];

    for (const variant of blockedVariants) {
      const result = resolveRoute(variant, AUTO_UPSTREAM);
      expect(result.ok, `expected 400 block for ${variant}`).toBe(false);
      if (!result.ok) {
        expect(result.error.statusCode, `expected status 400 for ${variant}`).toBe(400);
        expect(result.error.message, `expected --upstream hint for ${variant}`).toContain(
          "--upstream",
        );
      }
    }
  });

  it("handles malformed percent-encoding safely without throwing and keeps legitimate /openai/* and leading-// routes working", () => {
    const malformedInputs = [
      "/%ZZ/unknown",
      "/openai/models%",
      "/openai/models%2",
      "/openai/%E0%A4%A/models",
      "http://[invalid",
    ];
    for (const input of malformedInputs) {
      expect(() => resolveRoute(input, AUTO_UPSTREAM)).not.toThrow();
    }

    const legitimateOpenAiRoutes: Array<{ path: string; expectedUrl: string }> = [
      { path: "/openai/v1/chat/completions", expectedUrl: "https://api.openai.com/v1/chat/completions" },
      { path: "//openai/v1/chat/completions", expectedUrl: "https://api.openai.com/v1/chat/completions" },
      { path: "/openai/v1/responses", expectedUrl: "https://api.openai.com/v1/responses" },
      { path: "/openai/v1/models", expectedUrl: "https://api.openai.com/v1/models" },
      { path: "/openai/chat/completions", expectedUrl: "https://api.openai.com/v1/chat/completions" },
      { path: "/openai/v1/embeddings", expectedUrl: "https://api.openai.com/v1/embeddings" },
      { path: "/openai/v1/deployments", expectedUrl: "https://api.openai.com/v1/deployments" },
      {
        path: "/openai/deployments-preview/chat/completions",
        expectedUrl: "https://api.openai.com/deployments-preview/chat/completions",
      },
      { path: "/openai/my-deployments", expectedUrl: "https://api.openai.com/my-deployments" },
      { path: "/openai", expectedUrl: "https://api.openai.com/" },
      { path: "/openai/", expectedUrl: "https://api.openai.com/" },
    ];

    for (const { path, expectedUrl } of legitimateOpenAiRoutes) {
      const result = resolveRoute(path, AUTO_UPSTREAM);
      expect(result.ok, `expected legitimate route ${path} to resolve`).toBe(true);
      if (result.ok) {
        expect(result.route.provider).toBe("openai");
        expect(result.route.upstreamUrl).toBe(expectedUrl);
      }
    }

    // Leading // regression checks for Anthropic and Gemini prefixes
    const doubleSlashAnthropic = resolveRoute("//anthropic/v1/messages", AUTO_UPSTREAM);
    expect(doubleSlashAnthropic.ok).toBe(true);
    if (doubleSlashAnthropic.ok) {
      expect(doubleSlashAnthropic.route.provider).toBe("anthropic");
      expect(doubleSlashAnthropic.route.upstreamPath).toBe("/v1/messages");
      expect(doubleSlashAnthropic.route.upstreamUrl).toBe("https://api.anthropic.com/v1/messages");
    }

    const doubleSlashGemini = resolveRoute(
      "//gemini/v1beta/models/x:generateContent",
      AUTO_UPSTREAM,
    );
    expect(doubleSlashGemini.ok).toBe(true);
    if (doubleSlashGemini.ok) {
      expect(doubleSlashGemini.route.provider).toBe("gemini");
      expect(doubleSlashGemini.route.upstreamPath).toBe("/v1beta/models/x:generateContent");
      expect(doubleSlashGemini.route.upstreamUrl).toBe(
        "https://generativelanguage.googleapis.com/v1beta/models/x:generateContent",
      );
    }

    const azureUpstream: UpstreamConfig = {
      ...AUTO_UPSTREAM,
      mode: "custom",
      url: "https://my-resource.openai.azure.com",
    };
    const azureNoSlash = resolveRoute(
      "/openai/deployments?api-version=2024-02-01",
      azureUpstream,
    );
    expect(azureNoSlash.ok).toBe(true);
    if (azureNoSlash.ok) {
      expect(azureNoSlash.route.provider).toBe("azure");
      expect(azureNoSlash.route.upstreamUrl).toBe(
        "https://my-resource.openai.azure.com/openai/deployments?api-version=2024-02-01",
      );
    }

    const azureAbsExtraSlashes = resolveRoute("http:///h/openai/deployments/m", azureUpstream);
    expect(azureAbsExtraSlashes.ok).toBe(true);
    if (azureAbsExtraSlashes.ok) {
      expect(azureAbsExtraSlashes.route.provider).toBe("azure");
      expect(azureAbsExtraSlashes.route.upstreamPath).toBe("/openai/deployments/m");
      expect(azureAbsExtraSlashes.route.upstreamUrl).toBe(
        "https://my-resource.openai.azure.com/openai/deployments/m",
      );
    }

    // Non-regression: with custom Azure --upstream, /openai/openai/deployments/* strips the proxy /openai prefix
    const azureCustomPrefix: UpstreamConfig = {
      ...AUTO_UPSTREAM,
      mode: "custom",
      url: "https://r.openai.azure.com",
    };
    const azureDoubleOpenAi = resolveRoute(
      "/openai/openai/deployments/m/chat/completions?api-version=1",
      azureCustomPrefix,
    );
    expect(azureDoubleOpenAi.ok).toBe(true);
    if (azureDoubleOpenAi.ok) {
      expect(azureDoubleOpenAi.route.upstreamPath).toBe("/openai/deployments/m/chat/completions");
      expect(azureDoubleOpenAi.route.upstreamUrl).toBe(
        "https://r.openai.azure.com/openai/deployments/m/chat/completions?api-version=1",
      );
    }
  });

  it("normalizes long dot/space runs in linear time without ReDoS", () => {
    const startMs = performance.now();
    const dotsRes = resolveRoute(`/openai/${".".repeat(15_000)}x`, AUTO_UPSTREAM);
    const spacesRes = resolveRoute(`${" ".repeat(15_000)}/openai/v1/models`, AUTO_UPSTREAM);
    const elapsedMs = performance.now() - startMs;

    expect(dotsRes.ok).toBe(true);
    expect(spacesRes.ok).toBe(true);
    expect(elapsedMs).toBeLessThan(100);
  });
});
