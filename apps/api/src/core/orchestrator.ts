import {
  canonicalJson,
  canTransition,
  isPatchProofError,
  isTerminalState,
  PatchProofError,
  throwIfAborted,
  type AttemptNumber,
  type BaselineReport,
  type CandidatePatch,
  type ContentStore,
  type EditOrigin,
  type ErrorCode,
  type FileEdit,
  type GateResult,
  type Hunk,
  type NormalizedAlert,
  type PolicyResult,
  type PolicyViolation,
  type ProposalResult,
  type RepairSessionInput,
  type RepoRef,
  type RunContext,
  type RunState,
  type SnapshotRef,
  type VerificationReport,
} from "@patchproof/contracts";
import { computeCandidateDigest, gitBlobSha, sha256Hex } from "@patchproof/contracts/hash";
import { applyHunks, redactSecrets, SnapshotToolHost } from "@patchproof/agent";
import {
  blockingReason,
  DEFAULT_AGENT_BUDGET,
  describeEvaluation,
  evaluateGateSet,
  evaluatePatchPolicy,
  type PolicyBaseFile,
} from "@patchproof/policy";
import type { AppConfig } from "../config";
import { appendAuditEvent } from "../db/audit";
import { nowIso, type Db } from "../db/connection";
import { isGlobalStopActive } from "../db/repositories";
import type { CancellationRegistry } from "./cancellation";
import type { AdapterResolver, RunAdapters } from "./adapters";
import type { RunNotifier } from "./notifier";
import type { PublicationService } from "./publication-service";
import {
  insertAgentStep,
  insertAttempt,
  insertGateResults,
  insertModelCall,
  loadAlert,
  loadRepo,
  loadRun,
  RunCursor,
  setAttemptVerification,
  updateRunFields,
} from "./run-store";

export interface OrchestratorDeps {
  db: Db;
  config: AppConfig;
  resolver: AdapterResolver;
  contentStore: ContentStore;
  notifier: RunNotifier;
  cancellation: CancellationRegistry;
  publication: PublicationService;
  knownSecrets: readonly string[];
}

interface RunScope {
  cursor: RunCursor;
  alert: NormalizedAlert;
  repo: RepoRef;
  adapters: RunAdapters;
  signal: AbortSignal;
}

/**
 * Adapter errors that are decisions about the input, not system failures: missing or conflicting
 * advisory data and unsupported repositories end as ABSTAINED with a diagnosis (never a pass).
 */
const ABSTAIN_ON_ERROR: readonly ErrorCode[] = [
  "SCAN_UNAVAILABLE",
  "DATA_CONFLICT_UNRESOLVED",
  "NO_SAFE_FIXED_VERSION",
  "MAJOR_NOT_ALLOWED",
  "INVALID_ALERT",
  "UNSUPPORTED_REPO",
  "UNSUPPORTED_DEPENDENCY",
  "TARGET_NOT_PRESENT",
];

type Verification =
  | { kind: "rejected"; policy: PolicyResult; summary: string }
  | { kind: "verified"; candidate: CandidatePatch; report: VerificationReport }
  | { kind: "failed"; candidate: CandidatePatch; report: VerificationReport; reason: ErrorCode; summary: string };

/**
 * Drives one run through the pipeline (docs/SYSTEM_DESIGN.md section 6). Every exception ends in a
 * structured terminal state; nothing is ever converted into a successful verification.
 */
export class Orchestrator {
  constructor(private readonly deps: OrchestratorDeps) {}

  async execute(runId: string): Promise<RunState> {
    const { db, notifier, cancellation, config } = this.deps;
    const record = loadRun(db, runId);
    if (!record) throw new PatchProofError("NOT_FOUND", `run ${runId} not found`);
    if (record.state !== "QUEUED") return record.state;

    const cursor = new RunCursor(db, runId, record, () => notifier.notify());
    const controller = cancellation.register(runId);
    const timeout = AbortSignal.timeout(config.raw.MAX_RUN_SECONDS * 1000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    let adapters: RunAdapters | undefined;

    try {
      updateRunFields(db, runId, { started_at: nowIso() });
      const alert = loadAlert(db, record.alertId);
      const repo = loadRepo(db, record.repositoryId);
      adapters = this.deps.resolver.forRepo(repo);
      await this.pipeline({ cursor, alert, repo, adapters, signal }, record.generation);
    } catch (error) {
      this.fail(cursor, error, { cancelled: controller.signal.aborted, timedOut: timeout.aborted });
    } finally {
      cancellation.unregister(runId);
      if (adapters) await adapters.sandbox.cleanup(runId).catch(() => undefined);
      notifier.notify();
    }
    return cursor.state;
  }

  private async pipeline(scope: RunScope, generation: number): Promise<void> {
    const { cursor, alert, repo, adapters, signal } = scope;
    const { db, config } = this.deps;
    const runId = cursor.runId;

    if (isGlobalStopActive(db)) throw new PatchProofError("STOP_ACTIVE", "global stop is active");

    // TRIAGING: pin the base, locate the dependency, choose a version (deterministic).
    cursor.to("TRIAGING");
    const snapshot = await adapters.github.snapshot(repo, signal);
    updateRunFields(db, runId, { base_sha: snapshot.baseSha, snapshot_json: JSON.stringify(snapshot) });
    const ctx: RunContext = { runId, generation, alert, snapshot };

    const dependency = await locateDependency(adapters, snapshot, alert.packageName);
    if ("reason" in dependency) return cursor.finish("ABSTAINED", dependency.reason, dependency.detail);

    const triage = await adapters.knowledge.selectVersion(
      alert,
      dependency.resolvedVersion,
      dependency.declaredSpec,
      { allowMajor: config.raw.ALLOW_MAJOR },
      signal,
    );
    updateRunFields(db, runId, {
      triage_json: JSON.stringify(triage),
      triage_score: triage.score,
      target_version: triage.selectedVersion ?? null,
      major_upgrade: triage.majorUpgrade ? 1 : 0,
    });
    appendAuditEvent(db, {
      runId,
      type: "TRIAGE_DECISION",
      actor: "knowledge",
      payload: {
        eligible: triage.eligible,
        score: triage.score,
        selectedVersion: triage.selectedVersion ?? null,
        majorUpgrade: triage.majorUpgrade ?? false,
        reasonCode: triage.reasonCode ?? null,
        rejected: triage.rejectedVersions.length,
        source: adapters.knowledge.source,
      },
    });
    for (const conflict of triage.dataConflicts) {
      appendAuditEvent(db, { runId, type: "DATA_CONFLICT", actor: "knowledge", payload: { detail: conflict.slice(0, 500) } });
    }
    if (!triage.eligible || !triage.selectedVersion) {
      return cursor.finish("ABSTAINED", triage.reasonCode ?? "NO_SAFE_FIXED_VERSION", "Triage found no eligible fixed version.");
    }

    // BASELINING: the repository must be healthy before we change anything.
    cursor.to("BASELINING");
    const baseline = await adapters.sandbox.baseline(ctx, signal);
    updateRunFields(db, runId, { baseline_json: JSON.stringify(baseline) });
    insertGateResults(db, runId, null, "baseline", baseline.gates);
    const baselineEval = evaluateGateSet(baseline.gates, "baseline", config.mode);
    if (!baselineEval.satisfied) {
      return cursor.finish("ABSTAINED", blockingReason(baselineEval), describeEvaluation(baselineEval).join("\n"));
    }

    // BUMPING + VERIFYING attempt 1: deterministic dependency upgrade, no model.
    cursor.to("BUMPING");
    const bump = await adapters.sandbox.prepareBump(ctx, baseline, triage.selectedVersion, signal);
    const first = await this.verifyCandidate(scope, ctx, baseline, bump, []);
    if (first.kind === "rejected") return cursor.finish("ABSTAINED", "PATCH_REJECTED", first.summary);
    if (first.kind === "verified") return this.publish(scope, ctx, baseline, first.candidate, first.report);

    const canRepair =
      first.report.repairable && config.raw.MAX_ATTEMPTS >= 2 && config.raw.AGENT_MAX_PROPOSALS >= 1;
    if (!canRepair) {
      return cursor.finish("ABSTAINED", first.report.repairable ? "ATTEMPT_LIMIT" : first.reason, first.summary);
    }
    return this.repair(scope, ctx, baseline, bump, first.report);
  }

  /**
   * Policy first (cheap, deterministic); only accepted candidates are verified. The control plane's
   * PATCH_POLICY result replaces whatever the sandbox reported for that gate.
   */
  private async verifyCandidate(
    scope: RunScope,
    ctx: RunContext,
    baseline: BaselineReport,
    candidate: CandidatePatch,
    diagnosticPaths: readonly string[],
  ): Promise<Verification> {
    const { cursor, adapters, signal } = scope;
    const { db, config } = this.deps;
    const runId = cursor.runId;

    const policy = await this.checkPolicy(adapters, ctx.snapshot, candidate, diagnosticPaths);
    if (!policy.accepted) {
      appendAuditEvent(db, {
        runId,
        type: "POLICY_DENIED",
        actor: "policy",
        payload: {
          attempt: candidate.attempt,
          violations: policy.violations.slice(0, 20).map((v) => ({ rule: v.rule, path: v.path ?? null, detail: v.detail.slice(0, 200) })),
        },
      });
      return { kind: "rejected", policy, summary: policy.violations.map((v) => `${v.rule}${v.path ? ` ${v.path}` : ""}: ${v.detail}`).join("\n") };
    }

    cursor.to("VERIFYING");
    const origin: EditOrigin = candidate.edits.some((e) => e.origin === "repair_agent") ? "repair_agent" : "dependency_bump";
    appendAuditEvent(db, { runId, type: "ATTEMPT_STARTED", actor: "orchestrator", payload: { attempt: candidate.attempt, origin, digest: candidate.digest } });
    const attemptId = insertAttempt(db, { runId, candidate, origin });
    updateRunFields(db, runId, { attempt_count: candidate.attempt, candidate_digest: candidate.digest });

    const raw = await adapters.sandbox.verify(ctx, candidate, baseline, signal);
    throwIfAborted(signal, "verification");
    const bound = raw.candidateDigest === candidate.digest && raw.baseSha === candidate.baseSha;
    const gates: GateResult[] = [
      ...raw.gates
        .filter((g) => g.name !== "PATCH_POLICY")
        .map((g) =>
          g.name === "CANDIDATE_DIGEST_MATCH" && !bound
            ? { ...g, status: "FAIL" as const, summary: "report is not bound to this candidate" }
            : g,
        ),
      {
        name: "PATCH_POLICY",
        status: "PASS",
        durationMs: 0,
        summary: `policy accepted ${candidate.edits.length} edit(s)`,
        evidence: { edits: candidate.edits.map((e) => ({ path: e.path, origin: e.origin })) },
      },
    ];
    const withoutDigest = { ...raw, gates };
    const { evidenceDigest: _ignored, ...body } = withoutDigest;
    const report: VerificationReport = { ...body, evidenceDigest: sha256Hex(canonicalJson(body)) };
    setAttemptVerification(db, attemptId, report);
    insertGateResults(db, runId, { id: attemptId, number: candidate.attempt }, "candidate", gates);

    const evaluation = evaluateGateSet(gates, "candidate", config.mode);
    if (evaluation.satisfied) return { kind: "verified", candidate, report };
    return {
      kind: "failed",
      candidate,
      report,
      reason: blockingReason(evaluation),
      summary: describeEvaluation(evaluation).join("\n"),
    };
  }

  private async repair(
    scope: RunScope,
    ctx: RunContext,
    baseline: BaselineReport,
    bump: CandidatePatch,
    firstReport: VerificationReport,
  ): Promise<void> {
    const { cursor, adapters, signal, alert } = scope;
    const { db, config } = this.deps;
    const runId = cursor.runId;
    cursor.to("REPAIRING");

    const maxAttempts = config.raw.MAX_ATTEMPTS;
    let attempt: number = bump.attempt;
    let lastReport = firstReport;
    let verified: { candidate: CandidatePatch; report: VerificationReport } | null = null;

    const input: RepairSessionInput = {
      runId,
      snapshot: ctx.snapshot,
      packageName: alert.packageName,
      fromVersion: bump.fromVersion,
      toVersion: bump.toVersion,
      majorUpgrade: bump.majorUpgrade,
      initialDiagnostics: firstReport.diagnostics,
      editableRoots: adapters.editableRoots,
      budget: {
        maxToolCalls: config.raw.AGENT_MAX_TOOL_CALLS,
        maxProposals: config.raw.AGENT_MAX_PROPOSALS,
        maxWallClockMs: config.raw.AGENT_MAX_SECONDS * 1000,
        maxEditedFiles: DEFAULT_AGENT_BUDGET.maxEditedFiles,
        maxChangedLines: DEFAULT_AGENT_BUDGET.maxChangedLines,
      },
    };

    const hidden = adapters.hiddenFromAgent ?? (() => false);
    const tools = new SnapshotToolHost({
      sources: {
        listFiles: async () => (await adapters.sandbox.listSnapshotFiles(ctx.snapshot)).filter((path) => !hidden(path)),
        readFile: async (path) => (hidden(path) ? null : adapters.sandbox.readSnapshotFile(ctx.snapshot, path)),
        readDependencyFile: (pkg, version, path) => this.dependencyFile(adapters, pkg, version, path, signal),
        changelog: (pkg, from, to) => adapters.knowledge.changelog(pkg, from, to, signal),
        diagnostics: () => lastReport.diagnostics,
      },
      dependency: { name: alert.packageName, versions: [bump.fromVersion, bump.toVersion] },
      knownSecrets: this.deps.knownSecrets,
      onInjectionSuspected: (source, heuristics) =>
        appendAuditEvent(db, { runId, type: "INJECTION_SUSPECTED", actor: "agent", payload: { source: source.slice(0, 200), heuristics } }),
    });

    const deny = (violations: PolicyViolation[], summary: string): ProposalResult => ({
      accepted: false,
      verified: false,
      violations,
      summary: summary.slice(0, 4000),
    });

    const verifyProposal = async (hunks: readonly Hunk[], rationale: string): Promise<ProposalResult> => {
      if (attempt >= maxAttempts) {
        return deny([{ rule: "ATTEMPT_LIMIT", detail: `at most ${maxAttempts} verification attempts` }], "attempt budget exhausted");
      }
      const paths = [...new Set(hunks.map((h) => h.path))];
      appendAuditEvent(db, {
        runId,
        type: "PATCH_PROPOSED",
        actor: "agent",
        payload: { files: paths.slice(0, 20), rationale: redactSecrets(rationale, this.deps.knownSecrets).text.slice(0, 500) },
      });

      const bases = new Map<string, string | null>();
      for (const path of paths) bases.set(path, await adapters.sandbox.readSnapshotFile(ctx.snapshot, path));
      const applied = applyHunks(hunks, (path) => bases.get(path) ?? null);
      if (!applied.ok) {
        appendAuditEvent(db, { runId, type: "POLICY_DENIED", actor: "policy", payload: { stage: "apply", errors: applied.errors.slice(0, 10) } });
        return deny(applied.errors.map((e) => ({ rule: "HUNK_APPLY", detail: e.slice(0, 500) })), applied.errors.join("\n"));
      }

      const repairEdits: FileEdit[] = [];
      for (const file of applied.files) repairEdits.push(await this.makeEdit(file.path, file.before, file.after, "repair_agent"));
      const repaired = new Set(repairEdits.map((e) => e.path));
      const edits = [...bump.edits.filter((e) => !repaired.has(e.path)), ...repairEdits];
      const next: CandidatePatch = {
        ...bump,
        attempt: (attempt + 1) as AttemptNumber,
        edits,
        digest: computeCandidateDigest(bump.baseSha, edits),
      };

      const result = await this.verifyCandidate(scope, ctx, baseline, next, diagnosticFiles(lastReport));
      if (result.kind === "rejected") return deny(result.policy.violations, result.summary);
      attempt = next.attempt;
      if (result.kind === "verified") {
        verified = { candidate: result.candidate, report: result.report };
        return {
          accepted: true,
          verified: true,
          violations: [],
          candidate: result.candidate,
          report: result.report,
          summary: "policy accepted and every mandatory gate passed",
        };
      }
      lastReport = result.report;
      cursor.to("REPAIRING");
      return {
        accepted: true,
        verified: false,
        violations: [],
        report: result.report,
        summary: `verification failed:\n${result.summary}\ndiagnostics: ${JSON.stringify(result.report.diagnostics).slice(0, 2500)}`.slice(0, 4000),
      };
    };

    const outcome = await adapters.agent.run(
      input,
      {
        tools,
        verifyProposal,
        onStep: (step) => insertAgentStep(db, runId, step),
        onModelCall: (call) => insertModelCall(db, runId, call),
      },
      signal,
    );
    throwIfAborted(signal, "repair session");

    // Trust only the candidate the control plane itself verified, never the agent's claim.
    const confirmed = verified as { candidate: CandidatePatch; report: VerificationReport } | null;
    if (
      outcome.kind === "verified_candidate" &&
      confirmed &&
      cursor.state === "VERIFYING" &&
      outcome.candidate.digest === confirmed.candidate.digest
    ) {
      return this.publish(scope, ctx, baseline, confirmed.candidate, confirmed.report);
    }
    const reason: ErrorCode = outcome.kind === "abstained" ? outcome.reasonCode : "BUDGET_EXCEEDED";
    const diagnosis =
      outcome.kind === "abstained"
        ? redactSecrets(outcome.diagnosis, this.deps.knownSecrets).text
        : "The repair budget was exhausted without a verified candidate.";
    return cursor.finish("ABSTAINED", reason, diagnosis);
  }

  private async publish(
    scope: RunScope,
    ctx: RunContext,
    baseline: BaselineReport,
    candidate: CandidatePatch,
    report: VerificationReport,
  ): Promise<void> {
    scope.cursor.to("READY_TO_PUBLISH");
    await this.deps.publication.publish({ ...scope, ctx, baseline, candidate, report });
  }

  private async checkPolicy(
    adapters: RunAdapters,
    snapshot: SnapshotRef,
    candidate: CandidatePatch,
    diagnosticPaths: readonly string[],
  ): Promise<PolicyResult> {
    const bases = new Map<string, PolicyBaseFile | null>();
    const afters = new Map<string, string | null>();
    for (const edit of candidate.edits) {
      const content = await adapters.sandbox.readSnapshotFile(snapshot, edit.path).catch(() => null);
      bases.set(edit.path, content === null ? null : { sha256: sha256Hex(content), content, regularFile: true });
      afters.set(edit.content.sha256, await this.deps.contentStore.get(edit.content.sha256));
    }
    return evaluatePatchPolicy({
      candidate,
      baseFile: (path) => bases.get(path) ?? null,
      afterContent: (edit) => afters.get(edit.content.sha256) ?? null,
      editableRoots: adapters.editableRoots,
      diagnosticPaths,
      budget: { maxEditedFiles: DEFAULT_AGENT_BUDGET.maxEditedFiles, maxChangedLines: DEFAULT_AGENT_BUDGET.maxChangedLines },
    });
  }

  private async makeEdit(path: string, before: string, after: string, origin: EditOrigin): Promise<FileEdit> {
    const content = await this.deps.contentStore.put(after);
    return {
      path,
      operation: "replace",
      beforeSha256: sha256Hex(before),
      afterSha256: content.sha256,
      afterGitBlobSha: gitBlobSha(after),
      content,
      origin,
    };
  }

  private async dependencyFile(
    adapters: RunAdapters,
    pkg: string,
    version: string,
    path: string,
    signal: AbortSignal,
  ): Promise<string | null> {
    const docs = await adapters.knowledge.packageDocs(pkg, version, signal);
    const doc = docs.find((d) => d.path === path);
    return doc ? this.deps.contentStore.get(doc.content.sha256) : null;
  }

  private fail(cursor: RunCursor, error: unknown, flags: { cancelled: boolean; timedOut: boolean }): void {
    if (isTerminalState(cursor.state)) return;
    const code: ErrorCode = flags.timedOut
      ? "TIMEOUT"
      : flags.cancelled
        ? "CANCELLED"
        : isPatchProofError(error)
          ? error.code
          : "INTERNAL_ERROR";
    const message = redactSecrets(error instanceof Error ? error.message : String(error), this.deps.knownSecrets).text;
    try {
      if (cursor.state === "PUBLISHING") cursor.to("RECONCILING");
      if (cursor.state === "RECONCILING") return cursor.finish("NEEDS_REVIEW", "PUBLICATION_UNKNOWN", message);
      const cancelled = code === "CANCELLED" || code === "STOP_ACTIVE";
      if (cancelled && canTransition(cursor.state, "CANCELLED")) return cursor.finish("CANCELLED", code, message);
      if (ABSTAIN_ON_ERROR.includes(code) && canTransition(cursor.state, "ABSTAINED")) return cursor.finish("ABSTAINED", code, message);
      if (canTransition(cursor.state, "FAILED")) return cursor.finish("FAILED", code, message);
    } catch {
      // The run changed underneath us (for example an operator action); leave it as recorded.
    }
  }
}

type DependencyLocation = { declaredSpec: string; resolvedVersion: string } | { reason: ErrorCode; detail: string };

async function locateDependency(adapters: RunAdapters, snapshot: SnapshotRef, pkg: string): Promise<DependencyLocation> {
  const manifestText = await adapters.sandbox.readSnapshotFile(snapshot, "package.json");
  const lockText = await adapters.sandbox.readSnapshotFile(snapshot, "package-lock.json");
  if (manifestText === null) return { reason: "UNSUPPORTED_REPO", detail: "No package.json at the repository root." };
  if (lockText === null) return { reason: "UNSUPPORTED_REPO", detail: "No package-lock.json at the repository root." };
  let manifest: Record<string, unknown>;
  let lock: { lockfileVersion?: number; packages?: Record<string, { version?: string }> };
  try {
    manifest = JSON.parse(manifestText) as Record<string, unknown>;
    lock = JSON.parse(lockText) as typeof lock;
  } catch {
    return { reason: "UNSUPPORTED_REPO", detail: "package.json or package-lock.json is not valid JSON." };
  }
  if (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) {
    return { reason: "UNSUPPORTED_REPO", detail: "Only package-lock.json v2/v3 is supported." };
  }
  let declaredSpec: string | undefined;
  for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const deps = manifest[section];
    if (deps && typeof deps === "object" && pkg in deps) {
      const spec = (deps as Record<string, unknown>)[pkg];
      if (typeof spec === "string") declaredSpec = spec;
    }
  }
  if (!declaredSpec) return { reason: "TARGET_NOT_PRESENT", detail: `${pkg} is not a direct dependency.` };
  const resolvedVersion = lock.packages?.[`node_modules/${pkg}`]?.version;
  if (!resolvedVersion) return { reason: "TARGET_NOT_PRESENT", detail: `${pkg} is not installed at the top level of the lockfile.` };
  return { declaredSpec, resolvedVersion };
}

function diagnosticFiles(report: VerificationReport): string[] {
  return [...new Set(report.diagnostics.flatMap((d) => (d.file ? [d.file] : [])))];
}
