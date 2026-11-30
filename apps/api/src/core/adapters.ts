import { join } from "node:path";
import {
  PatchProofError,
  type ContentStore,
  type GitHubAdapter,
  type KnowledgeAdapter,
  type RepairAgent,
  type RepoRef,
  type SandboxAdapter,
  type SnapshotRef,
} from "@patchproof/contracts";
import {
  AnthropicModelClient,
  AnthropicRepairAgent,
  FixtureRepairAgent,
  GeminiModelClient,
  type FixtureScript,
  type ModelClient,
} from "@patchproof/agent";
import { OctokitGitHubAdapter, SandboxGitHubAdapter, type CallRecord, type DeniedCall } from "@patchproof/github";
import { CassetteKnowledgeAdapter, LiveKnowledgeAdapter } from "@patchproof/knowledge";
import { DockerSandboxAdapter, SmokeSandboxAdapter } from "@patchproof/sandbox";
import type { AppConfig } from "../config";
import { FixtureCatalog, fixtureBaseSha, isFixtureHarnessFile } from "./fixtures";
import {
  SANDBOX_SCENARIOS,
  scenarioAlert,
  scenarioBaseSha,
  scenarioTriage,
  scenarioVulns,
  type SandboxScenario,
} from "./sandbox-scenarios";

export interface RunAdapters {
  sandbox: SandboxAdapter;
  github: GitHubAdapter;
  knowledge: KnowledgeAdapter;
  agent: RepairAgent;
  editableRoots: string[];
  /** Files the repair agent must not see. Fixtures hide their answers; real repositories set nothing. */
  hiddenFromAgent?: (path: string) => boolean;
}

export interface AdapterResolver {
  forRepo(repo: RepoRef): RunAdapters;
}

const DEFAULT_EDITABLE_ROOTS = ["src", "lib"];
const NO_SCRIPT: FixtureScript = {
  steps: [],
  final: { kind: "abstain", diagnosis: "No fixture repair script for this repository." },
};

/** Every configured secret value; redacted from model input, logs, evidence and PR text. */
export function secretValues(config: AppConfig): string[] {
  const raw = config.raw;
  return [raw.ANTHROPIC_API_KEY, raw.GEMINI_API_KEY, raw.OPERATOR_TOKEN, raw.GITHUB_WEBHOOK_SECRET, raw.CANARY_SECRET].filter(
    (s) => s.length >= 8,
  );
}

/** The live model behind the repair loop, or null when the fixture model is configured. */
export function liveModelClient(config: AppConfig): ModelClient | null {
  switch (config.modelProvider) {
    case "anthropic":
      return new AnthropicModelClient({ model: config.modelName, apiKey: config.raw.ANTHROPIC_API_KEY });
    case "gemini":
      return new GeminiModelClient({ model: config.modelName, apiKey: config.raw.GEMINI_API_KEY });
    case "fixture":
      return null;
  }
}

/**
 * Live model when configured. Otherwise the fixture script, or (when scripts are not allowed, as in
 * github mode) an agent that abstains-by-error: clean bumps still publish, repairs never run scripted.
 */
export function createRepairAgent(config: AppConfig, script: FixtureScript | null, allowScript = true): RepairAgent {
  const client = liveModelClient(config);
  if (client) return new AnthropicRepairAgent({ model: client.model, client, maxUsd: config.raw.MAX_MODEL_USD_PER_RUN });
  if (allowScript) return new FixtureRepairAgent(script ?? NO_SCRIPT);
  return {
    kind: "live",
    run: async () => {
      throw new PatchProofError("MODEL_UNAVAILABLE", "repairs in github mode need ANTHROPIC_API_KEY or GEMINI_API_KEY");
    },
  };
}

function dockerSandbox(config: AppConfig, store: ContentStore, fixturesDir?: string): DockerSandboxAdapter {
  const raw = config.raw;
  return new DockerSandboxAdapter({
    workerImage: raw.WORKER_IMAGE,
    memoryMb: raw.WORKER_MEMORY_MB,
    cpus: raw.WORKER_CPU,
    pidsLimit: raw.WORKER_PIDS,
    commandTimeoutSeconds: raw.WORKER_TIMEOUT_SECONDS,
    installScriptAllowlist: raw.INSTALL_SCRIPT_ALLOWLIST,
    snapshotDir: config.snapshotDir,
    contentStore: store,
    knownSecrets: secretValues(config),
    ...(fixturesDir ? { fixturesDir, osvMode: "cassette" as const } : { osvMode: "live" as const }),
  });
}

/**
 * Sandbox mode. Two kinds of fixture id:
 * - smoke scenarios (sandbox-scenarios.ts): SMOKE executor, wiring checks without Docker;
 * - registered repository fixtures (fixtures/registry.json): the real Docker worker with recorded
 *   advisory data and simulated GitHub. A smoke id wins when both exist ("smoke").
 */
export class SandboxAdapterResolver implements AdapterResolver {
  readonly catalog: FixtureCatalog;
  private readonly cache = new Map<string, RunAdapters>();
  private docker: DockerSandboxAdapter | undefined;

  constructor(
    private readonly config: AppConfig,
    private readonly store: ContentStore,
    catalog?: FixtureCatalog,
  ) {
    this.catalog = catalog ?? new FixtureCatalog(join(config.repoRoot, "fixtures"));
  }

  /** The shared Docker worker adapter (also used for readiness checks). */
  get worker(): DockerSandboxAdapter {
    this.docker ??= dockerSandbox(this.config, this.store, this.catalog.fixturesDir);
    return this.docker;
  }

  forRepo(repo: RepoRef): RunAdapters {
    if (!repo.providerRepoId.startsWith("fixture:")) {
      throw new PatchProofError("UNSUPPORTED_REPO", "sandbox mode only runs registered fixtures");
    }
    const id = repo.providerRepoId.slice("fixture:".length);
    const cached = this.cache.get(id);
    if (cached) return cached;
    const scenario = SANDBOX_SCENARIOS[id];
    const adapters = scenario ? this.smoke(scenario) : this.fixture(id);
    this.cache.set(id, adapters);
    return adapters;
  }

  private smoke(scenario: SandboxScenario): RunAdapters {
    return {
      sandbox: new SmokeSandboxAdapter({ scenario: scenario.smoke, packageName: scenario.packageName, store: this.store }),
      github: new SandboxGitHubAdapter({
        baseSha: scenarioBaseSha(scenario),
        alerts: [scenarioAlert(scenario)],
        ...(scenario.faults ? { faults: scenario.faults } : {}),
      }),
      knowledge: new CassetteKnowledgeAdapter({
        recordedAt: "2026-11-28T00:00:00.000Z",
        vulns: scenarioVulns(scenario),
        packuments: {},
        docs: {},
        changelogs: { [`${scenario.packageName}@1.0.0..2.0.0`]: "2.0.0 (synthetic): format() was renamed to formatDate()." },
        triage: scenarioTriage(scenario),
      }),
      agent: createRepairAgent(this.config, scenario.agentScript ?? null),
      editableRoots: DEFAULT_EDITABLE_ROOTS,
    };
  }

  private fixture(id: string): RunAdapters {
    const fixture = this.catalog.get(id); // NOT_FOUND for unknown or unready ids
    const github = new SandboxGitHubAdapter({
      baseSha: fixtureBaseSha(id),
      alerts: this.catalog.alerts(id),
      ...(fixture.githubFaults ? { faults: fixture.githubFaults } : {}),
    });
    return {
      sandbox: this.worker,
      github: new FixtureGitHub(github, (baseSha, signal) => this.catalog.snapshot(id, baseSha, signal)),
      knowledge: new LazyKnowledge(() => this.catalog.knowledge(id, this.store)),
      agent: createRepairAgent(this.config, this.catalog.script(id)),
      editableRoots: fixture.editableRoots,
      hiddenFromAgent: isFixtureHarnessFile,
    };
  }
}

/** GitHub mode: Shivraj's App adapter, live OSV/npm knowledge and the Docker worker. */
export class LiveAdapterResolver implements AdapterResolver {
  readonly github: OctokitGitHubAdapter;
  readonly worker: DockerSandboxAdapter;
  private readonly adapters: RunAdapters;

  constructor(
    config: AppConfig,
    store: ContentStore,
    hooks: { onCall?: (call: CallRecord) => void; onDenied?: (call: DeniedCall) => void } = {},
  ) {
    const raw = config.raw;
    this.github = new OctokitGitHubAdapter({
      appId: raw.GITHUB_APP_ID,
      privateKeyPath: raw.GITHUB_PRIVATE_KEY_PATH,
      allowedRepos: raw.GITHUB_ALLOWED_REPOS,
      snapshotDir: config.snapshotDir,
      contentStore: store,
      ...hooks,
    });
    this.worker = dockerSandbox(config, store);
    this.adapters = {
      sandbox: this.worker,
      github: this.github,
      knowledge: new LiveKnowledgeAdapter({ contentStore: store }),
      agent: createRepairAgent(config, null, false),
      editableRoots: DEFAULT_EDITABLE_ROOTS,
    };
  }

  forRepo(repo: RepoRef): RunAdapters {
    if (repo.mode !== "github") throw new PatchProofError("UNSUPPORTED_REPO", "github mode only runs allowlisted repositories");
    return this.adapters;
  }
}

/** Simulated GitHub whose snapshot is a registered fixture directory (digest re-checked by the worker). */
class FixtureGitHub implements GitHubAdapter {
  readonly simulated = true;

  constructor(
    private readonly inner: SandboxGitHubAdapter,
    private readonly fixtureSnapshot: (baseSha: string, signal: AbortSignal) => Promise<SnapshotRef>,
  ) {}

  async snapshot(repo: RepoRef, signal: AbortSignal): Promise<SnapshotRef> {
    const pinned = await this.inner.snapshot(repo, signal); // keeps base-move fault injection
    return this.fixtureSnapshot(pinned.baseSha, signal);
  }

  listOpenAlerts: GitHubAdapter["listOpenAlerts"] = (...a) => this.inner.listOpenAlerts(...a);
  alertState: GitHubAdapter["alertState"] = (...a) => this.inner.alertState(...a);
  currentBaseSha: GitHubAdapter["currentBaseSha"] = (...a) => this.inner.currentBaseSha(...a);
  findOpenPatchProofPr: GitHubAdapter["findOpenPatchProofPr"] = (...a) => this.inner.findOpenPatchProofPr(...a);
  publish: GitHubAdapter["publish"] = (...a) => this.inner.publish(...a);
  reconcile: GitHubAdapter["reconcile"] = (...a) => this.inner.reconcile(...a);
  comment: GitHubAdapter["comment"] = (...a) => this.inner.comment(...a);
}

/** Loads recorded knowledge on first use, so the resolver stays synchronous. */
class LazyKnowledge implements KnowledgeAdapter {
  readonly source = "cassette" as const;
  private loaded: Promise<KnowledgeAdapter> | undefined;

  constructor(private readonly load: () => Promise<KnowledgeAdapter>) {}

  private inner(): Promise<KnowledgeAdapter> {
    this.loaded ??= this.load();
    return this.loaded;
  }

  advisoriesFor: KnowledgeAdapter["advisoriesFor"] = async (...a) => (await this.inner()).advisoriesFor(...a);
  packument: KnowledgeAdapter["packument"] = async (...a) => (await this.inner()).packument(...a);
  selectVersion: KnowledgeAdapter["selectVersion"] = async (...a) => (await this.inner()).selectVersion(...a);
  packageDocs: KnowledgeAdapter["packageDocs"] = async (...a) => (await this.inner()).packageDocs(...a);
  changelog: KnowledgeAdapter["changelog"] = async (...a) => (await this.inner()).changelog(...a);
}
