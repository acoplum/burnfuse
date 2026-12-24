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
});
