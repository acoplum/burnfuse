# BurnFuse

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Version: 0.2.0](https://img.shields.io/badge/Version-0.2.0-informational.svg)](package.json)
[![Node.js: >=20](https://img.shields.io/badge/Node.js-%3E%3D20-green.svg)](#30-second-quickstart)

**BurnFuse is a local circuit-breaker proxy for coding agents that kills runaway spend loops before they hit your API bill and redacts `.env` secrets on egress — in one `npx` command.**

![BurnFuse split-screen demo showing .env secret redaction, 3x retry loop circuit breaker, and SHA-256 receipt verification](docs/before-after.svg)

## Why BurnFuse?

Passive token dashboards show spend *after* the invoice has already been charged. BurnFuse sits locally on loopback (`127.0.0.1`) between your coding agent and your LLM APIs to enforce deterministic pre-egress guardrails with minimal runtime dependencies (`node:http`, `node:crypto`, `yaml`, native `fetch`):

1. **Egress `.env` / Secret / PII Scrubber** — redacts `.env*` secrets, 23 high-precision credential patterns, and checksum-validated PII before requests leave your machine (optional volatile in-memory reversible placeholders).
2. **Deterministic Loop Breaker** — detects repeated normalized tool-call/retry loops (`3×` within a sliding window of `6`) and aborts pre-egress with provider-native HTTP `429`.
3. **Hard Budget Caps (Pessimistic Reservation)** — reserves worst-case request cost atomically before egress, reconciles exact usage from unbuffered SSE streams, and prevents concurrent agent swarms from racing past your USD cap.
4. **Compact Terminal TUI + Manual Kill Switch (`[k]` / `[r]`)** — live zero-dependency ANSI terminal panel with instant `[k]` kill switch (HTTP `429`, `action: "blocked_kill"`) and clean plain-text fallback in non-TTY / CI environments.
5. **Auditable JSONL + SHA-256 Receipts & Opt-In OTel GenAI (`v1.26+`)** — verify local session receipts offline with `burnfuse verify`, and optionally export zero-secret GenAI trace spans via OTLP/HTTP JSON.

## Architecture

```text
  [Claude Code / Codex / Gemini CLI / Local Agent Tools]
                          │
      ANTHROPIC_BASE_URL / OPENAI_BASE_URL / GEMINI_API_BASE_URL
                          ▼
         ┌─────────────────────────────────────────┐
         │  BurnFuse Proxy (127.0.0.1:4141 / wrap) │
         │  0. Manual Kill Switch ([k] / [r])      │
         │  1. Egress Scrubber (.env + secrets/PII)│
         │  2. Loop Breaker (normalized hash)      │
         │  3. Hard Spend Cap (pessimistic reserve)│
         │  4. JSONL + SHA-256 Receipt (+ OTel)    │
         └────────────────┬────────────────────────┘
                          │  (HTTP/SSE streaming, unbuffered)
                          ▼
     Anthropic API │ OpenAI API │ Gemini API │ OmniRoute (:20128)
```

## 30-Second Quickstart

Requires **Node.js 20+**.

Run directly from GitHub (`npx github:acoplum/burnfuse`, which builds automatically via `prepare`) or use the pre-built GitHub Release tarball for instant zero-build startup:

```bash
# Instant zero-build run from pre-built GitHub Release tarball
npx https://github.com/acoplum/burnfuse/releases/download/v0.1.0/burnfuse-0.1.0.tgz --cap 2.00 --redact-env

# Or install globally once from the pre-built tarball (then invoke `burnfuse` directly)
npm i -g https://github.com/acoplum/burnfuse/releases/download/v0.1.0/burnfuse-0.1.0.tgz
```

### 1. One-Command Wrapper (`burnfuse wrap -- <cmd>`)

Start an isolated ephemeral loopback proxy (`127.0.0.1:0` unless `--port` is specified), inject provider URLs strictly into the child process environment, flush the receipt on exit, and exit with the child's exact exit code:

```bash
# Wrap Claude Code with a $2.00 session cap and .env redaction
npx github:acoplum/burnfuse wrap --cap 2.00 --redact-env -- claude

# Wrap Codex CLI
npx github:acoplum/burnfuse wrap --cap 2.00 --redact-env -- codex

# Wrap any script or agent command
npx github:acoplum/burnfuse wrap --cap 1.00 -- node ./my-agent.js

# Wrap with tool-specific env presets (cursor, opencode, aider, cline)
npx github:acoplum/burnfuse wrap --preset aider --cap 2.00 -- aider
npx github:acoplum/burnfuse wrap --preset cursor --cap 2.00 -- cursor
npx github:acoplum/burnfuse wrap --preset opencode --cap 2.00 -- opencode
npx github:acoplum/burnfuse wrap --preset cline --cap 2.00 -- cline
```

`burnfuse wrap` injects only into the child environment (without mutating your shell):

```text
ANTHROPIC_BASE_URL=http://127.0.0.1:<port>/anthropic
OPENAI_BASE_URL=http://127.0.0.1:<port>/openai/v1
GEMINI_API_BASE_URL=http://127.0.0.1:<port>/gemini
BURNFUSE_PROXY_URL=http://127.0.0.1:<port>
```

### 2. Standalone Proxy + Live TUI & Kill Switch

Run BurnFuse in a dedicated terminal pane to monitor live spend, redactions, loop blocks, per-model costs, and engage the manual kill switch at any time:

```bash
npx github:acoplum/burnfuse --cap 2.00 --redact-env
```

Interactive keyboard controls (auto-enabled on TTY; pass `--no-tui` for plain structured logs):
- **`[k]`** — Engage manual kill switch immediately (every subsequent request returns provider-native HTTP `429` without hitting upstream and logs `action: "blocked_kill"`).
- **`[r]`** — Rearm proxy and resume normal forwarding.
- **`[q]`** — Flush receipt/OTel spans and shut down cleanly.

Point any terminal or coding agent at the running proxy:

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:4141/anthropic
export OPENAI_BASE_URL=http://127.0.0.1:4141/openai/v1
export GEMINI_API_BASE_URL=http://127.0.0.1:4141/gemini
```

### 3. Verify Session Receipts Offline

```bash
npx github:acoplum/burnfuse verify .burnfuse/session.jsonl
# ✓ 14 events verified (SHA-256 chain intact) · $1.94 spent · 3 redactions · 1 block
```

Exit codes: `0` (chain intact), `1` (tampered, truncated, reordered, or malformed line), `2` (missing file or usage error).

### 4. Chain in Front of OmniRoute (`:20128`)

BurnFuse complements multi-provider routers such as [OmniRoute](https://github.com/cheaper-inference/OmniRoute) by adding pre-egress DLP scrubbing, deterministic loop breaking, budget caps, and tamper-evident receipts in front of them:

```bash
npx github:acoplum/burnfuse wrap --upstream http://127.0.0.1:20128/v1 --cap 5.00 --redact-env -- claude
```

See the step-by-step guide (including multi-agent `x-burnfuse-session` isolation and local OTel collector Docker Compose recipes) in [docs/omniroute.md](docs/omniroute.md).

### 5. AWS Bedrock and Azure OpenAI (Custom Upstream)

Bedrock and Azure OpenAI run through custom upstream mode: point `--upstream` at the provider endpoint and send requests to BurnFuse with the provider's own paths. Run one BurnFuse instance per provider, since `--upstream` takes a single URL.

**AWS Bedrock:**

```bash
npx github:acoplum/burnfuse --upstream https://bedrock-runtime.us-east-1.amazonaws.com --cap 5.00 --redact-env
```

Use your AWS region in the upstream host. Point your client's endpoint (base URL) at `http://127.0.0.1:4141` and keep the Bedrock paths, for example `POST http://127.0.0.1:4141/model/<modelId>/converse`.

- **SigV4 limitation:** Client-side AWS SigV4 signs the `Host` header, which changes when BurnFuse forwards from `127.0.0.1` to `bedrock-runtime.<region>.amazonaws.com`, so SigV4-signed requests will not verify. Use a Bedrock API key (`Authorization: Bearer ...`) or an upstream SigV4 re-signing gateway instead.
- **EventStream placeholders are not restored:** Binary `application/vnd.amazon.eventstream` responses (for example `invoke-with-response-stream` and `converse-stream`) pass through untouched, skipping reversible placeholder restoration. Even with reversible placeholders enabled, your client can receive a literal `[[BF_SECRET_01]]` placeholder in streamed output and write it to a file as-is.
- **Streaming usage is an estimate for now:** Because EventStream responses are not parsed for usage, streaming Bedrock requests are charged from the pre-egress byte-length estimate and are not reconciled against actual usage from the stream.

**Azure OpenAI:**

```bash
npx github:acoplum/burnfuse --upstream https://<resource>.openai.azure.com --cap 5.00 --redact-env
```

Replace `<resource>` with your Azure OpenAI resource name. Point your client's endpoint (base URL) at `http://127.0.0.1:4141` and keep the Azure deployment path, including the `api-version` query parameter, for example `POST http://127.0.0.1:4141/openai/deployments/<deployment>/chat/completions?api-version=2024-10-21`.

- **`api-version` is required:** Azure OpenAI clients must include the `api-version` query parameter; BurnFuse preserves it verbatim and does not inject a default. Automatic `stream_options.include_usage` injection on streaming `/chat/completions` requires `api-version >= 2024-08-01-preview` (GA `2024-10-21`).
- Your `api-key` header is forwarded to Azure as-is; BurnFuse never stores it. Streaming (SSE) usage extraction and placeholder restore work the same as direct OpenAI traffic.

### 6. Opt-In OpenTelemetry GenAI (`v1.26+`) Export

OpenTelemetry export is **strictly disabled by default** (zero network calls when empty). To emit lightweight OTLP/HTTP JSON trace spans to any OTel Collector (Grafana Tempo, Jaeger, Arize Phoenix, etc.) with zero external OTel SDK dependencies:

```bash
npx github:acoplum/burnfuse --cap 5.00 --otel-endpoint http://127.0.0.1:4318/v1/traces
```

Or configure `receipt.otel_endpoint` in `.burnfuse.yaml`. Exported spans carry standard GenAI attributes (`gen_ai.system`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.cache_read_input_tokens`) plus `burnfuse.cost_usd`, `burnfuse.action`, and `burnfuse.redacted_kinds`. **Prompts, responses, and raw secrets/PII are never included in OTel spans.** Collector outages time out asynchronously (2s) and never block or fail proxied requests.

### 7. Coding Agent Skill

An English-first agent skill teaching coding agents how to run under `burnfuse wrap`, respect HTTP `429` circuit-breaker headers, and verify receipts is bundled at [skills/burnfuse/SKILL.md](skills/burnfuse/SKILL.md).

## Configuration (`.burnfuse.yaml`)

BurnFuse works with zero configuration using safe defaults (`127.0.0.1:4141`, `$5.00` session cap, loop breaker `3/6`, `.env` + secret + PII redaction, `.burnfuse/session.jsonl` with SHA-256 chain, OTel disabled). Add a `.burnfuse.yaml` file in your project root to override defaults:

```yaml
port: 4141
host: 127.0.0.1
upstream: auto # or http://127.0.0.1:20128/v1 (OmniRoute), OpenRouter, LiteLLM, Ollama

budgets:
  session_usd: 5.00
  hourly_usd: 10.00
  daily_usd: 25.00
  max_tokens_per_request: 150000
  on_exceed: block # block | warn

loop_breaker:
  enabled: true
  window: 6
  max_identical: 3
  action: block # block | warn

egress:
  load_dotenv: [".env", ".env.local"]
  secrets: redact # redact | block | warn | off
  pii: redact     # redact | block | warn | off
  reversible_placeholders: false # opt-in volatile in-memory restoration

receipt:
  path: ".burnfuse/session.jsonl"
  hash_chain: true
  otel_endpoint: "" # opt-in OTLP/HTTP JSON endpoint (strictly disabled when empty)
```

By default, BurnFuse only binds to loopback addresses (`127.0.0.1`, `localhost`, `::1`). Binding outside loopback (e.g. `0.0.0.0`) requires explicit opt-in via `--allow-non-loopback` or `allow_non_loopback: true`.

## Core Protections

### Egress `.env` / Secret / PII Scrubber

BurnFuse inspects outgoing JSON payloads **before egress** while preserving upstream auth HTTP headers (`x-api-key`, `Authorization`):

- **`.env` literal matcher:** Loads key/value pairs from configured `.env*` files, reloads live when files change on disk, and skips trivial values (`length < 8`, pure numbers/ports, booleans, `development`/`production`/`test`, credential-free `localhost` URLs) to avoid false positives.
- **23 high-precision secret patterns:** AWS Access/Secret Keys, GitHub tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`), Stripe (`sk_live_`, `rk_live_`, `whsec_`), OpenAI (`sk-proj-`, `sk-svcacct-`, `sk-admin-`, legacy `sk-`), Anthropic (`sk-ant-`), Google API (`AIza...`), Slack tokens & webhooks, structurally validated JWTs, PEM Private Keys, credentialed DB/broker connection strings, Bearer/Basic auth literals in bodies, npm, PyPI, SendGrid, Twilio, GitLab, Hugging Face, and Supabase (`sbp_`).
- **Deterministic PII scrubber:** Email addresses (skipping `git@host:repo` and code file extensions), strict E.164 international phones, credit cards validated with **IIN + Luhn mod-10**, US SSNs validated against **SSA rules**, and Brazilian CPFs validated with **Mod-11 check digits**.
- **Opt-in reversible placeholders (`reversible_placeholders: true`):** Replaces secrets with volatile per-session `[[BF_SECRET_01]]` tokens in RAM only (never persisted to disk) and restores them in buffered JSON and chunk-safely across SSE boundaries.

### Deterministic Loop Breaker

Computes a deterministic SHA-256 signature over each billable request's model, last 2 messages/items, and canonicalized tool call/result payloads (stripping volatile IDs, UUIDs, and timestamps). When identical calls hit `max_identical` inside the sliding `window`, BurnFuse blocks before egress with provider-native HTTP `429` without leaking any budget reservation.

### Hard Budget Caps (Pessimistic Reservation)

Estimates worst-case request cost from payload size, requested `max_tokens`, and `data/pricing.json`, atomically reserves that amount synchronously before network egress, streams SSE chunks directly to the client while extracting exact token usage, and reconciles exact spend on completion.

### JSONL + SHA-256 Receipts

Appends one canonical sorted-keys JSON line per request (`allowed`, `redacted`, `blocked_budget`, `blocked_loop`, `blocked_secret`, `blocked_kill`) through a serialized write queue. Zero raw secrets or PII are written to disk — only redacted kind labels (`dotenv:DATABASE_URL`, `secret:github_token`, `pii:email`).

## Explicit Limitations

- **Not an OS sandbox:** BurnFuse does not replace OS, container, or network isolation, and cannot prevent an agent with shell access from running `curl` directly and bypassing `*_BASE_URL`.
- **Approximate pricing table:** Cost calculations rely on the local versioned `data/pricing.json` table based on public list prices. Actual provider invoices may differ due to contractual discounts, batch pricing, or unreported prompt-caching tiers.
- **Local receipt tamper-evidence scope:** The SHA-256 JSONL hash chain detects post-hoc edits, deletions, or reordering of entries in a local file, but cannot prevent a local process with write access from rewriting the entire file from line 1.
- **Pre-egress estimation:** Token counts prior to upstream completion are conservatively estimated from request byte length and requested output limits; exact usage is reconciled once the response or SSE stream completes.
- **Pattern & literal scrubber scope:** Deterministic literal and regex matching cannot catch arbitrary unstructured high-entropy secrets that are neither present in `.env*` nor matched by a known pattern, and reversible placeholder restoration only restores exact `[[BF_SECRET_NN]]` / `[[BF_PII_NN]]` markers echoed verbatim by the model.
- **Bedrock SigV4, EventStream & Azure `api-version`:** Client-side AWS SigV4 signs the `Host` header (which changes when forwarding from `127.0.0.1` to `bedrock-runtime.<region>.amazonaws.com`), so use Bedrock API Keys (`Authorization: Bearer`) or an upstream SigV4 re-signing gateway. Binary Bedrock `application/vnd.amazon.eventstream` streams pass through untouched (skipping reversible placeholder restoration and reconciling budget via byte-length estimation). Azure OpenAI deployment routes (`/openai/deployments/...`) preserve `api-version` query parameters when `--upstream https://<resource>.openai.azure.com` is configured, and automatic `stream_options.include_usage` injection on streaming `/chat/completions` requires `api-version >= 2024-08-01-preview` (GA `2024-10-21`).

## Roadmap

| Milestone | Scope | Status |
|---|---|---|
| **Week 1** | Local loopback HTTP/SSE proxy (`127.0.0.1:4141`), Anthropic/OpenAI/Gemini/upstream streaming, `data/pricing.json`, pessimistic budget reservation, provider-native HTTP 429 | Done |
| **Week 2** | Deterministic loop breaker, `.env` / secret / PII egress scrubber (optional chunk-safe reversible placeholders), SHA-256 JSONL receipts + `burnfuse verify` | Done |
| **Week 3** | `burnfuse wrap -- <cmd>`, compact terminal TUI (`[k]` / `[r]` / `[q]` kill switch + non-TTY fallback), opt-in OTel GenAI (`v1.26+`) export, agent skill, OmniRoute guide, `v0.1.0` readiness | Done |

## Development

```bash
npm ci
npm run typecheck
npm run build
npm test
```

## Contributing

Contributions are welcome under **Apache-2.0** with **DCO (`git commit -s`)** — no CLA required. See [CONTRIBUTING.md](CONTRIBUTING.md) and browse [docs/GOOD_FIRST_ISSUES.md](docs/GOOD_FIRST_ISSUES.md) for scoped starter tasks.

## Security

To report a security vulnerability, see [SECURITY.md](SECURITY.md).

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
