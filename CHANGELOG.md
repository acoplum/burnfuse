# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Bedrock and Azure OpenAI setup examples (#16):** documented the
  `--upstream` value and client base URL for both providers in the
  README Quickstart, including the Bedrock SigV4 limitation, the
  EventStream placeholder-restore caveat, estimated Bedrock streaming
  usage, and the Azure `api-version` requirement.

## [0.2.0] - 2026-12-19

### Added

- **Expanded egress secret detectors & zero-FP fixtures (#6, thanks @iannini25):** Added detectors and zero-false-positive fixture tests for DigitalOcean (`do[opr]_v1_*`), Linear (`lin_api_*`), Cloudflare API tokens, Vercel tokens, Twilio Auth Tokens, broader SendGrid keys, and granular npm tokens (`npm_*` with `_`/`-`).
- **DeepSeek, Qwen, and Mistral pricing + OpenRouter prefix normalization (#7, thanks @iannini25):** Added public list pricing entries in `data/pricing.json` for `deepseek-chat`, `deepseek-reasoner`, `qwen3-coder`, `qwen-2.5-coder-32b`, `codestral-latest`, and `mistral-large-latest`, plus OpenRouter `vendor/model` prefix normalization in `PricingCatalog`.
- **Agent presets for `burnfuse wrap --preset <name>` (#8, thanks @iannini25):** Added `--preset` support in `burnfuse wrap` for `cursor`, `opencode`, `aider`, and `cline` with tailored environment variable injection and CLI validation.
- **Expanded OmniRoute multi-session & OTel collector guide (#10, thanks @iannini25):** Expanded [docs/omniroute.md](docs/omniroute.md) with multi-session header tagging (`x-burnfuse-session`), fallback routing patterns, and OpenTelemetry Collector export recipes.
- **SlopVet deterministic PR gate in CI (#11):** Added a read-only `SlopVet PR Gate` job (`acoplum/slopvet@v0`) to `.github/workflows/ci.yml` for pull requests.

## [0.1.0]

### Added

- **Local loopback HTTP/SSE proxy (`127.0.0.1:4141`):** Zero-config loopback proxy built on `node:http`, `node:crypto`, `yaml`, and native `fetch` with unbuffered SSE streaming and explicit `--allow-non-loopback` opt-in required to bind outside loopback (`127.0.0.1`, `localhost`, `::1`).
- **Multi-provider routing (Anthropic, OpenAI, Gemini, OmniRoute):** Prefix-based routing (`/anthropic`, `/openai/v1`, `/gemini`), custom upstream forwarding (including [OmniRoute](docs/omniroute.md) on `:20128`, OpenRouter, LiteLLM, and Ollama), and provider-native HTTP `429` error responses carrying `x-should-retry: false` and `x-burnfuse-blocked` headers.
- **Pessimistic budget caps with concurrency safety:** Atomic pre-egress worst-case cost reservation against session, sliding 1-hour, and sliding 24-hour USD caps plus `max_tokens_per_request` using a versioned `data/pricing.json` table, with exact post-stream token usage reconciliation and race-safe reservation handling for concurrent agent requests.
- **Deterministic loop breaker:** Pre-egress detection of repeated normalized requests (SHA-256 over model, last 2 messages/items, and canonicalized tool calls/results with volatile IDs, UUIDs, and timestamps stripped), blocking at `max_identical` (`3`) within a sliding `window` (`6`) without leaking budget reservations.
- **`.env`, 23-secret, and validated-PII egress scrubber:** Live-reloaded `.env*` literal matcher (skipping trivial short/port/boolean/localhost values), 23 high-precision credential patterns (AWS, GitHub, Stripe, OpenAI, Anthropic, Google API, Slack, JWT, PEM private keys, credentialed DB/broker URLs, Bearer/Basic body literals, npm, PyPI, SendGrid, Twilio, GitLab, Hugging Face, Supabase), and checksum-validated PII matchers (emails skipping `git@host:repo`, strict E.164 international phones, IIN + Luhn mod-10 cards, SSA-validated US SSNs, Mod-11 Brazilian CPFs).
- **Chunk-safe SSE reversible placeholders (opt-in):** Volatile in-memory `[[BF_SECRET_NN]]` / `[[BF_PII_NN]]` placeholder substitution (`reversible_placeholders: true`) that restores redacted values across buffered JSON and arbitrary SSE chunk boundaries without persisting raw values to disk.
- **SHA-256 hash-chained JSONL receipts & `burnfuse verify`:** Serialized canonical sorted-keys JSONL logging (`.burnfuse/session.jsonl`) chaining `prev_hash -> event_hash` from `"genesis"` with zero raw secrets or PII persisted, paired with offline `burnfuse verify <file>` verification (exit `0` intact, `1` tampered/reordered/corrupted, `2` missing/usage error).
- **One-command process wrapper (`burnfuse wrap -- <cmd>`):** Spawns an isolated ephemeral loopback proxy (`127.0.0.1:0` unless `--port` is set), injects `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, `GEMINI_API_BASE_URL`, and `BURNFUSE_PROXY_URL` strictly into the child process environment, flushes receipts and OTel spans on exit, and propagates the child's exact exit code.
- **Compact ANSI TUI with manual kill switch (`[k]` / `[r]` / `[q]`):** Zero-dependency interactive terminal panel displaying live spend, redactions, blocks, and per-model usage with instant `[k]` manual kill switch (HTTP `429`, `action: "blocked_kill"`), `[r]` rearm, `[q]` clean shutdown, and plain structured log fallback in non-TTY/CI environments (`--no-tui`).
- **Opt-in OpenTelemetry GenAI (`v1.26+`) export:** Lightweight OTLP/HTTP JSON trace exporter (strictly disabled by default, zero external OTel SDK dependencies, 2s non-blocking async timeout) emitting standard `gen_ai.*` and `burnfuse.*` attributes with zero prompt, response, or raw secret/PII payloads.
- **Agent skill & guides:** Bundled coding-agent skill at [skills/burnfuse/SKILL.md](skills/burnfuse/SKILL.md), step-by-step OmniRoute chaining guide at [docs/omniroute.md](docs/omniroute.md), split-screen architecture visual (`docs/before-after.svg`), and starter tasks at [docs/GOOD_FIRST_ISSUES.md](docs/GOOD_FIRST_ISSUES.md).
- **GitHub-native distribution (`npx github:acoplum/burnfuse` & pre-built Release tarball):** `package.json` `prepare` build hook for direct `npx github:acoplum/burnfuse` execution plus pre-built GitHub Release tarballs (`burnfuse-0.1.0.tgz`) with `SHA256SUMS.txt` checksums for instant zero-build startup (`npx https://github.com/acoplum/burnfuse/releases/download/v0.1.0/burnfuse-0.1.0.tgz` or `npm i -g ...`).
- **Apache-2.0 + DCO repository governance:** `LICENSE`, `CONTRIBUTING.md`, `SECURITY.md`, GitHub issue templates, and CI matrix across Node 20 and Node 22.

[Unreleased]: https://github.com/acoplum/burnfuse/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/acoplum/burnfuse/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/acoplum/burnfuse/releases/tag/v0.1.0
