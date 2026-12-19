import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DotenvSecretStore, isTrivialEnvValue, parseDotenvContent } from "../src/dotenv-loader.js";
import {
  EgressScrubber,
  isValidBasicAuthToken,
  isValidCpf,
  isValidCreditCard,
  isValidInternationalPhone,
  isValidJwt,
  isValidLuhn,
  isValidSsn,
  PlaceholderVault,
  restorePlaceholdersInJson,
  StreamingPlaceholderRestorer,
} from "../src/scrubber.js";

// Build synthetic test fixtures dynamically so static repository blobs never trigger secret scanners.
const SYNTH = {
  awsAccessKey: ["AKIA", "IOSFODNN7EXAMPLE"].join(""),
  awsSecretKey: ["wJalrXUtnFEMI/", "K7MDENG/bPxRfiCYEXAMPLEKEY"].join(""),
  ghClassic: ["ghp_", "0123456789abcdefghijklmnopqrstuvwxyz"].join(""),
  ghOauth: ["gho_", "9876543210zyxwvutsrqponmlkjihgfedcba"].join(""),
  ghFinePat: ["github_pat_", "11ABCDEFG0123456789abc_DEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdef"].join(""),
  stripeLive: ["sk_live_", "51MockTestOnlyKey0123456789abcdef"].join(""),
  stripeRestricted: ["rk_live_", "51MockRestricted0123456789abcdef"].join(""),
  stripeWebhook: ["whsec_", "MockWebhookSecret0123456789abcdef"].join(""),
  openaiProj: ["sk-proj-", "MockOpenAiProjKey0123456789abcdefXYZ"].join(""),
  openaiLegacy: ["sk-", "MockLegacy0123456789abcdef0123456789"].join(""),
  anthropicKey: ["sk-ant-", "api03-MockAnthropicKey0123456789abcdef"].join(""),
  googleApi: ["AIza", "SyMockGoogleApiKey0123456789abcdefg"].join(""),
  slackBot: ["xoxb-", "123456789012-1234567890123-MockSlackTokenAbCdEf"].join(""),
  slackUser: ["xoxp-", "123456789012-987654321098-MockSlackUserTokenXY"].join(""),
  slackWebhook: [
    "https://hooks.slack.com/services/",
    "T00000001/B00000002/MockWebhookSecretToken98765",
  ].join(""),
  sendgrid: [
    "SG.",
    "0123456789abcdefghijkl",
    ".",
    "0123456789abcdefghijklmnopqrstuvwxyzABCDEFG",
  ].join(""),
  twilio: ["SK", "0123456789abcdef0123456789abcdef"].join(""),
  twilioAuth: ["0123456789abcdef", "fedcba9876543210"].join(""),
  sendgridGranular: [
    "SG.",
    "0123456789abcdefghij",
    ".",
    "0123456789abcdefghijklmnopqrstuvwxyzABCDEF",
  ].join(""),
  npm: ["npm_", "0123456789abcdefghijklmnopqrstuvwxyz"].join(""),
  npmGranular: ["npm_", "0123456789abcdef_gran-ular0123456789"].join(""),
  digitalOcean: ["dop_v1_", "0123456789abcdef".repeat(4)].join(""),
  linear: ["lin_api_", "MockLinearApiKey0123456789abcdefghijklmnop"].join(""),
  cloudflare: ["cfMockApiToken_0123456789abcdefghijklmno"].join(""),
  vercel: ["vcpMockVercelToken_0123456789abcdef"].join(""),
  pypi: ["pypi-", "AgEIcHlwaS5vcmcCMDAwMDAwMDAtMDAwMC0wMDAwLTAwMDAtMDAwMDAwMDAwMDAw"].join(""),
  gitlab: ["glpat-", "MockGitLabToken0123456789"].join(""),
  hf: ["hf_", "MockHuggingFaceToken0123456789abcd"].join(""),
  supabase: ["sbp_", "0123456789abcdef0123456789abcdef01234567"].join(""),
  pem: [
    "-----BEGIN RSA",
    " PRIVATE KEY-----\nMIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7MhgwDummyKeyBody\n-----END RSA",
    " PRIVATE KEY-----",
  ].join(""),
  postgresUrl: ["postgres://", "svc_user:Sup3rS3cretPass@db.internal:5432/prod_db"].join(""),
  mongoSrvUrl: ["mongodb+srv://", "app_writer:M0ng0Pass99@cluster0.example.net/orders"].join(""),
  redisUrl: ["rediss://", "default:R3disSecret99@cache.internal:6379/0"].join(""),
  jwt: [
    Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"),
    Buffer.from(JSON.stringify({ sub: "user_42", role: "admin" })).toString("base64url"),
    "MockSignatureSegment0123456789abcd",
  ].join("."),
  bearer: ["Bearer ", "tok_live_9f8e7d6c5b4a3210fedcba987654"].join(""),
  basic: ["Basic ", Buffer.from("service_account:top_secret_pw").toString("base64")].join(""),
};

describe(".env loader & trivial value filtering", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "burnfuse-env-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses .env syntax (export, quotes, escape sequences, inline comments) and ignores missing files", () => {
    const parsed = parseDotenvContent(
      [
        "# comment line",
        "export SERVICE_SECRET='single_quoted_secret_#1'",
        'QUOTED_SECRET="line1\\nline2_secret_value"',
        "UNQUOTED_TOKEN=plain_secret_token_99 # trailing comment",
        "URL_WITH_HASH=postgres://u:pass#123@db.internal:5432/app",
        "INVALID LINE WITHOUT EQUALS",
      ].join("\n"),
    );

    expect(parsed).toEqual([
      { key: "SERVICE_SECRET", value: "single_quoted_secret_#1" },
      { key: "QUOTED_SECRET", value: "line1\nline2_secret_value" },
      { key: "UNQUOTED_TOKEN", value: "plain_secret_token_99" },
      { key: "URL_WITH_HASH", value: "postgres://u:pass#123@db.internal:5432/app" },
    ]);

    const dir = makeTempDir();
    const store = new DotenvSecretStore([".env", ".env.missing"], dir);
    expect(store.size()).toBe(0);
    store.close();
  });

  it("filters trivial values (<8 chars, ports, booleans, env modes, uncredentialed localhost URLs) while keeping real secrets", () => {
    expect(isTrivialEnvValue("abc123")).toBe(true);
    expect(isTrivialEnvValue("3000")).toBe(true);
    expect(isTrivialEnvValue("123456789")).toBe(true);
    expect(isTrivialEnvValue("true")).toBe(true);
    expect(isTrivialEnvValue("false")).toBe(true);
    expect(isTrivialEnvValue("development")).toBe(true);
    expect(isTrivialEnvValue("production")).toBe(true);
    expect(isTrivialEnvValue("test")).toBe(true);
    expect(isTrivialEnvValue("aaaaaaaaaa")).toBe(true);
    expect(isTrivialEnvValue("http://localhost:3000/api")).toBe(true);
    expect(isTrivialEnvValue("http://127.0.0.1:4141/v1")).toBe(true);
    expect(isTrivialEnvValue("postgres://localhost:5432/dev")).toBe(true);

    // Credentialed localhost URLs and real secrets MUST NOT be filtered out.
    expect(isTrivialEnvValue("postgres://admin:secretPass99@localhost:5432/dev")).toBe(false);
    expect(isTrivialEnvValue("my_custom_prod_secret_987")).toBe(false);
  });

  it("reloads .env entries cleanly when file mtime or contents change on disk", () => {
    const dir = makeTempDir();
    const envFile = join(dir, ".env");
    writeFileSync(envFile, "CUSTOM_TOKEN=initial_secret_value_01\nPORT=4141\n", "utf8");

    const store = new DotenvSecretStore([".env"], dir);
    expect(store.getEntries().map((e) => e.key)).toEqual(["CUSTOM_TOKEN"]);

    writeFileSync(
      envFile,
      "CUSTOM_TOKEN=rotated_secret_value_02\nSECOND_KEY=another_secret_value_99\n",
      "utf8",
    );
    const future = new Date(Date.now() + 5000);
    utimesSync(envFile, future, future);

    expect(store.refreshIfChanged()).toBe(true);
    expect(store.getEntries().map((e) => e.key).sort()).toEqual(["CUSTOM_TOKEN", "SECOND_KEY"]);
    expect(store.getEntries().some((e) => e.value === "rotated_secret_value_02")).toBe(true);
    expect(store.getEntries().some((e) => e.value === "initial_secret_value_01")).toBe(false);
    store.close();
  });
});

describe("Egress Scrubber — secrets, PII, modes, and reversible placeholders", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "burnfuse-scrub-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detects and redacts all high-precision secret patterns (~23 patterns)", () => {
    const scrubber = new EgressScrubber({
      load_dotenv: [],
      secrets: "redact",
      pii: "off",
      reversible_placeholders: false,
    });

    const cases: Array<[string, string, string]> = [
      ["secret:aws_access_key_id", `key=${SYNTH.awsAccessKey}`, SYNTH.awsAccessKey],
      [
        "secret:aws_secret_access_key",
        `AWS_SECRET_ACCESS_KEY="${SYNTH.awsSecretKey}"`,
        SYNTH.awsSecretKey,
      ],
      ["secret:github_token", `token: ${SYNTH.ghClassic}`, SYNTH.ghClassic],
      ["secret:github_token", `oauth: ${SYNTH.ghOauth}`, SYNTH.ghOauth],
      ["secret:github_pat", `pat: ${SYNTH.ghFinePat}`, SYNTH.ghFinePat],
      ["secret:stripe_live_key", `stripe=${SYNTH.stripeLive}`, SYNTH.stripeLive],
      ["secret:stripe_live_key", `restricted=${SYNTH.stripeRestricted}`, SYNTH.stripeRestricted],
      ["secret:stripe_webhook_secret", `wh=${SYNTH.stripeWebhook}`, SYNTH.stripeWebhook],
      ["secret:openai_api_key", `oai=${SYNTH.openaiProj}`, SYNTH.openaiProj],
      ["secret:openai_api_key", `legacy=${SYNTH.openaiLegacy}`, SYNTH.openaiLegacy],
      ["secret:anthropic_api_key", `ant=${SYNTH.anthropicKey}`, SYNTH.anthropicKey],
      ["secret:google_api_key", `gcp=${SYNTH.googleApi}`, SYNTH.googleApi],
      ["secret:slack_token", `bot=${SYNTH.slackBot}`, SYNTH.slackBot],
      ["secret:slack_token", `user=${SYNTH.slackUser}`, SYNTH.slackUser],
      ["secret:slack_webhook", `hook=${SYNTH.slackWebhook}`, SYNTH.slackWebhook],
      ["secret:sendgrid_api_key", `sg=${SYNTH.sendgrid}`, SYNTH.sendgrid],
      ["secret:sendgrid_api_key", `sg2=${SYNTH.sendgridGranular}`, SYNTH.sendgridGranular],
      ["secret:twilio_api_key", `tw=${SYNTH.twilio}`, SYNTH.twilio],
      ["secret:twilio_auth_token", `TWILIO_AUTH_TOKEN="${SYNTH.twilioAuth}"`, SYNTH.twilioAuth],
      ["secret:npm_token", `npm=${SYNTH.npm}`, SYNTH.npm],
      ["secret:npm_token", `npm2=${SYNTH.npmGranular}`, SYNTH.npmGranular],
      ["secret:digitalocean_token", `do=${SYNTH.digitalOcean}`, SYNTH.digitalOcean],
      ["secret:linear_api_key", `lin=${SYNTH.linear}`, SYNTH.linear],
      ["secret:cloudflare_api_token", `CLOUDFLARE_API_TOKEN="${SYNTH.cloudflare}"`, SYNTH.cloudflare],
      ["secret:vercel_token", `VERCEL_TOKEN="${SYNTH.vercel}"`, SYNTH.vercel],
      ["secret:pypi_token", `pypi=${SYNTH.pypi}`, SYNTH.pypi],
      ["secret:gitlab_pat", `gl=${SYNTH.gitlab}`, SYNTH.gitlab],
      ["secret:huggingface_token", `hf=${SYNTH.hf}`, SYNTH.hf],
      ["secret:supabase_token", `sb=${SYNTH.supabase}`, SYNTH.supabase],
      ["secret:pem_private_key", `cert:\n${SYNTH.pem}\ndone`, "BEGIN RSA PRIVATE KEY"],
      ["secret:connection_string", `db=${SYNTH.postgresUrl}`, "Sup3rS3cretPass"],
      ["secret:connection_string", `mongo=${SYNTH.mongoSrvUrl}`, "M0ng0Pass99"],
      ["secret:connection_string", `redis=${SYNTH.redisUrl}`, "R3disSecret99"],
      ["secret:jwt", `jwt=${SYNTH.jwt}`, SYNTH.jwt],
      ["secret:bearer_token", `Authorization: ${SYNTH.bearer}`, "tok_live_9f8e7d6c5b4a"],
      ["secret:basic_auth", `Authorization: ${SYNTH.basic}`, "c2VydmljZV9hY2NvdW50"],
    ];

    for (const [expectedKind, input, forbiddenLeak] of cases) {
      const res = scrubber.scrubString(input);
      expect(res.modified, `expected match for ${expectedKind}`).toBe(true);
      expect(res.redactedKinds, `expected kind ${expectedKind}`).toContain(expectedKind);
      expect(res.text).not.toContain(forbiddenLeak);
    }

    // Validators reject fake/prose JWT & Basic auth strings.
    expect(isValidJwt("eyJub3Rqc29u.eyJub3Rqc29u.signature1234567890")).toBe(false);
    expect(isValidBasicAuthToken("configuration")).toBe(false);
    expect(scrubber.scrubString("Basic configuration and Bearer authentication_middleware").modified).toBe(false);
  });

  it("validates credit cards strictly with Luhn + network IIN and rejects non-card numbers & timestamps", () => {
    // Valid Visa (Luhn valid), Mastercard (Luhn valid), Amex (Luhn valid)
    const visa = ["4532", "0151", "1283", "0366"].join("-");
    const mc = ["5425", "2334", "3010", "9903"].join(" ");
    const amex = ["3782", "822463", "10005"].join("-");

    expect(isValidLuhn(visa)).toBe(true);
    expect(isValidCreditCard(visa)).toBe(true);
    expect(isValidCreditCard(mc)).toBe(true);
    expect(isValidCreditCard(amex)).toBe(true);

    // Invalid Luhn (last digit flipped)
    expect(isValidCreditCard(["4532", "0151", "1283", "0367"].join("-"))).toBe(false);
    // Repeated digits & 13-digit Unix ms timestamps
    expect(isValidCreditCard("4444-4444-4444-4444")).toBe(false);
    expect(isValidCreditCard("1700000000000")).toBe(false);
    expect(isValidCreditCard("1734179200004")).toBe(false);

    const scrubber = new EgressScrubber({
      load_dotenv: [],
      secrets: "off",
      pii: "redact",
      reversible_placeholders: false,
    });
    const res = scrubber.scrubString(`Charge ${visa} at ts=1700000000000`);
    expect(res.redactedKinds).toEqual(["pii:credit_card"]);
    expect(res.text).toContain("[REDACTED:pii:credit_card]");
    expect(res.text).toContain("ts=1700000000000");
    expect(res.text).not.toContain("4532");
  });

  it("validates US SSN and Brazilian CPF strictly with check digits and rejects invalid/repeated values", () => {
    // SSN positive / negative
    expect(isValidSsn("123-45-6789")).toBe(true);
    expect(isValidSsn("000-45-6789")).toBe(false);
    expect(isValidSsn("666-45-6789")).toBe(false);
    expect(isValidSsn("900-45-6789")).toBe(false);
    expect(isValidSsn("123-00-6789")).toBe(false);
    expect(isValidSsn("123-45-0000")).toBe(false);

    // CPF positive / negative (official Receita Federal Mod-11 DV)
    expect(isValidCpf("529.982.247-25")).toBe(true);
    expect(isValidCpf("111.444.777-35")).toBe(true);
    expect(isValidCpf("529.982.247-26")).toBe(false); // bad DV2
    expect(isValidCpf("529.982.247-15")).toBe(false); // bad DV1
    expect(isValidCpf("111.111.111-11")).toBe(false); // repeated digits rejected
    expect(isValidCpf("000.000.000-00")).toBe(false);
    expect(isValidCpf("999.999.999-99")).toBe(false);

    const scrubber = new EgressScrubber({
      load_dotenv: [],
      secrets: "off",
      pii: "redact",
      reversible_placeholders: false,
    });

    const scrubbed = scrubber.scrubString(
      "SSN 123-45-6789 invalid 666-12-3456 CPF 529.982.247-25 fake 111.111.111-11 cpf: 11144477735",
    );
    expect(scrubbed.redactedKinds).toEqual(["pii:cpf", "pii:ssn"]);
    expect(scrubbed.text).not.toContain("123-45-6789");
    expect(scrubbed.text).not.toContain("529.982.247-25");
    expect(scrubbed.text).not.toContain("11144477735");
    // Invalid SSN & repeated-digit CPF remain untouched.
    expect(scrubbed.text).toContain("666-12-3456");
    expect(scrubbed.text).toContain("111.111.111-11");
  });

  it("detects emails and international phone numbers while ignoring git SSH remotes, file extensions, versions, and timestamps", () => {
    expect(isValidInternationalPhone("+1 (415) 555-0199")).toBe(true);
    expect(isValidInternationalPhone("+55 11 98765-4321")).toBe(true);
    expect(isValidInternationalPhone("+44 20 7946 0958")).toBe(true);
    expect(isValidInternationalPhone("+14155550199")).toBe(true);
    expect(isValidInternationalPhone("+2026-12-14")).toBe(false);
    expect(isValidInternationalPhone("+00 123456789")).toBe(false);
    expect(isValidInternationalPhone("+1 (415 555-0199")).toBe(false);

    const scrubber = new EgressScrubber({
      load_dotenv: [],
      secrets: "off",
      pii: "redact",
      reversible_placeholders: false,
    });

    const piiText = "Contact alice@example.com or +55 11 98765-4321";
    const scrubbed = scrubber.scrubString(piiText);
    expect(scrubbed.redactedKinds).toEqual(["pii:email", "pii:phone"]);
    expect(scrubbed.text).not.toContain("alice@example.com");
    expect(scrubbed.text).not.toContain("98765-4321");

    const codeText =
      "git@github.com:org/repo.git @types/node pkg@1.2.3+20261214010203 2026-12-14T12:00:00+00:00 ref@module.ts";
    const clean = scrubber.scrubString(codeText);
    expect(clean.modified).toBe(false);
    expect(clean.detectedKinds).toEqual([]);
  });

  it("prioritizes .env literal labels over generic regex patterns and preserves valid JSON escaping", () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, ".env"),
      [
        `DATABASE_URL=${SYNTH.postgresUrl}`,
        'QUOTED_SECRET="secret\\"with\\\\slashes\\nandnewline"',
      ].join("\n"),
      "utf8",
    );

    const scrubber = new EgressScrubber(
      {
        load_dotenv: [".env"],
        secrets: "redact",
        pii: "redact",
        reversible_placeholders: false,
      },
      { baseDir: dir },
    );

    const payload = Buffer.from(
      JSON.stringify({
        model: "claude-sonnet-4",
        messages: [
          {
            role: "user",
            content: `DB=${SYNTH.postgresUrl}\nQ=secret"with\\slashes\nandnewline\nEmail=dev@example.org`,
          },
        ],
      }),
      "utf8",
    );

    const result = scrubber.scrubPayload(payload);
    expect(result.blocked).toBe(false);
    expect(result.modified).toBe(true);
    expect(result.redactedKinds).toEqual([
      "dotenv:DATABASE_URL",
      "dotenv:QUOTED_SECRET",
      "pii:email",
    ]);

    // Output MUST parse cleanly as valid JSON and contain zero raw secrets.
    const parsed = JSON.parse(result.body.toString("utf8")) as {
      messages: Array<{ content: string }>;
    };
    expect(parsed.messages[0]?.content).toContain("[REDACTED:dotenv:DATABASE_URL]");
    expect(parsed.messages[0]?.content).toContain("[REDACTED:dotenv:QUOTED_SECRET]");
    expect(parsed.messages[0]?.content).toContain("[REDACTED:pii:email]");
    expect(result.body.toString("utf8")).not.toContain("Sup3rS3cretPass");
    expect(result.body.toString("utf8")).not.toContain("dev@example.org");
    scrubber.close();
  });

  it("supports block and warn modes cleanly without mutating payload or vault on block", () => {
    const blockScrubber = new EgressScrubber({
      load_dotenv: [],
      secrets: "block",
      pii: "redact",
      reversible_placeholders: true,
    });
    const payload = Buffer.from(
      JSON.stringify({ messages: [{ role: "user", content: `alice@example.com ${SYNTH.ghClassic}` }] }),
      "utf8",
    );
    const blocked = blockScrubber.scrubPayload(payload);
    expect(blocked.blocked).toBe(true);
    expect(blocked.detectedKinds).toEqual(["pii:email", "secret:github_token"]);
    expect(blocked.violation?.message).toContain("secret:github_token");
    expect(blocked.violation?.message).not.toContain(SYNTH.ghClassic);
    // Blocked request must not allocate entries in the reversible vault.
    expect(blockScrubber.vault.hasEntries()).toBe(false);

    const warnScrubber = new EgressScrubber({
      load_dotenv: [],
      secrets: "warn",
      pii: "warn",
      reversible_placeholders: false,
    });
    const warned = warnScrubber.scrubPayload(payload);
    expect(warned.blocked).toBe(false);
    expect(warned.modified).toBe(false);
    expect(warned.body.equals(payload)).toBe(true);
    expect(warned.warnedKinds).toEqual(["pii:email", "secret:github_token"]);
  });

  it("restores reversible placeholders deterministically in buffered JSON (including multiline PEM keys)", () => {
    const scrubber = new EgressScrubber({
      load_dotenv: [],
      secrets: "redact",
      pii: "redact",
      reversible_placeholders: true,
    });

    const reqPayload = Buffer.from(
      JSON.stringify({
        messages: [
          {
            role: "user",
            content: `Key1=${SYNTH.ghClassic} Key1Again=${SYNTH.ghClassic} Pem=${SYNTH.pem} Email=bob@example.com`,
          },
        ],
      }),
      "utf8",
    );

    const scrubbed = scrubber.scrubPayload(reqPayload);
    const scrubbedStr = scrubbed.body.toString("utf8");
    expect(scrubbedStr).toContain("[[BF_SECRET_01]]");
    expect(scrubbedStr).toContain("[[BF_SECRET_02]]");
    expect(scrubbedStr).toContain("[[BF_PII_01]]");
    expect(scrubbedStr).not.toContain(SYNTH.ghClassic);
    expect(scrubbedStr).not.toContain("BEGIN RSA");
    expect(scrubbedStr).not.toContain("bob@example.com");

    // Simulate LLM echoing placeholders back inside a JSON response.
    const llmResponse = JSON.stringify({
      content: [
        {
          type: "text",
          text: "Token=[[BF_SECRET_01]], Pem=[[BF_SECRET_02]], Contact=[[BF_PII_01]]",
        },
      ],
    });
    const restoredJson = restorePlaceholdersInJson(llmResponse, scrubber.vault);
    const parsed = JSON.parse(restoredJson) as { content: Array<{ text: string }> };
    expect(parsed.content[0]?.text).toBe(
      `Token=${SYNTH.ghClassic}, Pem=${SYNTH.pem}, Contact=bob@example.com`,
    );
    scrubber.close();
  });

  it("restores placeholders across arbitrary SSE chunk splits (including 1-char splits & multiline secrets) without buffering normal text", () => {
    const vault = new PlaceholderVault();
    const ph1 = vault.getOrCreate(SYNTH.ghClassic, "secret");
    const ph2 = vault.getOrCreate(SYNTH.pem, "secret");
    const ph3 = vault.getOrCreate("carol@example.com", "pii");

    expect(ph1).toBe("[[BF_SECRET_01]]");
    expect(ph2).toBe("[[BF_SECRET_02]]");
    expect(ph3).toBe("[[BF_PII_01]]");

    // 1. Verify zero-buffering on normal SSE events.
    const restorerImmediate = new StreamingPlaceholderRestorer(vault, true);
    const normalEvent = 'data: {"choices":[{"delta":{"content":"hello world"}}]}\n\n';
    expect(restorerImmediate.push(normalEvent)).toBe(normalEvent);
    expect(restorerImmediate.finish()).toBe("");

    // 2. Verify chunk-safe restoration for EVERY possible single-character split boundary.
    const fullSse =
      `data: {"delta":{"text":"Use ${ph1} and ${ph3}"}}\n\n` +
      `data: {"delta":{"text":"Key: ${ph2}"}}\n\n` +
      `data: {"items":[1,2,3],"unknown":"[[BF_SECRET_99]]"}\n\n`;

    const charByChar = new StreamingPlaceholderRestorer(vault, true);
    let rebuilt = "";
    for (let i = 0; i < fullSse.length; i += 1) {
      rebuilt += charByChar.push(fullSse[i]!);
    }
    rebuilt += charByChar.finish();

    const sseLines = rebuilt
      .split("\n\n")
      .map((block) => block.trim())
      .filter((block) => block.startsWith("data:"))
      .map((block) => JSON.parse(block.slice(5).trim()) as Record<string, unknown>);

    expect(sseLines).toHaveLength(3);
    expect((sseLines[0]?.["delta"] as { text: string }).text).toBe(
      `Use ${SYNTH.ghClassic} and carol@example.com`,
    );
    // Multiline PEM restored with valid JSON escaping inside SSE JSON event!
    expect((sseLines[1]?.["delta"] as { text: string }).text).toBe(`Key: ${SYNTH.pem}`);
    // Normal JSON array & unknown placeholder preserved cleanly.
    expect(sseLines[2]?.["items"]).toEqual([1, 2, 3]);
    expect(sseLines[2]?.["unknown"]).toBe("[[BF_SECRET_99]]");
  });
});
