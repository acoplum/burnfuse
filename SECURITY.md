# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in BurnFuse, please **do not** open a public GitHub issue.

Report it privately via email to: **contato@acoplum.com**

Include as much of the following as possible:

- A clear description of the vulnerability and its potential impact.
- Minimal reproduction steps or a proof-of-concept request/configuration.
- The version or commit SHA affected and your Node.js version.

We aim to acknowledge reports within 3 business days and coordinate a fix before public disclosure.

## Security Model & Scope

BurnFuse is designed to run locally on a developer workstation:

- **Loopback-only by default:** The proxy binds to `127.0.0.1` and refuses non-loopback bind addresses (such as `0.0.0.0`) unless explicitly overridden via `--allow-non-loopback` or `allow_non_loopback: true`.
- **No telemetry or third-party reporting:** Requests are forwarded only to the upstream API provider or explicit upstream URL you configure.
- **Explicit non-goals:** BurnFuse is an application-layer HTTP proxy, not an OS sandbox. It cannot prevent a local process with shell or network access from bypassing `*_BASE_URL` and calling an API directly.

## Supported Versions

During pre-release development (`0.1.0-alpha.*`), security fixes are applied to the latest `main` branch.
