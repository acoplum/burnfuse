import { createHash } from "node:crypto";

/**
 * Serializes any JSON-compatible value into deterministic, compact canonical JSON
 * with object keys sorted lexicographically at every nesting depth.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) {
    return "null";
  }

  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number": {
      if (!Number.isFinite(value)) {
        return "null";
      }
      // Normalize -0 to 0 for canonical determinism.
      return Object.is(value, -0) ? "0" : JSON.stringify(value);
    }
    case "string":
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        const items = value.map((item) => (item === undefined ? "null" : canonicalJson(item)));
        return `[${items.join(",")}]`;
      }

      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj).sort();
      const parts: string[] = [];
      for (const key of keys) {
        const propVal = obj[key];
        if (propVal === undefined) {
          continue;
        }
        parts.push(`${JSON.stringify(key)}:${canonicalJson(propVal)}`);
      }
      return `{${parts.join(",")}}`;
    }
    default:
      return "null";
  }
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}
