/**
 * Canonical JSON: UTF-8, object keys sorted (by UTF-16 code unit order), no insignificant
 * whitespace, `undefined` object members dropped. Used for digests and the audit hash chain.
 * Pure (no Node APIs) so the browser bundle can import it.
 */
export function canonicalJson(value: unknown): string {
  const out = JSON.stringify(normalize(value, "$"));
  if (out === undefined) {
    throw new TypeError("canonicalJson: value is not serializable");
  }
  return out;
}

function normalize(value: unknown, path: string): unknown {
  if (value === null) return null;
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      if (!Number.isFinite(value)) {
        throw new TypeError(`canonicalJson: non-finite number at ${path}`);
      }
      return value;
    case "object": {
      if (Array.isArray(value)) {
        return value.map((item, i) => normalize(item, `${path}[${i}]`));
      }
      const input = value as Record<string, unknown>;
      const output: Record<string, unknown> = {};
      for (const key of Object.keys(input).sort()) {
        const member = input[key];
        if (member === undefined) continue;
        output[key] = normalize(member, `${path}.${key}`);
      }
      return output;
    }
    default:
      throw new TypeError(`canonicalJson: unsupported ${typeof value} at ${path}`);
  }
}
