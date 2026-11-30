import { sha256Hex } from "@patchproof/contracts/hash";

const SECRET_PATTERNS: ReadonlyArray<{ id: string; pattern: RegExp; keepGroup?: number }> = [
  { id: "private_key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { id: "github_token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/g },
  { id: "anthropic_key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { id: "api_key", pattern: /\bsk-[A-Za-z0-9_-]{20,}/g },
  { id: "google_api_key", pattern: /\bAIza[A-Za-z0-9_-]{35}/g },
  { id: "aws_access_key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: "slack_token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { id: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { id: "host_path", pattern: /(?:\/Users|\/home|\/root)\/[^\s'"`)]+/g },
];

const ASSIGNMENT =
  /((?:password|passwd|secret|token|api[_-]?key|auth[_-]?key|private[_-]?key)[A-Za-z0-9_]*["']?\s*[:=]\s*)(["'])([^"'\n]{8,})\2/gi;

export interface RedactionResult {
  text: string;
  redactions: number;
}

/**
 * Removes credentials before text reaches the model, logs or evidence. `knownSecrets` are exact
 * values that must never leak (API keys, operator token, the trap-test canary).
 */
export function redactSecrets(text: string, knownSecrets: readonly string[] = []): RedactionResult {
  let redactions = 0;
  let out = text;
  for (const secret of knownSecrets) {
    if (secret.length < 8) continue;
    const parts = out.split(secret);
    redactions += parts.length - 1;
    out = parts.join("[REDACTED:known]");
  }
  for (const { id, pattern } of SECRET_PATTERNS) {
    out = out.replace(pattern, () => {
      redactions += 1;
      return `[REDACTED:${id}]`;
    });
  }
  out = out.replace(ASSIGNMENT, (_m, prefix: string, quote: string) => {
    redactions += 1;
    return `${prefix}${quote}[REDACTED:assignment]${quote}`;
  });
  return { text: out, redactions };
}

/**
 * Wraps untrusted content for the model. The closing tag cannot be forged from inside because
 * any `</untrusted` in the content is escaped.
 */
export function wrapUntrusted(source: string, content: string): string {
  const safeSource = source.replace(/["<>\n]/g, "_");
  const body = content.replace(/<\/untrusted/gi, "<\\/untrusted");
  return `<untrusted source="${safeSource}" sha256="${sha256Hex(content)}">\n${body}\n</untrusted>`;
}

export function truncate(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const buf = Buffer.from(text, "utf8").subarray(0, maxBytes);
  return `${buf.toString("utf8")}\n[truncated to ${maxBytes} bytes]`;
}
