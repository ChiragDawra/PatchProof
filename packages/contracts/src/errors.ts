import { z } from "zod";

export const ERROR_CODES = [
  // Run outcomes and reasons (docs/API_CONTRACTS.md section 11)
  "UNSUPPORTED_REPO",
  "UNSUPPORTED_DEPENDENCY",
  "UNSUPPORTED_TEST_PROFILE",
  "INVALID_ALERT",
  "TARGET_NOT_PRESENT",
  "NO_SAFE_FIXED_VERSION",
  "MAJOR_NOT_ALLOWED",
  "NO_TESTS",
  "BASELINE_FAILED",
  "BASELINE_FLAKY",
  "INSTALL_SCRIPT_REQUIRED",
  "LOCKFILE_UNSAFE",
  "SCAN_UNAVAILABLE",
  "DATA_CONFLICT_UNRESOLVED",
  "PATCH_REJECTED",
  "LOCKFILE_OUT_OF_SCOPE",
  "TRANSITIVE_REMAINS",
  "NEW_VULNERABILITY",
  "TEST_SET_REDUCED",
  "VERIFICATION_FAILED",
  "NOT_REPAIRABLE",
  "MODEL_OUTPUT_INVALID",
  "MODEL_REFUSAL",
  "MODEL_UNAVAILABLE",
  "MODEL_ABSTAINED",
  "BUDGET_EXCEEDED",
  "ATTEMPT_LIMIT",
  "ALERT_CLOSED",
  "DUPLICATE_OPEN_PR",
  "STALE_BASE",
  "STOP_ACTIVE",
  "CANCELLED",
  "TIMEOUT",
  "INTERRUPTED",
  "PUBLICATION_FAILED",
  "PUBLICATION_UNKNOWN",
  "TREE_MISMATCH",
  "BRANCH_CONFLICT",
  "POLICY_DENIED_GITHUB_CALL",
  "RATE_LIMITED",
  "INTERNAL_ERROR",
  "NOT_IMPLEMENTED",
  // HTTP and infrastructure (additive in scaffold)
  "CONFIG_INVALID",
  "INVALID_INPUT",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "ILLEGAL_TRANSITION",
] as const;

export const ErrorCodeSchema = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export class PatchProofError extends Error {
  readonly code: ErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "PatchProofError";
    this.code = code;
    this.details = details;
  }
}

export function isPatchProofError(error: unknown): error is PatchProofError {
  return error instanceof PatchProofError;
}

/** Every adapter calls this between steps so cancellation and the kill switch take effect. */
export function throwIfAborted(signal: AbortSignal, what = "operation"): void {
  if (signal.aborted) {
    throw new PatchProofError("CANCELLED", `${what} cancelled`);
  }
}

/** Placeholders call this. It never returns, so nothing can report fake success. */
export function notImplemented(what: string): never {
  throw new PatchProofError("NOT_IMPLEMENTED", `${what} is not implemented yet`);
}
