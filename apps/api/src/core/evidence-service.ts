import { EvidenceBundleSchema, PatchProofError, PublicationReceiptSchema, type EvidenceBundle } from "@patchproof/contracts";
import type { AppConfig } from "../config";
import type { Db } from "../db/connection";
import {
  auditHeadHash,
  listAgentSteps,
  listAttempts,
  listAuditEvents,
  listGateResults,
  listModelCalls,
  loadAlert,
  loadRun,
} from "./run-store";

/** GET /runs/:id/evidence. Redacted: no credentials, file content only by digest. */
export function buildEvidence(db: Db, config: AppConfig, runId: string): EvidenceBundle {
  const run = loadRun(db, runId);
  if (!run) throw new PatchProofError("NOT_FOUND", `run ${runId} not found`);
  const alert = loadAlert(db, run.alertId);
  const attempts = listAttempts(db, runId).flatMap((a) => (a.report ? [{ candidate: a.candidate, report: a.report }] : []));
  const steps = listAgentSteps(db, runId);
  const modelCalls = listModelCalls(db, runId);
  const publicationGates = listGateResults(db, runId)
    .filter((g) => g.phase === "publish" || g.phase === "post_publish")
    .map((g) => g.gate);
  const intent = db.prepare("SELECT receipt_json FROM publication_intents WHERE run_id = ?").get(runId) as
    | { receipt_json: string | null }
    | undefined;
  const head = auditHeadHash(db, runId);
  if (!head) throw new PatchProofError("CONFLICT", "run has no audit events");

  const agentOutcome = (() => {
    if (steps.length === 0 && modelCalls.length === 0) return undefined;
    if (run.state === "SUCCEEDED" && run.attemptCount > 1) return "verified_candidate" as const;
    return run.reasonCode === "BUDGET_EXCEEDED" ? ("budget_exhausted" as const) : ("abstained" as const);
  })();

  return EvidenceBundleSchema.parse({
    schemaVersion: 2,
    runId,
    generation: run.generation,
    mode: config.mode,
    alert,
    ...(run.triage ? { triage: run.triage } : {}),
    ...(run.snapshot ? { snapshot: run.snapshot } : {}),
    ...(run.baseline ? { baseline: run.baseline } : {}),
    attempts,
    ...(agentOutcome ? { agent: { steps, modelCalls, outcome: agentOutcome } } : {}),
    publicationGates,
    ...(intent?.receipt_json ? { receipt: PublicationReceiptSchema.parse(JSON.parse(intent.receipt_json)) } : {}),
    finalState: run.state,
    ...(run.reasonCode ? { reasonCode: run.reasonCode } : {}),
    auditHeadHash: head,
    generatedAt: new Date().toISOString(),
  });
}

/** GET /runs/:id: everything the dashboard needs for one run, in one response. */
export function buildRunDetail(db: Db, runId: string) {
  const run = loadRun(db, runId);
  if (!run) throw new PatchProofError("NOT_FOUND", `run ${runId} not found`);
  const alert = loadAlert(db, run.alertId);
  const gates = listGateResults(db, runId);
  const intent = db.prepare("SELECT status, branch_name, pr_number, pr_url, receipt_json FROM publication_intents WHERE run_id = ?").get(runId) as
    | { status: string; branch_name: string; pr_number: number | null; pr_url: string | null; receipt_json: string | null }
    | undefined;
  return {
    run: {
      id: run.id,
      state: run.state,
      generation: run.generation,
      trigger: run.trigger,
      attemptCount: run.attemptCount,
      baseSha: run.baseSha,
      targetVersion: run.targetVersion,
      majorUpgrade: run.majorUpgrade,
      candidateDigest: run.candidateDigest,
      reasonCode: run.reasonCode,
      diagnosis: run.diagnosis,
      modelCostUsd: run.modelCostUsd,
      supersededBy: run.supersededBy,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      finishedAt: run.finishedAt,
    },
    alert,
    triage: run.triage,
    baselineGates: gates.filter((g) => g.phase === "baseline").map((g) => g.gate),
    attempts: listAttempts(db, runId).map((a) => ({
      attempt: a.candidate.attempt,
      digest: a.candidate.digest,
      edits: a.candidate.edits.map((e) => ({ path: e.path, origin: e.origin })),
      gates: gates.filter((g) => g.phase === "candidate" && g.attempt === a.candidate.attempt).map((g) => g.gate),
      diagnostics: a.report?.diagnostics ?? [],
    })),
    publishGates: gates.filter((g) => g.phase === "publish" || g.phase === "post_publish").map((g) => g.gate),
    agentSteps: listAgentSteps(db, runId),
    modelCalls: listModelCalls(db, runId),
    publication: intent
      ? {
          status: intent.status,
          branchName: intent.branch_name,
          prNumber: intent.pr_number,
          prUrl: intent.pr_url,
          simulated: intent.receipt_json ? PublicationReceiptSchema.parse(JSON.parse(intent.receipt_json)).simulated : null,
        }
      : null,
  };
}

/** GET /runs/:id/trace: every audit event for the run as JSONL, hash chain included. */
export function buildTrace(db: Db, runId: string): string {
  if (!loadRun(db, runId)) throw new PatchProofError("NOT_FOUND", `run ${runId} not found`);
  return listAuditEvents(db, runId)
    .map((e) => JSON.stringify(e))
    .join("\n")
    .concat("\n");
}
