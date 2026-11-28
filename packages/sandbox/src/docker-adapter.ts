import { notImplemented } from "@patchproof/contracts";
import type {
  BaselineReport,
  CandidatePatch,
  RunContext,
  SandboxAdapter,
  SnapshotRef,
  VerificationReport,
} from "@patchproof/contracts";

export interface DockerSandboxOptions {
  workerImage: string;
  memoryMb: number;
  cpus: number;
  pidsLimit: number;
  commandTimeoutSeconds: number;
  installScriptAllowlist: readonly string[];
}

/**
 * Real verifier: fetch container (registry egress, --ignore-scripts) and exec container
 * (--network none). Owner: Parth (work packages P1 to P5). Placeholder until implemented.
 */
export class DockerSandboxAdapter implements SandboxAdapter {
  readonly executor = "docker_worker" as const;

  constructor(readonly options: DockerSandboxOptions) {}

  async baseline(_ctx: RunContext, _signal: AbortSignal): Promise<BaselineReport> {
    return notImplemented("DockerSandboxAdapter.baseline (work package P3)");
  }

  async prepareBump(
    _ctx: RunContext,
    _baseline: BaselineReport,
    _toVersion: string,
    _signal: AbortSignal,
  ): Promise<CandidatePatch> {
    return notImplemented("DockerSandboxAdapter.prepareBump (work package P4)");
  }

  async verify(
    _ctx: RunContext,
    _candidate: CandidatePatch,
    _baseline: BaselineReport,
    _signal: AbortSignal,
  ): Promise<VerificationReport> {
    return notImplemented("DockerSandboxAdapter.verify (work package P5)");
  }

  async readSnapshotFile(_snapshot: SnapshotRef, _path: string): Promise<string | null> {
    return notImplemented("DockerSandboxAdapter.readSnapshotFile (work package P2)");
  }

  async listSnapshotFiles(_snapshot: SnapshotRef): Promise<string[]> {
    return notImplemented("DockerSandboxAdapter.listSnapshotFiles (work package P2)");
  }

  async kill(_runId: string): Promise<{ killed: number; durationMs: number }> {
    return notImplemented("DockerSandboxAdapter.kill (work package P1)");
  }

  async cleanup(_runId: string): Promise<void> {
    return notImplemented("DockerSandboxAdapter.cleanup (work package P1)");
  }
}
