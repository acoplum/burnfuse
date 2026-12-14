# Good First Issues (v0.1.0 Launch Backlog)

These five scoped issues are designed for first-time contributors. Every PR is accepted under **Apache-2.0** with **DCO (`git commit -s`)** — no CLA required. See [CONTRIBUTING.md](../CONTRIBUTING.md) for local setup and checks.

---

## 1. `pricing`: Add public list pricing for DeepSeek, Qwen, Mistral, and OpenRouter models

- **Labels:** `good first issue`, `pricing`, `help wanted`
- **Files:** `data/pricing.json`, `test/pricing.test.ts`
- **Goal:** Expand `data/pricing.json` with verified public list prices (USD per 1M tokens: `input`, `output`, `cache_read`, `cache_write`) for widely used coding-agent models from DeepSeek (`deepseek-chat`, `deepseek-reasoner`), Qwen (`qwen3-coder`, `qwen-2.5-coder-32b`), Mistral (`codestral-latest`, `mistral-large-latest`), and common OpenRouter provider-prefixed aliases.
- **Acceptance criteria:**
  - Cite official provider pricing URLs and retrieval dates in the PR description.
  - Add unit tests in `test/pricing.test.ts` verifying exact lookup, provider prefix stripping (`openrouter/...`), and cost math.
  - `npm run typecheck && npm run build && npm test` passes green.

---

## 2. `scrubber`: Add detectors and zero-false-positive tests for Cloudflare, DigitalOcean, Linear, and npm granular tokens

- **Labels:** `good first issue`, `scrubber`, `security`
- **Files:** `src/scrubber.ts`, `test/scrubber.test.ts`, `test/zero-fp-fixtures.test.ts`
- **Goal:** Expand high-precision secret detection in `SECRET_PATTERNS` (which already covers 23 patterns including AWS, GitHub, Stripe, OpenAI, Anthropic, Google API, Slack, JWT, PEM, connection strings, npm, PyPI, SendGrid, Twilio, GitLab, Hugging Face, and Supabase `sbp_`) with additional real-world developer tokens such as Cloudflare API tokens, DigitalOcean (`dop_v1_`), Linear (`lin_api_`), Vercel, and granular Twilio/SendGrid variants, while maintaining strict zero false positives on source code fixtures.
- **Acceptance criteria:**
  - Every new pattern includes at least one positive redaction test and one negative near-miss fixture in `test/zero-fp-fixtures.test.ts`.
  - No regex with catastrophic backtracking (keep linear-time character classes and bounded quantifiers).
  - Never commit real credentials — use synthetically generated test tokens only.

---

## 3. `presets`: Add `burnfuse wrap` presets for Cursor CLI, OpenCode, Aider, and Cline

- **Labels:** `good first issue`, `cli`, `enhancement`
- **Files:** `src/wrap.ts`, `src/cli.ts`, `test/wrap.integration.test.ts`, `README.md`
- **Goal:** Add ergonomic preset flags or sub-aliases for popular coding-agent CLIs (Cursor CLI, OpenCode, Aider, Cline) so users can wrap agents that read tool-specific base URL environment variables (e.g. `OPENAI_API_BASE` for Aider) in addition to `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, and `GEMINI_API_BASE_URL`.
- **Acceptance criteria:**
  - Preserve `spawn(..., { shell: false })` and child-only environment isolation.
  - Add deterministic unit tests verifying injected env vars per preset without mutating parent `process.env`.
  - Document each preset concisely in `README.md`.

---

## 4. `providers`: Add AWS Bedrock and Azure OpenAI token-usage extraction and routing

- **Labels:** `good first issue`, `providers`, `enhancement`
- **Files:** `src/routing.ts`, `src/providers/`, `test/routing.test.ts`, `test/sse-parsers.test.ts`
- **Goal:** Add route handling and token-usage parsing for Azure OpenAI (`/openai/deployments/<deployment>/chat/completions?api-version=...`) and AWS Bedrock InvokeModel / Converse JSON payloads so enterprise developers running agents against cloud-hosted endpoints get accurate cost accounting and pre-egress budget enforcement.
- **Acceptance criteria:**
  - Preserve zero-buffering streaming passthrough.
  - Add unit tests covering request model extraction, usage parsing (input/output/cache tokens), and provider-native HTTP `429` error responses.
  - Zero new runtime dependencies.

---

## 5. `docs`: Expand the `Claude Code → BurnFuse → OmniRoute` guide with multi-provider fallback & OTel collector recipes

- **Labels:** `good first issue`, `documentation`
- **Files:** `docs/omniroute.md`, `README.md`
- **Goal:** Build on [docs/omniroute.md](omniroute.md) with tested practical recipes for:
  1. Running Claude Code + Codex simultaneously against a shared BurnFuse + OmniRoute instance with per-session headers (`x-burnfuse-session`).
  2. Forwarding opt-in OTel GenAI spans (`--otel-endpoint http://127.0.0.1:4318/v1/traces`) to a local Grafana Tempo / Jaeger / Phoenix container using Docker Compose.
- **Acceptance criteria:**
  - Commands tested on Node.js 20+ with verified outputs.
  - Direct, factual tone with explicit caveats (no hype).
