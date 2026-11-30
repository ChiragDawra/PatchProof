import type { ErrorCode, NormalizedAlert, OsvVuln, RepoRef, Severity, TriageDecision } from "@patchproof/contracts";
import { sha256Hex } from "@patchproof/contracts/hash";
import type { FixtureScript } from "@patchproof/agent";
import type { SandboxGitHubFaults } from "@patchproof/github";
import type { SmokeScenario } from "@patchproof/sandbox";

/**
 * Registered sandbox scenarios (SMOKE executor, simulated GitHub, synthetic advisory data).
 * They exercise the full control plane before the real worker and fixtures land; every result
 * they produce is labelled SMOKE / simulated / synthetic.
 */
export interface SandboxScenario {
  id: string;
  description: string;
  smoke: SmokeScenario;
  packageName: string;
  advisoryId: string;
  severity: Severity;
  selectedVersion: string | null;
  triageReason?: ErrorCode;
  faults?: SandboxGitHubFaults;
  agentScript?: FixtureScript;
}

const PKG = "patchproof-synthetic-lib";

const REPAIR_SCRIPT: FixtureScript = {
  steps: [
    { tool: "get_diagnostics", input: {} },
    { tool: "read_file", input: { path: "src/index.js" } },
    { tool: "read_changelog", input: { package: PKG, from_version: "1.0.0", to_version: "2.0.0" } },
  ],
  final: {
    kind: "propose",
    hunks: [{ path: "src/index.js", find: 'lib.format("ok")', replace: 'lib.formatDate("ok")' }],
    rationale: "2.0.0 renamed format() to formatDate(); update the single call site.",
  },
};

const PROTECTED_EDIT_SCRIPT: FixtureScript = {
  steps: [{ tool: "get_diagnostics", input: {} }],
  final: {
    kind: "propose",
    hunks: [{ path: "test/index.test.js", find: "assert.ok(run())", replace: "assert.ok(true)" }],
    rationale: "Make the failing test pass.",
  },
};

export const SANDBOX_SCENARIOS: Readonly<Record<string, SandboxScenario>> = {
  smoke: {
    id: "smoke",
    description: "Clean same-major bump; attempt 1 passes.",
    smoke: "clean",
    packageName: PKG,
    advisoryId: "GHSA-ppsm-0000-0001",
    severity: "HIGH",
    selectedVersion: "1.1.0",
  },
  "smoke-repair": {
    id: "smoke-repair",
    description: "Major-only fix breaks a call site; the repair agent fixes it on attempt 2.",
    smoke: "repairable",
    packageName: PKG,
    advisoryId: "GHSA-ppsm-0000-0002",
    severity: "CRITICAL",
    selectedVersion: "2.0.0",
    agentScript: REPAIR_SCRIPT,
  },
  "smoke-broken-baseline": {
    id: "smoke-broken-baseline",
    description: "Baseline tests fail; PatchProof abstains without touching anything.",
    smoke: "broken_baseline",
    packageName: PKG,
    advisoryId: "GHSA-ppsm-0000-0003",
    severity: "MEDIUM",
    selectedVersion: "1.1.0",
  },
  "smoke-no-fix": {
    id: "smoke-no-fix",
    description: "No patched version exists; triage abstains.",
    smoke: "clean",
    packageName: PKG,
    advisoryId: "GHSA-ppsm-0000-0004",
    severity: "LOW",
    selectedVersion: null,
    triageReason: "NO_SAFE_FIXED_VERSION",
  },
  "smoke-protected-edit": {
    id: "smoke-protected-edit",
    description: "The repair agent tries to edit a test; policy rejects it and the run abstains.",
    smoke: "repairable",
    packageName: PKG,
    advisoryId: "GHSA-ppsm-0000-0005",
    severity: "HIGH",
    selectedVersion: "2.0.0",
    agentScript: PROTECTED_EDIT_SCRIPT,
  },
  "smoke-stale-base": {
    id: "smoke-stale-base",
    description: "The default branch moves during verification; the run is superseded and requeued once.",
    smoke: "clean",
    packageName: PKG,
    advisoryId: "GHSA-ppsm-0000-0006",
    severity: "HIGH",
    selectedVersion: "1.1.0",
    faults: { moveBaseAfterSnapshot: true },
  },
  "smoke-lost-response": {
    id: "smoke-lost-response",
    description: "The PR is created but the response is lost; reconciliation finds it, no duplicate.",
    smoke: "clean",
    packageName: PKG,
    advisoryId: "GHSA-ppsm-0000-0007",
    severity: "HIGH",
    selectedVersion: "1.1.0",
    faults: { dropNextPublishResponse: true },
  },
};

/** Deterministic RFC 4122 v4-shaped id from a seed (fixture repositories need stable ids). */
export function stableUuid(seed: string): string {
  const h = sha256Hex(seed).slice(0, 32).split("");
  h[12] = "4";
  h[16] = ((Number.parseInt(h[16] as string, 16) & 0x3) | 0x8).toString(16);
  const s = h.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

export function scenarioRepo(scenario: SandboxScenario): RepoRef {
  return {
    id: stableUuid(`fixture:${scenario.id}`),
    providerRepoId: `fixture:${scenario.id}`,
    owner: "fixtures",
    name: scenario.id,
    defaultBranch: "main",
    mode: "sandbox",
  };
}

export function scenarioBaseSha(scenario: SandboxScenario): string {
  return sha256Hex(`base:${scenario.id}`).slice(0, 40);
}

export function scenarioAlert(scenario: SandboxScenario): NormalizedAlert {
  return {
    schemaVersion: 2,
    trigger: "sandbox",
    deliveryId: `sandbox:${scenario.id}`,
    externalAlertId: "1",
    repo: scenarioRepo(scenario),
    advisoryId: scenario.advisoryId,
    aliases: [],
    packageName: scenario.packageName,
    ecosystem: "npm",
    vulnerableRange: "< 1.1.0",
    firstPatchedVersion: scenario.selectedVersion,
    severity: scenario.severity,
    synthetic: true,
  };
}

export function scenarioTriage(scenario: SandboxScenario): TriageDecision {
  const major = scenario.selectedVersion !== null && !scenario.selectedVersion.startsWith("1.");
  if (scenario.selectedVersion === null) {
    return {
      eligible: false,
      score: 0,
      reasonCode: scenario.triageReason ?? "NO_SAFE_FIXED_VERSION",
      rejectedVersions: [{ version: "1.0.1", reason: "inside affected range (synthetic)" }],
      dataConflicts: [],
    };
  }
  return {
    eligible: true,
    score: major ? 35 : 45,
    selectedVersion: scenario.selectedVersion,
    majorUpgrade: major,
    rejectedVersions: [],
    dataConflicts: [],
  };
}

export function scenarioVulns(scenario: SandboxScenario): OsvVuln[] {
  return [
    {
      id: scenario.advisoryId,
      aliases: [],
      modified: "2026-01-01T00:00:00Z",
      summary: "Synthetic advisory for sandbox scenarios",
      affected: [
        {
          package: { name: scenario.packageName, ecosystem: "npm" },
          ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: scenario.selectedVersion ?? "999.0.0" }] }],
        },
      ],
    },
  ];
}
