# Chaining BurnFuse with OmniRoute (`:20128`)

BurnFuse and [OmniRoute](https://github.com/cheaper-inference/OmniRoute) solve complementary problems:

- **OmniRoute (`127.0.0.1:20128`)** handles multi-provider model routing, fallbacks, and account quota pooling.
- **BurnFuse (`127.0.0.1:4141` or ephemeral port)** sits directly in front of your coding agent to enforce deterministic pre-egress guardrails: hard USD caps with pessimistic reservation, retry-loop breaking, `.env`/secret/PII scrubbing, manual `[k]` kill switch, and SHA-256 hash-chained JSONL receipts.

```text
  [Claude Code / Codex CLI / Gemini CLI]
                    │
    ANTHROPIC_BASE_URL / OPENAI_BASE_URL
                    ▼
     ┌─────────────────────────────┐
     │  BurnFuse (loopback proxy)  │  1. .env / secret / PII scrubber
     │  127.0.0.1:4141 (or wrap)   │  2. Loop breaker (3× / window 6)
     │                             │  3. Hard budget cap (pessimistic)
     │                             │  4. SHA-256 JSONL receipt + [k] kill
     └──────────────┬──────────────┘
                    │  http://127.0.0.1:20128/v1
                    ▼
     ┌─────────────────────────────┐
     │  OmniRoute (:20128)         │  Multi-provider routing & fallback
     └──────────────┬──────────────┘
                    ▼
        Anthropic │ OpenAI │ Gemini │ OpenRouter │ Ollama
```

## Prerequisites

- Node.js 20 or newer (`node -v`)
- OmniRoute running locally on `http://127.0.0.1:20128`

## Step 1: Verify OmniRoute is Listening

Confirm your local OmniRoute gateway responds on port `20128`:

```bash
curl -fsS http://127.0.0.1:20128/v1/models | head -c 200
```

## Step 2: Configure `.burnfuse.yaml` (Optional)

You can pass `--upstream http://127.0.0.1:20128/v1` on every command or save it once in your project's `.burnfuse.yaml`:

```yaml
port: 4141
host: 127.0.0.1
upstream: http://127.0.0.1:20128/v1

budgets:
  session_usd: 5.00
  hourly_usd: 10.00
  daily_usd: 25.00
  max_tokens_per_request: 150000
  on_exceed: block

loop_breaker:
  enabled: true
  window: 6
  max_identical: 3
  action: block

egress:
  load_dotenv: [".env", ".env.local"]
  secrets: redact
  pii: redact
  reversible_placeholders: false

receipt:
  path: ".burnfuse/session.jsonl"
  hash_chain: true
  otel_endpoint: ""
```

## Step 3: Run Claude Code or Codex Through BurnFuse → OmniRoute

### Option A: One-Command Wrapper (`burnfuse wrap`)

`burnfuse wrap` binds an isolated ephemeral loopback port (`127.0.0.1:0`), injects `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, `GEMINI_API_BASE_URL`, and `BURNFUSE_PROXY_URL` into the child process only, and flushes the receipt when the agent exits:

```bash
# Claude Code -> BurnFuse -> OmniRoute
npx github:acoplum/burnfuse wrap --upstream http://127.0.0.1:20128/v1 --cap 5.00 --redact-env -- claude

# Codex CLI -> BurnFuse -> OmniRoute
npx github:acoplum/burnfuse wrap --upstream http://127.0.0.1:20128/v1 --cap 5.00 --redact-env -- codex
```

For instant zero-build startup, substitute the pre-built GitHub Release tarball (`npx https://github.com/acoplum/burnfuse/releases/download/v0.1.0/burnfuse-0.1.0.tgz ...`) or install globally once with `npm i -g https://github.com/acoplum/burnfuse/releases/download/v0.1.0/burnfuse-0.1.0.tgz`.

BurnFuse automatically deduplicates overlapping `/v1` path segments when joining with `http://127.0.0.1:20128/v1`:

| Incoming request to BurnFuse | Forwarded upstream URL |
|---|---|
| `/anthropic/v1/messages` | `http://127.0.0.1:20128/v1/messages` |
| `/openai/v1/chat/completions` | `http://127.0.0.1:20128/v1/chat/completions` |
| `/openai/v1/responses` | `http://127.0.0.1:20128/v1/responses` |
| `/upstream/v1/chat/completions` | `http://127.0.0.1:20128/v1/chat/completions` |

### Option B: Dedicated BurnFuse Terminal Pane (Live TUI + `[k]` Kill Switch)

Terminal 1 (interactive dashboard with `[k]` kill switch):

```bash
npx github:acoplum/burnfuse --cap 5.00 --redact-env --upstream http://127.0.0.1:20128/v1
```

Terminal 2 (point your coding agent at BurnFuse):

```bash
# Claude Code
export ANTHROPIC_BASE_URL=http://127.0.0.1:4141/anthropic
claude

# Codex CLI / OpenAI SDK
export OPENAI_BASE_URL=http://127.0.0.1:4141/openai/v1
codex
```

## Step 4: Verify the Session Receipt Offline

After the session completes, verify the SHA-256 hash chain offline:

```bash
npx github:acoplum/burnfuse verify .burnfuse/session.jsonl
# ✓ 18 events verified (SHA-256 chain intact) · $1.42 spent · 2 redactions · 1 block
```

## Recipe 1: Running Claude Code + Codex Simultaneously (`x-burnfuse-session`)

When multiple agents or terminals share a single BurnFuse (`:4141`) → OmniRoute (`:20128`) proxy instance, pass a distinct `x-burnfuse-session` request header per agent so BurnFuse isolates loop-breaker history and tags each receipt event with its session ID:

```bash
# Shared BurnFuse proxy in front of OmniRoute
npx github:acoplum/burnfuse --port 4141 --cap 10.00 --redact-env --upstream http://127.0.0.1:20128/v1
```

In separate agent shells or custom SDK clients, set `x-burnfuse-session` per workload:

```bash
# Terminal A (Claude Code / Anthropic-compatible client)
ANTHROPIC_BASE_URL=http://127.0.0.1:4141/anthropic \
ANTHROPIC_CUSTOM_HEADERS="x-burnfuse-session: claude-feature-auth" \
claude

# Terminal B (OpenAI-compatible client / script)
curl -s http://127.0.0.1:4141/openai/v1/chat/completions \
  -H "content-type: application/json" \
  -H "x-burnfuse-session: codex-tests" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"ping"}]}'
```

**Caveats:**
- `budgets.session_usd` applies to the shared BurnFuse process; if you want completely independent USD caps per agent, launch two `burnfuse wrap` commands instead (each binds its own ephemeral port).
- Not all CLI wrappers forward `ANTHROPIC_CUSTOM_HEADERS` or custom HTTP headers; verify your client sends `x-burnfuse-session` if you rely on per-session receipt filtering.

## Recipe 2: Exporting OTel GenAI Spans to a Local Collector (Docker Compose)

To inspect latency, model routing, token counts, and BurnFuse safety actions (`burnfuse.action`, `burnfuse.redacted_kinds`) alongside OmniRoute, start a local OTLP/HTTP collector such as Jaeger (`v2`) or Arize Phoenix with Docker Compose:

```yaml
# docker-compose.otel.yml
services:
  jaeger:
    image: jaegertracing/jaeger:2.5.0
    ports:
      - "127.0.0.1:16686:16686" # Jaeger UI
      - "127.0.0.1:4318:4318"   # OTLP/HTTP receiver
```

Start the collector and pass `--otel-endpoint http://127.0.0.1:4318/v1/traces` to BurnFuse:

```bash
docker compose -f docker-compose.otel.yml up -d

npx github:acoplum/burnfuse wrap \
  --upstream http://127.0.0.1:20128/v1 \
  --cap 5.00 \
  --otel-endpoint http://127.0.0.1:4318/v1/traces \
  -- claude
```

Open `http://127.0.0.1:16686` (Jaeger UI) to view exported `gen_ai.*` spans.

**Caveats:**
- OTel export is **off by default** and only active when `--otel-endpoint` (or `receipt.otel_endpoint` in `.burnfuse.yaml`) is non-empty.
- Exports time out asynchronously after 2 seconds so collector downtime never blocks agent requests.
- Prompts, model responses, and raw secret/PII values are never included in OTel span payloads.

## Notes & Troubleshooting

- **Pricing accuracy on routed models:** BurnFuse computes cost from the model name reported in the request/response using `data/pricing.json` (falling back to conservative default rates for unrecognized model aliases). If OmniRoute exposes custom aliases or third-party models, pass a custom table with `--pricing ./my-pricing.json` or open a PR to update `data/pricing.json`.
- **Loopback-only safety:** BurnFuse refuses to bind to `0.0.0.0` unless `--allow-non-loopback` is passed explicitly. Keep both BurnFuse and OmniRoute bound to `127.0.0.1` for local development.
- **No double buffering:** BurnFuse forwards SSE chunks immediately while parsing token usage in flight, adding minimal local loopback latency in front of OmniRoute.
