import { notImplemented } from "@patchproof/contracts";
import type {
  AdvisoryLookup,
  KnowledgeAdapter,
  NormalizedAlert,
  PackageDoc,
  Packument,
  TriageDecision,
} from "@patchproof/contracts";

/**
 * Live knowledge service: OSV API, npm registry, tarball text extraction, version selector.
 * Never executes package code. Owner: Shivraj (work package S7). Placeholder until implemented.
 */
export class LiveKnowledgeAdapter implements KnowledgeAdapter {
  readonly source = "live" as const;

  async advisoriesFor(_pkg: string, _signal: AbortSignal): Promise<AdvisoryLookup> {
    return notImplemented("LiveKnowledgeAdapter.advisoriesFor (work package S7)");
  }

  async packument(_pkg: string, _signal: AbortSignal): Promise<Packument> {
    return notImplemented("LiveKnowledgeAdapter.packument (work package S7)");
  }

  async selectVersion(
    _alert: NormalizedAlert,
    _resolvedVersion: string,
    _declaredSpec: string,
    _opts: { allowMajor: boolean },
    _signal: AbortSignal,
  ): Promise<TriageDecision> {
    return notImplemented("LiveKnowledgeAdapter.selectVersion (work package S7)");
  }

  async packageDocs(_pkg: string, _version: string, _signal: AbortSignal): Promise<PackageDoc[]> {
    return notImplemented("LiveKnowledgeAdapter.packageDocs (work package S7)");
  }

  async changelog(_pkg: string, _from: string, _to: string, _signal: AbortSignal): Promise<string> {
    return notImplemented("LiveKnowledgeAdapter.changelog (work package S7)");
  }
}
