import type {
  AgentToolHost,
  AgentToolName,
  NormalizedAlert,
  RepoRef,
  RunContext,
} from "@patchproof/contracts";

export const BASE_SHA = "a".repeat(40);

export function makeRepo(): RepoRef {
  return {
    id: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
    providerRepoId: "fixture:smoke",
    owner: "fixtures",
    name: "smoke",
    defaultBranch: "main",
    mode: "sandbox",
  };
}

export function makeAlert(repo: RepoRef = makeRepo()): NormalizedAlert {
  return {
    schemaVersion: 2,
    trigger: "sandbox",
    deliveryId: "sandbox-1",
    externalAlertId: "1",
    repo,
    advisoryId: "GHSA-ppsm-0000-0000",
    aliases: [],
    packageName: "patchproof-synthetic-lib",
    ecosystem: "npm",
    vulnerableRange: "< 1.1.0",
    firstPatchedVersion: "1.1.0",
    severity: "LOW",
    synthetic: true,
  };
}

export function makeContext(alert: NormalizedAlert = makeAlert()): RunContext {
  return {
    runId: "0b8a3f5e-6c2d-4e1f-9a7b-3c4d5e6f7a8b",
    generation: 1,
    alert,
    snapshot: {
      repoId: alert.repo.id,
      baseSha: BASE_SHA,
      snapshotId: "sandbox-aaaaaaaaaaaa",
      sha256: "b".repeat(64),
    },
  };
}

export class RecordingToolHost implements AgentToolHost {
  readonly calls: AgentToolName[] = [];

  async execute(tool: AgentToolName): Promise<{ ok: boolean; content: string }> {
    this.calls.push(tool);
    return { ok: true, content: `result of ${tool}` };
  }
}
