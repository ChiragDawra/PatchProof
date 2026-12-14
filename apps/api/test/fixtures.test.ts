import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";
import { createRepairAgent, SandboxAdapterResolver, secretValues } from "../src/core/adapters";
import { MemoryContentStore } from "../src/core/content-store";
import { FixtureCatalog, fixtureRepo } from "../src/core/fixtures";
import { createTestPlane, OPERATOR_TOKEN } from "./helpers";

const signal = new AbortController().signal;
const config = loadConfig({ OPERATOR_TOKEN, DATABASE_PATH: ":memory:" });
const catalog = new FixtureCatalog(`${config.repoRoot}fixtures`);

describe("fixture catalog (fixtures/registry.json)", () => {
  it("lists ready fixtures and rejects unknown ids", () => {
    expect(catalog.list().map((f) => f.id)).toEqual(expect.arrayContaining(["clean-bump", "compatibility-repair", "triage-backlog"]));
    expect(() => catalog.get("nope")).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
    expect(() => catalog.get("../etc")).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
  });

  it("hides scripted answers and recordings from the repair agent", async () => {
    const { hiddenFromAgent, sandbox, github } = new SandboxAdapterResolver(config, new MemoryContentStore()).forRepo(
      fixtureRepo("compatibility-repair"),
    );
    const files = await sandbox.listSnapshotFiles(await github.snapshot(fixtureRepo("compatibility-repair"), signal));
    expect(files).toContain("fixture-model.json"); // present on disk, so it has to be hidden
    const visible = files.filter((path) => !hiddenFromAgent?.(path));
    expect(visible).toEqual(["README.md", "package-lock.json", "package.json", "src/index.js", "test/index.test.js"]);
    for (const path of visible) {
      expect(await sandbox.readSnapshotFile(await github.snapshot(fixtureRepo("compatibility-repair"), signal), path), path).not.toContain(".default");
    }
  });

  it("loads every ready fixture: definition, alerts and scripted model", () => {
    for (const { id } of catalog.list()) {
      expect(catalog.alerts(id).length, id).toBeGreaterThan(0);
      expect(() => catalog.script(id), id).not.toThrow();
    }
    expect(catalog.script("protected-test-edit")?.final).toMatchObject({ kind: "propose" });
  });

  it("builds validated alerts, one per open fixture alert", () => {
    const [alert] = catalog.alerts("compatibility-repair");
    expect(alert).toMatchObject({ packageName: "nth-check", advisoryId: "GHSA-rp65-9cf3-cjxr", repo: fixtureRepo("compatibility-repair") });
    expect(catalog.alerts("triage-backlog")).toHaveLength(3);
  });

  it("snapshots the fixture directory by content digest", async () => {
    const a = await catalog.snapshot("compatibility-repair", "a".repeat(40), signal);
    const b = await catalog.snapshot("compatibility-repair", "b".repeat(40), signal);
    expect(a.snapshotId).toBe("fixture:compatibility-repair");
    expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(b.sha256).toBe(a.sha256);
  });

  it("serves recorded knowledge: per-alert triage, docs and the changelog", async () => {
    const store = new MemoryContentStore();
    const backlog = await catalog.knowledge("triage-backlog", store);
    const decisions = await Promise.all(
      catalog.alerts("triage-backlog").map((a) => backlog.selectVersion(a, "0.0.0", "^0.0.0", { allowMajor: true }, signal)),
    );
    expect(decisions.map((d) => d.eligible)).toEqual([true, true, false]);

    const repair = await catalog.knowledge("compatibility-repair", store);
    expect(repair.source).toBe("cassette");
    expect(await repair.changelog("nth-check", "1.0.2", "2.0.1", signal)).toContain("nth-check");
    const docs = await repair.packageDocs("nth-check", "2.0.1", signal);
    expect(docs.map((d) => d.path)).toContain("README.md");
    expect(await store.get(docs[0]?.content.sha256 ?? "")).not.toBeNull();
  });
});

describe("adapter resolution", () => {
  it("runs smoke scenarios on SMOKE and repository fixtures on the Docker worker", () => {
    const resolver = new SandboxAdapterResolver(config, new MemoryContentStore(), catalog);
    expect(resolver.forRepo(fixtureRepo("smoke-repair")).sandbox.executor).toBe("smoke");
    const real = resolver.forRepo(fixtureRepo("compatibility-repair"));
    expect(real.sandbox.executor).toBe("docker_worker");
    expect(real.github.simulated).toBe(true);
    expect(real.agent.kind).toBe("fixture");
    expect(real.editableRoots).toEqual(["src"]);
    expect(() => resolver.forRepo({ ...fixtureRepo("x"), providerRepoId: "github:1" })).toThrow(
      expect.objectContaining({ code: "UNSUPPORTED_REPO" }),
    );
  });

  it("queues one run per alert for multi-alert fixtures", async () => {
    const t = createTestPlane();
    const result = await t.plane.runs.createSandboxRun("triage-backlog");
    expect(result.runIds).toHaveLength(3);
    expect(result.runId).toBe(result.runIds[0]);
    expect(t.plane.runs.listScenarios().map((s) => s.id)).toEqual(expect.arrayContaining(["smoke-repair", "compatibility-repair"]));
  });
});

describe("model provider selection", () => {
  it("picks Anthropic, then Gemini, then the fixture model, with provider-specific defaults", () => {
    expect(loadConfig({ GEMINI_API_KEY: "g".repeat(30) })).toMatchObject({ modelProvider: "gemini", modelName: "gemini-3.5-flash-lite" });
    expect(loadConfig({ GEMINI_API_KEY: "g".repeat(30), ANTHROPIC_API_KEY: "a".repeat(30) })).toMatchObject({
      modelProvider: "anthropic",
      modelName: "claude-opus-5-5",
    });
    expect(loadConfig({ MODEL_PROVIDER: "gemini", GEMINI_API_KEY: "g".repeat(30), MODEL_NAME: "gemini-4-carbon" }).modelName).toBe(
      "gemini-4-carbon",
    );
    expect(loadConfig({}).modelProvider).toBe("fixture");
    expect(() => loadConfig({ MODEL_PROVIDER: "gemini" })).toThrow(expect.objectContaining({ code: "CONFIG_INVALID" }));
  });

  it("builds a live agent for Gemini and redacts its key", () => {
    const gemini = loadConfig({ GEMINI_API_KEY: "g".repeat(30) });
    expect(createRepairAgent(gemini, null).kind).toBe("live");
    expect(secretValues(gemini)).toContain("g".repeat(30));
  });

  it("never runs a scripted repair where scripts are not allowed", async () => {
    const agent = createRepairAgent(config, null, false);
    await expect(agent.run({} as never, {} as never, signal)).rejects.toMatchObject({ code: "MODEL_UNAVAILABLE" });
  });
});
