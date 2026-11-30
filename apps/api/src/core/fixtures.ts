import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import {
  HunkSchema,
  NormalizedAlertSchema,
  OsvVulnSchema,
  PackumentSchema,
  PatchProofError,
  SeveritySchema,
  throwIfAborted,
  TriageDecisionSchema,
  type ContentStore,
  type KnowledgeAdapter,
  type NormalizedAlert,
  type PackageDoc,
  type RepoRef,
  type SnapshotRef,
  type TriageDecision,
} from "@patchproof/contracts";
import { sha256Hex } from "@patchproof/contracts/hash";
import type { FixtureScript } from "@patchproof/agent";
import { CassetteKnowledgeAdapter } from "@patchproof/knowledge";
import { computeSnapshotDigestFromDir } from "@patchproof/sandbox";
import { z } from "zod";
import { stableUuid } from "./sandbox-scenarios";

/**
 * Registered repository fixtures (fixtures/registry.json, owner Parth) run on the real Docker
 * worker with recorded OSV/registry cassettes. The API only ever accepts a fixture id; paths come
 * from the registry, never from the request.
 */
const FixtureAlertSchema = z.object({
  advisoryId: z.string().min(1),
  aliases: z.array(z.string()).default([]),
  packageName: z.string().min(1),
  vulnerableRange: z.string().min(1),
  firstPatchedVersion: z.string().nullable(),
  severity: SeveritySchema,
  /** Single-alert fixtures written before multi-alert support omit it. */
  externalAlertId: z.string().min(1).default("1"),
});

const FixtureScriptSchema = z.object({
  steps: z.array(z.object({ tool: z.string(), input: z.record(z.string(), z.unknown()) })),
  final: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("propose"), hunks: z.array(HunkSchema).min(1), rationale: z.string().min(1) }),
    z.object({ kind: z.literal("abstain"), diagnosis: z.string().min(1) }),
  ]),
});

const FixtureFileSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  synthetic: z.boolean().default(false),
  description: z.string().default(""),
  alert: FixtureAlertSchema,
  alerts: z.array(FixtureAlertSchema).optional(),
  editableRoots: z.array(z.string().min(1)).default(["src", "lib"]),
  fixtureScript: FixtureScriptSchema.optional(),
  githubFaults: z
    .object({ moveBaseAfterSnapshot: z.boolean().optional(), dropNextPublishResponse: z.boolean().optional() })
    .optional(),
});

const RegistrySchema = z.object({
  fixtures: z.array(z.object({ id: z.string(), status: z.string(), description: z.string().optional() })),
});

const TriageCassetteSchema = z.union([
  TriageDecisionSchema,
  z.object({ orderedAlerts: z.array(z.object({ externalAlertId: z.string(), decision: TriageDecisionSchema })) }),
]);

/** Test data stored beside a fixture's repository: expected results, scripted answers and recordings. */
export function isFixtureHarnessFile(path: string): boolean {
  return path === "fixture.json" || path === "fixture-model.json" || path.startsWith("cassettes/");
}

export type FixtureDefinition = z.infer<typeof FixtureFileSchema> & { dir: string };

export class FixtureCatalog {
  private readonly cache = new Map<string, FixtureDefinition>();

  constructor(readonly fixturesDir: string) {}

  /** Ready fixtures from the registry. */
  list(): Array<{ id: string; description: string }> {
    return this.registry()
      .filter((f) => f.status === "ready")
      .map((f) => ({ id: f.id, description: f.description ?? "" }));
  }

  has(id: string): boolean {
    return this.registry().some((f) => f.id === id && f.status === "ready");
  }

  get(id: string): FixtureDefinition {
    const cached = this.cache.get(id);
    if (cached) return cached;
    if (!this.has(id)) throw new PatchProofError("NOT_FOUND", `unknown or unready fixture ${id}`);
    const dir = join(this.fixturesDir, id);
    const parsed = FixtureFileSchema.safeParse(JSON.parse(readFileSync(join(dir, "fixture.json"), "utf8")));
    if (!parsed.success || parsed.data.id !== id) {
      throw new PatchProofError("CONFIG_INVALID", `fixtures/${id}/fixture.json is invalid`);
    }
    const definition = { ...parsed.data, dir };
    this.cache.set(id, definition);
    return definition;
  }

  /** One alert per open fixture alert (triage-backlog has three). */
  alerts(id: string): NormalizedAlert[] {
    const fixture = this.get(id);
    const repo = fixtureRepo(id);
    return (fixture.alerts ?? [fixture.alert]).map((a) =>
      NormalizedAlertSchema.parse({
        schemaVersion: 2,
        trigger: "sandbox",
        deliveryId: `fixture:${id}:${a.externalAlertId}`,
        externalAlertId: a.externalAlertId,
        repo,
        advisoryId: a.advisoryId,
        aliases: a.aliases,
        packageName: a.packageName,
        ecosystem: "npm",
        vulnerableRange: a.vulnerableRange,
        firstPatchedVersion: a.firstPatchedVersion,
        severity: a.severity,
        synthetic: fixture.synthetic,
      }),
    );
  }

  /** The repository bytes are the fixture directory; the Docker worker re-verifies this digest. */
  async snapshot(id: string, baseSha: string, signal: AbortSignal): Promise<SnapshotRef> {
    const { sha256 } = await computeSnapshotDigestFromDir(this.get(id).dir, signal);
    return { repoId: fixtureRepo(id).id, baseSha, snapshotId: `fixture:${id}`, sha256 };
  }

  /** Scripted model for no-key runs: inline `fixtureScript`, else `fixture-model.json`. */
  script(id: string): FixtureScript | null {
    const fixture = this.get(id);
    if (fixture.fixtureScript) return fixture.fixtureScript as FixtureScript;
    const path = join(fixture.dir, "fixture-model.json");
    if (!existsSync(path)) return null;
    const parsed = FixtureScriptSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (!parsed.success) throw new PatchProofError("CONFIG_INVALID", `fixtures/${id}/fixture-model.json is invalid`);
    return parsed.data as FixtureScript;
  }

  /** Recorded OSV, registry, docs, changelog and triage data. Doc contents go into the store. */
  async knowledge(id: string, store: ContentStore): Promise<KnowledgeAdapter> {
    const fixture = this.get(id);
    const cassettes = join(fixture.dir, "cassettes");
    const json = (name: string): unknown =>
      existsSync(join(cassettes, name)) ? JSON.parse(readFileSync(join(cassettes, name), "utf8")) : null;

    const osv = json("osv.json") as { recordedAt?: string; vulns?: unknown[] } | null;
    const vulns = (osv?.vulns ?? []).flatMap((v) => {
      const parsed = OsvVulnSchema.safeParse(v);
      return parsed.success ? [parsed.data] : [];
    });
    const rawPackuments = (json("packuments.json") as { packuments?: Record<string, unknown> } | null)?.packuments ?? {};
    const packuments = Object.fromEntries(
      Object.entries(rawPackuments).flatMap(([name, p]) => {
        const parsed = PackumentSchema.safeParse(p);
        return parsed.success ? [[name, parsed.data]] : [];
      }),
    );

    const triage = TriageCassetteSchema.parse(json("triage.json"));
    const decisions = new Map<string, TriageDecision>();
    if ("orderedAlerts" in triage) for (const a of triage.orderedAlerts) decisions.set(a.externalAlertId, a.decision);
    else decisions.set(fixture.alert.externalAlertId, triage);
    const primary = decisions.get(fixture.alert.externalAlertId) ?? [...decisions.values()][0];
    if (!primary) throw new PatchProofError("CONFIG_INVALID", `fixtures/${id} has no triage decision`);

    const cassette = new CassetteKnowledgeAdapter({
      recordedAt: osv?.recordedAt ?? "1970-01-01T00:00:00.000Z",
      vulns,
      packuments,
      docs: await loadDocs(join(cassettes, "docs"), store),
      changelogs: changelogs(fixture, cassettes, decisions),
      triage: primary,
    });
    return new PerAlertTriageKnowledge(cassette, decisions);
  }

  private registry(): z.infer<typeof RegistrySchema>["fixtures"] {
    const path = join(this.fixturesDir, "registry.json");
    if (!existsSync(path)) return [];
    return RegistrySchema.parse(JSON.parse(readFileSync(path, "utf8"))).fixtures;
  }
}

export function fixtureRepo(id: string): RepoRef {
  return {
    id: stableUuid(`fixture:${id}`),
    providerRepoId: `fixture:${id}`,
    owner: "fixtures",
    name: id,
    defaultBranch: "main",
    mode: "sandbox",
  };
}

export function fixtureBaseSha(id: string): string {
  return sha256Hex(`fixture-base:${id}`).slice(0, 40);
}

/** Recorded triage decides per alert (triage-backlog); everything else comes from the cassette. */
class PerAlertTriageKnowledge implements KnowledgeAdapter {
  readonly source = "cassette" as const;

  constructor(
    private readonly inner: CassetteKnowledgeAdapter,
    private readonly decisions: ReadonlyMap<string, TriageDecision>,
  ) {}

  advisoriesFor: KnowledgeAdapter["advisoriesFor"] = (...a) => this.inner.advisoriesFor(...a);
  packument: KnowledgeAdapter["packument"] = (...a) => this.inner.packument(...a);
  packageDocs: KnowledgeAdapter["packageDocs"] = (...a) => this.inner.packageDocs(...a);
  changelog: KnowledgeAdapter["changelog"] = (...a) => this.inner.changelog(...a);

  async selectVersion(...args: Parameters<KnowledgeAdapter["selectVersion"]>): Promise<TriageDecision> {
    const [alert, , , , signal] = args;
    throwIfAborted(signal, "version selection");
    return this.decisions.get(alert.externalAlertId) ?? this.inner.selectVersion(...args);
  }
}

async function loadDocs(dir: string, store: ContentStore): Promise<Record<string, PackageDoc[]>> {
  if (!existsSync(dir)) return {};
  const docs: Record<string, PackageDoc[]> = {};
  for (const pkgDir of (await readdir(dir)).sort()) {
    const root = join(dir, pkgDir);
    const entries = (await readdir(root, { recursive: true, withFileTypes: true })).filter((e) => e.isFile());
    const list: PackageDoc[] = [];
    for (const entry of entries) {
      const full = join(entry.parentPath, entry.name);
      const ref = await store.put(await readFile(full, "utf8"));
      list.push({ path: relative(root, full).split("\\").join("/"), sha256: ref.sha256, content: ref });
    }
    docs[pkgDir] = list.sort((a, b) => a.path.localeCompare(b.path));
  }
  return docs;
}

/** changelog.md belongs to the package named in its heading ("# nth-check 1.0.2 -> 2.0.1"). */
function changelogs(
  fixture: FixtureDefinition,
  cassettes: string,
  decisions: ReadonlyMap<string, TriageDecision>,
): Record<string, string> {
  const path = join(cassettes, "changelog.md");
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8");
  const heading = /^#\s+(\S+)\s+(\S+)\s+->\s+(\S+)/m.exec(text);
  if (heading) return { [`${heading[1]}@${heading[2]}..${heading[3]}`]: text };
  const lock = JSON.parse(readFileSync(join(fixture.dir, "package-lock.json"), "utf8")) as {
    packages?: Record<string, { version?: string }>;
  };
  const from = lock.packages?.[`node_modules/${fixture.alert.packageName}`]?.version;
  const to = decisions.get(fixture.alert.externalAlertId)?.selectedVersion;
  return from && to ? { [`${fixture.alert.packageName}@${from}..${to}`]: text } : {};
}
