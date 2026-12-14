import { describe, expect, it } from "vitest";
import { computeRequestSignature, LoopBreaker } from "../src/loop-breaker.js";

describe("Deterministic Loop Breaker", () => {
  it("normalizes Anthropic tool_use / tool_result requests stripping volatile IDs, UUIDs, and ISO timestamps", () => {
    const req1 = JSON.stringify({
      model: "claude-sonnet-4",
      messages: [
        { role: "user", content: "Initial context" },
        {
          role: "assistant",
          id: "msg_01AAA",
          content: [
            {
              type: "tool_use",
              id: "toolu_01AAA",
              name: "read_file",
              input: { path: "src/app.ts", encoding: "utf8" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_01AAA",
              is_error: true,
              content:
                '{"request_id":"req_111","timestamp":"2026-12-14T10:00:00.123Z","error":"ENOENT at 550e8400-e29b-41d4-a716-446655440000"}',
            },
          ],
        },
      ],
    });

    const req2 = JSON.stringify({
      model: "claude-sonnet-4",
      messages: [
        { role: "user", content: "Different earlier history outside last-2 window" },
        {
          role: "assistant",
          id: "msg_99ZZZ",
          content: [
            {
              type: "tool_use",
              id: "toolu_99ZZZ",
              name: "read_file",
              // Different key order in input object
              input: { encoding: "utf8", path: "src/app.ts" },
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_99ZZZ",
              is_error: true,
              content:
                '{"error":"ENOENT at 123e4567-e89b-12d3-a456-426614174000","timestamp":"2026-12-14T11:22:33.999+00:00","request_id":"req_999"}',
            },
          ],
        },
      ],
    });

    const sig1 = computeRequestSignature({ wireFormat: "anthropic", model: "claude-sonnet-4", body: req1 });
    const sig2 = computeRequestSignature({ wireFormat: "anthropic", model: "claude-sonnet-4", body: req2 });

    expect(sig1).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(sig1).toBe(sig2);
  });

  it("normalizes OpenAI /v1/chat/completions tool_calls JSON string arguments regardless of key order or tool_call_id", () => {
    const req1 = JSON.stringify({
      model: "gpt-4o",
      messages: [
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_abc123",
              type: "function",
              function: {
                name: "run_test",
                arguments: '{"suite":"unit","retry":true,"request_id":"r1"}',
              },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_abc123",
          name: "run_test",
          content: "Failed at 2026-12-14T12:00:00Z",
        },
      ],
    });

    const req2 = JSON.stringify({
      model: "gpt-4o",
      messages: [
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_xyz987",
              type: "function",
              function: {
                name: "run_test",
                arguments: '{ "retry": true, "suite": "unit", "request_id": "r2" }',
              },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_xyz987",
          name: "run_test",
          content: "Failed at 2026-12-14T12:05:44.500Z",
        },
      ],
    });

    expect(computeRequestSignature({ wireFormat: "openai", model: "gpt-4o", body: req1 })).toBe(
      computeRequestSignature({ wireFormat: "openai", model: "gpt-4o", body: req2 }),
    );
  });

  it("normalizes OpenAI /v1/responses function_call and function_call_output items", () => {
    const req1 = JSON.stringify({
      model: "gpt-5",
      input: [
        {
          id: "fc_1",
          type: "function_call",
          call_id: "call_1",
          name: "edit_file",
          arguments: '{"file":"a.ts","line":10}',
        },
        {
          id: "fco_1",
          type: "function_call_output",
          call_id: "call_1",
          output: '{"status":"error","timestamp":"2026-12-14T01:02:03Z"}',
        },
      ],
    });

    const req2 = JSON.stringify({
      model: "gpt-5",
      input: [
        {
          id: "fc_2",
          type: "function_call",
          call_id: "call_2",
          name: "edit_file",
          arguments: '{"line":10,"file":"a.ts"}',
        },
        {
          id: "fco_2",
          type: "function_call_output",
          call_id: "call_2",
          output: '{"timestamp":"2026-12-14T09:08:07Z","status":"error"}',
        },
      ],
    });

    expect(computeRequestSignature({ wireFormat: "openai", model: "gpt-5", body: req1 })).toBe(
      computeRequestSignature({ wireFormat: "openai", model: "gpt-5", body: req2 }),
    );
  });

  it("normalizes Google Gemini contents with functionCall and functionResponse", () => {
    const req1 = JSON.stringify({
      contents: [
        {
          role: "model",
          parts: [{ functionCall: { id: "g1", name: "grep", args: { pattern: "foo", path: "src" } } }],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                id: "g1",
                name: "grep",
                response: { matches: [], timestamp: "2026-12-14T10:00:00Z" },
              },
            },
          ],
        },
      ],
    });

    const req2 = JSON.stringify({
      contents: [
        {
          role: "model",
          parts: [{ functionCall: { id: "g2", name: "grep", args: { path: "src", pattern: "foo" } } }],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                id: "g2",
                name: "grep",
                response: { timestamp: "2026-12-14T10:10:10Z", matches: [] },
              },
            },
          ],
        },
      ],
    });

    expect(
      computeRequestSignature({ wireFormat: "gemini", model: "gemini-2.5-flash", body: req1 }),
    ).toBe(
      computeRequestSignature({ wireFormat: "gemini", model: "gemini-2.5-flash", body: req2 }),
    );
  });

  it("produces distinct signatures for distinct models, tool names, arguments, or messages", () => {
    const base = JSON.stringify({
      model: "claude-sonnet-4",
      messages: [
        { role: "user", content: "Fix test A" },
        {
          role: "assistant",
          content: [{ type: "tool_use", name: "read_file", input: { path: "a.ts" } }],
        },
      ],
    });
    const diffArg = JSON.stringify({
      model: "claude-sonnet-4",
      messages: [
        { role: "user", content: "Fix test A" },
        {
          role: "assistant",
          content: [{ type: "tool_use", name: "read_file", input: { path: "b.ts" } }],
        },
      ],
    });
    const diffModel = JSON.stringify({
      model: "claude-haiku-4-5",
      messages: [
        { role: "user", content: "Fix test A" },
        {
          role: "assistant",
          content: [{ type: "tool_use", name: "read_file", input: { path: "a.ts" } }],
        },
      ],
    });
    const diffTool = JSON.stringify({
      model: "claude-sonnet-4",
      messages: [
        { role: "user", content: "Fix test A" },
        {
          role: "assistant",
          content: [{ type: "tool_use", name: "write_file", input: { path: "a.ts" } }],
        },
      ],
    });

    const sBase = computeRequestSignature({ wireFormat: "anthropic", model: "claude-sonnet-4", body: base });
    const sArg = computeRequestSignature({ wireFormat: "anthropic", model: "claude-sonnet-4", body: diffArg });
    const sModel = computeRequestSignature({ wireFormat: "anthropic", model: "claude-haiku-4-5", body: diffModel });
    const sTool = computeRequestSignature({ wireFormat: "anthropic", model: "claude-sonnet-4", body: diffTool });

    expect(new Set([sBase, sArg, sModel, sTool]).size).toBe(4);
  });

  it("trips at max_identical in block mode and keeps blocking immediate retries without blocking distinct calls", () => {
    const breaker = new LoopBreaker({
      enabled: true,
      window: 6,
      max_identical: 3,
      action: "block",
    });

    const sigA = "sha256:aaaa";
    const sigB = "sha256:bbbb";

    expect(breaker.evaluate("sess-1", sigA).allowed).toBe(true);
    expect(breaker.evaluate("sess-1", sigA).allowed).toBe(true);

    const third = breaker.evaluate("sess-1", sigA);
    expect(third.allowed).toBe(false);
    expect(third.occurrences).toBe(3);
    expect(third.violation?.message).toContain("[BurnFuse]");

    // Immediate retry still blocked.
    expect(breaker.evaluate("sess-1", sigA).allowed).toBe(false);

    // Distinct call succeeds immediately.
    expect(breaker.evaluate("sess-1", sigB).allowed).toBe(true);
    expect(breaker.getSnapshot().blockedCount).toBe(2);
  });

  it("allows an earlier signature again once it expires out of the sliding window", () => {
    const breaker = new LoopBreaker({
      enabled: true,
      window: 4,
      max_identical: 3,
      action: "block",
    });

    // Window size 4: A, A, B, C -> next call evaluates prior 3 = [A, B, C].
    expect(breaker.evaluate("s", "sigA").allowed).toBe(true);
    expect(breaker.evaluate("s", "sigA").allowed).toBe(true);
    expect(breaker.evaluate("s", "sigB").allowed).toBe(true);

    // Before C arrives, prior 3 = [A, A, B] -> A would be 3rd in window of 4 -> blocked!
    expect(breaker.check("s", "sigA").allowed).toBe(false);

    // Move window forward with C and D -> prior 3 becomes [B, C, D] (both A's expired).
    expect(breaker.evaluate("s", "sigC").allowed).toBe(true);
    expect(breaker.evaluate("s", "sigD").allowed).toBe(true);

    const afterExpiry = breaker.evaluate("s", "sigA");
    expect(afterExpiry.allowed).toBe(true);
    expect(afterExpiry.occurrences).toBe(1);
  });

  it("allows egress with a warning in warn mode and isolates sliding windows per session", () => {
    const breaker = new LoopBreaker({
      enabled: true,
      window: 6,
      max_identical: 3,
      action: "warn",
    });

    expect(breaker.evaluate("sess-1", "sigX").warning).toBeUndefined();
    expect(breaker.evaluate("sess-1", "sigX").warning).toBeUndefined();

    const third = breaker.evaluate("sess-1", "sigX");
    expect(third.allowed).toBe(true);
    expect(third.warning).toBeDefined();
    expect(third.warning?.occurrences).toBe(3);
    expect(breaker.getSnapshot().warnedCount).toBe(1);

    // Separate session starts with a clean window.
    const otherSession = breaker.evaluate("sess-2", "sigX");
    expect(otherSession.allowed).toBe(true);
    expect(otherSession.warning).toBeUndefined();
    expect(otherSession.occurrences).toBe(1);
  });

  it("normalizes generic upstream payloads and bypasses tracking when disabled", () => {
    const generic1 = JSON.stringify({
      model: "custom-model",
      prompt: "Run job 550e8400-e29b-41d4-a716-446655440000 at 2026-12-14T10:00:00Z",
      request_id: "req_1",
    });
    const generic2 = JSON.stringify({
      model: "custom-model",
      prompt: "Run job 123e4567-e89b-12d3-a456-426614174000 at 2026-12-14T11:00:00Z",
      request_id: "req_2",
    });

    const sig1 = computeRequestSignature({ wireFormat: "openai", model: null, body: generic1 });
    const sig2 = computeRequestSignature({ wireFormat: "openai", model: null, body: generic2 });
    expect(sig1).toBe(sig2);

    const disabled = new LoopBreaker({
      enabled: false,
      window: 6,
      max_identical: 2,
      action: "block",
    });
    expect(disabled.evaluate("s", sig1).allowed).toBe(true);
    expect(disabled.evaluate("s", sig1).allowed).toBe(true);
    expect(disabled.evaluate("s", sig1).allowed).toBe(true);
  });
});
