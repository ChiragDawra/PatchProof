import {
  isPatchProofError,
  type BaselineReport,
  type CandidatePatch,
  type ErrorCode,
  type GateName,
  type GateResult,
  type GateStatus,
  type NormalizedAlert,
  type PublicationReceipt,
  type PublicationRequest,
  type ReconciliationResult,
  type RepoRef,
  type RunContext,
  type VerificationReport,
} from "@patchproof/contracts";
import { buildMarker } from "@patchproof/github";
import { evaluatePublicationPredicate } from "@patchproof/policy";
import type { AppConfig } from "../config";
import { appendAuditEvent } from "../db/audit";
import { nowIso, type Db } from "../db/connection";
import { isGlobalStopActive } from "../db/repositories";
import type { RunAdapters } from "./control-plane";
import { buildPrBody, buildPrTitle } from "./pr-body";
import { insertGateResults, loadRun, type RunCursor } from "./run-store";

export interface PublishArgs {
  cursor: RunCursor;
  alert: NormalizedAlert;
  repo: RepoRef;
  adapters: RunAdapters;
  signal: AbortSignal;
  ctx: RunContext;
  baseline: BaselineReport;
  candidate: CandidatePatch;
  report: VerificationReport;
}

/** Errors that prove nothing was written, so reconciliation would only add noise. */
const NOT_WRITTEN: readonly ErrorCode[] = ["NOT_IMPLEMENTED", "POLICY_DENIED_GITHUB_CALL", "STALE_BASE"];

const gate = (name: GateName, status: GateStatus, summary: string, evidence: Record<string, unknown> = {}, reasonCode?: ErrorCode): GateResult => ({
  name,
  status,
  durationMs: 0,
  summary,
  evidence,
  ...(reasonCode ? { reasonCode } : {}),
});

/**
 * Publication (work package C5): publish gates, persisted intent, predicate re-check immediately
 * before the write, exact-candidate publish, tree match, and read-only reconciliation.
 */
export class PublicationService {
  constructor(
    private readonly deps: {
      db: Db;
      config: AppConfig;
      onSuperseded?: (runId: string) => Promise<unknown>;
    },
  ) {}

  async publish(args: PublishArgs): Promise<void> {
    const { db, config } = this.deps;
    const { cursor, adapters, repo, alert, ctx, candidate, report, baseline, signal } = args;
    const runId = cursor.runId;

    const currentSha = await adapters.github.currentBaseSha(repo, signal);
    const baseGate = gate(
      "BASE_SHA_CURRENT",
      currentSha === ctx.snapshot.baseSha ? "PASS" : "FAIL",
      currentSha === ctx.snapshot.baseSha ? "default branch unchanged since snapshot" : "default branch moved since snapshot",
      { pinned: ctx.snapshot.baseSha, current: currentSha },
      currentSha === ctx.snapshot.baseSha ? undefined : "STALE_BASE",
    );
    const alertGate = await this.alertGate(args);
    const duplicate = await adapters.github.findOpenPatchProofPr(repo, alert.advisoryId, alert.packageName, signal);
    const duplicateGate = gate(
      "NO_OPEN_DUPLICATE_PR",
      duplicate ? "FAIL" : "PASS",
      duplicate ? "an open PatchProof PR already exists" : "no open PatchProof PR for this advisory",
      duplicate ? { prUrl: duplicate.prUrl } : {},
      duplicate ? "DUPLICATE_OPEN_PR" : undefined,
    );
    const stopGate = this.stopGate(runId);
    const preGates = [baseGate, alertGate, duplicateGate, stopGate];

    const blocked = preGates.find((g) => g.status !== "PASS" && !(g.status === "NOT_APPLICABLE" && g.name === "ALERT_STILL_OPEN" && config.mode === "sandbox"));
    if (blocked) {
      insertGateResults(db, runId, null, "publish", preGates);
      if (blocked.name === "BASE_SHA_CURRENT") {
        cursor.finish("SUPERSEDED", "STALE_BASE", "The default branch moved; requeued on the new head.");
        await this.deps.onSuperseded?.(runId);
        return;
      }
      if (blocked.name === "STOP_INACTIVE") return cursor.finish("CANCELLED", "STOP_ACTIVE", "Stopped before publication.");
      return cursor.finish("ABSTAINED", blocked.reasonCode ?? "PUBLICATION_FAILED", blocked.summary);
    }

    const marker = buildMarker({ runId, advisoryId: alert.advisoryId, packageName: alert.packageName, digest: candidate.digest });
    const request: PublicationRequest = {
      runId,
      repo,
      expectedBaseSha: ctx.snapshot.baseSha,
      candidate,
      verification: report,
      branchName: `patchproof/${runId}`,
      title: buildPrTitle(alert, candidate),
      body: buildPrBody({ runId, alert, candidate, baseline, report, marker, simulated: adapters.github.simulated }),
      labels: ["security", "patchproof", ...(candidate.edits.some((e) => e.origin === "repair_agent") ? ["ai-source-edits"] : [])],
      marker,
    };

    const expectedBlobs = Object.fromEntries(candidate.edits.map((e) => [e.path, e.afterGitBlobSha]));
    db.transaction(() => {
      db.prepare(
        `INSERT INTO publication_intents (run_id, branch_name, candidate_digest, expected_base_sha, marker,
           expected_blob_shas_json, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?)`,
      ).run(runId, request.branchName, candidate.digest, ctx.snapshot.baseSha, marker, JSON.stringify(expectedBlobs), nowIso());
      appendAuditEvent(db, {
        runId,
        type: "PUBLICATION_INTENT",
        actor: "orchestrator",
        payload: { branchName: request.branchName, digest: candidate.digest, labels: request.labels },
      });
    })();

    const intentGate = gate("PUBLICATION_INTENT_VALID", "PASS", "intent persisted before any external write", {
      branchName: request.branchName,
    });
    const publishGates = [...preGates, intentGate];
    insertGateResults(db, runId, null, "publish", publishGates);

    const decision = evaluatePublicationPredicate({
      mode: config.mode,
      executor: baseline.env.executor === "smoke" || report.env.executor === "smoke" ? "smoke" : "docker_worker",
      baselineGates: baseline.gates,
      candidateGates: report.gates,
      publishGates,
    });
    if (!decision.authorized) {
      this.setIntent(runId, "FAILED");
      return cursor.finish("ABSTAINED", "VERIFICATION_FAILED", decision.reasons.join("\n"));
    }

    // Re-check the stop flag immediately before the first external write.
    if (this.stopGate(runId).status !== "PASS") {
      this.setIntent(runId, "FAILED");
      return cursor.finish("CANCELLED", "STOP_ACTIVE", "Stopped immediately before publication.");
    }

    cursor.to("PUBLISHING");
    let receipt: PublicationReceipt;
    try {
      receipt = await adapters.github.publish(request, signal);
    } catch (error) {
      return this.afterUncertainWrite(args, request, error);
    }
    return this.complete(args, request, receipt);
  }

  private async afterUncertainWrite(args: PublishArgs, request: PublicationRequest, error: unknown): Promise<void> {
    const { cursor, adapters, repo } = args;
    const { db } = this.deps;
    const runId = cursor.runId;
    const code: ErrorCode = isPatchProofError(error) ? error.code : "PUBLICATION_UNKNOWN";
    cursor.to("RECONCILING");
    this.setIntent(runId, "UNKNOWN");

    if (NOT_WRITTEN.includes(code)) {
      this.setIntent(runId, "FAILED");
      appendAuditEvent(db, { runId, type: "RECONCILIATION", actor: "github", payload: { status: "NOT_WRITTEN", cause: code } });
      return cursor.finish("FAILED", code, `Publication failed before any write: ${code}`);
    }

    // Read-only discovery. Runs even after a stop, with its own deadline.
    let result: ReconciliationResult;
    try {
      result = await adapters.github.reconcile(request, AbortSignal.timeout(30_000));
    } catch (reconcileError) {
      result = { status: "UNKNOWN", detail: reconcileError instanceof Error ? reconcileError.message.slice(0, 200) : "reconcile failed" };
    }
    appendAuditEvent(db, {
      runId,
      type: "RECONCILIATION",
      actor: "github",
      payload: { status: result.status, cause: code, repo: `${repo.owner}/${repo.name}` },
    });

    switch (result.status) {
      case "FOUND":
        return this.complete(args, request, result.receipt);
      case "ABSENT":
        this.setIntent(runId, "FAILED");
        return cursor.finish("FAILED", "PUBLICATION_FAILED", "Publication did not happen (confirmed absent).");
      case "CONFLICT":
        return cursor.finish("NEEDS_REVIEW", "BRANCH_CONFLICT", result.detail);
      case "UNKNOWN":
        return cursor.finish("NEEDS_REVIEW", "PUBLICATION_UNKNOWN", result.detail);
    }
  }

  private complete(args: PublishArgs, request: PublicationRequest, receipt: PublicationReceipt): void {
    const { cursor, candidate } = args;
    const { db } = this.deps;
    const runId = cursor.runId;
    const mismatched = candidate.edits.filter((e) => receipt.blobShas[e.path] !== e.afterGitBlobSha).map((e) => e.path);
    const treeGate = gate(
      "PUBLISHED_TREE_MATCH",
      mismatched.length === 0 ? "PASS" : "FAIL",
      mismatched.length === 0 ? "published blobs match the verified candidate" : "published blobs differ from the verified candidate",
      { mismatched, commitSha: receipt.commitSha, treeSha: receipt.treeSha },
      mismatched.length === 0 ? undefined : "TREE_MISMATCH",
    );
    insertGateResults(db, runId, null, "post_publish", [treeGate]);

    db.transaction(() => {
      db.prepare(
        `UPDATE publication_intents SET status = 'PR_CREATED', commit_sha = ?, pr_number = ?, pr_url = ?,
           receipt_json = ?, updated_at = ? WHERE run_id = ?`,
      ).run(receipt.commitSha, receipt.prNumber, receipt.prUrl, JSON.stringify(receipt), nowIso(), runId);
      appendAuditEvent(db, {
        runId,
        type: "PR_CREATED",
        actor: "github",
        payload: { prNumber: receipt.prNumber, prUrl: receipt.prUrl, branchName: request.branchName, simulated: receipt.simulated },
      });
    })();

    if (mismatched.length > 0) {
      return cursor.finish("NEEDS_REVIEW", "TREE_MISMATCH", `Do not merge: published content differs for ${mismatched.join(", ")}.`);
    }
    return cursor.finish("SUCCEEDED");
  }

  private async alertGate(args: PublishArgs): Promise<GateResult> {
    const { adapters, repo, alert, signal } = args;
    try {
      const state = await adapters.github.alertState(repo, alert.externalAlertId, signal);
      return state === "open"
        ? gate("ALERT_STILL_OPEN", "PASS", "alert is still open")
        : gate("ALERT_STILL_OPEN", "FAIL", `alert is ${state}`, { state }, "ALERT_CLOSED");
    } catch (error) {
      if (this.deps.config.mode === "sandbox" && isPatchProofError(error) && error.code === "NOT_FOUND") {
        return gate("ALERT_STILL_OPEN", "NOT_APPLICABLE", "sandbox fixture has no tracked alert state");
      }
      if (isPatchProofError(error) && error.code === "CANCELLED") throw error;
      return gate("ALERT_STILL_OPEN", "UNKNOWN", "alert state could not be read", {}, "PUBLICATION_FAILED");
    }
  }

  private stopGate(runId: string): GateResult {
    const stopped = isGlobalStopActive(this.deps.db);
    const cancelled = loadRun(this.deps.db, runId)?.cancelRequested ?? true;
    return stopped || cancelled
      ? gate("STOP_INACTIVE", "FAIL", stopped ? "global stop is active" : "run cancellation requested", {}, "STOP_ACTIVE")
      : gate("STOP_INACTIVE", "PASS", "no stop or cancellation requested");
  }

  private setIntent(runId: string, status: "UNKNOWN" | "FAILED"): void {
    this.deps.db
      .prepare("UPDATE publication_intents SET status = ?, updated_at = ? WHERE run_id = ?")
      .run(status, nowIso(), runId);
  }
}
