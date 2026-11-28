// MOCK DATA for the scaffold dashboard. Replaced by live API + SSE in work package S8.
import type { AgentStep, GateName, GateStatus, RunSummary } from "@patchproof/contracts";

export const SAMPLE_RUNS: RunSummary[] = [
  {
    id: "3f1c2b8e-1d4a-4c2e-9f6a-0b7d1e2a3c4d",
    repo: "demo/patchproof-demo",
    advisoryId: "GHSA-sample-major-0001",
    packageName: "example-lib",
    severity: "HIGH",
    state: "REPAIRING",
    attemptCount: 2,
    mode: "sandbox",
    trigger: "poller",
    updatedAt: "2026-11-28T10:15:00.000Z",
  },
  {
    id: "5a6b7c8d-2e3f-4a5b-8c9d-0e1f2a3b4c5d",
    repo: "demo/patchproof-demo",
    advisoryId: "GHSA-35jh-r3h4-6jhm",
    packageName: "lodash",
    severity: "HIGH",
    state: "SUCCEEDED",
    attemptCount: 1,
    mode: "sandbox",
    trigger: "poller",
    updatedAt: "2026-11-28T10:09:00.000Z",
  },
  {
    id: "9e8d7c6b-5a4f-4e3d-a2c1-b0a9f8e7d6c5",
    repo: "demo/patchproof-demo",
    advisoryId: "GHSA-sample-nofix-0002",
    packageName: "abandoned-lib",
    severity: "MEDIUM",
    state: "ABSTAINED",
    attemptCount: 0,
    mode: "sandbox",
    trigger: "poller",
    reasonCode: "NO_SAFE_FIXED_VERSION",
    updatedAt: "2026-11-28T10:02:00.000Z",
  },
];

export interface GateRow {
  gate: GateName;
  baseline?: GateStatus;
  attempt1?: GateStatus;
  attempt2?: GateStatus;
}

export const SAMPLE_GATES: GateRow[] = [
  { gate: "BASELINE_TESTS", baseline: "PASS" },
  { gate: "BASELINE_STABILITY", baseline: "PASS" },
  { gate: "TARGET_PRESENT", baseline: "PASS" },
  { gate: "PATCH_POLICY", attempt1: "PASS", attempt2: "PASS" },
  { gate: "LOCKFILE_SCOPE", attempt1: "PASS", attempt2: "PASS" },
  { gate: "CANDIDATE_INSTALL", attempt1: "PASS", attempt2: "PASS" },
  { gate: "CANDIDATE_TESTS", attempt1: "FAIL", attempt2: "PASS" },
  { gate: "TEST_SET_PRESERVED", attempt1: "FAIL", attempt2: "PASS" },
  { gate: "TARGET_REMOVED", attempt1: "PASS", attempt2: "PASS" },
  { gate: "NO_NEW_KNOWN_VULNERABILITIES", attempt1: "PASS", attempt2: "PASS" },
  { gate: "TARGET_EXERCISED", attempt1: "UNKNOWN", attempt2: "PASS" },
];

export const SAMPLE_STEPS: AgentStep[] = [
  { seq: 0, tool: "get_diagnostics", inputRedacted: {}, resultSummary: "1 failing test: formats dates", ok: true, durationMs: 4 },
  { seq: 1, tool: "read_file", inputRedacted: { path: "src/date.js" }, resultSummary: "42 lines", ok: true, durationMs: 3 },
  { seq: 2, tool: "read_dependency_file", inputRedacted: { package: "example-lib", version: "2.0.0", path: "index.d.ts" }, resultSummary: "format renamed to formatDate", ok: true, durationMs: 6 },
  { seq: 3, tool: "read_changelog", inputRedacted: { from: "1.4.0", to: "2.0.0" }, resultSummary: "untrusted document, 2.1 KiB", ok: true, durationMs: 5 },
  { seq: 4, tool: "propose_patch", inputRedacted: { files: ["src/date.js"] }, resultSummary: "policy PASS, verification PASS", ok: true, durationMs: 21_400 },
];

export const SAMPLE_PROOF = {
  advisoryId: "GHSA-sample-major-0001",
  packageName: "example-lib",
  fromVersion: "1.4.0",
  toVersion: "2.0.0",
  majorUpgrade: true,
  baseSha: "abc1234",
  candidateDigest: "sha256:4f2c…e91a",
  attempts: 2,
  sourceEdits: "1 file, +3 -2 lines (ai-source-edits)",
};
