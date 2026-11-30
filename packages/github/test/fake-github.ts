import { createHash, generateKeyPairSync } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { ContentStore, PublicationRequest, RepoRef } from "@patchproof/contracts";
import { computeCandidateDigest, gitBlobSha, sha256Hex } from "@patchproof/contracts/hash";
import { buildMarker, repoUuid } from "../src";

export const RUN_ID = "0b8a3f5e-6c2d-4e1f-9a7b-3c4d5e6f7a8b";
export const BASE = "a".repeat(40);
export const PRIVATE_KEY = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;

export const REPO: RepoRef = {
  id: repoUuid("42"),
  providerRepoId: "42",
  owner: "octo",
  name: "demo",
  defaultBranch: "main",
  installationId: "7",
  mode: "github",
};

export function rawAlert(number = 1, over: Record<string, unknown> = {}) {
  return {
    number,
    state: "open",
    updated_at: "2026-11-29T00:00:00Z",
    dependency: {
      package: { ecosystem: "npm", name: "lodash" },
      manifest_path: "package-lock.json",
    },
    security_advisory: {
      ghsa_id: "GHSA-35jh-r3h4-6jhm",
      cve_id: "CVE-2021-23337",
      severity: "high",
      identifiers: [{ type: "GHSA", value: "GHSA-35jh-r3h4-6jhm" }],
    },
    security_vulnerability: {
      vulnerable_version_range: "< 4.17.21",
      first_patched_version: { identifier: "4.17.21" },
    },
    ...over,
  };
}

export function memoryStore(): ContentStore {
  const map = new Map<string, string>();
  return {
    put: async (content) => {
      map.set(sha256Hex(content), content);
      return { sha256: sha256Hex(content), sizeBytes: Buffer.byteLength(content) };
    },
    get: async (sha) => map.get(sha) ?? null,
  };
}

export async function publicationRequest(
  store: ContentStore,
  path = "package.json",
): Promise<PublicationRequest> {
  const after = '{"dependencies":{"lodash":"4.17.21"}}\n';
  const content = await store.put(after);
  const edits = [
    {
      path,
      operation: "replace" as const,
      beforeSha256: sha256Hex("before"),
      afterSha256: content.sha256,
      afterGitBlobSha: gitBlobSha(after),
      content,
      origin: "dependency_bump" as const,
    },
  ];
  const digest = computeCandidateDigest(BASE, edits);
  const env = {
    executor: "docker_worker" as const,
    patchproofCommit: "x",
    workerImageDigest: "x",
    nodeVersion: "24",
    npmVersion: "11",
    osvFetchedAt: "2026-11-29T00:00:00.000Z",
    osvResponseSha256: "c".repeat(64),
    registryFetchedAt: "2026-11-29T00:00:00.000Z",
    advisoryDataSource: "osv_live" as const,
  };
  return {
    runId: RUN_ID,
    repo: REPO,
    expectedBaseSha: BASE,
    candidate: {
      baseSha: BASE,
      attempt: 1,
      targetPackage: "lodash",
      fromVersion: "4.17.20",
      toVersion: "4.17.21",
      majorUpgrade: false,
      edits,
      digest,
    },
    verification: {
      baseSha: BASE,
      candidateDigest: digest,
      attempt: 1,
      gates: [],
      baselineFindings: [],
      candidateFindings: [],
      tests: [],
      dependencyChanges: [],
      diagnostics: [],
      repairable: false,
      env,
      evidenceDigest: "d".repeat(64),
    },
    branchName: `patchproof/${RUN_ID}`,
    title: "fix(deps): bump lodash",
    body: "Proof Card",
    labels: ["security", "patchproof"],
    marker: buildMarker({
      runId: RUN_ID,
      advisoryId: "GHSA-35jh-r3h4-6jhm",
      packageName: "lodash",
      digest,
    }),
  };
}

type Tree = Record<string, { sha: string; mode: string }>;
const hash = (value: string) => createHash("sha1").update(value).digest("hex");
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers });

/** Just enough of the GitHub REST API, in memory. Records every request that reaches it. */
export class FakeGitHub {
  readonly calls: Array<{ method: string; path: string; body: unknown; auth: string | null }> = [];
  readonly refs = new Map<string, string>([["main", BASE]]);
  readonly commits = new Map<string, { tree: string; parents: string[] }>();
  readonly trees = new Map<string, Tree>();
  readonly pulls: Array<{
    number: number;
    state: string;
    body: string;
    title: string;
    head: string;
    draft: boolean;
    labels: string[];
  }> = [];
  readonly comments: Array<{ id: number; pr: number; body: string; user: { type: string } }> = [];
  alerts: unknown[] = [rawAlert()];
  archive: Uint8Array = tarGz([{ name: "octo-demo-aaa/package.json", content: "{}" }]);
  corruptBlobs = false;
  dropPullResponse = false;

  constructor() {
    const base: Tree = {
      "package.json": { sha: gitBlobSha("before"), mode: "100644" },
      "README.md": { sha: gitBlobSha("readme"), mode: "100644" },
      link: { sha: gitBlobSha("package.json"), mode: "120000" },
    };
    this.trees.set(hash("base-tree"), base);
    this.commits.set(BASE, { tree: hash("base-tree"), parents: [] });
  }

  writes() {
    return this.calls.filter((c) => c.method !== "GET" && !c.path.startsWith("/app/"));
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, never>) : undefined;
    const headers = new Headers(init?.headers);
    this.calls.push({ method, path: url.pathname, body, auth: headers.get("authorization") });
    if (url.host === "codeload.github.com") return new Response(Buffer.from(this.archive));
    const path = url.pathname.replace("/repos/octo/demo", "");
    let m: RegExpExecArray | null;

    if (path === "/app/installations/7/access_tokens") {
      return json(
        {
          token: "ghs_installation_token",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        },
        201,
      );
    }
    if (path === "/installation") return json({ id: 7 });
    if (path === "")
      return json({ id: 42, name: "demo", owner: { login: "octo" }, default_branch: "main" });
    if ((m = /^\/git\/ref\/heads\/(.+)$/.exec(path))) {
      const sha = this.refs.get(decodeURIComponent(m[1]!));
      return sha ? json({ object: { sha } }) : json({}, 404);
    }
    if (method === "GET" && (m = /^\/git\/commits\/(\w+)$/.exec(path))) {
      const c = this.commits.get(m[1]!);
      return c
        ? json({ sha: m[1], tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })) })
        : json({}, 404);
    }
    if (method === "GET" && (m = /^\/git\/trees\/(\w+)$/.exec(path))) {
      const t = this.trees.get(m[1]!);
      return t
        ? json({ tree: Object.entries(t).map(([p, e]) => ({ path: p, type: "blob", ...e })) })
        : json({}, 404);
    }
    if (path.startsWith("/tarball/")) {
      return new Response(null, {
        status: 302,
        headers: { location: "https://codeload.github.com/octo/demo/tar.gz/x" },
      });
    }
    if (path === "/git/blobs") {
      const content = Buffer.from((body as unknown as { content: string }).content, "base64");
      return json({ sha: this.corruptBlobs ? hash("corrupt") : gitBlobSha(content) }, 201);
    }
    if (path === "/git/trees") {
      const b = body as unknown as {
        base_tree: string;
        tree: Array<{ path: string; sha: string; mode: string }>;
      };
      const next: Tree = { ...this.trees.get(b.base_tree)! };
      for (const e of b.tree) next[e.path] = { sha: e.sha, mode: e.mode };
      const sha = hash(JSON.stringify(next));
      this.trees.set(sha, next);
      return json({ sha }, 201);
    }
    if (path === "/git/commits") {
      const b = body as unknown as { tree: string; parents: string[] };
      const sha = hash(JSON.stringify(b));
      this.commits.set(sha, { tree: b.tree, parents: b.parents });
      return json({ sha }, 201);
    }
    if (path === "/git/refs") {
      const b = body as unknown as { ref: string; sha: string };
      const name = b.ref.replace("refs/heads/", "");
      if (this.refs.has(name)) return json({}, 422);
      this.refs.set(name, b.sha);
      return json({}, 201);
    }
    if (path === "/pulls" && method === "POST") {
      const b = body as unknown as { body: string; title: string; head: string; draft: boolean };
      const pull = { ...b, number: this.pulls.length + 1, state: "open", labels: [] as string[] };
      this.pulls.push(pull);
      if (this.dropPullResponse) throw new TypeError("socket hang up");
      return json(this.view(pull), 201);
    }
    if (path === "/pulls") {
      const head = url.searchParams.get("head")?.split(":")[1];
      return json(this.pulls.filter((p) => !head || p.head === head).map((p) => this.view(p)));
    }
    if ((m = /^\/pulls\/(\d+)$/.exec(path))) {
      const pull = this.pulls.find((p) => p.number === Number(m![1]));
      return pull ? json(this.view(pull)) : json({}, 404);
    }
    if ((m = /^\/issues\/(\d+)\/labels$/.exec(path))) {
      this.pulls
        .find((p) => p.number === Number(m![1]))
        ?.labels.push(...(body as unknown as { labels: string[] }).labels);
      return json([]);
    }
    if ((m = /^\/issues\/(\d+)\/comments$/.exec(path))) {
      const pr = Number(m[1]);
      if (method === "GET") return json(this.comments.filter((c) => c.pr === pr));
      const comment = {
        id: this.comments.length + 1,
        pr,
        body: (body as unknown as { body: string }).body,
        user: { type: "Bot" },
      };
      this.comments.push(comment);
      return json(comment, 201);
    }
    if (path === "/dependabot/alerts") return json(this.alerts);
    if ((m = /^\/dependabot\/alerts\/(\d+)$/.exec(path))) return json({ state: "dismissed" });
    return json({ message: "unhandled" }, 404);
  };

  view(pull: FakeGitHub["pulls"][number]) {
    return {
      number: pull.number,
      html_url: `https://github.com/octo/demo/pull/${pull.number}`,
      state: pull.state,
      body: pull.body,
      head: {
        ref: pull.head,
        sha: this.refs.get(pull.head) ?? BASE,
        repo: { full_name: "octo/demo" },
      },
    };
  }
}

export function tarGz(files: Array<{ name: string; content?: string; type?: string }>): Uint8Array {
  const blocks: Buffer[] = [];
  for (const file of files) {
    const data = Buffer.from(file.content ?? "");
    const header = Buffer.alloc(512);
    header.write(file.name, 0, 100);
    header.write("0000644\0", 100);
    header.write(data.length.toString(8).padStart(11, "0") + "\0", 124);
    header.fill(" ", 148, 156);
    header.write(file.type ?? "0", 156);
    header.write("ustar\0" + "00", 257);
    const sum = header.reduce((a, b) => a + b, 0);
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}
