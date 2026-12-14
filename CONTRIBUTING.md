# Contributing to BurnFuse

Thank you for your interest in contributing to BurnFuse.

## License & Developer Certificate of Origin (DCO)

BurnFuse is licensed under the **Apache License, Version 2.0** ([LICENSE](LICENSE)).

- **Inbound = Outbound:** Under Section 5 of the Apache License 2.0, any contribution intentionally submitted for inclusion in this repository is licensed under the terms and conditions of the Apache-2.0 license, with no additional Contributor License Agreement (CLA) required.
- **DCO Sign-off Required:** Every commit must include a `Signed-off-by` trailer certifying that you have the right to submit the work under the [Developer Certificate of Origin (DCO 1.1)](https://developercertificate.org/).

Sign off commits automatically with `-s`:

```bash
git commit -s -m "feat(pricing): add model entry"
```

This adds:

```text
Signed-off-by: Your Name <you@example.com>
```

## Development Requirements

- Node.js 20 or newer (`node -v`)
- npm 10+

### Local Workflow

```bash
npm ci
npm run typecheck
npm run build
npm test
```

## Code & Documentation Guidelines

1. **English-first:** Code, comments, tests, commit messages, documentation, and issue discussions must be written in English.
2. **Minimal runtime dependencies:** Keep runtime dependencies strictly minimal; prefer Node.js 20+ built-in APIs (`node:http`, `node:crypto`, `node:util`, `fetch`).
3. **Strict TypeScript (ESM):** All code must pass `npm run typecheck` with strict compiler checks enabled.
4. **Tests required:** Every new feature or bug fix must include automated Vitest unit or integration tests.
5. **No hype, verifiable claims:** Keep documentation direct, factual, and explicit about limitations.

## Pull Request Checklist

- [ ] Commits are signed off with `git commit -s` (DCO).
- [ ] `npm run typecheck` passes with zero errors.
- [ ] `npm run build` succeeds cleanly.
- [ ] `npm test` passes with new/updated tests covering your changes.
- [ ] Any updates to `data/pricing.json` cite public list pricing sources in the PR description.
