import {
  canonicalJson,
  EvidenceBundleSchema,
  PatchProofError,
  throwIfAborted,
} from "@patchproof/contracts";
import type {
  BaselineReport,
  EvidenceBundle,
  GateName,
  GateResult,
  GateStatus,
} from "@patchproof/contracts";
import { computeCandidateDigest, sha256Hex } from "@patchproof/contracts/hash";
import {
  evaluateProtectedFilesUnchanged,
  reconstructAndVerifyDigest,
  type EditContentSource,
  type SnapshotFileSource,
} from "./digest";
import { evaluateBaselineStability, evaluateTestSetPreserved } from "./test-identity";

export interface GateDiff {
  readonly gate: GateName;
  readonly recorded: GateStatus;
  readonly replayed: GateStatus;
}

export interface ReplayResult {
  readonly digestMatches: boolean;
  readonly gateDiffs: GateDiff[];
}

export interface ReplayOptions {
  /** Optional snapshot files to reconstruct edited candidates and recompute digests from bytes. */
  readonly snapshotFiles?: SnapshotFileSource;
  /** Optional content-addressed edit bytes store for full byte-level digest verification. */
  readonly contentForEdit?: EditContentSource;
}

function recomputeBaselineDigest(baseline: BaselineReport): boolean {
  const { evidenceDigest, ...rest } = baseline;
  return sha256Hex(canonicalJson(rest)) === evidenceDigest;
}

function recomputeReportDigest(report: EvidenceBundle["attempts"][number]["report"]): boolean {
  const { evidenceDigest, ...rest } = report;
  return sha256Hex(canonicalJson(rest)) === evidenceDigest;
}

function recordDiff(
  diffs: GateDiff[],
  recorded: readonly GateResult[],
  replayedGate: GateResult,
): void {
  const rec = recorded.find((g) => g.name === replayedGate.name);
  if (!rec) return;
  if (rec.status !== replayedGate.status) {
    diffs.push({
      gate: replayedGate.name,
      recorded: rec.status,
      replayed: replayedGate.status,
    });
  }
}

/**
 * `pnpm replay <evidence.json>` (work package P8):
 * Validates the EvidenceBundle, recomputes candidate & evidence digests, and re-evaluates
 * deterministic host gates, returning digest match status and any gate disagreements.
 */
export async function replayEvidence(
  bundleInput: EvidenceBundle,
  signal: AbortSignal,
  options: ReplayOptions = {},
): Promise<ReplayResult> {
  throwIfAborted(signal, "replay evidence");

  const parsed = EvidenceBundleSchema.safeParse(bundleInput);
  if (!parsed.success) {
    throw new PatchProofError(
      "INVALID_INPUT",
      `invalid evidence bundle: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  const bundle = parsed.data;
  const { baseline, snapshot } = bundle;
  if (!baseline || !snapshot) {
    // Runs that ended before baselining (triage abstentions) produced nothing to re-verify.
    throw new PatchProofError("INVALID_INPUT", "evidence bundle has no snapshot or baseline to replay");
  }
  const gateDiffs: GateDiff[] = [];
  let digestMatches = recomputeBaselineDigest(baseline);

  // Re-evaluate baseline deterministic stability gate from recorded TestRunResults.
  if (baseline.tests.length > 0) {
    const replayedStability = evaluateBaselineStability(baseline.tests);
    recordDiff(gateDiffs, baseline.gates, replayedStability);
  }

  for (const attempt of bundle.attempts) {
    throwIfAborted(signal, "replay attempt");
    const { candidate, report } = attempt;
    const recomputedCandidateDigest = computeCandidateDigest(candidate.baseSha, candidate.edits);
    if (
      recomputedCandidateDigest !== candidate.digest ||
      report.candidateDigest !== candidate.digest ||
      candidate.baseSha !== snapshot.baseSha ||
      report.baseSha !== candidate.baseSha
    ) {
      digestMatches = false;
    }
    if (!recomputeReportDigest(report)) {
      digestMatches = false;
    }

    const replayedProtected = evaluateProtectedFilesUnchanged(candidate);
    recordDiff(gateDiffs, report.gates, replayedProtected);

    if (options.snapshotFiles && options.contentForEdit) {
      const recon = reconstructAndVerifyDigest({
        snapshotFiles: options.snapshotFiles,
        candidate,
        contentForEdit: options.contentForEdit,
        expectedBaseSha: snapshot.baseSha,
      });
      if (!recon.valid) digestMatches = false;
      recordDiff(gateDiffs, report.gates, recon.digestGate);
      recordDiff(gateDiffs, report.gates, recon.protectedFilesGate);
    } else {
      const recordedDigestGate = report.gates.find((g) => g.name === "CANDIDATE_DIGEST_MATCH");
      const replayedDigestStatus: GateStatus =
        recomputedCandidateDigest === candidate.digest && report.candidateDigest === candidate.digest
          ? "PASS"
          : "FAIL";
      if (recordedDigestGate && recordedDigestGate.status !== replayedDigestStatus) {
        gateDiffs.push({
          gate: "CANDIDATE_DIGEST_MATCH",
          recorded: recordedDigestGate.status,
          replayed: replayedDigestStatus,
        });
      }
    }

    const baseRun = baseline.tests[0];
    const candRun = report.tests[0];
    if (baseRun && candRun) {
      const replayedPreserved = evaluateTestSetPreserved(baseRun, candRun);
      recordDiff(gateDiffs, report.gates, replayedPreserved);
    }
  }

  return { digestMatches, gateDiffs };
}
