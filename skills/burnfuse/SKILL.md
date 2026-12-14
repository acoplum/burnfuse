---
name: burnfuse
description: Run coding agents safely through BurnFuse (`burnfuse wrap`) with hard spend caps, deterministic loop breaking, `.env`/secret/PII egress redaction, and offline SHA-256 receipt verification (`burnfuse verify`). Use when executing LLM-powered CLI agents or auditing session receipts.
---

# BurnFuse Agent Skill

Use BurnFuse as a local loopback circuit-breaker and egress scrubber proxy when running coding agents (Claude Code, Codex CLI, Gemini CLI, or custom scripts) against LLM APIs.

## 1. Wrapping an Agent Session (Recommended)

Use `burnfuse wrap` to start an isolated loopback proxy (`127.0.0.1:0` unless `--port` is passed), inject provider base URLs strictly into the child process environment, flush the JSONL receipt on exit, and propagate the child's exact exit code:

```bash
# Default safe configuration ($5.00 session cap, loop breaker 3/6, .env + secret + PII redaction)
npx github:acoplum/burnfuse wrap -- <agent-command> [args...]

# Explicit budget cap and receipt path
npx github:acoplum/burnfuse wrap --cap 2.00 --redact-env --receipt .burnfuse/session.jsonl -- claude

# Chained in front of OmniRoute (:20128)
npx github:acoplum/burnfuse wrap --cap 5.00 --upstream http://127.0.0.1:20128/v1 -- codex

# Instant zero-build run (or global install) from pre-built GitHub Release tarball
npx https://github.com/acoplum/burnfuse/releases/download/v0.1.0/burnfuse-0.1.0.tgz wrap --cap 2.00 --redact-env -- claude
npm i -g https://github.com/acoplum/burnfuse/releases/download/v0.1.0/burnfuse-0.1.0.tgz
```

`burnfuse wrap` injects four environment variables into the child process only:

- `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>/anthropic`
- `OPENAI_BASE_URL=http://127.0.0.1:<port>/openai/v1`
- `GEMINI_API_BASE_URL=http://127.0.0.1:<port>/gemini`
- `BURNFUSE_PROXY_URL=http://127.0.0.1:<port>`

## 2. How Agents Must React to BurnFuse HTTP `429` Responses

BurnFuse blocks requests **before network egress** using provider-native HTTP `429` payloads with `x-should-retry: false` and `x-burnfuse-blocked`:

| Header `x-burnfuse-blocked` | Meaning | Required Agent Behavior |
|---|---|---|
| `budget` | Session, hourly, daily USD cap, or `max_tokens_per_request` reached | Stop calling the API immediately and ask the user whether to raise the cap. |
| `loop` | Identical normalized request repeated `max_identical` times in the sliding window | Stop retrying the same tool call or prompt; change strategy or ask the user for guidance. |
| `secret` | Outbound payload matched a `.env` secret, high-precision token, or PII under `block` policy | Remove sensitive values from the prompt/context before asking the user to continue. |
| `kill` | User engaged the manual kill switch (`[k]`) | Stop all API calls immediately and wait for the user to rearm (`[r]`). |

Never bypass `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, or `GEMINI_API_BASE_URL` with direct `curl` or hardcoded upstream URLs.

## 3. Checking Live Session Status

Inspect live budget, loop-breaker, egress, kill-switch, and OTel counters via the local diagnostics endpoint:

```bash
curl -s "$BURNFUSE_PROXY_URL/_burnfuse/status"
```

## 4. Verifying Session Receipts Offline

Every proxied or blocked request appends one canonical sorted-keys JSON line to `.burnfuse/session.jsonl` chained with `prev_hash` and `event_hash` (`sha256:<hex>`). Raw secrets and PII are never written to the receipt file.

Verify integrity offline after a run:

```bash
npx github:acoplum/burnfuse verify .burnfuse/session.jsonl
```

Exit codes:
- `0`: SHA-256 hash chain intact (prints event count, spend, redactions, and blocks).
- `1`: Tampering, truncation, reordering, or malformed line detected (reports exact line number).
- `2`: Missing file or usage error.

## 5. Interactive Standalone Proxy Mode

When running BurnFuse in a dedicated terminal pane (`npx github:acoplum/burnfuse --cap 2.00 --redact-env`), the compact TUI activates automatically on TTYs (pass `--no-tui` for plain structured logs):

- `[k]`: Engage manual kill switch immediately (HTTP `429`, `action: "blocked_kill"`).
- `[r]`: Rearm proxy cleanly.
- `[q]`: Flush receipt and exit.
