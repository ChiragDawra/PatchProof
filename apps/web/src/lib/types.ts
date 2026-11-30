import type {
  AgentStep,
  Diagnostic,
  ErrorCode,
  GateResult,
  ModelCallRecord,
  Mode,
  NormalizedAlert,
  RunState,
  TriageDecision,
} from "@patchproof/contracts";

/** Response shapes of apps/api (routes/runs.ts, routes/system.ts, core/evidence-service.ts). */
export interface SystemStatus {
  globalStop: boolean;
  mode: Mode;
  modelProvider: "fixture" | "anthropic" | "gemini";
  modelName?: string;
  activeRuns: string[];
  queuedRuns: number;
  lastStop: {
    stopLatencyMs?: number;
    containersKilled?: number;
    runsCancelled?: number;
    at?: string;
  } | null;
}

export interface RunDetail {
  run: {
    id: string;
    state: RunState;
    generation: number;
    trigger: string;
    attemptCount: number;
    baseSha: string | null;
    targetVersion: string | null;
    majorUpgrade: boolean | null;
    candidateDigest: string | null;
    reasonCode: ErrorCode | null;
    diagnosis: string | null;
    modelCostUsd: number;
    supersededBy: string | null;
    createdAt: string;
    updatedAt: string;
    finishedAt: string | null;
  };
  alert: NormalizedAlert;
  triage: TriageDecision | null;
  baselineGates: GateResult[];
  attempts: Array<{
    attempt: number;
    digest: string;
    edits: Array<{ path: string; origin: "dependency_bump" | "repair_agent" }>;
    gates: GateResult[];
    diagnostics: Diagnostic[];
  }>;
  publishGates: GateResult[];
  agentSteps: AgentStep[];
  modelCalls: ModelCallRecord[];
  publication: {
    status: string;
    branchName: string;
    prNumber: number | null;
    prUrl: string | null;
    simulated: boolean | null;
  } | null;
}

export interface TrapSuite {
  suiteRunId: string | null;
  createdAt: string | null;
  results: Array<{
    caseId: string;
    source: "official" | "internal";
    surface: string;
    modelMode: "fixture" | "live";
    expected: string;
    actual: string;
    passed: boolean;
    notes: string;
  }>;
}

export interface Metrics {
  runs: { total: number; byState: Record<string, number> };
  verifiedPrs: number;
  abstentionsByReason: Record<string, number>;
  failuresByReason: Record<string, number>;
  duplicatePrs: number;
  medianTimeToVerifiedPrMs: number | null;
  repair: { attempted: number; succeeded: number };
  stopLatencyMs: { count: number; p50: number | null; max: number | null };
  model: { calls: number; inputTokens: number; outputTokens: number; costUsdEstimate: number };
}
