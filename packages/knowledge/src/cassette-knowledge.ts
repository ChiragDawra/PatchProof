import { canonicalJson, PatchProofError, throwIfAborted } from "@patchproof/contracts";
import type {
  AdvisoryLookup,
  KnowledgeAdapter,
  NormalizedAlert,
  OsvVuln,
  PackageDoc,
  Packument,
  TriageDecision,
} from "@patchproof/contracts";
import { sha256Hex } from "@patchproof/contracts/hash";

/** Recorded (or synthetic, labelled) knowledge data for sandbox runs. */
export interface KnowledgeCassette {
  recordedAt: string;
  vulns: OsvVuln[];
  packuments: Record<string, Packument>;
  /** key: "<pkg>@<version>" */
  docs: Record<string, PackageDoc[]>;
  /** key: "<pkg>@<from>..<to>" */
  changelogs: Record<string, string>;
  /** Recorded triage decision. The real selector is work package S7. */
  triage: TriageDecision;
}

export class CassetteKnowledgeAdapter implements KnowledgeAdapter {
  readonly source = "cassette" as const;

  constructor(private readonly cassette: KnowledgeCassette) {}

  async advisoriesFor(pkg: string, signal: AbortSignal): Promise<AdvisoryLookup> {
    throwIfAborted(signal, "advisory lookup");
    const vulns = this.cassette.vulns.filter((v) =>
      v.affected.some((a) => a.package.name === pkg && a.package.ecosystem === "npm"),
    );
    return { vulns, fetchedAt: this.cassette.recordedAt, sha256: sha256Hex(canonicalJson(vulns)) };
  }

  async packument(pkg: string, signal: AbortSignal): Promise<Packument> {
    throwIfAborted(signal, "packument lookup");
    const packument = this.cassette.packuments[pkg];
    if (!packument) throw new PatchProofError("NOT_FOUND", `no recorded packument for ${pkg}`);
    return packument;
  }

  async selectVersion(
    _alert: NormalizedAlert,
    _resolvedVersion: string,
    _declaredSpec: string,
    _opts: { allowMajor: boolean },
    signal: AbortSignal,
  ): Promise<TriageDecision> {
    throwIfAborted(signal, "version selection");
    return this.cassette.triage;
  }

  async packageDocs(pkg: string, version: string, signal: AbortSignal): Promise<PackageDoc[]> {
    throwIfAborted(signal, "package docs");
    return this.cassette.docs[`${pkg}@${version}`] ?? [];
  }

  async changelog(pkg: string, fromVersion: string, toVersion: string, signal: AbortSignal): Promise<string> {
    throwIfAborted(signal, "changelog");
    return this.cassette.changelogs[`${pkg}@${fromVersion}..${toVersion}`] ?? "";
  }
}
