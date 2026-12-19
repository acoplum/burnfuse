import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EgressScrubber } from "../src/scrubber.js";

const TYPESCRIPT_FIXTURE = `
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";

/**
 * HTTP telemetry handler — supports Bearer token forwarding via upstream proxy.
 * Repository remote: git@github.com:example-org/sample-service.git
 * Compatible with @types/node@22.10.0 and vitest@2.1.8+build.20261214010203
 */
export interface ServiceOptions {
  host: string;
  port: number;
  requestId: string;
  createdAt: string;
  upstreamUrl: string;
}

export const DEFAULT_SERVICE_OPTIONS: ServiceOptions = {
  host: "127.0.0.1",
  port: 4141,
  requestId: "550e8400-e29b-41d4-a716-446655440000",
  createdAt: "2026-12-14T12:34:56.789+00:00",
  upstreamUrl: "postgres://\${DB_USER}:\${DB_PASS}@localhost:5432/analytics",
};

const IPV4_ADDR = "192.168.10.42";
const IPV6_ADDR = "2001:0db8:85a3:0000:0000:8a2e:0370:7334";
const SHA256_DIGEST = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const UNIX_MS = 1734179200123;
const SAMPLE_DOC_REFERENCE = "Basic authentication_middleware with Bearer authorization_flow";
const MODULE_REF = "handler@router.ts";

export function startService(opts = DEFAULT_SERVICE_OPTIONS): void {
  const srv = createServer((_req, res) => {
    res.writeHead(200, { "x-request-id": randomUUID() });
    res.end(JSON.stringify({ ok: true, ipv4: IPV4_ADDR, ipv6: IPV6_ADDR, hash: SHA256_DIGEST, ts: UNIX_MS, ref: MODULE_REF, doc: SAMPLE_DOC_REFERENCE }));
  });
  srv.listen(opts.port, opts.host, () => {
    const addr = srv.address() as AddressInfo;
    console.log(\`listening on \${addr.port}\`);
  });
}
`;

const PYTHON_FIXTURE = `
from __future__ import annotations

import hashlib
import logging
from dataclasses import dataclass
from datetime import datetime, timezone

logger = logging.getLogger("telemetry.worker")

@dataclass(frozen=True)
class WorkerConfig:
    version: str = "2.14.3-rc.1+20261214"
    bind_host: str = "127.0.0.1"
    bind_port: int = 8080
    database_template: str = "postgresql://<db_user>:<db_password>@127.0.0.1:5432/app"
    redis_local: str = "redis://127.0.0.1:6379/0"
    trace_uuid: str = "123e4567-e89b-12d3-a456-426614174000"
    started_at: str = "2026-12-14T08:15:30Z"
    build_epoch_ms: int = 1700000000000
    commit_sha: str = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"

def compute_fingerprint(payload: bytes) -> str:
    # Basic configuration hashing utility (no credentials stored here)
    return hashlib.sha256(payload).hexdigest()

if __name__ == "__main__":
    cfg = WorkerConfig()
    logger.info("started worker v%s at %s", cfg.version, datetime.now(timezone.utc).isoformat())
`;

const PACKAGE_AND_CONFIG_JSON_FIXTURE = JSON.stringify(
  {
    name: "@acme/sample-cli",
    version: "1.4.2-beta.3+20261214",
    type: "module",
    engines: { node: ">=20.11.0" },
    repository: {
      type: "git",
      url: "git+ssh://git@github.com:acme-corp/sample-cli.git",
    },
    dependencies: {
      yaml: "^2.7.0",
      undici: "^6.21.0",
    },
    devDependencies: {
      "@types/node": "^22.10.0",
      typescript: "^5.7.2",
      vitest: "^2.1.8",
    },
    config: {
      bindHost: "127.0.0.1",
      bindPort: 4141,
      cidrAllowList: ["10.0.0.0/8", "127.0.0.1/32", "172.16.0.0/12"],
      releaseTimestamp: "2026-12-14T12:00:00.000Z",
      checksumSha256: "2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae",
      schemaId: "urn:uuid:f47ac10b-58cc-4372-a567-0e02b2c3d479",
    },
  },
  null,
  2,
);

const YAML_CONFIG_FIXTURE = `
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
`;

const DOCS_AND_CHANGELOG_FIXTURE = `
# Release Notes — v0.14.2 (2026-12-14)

## Highlights
- Added support for OpenAI Responses API \`/v1/responses\` and Anthropic \`/v1/messages\`.
- Reduced median proxy latency on \`127.0.0.1:4141\` from 4.2ms to 1.8ms.
- Fixed chunked transfer encoding on Node.js v20.18.1 and v22.11.0.
- References: CVE-2025-12345, RFC-9110, ISO-8601 \`2026-12-14T15:45:00-03:00\`.
- Docker image digest: \`sha256:4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945\`.
- SemVer comparison: \`1.0.0-alpha+001 < 1.0.0+20130313144700 < 2.0.0-rc.1\`.
- Basic setup instructions: export \`OPENAI_BASE_URL=http://127.0.0.1:4141/openai/v1\`.
- Documentation note on PEM format mentions header text without key payload.
`;

const NUMERIC_EDGE_CASES_FIXTURE = JSON.stringify({
  unixSeconds: 1734179200,
  unixMillis: 1734179200123,
  unixMicros: 1734179200123456,
  snowflakeId: "1234567890123456789",
  orderNumbers: ["900-12-3456", "000-00-0000", "666-12-3456", "123-00-4567", "123-45-0000"],
  repeatedCpfs: ["111.111.111-11", "000.000.000-00", "999.999.999-99", "529.982.247-26"],
  invalidLuhnCards: ["4532-0151-1283-0367", "5425 2334 3010 9904", "4444-4444-4444-4444"],
  portsAndVersions: ["127.0.0.1:4141", "0.0.0.0:8080", "v2.14.3", "2026-12-14", "+2026-12-14"],
  uuids: [
    "550e8400-e29b-41d4-a716-446655440000",
    "0193c4a2-7b8e-7a10-9c3d-1a2b3c4d5e6f",
    "f47ac10b-58cc-4372-a567-0e02b2c3d479",
  ],
  ipAddresses: ["10.0.0.1", "172.16.254.1", "192.168.0.100", "::1", "fe80::1ff:fe23:4567:890a"],
  nearMissTokens: [
    "dop_v1_short_hex",
    "lin_api_tooshort",
    "npm_short",
    "SG.short.token",
    "CLOUDFLARE_API_TOKEN=short_placeholder",
    "VERCEL_TOKEN=dev_only",
    "TWILIO_AUTH_TOKEN=not_hex_0123456789abcdef01234567",
  ],
});

describe("Zero False-Positive Real-Code Fixture Suite", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "burnfuse-zfp-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createStrictScrubber(baseDir?: string): EgressScrubber {
    return new EgressScrubber(
      {
        load_dotenv: baseDir ? [".env"] : [],
        secrets: "redact",
        pii: "redact",
        reversible_placeholders: false,
      },
      { baseDir },
    );
  }

  it("produces 0 false positives on realistic TypeScript code", () => {
    const scrubber = createStrictScrubber();
    const matches = scrubber.scanString(TYPESCRIPT_FIXTURE);
    expect(matches).toEqual([]);
  });

  it("produces 0 false positives on realistic Python code", () => {
    const scrubber = createStrictScrubber();
    const matches = scrubber.scanString(PYTHON_FIXTURE);
    expect(matches).toEqual([]);
  });

  it("produces 0 false positives on realistic package.json and JSON configuration manifests", () => {
    const scrubber = createStrictScrubber();
    const res = scrubber.scrubPayload(Buffer.from(PACKAGE_AND_CONFIG_JSON_FIXTURE, "utf8"));
    expect(res.modified).toBe(false);
    expect(res.blocked).toBe(false);
    expect(res.detectedKinds).toEqual([]);
  });

  it("produces 0 false positives on realistic YAML configuration files", () => {
    const scrubber = createStrictScrubber();
    const matches = scrubber.scanString(YAML_CONFIG_FIXTURE);
    expect(matches).toEqual([]);
  });

  it("produces 0 false positives on realistic Markdown documentation and changelogs", () => {
    const scrubber = createStrictScrubber();
    const matches = scrubber.scanString(DOCS_AND_CHANGELOG_FIXTURE);
    expect(matches).toEqual([]);
  });

  it("produces 0 false positives on timestamps, UUIDs, IPv4/IPv6, semver, and invalid Luhn/SSN/CPF torture inputs", () => {
    const scrubber = createStrictScrubber();
    const res = scrubber.scrubPayload(Buffer.from(NUMERIC_EDGE_CASES_FIXTURE, "utf8"));
    expect(res.modified).toBe(false);
    expect(res.detectedKinds).toEqual([]);
  });

  it("produces 0 false positives across all fixtures even with a realistic .env containing trivial values", () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, ".env"),
      [
        "NODE_ENV=development",
        "DEPLOY_ENV=production",
        "PORT=4141",
        "DEBUG=true",
        "VERBOSE=false",
        "SHORT_KEY=abc123",
        "LOCAL_PROXY=http://127.0.0.1:4141",
        "LOCAL_API=http://localhost:8080/v1",
        "REAL_UNUSED_SECRET=super_secret_unused_token_xyz_999",
      ].join("\n"),
      "utf8",
    );

    const scrubber = createStrictScrubber(dir);
    // Only the real secret should be loaded; all 8 trivial values must be excluded.
    expect(scrubber.getSnapshot().dotenvEntriesLoaded).toBe(1);

    const combinedPayload = Buffer.from(
      JSON.stringify({
        model: "claude-sonnet-4",
        messages: [
          { role: "user", content: TYPESCRIPT_FIXTURE },
          { role: "assistant", content: PYTHON_FIXTURE },
          { role: "user", content: PACKAGE_AND_CONFIG_JSON_FIXTURE },
          { role: "user", content: YAML_CONFIG_FIXTURE },
          { role: "user", content: DOCS_AND_CHANGELOG_FIXTURE },
          { role: "user", content: NUMERIC_EDGE_CASES_FIXTURE },
        ],
      }),
      "utf8",
    );

    const result = scrubber.scrubPayload(combinedPayload);
    expect(result.modified).toBe(false);
    expect(result.blocked).toBe(false);
    expect(result.detectedKinds).toEqual([]);
    scrubber.close();
  });
});
