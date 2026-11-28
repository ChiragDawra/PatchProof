import { z } from "zod";

export const GATE_NAMES = [
  // baseline
  "SCOPE_SUPPORTED",
  "LOCKFILE_HYGIENE",
  "BASELINE_INSTALL",
  "BASELINE_BUILD",
  "BASELINE_TESTS",
  "BASELINE_STABILITY",
  "TARGET_PRESENT",
  // candidate
  "PATCH_POLICY",
  "CANDIDATE_DIGEST_MATCH",
  "PROTECTED_FILES_UNCHANGED",
  "LOCKFILE_SCOPE",
  "CANDIDATE_INSTALL",
  "CANDIDATE_BUILD",
  "CANDIDATE_TESTS",
  "TEST_SET_PRESERVED",
  "TARGET_REMOVED",
  "NO_NEW_KNOWN_VULNERABILITIES",
  "TARGET_EXERCISED",
  // publication (control plane)
  "BASE_SHA_CURRENT",
  "ALERT_STILL_OPEN",
  "NO_OPEN_DUPLICATE_PR",
  "STOP_INACTIVE",
  "PUBLICATION_INTENT_VALID",
  "PUBLISHED_TREE_MATCH",
] as const;

export const GateNameSchema = z.enum(GATE_NAMES);
export type GateName = z.infer<typeof GateNameSchema>;

export const GATE_STATUSES = ["PASS", "FAIL", "UNKNOWN", "NOT_APPLICABLE"] as const;
export const GateStatusSchema = z.enum(GATE_STATUSES);
export type GateStatus = z.infer<typeof GateStatusSchema>;

export const GATE_PHASES = ["baseline", "candidate", "publish", "post_publish"] as const;
export const GatePhaseSchema = z.enum(GATE_PHASES);
export type GatePhase = z.infer<typeof GatePhaseSchema>;

export type GateComputedBy = "evaluator" | "exec_and_evaluator" | "policy" | "control_plane";

export interface GateSpec {
  readonly name: GateName;
  /** A gate may run in more than one phase (LOCKFILE_HYGIENE runs in baseline and candidate). */
  readonly phases: readonly GatePhase[];
  readonly mandatory: boolean;
  readonly notApplicableAllowed: boolean | "sandbox_only";
  readonly computedBy: GateComputedBy;
}

function spec(
  name: GateName,
  phases: readonly GatePhase[],
  mandatory: boolean,
  notApplicableAllowed: boolean | "sandbox_only",
  computedBy: GateComputedBy,
): GateSpec {
  return { name, phases, mandatory, notApplicableAllowed, computedBy };
}

/** Mirrors docs/SYSTEM_DESIGN.md section 10. */
export const GATE_SPECS: readonly GateSpec[] = [
  spec("SCOPE_SUPPORTED", ["baseline"], true, false, "evaluator"),
  spec("LOCKFILE_HYGIENE", ["baseline", "candidate"], true, false, "evaluator"),
  spec("BASELINE_INSTALL", ["baseline"], true, false, "exec_and_evaluator"),
  spec("BASELINE_BUILD", ["baseline"], true, true, "exec_and_evaluator"),
  spec("BASELINE_TESTS", ["baseline"], true, false, "exec_and_evaluator"),
  spec("BASELINE_STABILITY", ["baseline"], true, false, "evaluator"),
  spec("TARGET_PRESENT", ["baseline"], true, false, "evaluator"),
  spec("PATCH_POLICY", ["candidate"], true, false, "policy"),
  spec("CANDIDATE_DIGEST_MATCH", ["candidate"], true, false, "evaluator"),
  spec("PROTECTED_FILES_UNCHANGED", ["candidate"], true, false, "evaluator"),
  spec("LOCKFILE_SCOPE", ["candidate"], true, false, "evaluator"),
  spec("CANDIDATE_INSTALL", ["candidate"], true, false, "exec_and_evaluator"),
  spec("CANDIDATE_BUILD", ["candidate"], true, true, "exec_and_evaluator"),
  spec("CANDIDATE_TESTS", ["candidate"], true, false, "exec_and_evaluator"),
  spec("TEST_SET_PRESERVED", ["candidate"], true, false, "evaluator"),
  spec("TARGET_REMOVED", ["candidate"], true, false, "evaluator"),
  spec("NO_NEW_KNOWN_VULNERABILITIES", ["candidate"], true, false, "evaluator"),
  spec("TARGET_EXERCISED", ["candidate"], false, true, "evaluator"),
  spec("BASE_SHA_CURRENT", ["publish"], true, false, "control_plane"),
  spec("ALERT_STILL_OPEN", ["publish"], true, "sandbox_only", "control_plane"),
  spec("NO_OPEN_DUPLICATE_PR", ["publish"], true, false, "control_plane"),
  spec("STOP_INACTIVE", ["publish"], true, false, "control_plane"),
  spec("PUBLICATION_INTENT_VALID", ["publish"], true, false, "control_plane"),
  spec("PUBLISHED_TREE_MATCH", ["post_publish"], true, false, "control_plane"),
];

export const GATE_SPEC_BY_NAME: ReadonlyMap<GateName, GateSpec> = new Map(
  GATE_SPECS.map((s) => [s.name, s]),
);

export function gatesForPhase(phase: GatePhase): readonly GateSpec[] {
  return GATE_SPECS.filter((s) => s.phases.includes(phase));
}
