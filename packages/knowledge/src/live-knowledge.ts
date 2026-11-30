import {
  PatchProofError,
  throwIfAborted,
  type AdvisoryLookup,
  type ContentStore,
  type KnowledgeAdapter,
  type NormalizedAlert,
  type PackageDoc,
  type Packument,
  type TriageDecision,
} from "@patchproof/contracts";
import { extractChangelog } from "./changelog";
import { queryOsv } from "./osv";
import { fetchPackument } from "./registry";
import { downloadTextFiles, type TextFile } from "./tarball-docs";
import { chooseVersion } from "./version-selector";

export interface LiveKnowledgeOptions {
  /** Required for packageDocs: the control plane reads document content back from this store. */
  contentStore?: ContentStore;
  fetch?: typeof fetch;
}

const CACHE_SIZE = 8;

/**
 * Live knowledge service (work package S7): OSV, npm registry, tarball text extraction and
 * version selection. Never executes package code. Advisory and registry data are fetched fresh on
 * every call; only tarball contents, which are immutable and integrity checked, are cached.
 */
export class LiveKnowledgeAdapter implements KnowledgeAdapter {
  readonly source = "live" as const;
  private readonly files = new Map<string, TextFile[]>();

  constructor(private readonly options: LiveKnowledgeOptions = {}) {}

  advisoriesFor(pkg: string, signal: AbortSignal): Promise<AdvisoryLookup> {
    return queryOsv(pkg, this.io(signal));
  }

  packument(pkg: string, signal: AbortSignal): Promise<Packument> {
    return fetchPackument(pkg, this.io(signal));
  }

  async selectVersion(
    alert: NormalizedAlert,
    resolvedVersion: string,
    declaredSpec: string,
    opts: { allowMajor: boolean },
    signal: AbortSignal,
  ): Promise<TriageDecision> {
    const [lookup, packument] = await Promise.all([
      this.advisoriesFor(alert.packageName, signal),
      this.packument(alert.packageName, signal),
    ]);
    return chooseVersion({
      alert,
      resolvedVersion,
      declaredSpec,
      allowMajor: opts.allowMajor,
      vulns: lookup.vulns,
      packument,
    });
  }

  async packageDocs(pkg: string, version: string, signal: AbortSignal): Promise<PackageDoc[]> {
    const store = this.options.contentStore;
    if (!store)
      throw new PatchProofError(
        "CONFIG_INVALID",
        "the knowledge service has no content store configured",
      );
    const docs: PackageDoc[] = [];
    for (const file of await this.textFiles(pkg, version, signal)) {
      throwIfAborted(signal, "package docs");
      const content = await store.put(file.content);
      docs.push({ path: file.path, sha256: content.sha256, content });
    }
    return docs;
  }

  async changelog(
    pkg: string,
    fromVersion: string,
    toVersion: string,
    signal: AbortSignal,
  ): Promise<string> {
    return extractChangelog(await this.textFiles(pkg, toVersion, signal), fromVersion, toVersion);
  }

  private async textFiles(pkg: string, version: string, signal: AbortSignal): Promise<TextFile[]> {
    throwIfAborted(signal, "package download");
    const key = `${pkg}@${version}`;
    const cached = this.files.get(key);
    if (cached) return cached;
    const files = await downloadTextFiles(
      await this.packument(pkg, signal),
      version,
      this.io(signal),
    );
    this.files.set(key, files);
    if (this.files.size > CACHE_SIZE) {
      const oldest = this.files.keys().next().value;
      if (oldest !== undefined) this.files.delete(oldest);
    }
    return files;
  }

  private io(signal: AbortSignal) {
    return { signal, fetch: this.options.fetch ?? fetch };
  }
}
