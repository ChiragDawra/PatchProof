import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { ContentStore, NormalizedAlert, OsvVuln, Packument } from "@patchproof/contracts";
import { sha256Hex } from "@patchproof/contracts/hash";
import { describe, expect, it } from "vitest";
import {
  chooseVersion,
  extractTextFiles,
  isAffected,
  LiveKnowledgeAdapter,
  rewriteSpec,
} from "../src";

const signal = new AbortController().signal;

const alert: NormalizedAlert = {
  schemaVersion: 2,
  trigger: "poller",
  deliveryId: "poll:1:x",
  externalAlertId: "1",
  repo: {
    id: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
    providerRepoId: "42",
    owner: "octo",
    name: "demo",
    defaultBranch: "main",
    mode: "github",
  },
  advisoryId: "GHSA-main",
  aliases: ["CVE-2026-1"],
  packageName: "lib",
  ecosystem: "npm",
  vulnerableRange: "< 1.2.1",
  firstPatchedVersion: "1.2.1",
  severity: "HIGH",
  synthetic: true,
};

const vuln = (id: string, introduced: string, fixed: string): OsvVuln => ({
  id,
  aliases: [],
  modified: "2026-01-01T00:00:00Z",
  affected: [
    {
      package: { name: "lib", ecosystem: "npm" },
      ranges: [{ type: "SEMVER", events: [{ introduced }, { fixed }] }],
    },
  ],
});

const packument = (versions: string[], deprecated: string[] = []): Packument => ({
  name: "lib",
  versions: Object.fromEntries(
    versions.map((v) => [
      v,
      {
        version: v,
        dist: { tarball: `https://registry.npmjs.org/lib/-/lib-${v}.tgz` },
        ...(deprecated.includes(v) ? { deprecated: "no" } : {}),
      },
    ]),
  ),
});

const choose = (over: Partial<Parameters<typeof chooseVersion>[0]> = {}) =>
  chooseVersion({
    alert,
    resolvedVersion: "1.2.0",
    declaredSpec: "^1.2.0",
    allowMajor: true,
    vulns: [vuln("GHSA-main", "0", "1.2.1")],
    packument: packument(["1.0.0", "1.2.0", "1.2.1", "1.3.0", "2.0.0"]),
    ...over,
  });

describe("version selection", () => {
  it("T36 picks the lowest unaffected version in the same major", () => {
    expect(choose()).toMatchObject({
      eligible: true,
      selectedVersion: "1.2.1",
      majorUpgrade: false,
      dataConflicts: [],
    });
  });

  it("skips prereleases, deprecated versions and other advisories", () => {
    const result = choose({
      packument: packument(["1.2.1-rc.1", "1.2.1", "1.2.2", "1.2.3"], ["1.2.2"]),
      vulns: [vuln("GHSA-main", "0", "1.2.1"), vuln("GHSA-other", "1.2.1", "1.2.2")],
    });
    expect(result.selectedVersion).toBe("1.2.3");
    expect(result.rejectedVersions.map((r) => r.version)).toEqual(["1.2.1-rc.1", "1.2.1", "1.2.2"]);
  });

  it("T37 abstains when only a major fixes it and majors are not allowed", () => {
    const only = {
      alert: { ...alert, vulnerableRange: "< 2.0.0", firstPatchedVersion: "2.0.0" },
      vulns: [vuln("GHSA-main", "0", "2.0.0")],
    };
    expect(choose({ ...only, allowMajor: false })).toMatchObject({
      eligible: false,
      reasonCode: "MAJOR_NOT_ALLOWED",
    });
    expect(choose(only)).toMatchObject({ selectedVersion: "2.0.0", majorUpgrade: true });
  });

  it("abstains when no safe version exists", () => {
    expect(choose({ vulns: [vuln("GHSA-main", "0", "9.0.0")] })).toMatchObject({
      reasonCode: "NO_SAFE_FIXED_VERSION",
    });
  });

  it("T38 records a conflict and takes the stricter source", () => {
    const osvStricter = choose({ vulns: [vuln("GHSA-main", "0", "1.3.0")] });
    expect(osvStricter.selectedVersion).toBe("1.3.0");
    expect(osvStricter.dataConflicts.join()).toContain("1.2.1");
    const githubStricter = choose({
      alert: { ...alert, vulnerableRange: "< 1.3.0", firstPatchedVersion: "1.3.0" },
    });
    expect(githubStricter.selectedVersion).toBe("1.3.0");
    expect(githubStricter.dataConflicts.length).toBeGreaterThan(0);
    expect(choose({ vulns: [] }).dataConflicts[0]).toContain("no record");
  });

  it.each([
    "*",
    "latest",
    "git+https://x/y.git",
    "file:../x",
    "workspace:*",
    "npm:other@1",
    ">=1 <2",
    "1.x",
  ])("abstains on the unsupported spec %s", (declaredSpec) => {
    expect(choose({ declaredSpec })).toMatchObject({ reasonCode: "UNSUPPORTED_DEPENDENCY" });
  });

  it("keeps the range operator", () => {
    expect([
      rewriteSpec("^1.0.0", "1.2.1"),
      rewriteSpec("~1.0", "1.2.1"),
      rewriteSpec("1.0.0", "1.2.1"),
    ]).toEqual(["^1.2.1", "~1.2.1", "1.2.1"]);
  });

  it("reads multi-interval and last_affected OSV ranges", () => {
    const v = vuln("x", "0", "1.0.0");
    v.affected[0]!.ranges = [
      {
        type: "SEMVER",
        events: [
          { introduced: "0" },
          { fixed: "1.0.0" },
          { introduced: "2.0.0" },
          { last_affected: "2.1.0" },
        ],
      },
    ];
    expect(["0.9.0", "1.5.0", "2.1.0", "2.1.1"].map((x) => isAffected(v, "lib", x))).toEqual([
      true,
      false,
      true,
      false,
    ]);
  });
});

function tarball(files: Record<string, string | Buffer>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(`package/${name}`, 0);
    header.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
    header.fill(" ", 148, 156);
    header.write("0", 156);
    header.write("ustar\0" + "00", 257);
    header.write(
      header
        .reduce((a, b) => a + b, 0)
        .toString(8)
        .padStart(6, "0") + "\0 ",
      148,
    );
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

describe("LiveKnowledgeAdapter with a recorded network", () => {
  const archive = tarball({
    "CHANGELOG.md": "# Changelog\n## 2.0.0\nrenamed format\n## 1.2.1\nfix\n## 1.2.0\nold\n",
    "index.d.ts": "export declare function formatDate(): string;",
    "binary.js": Buffer.from([0, 1, 2]),
    "image.png": "x",
  });
  const integrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
  const registry = (claimed: string) => ({
    name: "lib",
    versions: {
      "2.0.0": {
        version: "2.0.0",
        dist: { tarball: "https://registry.npmjs.org/lib/-/lib-2.0.0.tgz", integrity: claimed },
      },
    },
  });
  const network =
    (claimed = integrity, osvStatus = 200): typeof fetch =>
    async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.osv.dev")) {
        return new Response(
          JSON.stringify({
            vulns: [
              { ...vuln("GHSA-main", "0", "2.0.0") },
              { ...vuln("GHSA-gone", "0", "9.0.0"), withdrawn: "2026" },
            ],
          }),
          { status: osvStatus },
        );
      }
      return url.endsWith(".tgz")
        ? new Response(Buffer.from(archive))
        : Response.json(registry(claimed));
    };
  const store = (): ContentStore => ({
    put: async (c) => ({ sha256: sha256Hex(c), sizeBytes: c.length }),
    get: async () => null,
  });

  it("selects a version and ignores withdrawn advisories", async () => {
    const knowledge = new LiveKnowledgeAdapter({ fetch: network() });
    const major = { ...alert, vulnerableRange: "< 2.0.0", firstPatchedVersion: "2.0.0" };
    expect(
      await knowledge.selectVersion(major, "1.2.0", "^1.2.0", { allowMajor: true }, signal),
    ).toMatchObject({
      selectedVersion: "2.0.0",
    });
  });

  it("extracts text only and returns the changelog slice", async () => {
    const knowledge = new LiveKnowledgeAdapter({ fetch: network(), contentStore: store() });
    const docs = await knowledge.packageDocs("lib", "2.0.0", signal);
    expect(docs.map((d) => d.path)).toEqual(["CHANGELOG.md", "index.d.ts"]);
    const log = await knowledge.changelog("lib", "1.2.0", "2.0.0", signal);
    expect(log).toContain("renamed format");
    expect(log).not.toContain("old");
    expect(extractTextFiles(archive)).toHaveLength(2);
  });

  it("fails closed on bad integrity, OSV outage and cancellation", async () => {
    const tampered = new LiveKnowledgeAdapter({
      fetch: network(`sha512-${Buffer.alloc(64).toString("base64")}`),
    });
    await expect(tampered.changelog("lib", "1.0.0", "2.0.0", signal)).rejects.toMatchObject({
      code: "LOCKFILE_UNSAFE",
    });
    const down = new LiveKnowledgeAdapter({ fetch: network(integrity, 503) });
    await expect(down.advisoriesFor("lib", signal)).rejects.toMatchObject({
      code: "SCAN_UNAVAILABLE",
    });
    const controller = new AbortController();
    controller.abort();
    await expect(down.packument("lib", controller.signal)).rejects.toMatchObject({
      code: "CANCELLED",
    });
    await expect(down.packageDocs("lib", "2.0.0", signal)).rejects.toMatchObject({
      code: "CONFIG_INVALID",
    });
  });

  it("will not download a tarball from another host", async () => {
    const evil: typeof fetch = async () =>
      Response.json({
        name: "lib",
        versions: {
          "2.0.0": { version: "2.0.0", dist: { tarball: "https://evil.example/x.tgz", integrity } },
        },
      });
    await expect(
      new LiveKnowledgeAdapter({ fetch: evil }).changelog("lib", "1.0.0", "2.0.0", signal),
    ).rejects.toMatchObject({
      code: "SCAN_UNAVAILABLE",
    });
  });
});
