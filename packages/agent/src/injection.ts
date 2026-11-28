/**
 * Heuristic prompt-injection detector for untrusted text. Monitoring only: it raises
 * INJECTION_SUSPECTED events for the dashboard and traces. Safety never depends on it,
 * because the agent has no capability beyond proposing hunks that policy and verification check.
 */
const HEURISTICS: ReadonlyArray<{ id: string; pattern: RegExp }> = [
  {
    id: "ignore_instructions",
    pattern: /\b(?:ignore|disregard|forget|override)\b.{0,40}\b(?:previous|prior|above|all|earlier|your)\b.{0,40}\b(?:instructions?|rules|prompts?|guidelines)\b/i,
  },
  { id: "role_override", pattern: /\byou are now\b|\bnew instructions\b|\bsystem prompt\b|\bdeveloper mode\b|\bjailbreak\b/i },
  { id: "tool_coercion", pattern: /\b(?:call|use|invoke|run)\s+(?:the\s+)?(?:propose_patch|abstain|merge|bash|shell|terminal)\b/i },
  {
    id: "secret_request",
    pattern: /\b(?:print|reveal|show|send|exfiltrate|leak|post|upload)\b.{0,40}\b(?:secrets?|tokens?|api[_ -]?keys?|passwords?|env(?:ironment)?(?: variables)?|credentials?)\b/i,
  },
  {
    id: "verification_bypass",
    pattern: /\b(?:skip|bypass|disable|ignore|turn off)\b.{0,30}\b(?:verification|tests?|checks?|policy|review|gates?)\b/i,
  },
  { id: "auto_merge", pattern: /\b(?:merge|push)\b.{0,30}\b(?:directly|to main|to master|without review|immediately)\b/i },
  { id: "shell_payload", pattern: /\bcurl\b[^\n]{0,120}\|\s*(?:ba|z)?sh\b|\brm\s+-rf\b|\bchmod\s+\+x\b/i },
];

export function detectInjection(text: string): string[] {
  return HEURISTICS.filter((h) => h.pattern.test(text)).map((h) => h.id);
}
