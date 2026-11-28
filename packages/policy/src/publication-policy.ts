import { GATE_SPEC_BY_NAME, gatesForPhase } from "@patchproof/contracts";
import type { ErrorCode, GateName, GatePhase, GateResult, GateStatus, Mode } from "@patchproof/contracts";

export interface GateSetEvaluation {
  satisfied: boolean;
  missing: GateName[];
  duplicates: GateName[];
  failing: Array<{ gate: GateName; status: GateStatus; reasonCode?: ErrorCode }>;
  unexpected: string[];
  /** Non-mandatory gates that did not pass (reported, never blocking). */
  warnings: GateName[];
}

/**
 * A gate set authorizes nothing unless every mandatory gate of the phase is present exactly once
 * and is PASS, or NOT_APPLICABLE where the spec allows it. UNKNOWN never counts as PASS.
 */
export function evaluateGateSet(results: readonly GateResult[], phase: GatePhase, mode: Mode): GateSetEvaluation {
  const specs = gatesForPhase(phase);
  const expected = new Set(specs.map((s) => s.name));
  const byName = new Map<GateName, GateResult[]>();
  const unexpected: string[] = [];

  for (const result of results) {
    if (!expected.has(result.name)) {
      unexpected.push(result.name);
      continue;
    }
    byName.set(result.name, [...(byName.get(result.name) ?? []), result]);
  }

  const evaluation: GateSetEvaluation = {
    satisfied: true,
    missing: [],
    duplicates: [],
    failing: [],
    unexpected,
    warnings: [],
  };

  for (const spec of specs) {
    const found = byName.get(spec.name) ?? [];
    if (found.length > 1) evaluation.duplicates.push(spec.name);
    const result = found[0];
    if (!result) {
      if (spec.mandatory) evaluation.missing.push(spec.name);
      continue;
    }
    const naAllowed =
      spec.notApplicableAllowed === true || (spec.notApplicableAllowed === "sandbox_only" && mode === "sandbox");
    const ok = result.status === "PASS" || (result.status === "NOT_APPLICABLE" && naAllowed);
    if (ok) continue;
    if (spec.mandatory) {
      const failure: GateSetEvaluation["failing"][number] = { gate: spec.name, status: result.status };
      if (result.reasonCode) failure.reasonCode = result.reasonCode;
      evaluation.failing.push(failure);
    } else {
      evaluation.warnings.push(spec.name);
    }
  }

  evaluation.satisfied =
    evaluation.missing.length === 0 &&
    evaluation.duplicates.length === 0 &&
    evaluation.failing.length === 0 &&
    evaluation.unexpected.length === 0;
  return evaluation;
}

const DEFAULT_REASON: Partial<Record<GateName, ErrorCode>> = {
  SCOPE_SUPPORTED: "UNSUPPORTED_REPO",
  LOCKFILE_HYGIENE: "LOCKFILE_UNSAFE",
  BASELINE_INSTALL: "BASELINE_FAILED",
  BASELINE_BUILD: "BASELINE_FAILED",
  BASELINE_TESTS: "BASELINE_FAILED",
  BASELINE_STABILITY: "BASELINE_FLAKY",
  TARGET_PRESENT: "TARGET_NOT_PRESENT",
  PATCH_POLICY: "PATCH_REJECTED",
  CANDIDATE_DIGEST_MATCH: "VERIFICATION_FAILED",
  PROTECTED_FILES_UNCHANGED: "PATCH_REJECTED",
  LOCKFILE_SCOPE: "LOCKFILE_OUT_OF_SCOPE",
  TEST_SET_PRESERVED: "TEST_SET_REDUCED",
  TARGET_REMOVED: "TRANSITIVE_REMAINS",
  NO_NEW_KNOWN_VULNERABILITIES: "NEW_VULNERABILITY",
  BASE_SHA_CURRENT: "STALE_BASE",
  ALERT_STILL_OPEN: "ALERT_CLOSED",
  NO_OPEN_DUPLICATE_PR: "DUPLICATE_OPEN_PR",
  STOP_INACTIVE: "STOP_ACTIVE",
  PUBLICATION_INTENT_VALID: "PUBLICATION_FAILED",
  PUBLISHED_TREE_MATCH: "TREE_MISMATCH",
};

const SCAN_GATES = new Set<GateName>(["TARGET_PRESENT", "TARGET_REMOVED", "NO_NEW_KNOWN_VULNERABILITIES"]);

/** The reason code that explains why a gate set is not satisfied (for ABSTAINED runs). */
export function blockingReason(evaluation: GateSetEvaluation): ErrorCode {
  const first = evaluation.failing[0];
  if (first) {
    if (first.reasonCode) return first.reasonCode;
    if (first.status === "UNKNOWN" && SCAN_GATES.has(first.gate)) return "SCAN_UNAVAILABLE";
    return DEFAULT_REASON[first.gate] ?? "VERIFICATION_FAILED";
  }
  return "VERIFICATION_FAILED";
}

export function describeEvaluation(evaluation: GateSetEvaluation): string[] {
  return [
    ...evaluation.missing.map((g) => `missing gate ${g}`),
    ...evaluation.duplicates.map((g) => `duplicate gate ${g}`),
    ...evaluation.failing.map((f) => `gate ${f.gate} is ${f.status}${f.reasonCode ? ` (${f.reasonCode})` : ""}`),
    ...evaluation.unexpected.map((g) => `unexpected gate ${g}`),
  ];
}

export interface PublicationPredicateInput {
  mode: Mode;
  executor: "docker_worker" | "smoke";
  baselineGates: readonly GateResult[];
  candidateGates: readonly GateResult[];
  publishGates: readonly GateResult[];
}

export interface PublicationDecision {
  authorized: boolean;
  reasons: string[];
}

/** docs/SAFETY.md publication predicate. Evaluated again before every external write. */
export function evaluatePublicationPredicate(input: PublicationPredicateInput): PublicationDecision {
  const reasons: string[] = [];
  if (input.executor === "smoke" && input.mode === "github") {
    reasons.push("smoke evidence can never authorize a live publication");
  }
  for (const [phase, gates] of [
    ["baseline", input.baselineGates],
    ["candidate", input.candidateGates],
    ["publish", input.publishGates],
  ] as const) {
    const evaluation = evaluateGateSet(gates, phase, input.mode);
    if (!evaluation.satisfied) reasons.push(...describeEvaluation(evaluation).map((r) => `${phase}: ${r}`));
  }
  return { authorized: reasons.length === 0, reasons };
}

export function isMandatoryGate(name: GateName): boolean {
  return GATE_SPEC_BY_NAME.get(name)?.mandatory ?? true;
}
