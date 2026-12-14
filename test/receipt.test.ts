import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalJson } from "../src/canonical.js";
import { runCli } from "../src/cli.js";
import {
  computeReceiptEventHash,
  formatVerifySummary,
  ReceiptLedger,
  verifyReceiptFile,
} from "../src/receipt.js";

describe("JSONL + SHA-256 Hash-Chain Receipt & burnfuse verify", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "burnfuse-rcpt-test-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("produces deterministic sorted-keys compact canonical JSON", () => {
    const a = canonicalJson({ b: 2, a: 1, nested: { z: true, y: -0, x: null } });
    const b = canonicalJson({ nested: { x: null, y: 0, z: true }, a: 1, b: 2 });
    expect(a).toBe('{"a":1,"b":2,"nested":{"x":null,"y":0,"z":true}}');
    expect(a).toBe(b);
  });

  it("auto-creates parent directories, chains genesis -> sha256 hashes, and resumes cleanly across restarts", async () => {
    const dir = makeTempDir();
    const receiptPath = join(dir, "nested", ".burnfuse", "session.jsonl");

    const ledger1 = new ReceiptLedger(receiptPath, true);
    const r1 = await ledger1.append({
      session_id: "sess-1",
      provider: "anthropic",
      model: "claude-sonnet-4",
      input_tokens: 1000,
      output_tokens: 200,
      cache_read_tokens: 500,
      cache_write_tokens: 0,
      cost_usd: 0.00615,
      action: "allowed",
      redacted_kinds: [],
    });
    const r2 = await ledger1.append({
      session_id: "sess-1",
      provider: "openai",
      model: "gpt-4o",
      input_tokens: 2000,
      output_tokens: 500,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      cost_usd: 0.01,
      action: "redacted",
      redacted_kinds: ["secret:github_token", "dotenv:DATABASE_URL"],
      loop_signature: "sha256:1234",
    });

    expect(r1.seq).toBe(1);
    expect(r1.prev_hash).toBe("genesis");
    expect(r1.event_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(r2.seq).toBe(2);
    expect(r2.prev_hash).toBe(r1.event_hash);

    // Reopen the same file with a fresh ReceiptLedger instance (simulating proxy restart).
    const ledger2 = new ReceiptLedger(receiptPath, true);
    const r3 = await ledger2.append({
      session_id: "sess-2",
      provider: "gemini",
      model: "gemini-2.5-flash",
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      cost_usd: 0,
      action: "blocked_loop",
      redacted_kinds: [],
      loop_signature: "sha256:abcd",
    });
    expect(r3.seq).toBe(3);
    expect(r3.prev_hash).toBe(r2.event_hash);

    const verified = verifyReceiptFile(receiptPath);
    expect(verified.valid).toBe(true);
    expect(verified.eventCount).toBe(3);
    expect(verified.totalCostUsd).toBeCloseTo(0.01615, 6);
    expect(verified.redactionCount).toBe(2);
    expect(verified.blockCount).toBe(1);
    expect(verified.blockedLoopCount).toBe(1);
  });

  it("serializes 25 concurrent appends without interleaving or corrupting the SHA-256 chain", async () => {
    const dir = makeTempDir();
    const receiptPath = join(dir, "concurrent.jsonl");
    const ledger = new ReceiptLedger(receiptPath, true);

    const records = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        ledger.append({
          session_id: "sess-concurrent",
          provider: i % 2 === 0 ? "anthropic" : "openai",
          model: i % 2 === 0 ? "claude-sonnet-4" : "gpt-4o",
          input_tokens: 100 * (i + 1),
          output_tokens: 50 * (i + 1),
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          cost_usd: 0.01,
          action: i % 5 === 0 ? "redacted" : "allowed",
          redacted_kinds: i % 5 === 0 ? ["dotenv:API_KEY"] : [],
        }),
      ),
    );
    await ledger.flush();

    expect(records.map((r) => r.seq)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));

    const verified = verifyReceiptFile(receiptPath);
    expect(verified.valid).toBe(true);
    expect(verified.eventCount).toBe(25);
    expect(verified.totalCostUsd).toBeCloseTo(0.25, 6);
    expect(verified.redactionCount).toBe(5);
    expect(verified.durationMs).toBeLessThan(50);
  });

  it("rejects single-character edit, modified cost, modified action, deleted line, swapped lines, and corrupted JSON with exact line numbers", async () => {
    const dir = makeTempDir();
    const basePath = join(dir, "valid.jsonl");
    const ledger = new ReceiptLedger(basePath, true);

    for (let i = 1; i <= 5; i += 1) {
      await ledger.append({
        session_id: "sess-tamper",
        provider: "anthropic",
        model: `claude-sonnet-4`,
        input_tokens: 1000 * i,
        output_tokens: 100 * i,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        cost_usd: 0.05 * i,
        action: "allowed",
        redacted_kinds: [],
      });
    }

    const originalLines = readFileSync(basePath, "utf8").trimEnd().split("\n");
    expect(verifyReceiptFile(basePath).valid).toBe(true);

    // 1. Single-character edit on line 3
    const editedChar = [...originalLines];
    editedChar[2] = editedChar[2]!.replace('"claude-sonnet-4"', '"claude-sonnet-5"');
    const p1 = join(dir, "edit-char.jsonl");
    writeFileSync(p1, `${editedChar.join("\n")}\n`, "utf8");
    const v1 = verifyReceiptFile(p1);
    expect(v1.valid).toBe(false);
    expect(v1.errorLine).toBe(3);
    expect(v1.errorReason).toMatch(/event_hash mismatch/i);

    // 2. Modified cost_usd on line 2
    const editedCost = [...originalLines];
    const obj2 = JSON.parse(editedCost[1]!) as Record<string, unknown>;
    obj2["cost_usd"] = 0.0001;
    editedCost[1] = canonicalJson(obj2);
    const p2 = join(dir, "edit-cost.jsonl");
    writeFileSync(p2, `${editedCost.join("\n")}\n`, "utf8");
    const v2 = verifyReceiptFile(p2);
    expect(v2.valid).toBe(false);
    expect(v2.errorLine).toBe(2);
    expect(v2.errorReason).toMatch(/event_hash mismatch/i);

    // 3. Modified action on line 4 (even if event_hash on line 4 is forged, line 5's prev_hash breaks!)
    const forgedLine4 = [...originalLines];
    const obj4 = JSON.parse(forgedLine4[3]!) as Record<string, unknown>;
    obj4["action"] = "blocked_budget";
    obj4["event_hash"] = computeReceiptEventHash(obj4);
    forgedLine4[3] = canonicalJson(obj4);
    const p3 = join(dir, "forged-action.jsonl");
    writeFileSync(p3, `${forgedLine4.join("\n")}\n`, "utf8");
    const v3 = verifyReceiptFile(p3);
    expect(v3.valid).toBe(false);
    expect(v3.errorLine).toBe(5);
    expect(v3.errorReason).toMatch(/prev_hash/i);

    // 4. Deleted line 3 (seq gap at line 3 -> sees seq 4 instead of 3)
    const deletedLine = [originalLines[0]!, originalLines[1]!, originalLines[3]!, originalLines[4]!];
    const p4 = join(dir, "deleted-line.jsonl");
    writeFileSync(p4, `${deletedLine.join("\n")}\n`, "utf8");
    const v4 = verifyReceiptFile(p4);
    expect(v4.valid).toBe(false);
    expect(v4.errorLine).toBe(3);
    expect(v4.errorReason).toMatch(/non-monotonic seq/i);

    // 5. Swapped lines 2 and 3
    const swapped = [
      originalLines[0]!,
      originalLines[2]!,
      originalLines[1]!,
      originalLines[3]!,
      originalLines[4]!,
    ];
    const p5 = join(dir, "swapped-lines.jsonl");
    writeFileSync(p5, `${swapped.join("\n")}\n`, "utf8");
    const v5 = verifyReceiptFile(p5);
    expect(v5.valid).toBe(false);
    expect(v5.errorLine).toBe(2);

    // 6. Corrupted/truncated JSON on line 4
    const truncated = [...originalLines];
    truncated[3] = truncated[3]!.slice(0, 25);
    const p6 = join(dir, "truncated.jsonl");
    writeFileSync(p6, `${truncated.join("\n")}\n`, "utf8");
    const v6 = verifyReceiptFile(p6);
    expect(v6.valid).toBe(false);
    expect(v6.errorLine).toBe(4);
    expect(v6.errorReason).toMatch(/malformed JSON/i);
  });

  it("verifies 100 events in under 50ms and exposes CLI `burnfuse verify` with exit codes 0, 1, and 2", async () => {
    const dir = makeTempDir();
    const receiptPath = join(dir, "session.jsonl");
    const ledger = new ReceiptLedger(receiptPath, true);

    for (let i = 0; i < 100; i += 1) {
      await ledger.append({
        session_id: "sess-perf",
        provider: "openai",
        model: "gpt-4o-mini",
        input_tokens: 500,
        output_tokens: 200,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        cost_usd: 0.015,
        action: i === 10 ? "redacted" : i === 20 ? "blocked_loop" : "allowed",
        redacted_kinds: i === 10 ? ["dotenv:STRIPE_KEY", "pii:email"] : [],
      });
    }

    const res = verifyReceiptFile(receiptPath);
    expect(res.valid).toBe(true);
    expect(res.durationMs).toBeLessThan(50);
    expect(formatVerifySummary(res)).toBe(
      "✓ 100 events verified (SHA-256 chain intact) · $1.50 spent · 2 redactions · 1 block",
    );

    // Exit code 0 on valid file
    let out0 = "";
    let err0 = "";
    const code0 = await runCli(["verify", receiptPath], {
      stdout: (s) => {
        out0 += s;
      },
      stderr: (s) => {
        err0 += s;
      },
    });
    expect(code0).toBe(0);
    expect(err0).toBe("");
    expect(out0).toContain("✓ 100 events verified (SHA-256 chain intact)");

    // Exit code 1 on tampered file
    const tamperedPath = join(dir, "tampered.jsonl");
    const lines = readFileSync(receiptPath, "utf8").trimEnd().split("\n");
    lines[49] = lines[49]!.replace('"gpt-4o-mini"', '"gpt-4o"');
    writeFileSync(tamperedPath, `${lines.join("\n")}\n`, "utf8");

    let out1 = "";
    let err1 = "";
    const code1 = await runCli(["verify", tamperedPath], {
      stdout: (s) => {
        out1 += s;
      },
      stderr: (s) => {
        err1 += s;
      },
    });
    expect(code1).toBe(1);
    expect(out1).toBe("");
    expect(err1).toContain("line 50");

    // Exit code 2 on missing file and missing usage arg
    let err2 = "";
    const code2Missing = await runCli(["verify", join(dir, "does-not-exist.jsonl")], {
      stdout: () => {},
      stderr: (s) => {
        err2 += s;
      },
    });
    expect(code2Missing).toBe(2);
    expect(err2).toContain("not found");

    const code2Usage = await runCli(["verify"], {
      stdout: () => {},
      stderr: () => {},
    });
    expect(code2Usage).toBe(2);
  });
});
