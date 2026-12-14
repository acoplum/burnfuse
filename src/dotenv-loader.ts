import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

export interface DotenvEntry {
  key: string;
  value: string;
  sourceFile: string;
}

interface FileFingerprint {
  exists: boolean;
  mtimeMs: number;
  size: number;
  ino: number;
}

const TRIVIAL_LITERALS = new Set([
  "true",
  "false",
  "yes",
  "no",
  "on",
  "off",
  "null",
  "none",
  "undefined",
  "development",
  "production",
  "staging",
  "testing",
  "test",
  "local",
  "debug",
  "info",
  "warn",
  "warning",
  "error",
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "::1",
  "[::1]",
  "utf-8",
  "utf8",
  "default",
  "enabled",
  "disabled",
  "auto",
]);

const LOOPBACK_URL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);
const PURE_NUMBER_REGEX = /^[+-]?\d+(?:\.\d+)?$/;
const REPEATED_CHAR_REGEX = /^(.)\1+$/;

/**
 * Returns true if a `.env` value is too short or trivial to safely treat as a
 * literal secret without risking false positives in normal code/prompts.
 */
export function isTrivialEnvValue(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (trimmed.length < 8) {
    return true;
  }

  const lower = trimmed.toLowerCase();
  if (TRIVIAL_LITERALS.has(lower)) {
    return true;
  }

  if (PURE_NUMBER_REGEX.test(trimmed)) {
    return true;
  }

  if (REPEATED_CHAR_REGEX.test(trimmed)) {
    return true;
  }

  // Filter localhost / 127.0.0.1 / ::1 URLs when they do NOT carry credentials.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const hostname = parsed.hostname.toLowerCase();
      if (LOOPBACK_URL_HOSTS.has(hostname) && parsed.username === "" && parsed.password === "") {
        return true;
      }
    } catch {
      // Not a valid URL; treat as a potential secret literal.
    }
  }

  return false;
}

function unescapeDoubleQuoted(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      switch (next) {
        case "n":
          out += "\n";
          i += 1;
          continue;
        case "r":
          out += "\r";
          i += 1;
          continue;
        case "t":
          out += "\t";
          i += 1;
          continue;
        case '"':
          out += '"';
          i += 1;
          continue;
        case "\\":
          out += "\\";
          i += 1;
          continue;
        default:
          break;
      }
    }
    out += ch;
  }
  return out;
}

/**
 * Parses `.env` file content into key/value pairs, supporting `export KEY=VALUE`,
 * single/double quotes, escape sequences in double quotes, and inline comments.
 */
export function parseDotenvContent(content: string): Array<{ key: string; value: string }> {
  const entries: Array<{ key: string; value: string }> = [];
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) {
      continue;
    }

    const withoutExport = line.startsWith("export ") ? line.slice(7).trimStart() : line;
    const eqIndex = withoutExport.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }

    const key = withoutExport.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) {
      continue;
    }

    let rawVal = withoutExport.slice(eqIndex + 1).trim();
    if (rawVal === "") {
      continue;
    }

    let value: string;
    if (rawVal.startsWith('"')) {
      // Find closing unescaped double quote (handle escaped backslashes like \\").
      let closingIdx = -1;
      for (let i = 1; i < rawVal.length; i += 1) {
        if (rawVal[i] === '"') {
          let backslashes = 0;
          for (let j = i - 1; j >= 1 && rawVal[j] === "\\"; j -= 1) {
            backslashes += 1;
          }
          if (backslashes % 2 === 0) {
            closingIdx = i;
            break;
          }
        }
      }
      const inner = closingIdx === -1 ? rawVal.slice(1) : rawVal.slice(1, closingIdx);
      value = unescapeDoubleQuoted(inner);
    } else if (rawVal.startsWith("'")) {
      const closingIdx = rawVal.indexOf("'", 1);
      value = closingIdx === -1 ? rawVal.slice(1) : rawVal.slice(1, closingIdx);
    } else {
      // Strip inline comment only when preceded by whitespace (preserves `#` inside secrets/URLs).
      const commentMatch = /\s+#/.exec(rawVal);
      if (commentMatch && commentMatch.index !== undefined) {
        rawVal = rawVal.slice(0, commentMatch.index);
      }
      value = rawVal.trim();
    }

    if (value !== "") {
      entries.push({ key, value });
    }
  }

  return entries;
}

function fingerprintFile(filePath: string): FileFingerprint {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) {
      return { exists: false, mtimeMs: 0, size: 0, ino: 0 };
    }
    return {
      exists: true,
      mtimeMs: st.mtimeMs,
      size: st.size,
      ino: st.ino,
    };
  } catch {
    return { exists: false, mtimeMs: 0, size: 0, ino: 0 };
  }
}

function fingerprintsEqual(a: FileFingerprint | undefined, b: FileFingerprint): boolean {
  if (!a) {
    return false;
  }
  return a.exists === b.exists && a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino;
}

/**
 * Loads non-trivial literal secrets from configured `.env*` files on startup
 * and transparently reloads whenever any watched file's mtime, size, inode, or
 * existence changes.
 */
export class DotenvSecretStore {
  private readonly filePaths: string[];
  private readonly fingerprints = new Map<string, FileFingerprint>();
  private entries: DotenvEntry[] = [];

  constructor(filePaths: string[], baseDir?: string) {
    const root = baseDir ?? process.cwd();
    this.filePaths = filePaths
      .map((p) => p.trim())
      .filter((p) => p.length > 0)
      .map((p) => resolve(root, p));
    this.reload();
  }

  /**
   * Checks file stats and reloads only if any `.env` file was created, modified,
   * replaced, or deleted since the last check.
   */
  refreshIfChanged(): boolean {
    if (this.filePaths.length === 0) {
      return false;
    }

    let changed = false;
    for (const filePath of this.filePaths) {
      const current = fingerprintFile(filePath);
      if (!fingerprintsEqual(this.fingerprints.get(filePath), current)) {
        changed = true;
        break;
      }
    }

    if (changed) {
      this.reload();
    }
    return changed;
  }

  reload(): void {
    const byValue = new Map<string, DotenvEntry>();

    for (const filePath of this.filePaths) {
      const fp = fingerprintFile(filePath);
      this.fingerprints.set(filePath, fp);
      if (!fp.exists) {
        continue;
      }

      let content: string;
      try {
        content = readFileSync(filePath, "utf8");
      } catch {
        continue;
      }

      const parsed = parseDotenvContent(content);
      for (const { key, value } of parsed) {
        if (isTrivialEnvValue(value)) {
          continue;
        }
        // Later files (e.g. .env.local) claim the key label if the same value repeats.
        byValue.set(value, { key, value, sourceFile: filePath });
      }
    }

    // Sort longest literals first so full connection strings match before sub-secrets.
    this.entries = Array.from(byValue.values()).sort((a, b) => b.value.length - a.value.length);
  }

  getEntries(): readonly DotenvEntry[] {
    return this.entries;
  }

  size(): number {
    return this.entries.length;
  }

  close(): void {
    this.entries = [];
    this.fingerprints.clear();
  }
}
